import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, type FileItem, type Sources, type Stats, type Uploader } from '../api';
import { Empty, ErrorBox, FileIcon, FolderInput, Icon, Loading, Sheet, SourceIcon, StatusBadge, Switch, TagChip } from '../components';
import { FileSheet, useAfterMove } from '../FileSheet';
import { ask, canEdit, currentUrl, formatBytes, formatTime, replaceUrl, useLoad, useMe, useToast } from '../lib';

/** 上排的狀態分頁；實際顯示哪些由管理員在「設定 → 一般」決定（預設：全部、AI 待確認、失敗、重複） */
export const TABS = [
  { key: 'all', label: '全部' },
  { key: 'unsorted', label: '待分類', count: 'unsorted' },
  { key: 'sorted', label: '已歸檔' },
  { key: 'ai_review', label: 'AI 待確認', count: 'aiReview' },
  { key: 'ai', label: 'AI 歸檔', count: 'byAi' },
  { key: 'pending', label: '處理中', count: 'pending' },
  { key: 'failed', label: '失敗', count: 'failed' },
  { key: 'duplicate', label: '重複', count: 'duplicates' },
  { key: 'skipped', label: '略過' },
] as const;

/** 檔案清單每一列可以顯示的資訊；實際顯示哪些由管理員在「設定 → 一般」決定 */
export const FILE_FIELDS: { key: string; label: string }[] = [
  { key: 'group', label: '來源群組' },
  { key: 'uploader', label: '上傳者' },
  { key: 'folder', label: '資料夾位置' },
  { key: 'storage', label: '雲端空間' },
  { key: 'time', label: '收到時間' },
  { key: 'size', label: '檔案大小' },
  { key: 'version', label: '版本' },
  { key: 'tags', label: '標籤' },
  { key: 'summary', label: 'AI 摘要' },
  { key: 'status', label: '狀態標記' },
];
export const DEFAULT_FILE_FIELDS = ['group', 'uploader', 'folder', 'time', 'version', 'tags', 'status'];

/** 依個人設定排列群組，隱藏的拿掉；沒排過的群組照原本的順序接在後面 */
function arrangeGroups<T extends { id: string }>(groups: T[], order: string[], hidden: string[]): T[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  return groups
    .map((g, i) => ({ g, i }))
    .filter(({ g }) => !hidden.includes(g.id))
    .sort((a, b) => (rank.get(a.g.id) ?? order.length + a.i) - (rank.get(b.g.id) ?? order.length + b.i))
    .map(({ g }) => g);
}

/** 清單排序：點一下依那一欄排，再點一下反過來 */
const SORT_KEYS: { key: string; label: string; dir: 'asc' | 'desc' }[] = [
  { key: 'time', label: '時間', dir: 'desc' },
  { key: 'name', label: '名稱', dir: 'asc' },
  { key: 'uploader', label: '上傳者', dir: 'asc' },
  { key: 'type', label: '類型', dir: 'asc' },
  { key: 'size', label: '大小', dir: 'desc' },
];
type Sort = { key: string; dir: 'asc' | 'desc' };
const SORT_STORE = 'grabit-file-sort';
function readSort(): Sort {
  try {
    const v = JSON.parse(localStorage.getItem(SORT_STORE) ?? 'null') as Sort | null;
    if (v && SORT_KEYS.some((k) => k.key === v.key) && (v.dir === 'asc' || v.dir === 'desc')) return v;
  } catch {
    // 私密瀏覽等情況
  }
  return { key: 'time', dir: 'desc' };
}

const TYPES: [string, string][] = [
  ['', '所有類型'],
  ['pdf', 'PDF'],
  ['document', '文件'],
  ['spreadsheet', '試算表'],
  ['presentation', '簡報'],
  ['image', '照片'],
  ['video', '影片'],
  ['audio', '錄音'],
  ['archive', '壓縮檔'],
];

interface Filters {
  status: string;
  group: string;
  tag: string;
  year: string;
  type: string;
  uploader: string;
  latest: boolean;
}

const EMPTY: Filters = { status: 'all', group: '', tag: '', year: '', type: '', uploader: '', latest: false };

function readQuery(): Filters & { open: number | null } {
  const p = currentUrl().searchParams;
  return {
    status: p.get('status') ?? 'all',
    group: p.get('group') ?? '',
    tag: p.get('tag') ?? '',
    year: p.get('year') ?? '',
    type: p.get('type') ?? '',
    uploader: p.get('uploader') ?? '',
    latest: p.get('latest') === '1',
    open: p.get('open') ? Number(p.get('open')) : null,
  };
}

type UploaderList = { items: Uploader[]; unknown: number };
const SOURCE_LABEL: Record<string, string> = { line: 'LINE', email: 'Email', user: '手動上傳' };

function readPref(key: string, d: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v == null ? d : v === '1';
  } catch {
    return d;
  }
}

/**
 * 可以收合的篩選區塊：項目多的時候先顯示前幾個，可以搜尋或「顯示全部」。
 * 收合時，如果有選中的項目還是會顯示它，才知道目前套用了什麼。收合狀態記在這台裝置。
 */
function FilterSection<T>({
  id,
  title,
  items,
  keyOf,
  isActive,
  render,
  text,
  limit = 6,
  footer,
  pinned,
  action,
}: {
  id: string;
  title: string;
  items: T[];
  keyOf: (t: T) => string;
  isActive: (t: T) => boolean;
  render: (t: T) => ReactNode;
  text: (t: T) => string;
  limit?: number;
  footer?: ReactNode;
  /** 一定排在前面、不受數量限制的項目（例如釘選的上傳者） */
  pinned?: (t: T) => boolean;
  /** 標題旁邊的小按鈕（例如排列群組） */
  action?: ReactNode;
}) {
  const storeKey = `grabit-src-open-${id}`;
  const [open, setOpen] = useState(() => readPref(storeKey, true));
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  if (!items.length && !footer && !action) return null;
  const toggle = () => {
    setOpen(!open);
    try {
      localStorage.setItem(storeKey, open ? '0' : '1');
    } catch {
      // 隱私模式
    }
  };
  const kw = q.trim().toLowerCase();
  const matched = kw ? items.filter((t) => text(t).toLowerCase().includes(kw)) : items;
  const keep = Math.max(limit, pinned ? items.filter(pinned).length : 0);
  let shown = kw || all ? matched : matched.slice(0, keep);
  // 選中的項目就算排在後面也要看得到
  const active = items.filter(isActive);
  for (const t of active) if (!shown.includes(t)) shown = [...shown, t];
  return (
    <div className="src-section">
      <div className="src-head-row">
        <button className="src-head" onClick={toggle} aria-expanded={open}>
          <h4>
            {title}
            {!open && active.length > 0 && <span className="src-dot" aria-label="有套用篩選" />}
          </h4>
          <span className="src-head-n">{items.length || ''}</span>
          <Icon name={open ? 'up' : 'down'} />
        </button>
        {action}
      </div>
      {open ? (
        <>
          {items.length > limit + 2 && <input className="input src-search" type="search" placeholder={`搜尋${title}`} value={q} onChange={(e) => setQ(e.target.value)} aria-label={`搜尋${title}`} />}
          {shown.map((t) => (
            <div key={keyOf(t)}>{render(t)}</div>
          ))}
          {!kw && matched.length > shown.length && (
            <button className="src src-more" onClick={() => setAll(true)}>
              顯示全部 {matched.length} 個
            </button>
          )}
          {all && !kw && matched.length > keep && (
            <button className="src src-more" onClick={() => setAll(false)}>
              只顯示前 {keep} 個
            </button>
          )}
          {kw && !matched.length && <div className="muted small" style={{ padding: '4px 10px' }}>找不到符合的{title}</div>}
          {!kw && footer}
        </>
      ) : (
        active.map((t) => <div key={keyOf(t)}>{render(t)}</div>)
      )}
    </div>
  );
}

export function SourcePanel({
  sources,
  total,
  filters,
  set,
  uploaders,
  onPin,
  onArrange,
}: {
  sources: Sources | null;
  total: number;
  filters: Filters;
  set: (f: Partial<Filters>) => void;
  uploaders: UploaderList | null;
  onPin: (u: Uploader) => void;
  onArrange: () => void;
}) {
  const me = useMe();
  if (!sources) return <Loading />;
  const hidden = me?.prefs?.hiddenGroups ?? [];
  const groups = arrangeGroups(sources.groups, me?.prefs?.groupOrder ?? [], hidden);
  const hiddenCount = sources.groups.length - groups.length;
  const item = (active: boolean, onClick: () => void, label: ReactNode, n: number) => (
    <button className={`src ${active ? 'active' : ''}`} onClick={onClick}>
      {label}
      <span className="n">{n}</span>
    </button>
  );
  // 各個篩選條件可以疊加，從上方的標記單獨清除
  const none = !filters.group && !filters.tag && !filters.year && !filters.uploader;
  const ups = uploaders?.items ?? [];
  const names = new Map<string, number>();
  for (const u of ups) names.set(u.name, (names.get(u.name) ?? 0) + 1);
  const tags = sources.tags.filter((t) => (t.count ?? 0) > 0);
  return (
    <>
      {item(none, () => set({ group: '', tag: '', year: '', uploader: '' }), <strong>全部檔案</strong>, total)}
      <FilterSection
        id="groups"
        title="群組"
        items={groups}
        keyOf={(g) => g.id}
        isActive={(g) => filters.group === g.id}
        text={(g) => g.name ?? ''}
        render={(g) =>
          item(
            filters.group === g.id,
            () => set({ group: filters.group === g.id ? '' : g.id }),
            <>
              <SourceIcon type={g.source_type} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.name || '（未命名）'}</span>
            </>,
            g.count,
          )
        }
        action={
          sources.groups.length > 1 ? (
            <button className="src-action" onClick={onArrange} title={hiddenCount ? `排列／隱藏群組（已隱藏 ${hiddenCount} 個）` : '排列／隱藏群組'} aria-label={hiddenCount ? `排列或隱藏群組，已隱藏 ${hiddenCount} 個` : '排列或隱藏群組'}>
              <Icon name="rules" />
              {hiddenCount > 0 && <span>{hiddenCount}</span>}
            </button>
          ) : undefined
        }
      />
      <FilterSection
        id="uploaders"
        title="上傳者"
        items={ups}
        keyOf={(u) => u.key}
        isActive={(u) => filters.uploader === u.key}
        text={(u) => `${u.name} ${u.display_name ?? ''}`}
        pinned={(u) => u.pinned}
        render={(u) => (
          <div className={`src src-row ${filters.uploader === u.key ? 'active' : ''}`}>
            <button className="src-main" onClick={() => set({ uploader: filters.uploader === u.key ? '' : u.key })}>
              <span className="src-name">
                {u.name}
                {(names.get(u.name) ?? 0) > 1 && (
                  <small>
                    {SOURCE_LABEL[u.source] ?? u.source}・…{u.key.slice(-4)}
                  </small>
                )}
              </span>
            </button>
            <button className={`src-pin ${u.pinned ? 'on' : ''}`} onClick={() => onPin(u)} aria-label={u.pinned ? `取消釘選 ${u.name}` : `釘選 ${u.name}`} title={u.pinned ? '取消釘選' : '釘選到最上面'}>
              {u.pinned ? '★' : '☆'}
            </button>
            <span className="n">{u.count}</span>
          </div>
        )}
        footer={
          (uploaders?.unknown ?? 0) > 0
            ? item(filters.uploader === 'unknown', () => set({ uploader: filters.uploader === 'unknown' ? '' : 'unknown' }), <span className="muted">未知上傳者</span>, uploaders!.unknown)
            : undefined
        }
      />
      <FilterSection
        id="tags"
        title="標籤"
        items={tags}
        keyOf={(t) => `t${t.id}`}
        isActive={(t) => filters.tag === String(t.id)}
        text={(t) => t.name}
        limit={8}
        render={(t) => item(filters.tag === String(t.id), () => set({ tag: filters.tag === String(t.id) ? '' : String(t.id) }), `# ${t.name}`, t.count ?? 0)}
      />
      {sources.years.length > 1 && (
        <FilterSection
          id="years"
          title="年度"
          items={sources.years}
          keyOf={(y) => `y${y.year}`}
          isActive={(y) => filters.year === y.year}
          text={(y) => y.year}
          render={(y) => item(filters.year === y.year, () => set({ year: filters.year === y.year ? '' : y.year }), `${y.year} 年`, y.count)}
        />
      )}
    </>
  );
}

export function FileRow({ f, selecting, selected, onToggle, onOpen, draggable }: { f: FileItem; selecting: boolean; selected: boolean; onToggle: () => void; onOpen: () => void; draggable?: boolean }) {
  const press = useRef<number | null>(null);
  const me = useMe();
  const show = new Set(me?.fileFields ?? DEFAULT_FILE_FIELDS);
  // 失敗的檔案不管設定如何都顯示錯誤原因
  const meta: ReactNode[] = [];
  if (show.has('group')) meta.push(<span key="g"><SourceIcon type={f.source} /> {f.group_name}</span>);
  if (show.has('uploader') && f.uploader_name) meta.push(f.uploader_name);
  if (f.status === 'failed') meta.push(f.error ?? '處理失敗');
  else if (show.has('folder')) meta.push(f.folder_path ?? '等待處理');
  if (show.has('storage') && f.storage_name) meta.push(f.storage_name);
  if (show.has('time')) meta.push(formatTime(f.received_at));
  if (show.has('size') && f.size != null) meta.push(formatBytes(f.size));
  const version = show.has('version') && f.version_label;
  const tags = show.has('tags') ? f.tags : [];
  return (
    <div
      className="item"
      role="button"
      tabIndex={0}
      draggable={draggable && f.status === 'done'}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-grabit-file', String(f.id));
        e.dataTransfer.effectAllowed = 'move';
      }}
      onClick={() => (selecting ? onToggle() : onOpen())}
      onKeyDown={(e) => e.key === 'Enter' && (selecting ? onToggle() : onOpen())}
      onTouchStart={() => {
        if (selecting) return;
        press.current = window.setTimeout(() => {
          onToggle();
          navigator.vibrate?.(15);
          press.current = null;
        }, 500);
      }}
      onTouchEnd={() => press.current && clearTimeout(press.current)}
      onTouchMove={() => press.current && clearTimeout(press.current)}
    >
      {selecting && <input type="checkbox" className="cb" checked={selected} onChange={onToggle} onClick={(e) => e.stopPropagation()} aria-label="選取" />}
      <FileIcon ext={f.ext} type={f.message_type} />
      <div className="grow">
        <div className="title">{f.stored_name ?? f.original_name}</div>
        {meta.length > 0 && (
          <div className="meta">
            {meta.map((m, i) => (
              <span key={i}>
                {i > 0 && ' · '}
                {m}
              </span>
            ))}
          </div>
        )}
        {show.has('summary') && f.ai_summary && <div className="meta file-summary">{f.ai_summary}</div>}
        {(tags.length > 0 || version) && (
          <div className="sub">
            {version && <span className="version-pill">{f.version_label}{f.version_count > 1 ? ` · 共 ${f.version_count} 版` : ''}</span>}
            {tags.slice(0, 4).map((t) => (
              <TagChip key={t.id} tag={t} />
            ))}
          </div>
        )}
      </div>
      {(show.has('status') || f.status === 'failed') && <StatusBadge file={f} />}
    </div>
  );
}

export function Files() {
  const toast = useToast();
  const me = useMe();
  const editable = canEdit(me);
  const afterMove = useAfterMove();
  const initial = useMemo(readQuery, []);
  const [filters, setFilters] = useState<Filters>(initial);
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<FileItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [openId, setOpenId] = useState<number | null>(initial.open);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [batchMove, setBatchMove] = useState(false);
  const [bulkLabel, setBulkLabel] = useState(false);
  const [filterSheet, setFilterSheet] = useState(false);
  const [arrange, setArrange] = useState(false);
  const [sort, setSortState] = useState<Sort>(readSort);
  const setSort = (key: string) => {
    const def = SORT_KEYS.find((k) => k.key === key)!;
    const next: Sort = sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: def.dir };
    setSortState(next);
    try {
      localStorage.setItem(SORT_STORE, JSON.stringify(next));
    } catch {
      // 存不了就只套用這一次
    }
  };
  const [uploading, setUploading] = useState(false);
  const [aliasDraft, setAliasDraft] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const stats = useLoad(() => api<Stats>('/stats'), [tick]);
  const sources = useLoad(() => api<Sources>('/sources'), [tick]);
  const uploaders = useLoad(() => api<UploaderList>('/uploaders'), [tick]);
  const folders = useLoad(() => api<{ items: { path: string }[] }>('/folders'), [tick]);
  const folderList = [...new Set(folders.data?.items.map((f) => f.path) ?? [])];
  const set = (f: Partial<Filters>) => setFilters((cur) => ({ ...cur, ...f }));
  // 管理員挑選的分頁；從總覽等地方連進來的狀態（例如待分類）就算沒有被挑選，也暫時顯示出來
  const shownKeys = me?.fileTabs ?? ['all', 'ai_review', 'failed', 'duplicate'];
  const visibleTabs = TABS.filter((t) => shownKeys.includes(t.key) || t.key === filters.status);

  // 從別的地方連進來（例如檔案資訊的「看這個人的所有檔案」）時，套用網址上的篩選
  useEffect(() => {
    const onNav = () => {
      if (!currentUrl().pathname.startsWith('/files')) return;
      const { open, ...next } = readQuery();
      setFilters(next);
      setOpenId(open);
    };
    window.addEventListener('grabit-nav', onNav);
    window.addEventListener('popstate', onNav);
    return () => {
      window.removeEventListener('grabit-nav', onNav);
      window.removeEventListener('popstate', onNav);
    };
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setQuery(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v && v !== 'all') p.set(k, v === true ? '1' : String(v));
    if (openId) p.set('open', String(openId));
    const s = p.toString();
    replaceUrl(`/files${s ? `?${s}` : ''}`);
  }, [filters, openId]);

  const load = async (offset: number) => {
    setLoading(true);
    try {
      const p = new URLSearchParams({ status: filters.status, q: query, offset: String(offset), limit: '50', sort: sort.key, dir: sort.dir });
      for (const k of ['group', 'tag', 'year', 'type', 'uploader'] as const) if (filters[k]) p.set(k, filters[k]);
      if (filters.latest) p.set('latest', '1');
      const r = await api<{ items: FileItem[]; hasMore: boolean }>(`/files?${p}`);
      setItems((prev) => (offset ? [...prev, ...r.items] : r.items));
      setHasMore(r.hasMore);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(0);
    setSelected(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, query, tick, sort]);

  const refresh = () => setTick((t) => t + 1);
  const toggle = (id: number) => {
    setSelecting(true);
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };

  const batchDelete = async () => {
    if (!(await ask(`確定要刪除 ${selected.size} 個檔案？雲端上的檔案會移到垃圾桶（可以救回）。`))) return;
    try {
      const r = await api<{ deleted: number }>('/files/delete', { method: 'POST', json: { ids: [...selected] } });
      toast(`已刪除 ${r.deleted} 個檔案`);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
    setSelecting(false);
    refresh();
  };

  const upload = async (list: FileList | null) => {
    if (!list?.length) return;
    setUploading(true);
    let ok = 0;
    for (const file of Array.from(list)) {
      const fd = new FormData();
      fd.append('file', file);
      try {
        const r = await api<{ status: string; folder: string; error?: string }>('/upload', { method: 'POST', body: fd });
        if (r.status === 'failed') toast(`${file.name}：${r.error}`, 'error');
        else ok++;
      } catch (e) {
        toast(`${file.name}：${(e as Error).message}`, 'error');
      }
    }
    setUploading(false);
    if (ok) toast(`已上傳並歸檔 ${ok} 個檔案`);
    refresh();
  };

  const activeChips: { label: string; clear: () => void }[] = [];
  const g = sources.data?.groups.find((x) => x.id === filters.group);
  if (g) activeChips.push({ label: g.name, clear: () => set({ group: '' }) });
  const t = sources.data?.tags.find((x) => String(x.id) === filters.tag);
  if (t) activeChips.push({ label: `#${t.name}`, clear: () => set({ tag: '' }) });
  if (filters.year) activeChips.push({ label: `${filters.year} 年`, clear: () => set({ year: '' }) });
  const up = filters.uploader === 'unknown' ? null : uploaders.data?.items.find((x) => x.key === filters.uploader);
  if (filters.uploader) activeChips.push({ label: `上傳者：${filters.uploader === 'unknown' ? '未知' : (up?.name ?? '…')}`, clear: () => set({ uploader: '' }) });
  if (filters.type) activeChips.push({ label: TYPES.find(([k]) => k === filters.type)?.[1] ?? filters.type, clear: () => set({ type: '' }) });

  const pin = async (u: Uploader) => {
    try {
      await api(`/uploaders/${encodeURIComponent(u.key)}/pin`, { method: 'PUT', json: { pinned: !u.pinned } });
      uploaders.reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const saveAlias = async (u: Uploader) => {
    try {
      await api(`/uploaders/${encodeURIComponent(u.key)}`, { method: 'PATCH', json: { alias: aliasDraft ?? '' } });
      toast('已更新顯示名稱，舊檔案也會跟著顯示新名稱');
      setAliasDraft(null);
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>檔案</h1>
          <p>所有群組、Email 與手動上傳的檔案集中管理</p>
        </div>
        <div className="row">
          {editable && (
            <>
              <input ref={fileInput} type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
              <button className="btn sm" disabled={uploading} onClick={() => fileInput.current?.click()}>
                <Icon name="upload" />
                {uploading ? '上傳中…' : '上傳'}
              </button>
              <button
                className="btn sm"
                onClick={() => {
                  setSelecting((v) => !v);
                  setSelected(new Set());
                }}
              >
                {selecting ? '取消選取' : '選取'}
              </button>
            </>
          )}
        </div>
      </div>

      <div className="files-layout">
        <aside className="source-panel card card-pad">
          <SourcePanel sources={sources.data} total={stats.data?.archived ?? 0} filters={filters} set={set} uploaders={uploaders.data} onPin={pin} onArrange={() => setArrange(true)} />
        </aside>
        <div>
          <div className="tabs" role="tablist">
            {visibleTabs.map((tab) => {
              const n = 'count' in tab && stats.data ? (stats.data[tab.count] as number) : 0;
              return (
                <button key={tab.key} role="tab" aria-selected={filters.status === tab.key} className={`tab ${filters.status === tab.key ? 'active' : ''}`} onClick={() => set({ status: tab.key })}>
                  {tab.label}
                  {n > 0 && <span className="n">{n}</span>}
                </button>
              );
            })}
          </div>
          <div className="row" style={{ marginBottom: 10 }}>
            <div className="grow" style={{ position: 'relative', minWidth: 180 }}>
              <input className="input" type="search" placeholder={me?.fullText ? '搜尋檔名、內文、摘要、標籤…' : '搜尋檔名、資料夾、標籤…'} value={q} onChange={(e) => setQ(e.target.value)} style={{ paddingLeft: 36 }} />
              <span style={{ position: 'absolute', left: 11, top: 11, width: 18, height: 18, color: 'var(--muted)' }}>
                <Icon name="search" />
              </span>
            </div>
            <button className="btn filter-button" onClick={() => setFilterSheet(true)}>
              <Icon name="filter" />
              來源
            </button>
            <select className="select" style={{ width: 'auto' }} value={filters.type} onChange={(e) => set({ type: e.target.value })} aria-label="檔案類型">
              {TYPES.map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <label className="check small">
              <Switch checked={filters.latest} onChange={(v) => set({ latest: v })} label="只顯示最新版本" />
              只看最新版本
            </label>
          </div>
          {filters.uploader && (
            <div className="uploader-head card card-pad">
              <div className="grow">
                {aliasDraft != null && up ? (
                  <form
                    className="row"
                    style={{ gap: 6, flexWrap: 'nowrap', marginBottom: 6 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveAlias(up);
                    }}
                  >
                    <input className="input" value={aliasDraft} onChange={(e) => setAliasDraft(e.target.value)} placeholder={up.display_name ?? '顯示名稱'} maxLength={40} autoFocus aria-label="顯示名稱" />
                    <button className="btn sm primary" type="submit">
                      儲存
                    </button>
                    <button className="btn sm" type="button" onClick={() => setAliasDraft(null)}>
                      取消
                    </button>
                  </form>
                ) : (
                  <h2>{filters.uploader === 'unknown' ? '未知上傳者的檔案' : `${up?.name ?? '…'} 的檔案`}</h2>
                )}
                <p className="muted small">
                  {filters.uploader === 'unknown'
                    ? `${uploaders.data?.unknown ?? 0} 份檔案 · 舊的檔案或來源沒有提供身分，不會依名稱合併`
                    : up
                      ? `${up.count} 份檔案 · 跨 ${up.groups} 個群組 · ${SOURCE_LABEL[up.source] ?? up.source}${up.alias && up.display_name ? ` · 原名「${up.display_name}」` : ''}`
                      : ''}
                </p>
              </div>
              {up && (
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn sm" onClick={() => pin(up)}>
                    {up.pinned ? '★ 已釘選' : '☆ 釘選'}
                  </button>
                  {editable && aliasDraft == null && (
                    <button className="btn sm" onClick={() => setAliasDraft(up.alias ?? '')}>
                      改顯示名稱
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {activeChips.length > 0 && (
            <div className="active-filters">
              {activeChips.map((c) => (
                <TagChip key={c.label} tag={{ name: c.label }} onRemove={c.clear} />
              ))}
            </div>
          )}

          {selecting && (
            <div className="selectbar">
              <span className="grow">已選 {selected.size} 個</span>
              <button className="btn sm" disabled={!selected.size} onClick={() => setBatchMove(true)}>
                移動到…
              </button>
              <button className="btn sm" disabled={!selected.size} onClick={() => setBulkLabel(true)}>
                加標籤…
              </button>
              <button className="btn sm" disabled={!selected.size} onClick={batchDelete}>
                刪除
              </button>
            </div>
          )}

          {error && <ErrorBox message={error} onRetry={refresh} />}
          <div className="card">
            <div className="sort-bar" role="group" aria-label="排序">
              <span className="muted">排序</span>
              {SORT_KEYS.map((k) => {
                const on = sort.key === k.key;
                return (
                  <button key={k.key} className={on ? 'on' : ''} onClick={() => setSort(k.key)} aria-pressed={on} title={on ? `目前依${k.label}${sort.dir === 'asc' ? '由小到大' : '由大到小'}排列，再點一下反過來` : `依${k.label}排列`}>
                    {k.label}
                    {on && <Icon name={sort.dir === 'asc' ? 'up' : 'down'} />}
                  </button>
                );
              })}
            </div>
            {loading && !items.length ? (
              <Loading />
            ) : items.length === 0 ? (
              <Empty title={query ? '找不到符合的檔案' : filters.status === 'unsorted' ? '沒有待分類的檔案' : '這裡還沒有檔案'}>
                {query && !me?.fullText && '試試別的關鍵字。'}
              </Empty>
            ) : (
              <ul className="list">
                {items.map((f) => (
                  <li key={f.id}>
                    <FileRow f={f} selecting={selecting} selected={selected.has(f.id)} onToggle={() => toggle(f.id)} onOpen={() => setOpenId(f.id)} />
                  </li>
                ))}
              </ul>
            )}
            {hasMore && (
              <div style={{ padding: 12, textAlign: 'center', borderTop: '1px solid var(--border)' }}>
                <button className="btn sm" disabled={loading} onClick={() => load(items.length)}>
                  {loading ? '載入中…' : '載入更多'}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {openId != null && <FileSheet id={openId} folders={folderList} onClose={() => setOpenId(null)} onChanged={refresh} />}
      {filterSheet && (
        <Sheet title="篩選來源" onClose={() => setFilterSheet(false)}>
          <div className="filter-sheet">
            <SourcePanel
              sources={sources.data}
              total={stats.data?.archived ?? 0}
              filters={filters}
              set={(f) => {
                set(f);
                setFilterSheet(false);
              }}
              uploaders={uploaders.data}
              onPin={pin}
              onArrange={() => {
                setFilterSheet(false);
                setArrange(true);
              }}
            />
          </div>
        </Sheet>
      )}
      {arrange && sources.data && <ArrangeGroups groups={sources.data.groups} onClose={() => setArrange(false)} onSaved={refresh} />}
      {bulkLabel && (
        <BulkLabel
          ids={[...selected]}
          onClose={() => setBulkLabel(false)}
          onDone={(msg) => {
            setBulkLabel(false);
            setSelecting(false);
            toast(msg);
            refresh();
          }}
        />
      )}
      {batchMove && (
        <BatchMove
          ids={[...selected]}
          folders={folderList}
          onClose={() => setBatchMove(false)}
          onDone={(r) => {
            setBatchMove(false);
            setSelecting(false);
            afterMove(`已移動 ${r.moved} 個檔案`, r, refresh);
            refresh();
          }}
        />
      )}
    </>
  );
}

/** 每個人自己排列、隱藏檔案頁「群組」篩選裡的群組（存在帳號裡，換裝置也一樣） */
function ArrangeGroups({ groups, onClose, onSaved }: { groups: Sources['groups']; onClose: () => void; onSaved: () => void }) {
  const me = useMe();
  const toast = useToast();
  const order = me?.prefs?.groupOrder ?? [];
  const [list, setList] = useState(() => arrangeGroups(groups, order, []));
  const [hidden, setHidden] = useState<string[]>(() => me?.prefs?.hiddenGroups ?? []);
  const [busy, setBusy] = useState(false);
  const move = (i: number, d: -1 | 1) =>
    setList((l) => {
      const n = [...l];
      const j = i + d;
      if (j < 0 || j >= n.length) return l;
      [n[i], n[j]] = [n[j]!, n[i]!];
      return n;
    });
  const save = async (next: { groupOrder: string[]; hiddenGroups: string[] }) => {
    setBusy(true);
    try {
      await api('/me/prefs', { method: 'PUT', json: next });
      window.dispatchEvent(new Event('grabit-me-changed'));
      toast('已更新群組的排列');
      onSaved();
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(false);
    }
  };
  return (
    <Sheet
      title="排列／隱藏群組"
      onClose={onClose}
      actions={
        <>
          <button className="btn ghost" disabled={busy} onClick={() => save({ groupOrder: [], hiddenGroups: [] })}>
            恢復預設
          </button>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" disabled={busy} onClick={() => save({ groupOrder: list.map((g) => g.id), hiddenGroups: hidden.filter((id) => list.some((g) => g.id === id)) })}>
            儲存
          </button>
        </>
      }
    >
      <p className="muted small" style={{ marginTop: 0 }}>
        只影響你自己，其他成員不受影響。隱藏的群組連同它的檔案都不會出現在檔案清單、搜尋結果和總覽的數字裡；從「群組」頁點檔案數，或在「資料夾」檢視（雲端上的實際位置），還是看得到。
      </p>
      <ul className="arrange-list">
        {list.map((g, i) => {
          const off = hidden.includes(g.id);
          return (
            <li key={g.id} className={off ? 'off' : ''}>
              <label className="check-row grow">
                <input type="checkbox" checked={!off} onChange={() => setHidden((h) => (off ? h.filter((x) => x !== g.id) : [...h, g.id]))} aria-label={`顯示 ${g.name}`} />
                <SourceIcon type={g.source_type} />
                <span className="arrange-name">{g.name || '（未命名）'}</span>
                <span className="muted small">{g.count}</span>
              </label>
              <button className="btn sm ghost icon" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`把 ${g.name} 往上移`}>
                <Icon name="up" />
              </button>
              <button className="btn sm ghost icon" disabled={i === list.length - 1} onClick={() => move(i, 1)} aria-label={`把 ${g.name} 往下移`}>
                <Icon name="down" />
              </button>
            </li>
          );
        })}
      </ul>
    </Sheet>
  );
}

export function BatchMove({ ids, folders, onClose, onDone }: { ids: number[]; folders: string[]; onClose: () => void; onDone: (r: { moved: number; batchId: string; suggestion: null }) => void }) {
  const toast = useToast();
  const [folder, setFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      const r = await api<{ moved: number; errors: string[]; batchId: string; suggestion: null }>('/files/move', { method: 'POST', json: { ids, folderPath: folder } });
      if (r.errors.length) toast(`${r.errors.length} 個檔案移動失敗：${r.errors[0]}`, 'error');
      onDone(r);
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(false);
    }
  };
  return (
    <Sheet
      title={`移動 ${ids.length} 個檔案`}
      onClose={onClose}
      actions={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="btn primary" disabled={busy || !folder.trim()} onClick={go}>
            {busy ? '移動中…' : '移動'}
          </button>
        </>
      }
    >
      <label className="field">
        <span>目標資料夾</span>
        <FolderInput value={folder} onChange={setFolder} folders={folders} autoFocus />
        <small>只會移動已歸檔的檔案。手動移動過的檔案，之後重新套用規則時不會被搬走。</small>
      </label>
    </Sheet>
  );
}

/** 多選後一次加標籤 */
export function BulkLabel({ ids, onClose, onDone }: { ids: number[]; onClose: () => void; onDone: (msg: string) => void }) {
  const toast = useToast();
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const addTags = tags
    .split(/[,，、]/)
    .map((t) => t.trim())
    .filter(Boolean);
  const go = async () => {
    setBusy(true);
    try {
      const body: Record<string, unknown> = { ids };
      if (addTags.length) body.addTags = addTags;
      const r = await api<{ updated: number }>('/files/bulk', { method: 'POST', json: body });
      onDone(`已更新 ${r.updated} 個檔案`);
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(false);
    }
  };
  return (
    <Sheet
      title={`替 ${ids.length} 個檔案加標籤`}
      onClose={onClose}
      actions={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" disabled={busy || !addTags.length} onClick={go}>
            套用
          </button>
        </>
      }
    >
      <label className="field">
        <span>加上標籤</span>
        <input className="input" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="例：期末報告, FY115" />
        <small>多個用逗號分隔；原本的標籤會保留</small>
      </label>
    </Sheet>
  );
}
