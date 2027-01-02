import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { readCopilotQuota, type CopilotQuotaSpawn } from '../backend/copilot-quota.js';
import { UsageLimits, type UsageLimitsSpawn } from '../backend/usage-limits.js';

const readAt = '2027-01-02T03:00:00.000Z';
const resetDate = '2027-02-01T00:00:00.000Z';
const initialTime = Date.parse(readAt);
const nodeFile = 'C:/Program Files/nodejs/node.exe';
const loaderEntry = 'C:/Users/fake/AppData/Roaming/npm/node_modules/@github/copilot/npm-loader.js';
const winProgram = { file: nodeFile, args: [loaderEntry, '--acp', '--no-auto-update'] };
const macNativeProgram = { file: '/opt/homebrew/bin/copilot', args: ['--acp', '--no-auto-update'] };

function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

class FakeCopilotChild extends EventEmitter {
  readonly requests: unknown[] = [];
  private stdinBuf = Buffer.alloc(0);
  readonly stdin = new Writable({
    write: (chunk: Buffer, _encoding, callback) => {
      this.stdinBuf = Buffer.concat([this.stdinBuf, chunk]);
      for (;;) {
        const sep = this.stdinBuf.indexOf('\r\n\r\n');
        if (sep === -1) break;
        const header = this.stdinBuf.subarray(0, sep).toString('ascii');
        const match = /content-length:\s*(\d+)/i.exec(header);
        if (!match) break;
        const len = Number(match[1]);
        if (this.stdinBuf.length < sep + 4 + len) break;
        const body = this.stdinBuf.subarray(sep + 4, sep + 4 + len).toString('utf8');
        this.stdinBuf = this.stdinBuf.subarray(sep + 4 + len);
        this.requests.push(JSON.parse(body));
      }
      callback();
    },
  });
  readonly stdout = new PassThrough();
  pid: number | undefined = undefined;
  readonly exitCode = null;
  readonly signalCode = null;
  kills = 0;

  kill() {
    this.kills++;
    return true;
  }

  sendFrame(message: unknown) {
    this.stdout.write(frame(message));
  }
}

function fakeSpawn() {
  const calls: Parameters<CopilotQuotaSpawn>[] = [];
  const children: FakeCopilotChild[] = [];
  const spawn: CopilotQuotaSpawn = (...args) => {
    calls.push(args);
    const child = new FakeCopilotChild();
    children.push(child);
    return child;
  };
  return { spawn, calls, children };
}

test('normal reading sends Content-Length JSON-RPC account.getQuota, drops private fields, and picks active bucket', async () => {
  const { spawn, calls, children } = fakeSpawn();
  const pending = readCopilotQuota({
    program: winProgram,
    cwd: 'C:/Agent World/app-data',
    spawn,
    parentEnv: {
      PATH: 'C:/Windows/System32',
      COPILOT_AGENT_SESSION_ID: 'secret-session',
      AGENT_WORLD_HOOK_SECRET: 'secret-hook',
      CLAUDECODE: '1',
    },
  });
  const [child] = children;
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], nodeFile);
  assert.deepEqual(calls[0][1], [loaderEntry, '--headless', '--stdio', '--no-auto-update']);
  assert.equal(calls[0][2].shell, false);
  assert.equal(calls[0][2].windowsHide, true);
  assert.equal(calls[0][2].cwd, 'C:/Agent World/app-data');
  assert.deepEqual(calls[0][2].stdio, ['pipe', 'pipe', 'ignore']);
  assert.equal(calls[0][2].env?.COPILOT_AUTO_UPDATE, 'false');
  assert.equal(calls[0][2].env?.COPILOT_AGENT_SESSION_ID, undefined);
  assert.equal(calls[0][2].env?.AGENT_WORLD_HOOK_SECRET, undefined);
  assert.equal(calls[0][2].env?.CLAUDECODE, undefined);

  await setImmediate();
  assert.deepEqual(child.requests, [{ jsonrpc: '2.0', id: 1, method: 'account.getQuota', params: {} }]);

  // Server sends an unrelated notification first, then a chunked response with extra private fields.
  child.sendFrame({ jsonrpc: '2.0', method: 'session.notice', params: { user: 'alice@example.com' } });
  const reply = frame({
    jsonrpc: '2.0',
    id: 1,
    result: {
      login: 'alice-secret',
      email: 'alice@example.com',
      token: 'gho_secret_token_12345',
      quotaSnapshots: {
        chat: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 200,
          usedRequests: 2,
          overage: 0,
          remainingPercentage: 99.1,
          resetDate,
          hasQuota: true,
          tokenBasedBilling: true,
          accountName: 'Alice Secret',
        },
        completions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 2000,
          usedRequests: 0,
          overage: 0,
          remainingPercentage: 100,
          hasQuota: true,
        },
        premium_interactions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 0,
          usedRequests: 0,
          overage: 0,
          remainingPercentage: 0,
          hasQuota: false,
        },
      },
    },
  });
  child.stdout.write(reply.subarray(0, 17));
  await setImmediate();
  child.stdout.write(reply.subarray(17));

  const result = await pending;
  assert.deepEqual(result, {
    ok: true,
    quota: { unlimited: false, usedPercent: 0.9, over: false, resetsAt: resetDate },
  });
  assert.doesNotMatch(JSON.stringify(result), /alice|gho_|secret|accountName|login|email|token/i);
  assert.equal(child.kills, 1);
});

test('premium_interactions is preferred when it has an active quota', async () => {
  const { spawn, children } = fakeSpawn();
  const pending = readCopilotQuota({ program: winProgram, spawn });
  children[0].sendFrame({
    jsonrpc: '2.0',
    id: 1,
    result: {
      quotaSnapshots: {
        chat: { isUnlimitedEntitlement: true, hasQuota: true, remainingPercentage: 100 },
        premium_interactions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 300,
          usedRequests: 120,
          overage: 0,
          remainingPercentage: 60,
          resetDate,
          hasQuota: true,
        },
      },
    },
  });
  assert.deepEqual(await pending, {
    ok: true,
    quota: { unlimited: false, usedPercent: 40, over: false, resetsAt: resetDate },
  });
});

test('unlimited entitlement returns unlimited without inventing a percentage', async () => {
  for (const quotaSnapshots of [
    {
      premium_interactions: { isUnlimitedEntitlement: true, hasQuota: true, remainingPercentage: 100, resetDate },
      chat: { isUnlimitedEntitlement: true, hasQuota: true, remainingPercentage: 100 },
    },
    {
      premium_interactions: { isUnlimitedEntitlement: false, hasQuota: false, remainingPercentage: 0 },
      chat: { isUnlimitedEntitlement: true, hasQuota: false },
    },
  ]) {
    const { spawn, children } = fakeSpawn();
    const pending = readCopilotQuota({ program: winProgram, spawn });
    children[0].sendFrame({ jsonrpc: '2.0', id: 1, result: { quotaSnapshots } });
    const result = await pending;
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.quota.unlimited, true);
      assert.equal('usedPercent' in result.quota, false);
    }
  }
});

test('over-allowance quota reports usedPercent 100, over true, and preserves reset date', async () => {
  for (const chat of [
    { isUnlimitedEntitlement: false, entitlementRequests: 200, usedRequests: 215, overage: 15, remainingPercentage: 0, resetDate, hasQuota: true },
    { isUnlimitedEntitlement: false, entitlementRequests: 200, usedRequests: 210, overage: 10, remainingPercentage: -5, resetDate, hasQuota: true },
    { isUnlimitedEntitlement: false, entitlementRequests: 200, usedRequests: 200, overage: 0, remainingPercentage: 0, resetDate, hasQuota: true },
  ]) {
    const { spawn, children } = fakeSpawn();
    const pending = readCopilotQuota({ program: winProgram, spawn });
    children[0].sendFrame({
      jsonrpc: '2.0',
      id: 1,
      result: {
        quotaSnapshots: {
          chat,
          premium_interactions: { isUnlimitedEntitlement: false, hasQuota: false, remainingPercentage: 0 },
        },
      },
    });
    assert.deepEqual(await pending, {
      ok: true,
      quota: { unlimited: false, usedPercent: 100, over: true, resetsAt: resetDate },
    });
  }
});

test('missing fields or all hasQuota false end quietly as unknown, never 0% or 100%', async () => {
  for (const result of [
    {},
    { quotaSnapshots: {} },
    { quotaSnapshots: { chat: {} } },
    { quotaSnapshots: { chat: { hasQuota: true, isUnlimitedEntitlement: false } } },
    { quotaSnapshots: { chat: { hasQuota: true, remainingPercentage: 50 } } },
    { quotaSnapshots: { chat: { hasQuota: true, isUnlimitedEntitlement: false, remainingPercentage: 150, resetDate } } },
    { quotaSnapshots: { chat: { hasQuota: true, isUnlimitedEntitlement: false, remainingPercentage: -10, resetDate } } },
    { quotaSnapshots: { chat: { hasQuota: true, isUnlimitedEntitlement: false, remainingPercentage: 50, resetDate: 'not-a-date' } } },
    {
      quotaSnapshots: {
        chat: { isUnlimitedEntitlement: false, hasQuota: false, remainingPercentage: 0 },
        premium_interactions: { isUnlimitedEntitlement: false, hasQuota: false, remainingPercentage: 0 },
      },
    },
  ]) {
    const { spawn, children } = fakeSpawn();
    const pending = readCopilotQuota({ program: winProgram, spawn });
    children[0].sendFrame({ jsonrpc: '2.0', id: 1, result });
    assert.deepEqual(await pending, { ok: false, reason: 'invalid-quota' });
    assert.equal(children[0].kills, 1);
  }
});

test('garbage output and RPC errors fail quietly without leaking raw text', async () => {
  for (const send of [
    (child: FakeCopilotChild) => child.stdout.write('not a header\r\n\r\n'),
    (child: FakeCopilotChild) => child.stdout.write('Content-Length: nope\r\n\r\n{}'),
    (child: FakeCopilotChild) => child.stdout.write('Content-Length: 5\r\n\r\n{bad!'),
    (child: FakeCopilotChild) => child.sendFrame({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Not signed in: alice@example.com' } }),
  ]) {
    const { spawn, children } = fakeSpawn();
    const pending = readCopilotQuota({ program: winProgram, spawn });
    send(children[0]);
    const result = await pending;
    assert.deepEqual(result, { ok: false, reason: 'protocol-error' });
    assert.doesNotMatch(JSON.stringify(result), /alice|signed in/i);
    assert.equal(children[0].kills, 1);
  }
});

test('huge output terminates the child immediately', async () => {
  for (const send of [
    (child: FakeCopilotChild) => child.stdout.write('Content-Length: 99999999\r\n\r\n'),
    (child: FakeCopilotChild) => child.stdout.write(Buffer.alloc(70 * 1024, 65)),
  ]) {
    const { spawn, children } = fakeSpawn();
    const pending = readCopilotQuota({ program: winProgram, spawn });
    send(children[0]);
    assert.deepEqual(await pending, { ok: false, reason: 'protocol-error' });
    assert.equal(children[0].kills, 1);
  }
});

test('timeout terminates the child and reports timeout', async () => {
  const { spawn, children } = fakeSpawn();
  const result = await readCopilotQuota({ program: winProgram, spawn, timeoutMs: 20 });
  assert.deepEqual(result, { ok: false, reason: 'timeout' });
  assert.equal(children[0].kills, 1);
});

test('process exiting at once or erroring reports process-error', async () => {
  for (const trigger of [
    (child: FakeCopilotChild) => child.emit('close'),
    (child: FakeCopilotChild) => child.emit('error', new Error('ENOENT secret path')),
  ]) {
    const { spawn, children } = fakeSpawn();
    const pending = readCopilotQuota({ program: winProgram, spawn });
    trigger(children[0]);
    const result = await pending;
    assert.deepEqual(result, { ok: false, reason: 'process-error' });
    assert.doesNotMatch(JSON.stringify(result), /secret path/);
  }
});

test('macOS native binary omits script arg, sets detached, and kills process group', async () => {
  const { spawn, calls, children } = fakeSpawn();
  const killed: [number, string][] = [];
  const pending = readCopilotQuota({
    program: macNativeProgram,
    spawn,
    platform: 'darwin',
    kill: (pid, signal) => { killed.push([pid, signal]); },
  });
  children[0].pid = 4242;
  assert.equal(calls[0][0], '/opt/homebrew/bin/copilot');
  assert.deepEqual(calls[0][1], ['--headless', '--stdio', '--no-auto-update']);
  assert.equal(calls[0][2].detached, true);
  children[0].sendFrame({
    jsonrpc: '2.0',
    id: 1,
    result: {
      quotaSnapshots: {
        chat: { isUnlimitedEntitlement: false, hasQuota: true, remainingPercentage: 80, resetDate },
      },
    },
  });
  assert.deepEqual(await pending, {
    ok: true,
    quota: { unlimited: false, usedPercent: 20, over: false, resetsAt: resetDate },
  });
  assert.deepEqual(killed, [[-4242, 'SIGKILL']]);
});

test('UsageLimits omits copilot when not installed, refreshes without overlap, and skips while work uses Copilot', async () => {
  let now = initialTime;
  const { spawn, children } = fakeSpawn();
  let active = 0;
  let updating = false;
  let turnsHeld = 0;
  const copilotGate = {
    active: () => active,
    tryTurn: () => {
      if (updating) return null;
      turnsHeld++;
      let released = false;
      return () => { if (!released) { released = true; turnsHeld--; } };
    },
  };

  // Not installed: absent from snapshot.
  const withoutCopilot = new UsageLimits({ executable: null, copilot: null, spawn: spawn as unknown as UsageLimitsSpawn, now: () => now, copilotGate });
  assert.equal('copilot' in withoutCopilot.snapshot(), false);

  // Installed (even when Codex is absent): present and readable.
  const limits = new UsageLimits({
    executable: null,
    copilot: winProgram,
    spawn: spawn as unknown as UsageLimitsSpawn,
    now: () => now,
    copilotGate,
    ttlMs: 300_000,
  });
  assert.deepEqual(limits.snapshot().copilot, {
    fivehour: null, weekly: null, monthly: null, status: 'unavailable',
  });

  // Never start while a work uses Copilot.
  active = 1;
  await limits.refresh();
  assert.equal(children.length, 0);
  assert.equal(limits.snapshot().copilot?.inUse, true);

  // Never start while Copilot is updating.
  active = 0;
  updating = true;
  await limits.refresh();
  assert.equal(children.length, 0);

  // Idle: reads once with no overlap and releases the gate lease.
  updating = false;
  const first = limits.refresh();
  const overlap = limits.refresh({ force: true });
  assert.equal(children.length, 1);
  assert.equal(turnsHeld, 1);
  children[0].sendFrame({
    jsonrpc: '2.0',
    id: 1,
    result: {
      quotaSnapshots: {
        chat: { isUnlimitedEntitlement: false, hasQuota: true, remainingPercentage: 92, resetDate },
      },
    },
  });
  await Promise.all([first, overlap]);
  assert.equal(turnsHeld, 0);
  assert.deepEqual(limits.snapshot().copilot, {
    fivehour: null,
    weekly: null,
    monthly: { usedPercent: 8, resetsAt: resetDate, readAt },
    status: 'ok',
  });

  // Cached within TTL.
  now += 299_999;
  await limits.refresh();
  assert.equal(children.length, 1);

  // Busy during refresh keeps the cached valid reading instead of hiding it.
  now += 1;
  active = 1;
  await limits.refresh();
  assert.equal(children.length, 1);
  assert.equal(limits.snapshot().copilot?.status, 'ok');
  assert.equal(limits.snapshot().copilot?.inUse, true);

  // Failure hides cached reading as unknown (keeps readAt only).
  active = 0;
  const failed = limits.refresh({ force: true });
  assert.equal(children.length, 2);
  children[1].emit('close');
  await failed;
  assert.deepEqual(limits.snapshot().copilot, {
    fivehour: null,
    weekly: null,
    monthly: { readAt },
    status: 'unavailable',
  });
});
