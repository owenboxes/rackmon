// What a reading may claim on screen. No React, so that it is tested alone.
import type {AccountLimit, AccountMonthlyWindow, AccountView, AccountWindow, AiUsage, UsageSource} from '../../shared/app-api.js';
import type {Lang} from '../i18n/dict.js';

export type Level = 'normal' | 'warn' | 'bad';
export const level = (percentLeft: number): Level => percentLeft <= 5 ? 'bad' : percentLeft <= 20 ? 'warn' : 'normal';

export type MonthlyState =
  | {kind: 'unlimited'; resetsAt: string | null; readAt: string}
  | {kind: 'percent'; percent: number; over: boolean; resetsAt: string | null; readAt: string}
  | {kind: 'unknown'};

/** True when a limit represents a monthly-only allowance (no 5-hour or weekly window). */
export const isMonthly = (limit: AccountLimit) => limit.monthly !== undefined;

/** Monthly allowance state, or unknown when missing, failed, or past validUntil. */
export function monthlyState(window: AccountMonthlyWindow | undefined, now: number): MonthlyState {
  if (!window || !('validUntil' in window) || !(Date.parse(window.validUntil) > now)) return {kind: 'unknown'};
  if ('unlimited' in window) return {kind: 'unlimited', resetsAt: window.resetsAt, readAt: window.readAt};
  const percent = Math.max(0, Math.min(100, Math.floor(100 - window.usedPercent + 1e-6)));
  return {kind: 'percent', percent, over: window.over === true || window.usedPercent >= 100, resetsAt: window.resetsAt, readAt: window.readAt};
}

/** Percent left, or null when unknown. Checked here too: a reset time can pass between two reads. */
export function left(window: AccountWindow, now: number): number | null {
  if (!window || !('usedPercent' in window) || !(Date.parse(window.validUntil) > now)) return null;
  return Math.floor(100 - window.usedPercent + 1e-6);
}

/** The least a limit has left; Infinity when nothing is known. */
export function lowest(limit: AccountLimit, now: number): number {
  if (isMonthly(limit)) {
    const state = monthlyState(limit.monthly, now);
    if (state.kind === 'unlimited') return 100;
    if (state.kind === 'percent') return state.over ? 0 : state.percent;
    return Infinity;
  }
  return Math.min(left(limit.fivehour, now) ?? Infinity, left(limit.weekly, now) ?? Infinity);
}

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
  if (isMonthly(limit)) {
    return limit.monthly ? Date.parse(limit.monthly.readAt) : null;
  }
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

/** "2월 1일" / "Feb 1" for a monthly reset date. Midnight UTC keeps its UTC calendar day across timezones. */
export function dateText(at: string, lang: Lang): string {
  const date = new Date(at);
  const utcMidnight = date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
  return new Intl.DateTimeFormat(lang, {month: 'short', day: 'numeric', ...(utcMidnight ? {timeZone: 'UTC'} : {})}).format(date);
}

const COPILOT_FALLBACK_AGE_MS = 10 * 60_000;
const UNLIMITED_FALLBACK_AGE_MS = 30 * 86_400_000;

/** Maps the server's Copilot UsageSource into an AiUsage entry; null when Copilot is not installed. */
export function copilotEntry(source: UsageSource | undefined): AiUsage | null {
  if (!source) return null;
  const raw = source.monthly ?? null;
  let monthly: AccountMonthlyWindow = null;
  if (raw) {
    if ('unlimited' in raw) {
      const validUntil = raw.resetsAt ?? new Date(Date.parse(raw.readAt) + UNLIMITED_FALLBACK_AGE_MS).toISOString();
      monthly = {unlimited: true, resetsAt: raw.resetsAt, validUntil, readAt: raw.readAt};
    } else if ('usedPercent' in raw) {
      const validUntil = raw.resetsAt ?? new Date(Date.parse(raw.readAt) + COPILOT_FALLBACK_AGE_MS).toISOString();
      monthly = {usedPercent: raw.usedPercent, resetsAt: raw.resetsAt, validUntil, readAt: raw.readAt, ...(raw.over ? {over: true as const} : {})};
    } else {
      monthly = {readAt: raw.readAt};
    }
  }
  return {
    id: 'copilot',
    name: 'Copilot',
    accounts: [{
      number: 1,
      label: '',
      limits: [{fivehour: null, weekly: null, monthly}],
      inUse: source.inUse === true,
    }],
  };
}
