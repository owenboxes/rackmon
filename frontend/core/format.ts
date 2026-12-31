import type {GoalStatus, TaskStatus} from '../../shared/app-api.js';
import type {Lang} from '../i18n/dict.js';

const UNITS = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]] as const;
/** "3분 전", "in 2 hours". Under a minute reads as now. */
export function relativeTime(at: string | number, now: number, lang: Lang): string {
  const seconds = (new Date(at).getTime() - now) / 1000;
  if (!Number.isFinite(seconds)) return '';
  const format = new Intl.RelativeTimeFormat(lang, {numeric: 'auto'});
  for (const [unit, size] of UNITS) if (Math.abs(seconds) >= size) return format.format(Math.trunc(seconds / size), unit);
  return format.format(0, 'second');
}
export const money = (usd: number) => new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD'}).format(usd);

/** 'ok' is a connection that works; no goal or task has it. */
export type StatusKind = 'work' | 'done' | 'wait' | 'fail' | 'idle' | 'ok';
const KINDS: Record<GoalStatus | TaskStatus, StatusKind> = {planning: 'work', running: 'work', landing: 'work', queued: 'idle',
  pending: 'idle', stopped: 'idle', waiting: 'wait', paused: 'wait', 'needs-user': 'wait', unchecked: 'wait', checked: 'idle',
  blocked: 'fail', failed: 'fail', done: 'done', applied: 'done'};
/** Only real success is 'done'. */
export const statusKind = (status: GoalStatus | TaskStatus): StatusKind => KINDS[status];
