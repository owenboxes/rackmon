import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { childEnvironment } from './runtime.js';

const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const REQUEST_ID = 1;

export interface CopilotProgram {
  file: string;
  args: string[];
}

export type CopilotQuotaReading =
  | { unlimited: true; resetsAt: string | null }
  | { unlimited: false; usedPercent: number; over: boolean; resetsAt: string | null };

export type CopilotFailureReason =
  | 'timeout'
  | 'process-error'
  | 'protocol-error'
  | 'invalid-quota'
  | 'stopped'
  | 'unavailable';

export type CopilotQuotaResult =
  | { ok: true; quota: CopilotQuotaReading }
  | { ok: false; reason: CopilotFailureReason };

export type CopilotQuotaChild = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'> & {
  stdin: Writable;
  stdout: Readable;
  on(event: 'error', callback: () => void): void;
  once(event: 'close', callback: () => void): void;
};

export type CopilotQuotaSpawn = (
  file: string,
  args: string[],
  options: SpawnOptions & { stdio: ['pipe', 'pipe', 'ignore'] },
) => CopilotQuotaChild;

type Kill = (pid: number, signal: 'SIGKILL') => void;

export interface CopilotQuotaOptions {
  program: CopilotProgram;
  cwd?: string;
  spawn?: CopilotQuotaSpawn;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  kill?: Kill;
  parentEnv?: NodeJS.ProcessEnv;
  onCancel?: (cancel: () => void) => void;
}

interface QuotaBucket {
  isUnlimitedEntitlement?: unknown;
  entitlementRequests?: unknown;
  usedRequests?: unknown;
  overage?: unknown;
  remainingPercentage?: unknown;
  resetDate?: unknown;
  hasQuota?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseResetDate(value: unknown): { ok: true; resetsAt: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, resetsAt: null };
  if (typeof value !== 'string' || !value.trim()) return { ok: false };
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return { ok: false };
  return { ok: true, resetsAt: new Date(ms).toISOString() };
}

function parseBucket(raw: unknown): CopilotQuotaReading | null {
  if (!isObject(raw)) return null;
  const bucket = raw as QuotaBucket;
  if (typeof bucket.isUnlimitedEntitlement !== 'boolean') return null;

  const reset = parseResetDate(bucket.resetDate);
  if (!reset.ok) return null;

  if (bucket.isUnlimitedEntitlement) {
    return { unlimited: true, resetsAt: reset.resetsAt };
  }

  // A bucket marked hasQuota: false is not active on this plan; never report it as 0% used up.
  if (bucket.hasQuota === false) return null;
  if (bucket.hasQuota !== true) {
    if (typeof bucket.entitlementRequests !== 'number' || !Number.isFinite(bucket.entitlementRequests) || bucket.entitlementRequests <= 0) {
      return null;
    }
  }

  if (typeof bucket.remainingPercentage !== 'number' || !Number.isFinite(bucket.remainingPercentage) || bucket.remainingPercentage > 100) {
    return null;
  }

  const hasOverage = typeof bucket.overage === 'number' && Number.isFinite(bucket.overage) && bucket.overage > 0;
  const exceededCount =
    typeof bucket.entitlementRequests === 'number' && Number.isFinite(bucket.entitlementRequests) && bucket.entitlementRequests > 0 &&
    typeof bucket.usedRequests === 'number' && Number.isFinite(bucket.usedRequests) && bucket.usedRequests > bucket.entitlementRequests;

  if (bucket.remainingPercentage < 0 && !hasOverage && !exceededCount) return null;

  const over = hasOverage || exceededCount || bucket.remainingPercentage <= 0;
  const remaining = over ? 0 : Math.max(0, Math.min(100, bucket.remainingPercentage));
  const usedPercent = over ? 100 : Math.round((100 - remaining) * 1e6) / 1e6;
  return { unlimited: false, usedPercent, over, resetsAt: reset.resetsAt };
}

/** Extracts only numeric, boolean, and canonical ISO reset date fields; drops everything else. */
export function parseCopilotQuota(result: unknown): CopilotQuotaReading | null {
  if (!isObject(result) || !isObject(result.quotaSnapshots)) return null;
  const snapshots = result.quotaSnapshots;
  for (const key of ['premium_interactions', 'chat'] as const) {
    const parsed = parseBucket(snapshots[key]);
    if (parsed) return parsed;
  }
  return null;
}

function headlessArgs(program: CopilotProgram): string[] {
  const entry = program.args[0] && !program.args[0].startsWith('-') ? [program.args[0]] : [];
  return [...entry, '--headless', '--stdio', '--no-auto-update'];
}

function copilotEnv(file: string, parent: NodeJS.ProcessEnv | undefined, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const base = childEnvironment(parent, platform);
  const electron = file === process.execPath && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  return { ...base, ...electron, COPILOT_AUTO_UPDATE: 'false' };
}

function terminate(child: CopilotQuotaChild, platform: NodeJS.Platform, kill?: Kill): void {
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
  if (platform !== 'win32' && kill && child.pid !== undefined && child.pid > 1) {
    try { kill(-child.pid, 'SIGKILL'); return; } catch { /* No such group: end the child itself. */ }
  }
  killChild();
}

function parseContentLength(header: string): number | null {
  let length: number | null = null;
  for (const line of header.split('\r\n')) {
    const match = /^content-length\s*:\s*(\d+)$/i.exec(line.trim());
    if (!match) continue;
    const parsed = Number(match[1]);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_OUTPUT_BYTES) return null;
    if (length !== null && length !== parsed) return null;
    length = parsed;
  }
  return length;
}

/** Reads Copilot's monthly allowance via headless stdio JSON-RPC `account.getQuota` (zero model calls). */
export function readCopilotQuota(options: CopilotQuotaOptions): Promise<CopilotQuotaResult> {
  const platform = options.platform ?? process.platform;
  const kill = options.kill ?? (options.spawn ? undefined : (pid: number, signal: 'SIGKILL') => { process.kill(pid, signal); });

  return new Promise((resolve) => {
    let child: CopilotQuotaChild;
    try {
      child = (options.spawn ?? nodeSpawn)(options.program.file, headlessArgs(options.program), {
        cwd: options.cwd ?? tmpdir(),
        env: copilotEnv(options.program.file, options.parentEnv, platform),
        shell: false,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        ...(platform !== 'win32' ? { detached: true } : {}),
      });
    } catch {
      resolve({ ok: false, reason: 'process-error' });
      return;
    }

    let buffer: Buffer = Buffer.alloc(0);
    let totalBytes = 0;
    let finished = false;

    const finish = (result: CopilotQuotaResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      buffer = Buffer.alloc(0);
      child.stdout.off('data', receive);
      terminate(child, platform, kill);
      child.stdout.destroy();
      child.stdin.destroy();
      resolve(result);
    };

    const fail = (reason: CopilotFailureReason) => finish({ ok: false, reason });
    const timer = setTimeout(() => fail('timeout'), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const receive = (chunk: Buffer | string) => {
      if (finished) return;
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += bytes.length;
      if (totalBytes > MAX_OUTPUT_BYTES) return fail('protocol-error');
      buffer = buffer.length ? Buffer.concat([buffer, bytes]) : bytes;

      while (!finished) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const header = buffer.subarray(0, headerEnd).toString('ascii');
        const contentLength = parseContentLength(header);
        if (contentLength === null) return fail('protocol-error');
        const frameEnd = headerEnd + 4 + contentLength;
        if (buffer.length < frameEnd) return;

        const body = buffer.subarray(headerEnd + 4, frameEnd).toString('utf8');
        buffer = buffer.subarray(frameEnd);

        let reply: unknown;
        try {
          reply = JSON.parse(body);
        } catch {
          return fail('protocol-error');
        }
        if (!isObject(reply)) return fail('protocol-error');
        if (reply.id !== REQUEST_ID) continue;
        if (Object.hasOwn(reply, 'error') || !isObject(reply.result)) return fail('protocol-error');

        const quota = parseCopilotQuota(reply.result);
        if (!quota) return fail('invalid-quota');
        return finish({ ok: true, quota });
      }
    };

    const processError = () => fail('process-error');
    options.onCancel?.(() => fail('stopped'));
    child.on('error', processError);
    child.once('close', processError);
    child.stdin.on('error', processError);
    child.stdout.on('error', processError);
    child.stdout.on('data', receive);

    try {
      const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: REQUEST_ID, method: 'account.getQuota', params: {} }), 'utf8');
      const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, 'ascii');
      child.stdin.write(Buffer.concat([header, payload]));
    } catch {
      fail('process-error');
    }
  });
}
