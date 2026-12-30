import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {openGuard, recoverAgents} from '../backend/guest-guard.js';

function fake() {
  const calls: string[][] = [];
  const lines: string[] = [];
  const alerts: string[] = [];
  let stops = 0;
  function child() {
    return Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(),
      stderr: new PassThrough(), kill: () => true});
  }
  const helper = child();
  helper.stdin.on('data', data => lines.push(String(data).trim()));
  const box = {
    execRoot(name: string, args: string[]) {
      assert.equal(name, 'team');
      calls.push(args);
      return calls.length === 1 ? helper : child();
    },
    async stop(name: string) { assert.equal(name, 'team'); stops++; },
  };
  const send = (line: string) => helper.stdout.write(line + '\r\n');
  const open = () => openGuard(box, 'team', reason => alerts.push(reason));
  return {calls, lines, alerts, helper, box, send, open, stops: () => stops};
}

test('readiness, separate streams, memory, one stop and team barrier', async () => {
  const f = fake();
  const opening = f.open();
  assert.equal(f.calls.length, 1);
  f.send('ready claude codex');
  const guard = await opening;
  assert.throws(() => guard.start('../a', 'claude', []));
  const a = guard.start('a', 'claude', []);
  const b = guard.start('b', 'codex', []);
  assert.notEqual(a.stdin, b.stdin);
  assert.throws(() => guard.start('a', 'claude', []));
  const memory = guard.memoryBytes();
  f.send('memory 1 1024');
  assert.equal(await memory, 1024);
  const one = guard.stop('a');
  assert.deepEqual(f.lines, ['memory 1', 'stop 2 a']);
  f.send('empty 2');
  await one;
  assert.throws(() => guard.start('a', 'claude', []));
  guard.start('c', 'codex', []);
  const all = guard.stop();
  assert.throws(() => guard.start('d', 'claude', []));
  assert.equal(f.lines.at(-1), 'stop 3 *');
  f.send('empty 3');
  await all;
  f.helper.emit('close', 0);
  assert.equal(f.stops(), 0);
});

for (const issue of ['death', 'oversize', 'wrong id', 'bad memory', 'silent']) {
  test('sandbox fallback on ' + issue, async () => {
    const f = fake();
    const opening = f.open();
    f.send('ready claude codex');
    const guard = await opening;
    const pending = issue === 'bad memory' ? guard.memoryBytes() : guard.stop();
    if (issue === 'death') f.helper.emit('close', 0);
    if (issue === 'oversize') f.helper.stdout.write('x'.repeat(4096));
    if (issue === 'wrong id') f.send('empty 2');
    if (issue === 'bad memory') f.send('memory 1 9007199254740992');
    await assert.rejects(pending);
    assert.equal(f.stops(), 1);
    assert.equal(f.alerts.length, 1);
  });
}

test('rogue detection blocks launches and reports the team stop', async () => {
  const f = fake();
  const opening = f.open();
  f.send('ready claude codex');
  const guard = await opening;
  f.send('rogue');
  assert.throws(() => guard.start('a', 'codex', []));
  assert.equal(f.alerts.length, 1);
  f.send('empty 1');
  await guard.stop();
  assert.equal(f.stops(), 0);
});

test('startup and restart cleanup fail closed without confirmation', async () => {
  for (const recover of [true, false]) {
    const f = fake();
    const pending = recover ? recoverAgents(f.box, 'team') : f.open();
    f.helper.emit('close', 0);
    await assert.rejects(pending);
    assert.equal(f.stops(), 1);
  }
});

test('recovery accepts only the cleanup reply, including split CRLF', async () => {
  const f = fake();
  const recovery = recoverAgents(f.box, 'team');
  assert.equal(f.calls[0].at(-1), 'recover');
  f.helper.stdout.write('recover');
  f.send('ed');
  await recovery;
  f.helper.emit('close', 0);
  assert.equal(f.stops(), 0);
  const other = fake();
  const wrong = recoverAgents(other.box, 'team');
  other.send('ready claude');
  await assert.rejects(wrong);
  assert.equal(other.stops(), 1);
});

test('only verified CLIs can start, and a CLI exit cannot confirm a stop', async () => {
  const f = fake();
  const opening = f.open();
  f.send('ready claude');
  const guard = await opening;
  assert.throws(() => guard.start('a', 'codex', []));
  const agent = guard.start('a', 'claude', []);
  const stopping = guard.stop();
  agent.emit('close', 0);
  f.helper.emit('error', new Error());
  f.helper.emit('close', 1);
  await assert.rejects(stopping);
  assert.equal(f.stops(), 1);
});

test('fallback failure is visible to the caller and the alert handler', async () => {
  const f = fake();
  f.box.stop = async () => { throw new Error(); };
  const opening = f.open();
  f.send('ready claude');
  const guard = await opening;
  const stopping = guard.stop();
  f.send('empty 1 extra');
  await assert.rejects(stopping, /정지에 실패/);
  assert.match(f.alerts[0], /정지에 실패/);
});

test('a silent monitor stops the sandbox even without a pending request', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fake();
  const opening = f.open();
  f.send('ready codex');
  const guard = await opening;
  t.mock.timers.tick(1500);
  f.send('alive');
  t.mock.timers.tick(1500);
  assert.equal(f.stops(), 0);
  t.mock.timers.tick(500);
  assert.equal(f.stops(), 1);
  assert.throws(() => guard.start('a', 'codex', []));
});
