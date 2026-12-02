// 對外 API（/ext/v1）：給 Mothership、Research Canvas 等其他工具查詢、開啟與存入檔案。
// - 用每位成員自己產生的金鑰（Authorization: Bearer gbt_…）驗證，權限與這位成員在 GrabIt 裡相同。
// - 唯一的寫入是 POST /files「存一個新檔案」（等同網頁的手動上傳，要編輯者以上）；不能搬移、改名、刪除既有檔案。
// - GrabIt 不會反過來呼叫對方。
// - 開檔：先 POST /files/:id/access 重新檢查權限，拿到 5 分鐘有效的下載網址；下載時會再檢查一次金鑰與權限。
// - 分享：POST /files/:id/share 替「這一個檔案」開一張分享憑證（gbs_…），交給其他人（例如看得到卡片的專案成員）。
//   拿憑證的人用 POST /shared/access 開檔，不需要金鑰；權限以建立的人為準，建立的人看不到了，憑證也就失效。
import { Hono, type Context } from 'hono';
import type { Env } from '../env';
import { addTags, getFile, getSetting, setSetting, type FileRow } from '../db';
import { atLeast, canSeeGroup, fileScope, loadUser, type CurrentUser } from '../permissions';
import { ingestBuffer } from '../ingest';
import { cleanFolderPath, type AppEnv } from './util';
import { getStorage, providerFor, STORAGE_LABEL, storageReady, type StorageRow } from '../storage';
import { keywordCondition, type QueryParts } from '../search';
import { randomToken, sha256Hex } from '../auth/session';


export const TOKEN_PREFIX = 'gbt_';
export const SHARE_PREFIX = 'gbs_';
/** 下載網址有效秒數 */
export const ACCESS_TTL = 300;

type ExtEnv = AppEnv & { Variables: AppEnv['Variables'] & { tokenId: string } };
export const external = new Hono<ExtEnv>();

const CORS = {
  // 只用 Bearer 金鑰、不用 Cookie，所以允許任何來源呼叫不會讓別的網站借用登入狀態
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

function fail(c: Context<ExtEnv>, status: 400 | 401 | 403 | 404 | 413 | 502 | 503, error: string, message: string) {
  return c.json({ error, message }, status);
}

/** 產生一把新金鑰（只回傳這一次）；資料庫只存雜湊 */
export async function createToken(env: Env, email: string, label: string): Promise<{ token: string; id: string }> {
  const token = TOKEN_PREFIX + randomToken(32);
  const id = await sha256Hex(token);
  await env.DB.prepare('INSERT INTO api_tokens (id, email, label, hint) VALUES (?, ?, ?, ?)')
    .bind(id, email.toLowerCase(), label.trim().slice(0, 60), token.slice(-4))
    .run();
  return { token, id };
}

/** 金鑰對應的成員；撤銷、成員被移除都回傳 null */
async function tokenUser(env: Env, tokenId: string): Promise<CurrentUser | null> {
  const row = await env.DB.prepare('SELECT email FROM api_tokens WHERE id = ? AND revoked_at IS NULL').bind(tokenId).first<{ email: string }>();
  if (!row) return null;
  return loadUser(env, row.email);
}

/** 產生一張檔案分享憑證（只回傳這一次）；資料庫只存雜湊 */
export async function createShare(env: Env, email: string, fileId: number, label: string): Promise<{ share: string; id: string }> {
  const share = SHARE_PREFIX + randomToken(32);
  const id = await sha256Hex(share);
  await env.DB.prepare('INSERT INTO file_shares (id, file_id, email, label) VALUES (?, ?, ?, ?)')
    .bind(id, fileId, email.toLowerCase(), label.trim().slice(0, 120))
    .run();
  return { share, id };
}

/** 分享憑證對應的檔案；憑證撤銷、建立的人被移除或已看不到這個檔案，都回傳 null */
async function shareFile(env: Env, shareId: string, fileId?: number): Promise<FileRow | null> {
  const row = await env.DB.prepare('SELECT file_id, email FROM file_shares WHERE id = ? AND revoked_at IS NULL').bind(shareId).first<{ file_id: number; email: string }>();
  if (!row || (fileId !== undefined && row.file_id !== fileId)) return null;
  const owner = await loadUser(env, row.email);
  if (!owner) return null;
  return visibleDone(env, owner, row.file_id);
}

async function signingKey(env: Env): Promise<CryptoKey> {
  let secret = await getSetting(env, 'external_signing_key');
  if (!secret) {
    secret = randomToken(32);
    await setSetting(env, 'external_signing_key', secret);
  }
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

function b64url(buf: ArrayBuffer): string {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s: string): Uint8Array | null {
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

const accessPayload = (fileId: number, tokenId: string, exp: number, inline: boolean) => `${fileId}.${tokenId}.${exp}.${inline ? 1 : 0}`;

export async function signAccess(env: Env, fileId: number, tokenId: string, exp: number, inline: boolean): Promise<string> {
  const key = await signingKey(env);
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(accessPayload(fileId, tokenId, exp, inline))));
}

export async function verifyAccess(env: Env, fileId: number, tokenId: string, exp: number, inline: boolean, sig: string): Promise<boolean> {
  const raw = fromB64url(sig);
  if (!raw) return false;
  const key = await signingKey(env);
  return crypto.subtle.verify('HMAC', key, raw, new TextEncoder().encode(accessPayload(fileId, tokenId, exp, inline)));
}

/** 這位成員看得到、而且已歸檔完成的檔案；其他情況一律當作不存在（不透露檔名） */
async function visibleDone(env: Env, user: CurrentUser, id: number): Promise<FileRow | null> {
  if (!Number.isInteger(id)) return null;
  const file = await getFile(env, id);
  if (!file || file.status !== 'done' || !canSeeGroup(user, file.group_id)) return null;
  return file;
}

const SELECT = `SELECT f.id, COALESCE(f.stored_name, f.original_name) AS name, f.ext, f.mime_type, f.size, f.group_id AS source_id,
  COALESCE(g.alias, g.name, f.group_id) AS source_name, f.folder_path, f.received_at, f.updated_at, f.version_label, f.ai_summary AS summary
  FROM files f LEFT JOIN groups g ON g.id = f.group_id`;

external.use('*', async (c, next) => {
  if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  await next();
  for (const [k, v] of Object.entries(CORS)) c.res.headers.set(k, v);
});

// 下載網址本身就帶簽章，不需要 Authorization（瀏覽器直接開啟）
external.get('/dl/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const tokenId = c.req.query('t') ?? '';
  const exp = Number(c.req.query('x'));
  const inline = c.req.query('i') === '1';
  const sig = c.req.query('s') ?? '';
  const viaShare = c.req.query('k') === 's';
  if (!Number.isInteger(id) || !/^[0-9a-f]{64}$/.test(tokenId) || !Number.isInteger(exp)) return fail(c, 400, 'bad_link', '下載網址不完整');
  if (exp < Math.floor(Date.now() / 1000)) return fail(c, 403, 'link_expired', '下載網址已過期，請回到原本的工具重新開啟');
  if (!(await verifyAccess(c.env, id, viaShare ? `share:${tokenId}` : tokenId, exp, inline, sig))) return fail(c, 403, 'bad_link', '下載網址不正確');
  let file: FileRow | null;
  if (viaShare) {
    file = await shareFile(c.env, tokenId, id);
    if (!file) return fail(c, 403, 'revoked', '這個分享已撤銷，或分享的人已經沒有權限');
  } else {
    const user = await tokenUser(c.env, tokenId);
    if (!user) return fail(c, 403, 'revoked', '這把金鑰已撤銷或成員已被移除');
    file = await visibleDone(c.env, user, id);
  }
  if (!file) return fail(c, 404, 'not_found', '找不到檔案，或你沒有權限');
  if (!file.drive_file_id) return fail(c, 404, 'not_found', '檔案尚未上傳');
  const storage = await getStorage(c.env, file.storage_id);
  if (!storage) return fail(c, 404, 'not_found', '找不到雲端空間');
  const res = await providerFor(c.env, storage).download(file.drive_file_id);
  const name = file.stored_name ?? file.original_name;
  return new Response(res.body, {
    headers: {
      'Content-Type': file.mime_type ?? res.headers.get('Content-Type') ?? 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

async function readBody(c: Context<ExtEnv>): Promise<{ share?: unknown; inline?: unknown; label?: unknown }> {
  try {
    return ((await c.req.json()) as Record<string, unknown> | null) ?? {};
  } catch {
    return {};
  }
}

async function shareIdOf(body: { share?: unknown }): Promise<string | null> {
  const share = typeof body.share === 'string' ? body.share.trim() : '';
  if (!share.startsWith(SHARE_PREFIX) || share.length > 200) return null;
  return sha256Hex(share);
}

/** 用分享憑證開檔（不需要金鑰）：body { share, inline }，回傳 5 分鐘有效的下載網址 */
external.post('/shared/access', async (c) => {
  const body = await readBody(c);
  const shareId = await shareIdOf(body);
  if (!shareId) return fail(c, 400, 'bad_share', '分享憑證不正確');
  const file = await shareFile(c.env, shareId);
  if (!file) return fail(c, 404, 'not_found', '這個分享已撤銷，或分享的人已經沒有權限');
  await c.env.DB.prepare("UPDATE file_shares SET last_used = datetime('now') WHERE id = ? AND (last_used IS NULL OR last_used < datetime('now', '-5 minutes'))")
    .bind(shareId)
    .run();
  const inline = !!body.inline;
  const exp = Math.floor(Date.now() / 1000) + ACCESS_TTL;
  const sig = await signAccess(c.env, file.id, `share:${shareId}`, exp, inline);
  const url = new URL(`/ext/v1/dl/${file.id}`, c.req.url);
  url.search = new URLSearchParams({ t: shareId, k: 's', x: String(exp), ...(inline ? { i: '1' } : {}), s: sig }).toString();
  return c.json({ url: url.toString(), expires_at: new Date(exp * 1000).toISOString(), name: file.stored_name ?? file.original_name });
});

/** 撤銷分享憑證（例如附件從卡片移除時）：拿得到憑證的人就能撤銷 */
external.post('/shared/revoke', async (c) => {
  const shareId = await shareIdOf(await readBody(c));
  if (!shareId) return fail(c, 400, 'bad_share', '分享憑證不正確');
  const r = await c.env.DB.prepare("UPDATE file_shares SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL").bind(shareId).run();
  return c.json({ revoked: r.meta.changes ?? 0 });
});

// 其他路徑都要金鑰
external.use('*', async (c, next) => {
  const auth = c.req.header('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return fail(c, 401, 'invalid_token', '缺少或錯誤的 GrabIt 金鑰');
  const tokenId = await sha256Hex(token);
  const user = await tokenUser(c.env, tokenId);
  if (!user) return fail(c, 401, 'invalid_token', '金鑰已撤銷、不存在，或成員已被移除');
  await c.env.DB.prepare("UPDATE api_tokens SET last_used = datetime('now') WHERE id = ? AND (last_used IS NULL OR last_used < datetime('now', '-5 minutes'))")
    .bind(tokenId)
    .run();
  c.set('user', user);
  c.set('sessionId', null);
  c.set('tokenId', tokenId);
  await next();
});

external.get('/me', (c) => {
  const u = c.get('user');
  return c.json({ email: u.email, name: u.name, role: u.role });
});

/** 可以存檔的雲端空間（不含金鑰等機密） */
external.get('/storages', async (c) => {
  const rows = (await c.env.DB.prepare('SELECT * FROM storages ORDER BY is_default DESC, id').all<StorageRow>()).results;
  return c.json({
    storages: rows.map((r) => ({ id: r.id, name: r.name, type: r.type, type_label: STORAGE_LABEL[r.type] ?? r.type, is_default: !!r.is_default, ready: storageReady(r) })),
  });
});

/** 這位成員看得到的來源（LINE 群組） */
external.get('/sources', async (c) => {
  const user = c.get('user');
  const all = user.role === 'admin' || user.allGroups;
  const sql = `SELECT g.id, COALESCE(g.alias, g.name, g.id) AS name,
      (SELECT COUNT(*) FROM files f WHERE f.group_id = g.id AND f.status = 'done') AS file_count
    FROM groups g ${all ? '' : 'WHERE g.id IN (SELECT group_id FROM user_groups WHERE email = ?)'} ORDER BY name`;
  const stmt = c.env.DB.prepare(sql);
  const rows = (await (all ? stmt : stmt.bind(user.email)).all()).results;
  return c.json({ sources: rows });
});

/** 查詢檔案：q 關鍵字、source 來源、limit（最多 100）、offset；最新的在前面 */
external.get('/files', async (c) => {
  const q = c.req.query();
  const limit = Math.min(Math.max(Number(q.limit ?? 30) || 30, 1), 100);
  const offset = Math.max(Number(q.offset ?? 0) || 0, 0);
  const scope = fileScope(c.get('user'));
  const parts: QueryParts = { where: ["f.status = 'done'", scope.sql], binds: [...scope.binds] };
  if (q.q?.trim()) await keywordCondition(c.env, q.q.slice(0, 200), parts);
  if (q.source) {
    parts.where.push('f.group_id = ?');
    parts.binds.push(q.source);
  }
  const rows = (
    await c.env.DB.prepare(`${SELECT} WHERE ${parts.where.join(' AND ')} ORDER BY f.received_at DESC, f.id DESC LIMIT ? OFFSET ?`)
      .bind(...parts.binds, limit + 1, offset)
      .all()
  ).results;
  const more = rows.length > limit;
  return c.json({ files: rows.slice(0, limit), next_offset: more ? offset + limit : null });
});

external.get('/files/:id', async (c) => {
  const file = await visibleDone(c.env, c.get('user'), Number(c.req.param('id')));
  if (!file) return fail(c, 404, 'not_found', '找不到檔案，或你沒有權限');
  const row = await c.env.DB.prepare(`${SELECT} WHERE f.id = ?`).bind(file.id).first();
  return c.json(row);
});

/** 重新檢查權限後，給一個 5 分鐘有效的下載網址（inline=true 時在瀏覽器裡預覽） */
external.post('/files/:id/access', async (c) => {
  const file = await visibleDone(c.env, c.get('user'), Number(c.req.param('id')));
  if (!file) return fail(c, 404, 'not_found', '找不到檔案，或你沒有權限');
  let inline = false;
  try {
    inline = !!((await c.req.json()) as { inline?: boolean } | null)?.inline;
  } catch {
    // 沒有內容就是下載
  }
  const exp = Math.floor(Date.now() / 1000) + ACCESS_TTL;
  const tokenId = c.get('tokenId');
  const sig = await signAccess(c.env, file.id, tokenId, exp, inline);
  const url = new URL(`/ext/v1/dl/${file.id}`, c.req.url);
  url.search = new URLSearchParams({ t: tokenId, x: String(exp), ...(inline ? { i: '1' } : {}), s: sig }).toString();
  return c.json({ url: url.toString(), expires_at: new Date(exp * 1000).toISOString(), name: file.stored_name ?? file.original_name });
});

/** 替這一個檔案開分享憑證（自己要看得到這個檔案）：body { label }，回傳 { share }（只會給這一次） */
external.post('/files/:id/share', async (c) => {
  const user = c.get('user');
  const file = await visibleDone(c.env, user, Number(c.req.param('id')));
  if (!file) return fail(c, 404, 'not_found', '找不到檔案，或你沒有權限');
  const body = await readBody(c);
  const label = typeof body.label === 'string' ? body.label : '';
  const { share } = await createShare(c.env, user.email, file.id, label);
  return c.json({ share });
});

/** 外部工具存檔的單檔上限 */
export const EXT_UPLOAD_MAX = 50 * 1024 * 1024;

interface SaveInput {
  name: string;
  mime: string;
  data: ArrayBuffer;
  folder?: string;
  tags?: string[];
  key?: string;
  /** 存到哪個雲端空間（GET /storages 的 id）；不填就照「手動上傳」來源的設定或預設空間 */
  storage?: number;
}

const storageIdOf = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

function splitTags(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，、]/) : [];
  return [...new Set(list.map((x) => String(x).trim().slice(0, 40)).filter(Boolean))].slice(0, 20);
}

function nameFromUrl(u: URL, disposition: string | null): string {
  const m = disposition?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  if (m) {
    try {
      return decodeURIComponent(m[1]!);
    } catch {
      return m[1]!;
    }
  }
  const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(last) || 'download';
  } catch {
    return last || 'download';
  }
}

/** 讀取存檔請求：multipart（file 欄位）或 JSON（content_base64、text 或 url 三選一） */
async function readSave(c: Context<ExtEnv>): Promise<SaveInput | { status: 400 | 413 | 502; error: string; message: string }> {
  const type = c.req.header('Content-Type') ?? '';
  if (type.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') return { status: 400, error: 'no_file', message: '缺少 file 欄位' };
    const blob = file as unknown as File;
    if (blob.size > EXT_UPLOAD_MAX) return { status: 413, error: 'too_large', message: '單檔上限 50MB' };
    const name = ((form.get('name') as string | null)?.trim() || blob.name || 'upload').slice(0, 200);
    return {
      name,
      mime: blob.type,
      data: await blob.arrayBuffer(),
      folder: (form.get('folder') as string | null) ?? undefined,
      tags: splitTags(form.get('tags')),
      key: (form.get('key') as string | null) ?? undefined,
      storage: storageIdOf(form.get('storage')),
    };
  }
  let body: { name?: unknown; mime?: unknown; content_base64?: unknown; text?: unknown; url?: unknown; folder?: unknown; tags?: unknown; key?: unknown; storage?: unknown };
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return { status: 400, error: 'bad_json', message: 'JSON 格式錯誤' };
  }
  const common = {
    folder: typeof body.folder === 'string' ? body.folder : undefined,
    tags: splitTags(body.tags),
    key: typeof body.key === 'string' ? body.key : undefined,
    storage: storageIdOf(body.storage),
  };
  const given = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
  const mime = typeof body.mime === 'string' ? body.mime : '';
  if (typeof body.text === 'string') {
    const data = new TextEncoder().encode(body.text).buffer as ArrayBuffer;
    if (data.byteLength > EXT_UPLOAD_MAX) return { status: 413, error: 'too_large', message: '單檔上限 50MB' };
    if (!given) return { status: 400, error: 'no_name', message: '用 text 存檔時要給 name（含副檔名，例如 notes.md）' };
    return { name: given, mime: mime || 'text/plain; charset=utf-8', data, ...common };
  }
  if (typeof body.content_base64 === 'string') {
    if (body.content_base64.length > (EXT_UPLOAD_MAX * 4) / 3 + 4) return { status: 413, error: 'too_large', message: '單檔上限 50MB' };
    if (!given) return { status: 400, error: 'no_name', message: '用 content_base64 存檔時要給 name' };
    let bin: string;
    try {
      bin = atob(body.content_base64);
    } catch {
      return { status: 400, error: 'bad_base64', message: 'content_base64 不是正確的 Base64' };
    }
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { name: given, mime, data: bytes.buffer, ...common };
  }
  if (typeof body.url === 'string') {
    // 讓 GrabIt 代為下載公開的檔案（例如開放取用的論文 PDF），瀏覽器端常因 CORS 拿不到
    let u: URL;
    try {
      u = new URL(body.url);
    } catch {
      return { status: 400, error: 'bad_url', message: '網址格式錯誤' };
    }
    if (u.protocol !== 'https:') return { status: 400, error: 'bad_url', message: '只接受 https 網址' };
    let res: Response;
    try {
      res = await fetch(u.toString(), { redirect: 'follow', headers: { Accept: '*/*', 'User-Agent': 'GrabIt/1.0' } });
    } catch (e) {
      return { status: 502, error: 'fetch_failed', message: `下載失敗：${(e as Error).message}` };
    }
    if (!res.ok) return { status: 502, error: 'fetch_failed', message: `對方網站回應 HTTP ${res.status}` };
    if (Number(res.headers.get('Content-Length') ?? 0) > EXT_UPLOAD_MAX) return { status: 413, error: 'too_large', message: '單檔上限 50MB' };
    const data = await res.arrayBuffer();
    if (data.byteLength > EXT_UPLOAD_MAX) return { status: 413, error: 'too_large', message: '單檔上限 50MB' };
    const name = given || nameFromUrl(new URL(res.url || u.toString()), res.headers.get('Content-Disposition'));
    // 要存 PDF 卻拿到網頁（例如登入頁、驗證頁）時不要存，免得存進一個打不開的 .pdf
    if (/\.pdf$/i.test(name) && new TextDecoder().decode(new Uint8Array(data, 0, Math.min(5, data.byteLength))) !== '%PDF-') {
      return { status: 502, error: 'not_pdf', message: '對方網站回傳的不是 PDF（可能需要登入或不是開放取用）' };
    }
    return {
      name,
      mime: mime || (res.headers.get('Content-Type') ?? '').split(';')[0]!.trim(),
      data,
      ...common,
    };
  }
  return { status: 400, error: 'no_content', message: '請給 file（multipart）、content_base64、text 或 url 其中一種' };
}

/**
 * 存一個新檔案到 GrabIt（等同網頁的「手動上傳」，會照規則歸檔）。要編輯者以上。
 * key：呼叫端自己的識別（例如 DOI），同一位成員用同一個 key 重送時回傳原本的檔案，不會重複存。
 */
external.post('/files', async (c) => {
  const user = c.get('user');
  if (!atLeast(user, 'editor')) return fail(c, 403, 'forbidden', '你的帳號只能檢視，不能存檔');
  const input = await readSave(c);
  if ('error' in input) return fail(c, input.status, input.error, input.message);
  if (!input.data.byteLength) return fail(c, 400, 'empty', '檔案是空的');
  const clientKey = input.key?.trim().slice(0, 200);
  const key = clientKey ? `ext:${user.email}:${clientKey}` : `ext:${crypto.randomUUID()}`;
  if (clientKey) {
    const prev = await c.env.DB.prepare('SELECT id, status FROM files WHERE line_message_id = ?').bind(key).first<{ id: number; status: string }>();
    if (prev) {
      const row = await c.env.DB.prepare(`${SELECT} WHERE f.id = ?`).bind(prev.id).first();
      return c.json({ duplicate: true, status: prev.status, file: row });
    }
  }
  if (input.storage) {
    const st = await c.env.DB.prepare('SELECT * FROM storages WHERE id = ?').bind(input.storage).first<StorageRow>();
    if (!st) return fail(c, 400, 'bad_storage', '找不到這個雲端空間');
    if (!storageReady(st)) return fail(c, 400, 'storage_not_ready', `「${st.name}」還沒完成授權，請到 Grabit 的雲端設定重新連接`);
  }
  const folder = input.folder?.trim();
  const r = await ingestBuffer(c.env, {
    groupId: 'upload',
    groupType: 'upload',
    groupName: '手動上傳',
    name: input.name,
    mime: input.mime,
    data: input.data,
    sender: user.name ?? user.email,
    senderId: user.email,
    key,
    folder: folder ? cleanFolderPath(folder) : null,
    projectId: null,
    storageId: input.storage ?? null,
  });
  if (!r.fileId) return fail(c, 400, 'not_accepted', '「手動上傳」來源目前停用，或設定不接收這種檔案');
  if (input.tags?.length) await addTags(c.env, r.fileId, input.tags, 'manual');
  const saved = await getFile(c.env, r.fileId);
  const row = await c.env.DB.prepare(`${SELECT} WHERE f.id = ?`).bind(r.fileId).first();
  return c.json({ duplicate: false, status: saved?.status, error: saved?.error ?? null, file: row }, 201);
});

external.all('*', (c) => fail(c, 404, 'not_found', '沒有這個 API'));
