// 「整理」：全部、資料夾、標籤三種模式，同一批檔案用不同方式整理
import { useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react';
import { api, type FileItem, type Storage, type Tag } from '../api';
import { Empty, ErrorBox, FileIcon, Icon, Loading, Sheet, TagChip } from '../components';
import { FileSheet, useAfterMove } from '../FileSheet';
import { Files } from './Files';
import { ask, canEdit, currentUrl, formatBytes, formatTime, Link, replaceUrl, useLoad, useMe, useToast } from '../lib';

type Mode = 'list' | 'folders' | 'tags';
const DRAG = 'application/x-grabit-file';

const MODES: { key: Mode; label: string; icon: string; hint: string }[] = [
  { key: 'list', label: '全部', icon: 'files', hint: '所有群組、Email 與上傳的檔案，可以依來源、標籤篩選' },
  { key: 'folders', label: '資料夾', icon: 'folder', hint: '雲端硬碟上的實際位置' },
  { key: 'tags', label: '標籤', icon: 'tag', hint: '一個檔案可以有很多標籤' },
];

function readMode(): Mode {
  const u = currentUrl();
  if (u.pathname.startsWith('/labels')) return 'tags';
  if (u.pathname.startsWith('/folders')) return 'folders';
  if (u.pathname.startsWith('/files')) return 'list';
  const m = u.searchParams.get('mode');
  // 舊的「專案」網址（?mode=projects）回到全部
  return m === 'tags' || m === 'folders' ? m : 'list';
}

/** 讓元素可以接收拖進來的檔案 */
function useDrop(onDrop: (id: number) => void, enabled = true) {
  const [over, setOver] = useState(false);
  return {
    over,
    props: enabled
      ? {
          onDragOver: (e: DragEvent) => {
            if (e.dataTransfer.types.includes(DRAG)) {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              setOver(true);
            }
          },
          onDragLeave: () => setOver(false),
          onDrop: (e: DragEvent) => {
            e.preventDefault();
            setOver(false);
            const id = Number(e.dataTransfer.getData(DRAG));
            if (id) onDrop(id);
          },
        }
      : {},
  };
}

const dragProps = (f: FileItem, enabled: boolean) =>
  enabled && f.status === 'done'
    ? {
        draggable: true,
        onDragStart: (e: DragEvent) => {
          e.dataTransfer.setData(DRAG, String(f.id));
          e.dataTransfer.effectAllowed = 'move';
        },
      }
    : {};

export function Library() {
  const me = useMe();
  const [mode, setMode] = useState<Mode>(readMode);
  const [openId, setOpenId] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = () => setTick((t) => t + 1);

  useEffect(() => {
    // 「全部」用 /files（檔案清單自己會把篩選條件寫進網址），其他模式用 /library?mode=
    if (mode === 'list') {
      if (!currentUrl().pathname.startsWith('/files')) replaceUrl('/files');
      return;
    }
    const p = currentUrl().pathname.startsWith('/library') ? currentUrl().searchParams : new URLSearchParams();
    p.set('mode', mode);
    replaceUrl(`/library?${p}`);
  }, [mode]);

  return (
    <div className="library">
      <div className="lib-head">
        <div>
          <h1>檔案</h1>
          <p className="muted small">{MODES.find((m) => m.key === mode)!.hint}</p>
        </div>
        <div className="segmented" role="tablist" aria-label="整理方式">
          {MODES.map((m) => (
            <button key={m.key} role="tab" aria-selected={mode === m.key} className={mode === m.key ? 'on' : ''} onClick={() => setMode(m.key)}>
              <Icon name={m.icon} />
              {m.label}
            </button>
          ))}
        </div>
      </div>
      {mode === 'list' && (
        <div className="embedded">
          <Files />
        </div>
      )}
      {mode === 'folders' && <FolderMode tick={tick} editable={canEdit(me)} onOpen={setOpenId} refresh={refresh} />}
      {mode === 'tags' && <TagMode tick={tick} editable={canEdit(me)} onOpen={setOpenId} refresh={refresh} />}
      {openId != null && mode !== 'list' && <FileSheet id={openId} folders={[]} onClose={() => setOpenId(null)} onChanged={refresh} />}
    </div>
  );
}

interface ModeProps {
  tick: number;
  editable: boolean;
  onOpen: (id: number) => void;
  refresh: () => void;
}

// ---------------------------------------------------------------- 資料夾（Finder 風格）

interface FolderStat {
  path: string;
  count: number;
  bytes: number;
  /** 手動建立、還沒有檔案的資料夾 */
  manual?: 1;
}

interface Child {
  name: string;
  path: string;
  count: number;
  bytes: number;
}

/** 由所有檔案的資料夾路徑，算出某一層底下的子資料夾（含中間層） */
function childrenOf(stats: FolderStat[], parent: string): Child[] {
  const map = new Map<string, Child>();
  const prefix = parent ? `${parent}/` : '';
  for (const s of stats) {
    if (parent && !s.path.startsWith(prefix)) continue;
    const rest = s.path.slice(prefix.length);
    if (!rest) continue;
    const name = rest.split('/')[0]!;
    const path = prefix + name;
    const c = map.get(path) ?? { name, path, count: 0, bytes: 0 };
    c.count += s.count;
    c.bytes += s.bytes;
    map.set(path, c);
  }
  return [...map.values()].sort((a, b) => Number(a.name.startsWith('_')) - Number(b.name.startsWith('_')) || a.name.localeCompare(b.name, 'zh-Hant'));
}

function TreeItem({ node, stats, depth, current, go, onDrop, editable }: { node: Child; stats: FolderStat[]; depth: number; current: string; go: (p: string) => void; onDrop: (p: string, id: number) => void; editable: boolean }) {
  const kids = useMemo(() => childrenOf(stats, node.path), [stats, node.path]);
  const inside = current === node.path || current.startsWith(`${node.path}/`);
  const [open, setOpen] = useState(inside);
  useEffect(() => {
    if (inside) setOpen(true);
  }, [inside]);
  const drop = useDrop((id) => onDrop(node.path, id), editable);
  return (
    <li>
      <div className={`tree-row ${current === node.path ? 'active' : ''} ${drop.over ? 'drop' : ''}`} style={{ paddingLeft: 8 + depth * 14 }} onClick={() => go(node.path)} {...drop.props}>
        <button
          className="disclosure"
          aria-label={open ? '收合' : '展開'}
          style={{ visibility: kids.length ? 'visible' : 'hidden' }}
          onClick={(e) => {
            e.stopPropagation();
            setOpen(!open);
          }}
        >
          <svg viewBox="0 0 10 10" style={{ transform: open ? 'rotate(90deg)' : 'none' }}>
            <path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
        <span className="tree-icon">
          <Icon name="folder" />
        </span>
        <span className="tree-name">{node.name}</span>
      </div>
      {open && kids.length > 0 && (
        <ul>
          {kids.map((k) => (
            <TreeItem key={k.path} node={k} stats={stats} depth={depth + 1} current={current} go={go} onDrop={onDrop} editable={editable} />
          ))}
        </ul>
      )}
    </li>
  );
}

function FolderRow({ c, go, onDrop, editable }: { c: Child; go: (p: string) => void; onDrop: (p: string, id: number) => void; editable: boolean }) {
  const drop = useDrop((id) => onDrop(c.path, id), editable);
  return (
    <div className={`f-row ${drop.over ? 'drop' : ''}`} role="button" tabIndex={0} onClick={() => go(c.path)} onKeyDown={(e) => e.key === 'Enter' && go(c.path)} {...drop.props}>
      <span className="f-icon folder">
        <Icon name="folder" />
      </span>
      <span className="f-name">{c.name}</span>
      <span className="f-meta">{c.count} 個檔案</span>
      <span className="f-size">{formatBytes(c.bytes)}</span>
      <span className="f-chev">›</span>
    </div>
  );
}

function FileLine({ f, onOpen, editable, extra }: { f: FileItem; onOpen: (id: number) => void; editable: boolean; extra?: ReactNode }) {
  return (
    <div className="f-row" role="button" tabIndex={0} onClick={() => onOpen(f.id)} onKeyDown={(e) => e.key === 'Enter' && onOpen(f.id)} {...dragProps(f, editable)}>
      <span className="f-icon">
        <FileIcon ext={f.ext} type={f.message_type} />
      </span>
      <span className="f-name">
        <span className="f-title">{f.stored_name ?? f.original_name}</span>
        {extra ?? (f.tags.length > 0 && (
          <span className="tags f-tags">
            {f.tags.slice(0, 3).map((t) => (
              <TagChip key={t.id} tag={t} />
            ))}
          </span>
        ))}
      </span>
      <span className="f-meta">{formatTime(f.received_at)}</span>
      <span className="f-size">{formatBytes(f.size)}</span>
      <span className="f-chev" />
    </div>
  );
}

function FolderMode({ tick, editable, onOpen, refresh }: ModeProps) {
  const toast = useToast();
  const afterMove = useAfterMove();
  const storages = useLoad(() => api<{ items: Storage[]; folderStorage: number | null }>('/storages'), []);
  // 管理員指定優先顯示的雲端排第一個、預設先打開；使用者自己切換過就記住（管理員改了設定之後重新以新設定為準）
  const [picked, setPicked] = useState<{ id: number; base: number | null } | null>(() => {
    try {
      const v = JSON.parse(localStorage.getItem('grabit-folder-storage') ?? 'null') as { id: number; base: number | null } | null;
      return v && typeof v.id === 'number' ? v : null;
    } catch {
      return null;
    }
  });
  const list = useMemo(() => {
    const items = storages.data?.items ?? [];
    const pref = storages.data?.folderStorage;
    return pref ? [...items].sort((a, b) => Number(b.id === pref) - Number(a.id === pref)) : items;
  }, [storages.data]);
  const preferred = list[0]?.id ?? null;
  const sid = (picked && picked.base === preferred && list.some((s) => s.id === picked.id) ? picked.id : null) ?? preferred;
  const [path, setPath] = useState(() => currentUrl().searchParams.get('path') ?? '');
  const stats = useLoad(() => (sid ? api<{ items: FolderStat[] }>(`/folders?storage=${sid}`) : Promise.resolve({ items: [] })), [sid, tick]);
  const files = useLoad(
    () => (sid && path ? api<{ items: FileItem[] }>(`/files?status=all&storage=${sid}&folder=${encodeURIComponent(path)}&recursive=0&limit=200&showHidden=1`) : Promise.resolve({ items: [] as FileItem[] })),
    [sid, path, tick],
  );
  const [rename, setRename] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // 像一般資料夾一樣，點欄位標題排序（資料夾一律排在檔案前面）
  const [fsort, setFsort] = useState<{ key: 'name' | 'time' | 'size'; dir: 'asc' | 'desc' }>(() => {
    try {
      const v = JSON.parse(localStorage.getItem('grabit-folder-sort') ?? 'null') as { key: 'name' | 'time' | 'size'; dir: 'asc' | 'desc' } | null;
      if (v && ['name', 'time', 'size'].includes(v.key) && ['asc', 'desc'].includes(v.dir)) return v;
    } catch {
      // 私密瀏覽等情況
    }
    return { key: 'name', dir: 'asc' };
  });
  const sortBy = (key: 'name' | 'time' | 'size') => {
    const next = { key, dir: fsort.key === key ? (fsort.dir === 'asc' ? 'desc' : 'asc') : key === 'name' ? 'asc' : 'desc' } as const;
    setFsort(next);
    try {
      localStorage.setItem('grabit-folder-sort', JSON.stringify(next));
    } catch {
      // 存不了就只套用這一次
    }
  };
  const all = stats.data?.items ?? [];
  const top = useMemo(() => childrenOf(all, ''), [all]);
  const kids = useMemo(() => childrenOf(all, path), [all, path]);
  const crumbs = path ? path.split('/') : [];
  const sign = fsort.dir === 'asc' ? 1 : -1;
  const byName = (a: string, b: string) => a.localeCompare(b, 'zh-Hant', { numeric: true });
  // 資料夾沒有日期：依日期排時資料夾維持名稱順序
  const sortedKids = fsort.key === 'time' ? kids : [...kids].sort((a, b) => sign * (fsort.key === 'size' ? a.bytes - b.bytes || byName(a.name, b.name) : byName(a.name, b.name)));
  const sortedFiles = [...(files.data?.items ?? [])].sort((a, b) => {
    const name = (f: FileItem) => f.stored_name ?? f.original_name;
    const d = fsort.key === 'size' ? (a.size ?? 0) - (b.size ?? 0) : fsort.key === 'time' ? byName(a.received_at, b.received_at) : byName(name(a), name(b));
    return sign * d || byName(name(a), name(b));
  });
  const rootName = list.find((s) => s.id === sid)?.root_folder ?? 'GrabIt';

  const go = (p: string) => {
    setPath(p);
    const q = currentUrl().searchParams;
    if (p) q.set('path', p);
    else q.delete('path');
    replaceUrl(`/library?${q}`);
  };
  const pickStorage = (id: number) => {
    const v = { id, base: preferred };
    setPicked(v);
    try {
      localStorage.setItem('grabit-folder-storage', JSON.stringify(v));
    } catch {
      /* 無痕模式等情況存不了，沒關係 */
    }
    go('');
  };
  const many = list.length > 1;
  const removeEmpty = async (p: string) => {
    try {
      await api('/folders/remove', { method: 'POST', json: { storageId: sid, path: p } });
      toast('已從清單移除這個空資料夾');
      refresh();
      go(p.split('/').slice(0, -1).join('/'));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const drop = async (folder: string, id: number) => {
    try {
      const r = await api<{ moved: number; batchId: string; suggestion: null }>('/files/move', { method: 'POST', json: { ids: [id], folderPath: folder } });
      if (!r.moved) return;
      afterMove(`已移到 ${folder.split('/').join(' › ')}`, r, refresh);
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  if (storages.error || stats.error) return <ErrorBox message={(storages.error || stats.error)!} />;
  return (
    <div className="finder">
      <aside className="finder-side">
        {many && (
          <select className="select side-select" value={sid ?? ''} onChange={(e) => pickStorage(Number(e.target.value))} aria-label="雲端空間">
            {list.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        )}
        <div className={`tree-row ${path === '' ? 'active' : ''}`} onClick={() => go('')}>
          <span className="disclosure" />
          <span className="tree-icon">
            <Icon name="cloud" />
          </span>
          <span className="tree-name">{rootName}</span>
        </div>
        {stats.loading && !stats.data ? (
          <Loading />
        ) : (
          <ul className="tree-list">
            {top.map((n) => (
              <TreeItem key={n.path} node={n} stats={all} depth={0} current={path} go={go} onDrop={drop} editable={editable} />
            ))}
          </ul>
        )}
      </aside>
      <section className="finder-main">
        {many && (
          // 手機沒有左側欄，雲端空間改成上方的切換列
          <div className="storage-switch" role="tablist" aria-label="雲端空間">
            {list.map((s) => (
              <button key={s.id} role="tab" aria-selected={s.id === sid} className={s.id === sid ? 'active' : ''} onClick={() => s.id !== sid && pickStorage(s.id)}>
                <Icon name="cloud" />
                {s.name}
              </button>
            ))}
          </div>
        )}
        <div className="finder-bar">
          <button className="btn icon ghost" disabled={!path} onClick={() => go(crumbs.slice(0, -1).join('/'))} aria-label="上一層">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
          <nav className="crumbs" aria-label="目前位置">
            <button onClick={() => go('')}>{rootName}</button>
            {crumbs.map((c, i) => (
              <span key={i}>
                <i>›</i>
                <button onClick={() => go(crumbs.slice(0, i + 1).join('/'))} className={i === crumbs.length - 1 ? 'here' : ''}>
                  {c}
                </button>
              </span>
            ))}
          </nav>
          {editable && sid && (
            <button className="btn sm" onClick={() => setCreating(true)} aria-label="新增資料夾" title={path ? `在「${crumbs[crumbs.length - 1]}」裡新增資料夾` : '新增資料夾'}>
              <Icon name="plus" />
              <span className="hide-narrow">新增資料夾</span>
            </button>
          )}
          {path && editable && (
            <button className="btn sm" onClick={() => setRename(path)}>
              改名／搬移
            </button>
          )}
        </div>
        <div className="f-list">
          <div className="f-row f-head" role="group" aria-label="排序">
            <span className="f-icon" />
            {(
              [
                ['name', '名稱', 'f-name'],
                ['time', '日期', 'f-meta'],
                ['size', '大小', 'f-size'],
              ] as const
            ).map(([key, label, cls]) => (
              <button key={key} className={`${cls} f-sort ${fsort.key === key ? 'on' : ''}`} onClick={() => sortBy(key)} aria-pressed={fsort.key === key}>
                {label}
                {fsort.key === key && <Icon name={fsort.dir === 'asc' ? 'up' : 'down'} />}
              </button>
            ))}
            <span className="f-chev" />
          </div>
          {sortedKids.map((c) => (
            <FolderRow key={c.path} c={c} go={go} onDrop={drop} editable={editable} />
          ))}
          {sortedFiles.map((f) => (
            <FileLine key={f.id} f={f} onOpen={onOpen} editable={editable} />
          ))}
          {!stats.loading && !files.loading && !kids.length && !files.data?.items.length && (
            <Empty title={path ? '這個資料夾是空的' : '還沒有檔案'}>
              {path ? (
                <>
                  {editable && '可以打開檔案 →「移動／改名」放進來；AI 判讀和分類規則也會把它列為可以放的位置。'}
                  {editable && all.some((x) => x.path === path && x.manual) && (
                    <div style={{ marginTop: 12 }}>
                      <button className="btn sm" onClick={() => void removeEmpty(path)}>
                        移除這個空資料夾
                      </button>
                    </div>
                  )}
                </>
              ) : (
                '檔案歸檔後會出現在這裡。'
              )}
            </Empty>
          )}
          {files.loading && path && !files.data && <Loading />}
        </div>
        {editable && <p className="finder-tip muted small">在電腦上可以把檔案拖到左邊或清單裡的資料夾；手機上請點檔案 →「移動／改名」。</p>}
      </section>
      {creating && sid && (
        <NewFolder
          storageId={sid}
          parent={path}
          onClose={() => setCreating(false)}
          onDone={(p) => {
            setCreating(false);
            refresh();
            go(p);
          }}
        />
      )}
      {rename && sid && <RenameFolder storageId={sid} from={rename} onClose={() => setRename(null)} onDone={(to) => (setRename(null), go(to), refresh())} />}
    </div>
  );
}

/** 在目前的位置底下新增資料夾（雲端上會真的建立） */
function NewFolder({ storageId, parent, onClose, onDone }: { storageId: number; parent: string; onClose: () => void; onDone: (path: string) => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const clean = name.trim().replace(/^\/+|\/+$/g, '');
  const create = async () => {
    setBusy(true);
    try {
      const r = await api<{ path: string }>('/folders', { method: 'POST', json: { storageId, path: parent ? `${parent}/${clean}` : clean } });
      toast(`已建立資料夾「${r.path}」`);
      onDone(r.path);
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(false);
    }
  };
  return (
    <Sheet
      title="新增資料夾"
      onClose={onClose}
      actions={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" disabled={busy || !clean} onClick={create}>
            {busy ? '建立中…' : '建立'}
          </button>
        </>
      }
    >
      <label className="field">
        <span>資料夾名稱</span>
        <input
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && clean && !busy && void create()}
          placeholder="例如：報價單"
          maxLength={100}
          autoFocus
        />
        <small>
          會建立在「{parent ? parent.split('/').join(' › ') : '最上層'}」裡，雲端上也會真的建立。用 / 可以一次建好幾層，例如「2027/第一季」。
        </small>
      </label>
    </Sheet>
  );
}

function RenameFolder({ storageId, from, onClose, onDone }: { storageId: number; from: string; onClose: () => void; onDone: (to: string) => void }) {
  const toast = useToast();
  const afterMove = useAfterMove();
  const [to, setTo] = useState(from);
  const apply = async () => {
    try {
      const r = await api<{ moved: number; batchId: string }>('/folders/rename', { method: 'POST', json: { storageId, from, to } });
      afterMove(`資料夾已更新（${r.moved} 個檔案），指向這裡的規則也一起改好了`, { batchId: r.batchId }, () => onDone(from));
      onDone(to);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <Sheet
      title="資料夾改名或搬移"
      onClose={onClose}
      actions={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" disabled={!to.trim() || to === from} onClick={apply}>
            套用
          </button>
        </>
      }
    >
      <label className="field">
        <span>新的位置</span>
        <input className="input" value={to} onChange={(e) => setTo(e.target.value)} autoFocus />
        <small>只改最後一段就是改名；改前面的路徑就是搬到別的資料夾底下（例如「會議紀錄」改成「行政/會議紀錄」）。可以復原。</small>
      </label>
    </Sheet>
  );
}

// ---------------------------------------------------------------- 標籤

const COLORS = ['#4a6fa5', '#2c7a52', '#a75a1d', '#a2382f', '#6a4a97', '#2f8a8a', '#8a6d1f', '#697181'];

function TagItem({ t, active, onClick, onDrop, editable }: { t: Tag; active: boolean; onClick: () => void; onDrop: (id: number) => void; editable: boolean }) {
  const drop = useDrop(onDrop, editable);
  return (
    <div className={`tree-row ${active ? 'active' : ''} ${drop.over ? 'drop' : ''}`} onClick={onClick} {...drop.props}>
      <span className="tag-dot" style={{ background: t.color }} />
      <span className="tree-name">{t.name}</span>
      <span className="tree-count">{t.count}</span>
    </div>
  );
}

function TagMode({ tick, editable, onOpen, refresh }: ModeProps) {
  const toast = useToast();
  const tags = useLoad(() => api<{ items: Tag[] }>('/tags'), [tick]);
  const [sel, setSel] = useState<string>(() => currentUrl().searchParams.get('tag') ?? '');
  const [shown, setShown] = useState(50);
  useEffect(() => setShown(50), [sel]);
  const files = useLoad(() => (sel ? api<{ items: FileItem[]; hasMore: boolean }>(`/files?tag=${sel}&limit=${shown}`) : Promise.resolve({ items: [] as FileItem[], hasMore: false })), [sel, tick, shown]);
  const [edit, setEdit] = useState<Tag | null>(null);
  const list = tags.data?.items ?? [];
  useEffect(() => {
    if (!sel && list.length) setSel(String(list[0]!.id));
  }, [sel, list]);
  const current = list.find((t) => String(t.id) === sel);

  const addTag = async (t: Tag, id: number) => {
    try {
      await api('/files/bulk', { method: 'POST', json: { ids: [id], addTags: [t.name] } });
      toast(`已加上標籤「${t.name}」`);
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const removeTag = async (f: FileItem) => {
    if (!current) return;
    await api('/files/bulk', { method: 'POST', json: { ids: [f.id], removeTags: [current.name] } });
    refresh();
  };

  return (
    <div className="finder lib-tags">
      <aside className="finder-side">
        <div className={`tree-row ${sel === 'none' ? 'active' : ''}`} onClick={() => setSel('none')}>
          <span className="tag-dot" style={{ background: 'transparent', border: '1px dashed var(--muted)' }} />
          <span className="tree-name">還沒有標籤的檔案</span>
        </div>
        {tags.loading && !tags.data ? <Loading /> : list.map((t) => <TagItem key={t.id} t={t} active={String(t.id) === sel} onClick={() => setSel(String(t.id))} onDrop={(id) => addTag(t, id)} editable={editable} />)}
        {!tags.loading && !list.length && <p className="muted small" style={{ padding: 8 }}>還沒有標籤。在檔案資訊裡可以加標籤，規則與 AI 也會自動加上。</p>}
      </aside>
      <section className="finder-main">
        <div className="finder-bar">
          <nav className="crumbs">
            <button className="here">{sel === 'none' ? '還沒有標籤的檔案' : current ? `# ${current.name}` : '標籤'}</button>
          </nav>
          {current && editable && (
            <button className="btn sm" onClick={() => setEdit(current)}>
              編輯標籤
            </button>
          )}
        </div>
        <div className="f-list">
          {files.loading && !files.data && <Loading />}
          {files.data?.items.map((f) => (
            <FileLine
              key={f.id}
              f={f}
              onOpen={onOpen}
              editable={editable}
              extra={
                current && editable ? (
                  <button
                    className="link-btn small"
                    onClick={(e) => {
                      e.stopPropagation();
                      void removeTag(f);
                    }}
                  >
                    移除這個標籤
                  </button>
                ) : undefined
              }
            />
          ))}
          {files.data && !files.data.items.length && <Empty title="沒有檔案">{editable ? '在電腦上可以把檔案拖到左邊的標籤上。' : ''}</Empty>}
          {files.data?.hasMore && (
            <div style={{ padding: 12, textAlign: 'center' }}>
              <button className="btn sm" disabled={files.loading} onClick={() => setShown((n) => n + 50)}>
                {files.loading ? '載入中…' : '載入更多'}
              </button>
            </div>
          )}
        </div>
      </section>
      {edit && <TagSheet t={edit} onClose={() => setEdit(null)} onDone={() => (setEdit(null), setSel(''), refresh())} />}
    </div>
  );
}

function TagSheet({ t, onClose, onDone }: { t: Tag; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [v, setV] = useState(t);
  const save = async () => {
    try {
      const r = await api<{ mergedInto?: number }>(`/tags/${v.id}`, { method: 'PUT', json: v });
      if (r.mergedInto) toast('已合併到同名的標籤');
      onDone();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const remove = async () => {
    if (!(await ask(`刪除標籤「${v.name}」？檔案不會被刪除。`, '刪除標籤'))) return;
    await api(`/tags/${v.id}`, { method: 'DELETE' });
    onDone();
  };
  return (
    <Sheet
      title="編輯標籤"
      onClose={onClose}
      actions={
        <>
          <button className="btn danger" style={{ marginRight: 'auto' }} onClick={remove}>
            刪除
          </button>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" onClick={save}>
            儲存
          </button>
        </>
      }
    >
      <label className="field">
        <span>標籤名稱</span>
        <input className="input" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} autoFocus />
        <small>改成已經存在的標籤名稱，就會把兩個標籤合併。</small>
      </label>
      <div className="field">
        <span>顏色</span>
        <div className="swatches">
          {COLORS.map((c) => (
            <button key={c} type="button" className={v.color === c ? 'on' : ''} style={{ background: c }} onClick={() => setV({ ...v, color: c })} aria-label={c} />
          ))}
        </div>
      </div>
    </Sheet>
  );
}
