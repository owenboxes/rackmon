// The last limit reading of each login, kept in the app's data folder. Nothing here starts an AI: it only
// keeps what the existing readers and working agents report. Ids are hashed: no name or path reaches the disk.
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {AccountBlocks, blockEnd} from './account-switch.js';
import {readOrg} from './org-store.js';
import type {RuntimeManager} from './runtime.js';
import type {AccountView, AccountWindow, AiUsage} from '../shared/app-api.js';

/** percent is what was used. */
export type Kept = {percent: number; resetAt?: number; at: number};
export type Windows = {fivehour?: Kept; weekly?: Kept};
const spans = {fivehour: 5 * 3600_000, weekly: 7 * 86_400_000};
const names = ['fivehour', 'weekly'] as const;
const instant = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 8640000000000000;
const valid = (w: Kept | undefined): w is Kept => !!w && typeof w.percent === 'number' && w.percent >= 0 && w.percent <= 100 &&
  instant(w.at) && (w.resetAt === undefined || instant(w.resetAt));
const key = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 16);

// Ids of this file: 'claude', 'codex', 'agy-gemini', 'agy-3p' are this PC, 'account:…' is a container account.
export class UsageStore {
  private rows?: Record<string, Windows>;
  private readonly working = new Map<string, number>();
  private readonly file: string;
  constructor(folder: string) {this.file = join(folder, 'account-usage.json');}

  private load() {
    if (this.rows) return this.rows;
    this.rows = {};
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, Windows>;
      for (const [id, row] of Object.entries(saved)) for (const name of names) {
        const w = row?.[name];
        if (valid(w)) (this.rows[id] ??= {})[name] = {percent: w.percent, resetAt: w.resetAt, at: w.at};
      }
    } catch { /* No file yet, or one that cannot be read: every account is unknown until it is read again. */ }
    return this.rows;
  }

  // A reading that cannot be saved is only forgotten. It never stops the work that reported it.
  keep(id: string, windows: Windows): void {
    const rows = this.load(), row = {...rows[key(id)]};
    let changed = false;
    for (const name of names) {
      const next = windows[name], old = row[name];
      if (!valid(next) || (old && old.at > next.at)) continue;
      // An event without a reset time belongs to the window that is still running.
      const resetAt = next.resetAt ?? (old?.resetAt !== undefined && old.resetAt > next.at ? old.resetAt : undefined);
      if (old && old.at === next.at && old.percent === next.percent && old.resetAt === resetAt) continue;
      row[name] = {percent: next.percent, resetAt, at: next.at};
      changed = true;
    }
    if (!changed) return;
    rows[key(id)] = row;
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temporary, JSON.stringify(rows), {flush: true, mode: 0o600});
      renameSync(temporary, this.file);
    } catch {
      try {rmSync(temporary, {force: true});} catch {}
    }
  }

  read(id: string): Windows {return {...this.load()[key(id)]};}

  /** Marks the login as working until the returned function is called. Memory only, so a crash leaves nothing behind. */
  begin(id: string): () => void {
    this.working.set(id, (this.working.get(id) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.working.set(id, this.working.get(id)! - 1);
    };
  }
  busy(id: string) {return (this.working.get(id) ?? 0) > 0;}
}

// The server and every project's team runner share one store, so that none writes over another.
const stores = new Map<string, UsageStore>();
export function usageStore(folder: string): UsageStore {
  const path = resolve(folder);
  let store = stores.get(path);
  if (!store) stores.set(path, store = new UsageStore(path));
  return store;
}

/** Keeps what today's readers of this PC hold now. The Codex reading is not refreshed here. */
export async function keepPcReadings(runtime: Pick<RuntimeManager, 'usageLimits' | 'claudeLimits'>, store: UsageStore): Promise<void> {
  for (const [source, row] of Object.entries(await runtime.usageLimits(false))) {
    const windows: Windows = {};
    for (const name of names) {
      const w = row[name];
      if (w && 'usedPercent' in w) windows[name] = {percent: w.usedPercent, resetAt: Date.parse(w.resetsAt), at: Date.parse(w.readAt)};
    }
    store.keep(source, windows);
  }
  // The snapshot drops a number after ten minutes; the hook's own last value still has it.
  const claude = runtime.claudeLimits();
  if (!claude) return;
  const at = Date.parse(claude.readAt);
  const window = (w: typeof claude.fiveHour) => w ? {percent: w.usedPercent, resetAt: w.resetsAt * 1000, at} : undefined;
  store.keep('claude', {fivehour: window(claude.fiveHour), weekly: window(claude.weekly)});
}

function view(source: string, name: keyof typeof spans, kept: Kept | undefined, now: number): AccountWindow {
  if (!kept) return null;
  const readAt = new Date(kept.at).toISOString(), until = kept.resetAt ?? kept.at + spans[name];
  if (until <= now) return {readAt};
  // backend/runtime.ts gives an unused AGY bucket ten minutes instead of a reset time. That is not a reset time.
  const invented = source.startsWith('agy-') && kept.percent === 0 && until - kept.at === 600_000;
  return {usedPercent: kept.percent, resetsAt: kept.resetAt === undefined || invented ? null : new Date(until).toISOString(),
    validUntil: new Date(until).toISOString(), readAt};
}

/** folders: the data folder of every project. Accounts are the registered Claude ones; containers use no others. */
export async function aiUsage(runtime: Pick<RuntimeManager, 'snapshot'>, store: UsageStore, folders: string[],
  now = Date.now()): Promise<AiUsage[]> {
  const ids = new Set<string>(), blocked = new Map<string, number | null>();
  for (const folder of folders) {
    // An unreadable settings or block file hides only what it holds.
    try {for (const a of (await readOrg(join(folder, 'org', 'org.json'))).org?.accounts ?? []) if (a.agent === 'claude') ids.add(a.id);} catch {}
    const file = join(folder, 'teams', 'account-blocks.dat');
    if (!existsSync(file)) continue;
    try {
      for (const block of new AccountBlocks(file).read()) {
        if (blockEnd(block) <= now) continue;
        const id = block.account === 'codex-pc' ? 'codex' : block.account;
        // Only a real reset time is shown, never the five hour guess of blockEnd.
        const until = block.resetAt ?? null, old = blocked.get(id);
        blocked.set(id, old === undefined || old === null ? until : Math.max(old, until ?? 0));
      }
    } catch {}
  }
  const running = new Set<string>(runtime.snapshot().terminals.filter(t => t.state === 'running').map(t => t.provider));
  type Source = {source: string; name?: string; rest?: true};
  const account = (ai: string, number: number, id: string, sources: Source[]): AccountView => {
    const until = blocked.get(id);
    return {number, label: number === 1 ? '이 컴퓨터' : '계정 ' + number,
      limits: sources.map(({source, ...part}) => {
        const kept = store.read(source);
        return {...part, fivehour: view(source, 'fivehour', kept.fivehour, now), weekly: view(source, 'weekly', kept.weekly, now)};
      }),
      inUse: store.busy(id) || (number === 1 && running.has(ai)),
      ...(until === undefined ? {} : {blockedUntil: until === null ? null : new Date(until).toISOString()})};
  };
  return [
    {id: 'claude-code', name: 'Claude', accounts: [account('claude-code', 1, 'claude', [{source: 'claude'}]),
      ...[...ids].map((id, i) => account('claude-code', i + 2, id, [{source: id}]))]},
    {id: 'codex', name: 'Codex', accounts: [account('codex', 1, 'codex', [{source: 'codex'}])]},
    {id: 'antigravity', name: 'Antigravity', accounts: [account('antigravity', 1, 'agy',
      [{source: 'agy-gemini', name: 'Gemini'}, {source: 'agy-3p', rest: true}])]},
  ];
}
