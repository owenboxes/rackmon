// What a reading may claim on screen. No React, so that it is tested alone.
import type {AccountLimit, AccountView, AccountWindow} from '../../shared/app-api.js';
import type {Lang} from '../i18n/dict.js';

export type Level = 'normal' | 'warn' | 'bad';
export const level = (percentLeft: number): Level => percentLeft <= 5 ? 'bad' : percentLeft <= 20 ? 'warn' : 'normal';

/** Percent left, or null when unknown. Checked here too: a reset time can pass between two reads. */
export function left(window: AccountWindow, now: number): number | null {
  if (!window || !('usedPercent' in window) || !(Date.parse(window.validUntil) > now)) return null;
  return Math.floor(100 - window.usedPercent + 1e-6);
}

/** The least a limit has left; Infinity when nothing is known. */
export const lowest = (limit: AccountLimit, now: number) => Math.min(left(limit.fivehour, now) ?? Infinity, left(limit.weekly, now) ?? Infinity);

/** The limit the icon shows. Of several, the one with less left. */
export function shown(view: AccountView | undefined, now: number): AccountLimit {
  const limits = view?.limits ?? [];
  return limits.length ? limits.reduce((a, b) => lowest(b, now) < lowest(a, now) ? b : a) : {fivehour: null, weekly: null};
}

export const ROOM = 4;
/** What the dock has room for: everything when it fits, otherwise those with the least left first. */
export function fit<T>(entries: T[], least: (entry: T) => number): {rows: T[]; hidden: number} {
  if (entries.length <= ROOM) return {rows: entries, hidden: 0};
  // Not a - b: two unknowns are both Infinity.
  const sorted = [...entries].sort((a, b) => least(a) < least(b) ? -1 : least(a) > least(b) ? 1 : 0);
  return {rows: sorted.slice(0, ROOM), hidden: entries.length - ROOM};
}

/** When the oldest number of a limit was read; without a number, when it was last read at all. */
export function readTime(limit: AccountLimit): number | null {
  const windows = [limit.fivehour, limit.weekly].filter(w => w !== null);
  const numbers = windows.filter(w => 'usedPercent' in w);
  if (numbers.length) return Math.min(...numbers.map(w => Date.parse(w.readAt)));
  return windows.length ? Math.max(...windows.map(w => Date.parse(w.readAt))) : null;
}

/** "16:40" today, with the date on another day. Local time. */
export function clockText(at: string, now: number, lang: Lang): string {
  const date = new Date(at), today = date.toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(lang, {...(today ? {} : {month: 'short', day: 'numeric'}),
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(date);
}
