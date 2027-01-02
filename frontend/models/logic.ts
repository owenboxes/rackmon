// Pure helpers and safety invariants for the Models screen.
import type {DownloadView, Fit, ModelRow, ModelsView, ModelUse} from '../../shared/models.js';
import type {Lang} from '../i18n/dict.js';

export type UseFilter = 'all' | ModelUse;
export type SortOrder = 'fit' | 'downloads' | 'likes' | 'newest';

const FIT_ORDER: Record<Fit, number> = {good: 0, fair: 1, slow: 2, hard: 3, unknown: 4};
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** An unfinished, stopped, or failed download NEVER counts as downloaded, even if installed is present. */
export const isDownloaded = (row: ModelRow): boolean => row.installed !== null && row.download === null;
/** Server-reported metadata from an installed model wins over catalog values. */
export const effectiveVision = (row: ModelRow): boolean | null => row.installed ? row.installed.vision : row.info ? row.info.vision : null;
export const effectiveTools = (row: ModelRow): boolean | null => row.installed ? row.installed.tools : row.info ? row.info.tools : null;
export const effectiveBytes = (row: ModelRow): number | null => row.installed ? row.installed.bytes : row.info ? row.info.bytes : null;
export const effectiveContext = (row: ModelRow): number | null => row.installed?.context ?? row.info?.context ?? null;

/** True when our own coding benchmark showed the model failed more than half of runs. */
export const failedMostCoding = (row: ModelRow): boolean => {
  const coding = row.info?.coding;
  return !!coding && coding.runs > 0 && coding.passed * 2 < coding.runs;
};

/** Poll once a second ONLY while a download is actively running or a model test is running. */
export const needsPolling = (view: ModelsView | undefined): boolean =>
  !!view?.models.some(row => row.download?.state === 'running' || row.testing);

export function ollamaState(view: ModelsView): 'ready' | 'stopped' | 'missing' | 'unknown' {
  if (!view.servers.length) return 'unknown';
  return view.servers.find(s => s.id === 'ollama')?.state ?? 'missing';
}

/** Clamped 0..99 while download is not done so an unfinished download never displays as 100% complete. */
export function downloadPercent(download: DownloadView): number | null {
  if (download.total === null || !Number.isFinite(download.total) || download.total <= 0) return null;
  const ratio = Math.max(0, download.done / download.total);
  return Math.min(99, Math.floor(ratio * 100));
}

export function filterAndSort(models: ModelRow[],
  filter: {query: string; use: UseFilter; vision: boolean; sort: SortOrder}): ModelRow[] {
  const needle = filter.query.trim().toLowerCase();
  const indexed = models.map((row, index) => ({row, index})).filter(({row}) => {
    if (filter.use !== 'all' && row.info?.use !== filter.use) return false;
    if (filter.vision && effectiveVision(row) !== true) return false;
    if (!needle) return true;
    const hay = `${row.id} ${row.info?.maker ?? ''} ${row.server}`.toLowerCase();
    return hay.includes(needle);
  });
  indexed.sort((a, b) => {
    if (filter.sort === 'fit') {
      const diff = FIT_ORDER[a.row.fit] - FIT_ORDER[b.row.fit];
      if (diff !== 0) return diff;
    } else if (filter.sort === 'downloads') {
      const aVal = a.row.info?.downloads?.count ?? null, bVal = b.row.info?.downloads?.count ?? null;
      if ((aVal === null) !== (bVal === null)) return aVal === null ? 1 : -1;
      if (aVal !== null && bVal !== null && aVal !== bVal) return bVal - aVal;
    } else if (filter.sort === 'likes') {
      const aVal = a.row.info?.likes?.count ?? null, bVal = b.row.info?.likes?.count ?? null;
      if ((aVal === null) !== (bVal === null)) return aVal === null ? 1 : -1;
      if (aVal !== null && bVal !== null && aVal !== bVal) return bVal - aVal;
    } else if (filter.sort === 'newest') {
      const da = a.row.info?.released.date ?? '', db = b.row.info?.released.date ?? '';
      if (da !== db) return db.localeCompare(da);
    }
    return a.index - b.index;
  });
  return indexed.map(item => item.row);
}

/** Returns the trimmed custom model name when typed text does not match any existing Ollama model exactly. */
export function canCustomDownload(models: ModelRow[], query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  return models.some(m => m.server === 'ollama' && m.id.toLowerCase() === lower) ? null : trimmed;
}

export function formatBytes(bytes: number | null | undefined, unknownText: string): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return unknownText;
  if (bytes === 0) return '0GB';
  if (bytes < GIB) return `${Math.max(1, Math.round(bytes / MIB))}MB`;
  const gb = bytes / GIB;
  const rounded = Math.round(gb * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}GB`;
}

export function gpuSummary(gpu: ModelsView['pc']['gpu'], t: {
  unknown: string;
  gpuShared: string;
  gpuCores(cores: number): string;
  gpuValue(name: string, total: string, free: string): string;
}): string {
  if (!gpu) return t.unknown;
  if (gpu.shared) {
    return [gpu.name, ...(gpu.cores && Number.isFinite(gpu.cores) && gpu.cores > 0 ? [t.gpuCores(gpu.cores)] : []), t.gpuShared].join(' · ');
  }
  return gpu.total > 0 ? t.gpuValue(gpu.name, formatBytes(gpu.total, t.unknown), formatBytes(gpu.free, t.unknown)) : gpu.name;
}

export type MemoryBreakdown = {
  total: number;
  shared: boolean;
  gpu: {used: number; free: number; total: number} | null;
  ramUsed: number;
  ramTotal: number | null;
  hard: boolean;
};

/** Splits estimated needBytes across free GPU memory and normal memory, or keeps shared memory as one pool. */
export function memoryBreakdown(row: Pick<ModelRow, 'needBytes' | 'fit'>, pc: ModelsView['pc']): MemoryBreakdown | null {
  if (row.needBytes === null || !Number.isFinite(row.needBytes) || row.needBytes < 0) return null;
  const ramTotal = pc.memory > 0 && Number.isFinite(pc.memory) ? pc.memory : null;
  if (!pc.gpu) {
    return {total: row.needBytes, shared: false, gpu: null, ramUsed: row.needBytes, ramTotal, hard: row.fit === 'hard'};
  }
  const free = Math.max(0, pc.gpu.free);
  const total = Math.max(0, pc.gpu.total);
  if (pc.gpu.shared) {
    return {total: row.needBytes, shared: true, gpu: {used: row.needBytes, free, total}, ramUsed: 0, ramTotal, hard: row.fit === 'hard'};
  }
  const gpuUsed = Math.min(row.needBytes, free);
  const ramUsed = Math.max(0, row.needBytes - gpuUsed);
  return {total: row.needBytes, shared: false, gpu: {used: gpuUsed, free, total}, ramUsed, ramTotal, hard: row.fit === 'hard'};
}

export function formatCount(count: number, lang: Lang): string {
  if (lang === 'ko') {
    if (count >= 1e8) return (count / 1e8).toFixed(1).replace(/\.0$/, '') + '억';
    if (count >= 1e4) return Math.round(count / 1e4).toLocaleString('ko-KR') + '만';
    return count.toLocaleString('ko-KR');
  }
  if (count >= 1e6) return (count / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (count >= 1e3) return Math.round(count / 1e3).toLocaleString('en-US') + 'K';
  return count.toLocaleString('en-US');
}

export function formatLikes(count: number, lang: Lang): string {
  if (lang === 'ko') {
    if (count >= 1e4) return (count / 1e4).toFixed(1).replace(/\.0$/, '') + '만';
    return count.toLocaleString('ko-KR');
  }
  if (count >= 1e6) return (count / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (count >= 1e4) return (count / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return count.toLocaleString('en-US');
}

export const formatYearMonth = (date: string): string => date.slice(0, 7).replace('-', '.');

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
export function formatReleaseShort(released: {date: string; basis: 'announced' | 'registered'}, lang: Lang): string {
  const m = /^(\d{4})-(\d{2})/.exec(released.date);
  if (lang === 'ko') {
    const ym = m ? `${m[1]}.${m[2]}` : released.date;
    return released.basis === 'registered' ? `${ym} 등록` : `${ym} 출시`;
  }
  const month = m ? EN_MONTHS[Number(m[2]) - 1] : undefined;
  const when = m && month ? `${month} ${m[1]}` : released.date;
  return released.basis === 'registered' ? `Listed ${when}` : `Released ${when}`;
}

export function formatContext(tokens: number): string {
  if (tokens >= 1024 * 1024) return `${Math.round(tokens / (1024 * 1024))}M`;
  if (tokens >= 1024) return `${Math.round(tokens / 1024)}K`;
  return String(tokens);
}

export function formatDurationLeft(seconds: number | null, lang: Lang): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) {
    const s = Math.ceil(seconds);
    return lang === 'ko' ? `${s}초 남음` : `${s}s left`;
  }
  if (seconds < 3600) {
    let m = Math.floor(seconds / 60), s = Math.round(seconds % 60);
    if (s === 60) {m++; s = 0;}
    if (lang === 'ko') return s ? `${m}분 ${s}초 남음` : `${m}분 남음`;
    return s ? `${m}m ${s}s left` : `${m}m left`;
  }
  let h = Math.floor(seconds / 3600), m = Math.round((seconds % 3600) / 60);
  if (m === 60) {h++; m = 0;}
  if (lang === 'ko') return m ? `${h}시간 ${m}분 남음` : `${h}시간 남음`;
  return m ? `${h}h ${m}m left` : `${h}h left`;
}
