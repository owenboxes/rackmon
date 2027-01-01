import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { version } from '../package.json';

const maxReadAgeMs = 10 * 60 * 1000;

interface UsageWindow {
  usedPercent: number;
  resetsAt: string;
  readAt: string;
}

type Windows<Window> = { fivehour: Window | null; weekly: Window | null };
type UsageWindowsInput = Windows<Pick<UsageWindow, 'usedPercent' | 'resetsAt'>>;

type SnapshotWindow = UsageWindow | { readAt: string; stale?: true };
export type UsageSourceSnapshot = Windows<SnapshotWindow> & {
  status: 'ok' | 'partial' | 'unavailable';
};

type FailureReason = 'timeout' | 'process-error' | 'protocol-error' | 'invalid-windows' | 'stopped' | 'unavailable';
type Failure = { ok: false; reason: FailureReason };
type UsageRefreshResult = { ok: true } | Failure;

type UsageChild = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'> & {
  stdin: Writable;
  stdout: Readable;
  on(event: 'error', callback: () => void): void;
  once(event: 'close', callback: () => void): void;
};

export type UsageLimitsSpawn = (
  file: string,
  args: string[],
  options: SpawnOptions & { stdio: ['pipe', 'pipe', 'ignore'] },
) => UsageChild;

type Kill = (pid: number, signal: 'SIGKILL') => void;

interface UsageLimitsOptions {
  executable: string | null;
  cwd?: string;
  spawn?: UsageLimitsSpawn;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  platform?: NodeJS.Platform;
  kill?: Kill;
}

interface RateLimitPayload {
  usedPercent?: unknown;
  windowDurationMins?: unknown;
  resetsAt?: unknown;
}

type RateLimitsPayload = { primary?: RateLimitPayload; secondary?: RateLimitPayload };

interface Reply {
  id?: unknown;
  error?: unknown;
  result?: { rateLimits?: RateLimitsPayload };
}

function isPercent(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 100;
}

function parseWindows(rateLimits: RateLimitsPayload | undefined): UsageWindowsInput {
  const windows: UsageWindowsInput = { fivehour: null, weekly: null };
  for (const window of [rateLimits?.primary, rateLimits?.secondary]) {
    const key = window?.windowDurationMins === 300 ? 'fivehour'
      : window?.windowDurationMins === 10080 ? 'weekly' : null;
    if (!key || !window || windows[key]) continue;
    const { usedPercent, resetsAt } = window;
    if (!isPercent(usedPercent) || typeof resetsAt !== 'number' || resetsAt < 0) continue;
    const reset = new Date(resetsAt * 1000);
    if (Number.isFinite(reset.getTime())) windows[key] = { usedPercent, resetsAt: reset.toISOString() };
  }
  return windows;
}

function terminate(child: UsageChild, platform: NodeJS.Platform, kill?: Kill): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const killChild = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  if (platform === 'win32' && child.pid !== undefined) {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 1000 }, (error) => {
      if (error) killChild();
    });
    return;
  }
  // Off Windows the reader leads its own group: the npm launcher's native Codex ends with it.
  if (platform !== 'win32' && kill && child.pid !== undefined && child.pid > 1) {
    try { kill(-child.pid, 'SIGKILL'); return; } catch { /* No such group: end the child itself. */ }
  }
  killChild();
}

export class UsageLimits {
  private readonly sources = new Map<string, Windows<UsageWindow>>([
    ['codex', { fivehour: null, weekly: null }],
  ]);
  private readonly now: () => number;
  private pending?: Promise<UsageRefreshResult>;
  private cancel?: () => void;
  private stopped = false;
  private lastRefresh?: { at: number; result: UsageRefreshResult };

  constructor(private readonly options: UsageLimitsOptions) {
    this.now = options.now ?? Date.now;
  }

  record(source: string, windows: UsageWindowsInput, now = this.now()): void {
    const readAt = new Date(now).toISOString();
    const normalize = (window: UsageWindowsInput['fivehour']): UsageWindow | null => {
      if (!window || !isPercent(window.usedPercent) || typeof window.resetsAt !== 'string') return null;
      const reset = Date.parse(window.resetsAt);
      if (!Number.isFinite(reset)) return null;
      return { usedPercent: window.usedPercent, resetsAt: new Date(reset).toISOString(), readAt };
    };
    const current = this.sources.get(source) ?? { fivehour: null, weekly: null };
    for (const key of ['fivehour', 'weekly'] as const) {
      const next = normalize(windows[key]);
      const previous = current[key];
      if (!next || (previous && Date.parse(previous.readAt) > now)) continue;
      current[key] = next;
      if (source === 'codex' && (!this.lastRefresh || now >= this.lastRefresh.at)) {
        this.lastRefresh = { at: now, result: { ok: true } };
      }
    }
    this.sources.set(source, current);
  }

  snapshot(now = this.now()): Record<string, UsageSourceSnapshot> {
    return Object.fromEntries([...this.sources].map(([source, windows]) => {
      const failed = source === 'codex' && this.lastRefresh?.result.ok === false;
      const view = (window: UsageWindow | null): SnapshotWindow | null => {
        if (!window) return null;
        if (Date.parse(window.resetsAt) < now || now - Date.parse(window.readAt) >= maxReadAgeMs) {
          return { stale: true, readAt: window.readAt };
        }
        return failed ? { readAt: window.readAt } : { ...window };
      };
      const fivehour = view(windows.fivehour);
      const weekly = view(windows.weekly);
      const hasFivehour = fivehour !== null && 'usedPercent' in fivehour;
      const hasWeekly = weekly !== null && 'usedPercent' in weekly;
      const status = hasFivehour && hasWeekly ? 'ok' : hasFivehour || hasWeekly ? 'partial' : 'unavailable';
      return [source, { fivehour, weekly, status }];
    }));
  }

  refresh({ force = false }: { force?: boolean } = {}): Promise<UsageRefreshResult> {
    if (this.stopped) return Promise.resolve({ ok: false, reason: 'stopped' });
    const { executable } = this.options;
    if (!executable) return Promise.resolve({ ok: false, reason: 'unavailable' });
    if (this.pending) return this.pending;
    const last = this.lastRefresh;
    if (!force && last && this.now() - last.at < (this.options.ttlMs ?? 300_000)) {
      return Promise.resolve(last.result);
    }

    this.pending = this.readCodex(executable).then((reading): UsageRefreshResult => {
      const at = this.now();
      if (reading.ok) {
        this.record('codex', reading.windows, at);
        return { ok: true };
      }
      this.lastRefresh = { at, result: reading };
      return reading;
    }).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  stop(): void {
    this.stopped = true;
    this.cancel?.();
  }

  private readCodex(executable: string): Promise<Failure | { ok: true; windows: UsageWindowsInput }> {
    const platform = this.options.platform ?? process.platform;
    // A test that hands in its own child must not signal a real group.
    const kill = this.options.kill ?? (this.options.spawn ? undefined : (pid: number, signal: 'SIGKILL') => { process.kill(pid, signal); });
    return new Promise((resolve) => {
      let child: UsageChild;
      try {
        child = (this.options.spawn ?? nodeSpawn)(executable, ['app-server'], {
          cwd: this.options.cwd ?? tmpdir(),
          shell: false, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
          ...(platform !== 'win32' ? { detached: true } : {}),
        });
      } catch {
        resolve({ ok: false, reason: 'process-error' });
        return;
      }

      let buffer = '';
      let expectedId = 0;
      let finished = false;
      const finish = (reading: Failure | { ok: true; windows: UsageWindowsInput }) => {
        if (finished) return;
        finished = true;
        this.cancel = undefined;
        clearTimeout(timer);
        buffer = '';
        child.stdout.off('data', receive);
        terminate(child, platform, kill);
        child.stdout.destroy();
        child.stdin.destroy();
        resolve(reading);
      };
      const fail = (reason: FailureReason) => finish({ ok: false, reason });
      const timer = setTimeout(() => fail('timeout'), this.options.timeoutMs ?? 5000);
      const send = (request: object) => {
        try {
          child.stdin.write(JSON.stringify(request) + '\n');
        } catch {
          fail('process-error');
        }
      };

      const receive = (chunk: string) => {
        let offset = 0;
        while (!finished && offset < chunk.length) {
          const newline = chunk.indexOf('\n', offset);
          const end = newline === -1 ? chunk.length : newline;
          if (buffer.length + end - offset > 64 * 1024) return fail('protocol-error');
          buffer += chunk.slice(offset, end);
          if (newline === -1) return;
          offset = newline + 1;

          const line = buffer;
          buffer = '';
          if (!line.trim()) continue;
          let reply: Reply | null;
          try {
            reply = JSON.parse(line);
          } catch {
            return fail('protocol-error');
          }
          if (reply?.id !== expectedId) continue;
          if (Object.hasOwn(reply, 'error') || !reply.result || typeof reply.result !== 'object') {
            return fail('protocol-error');
          }

          if (expectedId === 0) {
            expectedId = 1;
            send({ method: 'initialized' });
            if (!finished) send({ method: 'account/rateLimits/read', id: 1 });
            continue;
          }

          const windows = parseWindows(reply.result.rateLimits);
          if (!windows.fivehour && !windows.weekly) return fail('invalid-windows');
          finish({ ok: true, windows });
        }
      };

      const processError = () => fail('process-error');
      this.cancel = () => fail('stopped');
      child.on('error', processError);
      child.once('close', processError);
      child.stdin.on('error', processError);
      child.stdout.on('error', processError);
      child.stdout.setEncoding('utf8').on('data', receive);
      send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'agent-world', version } } });
    });
  }
}
