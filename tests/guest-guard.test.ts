import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {openGuard, recoverAgents} from '../backend/guest-guard.js';

const claude = 'a'.repeat(64);
const codex = 'b'.repeat(64);
const server = 'c'.repeat(64);
const host = 'd'.repeat(64);
const suite = {codex, 'codex-exec-server': server, 'codex-code-mode-host': host};
function fake(hashes: Parameters<typeof openGuard>[2] = {claude, ...suite}) {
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
  const open = () => openGuard(box, 'team', hashes, reason => alerts.push(reason));
  return {calls, lines, alerts, helper, box, send, open, stops: () => stops};
}

test('a slow fork inherits the registered image only until exec', async t => {
  const f = fake();
  const opening = f.open();
  f.send('ready claude codex');
  const guard = await opening;
  const stopping = guard.stop();
  f.send('empty 1');
  await stopping;
  // 실제 도우미의 /proc 판정 부분에 고정된 fork 및 exec 상태를 넣는다.
  const helper = f.calls[0][3];
  const script = String.raw`
import io, os, time
from pathlib import PurePosixPath
class Path(PurePosixPath):
    def stat(self):
        return parent_image if str(self) == '/proc/10/exe' else image
    def open(self, mode):
        return io.BytesIO(b'claude\0-p\0')
    def read_bytes(self):
        if str(self) == '/run/10':
            return registration
        if self.name != 'stat':
            raise FileNotFoundError()
        return b'11 (a ) b) S 10 0 0 0 0 ' + str(flags).encode() + b' 0'*12 + b' 123'
image = os.stat_result((0,1,1,0,0,0,100,0,0,0))
other = os.stat_result((0,2,1,0,0,0,100,0,0,0))
run, bins = Path('/run'), Path('/opt/aw-cli')
known, sizes = {'hash':'claude'}, {100}
def digest(path, st): return 'hash'
${helper.slice(helper.indexOf('def identity('), helper.indexOf('def empty('))}
${helper.slice(helper.indexOf('def registered('), helper.indexOf('def scan('))}
for flags, registration, parent_image, alarm in (
    (0x40, b'123', image, False),
    (0, b'123', image, True),
    (0x40, b'122', image, True),
    (0x40, b'', image, True),
    (0x40, b'123', other, True),
    (0, b'', image, True),
):
    assert suspect(11, Path('/proc/11/exe'), image) == alarm
# 같은 파일을 다시 exec하는 도중 받은 OPEN_EXEC도 놓치지 않는다.
flags, registration, parent_image = 0x40, b'123', image
def finish_exec(_):
    global flags
    flags = 0
time.sleep = finish_exec
assert suspect(11, Path('/proc/11/exe'), image, True)
`;
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-IS', '-'],
    {input: script, windowsHide: true});
  if ((result.error as NodeJS.ErrnoException)?.code === 'ENOENT') return t.skip('Python 없음');
  assert.equal(result.status, 0);
});

test('readiness, separate streams, memory, one stop and team barrier', async () => {
  const f = fake();
  const opening = f.open();
  assert.equal(f.calls.length, 1);
  f.send('ready claude codex');
  const guard = await opening;
  assert.throws(() => guard.start('a', 'codex-code-mode-host' as 'codex', []));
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
  const resumed = guard.start('a', 'claude', ['--resume']);
  a.emit('close', 137);
  assert.throws(() => guard.start('a', 'claude', []));
  resumed.emit('close', 0);
  guard.start('a', 'claude', []);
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
  const f = fake({claude});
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
  const f = fake({claude});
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
  const f = fake(suite);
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

test('natural exit permits another turn, pending stop blocks it and changes the guest epoch', async () => {
  const f = fake({claude});
  const opening = f.open();
  f.send('ready claude');
  const guard = await opening;
  guard.start('a', 'claude', []).emit('close', 0);
  const next = guard.start('a', 'claude', []);
  const stopping = guard.stop('a');
  next.emit('close', 0);
  assert.throws(() => guard.start('a', 'claude', []));
  f.send('empty 1');
  await stopping;
  guard.start('a', 'claude', []);
  assert.ok(f.calls[2].some((arg, i) => arg !== f.calls[3][i]));
  const all = guard.stop();
  f.send('empty 2');
  await all;
  assert.throws(() => guard.start('a', 'claude', []));
});

test('only Claude accepts a placeholder and it stays out of argv and later turns', async () => {
  const f = fake();
  const opening = f.open();
  f.send('ready claude codex');
  const guard = await opening;
  const alias = 'team-' + 42;
  for (const invalid of ['', 'A', 'a_b', 'x\n', 'sk-' + alias, 'x=y']) {
    assert.throws(() => guard.start('a', 'claude', [], invalid), /계정/);
  }
  assert.throws(() => guard.start('a', 'codex', [], alias), /계정/);
  const first = guard.start('a', 'claude', [], alias);
  assert.ok(!f.calls.flat().some(value => value.includes(alias)));
  assert.ok(String((first.stdin as PassThrough).read()).trim() === alias);
  first.emit('close', 0);
  const next = guard.start('a', 'claude', []);
  assert.equal((next.stdin as PassThrough).read(), null);
  const all = guard.stop();
  f.send('empty 1');
  await all;
});

test('hashes must name supported tools and readiness must match the requested CLIs', async () => {
  for (const hashes of [{}, {claude: 'bad'}, {codex, other: claude}, {'codex-exec-server': claude}]) {
    const f = fake(hashes);
    await assert.rejects(async () => f.open(), /해시/);
    assert.equal(f.calls.length, 0);
  }
  const f = fake(suite);
  const opening = f.open();
  assert.deepEqual(f.calls[0].slice(-4), ['-', codex, server, host]);
  f.send('ready claude codex');
  await assert.rejects(opening);
  assert.equal(f.stops(), 1);
});

test('Codex needs both distinct helpers and neither can be supplied alone', async () => {
  for (const hashes of [{codex}, {codex, 'codex-exec-server': server}, {codex, 'codex-code-mode-host': host},
    {claude, 'codex-code-mode-host': host}, {...suite, 'codex-code-mode-host': codex.toUpperCase()}]) {
    const f = fake(hashes);
    const opening = f.open();
    if (f.calls.length) f.helper.emit('close', 1);
    await assert.rejects(opening, /해시/);
    assert.equal(f.calls.length, 0);
  }
});
