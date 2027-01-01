import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate} from 'node:timers/promises';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Sandbox, sandboxName, type Launch} from '../backend/sandbox.js';
import {Admission} from '../backend/admission.js';

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-sbx-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const name = sandboxName();
  const other = sandboxName();
  const calls: string[][] = [];
  const rules = new Map<string, string>();
  const state = {failure: '', protections: 0, status: 'absent', killed: 0, pending: false, createDelayMs: 0};
  const launch: Launch = (file, args) => {
    assert.equal(file, 'fake');
    calls.push(args);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {stdin, stdout, stderr: new PassThrough(),
      kill() { state.killed++; return true; }});
    queueMicrotask(() => {
      let code = 0;
      if (state.failure === 'hang') {
        return;
      }
      if (args[0] === 'ls') {
        const rows = [other, 'foreign'].map(name => ({name, status: 'running'}));
        if (state.status !== 'absent') rows.unshift({name, status: state.status});
        stdout.write(args.includes('json') ? JSON.stringify(rows) : rows.map(r => r.name).join('\r\n'));
      }
      if (args[0] === 'create') {
        state.pending = existsSync(join(dir, 'sandboxes', name + '.creating'));
        state.status = 'running';
        if (state.failure === 'create') code = 1;
      }
      if (args[0] === 'stop') state.status = 'stopped';
      if (args[0] === 'rm') {
        if (state.failure === 'remove') code = 1;
        else state.status = 'absent';
      }
      if (args.includes('sudo')) code = state.failure === 'sudo' ? 0 : 127;
      if (args.includes('/usr/bin/pgrep')) code = state.failure === 'docker' ? 0 : 1;
      if (args[0] === 'policy' && ['allow', 'deny'].includes(args[1])) {
        assert.deepEqual(args.slice(2, 5), ['network', '--sandbox', calls.find(a => a[0] === 'create')![2]]);
        if (state.failure !== 'network') rules.set(args.at(-1)!, args[1]);
      }
      if (args.includes('ls') && args[0] === 'policy') {
        state.protections++;
        stdout.write([
          'SOURCE CREATED VIA APPLIES TO POLICY POLICY_ID RULE RULE_ID TYPE METHOD PATH DECISION PROTOCOLS STATUS RESOURCES',
          'kit     provisioned  sandbox:' + name + ' - id kit:' + name + ' id network   -  -   allow     tcp     active api.anthropic.com:443',
          ' - - bridge.claudeusercontent.com:443',
          ' - - claude.com:443',
          ' - - dhi.io:80',
          ' - - downloads.claude.ai:443',
          ' - - platform.claude.com:443',
          ' - - mcp-proxy.anthropic.com:443',
          ' - - deb.debian.org:80',
          ...Array.from(rules, ([host, decision]) => 'local added sandbox:' + name +
            ' - id - id network - - ' + (decision === 'allow' ? 'allow    tcp' : 'deny    tcp,udp') + ' active ' + host),
          'local - all default-deny-all - - default-deny-all network - - deny tcp,udp active — Implicit fallback **',
          '     when no applicable policy ',
          '     decides the request.',
        ].join('\r\n'));
      }
      if (args.includes('echo-test')) stdin.pipe(stdout);
      else stdout.end();
      if (args[0] === 'create' && state.createDelayMs) setTimeout(() => child.emit('close', code), state.createDelayMs);
      else child.emit('close', code);
    });
    return child;
  };
  return {box: new Sandbox(dir, 'fake', launch), dir, launch, name, other, calls, state};
}

test('admin exec requires ownership and the current protected boot entry', async t => {
  const {box, name, other, calls} = setup(t);
  await box.create(name);
  assert.throws(() => box.execRoot(other, ['id']));
  assert.throws(() => box.execRoot(name, ['id']));
  await box.start(name);
  const entry = calls.at(-1)!.at(-1);
  assert.throws(() => box.execRoot(name, []));
  box.execRoot(name, ['id']);
  assert.deepEqual(calls.at(-1), ['exec', '-i', '-u', 'root', name, entry, '--', 'id']);
  await box.stop(name);
  assert.throws(() => box.execRoot(name, ['id']));
});

test('management timeout kills only the launched child', async t => {
  const {dir, launch, state} = setup(t);
  state.failure = 'hang';
  await assert.rejects(new Sandbox(dir, 'fake', launch, 30).list(), /시간/);
  assert.equal(state.killed, 1);
});

test('create allows a 210 second image download beyond the management limit', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {box, name, state} = setup(t);
  state.createDelayMs = 210000;
  const result = assert.doesNotReject(box.create(name, {}, 'codex'));
  await setImmediate();
  t.mock.timers.tick(60001);
  await setImmediate();
  assert.equal(state.killed, 0);
  t.mock.timers.tick(150000);
  await result;
  assert.equal(await box.status(name), 'running');
});

test('other management commands still time out at 60 seconds', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {box, state} = setup(t);
  state.failure = 'hang';
  const result = assert.rejects(box.list(), /시간/);
  t.mock.timers.tick(59999);
  assert.equal(state.killed, 0);
  t.mock.timers.tick(1);
  await result;
  assert.equal(state.killed, 1);
});

test('create times out at ten minutes and remains recoverable if cleanup fails', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {box, name, state, dir} = setup(t);
  state.createDelayMs = 600001;
  state.failure = 'remove';
  const result = assert.rejects(box.create(name));
  await setImmediate();
  t.mock.timers.tick(599999);
  await setImmediate();
  assert.equal(state.killed, 0);
  t.mock.timers.tick(1);
  await result;
  assert.equal(state.killed, 1);
  assert.equal(existsSync(join(dir, 'sandboxes', name + '.creating')), true);
  state.failure = '';
  await box.recoverCreate(name);
  assert.equal(await box.status(name), 'absent');
  assert.equal(existsSync(join(dir, 'sandboxes', name + '.creating')), false);
});

test('state distinguishes absent, running, stopped and unknown', async t => {
  const {box, name, state} = setup(t);
  assert.equal(await box.status(name), 'absent');
  await box.create(name);
  assert.equal(await box.status(name), 'running');
  await box.stop(name);
  assert.equal(await box.status(name), 'stopped');
  state.status = 'starting';
  await assert.rejects(box.status(name));
});

test('failed create has a durable intent, cleans up and rejects duplicate names', async t => {
  const {box, name, state, calls} = setup(t);
  state.failure = 'create';
  await assert.rejects(box.create(name));
  assert.ok(state.pending);
  assert.equal(state.status, 'absent');
  state.failure = '';
  await box.create(name);
  await assert.rejects(box.create(name));
  assert.equal(calls.filter(a => a[0] === 'create').length, 2);
});

test('pending creation survives interruption and never adopts a pre-existing sandbox', async t => {
  const {box, name, other, dir, calls, state} = setup(t);
  await assert.rejects(box.create(other));
  assert.ok(!calls.some(a => a[0] === 'create' || a[0] === 'rm'));
  state.status = 'running';
  writeFileSync(join(dir, 'sandboxes', name + '.creating'), name);
  await assert.rejects(box.create(name));
  await box.recoverCreate(name);
  assert.equal(state.status, 'absent');
});

for (const failure of ['sudo', 'docker', 'network']) {
  test(failure + ' verification failure stops the sandbox and prevents exec', async t => {
    const {box, name, calls, state} = setup(t);
    await box.create(name);
    state.failure = failure;
    await assert.rejects(box.start(name));
    assert.deepEqual(calls.at(-1), ['stop', name]);
    assert.throws(() => box.exec(name, ['echo-test']));
    assert.ok(!calls.some(args => args[0] === 'rm'));
  });
}

test('only recorded names can be stopped or removed after completion', async t => {
  const {box, dir, launch, name, other, calls} = setup(t);
  assert.match(name, /^aw-[a-f0-9]+$/);
  await box.create(name);
  const create = calls.find(a => a[0] === 'create')!;
  assert.deepEqual(create.slice(0, 7), ['create', '--name', name, '--cpus', '4', '--memory', '3g']);
  assert.equal(create.at(-1), 'shell');
  assert.ok(!create.some(arg => /[\\/]/.test(arg)));
  assert.deepEqual(await box.list(), [name, other, 'foreign']);
  const reopened = new Sandbox(dir, 'fake', launch);
  for (const target of [other, 'foreign', '../' + name]) {
    await assert.rejects(reopened.stop(target));
    await assert.rejects(reopened.remove(target, true));
  }
  await assert.rejects(reopened.remove(name, false));
  assert.ok(!calls.some(a => ['stop', 'rm'].includes(a[0])));
  await reopened.stop(name);
  await reopened.remove(name, true);
  await assert.rejects(reopened.stop(name));
});

test('each restart verifies policy, connects streams and can clear idle cache', async t => {
  const {box, name, calls, state} = setup(t);
  await box.create(name, {cpus: 2, memoryGB: 4});
  assert.deepEqual(calls.find(a => a[0] === 'create')!.slice(3, 7), ['--cpus', '2', '--memory', '4g']);
  await box.start(name);
  assert.ok(calls.some(args => args[1] === 'deny' && args.at(-1) === 'mcp-proxy.anthropic.com:443'));
  assert.ok(calls.some(args => args[1] === 'deny' && args.at(-1) === 'deb.debian.org:80'));
  assert.ok(calls.some(args => args[1] === 'allow' && args.at(-1) === 'chatgpt.com:443'));
  await box.clearCache(name);
  assert.ok(calls.some(args => args.includes('/proc/sys/vm/drop_caches')));
  await box.stop(name);
  assert.throws(() => box.exec(name, ['echo-test']));
  const before = state.protections;
  assert.ok(before > 0);
  await box.start(name);
  assert.ok(state.protections > before);
  const child = box.exec(name, ['echo-test', 'one argument']);
  assert.deepEqual(calls.at(-1)?.slice(-2), ['echo-test', 'one argument']);
  child.stdin.end('ok');
  assert.equal(String((await once(child.stdout, 'data'))[0]), 'ok');
});

test('download policy exists only inside a fresh shell preparation and errors clean up', async t => {
  const {box, calls, state, dir} = setup(t);
  let freeBytes = 0;
  const admission = new Admission(dir, name => box.status(name), () => ({cpus: 4, freeBytes}));
  const build = async () => { throw new Error('fixture'); };
  await assert.rejects(box.prepare('shell', build, admission), /메모리 부족/);
  assert.equal(calls.length, 0);
  freeBytes = 11 * 2 ** 30;
  await assert.rejects(box.prepare('shell', build, admission), /fixture/);
  assert.equal(state.status, 'absent');
  assert.deepEqual(calls.filter(a => a[1] === 'allow').map(a => a.at(-1)), ['nodejs.org:443', 'registry.npmjs.org:443']);
  assert.ok(calls.some(a => a[1] === 'deny' && a.at(-1) === 'api.anthropic.com:443'));
});

test('only Codex teams use the Codex image with the same restricted policy', async t => {
  const {box, name, calls} = setup(t);
  await box.create(name, {}, 'codex');
  await box.start(name);
  assert.equal(calls.find(a => a[0] === 'create')!.at(-1), 'codex');
  assert.ok(!calls.some(a => a[1] === 'allow' && /nodejs|npmjs/.test(a.at(-1)!)));
});

test('a refresh asks for a newer image; a normal create is unchanged', async t => {
  const {box, calls, dir} = setup(t);
  const admission = new Admission(dir, name => box.status(name), () => ({cpus: 4, freeBytes: 32 * 2 ** 30}));
  const creates = () => calls.filter(a => a[0] === 'create');
  await box.prepare('claude', async () => {}, admission);
  await box.prepare('claude', async () => {}, admission, true);
  assert.deepEqual(creates()[0].slice(7), ['--deny-network', 'mcp-proxy.anthropic.com:443', 'claude']);
  assert.deepEqual(creates()[1].slice(7), ['--deny-network', 'mcp-proxy.anthropic.com:443', '--pull', 'always', 'claude']);
});

test('available means the daemon of sbx answers that it runs', async t => {
  const {dir} = setup(t);
  const answer = (output: string, code = 0) => new Sandbox(dir, 'fake', (_file, args) => {
    assert.deepEqual(args, ['daemon', 'status', '--format', 'json']);
    const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true});
    queueMicrotask(() => {child.stdout.end(output); void setImmediate().then(() => child.emit('close', code));});
    return child;
  }).available();
  assert.equal(await answer('{"status":"running"}'), true);
  assert.equal(await answer('{"status":"stopped"}'), false);
  assert.equal(await answer('not json'), false);
  assert.equal(await answer('', 1), false);
});
