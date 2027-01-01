import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {chmod, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgyDeskTurn, CodexDeskTurn} from '../backend/desk-turn.js';
import {HeaderChat} from '../backend/header-chat.js';
import {Onboarding} from '../backend/onboarding.js';
import {endStarted, RuntimeManager, treeEnder} from '../backend/runtime.js';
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

test('the tree is ended only off Windows and for a CLI this app really started', () => {
  assert.equal(treeEnder('win32', false), undefined);
  assert.equal(treeEnder('darwin', true), undefined);
  assert.equal(treeEnder('darwin', false), endStarted);
});

test('ending a started CLI reads its tree first; one that has gone or never started is only killed', async () => {
  const done: unknown[] = [];
  const end = async (pty: {pid?: number; kill(): void}) => {done.push(pty.pid); pty.kill();};
  const cli = (extra: object) => {
    const one = {kills: 0, kill() {one.kills++;}, ...extra};
    return one;
  };
  const running = cli({pid: 41, exitCode: null, signalCode: null});
  await endStarted(running, end);
  assert.deepEqual(done, [41]);
  assert.equal(running.kills, 1);
  for (const gone of [cli({}), cli({pid: 42, exitCode: 0}), cli({pid: 43, exitCode: null, signalCode: 'SIGKILL'})]) {
    await endStarted(gone, end);
    assert.equal(gone.kills, 1);
  }
  assert.deepEqual(done, [41]);
  const failing = cli({pid: 44});
  await assert.rejects(endStarted(failing, async () => {throw Error('list');}), /list/);
  assert.equal(failing.kills, 1);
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

test('the sign-in terminal ends its tree when shut down', async () => {
  const tree = held();
  let kills = 0;
  const pty = {write() {}, resize() {}, kill() {kills++;}, onData: () => ({dispose() {}}), onExit: () => ({dispose() {}})};
  const runtime = new RuntimeManager({defaultCwd: process.cwd(), providers: [provider('antigravity')], spawn: () => pty, endTree: tree.endTree});
  await runtime.initialize();
  await runtime.onboarding.auth('antigravity', 'login');
  runtime.close();
  assert.deepEqual(tree.ended, [pty]);
  assert.equal(kills, 0);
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

const alive = (pid: number) => {try {process.kill(pid, 0); return true;} catch {return false;}};

test('off Windows a stopped sign-in takes its child and a tool in a group of its own with it',
  {skip: process.platform === 'win32' && 'needs process groups'}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'stop-tree-'));
    const pids: number[] = [];
    t.after(async () => {
      for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
      await rm(dir, {recursive: true, force: true});
    });
    const out = join(dir, 'pids.json'), file = join(dir, 'cli.cjs');
    await writeFile(file, `#!${process.execPath}
const {spawn} = require('node:child_process');
const start = detached => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {detached, stdio: 'ignore'}).pid;
require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify([process.pid, start(false), start(true)]));
setInterval(() => {}, 1000);
`);
    await chmod(file, 0o700);
    const endings: Promise<void>[] = [];
    const onboarding = new Onboarding({provider: () => ({file}), environment: () => ({PATH: process.env.PATH ?? ''}),
      end: child => {endings.push(endStarted(child));}});
    const result = onboarding.auth('codex', 'status');
    for (let tries = 0; tries < 100 && !pids.length; tries++) {
      await new Promise(r => setTimeout(r, 50));
      try {pids.push(...JSON.parse(await readFile(out, 'utf8')));} catch {}
    }
    assert.equal(pids.length, 3);
    onboarding.close();
    await result;
    await Promise.all(endings);
    assert.deepEqual(pids.filter(alive), []);
  });
