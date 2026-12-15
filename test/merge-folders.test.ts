// 合併資料夾：同一個人改了 LINE 名稱而分成兩個資料夾時，把一個整個併進另一個，可以復原
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../web/demo/d1';
import { app } from '../src/worker/index';
import { getStorage, providerFor } from '../src/worker/storage';
import { memoryFiles } from '../src/worker/storage/memory';
import type { Env } from '../src/worker/env';

const BASE = 'http://localhost';
const SID = 7;
let env: Env;
let nextId = 1;

async function put(folder: string, name: string) {
  const storage = (await getStorage(env, SID))!;
  const up = await providerFor(env, storage).upload(folder, name, 'text/plain', new TextEncoder().encode(name).buffer as ArrayBuffer, null);
  const id = nextId++;
  await env.DB.prepare(
    `INSERT INTO files (id, group_id, line_message_id, message_type, original_name, stored_name, mime_type, size, status, storage_id, drive_file_id, folder_path, received_at, unsorted, manual, classified_by)
     VALUES (?, 'g1', ?, 'file', ?, ?, 'text/plain', 1, 'done', ?, ?, ?, '2026-12-01 01:00:00', 0, 0, 'rule')`,
  )
    .bind(id, `m${id}`, name, up.name, SID, up.ref, folder)
    .run();
  return id;
}

const post = async (path: string, body: unknown) => {
  const res = await app.request(`${BASE}/api${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: BASE } }, env);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const folderOf = async (id: number) => (await env.DB.prepare('SELECT folder_path, stored_name, manual FROM files WHERE id = ?').bind(id).first<{ folder_path: string; stored_name: string; manual: number }>())!;
const drivePaths = () => memoryFiles(SID).filter((f) => !f.trashed).map((f) => `${f.folder}/${f.name}`).sort();

/** 照網頁的做法分段呼叫，直到做完 */
async function mergeAll(from: string, to: string) {
  let batchId: string | undefined;
  let after = 0;
  let moved = 0;
  let calls = 0;
  for (;;) {
    const r = await post('/folders/merge', { storageId: SID, from, to, batchId, after });
    expect(r.status).toBe(200);
    calls++;
    batchId = r.body.batchId as string;
    after = r.body.after as number;
    moved += r.body.moved as number;
    if (!r.body.remaining) break;
  }
  return { batchId: batchId!, moved, calls };
}

beforeEach(async () => {
  const dir = join(__dirname, '..', 'migrations');
  const sql = readdirSync(dir).filter((f) => f.endsWith('.sql') && !f.includes('fts')).sort().map((f) => readFileSync(join(dir, f), 'utf8'));
  const DB = (await createDb(sql)) as unknown as D1Database;
  env = { DB, DEV_NO_AUTH: 'true', LINE_CHANNEL_SECRET: 'x', LINE_CHANNEL_ACCESS_TOKEN: 'x' } as Env;
  nextId = 1;
  await DB.prepare("INSERT INTO groups (id, source_type, name) VALUES ('g1', 'group', '研究群組')").run();
  await DB.prepare("INSERT INTO storages (id, type, name, root_folder) VALUES (?, 'demo', '測試空間', 'GrabIt')").bind(SID).run();
  for (const f of memoryFiles(SID)) f.trashed = true;
});

describe('合併資料夾', () => {
  it('檔案和子資料夾都搬進去，同名自動加編號，規則改到新路徑', async () => {
    const a = await put('FY115/楊子岳', '報告.pdf');
    const b = await put('FY115/楊子岳/照片', '現場.jpg');
    const keep = await put('FY115/楊子岳(Gordon)', '報告.pdf');
    const other = await put('FY115/楊子岳2', '別人.pdf');
    await env.DB.prepare("INSERT INTO rules (id, name, match_type, pattern, target_path, priority) VALUES (1, '舊資料夾', 'keyword', '楊', 'FY115/楊子岳/照片', 10), (2, '別的', 'keyword', 'x', 'FY115/楊子岳2', 10)").run();

    const r = await mergeAll('FY115/楊子岳', 'FY115/楊子岳(Gordon)');
    expect(r.moved).toBe(2);

    expect(await folderOf(a)).toMatchObject({ folder_path: 'FY115/楊子岳(Gordon)', stored_name: '報告 (1).pdf', manual: 1 });
    expect((await folderOf(b)).folder_path).toBe('FY115/楊子岳(Gordon)/照片');
    expect((await folderOf(keep)).stored_name).toBe('報告.pdf');
    expect((await folderOf(other)).folder_path).toBe('FY115/楊子岳2');
    expect(drivePaths()).toEqual([
      'GrabIt/FY115/楊子岳(Gordon)/報告 (1).pdf',
      'GrabIt/FY115/楊子岳(Gordon)/報告.pdf',
      'GrabIt/FY115/楊子岳(Gordon)/照片/現場.jpg',
      'GrabIt/FY115/楊子岳2/別人.pdf',
    ]);
    const rules = (await env.DB.prepare('SELECT id, target_path FROM rules ORDER BY id').all<{ id: number; target_path: string }>()).results;
    expect(rules).toEqual([
      { id: 1, target_path: 'FY115/楊子岳(Gordon)/照片' },
      { id: 2, target_path: 'FY115/楊子岳2' },
    ]);
  });

  it('檔案很多時分段做，整批可以一次復原', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 23; i++) ids.push(await put('舊名', `檔案${i}.pdf`));
    await put('新名', '檔案0.pdf');
    await env.DB.prepare("INSERT INTO rules (id, name, match_type, pattern, target_path, priority) VALUES (1, '舊', 'keyword', 'a', '舊名', 10)").run();

    const r = await mergeAll('舊名', '新名');
    expect(r.moved).toBe(23);
    expect(r.calls).toBe(3);
    expect(drivePaths().filter((p) => p.startsWith('GrabIt/舊名/'))).toEqual([]);

    const undo = await post(`/operations/${r.batchId}/undo`, {});
    expect(undo.status).toBe(200);
    for (const id of ids) expect(await folderOf(id)).toMatchObject({ folder_path: '舊名', manual: 0 });
    expect((await folderOf(ids[0]!)).stored_name).toBe('檔案0.pdf');
    expect(drivePaths().filter((p) => p.startsWith('GrabIt/新名/'))).toEqual(['GrabIt/新名/檔案0.pdf']);
    const rule = await env.DB.prepare('SELECT target_path FROM rules WHERE id = 1').first<{ target_path: string }>();
    expect(rule?.target_path).toBe('舊名');
    const ops = await env.DB.prepare('SELECT COUNT(*) AS n FROM operations WHERE batch_id = ? AND undone = 0').bind(r.batchId).first<{ n: number }>();
    expect(ops?.n).toBe(0);
  });

  it('擋下不合理的合併', async () => {
    await put('甲', 'a.pdf');
    await put('甲/乙', 'b.pdf');
    expect((await post('/folders/merge', { storageId: SID, from: '甲', to: '甲' })).status).toBe(400);
    expect((await post('/folders/merge', { storageId: SID, from: '甲', to: '甲/乙' })).status).toBe(400);
    // 目標還沒有檔案：應該用改名
    expect((await post('/folders/merge', { storageId: SID, from: '甲', to: '丙' })).status).toBe(400);
    // 接續的 batchId 必須是同一次合併
    expect((await post('/folders/merge', { storageId: SID, from: '甲/乙', to: '甲', batchId: 'not-a-batch', after: 0 })).status).toBe(400);
  });

  it('改名到已經有檔案的資料夾會提示合併', async () => {
    await put('A', 'a.pdf');
    await put('B', 'b.pdf');
    const r = await post('/folders/rename', { storageId: SID, from: 'A', to: 'B' });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain('合併');
  });
});
