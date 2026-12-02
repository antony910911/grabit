// 對外唯讀 API（/ext/v1）：金鑰、權限範圍、短效下載網址
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '../web/demo/d1';
import { app } from '../src/worker/index';
import { createToken } from '../src/worker/api/external';
import { getStorage, providerFor } from '../src/worker/storage';
import type { Env } from '../src/worker/env';

const BASE = 'https://grabit.example.workers.dev';
let env: Env;
let adminToken = '';
let viewerToken = '';

beforeAll(async () => {
  const dir = join(__dirname, '..', 'migrations');
  // sql.js 沒有 FTS5：跟展示版一樣略過全文索引，搜尋改用 instr
  const sql = readdirSync(dir).filter((f) => f.endsWith('.sql') && !f.includes('fts')).sort().map((f) => readFileSync(join(dir, f), 'utf8'));
  const DB = (await createDb(sql)) as unknown as D1Database;
  env = { DB, LINE_CHANNEL_SECRET: 'x', LINE_CHANNEL_ACCESS_TOKEN: 'x' } as Env;
  await DB.prepare("INSERT INTO users (email, role, all_groups) VALUES ('admin@x.org', 'admin', 1), ('viewer@x.org', 'viewer', 0)").run();
  await DB.prepare("INSERT INTO groups (id, source_type, name) VALUES ('g1', 'group', '沼氣研究群組'), ('g2', 'group', '人事群組')").run();
  await DB.prepare("INSERT INTO user_groups (email, group_id) VALUES ('viewer@x.org', 'g1')").run();
  await DB.prepare("INSERT INTO storages (id, type, name) VALUES (9, 'demo', '測試空間')").run();
  // 把檔案放進記憶體空間，下載才拿得到內容
  const storage = (await getStorage(env, 9))!;
  const up = await providerFor(env, storage).upload('沼氣', '1130_實驗數據.xlsx', 'application/vnd.ms-excel', new TextEncoder().encode('data').buffer as ArrayBuffer, 4);
  await DB.prepare(
    `INSERT INTO files (id, group_id, line_message_id, message_type, original_name, stored_name, mime_type, size, status, storage_id, drive_file_id, folder_path, received_at)
     VALUES (1, 'g1', 'm1', 'file', '1130_實驗數據.xlsx', '1130_實驗數據.xlsx', 'application/vnd.ms-excel', 4, 'done', 9, ?, '沼氣', '2026-11-30 01:00:00'),
            (2, 'g2', 'm2', 'file', '薪資表.xlsx', '薪資表.xlsx', 'application/vnd.ms-excel', 4, 'done', 9, 'x', '人事', '2026-11-29 01:00:00'),
            (3, 'g1', 'm3', 'file', '處理中.pdf', NULL, 'application/pdf', 4, 'pending', NULL, NULL, NULL, '2026-11-28 01:00:00')`,
  )
    .bind(up.ref)
    .run();
  adminToken = (await createToken(env, 'admin@x.org', 'Mothership')).token;
  viewerToken = (await createToken(env, 'viewer@x.org', 'Mothership')).token;
});

const call = (path: string, token?: string, init: RequestInit = {}) =>
  app.request(`${BASE}/ext/v1${path}`, { ...init, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) } }, env);

describe('金鑰驗證', () => {
  it('沒有或錯誤的金鑰：401，且有 CORS 標頭', async () => {
    const a = await call('/files');
    expect(a.status).toBe(401);
    expect(a.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect((await call('/files', 'gbt_wrong')).status).toBe(401);
  });
  it('預檢請求不需要金鑰', async () => {
    const r = await call('/files', undefined, { method: 'OPTIONS' });
    expect(r.status).toBe(204);
    expect(r.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });
  it('金鑰對應的成員', async () => {
    const r = await call('/me', viewerToken);
    expect(await r.json()).toMatchObject({ email: 'viewer@x.org', role: 'viewer' });
  });
});

describe('權限範圍與成員在 GrabIt 裡相同', () => {
  it('檢視者只看到被授權群組、已歸檔的檔案', async () => {
    const r = (await (await call('/files', viewerToken)).json()) as { files: { id: number; name: string; source_name: string }[] };
    expect(r.files.map((f) => f.id)).toEqual([1]);
    expect(r.files[0]).toMatchObject({ name: '1130_實驗數據.xlsx', source_name: '沼氣研究群組' });
    const src = (await (await call('/sources', viewerToken)).json()) as { sources: { id: string }[] };
    expect(src.sources.map((s) => s.id)).toEqual(['g1']);
  });
  it('管理員看到全部；可以依來源與關鍵字篩選', async () => {
    const all = (await (await call('/files', adminToken)).json()) as { files: { id: number }[] };
    expect(all.files.map((f) => f.id)).toEqual([1, 2]);
    const g2 = (await (await call('/files?source=g2', adminToken)).json()) as { files: { id: number }[] };
    expect(g2.files.map((f) => f.id)).toEqual([2]);
    const kw = (await (await call(`/files?q=${encodeURIComponent('薪資')}`, adminToken)).json()) as { files: { id: number }[] };
    expect(kw.files.map((f) => f.id)).toEqual([2]);
  });
  it('看不到的檔案一律 404（不透露檔名）', async () => {
    expect((await call('/files/2', viewerToken)).status).toBe(404);
    expect((await call('/files/3', viewerToken)).status).toBe(404);
    expect((await call('/files/2/access', viewerToken, { method: 'POST' })).status).toBe(404);
  });
});

describe('短效下載網址', () => {
  it('可以下載；改動網址或過期就不行', async () => {
    const r = (await (await call('/files/1/access', viewerToken, { method: 'POST', body: JSON.stringify({ inline: true }) })).json()) as { url: string };
    const ok = await app.request(r.url, {}, env);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Content-Disposition')).toContain('inline');
    expect(await ok.text()).toBe('data');

    const u = new URL(r.url);
    u.searchParams.delete('i'); // 把預覽改成下載：簽章不符
    expect((await app.request(u.toString(), {}, env)).status).toBe(403);
    const late = new URL(r.url);
    late.searchParams.set('x', String(Math.floor(Date.now() / 1000) - 10));
    expect((await app.request(late.toString(), {}, env)).status).toBe(403);
  });
  it('撤銷金鑰後，已發出的網址也立刻失效', async () => {
    const { token, id } = await createToken(env, 'viewer@x.org', '暫時');
    const r = (await (await call('/files/1/access', token, { method: 'POST' })).json()) as { url: string };
    expect((await app.request(r.url, {}, env)).status).toBe(200);
    await env.DB.prepare("UPDATE api_tokens SET revoked_at = datetime('now') WHERE id = ?").bind(id).run();
    expect((await app.request(r.url, {}, env)).status).toBe(403);
    expect((await call('/files', token)).status).toBe(401);
  });
  it('成員被移除：金鑰失效', async () => {
    await env.DB.prepare("INSERT INTO users (email, role) VALUES ('temp@x.org', 'viewer')").run();
    const { token } = await createToken(env, 'temp@x.org', 'x');
    expect((await call('/me', token)).status).toBe(200);
    await env.DB.prepare("DELETE FROM users WHERE email = 'temp@x.org'").run();
    expect((await call('/me', token)).status).toBe(401);
  });
});

describe('附件分享憑證', () => {
  const share = async (token: string, id: number) => (await call(`/files/${id}/share`, token, { method: 'POST', body: JSON.stringify({ label: 'Mothership 卡片' }) })).json() as Promise<{ share?: string }>;
  const open = (body: unknown) => call('/shared/access', undefined, { method: 'POST', body: JSON.stringify(body) });

  it('不需要金鑰就能開被分享的那一個檔案', async () => {
    const { share: s } = await share(viewerToken, 1);
    expect(s).toMatch(/^gbs_/);
    const r = await open({ share: s, inline: true });
    expect(r.status).toBe(200);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const { url } = (await r.json()) as { url: string };
    const dl = await app.request(url, {}, env);
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe('data');
    // 把網址改成別的檔案：簽章不符
    expect((await app.request(url.replace('/dl/1?', '/dl/2?'), {}, env)).status).toBe(403);
  });
  it('只能分享自己看得到的檔案', async () => {
    expect((await call('/files/2/share', viewerToken, { method: 'POST' })).status).toBe(404);
  });
  it('錯誤的憑證：400／404', async () => {
    expect((await open({ share: 'nope' })).status).toBe(400);
    expect((await open({ share: 'gbs_doesnotexist' })).status).toBe(404);
  });
  it('撤銷後，憑證和已發出的網址都立刻失效', async () => {
    const { share: s } = await share(viewerToken, 1);
    const { url } = (await (await open({ share: s })).json()) as { url: string };
    expect((await call('/shared/revoke', undefined, { method: 'POST', body: JSON.stringify({ share: s }) })).status).toBe(200);
    expect((await open({ share: s })).status).toBe(404);
    expect((await app.request(url, {}, env)).status).toBe(403);
  });
  it('分享的人失去群組權限或被移除：憑證失效', async () => {
    await env.DB.prepare("INSERT INTO users (email, role) VALUES ('sharer@x.org', 'viewer')").run();
    await env.DB.prepare("INSERT INTO user_groups (email, group_id) VALUES ('sharer@x.org', 'g1')").run();
    const { token } = await createToken(env, 'sharer@x.org', 'x');
    const { share: s } = await share(token, 1);
    expect((await open({ share: s })).status).toBe(200);
    await env.DB.prepare("DELETE FROM user_groups WHERE email = 'sharer@x.org'").run();
    expect((await open({ share: s })).status).toBe(404);
    await env.DB.prepare("INSERT INTO user_groups (email, group_id) VALUES ('sharer@x.org', 'g1')").run();
    expect((await open({ share: s })).status).toBe(200);
    await env.DB.prepare("DELETE FROM users WHERE email = 'sharer@x.org'").run();
    expect((await open({ share: s })).status).toBe(404);
  });
});

describe('外部工具存檔（POST /files）', () => {
  let editorToken = '';
  beforeAll(async () => {
    await env.DB.prepare("INSERT INTO users (email, role, all_groups) VALUES ('editor@x.org', 'editor', 0)").run();
    await env.DB.prepare("INSERT OR IGNORE INTO groups (id, source_type, name, configured) VALUES ('upload', 'upload', '手動上傳', 1)").run();
    await env.DB.prepare("INSERT OR IGNORE INTO user_groups (email, group_id) VALUES ('editor@x.org', 'upload')").run();
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('default_storage_id', '9')").run();
    editorToken = (await createToken(env, 'editor@x.org', 'Research Canvas')).token;
  });
  const save = (token: string, body: unknown) =>
    call('/files', token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  it('檢視者不能存檔', async () => {
    expect((await save(viewerToken, { name: 'a.md', text: 'x' })).status).toBe(403);
  });
  it('text 存成檔案，帶標籤；同一個 key 重送不會重複', async () => {
    const r = await save(editorToken, { name: 'Smith 2024.md', text: '# 標題\n內容', tags: ['Research Canvas', '文獻'], key: 'doi:10.1/x' });
    expect(r.status).toBe(201);
    const j = (await r.json()) as { duplicate: boolean; status: string; file: { id: number; name: string } };
    expect(j.duplicate).toBe(false);
    expect(j.status).toBe('done');
    expect(j.file.id).toBeGreaterThan(0);
    const tags = await env.DB.prepare('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ORDER BY t.name').bind(j.file.id).all<{ name: string }>();
    expect(tags.results.map((t) => t.name).sort()).toEqual(['Research Canvas', '文獻'].sort());
    const again = (await (await save(editorToken, { name: 'Smith 2024.md', text: '不同內容', key: 'doi:10.1/x' })).json()) as { duplicate: boolean; file: { id: number } };
    expect(again).toMatchObject({ duplicate: true, file: { id: j.file.id } });
  });
  it('content_base64 與 multipart 都可以', async () => {
    const b = await save(editorToken, { name: 'paper.pdf', mime: 'application/pdf', content_base64: btoa('%PDF-1.4 test') });
    expect(b.status).toBe(201);
    const form = new FormData();
    form.set('file', new File(['hello'], 'note.txt', { type: 'text/plain' }));
    const m = await call('/files', editorToken, { method: 'POST', body: form });
    expect(m.status).toBe(201);
  });
  it('可以指定存到哪個雲端空間；列出空間不含機密', async () => {
    await env.DB.prepare("INSERT INTO storages (id, type, name, secret) VALUES (10, 'demo', '第二個空間', '{\"refresh_token\":\"secret!\"}'), (11, 'gdrive', '沒授權的 Drive', '{}')").run();
    const list = await call('/storages', editorToken);
    const txt = await list.text();
    expect(txt).not.toContain('secret!');
    const j = JSON.parse(txt) as { storages: { id: number; name: string; ready: boolean }[] };
    expect(j.storages.map((x) => x.id)).toEqual(expect.arrayContaining([9, 10, 11]));
    expect(j.storages.find((x) => x.id === 11)!.ready).toBe(false);
    const r = await save(editorToken, { name: 'to-second.md', text: 'x', storage: 10 });
    expect(r.status).toBe(201);
    const id = ((await r.json()) as { file: { id: number } }).file.id;
    const row = await env.DB.prepare('SELECT storage_id FROM files WHERE id = ?').bind(id).first<{ storage_id: number }>();
    expect(row!.storage_id).toBe(10);
    expect((await save(editorToken, { name: 'x.md', text: 'x', storage: 999 })).status).toBe(400);
    expect(((await (await save(editorToken, { name: 'x.md', text: 'x', storage: 11 })).json()) as { error: string }).error).toBe('storage_not_ready');
  });
  it('缺內容、錯誤 base64、非 https 網址：400', async () => {
    expect((await save(editorToken, { name: 'a.md' })).status).toBe(400);
    expect((await save(editorToken, { text: 'x' })).status).toBe(400);
    expect((await save(editorToken, { name: 'a.pdf', content_base64: '###' })).status).toBe(400);
    expect((await save(editorToken, { url: 'http://example.org/a.pdf' })).status).toBe(400);
  });
  it('url：GrabIt 代為下載；要存 PDF 卻拿到網頁就拒絕', async () => {
    const real = globalThis.fetch;
    const stub = vi.fn(async (u: string) =>
      u.includes('good') ? new Response('%PDF-1.7 body', { headers: { 'Content-Type': 'application/pdf' } }) : new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } }),
    );
    globalThis.fetch = stub as unknown as typeof fetch;
    try {
      const ok = await save(editorToken, { url: 'https://example.org/good/paper.pdf', key: 'pdf:good' });
      expect(ok.status).toBe(201);
      expect(((await ok.json()) as { file: { name: string } }).file.name).toContain('paper');
      const bad = await save(editorToken, { url: 'https://example.org/bad?pdf=render', name: 'x.pdf' });
      expect(bad.status).toBe(502);
      expect(((await bad.json()) as { error: string }).error).toBe('not_pdf');
    } finally {
      globalThis.fetch = real;
    }
  });
});
