// 個人設定：外觀（每個人自己選）、登入中的裝置、你的權限
import { useEffect, useState } from 'react';
import { api, logout, type Me, type Role } from '../api';
import { useToast } from '../lib';
import { applyTheme, FONT_SIZES, PALETTES, type Palette, type ThemeMode, type ThemePrefs } from '../theme';

const ROLE_LABEL: Record<Role, string> = { admin: '管理員', editor: '編輯者', viewer: '檢視者' };

/** 角色權限一覽（成員管理頁與個人設定頁共用） */
const PERMS: { label: string; viewer: string | boolean; editor: string | boolean; admin: string | boolean }[] = [
  { label: '看檔案、下載、搜尋、問 AI', viewer: '被授權的群組', editor: '被授權的群組', admin: '全部群組' },
  { label: '搬移、改名、刪除檔案，設定標籤', viewer: false, editor: true, admin: true },
  { label: '分類規則、套用到舊檔案', viewer: false, editor: true, admin: true },
  { label: '歸檔紀錄、復原搬移', viewer: false, editor: true, admin: true },
  { label: '群組（雲端、資料夾、通知、成員）', viewer: false, editor: '只能看', admin: true },
  { label: '設定：雲端空間、成員與權限、系統設定', viewer: false, editor: false, admin: true },
  { label: '自己的外觀與登入裝置', viewer: true, editor: true, admin: true },
];

export function PermissionTable({ highlight }: { highlight?: Role }) {
  const cell = (v: string | boolean) => (v === true ? <span className="yes">✓</span> : v === false ? <span className="no">—</span> : <span className="small">{v}</span>);
  return (
    <div className="table-wrap">
      <table className="perm-table">
        <thead>
          <tr>
            <th>可以做的事</th>
            {(['viewer', 'editor', 'admin'] as Role[]).map((r) => (
              <th key={r} style={highlight === r ? { color: 'var(--accent)' } : undefined}>
                {ROLE_LABEL[r]}
                {highlight === r ? '（你）' : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {PERMS.map((p) => (
            <tr key={p.label}>
              <td>{p.label}</td>
              <td>{cell(p.viewer)}</td>
              <td>{cell(p.editor)}</td>
              <td>{cell(p.admin)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const MODES: { key: ThemeMode; label: string }[] = [
  { key: 'system', label: '跟隨系統' },
  { key: 'light', label: '淺色' },
  { key: 'dark', label: '深色' },
];

export function Account({ me, onPrefs }: { me: Me | null; onPrefs: (p: ThemePrefs) => void }) {
  const toast = useToast();
  const prefs: ThemePrefs = me?.prefs ?? { mode: 'system', palette: 'indigo' };
  const [sessions, setSessions] = useState<{ id: string; last_seen: string; user_agent: string | null; current: boolean }[] | null>(null);
  useEffect(() => {
    if (me && !me.demo) api<{ items: { id: string; last_seen: string; user_agent: string | null; current: boolean }[] }>('/me/sessions').then((r) => setSessions(r.items)).catch(() => {});
  }, [me]);

  const save = async (patch: Partial<ThemePrefs>) => {
    const next = { ...prefs, ...patch };
    applyTheme(next);
    onPrefs(next);
    try {
      await api('/me/prefs', { method: 'PUT', json: next });
    } catch (e) {
      toast(`外觀已套用在這台裝置，但沒有存到帳號：${(e as Error).message}`, 'error');
    }
  };
  const others = async () => {
    const r = await api<{ revoked: number }>('/me/logout-others', { method: 'POST', json: {} });
    toast(`已登出其他 ${r.revoked} 個裝置`);
    setSessions((s) => s?.filter((x) => x.current) ?? null);
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>個人設定</h1>
          <p>
            {me?.name ? `${me.name}・` : ''}
            {me?.email}・{ROLE_LABEL[me?.role ?? 'viewer']}
          </p>
        </div>
      </div>
      <div className="stack">
        <section className="card card-pad">
          <h2>外觀</h2>
          <p className="muted small" style={{ margin: '4px 0 12px' }}>
            只會改變你自己看到的樣子，換裝置登入也會保留。
          </p>
          <div className="segmented" role="radiogroup" aria-label="淺色或深色">
            {MODES.map((m) => (
              <button key={m.key} role="radio" aria-checked={prefs.mode === m.key} className={prefs.mode === m.key ? 'on' : ''} onClick={() => save({ mode: m.key })}>
                {m.label}
              </button>
            ))}
          </div>
          <div className="small" style={{ fontWeight: 600, margin: '16px 0 8px' }}>
            字體大小
          </div>
          <div className="segmented font-sizes" role="radiogroup" aria-label="字體大小">
            {FONT_SIZES.map((f) => (
              <button key={f.key} role="radio" aria-checked={(prefs.fontSize ?? 'md') === f.key} className={(prefs.fontSize ?? 'md') === f.key ? 'on' : ''} onClick={() => save({ fontSize: f.key })}>
                <span style={{ fontSize: `${Math.round(14 * f.scale)}px`, fontWeight: 700 }}>字</span>
                {f.label}
              </button>
            ))}
          </div>
          <p className="muted small" style={{ margin: '6px 0 0' }}>
            整個 GrabIt 的文字一起放大或縮小，版面不變。也可以用瀏覽器的縮放（Ctrl／⌘ 加減號）。
          </p>
          <div className="small" style={{ fontWeight: 600, margin: '16px 0 8px' }}>
            主題色
          </div>
          <div className="palette-grid" role="radiogroup" aria-label="主題色">
            {PALETTES.map((p) => (
              <button key={p.key} role="radio" aria-checked={prefs.palette === p.key} className={`palette ${prefs.palette === p.key ? 'on' : ''}`} onClick={() => save({ palette: p.key as Palette })}>
                <span className="swatch">
                  {p.colors.map((c) => (
                    <i key={c} style={{ background: c }} />
                  ))}
                </span>
                <strong>{p.label}</strong>
              </button>
            ))}
          </div>
        </section>

        {!me?.demo && (
          <section className="card card-pad">
            <h2>登入</h2>
            <p className="muted small" style={{ margin: '4px 0 12px' }}>
              用 Google 帳號登入{sessions ? `，目前有 ${sessions.length} 個裝置登入中` : ''}。
            </p>
            <div className="row">
              <button className="btn" onClick={() => logout()}>
                登出
              </button>
              {sessions && sessions.length > 1 && (
                <button className="btn" onClick={others}>
                  登出其他裝置
                </button>
              )}
              <button className="btn danger" onClick={() => logout(true)}>
                登出所有裝置
              </button>
            </div>
          </section>
        )}

        {!me?.demo && <ApiTokens />}
        {!me?.demo && <FileShares admin={me?.role === 'admin'} />}

        <section className="card card-pad">
          <h2>你可以做的事</h2>
          <p className="muted small" style={{ margin: '4px 0 12px' }}>
            你的角色是「{ROLE_LABEL[me?.role ?? 'viewer']}」。需要更多權限請找管理員。
          </p>
          <PermissionTable highlight={me?.role} />
        </section>
      </div>
    </>
  );
}

interface TokenItem {
  id: string;
  label: string;
  hint: string;
  created_at: string;
  last_used: string | null;
}

/** 外部連線金鑰：讓 Mothership、Research Canvas 等工具用你的權限查詢、開啟、存入檔案 */
function ApiTokens() {
  const toast = useToast();
  const [items, setItems] = useState<TokenItem[] | null>(null);
  const [fresh, setFresh] = useState('');
  const load = () =>
    api<{ items: TokenItem[] }>('/me/tokens')
      .then((r) => setItems(r.items))
      .catch(() => setItems([]));
  useEffect(() => {
    void load();
  }, []);
  const create = async () => {
    try {
      const r = await api<{ token: string }>('/me/tokens', { method: 'POST', json: { label: 'Mothership' } });
      setFresh(r.token);
      void load();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const revoke = async (id: string) => {
    await api(`/me/tokens/${id}`, { method: 'DELETE' });
    toast('已撤銷，用這把金鑰的工具會立刻失去存取');
    void load();
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(fresh);
      toast('已複製，到 Mothership 或 Research Canvas 的設定裡貼上');
    } catch {
      toast('無法自動複製，請手動選取後複製', 'error');
    }
  };
  return (
    <section className="card card-pad">
      <h2>外部連線金鑰（Mothership、Research Canvas）</h2>
      <p className="muted small" style={{ margin: '4px 0 12px' }}>
        讓 Mothership、Research Canvas 用<b>你的權限</b>查詢、開啟 GrabIt 的檔案，也能存入新檔案（要編輯者以上；不能搬移、改名或刪除既有檔案）。你看不到的群組，透過金鑰也看不到。
      </p>
      {fresh && (
        <div className="notice info" style={{ marginBottom: 12, flexDirection: 'column', alignItems: 'stretch' }}>
          <p className="small" style={{ margin: '0 0 8px' }}>
            這是你的新金鑰，<b>只會顯示這一次</b>。複製後貼到 Mothership 的「設定 → 和其他 App 連動 → Grabit」，或 Research Canvas 的「設定 → Grabit」。
          </p>
          <div className="row">
            <input className="mono" readOnly value={fresh} onFocus={(e) => e.target.select()} style={{ flex: 1, minWidth: 0 }} />
            <button className="btn primary" onClick={copy}>
              複製
            </button>
          </div>
        </div>
      )}
      {items && items.length > 0 && (
        <ul className="plain-list" style={{ margin: '0 0 12px', padding: 0, listStyle: 'none' }}>
          {items.map((t) => (
            <li key={t.id} className="row" style={{ justifyContent: 'space-between', padding: '6px 0' }}>
              <span className="small">
                {t.label}（…{t.hint}）・建立於 {t.created_at.slice(0, 10)}
                {t.last_used ? `・最近使用 ${t.last_used.slice(0, 16)}` : '・還沒用過'}
              </span>
              <button className="btn danger sm" onClick={() => revoke(t.id)}>
                撤銷
              </button>
            </li>
          ))}
        </ul>
      )}
      <button className="btn" onClick={create}>
        產生新金鑰
      </button>
    </section>
  );
}

type ShareItem = { id: string; file_id: number; email: string; label: string; created_at: string; last_used: string | null; name: string | null };

/** 掛在其他工具（Mothership 卡片）上的附件分享：看得到那張卡片的人都能開這一個檔案 */
function FileShares({ admin }: { admin: boolean }) {
  const toast = useToast();
  const [items, setItems] = useState<ShareItem[] | null>(null);
  const load = () =>
    api<{ items: ShareItem[] }>('/me/shares')
      .then((r) => setItems(r.items))
      .catch(() => setItems([]));
  useEffect(() => {
    void load();
  }, []);
  const revoke = async (id: string) => {
    await api(`/me/shares/${id}`, { method: 'DELETE' });
    toast('已撤銷，這個附件在卡片上就打不開了');
    void load();
  };
  return (
    <section className="card card-pad">
      <h2>分享出去的附件</h2>
      <p className="muted small" style={{ margin: '4px 0 12px' }}>
        在 Mothership 卡片上掛 GrabIt 檔案時，看得到那張卡片的人都能開<b>這一個檔案</b>（不需要 GrabIt 帳號，也看不到其他檔案）。
        附件從卡片移除、分享的人被移出成員或自己已看不到這個檔案時，會自動失效。
        {admin && '你是管理員，這裡列出所有人的分享。'}
      </p>
      {items && items.length === 0 && <p className="muted small">目前沒有分享。</p>}
      {items && items.length > 0 && (
        <ul className="plain-list" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
          {items.map((t) => (
            <li key={t.id} className="row" style={{ justifyContent: 'space-between', padding: '6px 0' }}>
              <span className="small">
                <b>{t.name ?? `檔案 #${t.file_id}`}</b>
                {t.label ? `・${t.label}` : ''}
                {admin ? `・${t.email}` : ''}・{t.created_at.slice(0, 10)}
                {t.last_used ? `・最近開啟 ${t.last_used.slice(0, 16)}` : ''}
              </span>
              <button className="btn danger sm" onClick={() => revoke(t.id)}>
                撤銷
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
