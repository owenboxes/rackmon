import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgyDeskTurn, CodexDeskTurn} from '../backend/desk-turn.js';
import {HeaderChat} from '../backend/header-chat.js';
import {Onboarding} from '../backend/onboarding.js';
import {processList} from '../backend/host-runner.js';
import {endStarted, RuntimeManager, type Started} from '../backend/runtime.js';
import {defaultDesks} from '../shared/workplace.js';

const sessionId = 'eac29a20-a52a-4b2b-8fb3-905051c567b3';
const key = 'stop-tree-first-turn';

function fake() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), {write: () => true, end: () => {}}),
    kills: 0, kill() {child.kills++; return true;},
  });
  return child;
}
function recorder() {
  const ended: unknown[] = [];
  return {ended, end: (child: unknown) => {ended.push(child);}};
}
function headerChat(extra: {resume?: boolean; end?: (child: unknown) => void}) {
  const child = fake();
  const chat = new HeaderChat({file: 'fixture', args: [], cwd: process.cwd(), env: {}, sessionId,
    desk: {id: 0, x: 0, z: 0, provider: 'claude-code'}, personal: true, persistSession: true, spawn: () => child, ...extra});
  return {child, chat};
}

test('stopping a header chat ends what its CLI started, and without that it kills the CLI at once', () => {
  const {ended, end} = recorder(), tree = headerChat({end});
  tree.chat.stop(); tree.chat.stop();
  assert.deepEqual(ended, [tree.child]);
  assert.equal(tree.child.kills, 0);
  const plain = headerChat({});
  plain.chat.stop();
  assert.equal(plain.child.kills, 1);
});

test('a header chat process error and a resume that runs out of time end the tree', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const first = recorder(), broken = headerChat({end: first.end});
  broken.child.emit('error', Error('x'));
  assert.deepEqual(first.ended, [broken.child]);
  const second = recorder(), slow = headerChat({resume: true, end: second.end});
  slow.child.emit('error', Error('x'));
  assert.deepEqual(second.ended, []);
  t.mock.timers.tick(5000);
  assert.deepEqual(second.ended, [slow.child]);
});

for (const Turn of [CodexDeskTurn, AgyDeskTurn]) test(`${Turn.name} ends the tree on stop, failure and resume timeout`, t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const start = (extra: {sessionId?: string}) => {
    const child = fake(), log = recorder();
    const chat = new Turn({file: 'fixture', cwd: process.cwd(), env: {}, spawn: () => child, end: log.end, ...extra});
    chat.send('first', key);
    return {chat, child, ended: log.ended};
  };
  const stopped = start({});
  stopped.chat.stop();
  assert.deepEqual(stopped.ended, [stopped.child]);
  const failed = start({});
  failed.child.emit('error', Error('x'));
  assert.deepEqual(failed.ended, [failed.child]);
  const slow = start({sessionId});
  slow.child.emit('error', Error('x'));
  t.mock.timers.tick(5000);
  assert.deepEqual(slow.ended, [slow.child]);
  for (const one of [stopped, failed, slow]) assert.equal(one.child.kills, 0);
});

test('a sign-in that runs out of time or is closed ends the tree', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const how of ['timeout', 'close'] as const) {
    const child = fake(), log = recorder();
    const onboarding = new Onboarding({provider: () => ({file: 'fixture'}), spawn: () => child, end: log.end});
    const result = onboarding.auth('codex', 'status');
    if (how === 'timeout') t.mock.timers.tick(15000); else onboarding.close();
    assert.equal((await result).ok, true);
    assert.deepEqual(log.ended, [child]);
    assert.equal(child.kills, 0);
  }
});

test('off Windows a started CLI is ended with its tree; one that has gone or never started is only killed', async () => {
  const done: unknown[] = [];
  const end = async (pty: {pid?: number; kill(): void}) => {done.push(pty.pid); pty.kill();};
  const cli = (extra: object) => {
    const one = {kills: 0, kill() {one.kills++;}, ...extra};
    return one;
  };
  const how = {platform: 'darwin' as const, end};
  const running = cli({pid: 41, exitCode: null, signalCode: null});
  await endStarted(running, how);
  assert.deepEqual(done, [41]);
  assert.equal(running.kills, 1);
  for (const gone of [cli({}), cli({pid: 42, exitCode: 0}), cli({pid: 43, exitCode: null, signalCode: 'SIGKILL'})]) {
    await endStarted(gone, how);
    assert.equal(gone.kills, 1);
  }
  assert.deepEqual(done, [41]);
  const failing = cli({pid: 44});
  await assert.rejects(endStarted(failing, {platform: 'darwin', end: async () => {throw Error('list');}}), /list/);
  assert.equal(failing.kills, 1);
});

test('on Windows the tree goes at once, while Node still holds the CLI, and a failure falls back to kill', async () => {
  const calls: string[] = [];
  const cli = (extra: object) => ({kill() {calls.push('kill');}, ...extra});
  const done = endStarted(cli({pid: 41, exitCode: null, signalCode: null}), {platform: 'win32', tree: pid => {calls.push('tree ' + pid);}});
  assert.deepEqual(calls, ['tree 41', 'kill'], 'nothing is awaited before the tree is ended');
  await done;
  calls.length = 0;
  await assert.rejects(endStarted(cli({pid: 42}), {platform: 'win32', tree: () => {throw Error('denied');}}), /denied/);
  assert.deepEqual(calls, ['kill']);
  calls.length = 0;
  const never = () => {throw Error('must not end a tree');};
  await endStarted(cli({pid: 43, exitCode: 1}), {platform: 'win32', tree: never});
  await endStarted(cli({}), {platform: 'win32', tree: never});
  assert.deepEqual(calls, ['kill', 'kill']);
});

function held() {
  let release!: () => void;
  const ended: unknown[] = [];
  const pending = new Promise<void>(resolve => {release = resolve;});
  return {ended, release: () => release(), endTree: (child: unknown) => {ended.push(child); return pending;}};
}
const provider = (id: 'codex' | 'antigravity') => ({id, name: id, file: process.execPath, args: []});
const settled = (value: Promise<unknown>) => Promise.race([value.then(() => true), new Promise<boolean>(r => setImmediate(() => r(false)))]);

test('shutting down waits until the tree of a sign-in is ended', async () => {
  const tree = held(), child = fake();
  const runtime = new RuntimeManager({providers: [provider('codex')], endTree: tree.endTree, onboarding: {spawn: () => child}});
  await runtime.initialize();
  const result = runtime.onboarding.auth('codex', 'status');
  runtime.close();
  await result;
  assert.deepEqual(tree.ended, [child]);
  const cleanup = runtime.cleanup();
  assert.equal(await settled(cleanup), false);
  tree.release();
  await cleanup;
});

test('a tree that could not be ended is written to the error log', async () => {
  const logged: string[] = [], child = fake();
  const runtime = new RuntimeManager({providers: [provider('codex')], onboarding: {spawn: () => child},
    errorLog: where => {logged.push(where);}, endTree: async () => {throw Error('denied');}});
  await runtime.initialize();
  const result = runtime.onboarding.auth('codex', 'status');
  runtime.close();
  await result;
  await runtime.cleanup();
  assert.deepEqual(logged, ['runtime.stop-tree']);
});

test('the sign-in terminal ends its tree when shut down', async () => {
  const tree = held();
  let kills = 0;
  const pty = {write() {}, resize() {}, kill() {kills++;}, onData: () => ({dispose() {}}), onExit: () => ({dispose() {}})};
  const runtime = new RuntimeManager({defaultCwd: process.cwd(), providers: [provider('antigravity')], spawn: () => pty, endTree: tree.endTree});
  await runtime.initialize();
  await runtime.onboarding.auth('antigravity', 'login');
  runtime.close();
  assert.equal(tree.ended.length, 1);
  assert.equal(kills, 0);
  const handed = tree.ended[0] as Started;
  assert.equal(handed.unheld, true);
  handed.kill();
  assert.equal(kills, 1);
  tree.release();
  await runtime.cleanup();
});

for (const id of ['claude-code', 'codex', 'antigravity'] as const) test(`shutting down ends the tree of a ${id} desk chat and waits for it`, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'stop-tree-chat-'))), layoutFile = join(root, 'workplace.json');
  t.after(() => rm(root, {recursive: true, force: true}));
  await writeFile(layoutFile, JSON.stringify({version: 2, projects: [], desks: defaultDesks()}));
  const tree = held(), child = fake();
  const runtime = new RuntimeManager({layoutFile, defaultCwd: root, usageLimits: {spawn: () => {throw Error('unexpected');}},
    providers: [{id, name: id, file: 'fixture.exe', args: []}], spawn: () => {throw Error('unexpected terminal');},
    chatSpawn: () => child, endTree: tree.endTree});
  await runtime.initialize();
  const desk = runtime.snapshot().desks[1]!;
  const {runId} = await runtime.prepareDeskChat({deskId: 1, provider: id, cwd: root, key: 'stop-tree-prepare-1',
    expected: {provider: desk.provider ?? null, cwd: desk.projectCwd ?? null, projectId: desk.projectId ?? null, terminalId: desk.terminalId ?? null, runId: desk.chat?.runId ?? null}});
  await runtime.startDeskChat({deskId: 1, runId, key: 'stop-tree-start-001'});
  runtime.sendDeskChat({deskId: 1, runId, text: 'hello', key: 'stop-tree-send-00001'});
  runtime.close();
  assert.deepEqual(tree.ended, [child]);
  assert.equal(child.kills, 0);
  const cleanup = runtime.cleanup();
  assert.equal(await settled(cleanup), false);
  tree.release();
  await cleanup;
});

// Real processes from here on, all made by these tests.
const alive = (pid: number) => {try {process.kill(pid, 0); return true;} catch {return false;}};
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const slash = (path: string) => path.replace(/\\/g, '/');
type Box = {dir: string; cli: string; tool: string; pids: (names: string[]) => Promise<number[]>; left: (pids: number[]) => Promise<number[]>};

/** A stand-in CLI starts tools the ways an agent CLI does: a plain child, one in a group of its own, one behind a shell. */
async function box(t: TestContext): Promise<Box> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'stop-tree-')));
  const tool = join(dir, 'tool.cjs'), cli = join(dir, 'cli.cjs'), seen = new Set<number>();
  t.after(async () => {
    for (const pid of seen) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  });
  await writeFile(tool, `require('node:fs').writeFileSync(require('node:path').join(${JSON.stringify(dir)}, process.argv[2]), String(process.pid));
setInterval(() => {}, 1000);`);
  const shell = process.platform === 'win32' ? `['cmd.exe', ['/d', '/c', process.execPath, tool, 'shell']]`
    : `['/bin/sh', ['-c', '"$0" "$1" shell; :', process.execPath, tool]]`;
  await writeFile(cli, `const {spawn} = require('node:child_process');
const tool = ${JSON.stringify(tool)}, o = {stdio: 'ignore', windowsHide: true, env: {...process.env, NODE_OPTIONS: ''}};
spawn(process.execPath, [tool, 'plain'], o);
spawn(process.execPath, [tool, 'detached'], {...o, detached: true}).unref();
spawn(...${shell}, o);
setInterval(() => {}, 1000);`);
  const pids = async (names: string[]) => {
    for (let tries = 0; tries < 200; tries++) {
      const found = await Promise.all(names.map(name => readFile(join(dir, name), 'utf8').then(Number, () => 0)));
      found.forEach(pid => {if (pid) seen.add(pid);});
      if (found.every(Boolean)) return found;
      await pause(50);
    }
    throw Error('the tools did not start');
  };
  const left = async (all: number[]) => {
    for (let tries = 0; tries < 100 && all.some(alive); tries++) await pause(50);
    return all.filter(alive);
  };
  return {dir, cli, tool, pids, left};
}
const tools = ['plain', 'detached', 'shell'];

test('a stopped sign-in takes every tool of its CLI with it', async t => {
  const {dir, cli, pids, left} = await box(t), logged: string[] = [], back = process.cwd();
  // The sign-in is asked as `codex login status`, so node runs the file of that name in the current folder.
  await writeFile(join(dir, 'login'), `require(${JSON.stringify(cli)});`);
  const runtime = new RuntimeManager({providers: [{id: 'codex', name: 'codex', file: process.execPath, args: []}], errorLog: where => {logged.push(where);}});
  await runtime.initialize();
  process.chdir(dir);
  try {
    const result = runtime.onboarding.auth('codex', 'status');
    const started = await pids(tools);
    runtime.close();
    await result;
    await runtime.cleanup();
    assert.deepEqual(await left(started), []);
    assert.deepEqual(logged, []);
  } finally {process.chdir(back); runtime.close();}
});

test('a stopped desk chat takes the tools of a Node CLI and of a CLI that is not Node', async t => {
  const endings: Promise<void>[] = [], end = (child: Started) => {endings.push(endStarted(child));};
  const env = process.env as Record<string, string>;

  const node = await box(t);
  await writeFile(join(node.dir, 'exec'), `require(${JSON.stringify(node.cli)});`);
  const turn = new CodexDeskTurn({file: process.execPath, cwd: node.dir, env, end});
  turn.send('hello', key);
  const fromNode = await node.pids(tools);
  turn.stop();
  await Promise.all(endings);
  assert.deepEqual(await node.left(fromNode), []);

  const other = await box(t), win = process.platform === 'win32';
  const script = join(other.dir, win ? 'cli.cmd' : 'cli.sh');
  await writeFile(script, `${win ? '@' : ''}"${process.execPath}" "${other.tool}" direct\n${win ? '' : ':\n'}`);
  const chat = new HeaderChat({file: win ? process.env.ComSpec! : '/bin/sh', args: win ? ['/d', '/c', script] : [script], cwd: other.dir, env, sessionId,
    desk: {id: 0, x: 0, z: 0, provider: 'claude-code'}, personal: true, persistSession: true, end});
  const direct = await other.pids(['direct']);
  chat.stop();
  await Promise.all(endings);
  assert.deepEqual(await other.left(direct), []);
});

test('a stopped sign-in terminal takes every tool of its CLI with it', async t => {
  const {dir, cli, pids, left} = await box(t), logged: string[] = [], options = process.env.NODE_OPTIONS;
  const runtime = new RuntimeManager({defaultCwd: dir, providers: [{id: 'antigravity', name: 'AGY', file: process.execPath, args: []}],
    errorLog: where => {logged.push(where);}});
  t.after(() => runtime.close());
  await runtime.initialize();
  let started: number[];
  process.env.NODE_OPTIONS = `--require "${slash(cli)}"`;
  try {
    await runtime.onboarding.auth('antigravity', 'login');
    started = await pids(tools);
  } finally {if (options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = options;}
  runtime.close();
  await runtime.cleanup();
  assert.deepEqual(await left(started), []);
  assert.deepEqual(logged, []);
});

const windows = {skip: process.platform !== 'win32' && 'the Windows path'};
/** A pseudo terminal as far as ending it goes: Node holds nothing on it. Its process is a child of this one. */
async function unheld(t: TestContext) {
  const made = await box(t);
  const root = spawn(process.execPath, [made.cli], {stdio: 'ignore', windowsHide: true});
  t.after(() => {root.kill();});
  const [plain, detached, shell] = await made.pids(tools);
  let kills = 0;
  return {root, made, plain, all: [root.pid!, plain, detached, shell], kills: () => kills,
    child: {pid: root.pid, unheld: true as const, exitCode: null as number | null, kill: () => {kills++; root.kill();}}};
}

test('a terminal whose number is not a child of this app is left alone', windows, async t => {
  const {child, all, kills} = await unheld(t);
  const list = async (limit: number) => (await processList(limit)).map(p => p.pid === child.pid ? {...p, parent: 4} : p);
  await assert.rejects(endStarted(child, {list}), /이 앱이 띄운/);
  assert.deepEqual(all.filter(alive), all);
  assert.equal(kills(), 0);
});

// A console closes only while its first process runs, and one that waits for a child leaves as soon as that child is ended.
test('a terminal is killed while its first process still runs, even when that one only waits for a child', windows, async t => {
  const made = await box(t), launcher = join(made.dir, 'launcher.cjs');
  await writeFile(launcher, `require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(made.cli)}], {stdio: 'ignore', windowsHide: true});`);
  const root = spawn(process.execPath, [launcher], {stdio: 'ignore', windowsHide: true});
  t.after(() => {root.kill();});
  const started = await made.pids(tools), atKill: boolean[] = [];
  await endStarted({pid: root.pid, unheld: true, get exitCode() {return root.exitCode;}, kill: () => {atKill.push(alive(root.pid!)); root.kill();}});
  assert.deepEqual(atKill, [true]);
  assert.deepEqual(await made.left([root.pid!, ...started]), []);
});

test('a terminal that ends while the list is read is left alone', windows, async t => {
  const {child, all, kills} = await unheld(t);
  const list = async (limit: number) => {const rows = await processList(limit); child.exitCode = 0; return rows;};
  await assert.rejects(endStarted(child, {list}), /먼저 끝나/);
  assert.deepEqual(all.filter(alive), all);
  assert.equal(kills(), 0);
});

test('a terminal is still killed when the list cannot be read', windows, async t => {
  const {child, kills} = await unheld(t);
  await assert.rejects(endStarted(child, {list: async () => {throw Error('busy');}}), /목록/);
  assert.equal(kills(), 1);
});

test('an older process whose parent number was reused is neither ended nor counted', windows, async t => {
  const other = await box(t);
  const older = spawn(process.execPath, [other.tool, 'older'], {stdio: 'ignore', windowsHide: true});
  t.after(() => {older.kill();});
  await other.pids(['older']);
  await pause(50);
  const {child, all, made, plain, kills} = await unheld(t);
  const list = async (limit: number) => (await processList(limit)).map(p => p.pid === older.pid ? {...p, parent: plain} : p);
  await endStarted(child, {list});
  assert.deepEqual(await made.left(all), []);
  assert.equal(alive(older.pid!), true);
  assert.equal(kills(), 1);
});
