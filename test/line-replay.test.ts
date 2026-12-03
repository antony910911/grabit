// 資料庫額度用完（D1 免費版每日寫入上限）時，LINE 的通知先放進佇列，資料庫恢復後補收，不漏檔
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '../web/demo/d1';
import worker from '../src/worker/index';
import { handleEvents, isD1QuotaError, MAX_REPLAY_HOPS, replayDelaySeconds } from '../src/worker/webhook';
import { runWithStatus } from '../src/worker/processor';
import type { Env, QueueJob } from '../src/worker/env';
import type { LineEvent } from '../src/worker/line';

const QUOTA = "D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.";
let quotaExceeded = false;
const sent: { body: QueueJob; delaySeconds?: number }[] = [];
let env: Env;
let raw: D1Database;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

/** 額度用完時：讀取照常，寫入（INSERT／UPDATE／DELETE）一律丟出 D1 的錯誤 */
function withQuota(db: D1Database): D1Database {
  return {
    prepare(sql: string) {
      const write = /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql);
      const wrap = (stmt: D1PreparedStatement): D1PreparedStatement =>
        new Proxy(stmt, {
          get(t, k) {
            if (k === 'bind') return (...a: unknown[]) => wrap(t.bind(...a));
            if (k === 'run' && write)
              return async () => {
                if (quotaExceeded) throw new Error(QUOTA);
                return t.run();
              };
            const v = Reflect.get(t, k);
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
      return wrap(db.prepare(sql));
    },
    batch: (s: D1PreparedStatement[]) => db.batch(s),
  } as unknown as D1Database;
}

const fileEvent = (id: string, name: string): LineEvent =>
  ({ type: 'message', timestamp: Date.now(), source: { type: 'group', groupId: 'g1', userId: 'U1' }, message: { id, type: 'file', fileName: name, fileSize: 10 } }) as LineEvent;

beforeAll(async () => {
  const dir = join(__dirname, '..', 'migrations');
  const sql = readdirSync(dir).filter((f) => f.endsWith('.sql') && !f.includes('fts')).sort().map((f) => readFileSync(join(dir, f), 'utf8'));
  raw = (await createDb(sql)) as unknown as D1Database;
  await raw.prepare("INSERT INTO groups (id, source_type, name, configured) VALUES ('g1', 'group', '實驗室', 1)").run();
  env = {
    DB: withQuota(raw),
    LINE_CHANNEL_SECRET: 'x',
    LINE_CHANNEL_ACCESS_TOKEN: 'x',
    FILE_QUEUE: { send: async (body: QueueJob, o?: { delaySeconds?: number }) => void sent.push({ body, delaySeconds: o?.delaySeconds }) } as unknown as Queue<QueueJob>,
  } as Env;
  // 取得傳送者名稱會呼叫 LINE API：測試裡一律回 404（名稱留空）
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
});
afterAll(() => vi.unstubAllGlobals());

const fileCount = async () => (await raw.prepare("SELECT COUNT(*) AS n FROM files WHERE line_message_id IN ('m1', 'm2')").first<{ n: number }>())!.n;

describe('資料庫額度用完時不漏檔', () => {
  it('認得 D1 額度用完的錯誤', () => {
    expect(isD1QuotaError(new Error(QUOTA))).toBe(true);
    expect(isD1QuotaError(new Error('D1_ERROR: no such table: x'))).toBe(false);
  });

  it('額度用完：等到 UTC 午夜過後再試（佇列最多延後 12 小時）', () => {
    expect(replayDelaySeconds(new Error(QUOTA), Date.UTC(2026, 11, 3, 23, 0, 0))).toBe(3720);
    expect(replayDelaySeconds(new Error(QUOTA), Date.UTC(2026, 11, 3, 1, 0, 0))).toBe(43200);
    expect(replayDelaySeconds(new Error('network'), Date.UTC(2026, 11, 3, 1, 0, 0))).toBe(300);
  });

  it('寫不進資料庫時，LINE 通知放進佇列，不會漏掉', async () => {
    quotaExceeded = true;
    const text = { type: 'message', timestamp: Date.now(), source: { type: 'group', groupId: 'g1' }, message: { id: 't1', type: 'text' } } as unknown as LineEvent;
    const done = await handleEvents(env, ctx, [fileEvent('m1', '報告.pdf'), text, fileEvent('m2', '數據.xlsx')]);
    expect(done).toBe(1); // 文字訊息不用寫資料庫
    expect(await fileCount()).toBe(0);
    expect(sent).toHaveLength(1);
    const job = sent[0]!;
    expect(job.body).toMatchObject({ task: 'line-events', hop: 1 });
    expect((job.body as { events: LineEvent[] }).events.map((e) => e.message?.id)).toEqual(['m1', 'm2']);
    expect(job.delaySeconds).toBeGreaterThanOrEqual(60);
    expect(job.delaySeconds).toBeLessThanOrEqual(43200);
  });

  it('還沒恢復時從佇列取出：再放回佇列等下一次', async () => {
    const job = sent.shift()!;
    const ack = vi.fn();
    await worker.queue({ queue: 'grabit-files', messages: [{ id: '1', timestamp: new Date(), attempts: 1, body: job.body, ack, retry: vi.fn() }] } as never, env, ctx);
    expect(ack).toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({ task: 'line-events', hop: 2 });
  });

  it('資料庫恢復後：補收檔案、交給歸檔流程，並留下紀錄', async () => {
    quotaExceeded = false;
    const job = sent.shift()!;
    const ack = vi.fn();
    await worker.queue({ queue: 'grabit-files', messages: [{ id: '2', timestamp: new Date(), attempts: 1, body: job.body, ack, retry: vi.fn() }] } as never, env, ctx);
    expect(ack).toHaveBeenCalled();
    expect(await fileCount()).toBe(2);
    const rows = (await raw.prepare("SELECT status, original_name FROM files WHERE line_message_id IN ('m1', 'm2') ORDER BY line_message_id").all<{ status: string; original_name: string }>()).results;
    expect(rows).toEqual([
      { status: 'pending', original_name: '報告.pdf' },
      { status: 'pending', original_name: '數據.xlsx' },
    ]);
    // 兩個檔案都排進歸檔佇列
    expect(sent.map((s) => s.body)).toEqual([expect.objectContaining({ fileId: expect.any(Number) }), expect.objectContaining({ fileId: expect.any(Number) })]);
    const log = await raw.prepare("SELECT message FROM logs WHERE message LIKE '%補收了 2 則%'").first<{ message: string }>();
    expect(log?.message).toContain('補收了 2 則');
    // 同一批再補收一次也不會重複建立
    sent.length = 0;
    await worker.queue({ queue: 'grabit-files', messages: [{ id: '3', timestamp: new Date(), attempts: 1, body: job.body, ack: vi.fn(), retry: vi.fn() }] } as never, env, ctx);
    expect(await fileCount()).toBe(2);
    expect(sent).toHaveLength(0);
  });

  it('重試太多次就放棄（不會無限循環）', async () => {
    quotaExceeded = true;
    sent.length = 0;
    await handleEvents(env, ctx, [fileEvent('m9', '很久以前.pdf')], { hop: MAX_REPLAY_HOPS, firstAt: Date.now() });
    expect(sent).toHaveLength(0);
    quotaExceeded = false;
  });

  it('一般的歸檔工作照常交給原本的流程', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    // 不存在的檔案：原本的流程會直接確認（不重試）
    await worker.queue({ queue: 'grabit-files', messages: [{ id: '4', timestamp: new Date(), attempts: 1, body: { fileId: 999999 }, ack, retry }] } as never, env, ctx);
    expect(ack.mock.calls.length + retry.mock.calls.length).toBe(1);
  });

  it('歸檔途中額度用完：等額度重置後再試，不算失敗次數', async () => {
    quotaExceeded = true;
    const r = await runWithStatus(env, 1, 6, async () => {
      throw new Error(QUOTA);
    });
    quotaExceeded = false;
    // 第 6 次（最後一次）也不會被標成失敗，而是等額度重置
    expect(r.outcome).toBe('retry');
    expect((r as { delaySeconds: number }).delaySeconds).toBeGreaterThanOrEqual(60);
  });
});
