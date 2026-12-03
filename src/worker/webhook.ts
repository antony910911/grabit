// LINE webhook：驗證簽章後立刻回 200，實際工作放到背景
import type { Env, LineEventsJob, WaitUntil } from './env';
import {
  FILE_MESSAGE_TYPES,
  generatedFileName,
  getSenderName,
  getSourceName,
  sourceId,
  verifySignature,
  type LineEvent,
  type WebhookBody,
} from './line';
import { getGroup, groupAccepts, log, touchUploader } from './db';
import { splitExt } from './rules';
import { enqueueFile } from './processor';
import { isD1QuotaError, replayDelaySeconds } from './d1-quota';

export { isD1QuotaError, replayDelaySeconds };

export async function handleWebhook(req: Request, env: Env, ctx: WaitUntil): Promise<Response> {
  const body = await req.text();
  const ok = await verifySignature(env.LINE_CHANNEL_SECRET, body, req.headers.get('x-line-signature'));
  if (!ok) return new Response('invalid signature', { status: 401 });

  let parsed: WebhookBody;
  try {
    parsed = JSON.parse(body) as WebhookBody;
  } catch {
    return new Response('bad request', { status: 400 });
  }
  // handleEvents 自己會把處理失敗的通知暫存起來，這裡的 catch 只是保險（寫紀錄本身也可能失敗）
  ctx.waitUntil(handleEvents(env, ctx, parsed.events ?? []).catch((e) => console.error('處理 LINE webhook 失敗', e)));
  return new Response('ok');
}

/** 最多延後幾次（每次最長 12 小時，約 7 天）；LINE 上的檔案只保留一段時間，太久也抓不到了 */
export const MAX_REPLAY_HOPS = 14;
/** 一則佇列訊息最多放幾個 LINE 通知（佇列單則訊息上限 128 KB） */
const EVENTS_PER_MESSAGE = 20;

/** 把處理失敗的 LINE 通知放進佇列，稍後再試；完全不碰資料庫（這時資料庫可能寫不進去） */
async function stashEvents(env: Env, events: LineEvent[], hop: number, firstAt: number, error: unknown): Promise<void> {
  const reason = error instanceof Error ? error.message : String(error);
  if (!env.FILE_QUEUE) {
    console.error(`有 ${events.length} 則 LINE 通知處理失敗，而且沒有設定佇列，無法稍後補收：${reason}`);
    return;
  }
  if (hop >= MAX_REPLAY_HOPS) {
    console.error(`有 ${events.length} 則 LINE 通知重試 ${hop} 次仍然失敗，放棄：${reason}`);
    await log(env, 'error', 'webhook', `有 ${events.length} 則 LINE 通知重試多次仍然失敗，已放棄（請請對方重新傳送）：${reason.slice(0, 200)}`).catch(() => {});
    return;
  }
  const delaySeconds = replayDelaySeconds(error);
  for (let i = 0; i < events.length; i += EVENTS_PER_MESSAGE) {
    const job: LineEventsJob = { task: 'line-events', events: events.slice(i, i + EVENTS_PER_MESSAGE), hop: hop + 1, firstAt };
    await env.FILE_QUEUE.send(job, { delaySeconds });
  }
  console.warn(`資料庫暫時無法寫入，${events.length} 則 LINE 通知已暫存，${Math.round(delaySeconds / 60)} 分鐘後補收：${reason}`);
}

/** 佇列取出暫存的 LINE 通知，重新處理一次 */
export async function replayLineEvents(env: Env, ctx: WaitUntil, job: LineEventsJob): Promise<void> {
  const done = await handleEvents(env, ctx, job.events, { hop: job.hop, firstAt: job.firstAt });
  if (done > 0) {
    const since = new Date(job.firstAt).toLocaleString('zh-TW', { timeZone: env.TIMEZONE || 'Asia/Taipei', hour12: false });
    await log(env, 'info', 'webhook', `資料庫恢復後，補收了 ${done} 則 ${since} 起暫存的 LINE 通知`).catch(() => {});
  }
}

async function upsertGroup(env: Env, event: LineEvent, joined: boolean) {
  const id = sourceId(event.source);
  const existing = await getGroup(env, id);
  if (!existing) {
    const name = await getSourceName(env.LINE_CHANNEL_ACCESS_TOKEN, event.source).catch(() => '');
    await env.DB.prepare('INSERT OR IGNORE INTO groups (id, source_type, name, joined) VALUES (?, ?, ?, ?)')
      .bind(id, event.source.type, name, joined ? 1 : 0)
      .run();
    await log(env, 'info', 'group', `Bot 加入新群組「${name || id}」，請到「群組」完成設定（在設定前會先用預設值備份）`);
    return getGroup(env, id);
  }
  if (joined && (!existing.joined || !existing.name)) {
    const name = existing.name || (await getSourceName(env.LINE_CHANNEL_ACCESS_TOKEN, event.source).catch(() => ''));
    await env.DB.prepare("UPDATE groups SET joined = 1, name = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(name, id)
      .run();
  }
  return existing;
}

/**
 * 逐一處理 LINE 通知。處理失敗的（例如資料庫額度用完）放進佇列稍後再試，不會讓整批一起漏掉。
 * 回傳成功處理的數量。同一則訊息重複處理是安全的（line_message_id 不會重複寫入）。
 */
export async function handleEvents(env: Env, ctx: WaitUntil, events: LineEvent[], replay: { hop: number; firstAt: number } = { hop: 0, firstAt: Date.now() }): Promise<number> {
  const failed: LineEvent[] = [];
  let lastError: unknown = null;
  let done = 0;
  for (const event of events) {
    try {
      await handleEvent(env, ctx, event);
      done++;
    } catch (e) {
      failed.push(event);
      lastError = e;
    }
  }
  if (failed.length) await stashEvents(env, failed, replay.hop, replay.firstAt, lastError).catch((e) => console.error('暫存 LINE 通知失敗', e));
  return done;
}

async function handleEvent(env: Env, ctx: WaitUntil, event: LineEvent): Promise<void> {
  {
    if (event.type === 'join') {
      await upsertGroup(env, event, true);
      return;
    }
    if (event.type === 'leave') {
      await env.DB.prepare("UPDATE groups SET joined = 0, updated_at = datetime('now') WHERE id = ?")
        .bind(sourceId(event.source))
        .run();
      return;
    }
    if (event.type !== 'message' || !event.message) return;
    const msg = event.message;
    if (!(FILE_MESSAGE_TYPES as readonly string[]).includes(msg.type)) return;

    const group = await upsertGroup(env, event, true);
    if (group && !group.enabled) return;

    const receivedAt = new Date(event.timestamp);
    const originalName =
      msg.type === 'file' && msg.fileName
        ? msg.fileName
        : generatedFileName(msg.type, msg.id, receivedAt, env.TIMEZONE || 'Asia/Taipei');
    const senderName = await getSenderName(env.LINE_CHANNEL_ACCESS_TOKEN, event.source).catch(() => null);
    // 上傳者用 LINE User ID 識別（同一個 Provider 內固定），不用會變的顯示名稱
    const uploaderKey = event.source.userId ? `line:${event.source.userId}` : null;
    const ext = splitExt(originalName).ext;
    // 群組設定不接收這種檔案（例如關閉照片備份）：記錄為略過，不下載
    const accepted = groupAccepts(group, ext, msg.type);

    const r = await env.DB.prepare(
      `INSERT OR IGNORE INTO files
       (line_message_id, group_id, sender_id, sender_name, message_type, original_name, ext, size, image_set_id, received_at, reply_token, source, status, uploader_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'line', ?, ?)`,
    )
      .bind(
        msg.id,
        sourceId(event.source),
        event.source.userId ?? null,
        senderName,
        msg.type,
        originalName,
        ext,
        msg.fileSize ?? null,
        msg.imageSet?.id ?? null,
        receivedAt.toISOString(),
        event.replyToken ?? null,
        accepted ? 'pending' : 'skipped',
        uploaderKey,
      )
      .run();
    // changes = 0 代表 LINE 重送（或稍後補收）的同一則訊息，已經記錄過；還沒處理完的由排程接手
    if (!r.meta.changes) return;
    await touchUploader(env, uploaderKey, 'line', senderName);
    if (!accepted) return;
    await enqueueFile(env, ctx, Number(r.meta.last_row_id));
  }
}
