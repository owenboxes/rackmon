import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, rmSync, readdirSync, statSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {freeBytes, Admission} from '../backend/admission.js';

const GB = 2 ** 30;
const minimum = 9 * GB + Math.ceil(0.7 * GB);
const request = {tenant: 'a', teamsRunning: 2};
function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-admit-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

if (process.argv[2] === 'takeover') {
  const admission = new Admission(process.argv[3], async () => 'running', () => ({freeBytes: 0, cpus: 4}));
  process.on('message', async (name: string) => {
    const result = await admission.reserve({...request, name});
    if (result.ok) await admission.markRunning(result.name);
    process.send!(result.ok);
  });
  process.send!('ready');
} else if (process.argv[2] === 'crash') {
  const admission = new Admission(process.argv[3], async () => 'running', () => process.exit(17));
  void admission.reserve(request);
} else if (process.argv[2] === 'contender') {
  const admission = new Admission(process.argv[3], async () => 'running',
    () => ({freeBytes: 18 * GB, cpus: 24}));
  process.on('message', async (tenant: string) => {
    try {
      const result = await admission.reserve({...request, tenant});
      process.send!(result.ok ? tenant : 'wait');
    } catch (error) {
      const {code, syscall} = error as NodeJS.ErrnoException;
      process.send!('error ' + code + ' ' + syscall + ' ' + (error as Error).message);
    }
  });
  process.send!('ready');
} else {
  async function orphan(dir: string) {
    const child = fork(new URL(import.meta.url), ['contender', dir], {execArgv: ['--import', 'tsx'], silent: true});
    await once(child, 'message');
    child.send('a');
    await once(child, 'message');
    const exited = once(child, 'exit');
    child.kill();
    await exited;
    return JSON.parse(readFileSync(join(dir, 'admission.json'), 'utf8'))[0].name as string;
  }

  test('only one matching tenant can inherit a dead running owner', async t => {
    const dir = setup(t);
    const name = await orphan(dir);
    const next = new Admission(dir, async () => 'running');
    assert.equal((await next.reserve({...request, tenant: 'b', name})).ok, false);
    const children = [1, 2].map(() => fork(new URL(import.meta.url), ['takeover', dir],
      {execArgv: ['--import', 'tsx'], silent: true}));
    try {
      await Promise.all(children.map(child => once(child, 'message')));
      const results = await Promise.all(children.map(child => {
        child.send(name);
        return once(child, 'message');
      }));
      assert.equal(results.filter(([ok]) => ok).length, 1);
      assert.equal((await next.reserve({...request, name})).ok, false);
    } finally {
      await Promise.all(children.map(child => {
        const exited = once(child, 'exit');
        child.kill();
        return exited;
      }));
    }
    assert.ok((await next.reserve({...request, name})).ok);
    await next.release(name);
    assert.equal(JSON.parse(readFileSync(join(dir, 'admission.json'), 'utf8')).length, 0);
  });

  test('unknown state stays reserved, stopped is reclaimed, lookup runs outside lock', async t => {
    const dir = setup(t);
    await orphan(dir);
    const host = () => ({freeBytes: minimum, cpus: 4});
    const unknown = new Admission(dir, async () => { throw new Error(); }, host);
    assert.equal((await unknown.reserve(request)).ok, false);
    const next = new Admission(dir, async () => {
      await unknown.release('unused');
      return 'stopped';
    }, host);
    assert.ok((await next.reserve(request)).ok);
  });

  test('live or reused lock PID has a bounded wait', async t => {
    const dir = setup(t);
    const lock = join(dir, 'admission.lock');
    mkdirSync(lock);
    writeFileSync(join(lock, process.pid + '-stale'), '');
    const timer = setTimeout(() => rmSync(lock, {recursive: true, force: true}), 800);
    t.after(() => clearTimeout(timer));
    await assert.rejects(new Admission(dir, async () => 'absent', undefined, 50).reserve(request), /잠금/);
  });

  test('requests of one process queue in memory, and only one of them waits at the folder', async t => {
    const dir = setup(t);
    const lock = join(dir, 'admission.lock');
    mkdirSync(lock);
    writeFileSync(join(lock, process.pid + '-other'), '');
    const host = () => ({freeBytes: 60 * GB, cpus: 64});
    const make = (timeoutMs: number) => new Admission(dir, async () => 'absent', host, timeoutMs).reserve({...request, teamsRunning: null});
    const waiting = [1, 2, 3, 4, 5].map(() => make(20_000));
    await delay(100);
    // Each request that waits at the folder keeps its own owner folder beside the lock.
    assert.equal(readdirSync(dir).filter(name => name.startsWith(process.pid + '-')).length, 1);
    // A queued request still gives up after its own time.
    await assert.rejects(make(50), /잠금/);
    rmSync(lock, {recursive: true, force: true});
    assert.ok((await Promise.all(waiting)).every(result => result.ok));
    assert.deepEqual(readdirSync(dir), ['admission.json']);
  });

  test('process exits inside the admission lock and another process recovers it', {timeout: 15000}, async t => {
    const dir = setup(t);
    const child = fork(new URL(import.meta.url), ['crash', dir], {execArgv: ['--import', 'tsx'], silent: true});
    assert.equal((await once(child, 'exit'))[0], 17);
    const next = new Admission(dir, async () => 'absent', () => ({freeBytes: minimum, cpus: 4}));
    assert.ok((await next.reserve(request)).ok);
  });

  test('30 simultaneous requests across processes share memory and tenant limits', async t => {
    const dir = setup(t);
    const children = Array.from({length: 6}, () =>
      fork(new URL(import.meta.url), ['contender', dir], {execArgv: ['--import', 'tsx'], silent: true}));
    try {
      await Promise.all(children.map(child => once(child, 'message')));
      const results = await Promise.all(children.map((child, i) => new Promise<string[]>((resolve, reject) => {
        child.once('exit', () => reject(new Error('예약 프로세스가 중단됐습니다.')));
        const replies: string[] = [];
        child.on('message', (reply: string) => {
          if (reply.startsWith('error')) return reject(new Error(reply));
          replies.push(reply);
          if (replies.length === 5) resolve(replies);
        });
        for (let n = 0; n < 5; n++) child.send(i % 2 ? 'a' : 'b');
      })));
      const accepted = results.flat().filter(r => r !== 'wait');
      assert.equal(accepted.length, 3);
      assert.equal(new Set(accepted).size, 2);
    } finally {
      await Promise.all(children.map(async child => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }));
    }
    let exists = true;
    const next = new Admission(dir, async () => exists ? 'running' : 'absent', () => ({freeBytes: 18 * GB, cpus: 24}));
    assert.equal((await next.reserve(request)).ok, false);
    exists = false;
    assert.equal((await next.reserve(request)).ok, true);
  });

  test('exact memory threshold, running usage credit and release', async t => {
    let freeBytes = minimum - 1;
    const admission = new Admission(setup(t), async () => 'absent', () => ({freeBytes, cpus: 8}));
    assert.deepEqual(await admission.reserve(request), {ok: false, reason: '메모리 부족'});
    freeBytes++;
    const first = await admission.reserve(request);
    assert.ok(first.ok);
    assert.equal((await admission.reserve(request)).ok, false);
    freeBytes += GB + Math.ceil(0.7 * GB);
    assert.equal((await admission.reserve(request)).ok, false);
    await admission.markRunning(first.name);
    const next = await admission.reserve(request, () => 2 * GB);
    assert.ok(next.ok);
    await admission.release(first.name);
    await admission.release(next.name);
    assert.ok((await admission.reserve(request)).ok);
  });

  test('a refused request leaves the record unwritten, so it holds the lock for no disk flush', async t => {
    const dir = setup(t);
    const admission = new Admission(dir, async () => 'absent', () => ({freeBytes: 40 * GB, cpus: 8}));
    assert.ok((await admission.reserve(request)).ok);
    // Every write puts a new file in place of the record.
    const written = () => statSync(join(dir, 'admission.json'), {bigint: true}).ino;
    const before = written();
    assert.equal((await admission.reserve({...request, teamsRunning: 1})).ok, false);
    await admission.release('not-reserved');
    assert.equal(written(), before);
  });

  test('null skips only the tenant cap and CPU is shared', async t => {
    const admission = new Admission(setup(t), async () => 'absent', () => ({freeBytes: 40 * GB, cpus: 8}));
    assert.ok((await admission.reserve(request)).ok);
    assert.deepEqual(await admission.reserve({...request, teamsRunning: 1}), {ok: false, reason: '팀 수 한도'});
    assert.ok((await admission.reserve({...request, teamsRunning: null})).ok);
    assert.deepEqual(await admission.reserve({tenant: 'b', teamsRunning: null}), {ok: false, reason: 'CPU 부족'});
  });
}

const vmStat = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100.\nPages active: 999.\nPages inactive: 200.\nPages speculative: 30.\n';

test('macOS counts free memory by vm_stat; unread it keeps the smaller untouched count', () => {
  assert.equal(freeBytes('darwin', () => vmStat, () => 7), 330 * 16384);
  assert.equal(freeBytes('darwin', () => {throw Error('no vm_stat');}, () => 7), 7);
  assert.equal(freeBytes('darwin', () => 'unexpected', () => 7), 7);
  for (const platform of ['win32', 'linux'] as const) {
    assert.equal(freeBytes(platform, () => {throw Error('must not be read');}, () => 7), 7);
  }
});
