// Every program here is a fake script in a temp folder. No installed CLI is ever started.
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {agentUpdatesRequest, cliGate, createAgentUpdates, createGate, guardRuntime, holders, inUse, latestVersion, listProcesses,
  copilotProgram, installedPrograms, opencodeProgram, type Options, type ProcessRow, type Program} from '../backend/agent-updates.js';
import {createAsk} from '../backend/top-agent.js';

const fake = `const fs=require('fs'),path=require('path');
const at=name=>path.join(__dirname,name),read=()=>JSON.parse(fs.readFileSync(at('state.json'),'utf8'));
const log=word=>fs.appendFileSync(at('log'),word+'\\n');
const [verb]=process.argv.slice(2),state=read();
if(verb==='--version'){if(state.broken)process.exit(1);console.log('fake-cli '+state.version);}
else if(verb==='idle')setInterval(()=>{},1000);
else if(verb==='acp')process.stdin.once('data',d=>{if(state.connect==='broken')process.exit(1);
  console.log(JSON.stringify({jsonrpc:'2.0',id:JSON.parse(String(d).split('\\n')[0]).id,result:{protocolVersion:1}}));setInterval(()=>{},1000);});
else if(verb==='update'){log('start '+state.name);
  const finish=()=>{const next=read();if(next.mode!=='same'&&next.mode!=='fail')next.version=next.to;if(next.mode==='unreadable')next.broken=true;
    fs.writeFileSync(at('state.json'),JSON.stringify(next));log('end '+state.name);process.exit(next.mode==='fail'?1:0);};
  if(state.mode==='slow'){const wait=setInterval(()=>{if(fs.existsSync(at('go'))){clearInterval(wait);finish();}},10);}
  else if(state.mode==='hang')setInterval(()=>{},1000);
  else finish();
}`;

const self = (): ProcessRow => ({pid: process.pid, parent: 1, name: 'node.exe', path: process.execPath, command: 'node test'});
const until = async (done: () => boolean | Promise<boolean>, what = 'condition') => {
  for (let i = 0; i < 500; i++) {if (await done()) return; await new Promise(r => setTimeout(r, 10));}
  assert.fail('timed out: ' + what);
};
const settled = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => {done = true;}, () => {done = true;});
  await new Promise(r => setTimeout(r, 40));
  return done;
};

function fixture(t: TestContext, over: Partial<Options> = {}, folder = 'programs') {
  const root = mkdtempSync(join(tmpdir(), 'aw-updates-'));
  const closers: (() => void)[] = [];
  t.after(() => {for (const close of closers) close(); rmSync(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});});
  const make = (name: string, more: Partial<Program> = {}) => {
    const pkg = join(root, folder, 'node_modules', '@fake', name), bin = join(pkg, 'bin'), cli = join(bin, 'cli.js');
    mkdirSync(bin, {recursive: true});
    writeFileSync(cli, fake);
    const set = (value: object) => writeFileSync(join(bin, 'state.json'), JSON.stringify(
      {name, version: '1.0.0', to: '1.1.0', ...existsSync(join(bin, 'state.json')) ? JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8')) : {}, ...value}));
    set({});
    const program: Program = {id: 'codex', name: 'Codex', start: {file: process.execPath, args: [cli]}, version: ['--version'],
      update: ['update'], manual: 'codex update', inPlace: true, lookup: '@fake/' + name,
      match: {files: [], folders: [pkg], names: ['codex'], script: true}, ...more};
    return {program, pkg, cli, set, go: () => writeFileSync(join(bin, 'go'), ''),
      log: () => existsSync(join(bin, 'log')) ? readFileSync(join(bin, 'log'), 'utf8').trim().split('\n') : []};
  };
  const one = make('one');
  const world = {rows: [] as ProcessRow[], unreadable: false, app: null as 'turn' | 'session' | null, latest: '1.1.0' as string | null,
    now: new Date(2027, 0, 1, 12), programs: [one.program], lookups: 0};
  const gate = createGate(), file = join(root, 'agent-updates.json');
  const open = (more: Partial<Options> = {}) => {
    const updates = createAgentUpdates({file, gate, spawn, programs: async () => world.programs,
      processes: async () => {if (world.unreadable) throw Error('no'); return [self(), ...world.rows];},
      latest: async () => {world.lookups++; return world.latest;}, busy: () => world.app, now: () => world.now,
      appMs: 10, outsideMs: 20, recheckMs: 10, everyMs: 3600000, firstMs: 3600000, ...over, ...more});
    closers.push(() => updates.close());
    return updates;
  };
  const updates = open();
  const row = async (id = 'codex', from = updates) => (await from.view()).programs.find(p => p.id === id)!;
  return {root, file, gate, updates, open, row, world, make, one};
}
const outside = (pkg: string): ProcessRow[] => [
  {pid: 900001, parent: 1, name: 'Orca.exe', path: 'C:\\Apps\\Orca.exe', command: 'Orca.exe'},
  {pid: 900002, parent: 900001, name: 'node.exe', path: 'C:\\nodejs\\node.exe', command: `node "${join(pkg, 'bin', 'codex.js')}"`},
];

test('a new version waits for the running task, and a new task of that CLI waits for the update', async t => {
  const f = fixture(t);
  f.one.set({mode: 'slow'});
  const running = await f.gate.task(['codex']);
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual([(await f.row()).status, (await f.row()).reason, (await f.row()).available], ['waiting', 'app-task', '1.1.0']);
  assert.deepEqual(f.one.log(), []);
  const next = f.gate.task(['codex']);
  assert.equal(await settled(next), false);
  // A turn of the task already running goes on.
  (await f.gate.turn('codex'))();
  running();
  await until(() => f.one.log().length === 1, 'update started');
  assert.equal((await f.row()).status, 'updating');
  assert.equal(await settled(next), false);
  assert.equal(f.gate.tryTurn('codex'), null);
  f.one.go();
  (await next)();
  assert.deepEqual([(await f.row()).status, (await f.row()).version], ['updated', '1.1.0']);
});

test('overlapping and back-to-back tasks cannot starve a waiting update', async t => {
  const f = fixture(t);
  const first = await f.gate.task(['codex', 'claude']), second = await f.gate.task(['codex']);
  await f.updates.consent(true);
  await f.updates.check();
  const order: string[] = [];
  const later = f.gate.task(['claude', 'codex']).then(release => {order.push('task after ' + f.one.log().length + ' log lines'); release();});
  // A task that waits for one CLI holds none of the others.
  assert.equal(f.gate.active('claude'), 1);
  first();
  assert.equal(await settled(later), false);
  assert.deepEqual(f.one.log(), []);
  second();
  await later;
  assert.deepEqual(order, ['task after 2 log lines']);
});

test('a stopped task leaves the queue without a lease', async t => {
  const f = fixture(t), stop = new AbortController();
  f.gate.drain('codex');
  const waiting = f.gate.task(['codex'], stop.signal);
  stop.abort();
  await assert.rejects(waiting);
  f.gate.open('codex');
  assert.equal(f.gate.active('codex'), 0);
});

test('an outside program defers an in-place CLI without holding app tasks, and says which one', async t => {
  const f = fixture(t);
  f.world.rows = outside(f.one.pkg);
  await f.updates.consent(true);
  await f.updates.check();
  const row = await f.row();
  assert.deepEqual([row.status, row.reason, row.holders], ['waiting', 'outside', ['node.exe (Orca.exe)']]);
  assert.deepEqual(f.one.log(), []);
  const task = f.gate.tryTask('codex');
  assert.ok(task, 'new app tasks are not held');
  task();
  f.world.rows = [];
  await until(async () => (await f.row()).status === 'updated', 'retried once the program closed');
});

test('a program that appears while a task is running is found again right before the start', async t => {
  const f = fixture(t, {outsideMs: 60000});
  const running = await f.gate.task(['codex']);
  await f.updates.consent(true);
  await f.updates.check();
  assert.equal((await f.row()).reason, 'app-task');
  f.world.rows = outside(f.one.pkg);
  running();
  await until(async () => (await f.row()).reason === 'outside', 'found before the start');
  assert.deepEqual(f.one.log(), []);
  assert.ok(f.gate.tryTask('codex'));
});

test('a side-by-side CLI updates while it runs outside the app', async t => {
  const f = fixture(t);
  f.world.programs = [{...f.one.program, id: 'claude', name: 'Claude Code', inPlace: false}];
  f.world.rows = [{pid: 900003, parent: 1, name: 'claude.exe', path: f.one.cli, command: null}];
  await f.updates.consent(true);
  await f.updates.check();
  await until(async () => (await f.row('claude')).status === 'updated');
});

test('a list that cannot be read, or lacks this process, counts as in use', async t => {
  const f = fixture(t);
  f.world.unreadable = true;
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual([(await f.row()).status, (await f.row()).reason], ['waiting', 'process-list']);
  assert.deepEqual(f.one.log(), []);
  assert.ok(f.gate.tryTask('codex'));
  assert.throws(() => holders(f.one.program, []));
  assert.throws(() => holders(f.one.program, [{pid: 5, parent: 1, name: 'a', path: null, command: null}]));
});

test('matching counts the npm package only, and counts what it cannot read', t => {
  const f = fixture(t), program: Program = {...f.one.program, match: {files: ['C:\\x\\claude.exe'],
    folders: ['C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex'], names: ['codex'], script: true}};
  const count = (more: Partial<ProcessRow>) => holders(program, [self(), {pid: 7, parent: 1, name: 'codex.exe', path: null, command: null, ...more}]).length;
  assert.equal(count({path: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\resources\\codex.exe', command: 'codex.exe app-server'}), 0);
  assert.equal(count({path: 'C:\\Users\\a\\.vscode\\extensions\\openai.chatgpt-1\\bin\\codex.exe', command: 'codex.exe app-server'}), 0);
  assert.equal(count({path: 'c:\\users\\A\\appdata\\roaming\\npm\\node_modules\\@openai\\codex\\vendor\\codex.exe'}), 1);
  assert.equal(count({name: 'node.exe', path: 'C:\\n\\node.exe', command: 'node C:/Users/a/AppData/Roaming/npm//node_modules/@openai/codex/bin/codex.js'}), 1);
  assert.equal(count({name: 'node.exe', path: 'C:\\n\\node.exe', command: 'node C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex-other\\x.js'}), 0);
  assert.equal(count({}), 1, 'a codex.exe with no readable path');
  assert.equal(count({name: 'node.exe', path: 'C:\\n\\node.exe'}), 1, 'a node process with no readable command line');
  assert.equal(count({name: 'x.exe', path: 'C:\\x\\claude.exe.old.123', command: 'x'}), 1, 'a renamed running executable');
});

test('the real process list finds a program in a folder with a Korean name', async t => {
  if (process.platform !== 'win32' && process.platform !== 'linux') return t.skip('no process list here');
  const f = fixture(t, {}, '한글 폴더');
  const child = spawn(process.execPath, [f.one.cli, 'idle'], {stdio: 'ignore', windowsHide: true});
  t.after(async () => {if (child.exitCode === null) {child.kill(); await new Promise(r => child.once('close', r));}});
  await new Promise(r => child.once('spawn', r));
  assert.equal((await inUse(f.one.program, listProcesses)).length, 1);
  assert.equal((await inUse(f.one.program, listProcesses, 'outside')).length, 0, 'our own child is not an outside program');
});

// ---- A node process that is just ending is listed for a moment with neither path nor command
const hidden = (pid: number): ProcessRow => ({pid, parent: 1, name: 'node.exe', path: null, command: null});
/** A list with another ending process every time. */
const ending = () => {let pid = 910000; return async () => [self(), hidden(++pid)];};

test('an ending process does not delay the update, neither at the first look nor right before the start', async t => {
  const f = fixture(t, {processes: ending(), outsideMs: 60000});
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual([(await f.row()).status, f.one.log()], ['updated', ['start one', 'end one']]);
});

test('an unreadable process that stays keeps the update waiting', async t => {
  const f = fixture(t, {outsideMs: 60000});
  f.world.rows = [hidden(910001)];
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual([(await f.row()).reason, (await f.row()).holders, f.one.log()], ['outside', ['node.exe'], []]);
});

test('what a row shows clearly counts at once; an unreadable one is read again and judged on what it then shows', async t => {
  const f = fixture(t), program = f.one.program;
  const clear = outside(f.one.pkg);
  let reads = 0;
  const lists = (...all: ProcessRow[][]) => {reads = 0; return async () => [self(), ...all[Math.min(reads++, all.length - 1)]!];};
  assert.deepEqual([await inUse(program, lists(clear), 'all', 1), reads], [['node.exe (Orca.exe)'], 1]);
  // A command that matches is clear although the path is hidden.
  assert.deepEqual([(await inUse(program, lists([{...clear[1]!, path: null}]), 'all', 1)).length, reads], [1, 1]);
  assert.deepEqual([await inUse(program, lists([]), 'all', 1), reads], [[], 1]);
  assert.deepEqual([await inUse(program, lists([hidden(7)], [{...clear[1]!, pid: 7}]), 'all', 1), reads], [['node.exe'], 2]);
  // A program that showed up in the meantime counts too.
  assert.deepEqual(await inUse(program, lists([hidden(7)], clear), 'all', 1), ['node.exe (Orca.exe)']);
  assert.deepEqual(await inUse(program, lists([hidden(7)], []), 'all', 1), []);
  assert.deepEqual(await inUse(program, lists([hidden(7)], [hidden(8)]), 'all', 1), []);
});

test('a second list that cannot be read counts as in use', async t => {
  let reads = 0;
  const f = fixture(t, {outsideMs: 60000, processes: async () => {if (reads++) throw Error('no'); return [self(), hidden(910001)];}});
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual([(await f.row()).reason, f.one.log()], ['process-list', []]);
});

test('closing during the pause starts nothing', async t => {
  let reads = 0;
  const f = fixture(t, {recheckMs: 200, processes: async () => {reads++; return [self(), hidden(910001)];}});
  await f.updates.consent(true);
  const checking = f.updates.check();
  await until(() => reads === 1, 'first list read');
  f.updates.close();
  await checking;
  assert.deepEqual([reads, f.one.log()], [1, []]);
});

test('an open app terminal keeps the update waiting but does not hold new tasks', async t => {
  const f = fixture(t);
  f.world.app = 'session';
  await f.updates.consent(true);
  await f.updates.check();
  assert.equal((await f.row()).reason, 'app-session');
  assert.deepEqual(f.one.log(), []);
  assert.ok(f.gate.tryTask('codex'));
});

test('a busy app chat holds new tasks until its turn ends', async t => {
  const f = fixture(t);
  f.world.app = 'turn';
  await f.updates.consent(true);
  await f.updates.check();
  assert.equal((await f.row()).reason, 'app-task');
  assert.equal(f.gate.tryTask('codex'), null);
  f.world.app = null;
  await until(async () => (await f.row()).status === 'updated');
});

test('a turn arriving between the process check and the start is held', async t => {
  let arrived: (() => void) | null | undefined;
  const f = fixture(t, {processes: async () => {
    if (f.gate.state('codex') === 'updating') arrived = f.gate.tryTurn('codex');
    return [self()];
  }});
  await f.updates.update('codex');
  assert.equal(arrived, null);
  assert.equal((await f.row()).status, 'updated');
});

test('two updates never overlap', async t => {
  const f = fixture(t), two = f.make('two', {id: 'antigravity', name: 'Antigravity'});
  f.one.set({mode: 'slow'});
  two.set({mode: 'slow'});
  f.world.programs = [f.one.program, two.program];
  const first = f.updates.update('codex'), second = f.updates.update('antigravity');
  await until(() => f.one.log().length === 1);
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(two.log(), []);
  assert.equal((await f.row('antigravity')).status, 'waiting');
  f.one.go();
  two.go();
  await Promise.all([first, second]);
  assert.deepEqual([...f.one.log(), ...two.log()], ['start one', 'end one', 'start two', 'end two']);
});

test('without consent nothing is looked up or updated; a manual update still works', async t => {
  const f = fixture(t);
  for (const answer of [null, false]) {
    if (answer === false) await f.updates.consent(false);
    await f.updates.check();
    assert.equal((await f.updates.view()).consent, answer);
    assert.deepEqual([f.world.lookups, f.one.log().length], [0, 0]);
  }
  await f.updates.update('codex');
  assert.equal((await f.row()).status, 'updated');
});

test('a program whose automatic update is off is left alone', async t => {
  const f = fixture(t);
  await f.updates.consent(true);
  await f.updates.automatic('codex', false);
  await f.updates.check();
  assert.deepEqual([f.one.log().length, (await f.row()).automatic], [0, false]);
});

test('an offline lookup is not a failure', async t => {
  const f = fixture(t);
  f.world.latest = null;
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual([(await f.row()).status, f.one.log().length], ['unchecked', 0]);
});

for (const [mode, reason] of [['fail', 'exit'], ['unreadable', 'version']] as const) {
  test(`a failure (${reason}) is shown as one and the same version is not tried again`, async t => {
    const f = fixture(t);
    f.one.set({mode});
    await f.updates.consent(true);
    await f.updates.check();
    assert.deepEqual([(await f.row()).status, (await f.row()).reason], ['failed', reason]);
    f.world.now = new Date(2027, 0, 5);
    f.one.set({mode: 'ok', broken: false, version: '1.0.0'});
    await f.updates.check();
    assert.equal(f.one.log().length, 2);
    f.world.latest = '1.2.0';
    await f.updates.check();
    assert.equal(f.one.log().length, 4);
  });
}

test('a failed connection check is a failure', async t => {
  const f = fixture(t);
  f.world.programs = [{...f.one.program, connect: ['acp']}];
  f.one.set({connect: 'broken'});
  await f.updates.update('codex');
  assert.deepEqual([(await f.row()).status, (await f.row()).reason], ['failed', 'connect']);
  f.one.set({connect: 'ok', version: '1.0.0'});
  await f.updates.update('codex');
  assert.equal((await f.row()).status, 'updated');
});

test('an unchanged version means latest, and is tried again only the next day', async t => {
  const f = fixture(t);
  f.one.set({mode: 'same'});
  await f.updates.consent(true);
  await f.updates.check();
  assert.equal((await f.row()).status, 'latest');
  await f.updates.check();
  assert.equal(f.one.log().length, 2);
  const task = f.gate.tryTask('codex');
  assert.ok(task, 'nothing is held');
  task();
  f.world.now = new Date(2027, 0, 2);
  await f.updates.check();
  assert.equal(f.one.log().length, 4);
});

test('a version the program is already at or past is not updated', async t => {
  const f = fixture(t);
  f.world.latest = '0.9.9';
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual([(await f.row()).status, f.one.log().length], ['latest', 0]);
});

test('a CLI with no version lookup is checked with its command once a day, across restarts', async t => {
  const f = fixture(t);
  f.world.programs = [{...f.one.program, lookup: undefined}];
  f.one.set({mode: 'same'});
  await f.updates.consent(true);
  await f.updates.check();
  await f.updates.check();
  f.updates.close();
  const again = f.open();
  await again.check();
  assert.equal(f.one.log().length, 2);
  f.world.now = new Date(2027, 0, 2);
  await again.check();
  assert.equal(f.one.log().length, 4);
});

test('an update that passes the time limit ends with an unknown result', async t => {
  const f = fixture(t, {timeoutMs: 1500});
  f.one.set({mode: 'hang'});
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual([(await f.row()).status, (await f.row()).reason, (await f.row()).version], ['unknown', 'timeout', '1.0.0']);
  assert.ok(f.gate.tryTask('codex'));
});

test('closing the app during an update records an unknown result and leaves the updater running', async t => {
  const f = fixture(t);
  f.one.set({mode: 'slow'});
  await f.updates.consent(true);
  const checking = f.updates.check();
  await until(() => f.one.log().length === 1);
  f.updates.close();
  await checking;
  assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).programs.codex.status, 'unknown');
  f.one.go();
  await until(() => f.one.log().length === 2, 'the updater was not killed');
  const again = f.open();
  const row = await f.row('codex', again);
  assert.deepEqual([row.status, row.reason, row.version], ['unknown', 'closed', '1.1.0']);
  await again.check();
  assert.equal(f.one.log().length, 2);
});

test('a marker left by a crashed app reads as unknown', async t => {
  const f = fixture(t);
  writeFileSync(f.file, JSON.stringify({consent: true, programs: {codex: {status: 'updating', tried: {target: '1.1.0', day: '2027-01-01'}}}}));
  const updates = f.open();
  assert.deepEqual([(await f.row('codex', updates)).status, (await f.row('codex', updates)).reason], ['unknown', 'restart']);
  await updates.check();
  assert.equal(f.one.log().length, 0);
});

test('a damaged consent file counts as not asked', async t => {
  const f = fixture(t);
  writeFileSync(f.file, '{"consent":');
  assert.equal((await f.open().view()).consent, null);
});

test('without a spawner handed in, a test run cannot start any update', async t => {
  const f = fixture(t, {spawn: undefined});
  await f.updates.update('codex');
  assert.deepEqual([(await f.row()).status, (await f.row()).reason, f.one.log().length], ['failed', 'start', 0]);
});

test('the coordinator ask waits while its CLI updates, but not while it only waits to', async () => {
  let started = 0;
  const ask = createAsk({executable: async () => {started++; return null;}, env: {}});
  const who = {role: 'top', cli: 'claude' as const, model: 'sonnet'};
  cliGate.drain('claude');
  await ask(who, 'x', {});
  assert.equal(started, 1);
  const release = cliGate.begin('claude')!;
  try {
    const waiting = ask(who, 'x', {});
    assert.equal(await settled(waiting), false);
    assert.equal(started, 1);
    release();
    await waiting;
    assert.equal(started, 2);
  } finally {release();}
});

test('the app holds new chats and terminals while an update waits, and turns only while it runs', async () => {
  const gate = createGate(), calls: string[] = [];
  const runtime = {
    snapshot: () => ({desks: [{id: 0, provider: 'codex'}]}),
    startDeskChat: async (_input: object) => {calls.push('start'); return 1;},
    launch: async (_input: object) => {calls.push('launch'); return 1;},
    sendDeskChat: (_input: object) => {calls.push('send'); return 1;},
    usageLimits: async (refresh: boolean) => {calls.push('usage ' + refresh);},
    onboarding: {auth: async (_provider: string, _operation: string) => {calls.push('auth'); return 1;}},
  };
  guardRuntime(runtime as never, gate);
  gate.drain('codex');
  await assert.rejects(runtime.startDeskChat({deskId: 0}), /Codex 업데이트/);
  await assert.rejects(runtime.launch({provider: 'codex'}), /Codex 업데이트/);
  await runtime.launch({provider: 'claude-code'});
  runtime.sendDeskChat({deskId: 0});
  const release = gate.begin('codex')!;
  assert.throws(() => runtime.sendDeskChat({deskId: 0}), /Codex 업데이트/);
  await assert.rejects(runtime.onboarding.auth('codex', 'status'), /Codex 업데이트/);
  await runtime.usageLimits(true);
  release();
  await runtime.usageLimits(true);
  assert.deepEqual(calls, ['launch', 'send', 'usage false', 'usage true']);
  assert.equal(gate.active('codex'), 0);
});

test('the version lookup sends nothing about the user and treats offline as unknown', async () => {
  let seen: [string, RequestInit] | undefined;
  const answer = (async (url: string, init: RequestInit) => {seen = [url, init]; return new Response('{"version":"2.3.4"}');}) as typeof fetch;
  assert.equal(await latestVersion('@openai/codex', answer), '2.3.4');
  assert.equal(seen![0], 'https://registry.npmjs.org/@openai/codex/latest');
  assert.deepEqual([seen![1].credentials, seen![1].redirect, seen![1].headers], ['omit', 'error', {accept: 'application/json'}]);
  assert.ok(seen![1].signal);
  assert.equal(await latestVersion('x', (async () => {throw Error('offline');}) as typeof fetch), null);
  assert.equal(await latestVersion('x', (async () => new Response('{"version":"<b>"}')) as typeof fetch), null);
});

test('the route needs the token and origin, and accepts only the three actions', async t => {
  const f = fixture(t);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => void agentUpdatesRequest(req, res, 'secret', f.updates));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  t.after(() => {server.closeAllConnections(); server.close();});
  const base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(base + '/api/workplace/agent-updates', {method: 'POST',
    headers: {'x-agent-world-token': 'secret', origin: base, 'content-type': 'application/json', ...headers},
    body: typeof body === 'string' ? body : JSON.stringify(body)});
  assert.equal((await fetch(base + '/api/workplace/agent-updates')).status, 403);
  assert.equal((await post({action: 'consent', automatic: true}, {origin: 'http://evil.example'})).status, 403);
  assert.equal((await post({action: 'consent', automatic: true}, {'content-type': 'text/plain'})).status, 415);
  for (const bad of ['{', {action: 'update'}, {action: 'update', id: 'rm'}, {action: 'update', id: 'claude'}, {action: 'consent', automatic: 'yes'},
    {action: 'consent', automatic: true, extra: 1}]) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await post('"' + 'x'.repeat(5000) + '"')).status, 413);
  const read = await (await fetch(base + '/api/workplace/agent-updates', {headers: {'x-agent-world-token': 'secret'}})).json();
  assert.deepEqual([read.consent, read.programs.length, read.programs[0].version], [null, 1, '1.0.0']);
  assert.doesNotMatch(JSON.stringify(read), /aw-updates|node_modules/);
  assert.equal((await (await post({action: 'consent', automatic: false})).json()).consent, false);
  assert.equal((await (await post({action: 'auto', id: 'codex', automatic: false})).json()).programs[0].automatic, false);
  assert.equal((await post({action: 'update', id: 'codex'})).status, 200);
  await until(async () => (await f.row()).status === 'updated');
});

test('switching automatic updates off during a check leaves no task held', async t => {
  for (const off of ['all', 'one'] as const) {
    let reached = () => {}, go = () => {};
    const listing = new Promise<void>(r => {reached = r;}), hold = new Promise<void>(r => {go = r;});
    const f = fixture(t, {processes: async () => {reached(); await hold; return [self()];}});
    f.world.app = 'turn';
    await f.updates.consent(true);
    const checking = f.updates.check();
    await listing;
    if (off === 'all') await f.updates.consent(false); else await f.updates.automatic('codex', false);
    go();
    await checking;
    const task = f.gate.tryTask('codex');
    assert.ok(task, off);
    task();
    assert.equal((await f.row()).status, 'unchecked');
  }
});

test('OpenCode and Copilot are updated by their own commands, without a channel', () => {
  const copilot = copilotProgram({file: 'node.exe', args: ['C:\\npm\\node_modules\\@github\\copilot\\npm-loader.js', '--acp', '--no-auto-update']});
  assert.deepEqual([copilot.start.args, copilot.update, copilot.connect, copilot.inPlace, copilot.version],
    [['C:\\npm\\node_modules\\@github\\copilot\\npm-loader.js'], ['update'], ['--acp', '--no-auto-update'], false, ['--no-auto-update', '--version']]);
  const winget = opencodeProgram({file: 'C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anomaly.OpenCode_x\\opencode.exe', args: ['acp']});
  assert.deepEqual([winget.update, winget.manual, winget.inPlace, winget.lookup], [['upgrade', '--method', 'winget'], 'opencode upgrade --method winget', true, undefined]);
  assert.deepEqual(opencodeProgram({file: 'C:\\tools\\opencode.exe', args: ['acp']}).update, ['upgrade']);
});

// ---- "켜진 채로 업데이트": only the npm Codex, only when asked
const ownChild = (pkg: string): ProcessRow => ({pid: 900003, parent: process.pid, name: 'node.exe', path: 'C:\\nodejs\\node.exe',
  command: `node "${join(pkg, 'bin', 'codex.js')}" app-server`});

test('asked to, an open npm Codex is updated while other programs use it; by itself it keeps waiting', async t => {
  const f = fixture(t);
  f.one.program.replaceOpen = true;
  f.world.rows = outside(f.one.pkg);
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual([(await f.row()).reason, (await f.row()).openUpdate], ['outside', true]);
  await f.updates.check();
  assert.deepEqual(f.one.log(), []);
  await f.updates.update('codex', true);
  assert.deepEqual(f.one.log(), ['start one', 'end one']);
  assert.deepEqual([(await f.row()).status, (await f.row()).openUpdate], ['updated', false]);
});

test('updating an open Codex still waits for the app’s own tasks and processes, and for a readable list', async t => {
  const f = fixture(t);
  f.one.program.replaceOpen = true;
  const running = await f.gate.task(['codex']);
  f.world.rows = outside(f.one.pkg);
  await f.updates.update('codex', true);
  assert.deepEqual([(await f.row()).reason, f.one.log()], ['app-task', []]);
  assert.equal(f.gate.tryTask('codex'), null);

  f.world.rows = [...outside(f.one.pkg), ownChild(f.one.pkg)];
  running();
  await until(async () => (await f.row()).reason === 'app-session', 'own process found');
  assert.deepEqual(f.one.log(), []);
  f.gate.tryTask('codex')!();

  f.world.unreadable = true;
  await until(async () => (await f.row()).reason === 'process-list', 'unreadable');
  assert.deepEqual(f.one.log(), []);

  f.world.unreadable = false;
  f.world.rows = outside(f.one.pkg);
  await until(() => f.one.log().length === 2, 'updated once nothing of the app is left');
});

test('no other program can be updated while it is open', async t => {
  const f = fixture(t);
  f.world.rows = outside(f.one.pkg);
  await f.updates.update('codex', true);
  assert.deepEqual([(await f.row()).reason, (await f.row()).openUpdate, f.one.log()], ['outside', false, []]);
  const claude = copilotProgram({file: 'node.exe', args: ['C:\\x\\npm-loader.js']});
  assert.equal(claude.replaceOpen, undefined);
  assert.equal(opencodeProgram({file: 'C:\\tools\\opencode.exe', args: ['acp']}).replaceOpen, undefined);
});

test('the route accepts the open update only for a program that offers it', async t => {
  const f = fixture(t);
  const other = f.make('two', {id: 'antigravity', name: 'Antigravity'});
  f.one.program.replaceOpen = true;
  f.world.programs = [f.one.program, other.program];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => void agentUpdatesRequest(req, res, 'secret', f.updates));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  t.after(() => {server.closeAllConnections(); server.close();});
  const base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const post = (body: unknown) => fetch(base + '/api/workplace/agent-updates', {method: 'POST',
    headers: {'x-agent-world-token': 'secret', origin: base, 'content-type': 'application/json'}, body: JSON.stringify(body)});
  assert.equal((await post({action: 'update-open', id: 'antigravity'})).status, 400);
  assert.equal((await post({action: 'update-open', id: 'codex', automatic: true})).status, 400);
  assert.equal((await post({action: 'update-open', id: 'codex'})).status, 200);
  await until(() => f.one.log().length === 2);
  assert.deepEqual(other.log(), []);
});

test('OpenCode and Copilot are listed when the finder of agents.ts finds them, and absent when not', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aw-find-'));
  const saved = {APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA, PATH: process.env.PATH};
  t.after(() => {Object.assign(process.env, saved); rmSync(root, {recursive: true, force: true});});
  const appData = join(root, 'appdata'), local = join(root, 'local');
  Object.assign(process.env, {APPDATA: appData, LOCALAPPDATA: local, PATH: ''});
  const ids = async () => (await installedPrograms()).map(program => program.id).filter(id => id === 'opencode' || id === 'copilot');
  assert.deepEqual(await ids(), []);
  const copilot = join(appData, 'npm', 'node_modules', '@github', 'copilot'), opencode = join(local, 'Microsoft', 'WinGet', 'Packages', 'Anomaly.OpenCode_test');
  mkdirSync(copilot, {recursive: true});
  mkdirSync(opencode, {recursive: true});
  writeFileSync(join(copilot, 'npm-loader.js'), '');
  writeFileSync(join(opencode, 'opencode.exe'), '');
  assert.deepEqual(await ids(), process.platform === 'win32' ? ['opencode', 'copilot'] : ['copilot']);
});

// ---- Quitting the app, and what a cut off update leaves behind
test('a hold lets the running update finish and starts no other until it is released', async t => {
  const f = fixture(t), two = f.make('two', {id: 'claude', name: 'Claude Code'});
  f.world.programs = [f.one.program, two.program];
  f.one.set({mode: 'slow'});
  await f.updates.consent(true);
  const checking = f.updates.check();
  await until(() => f.one.log().length === 1, 'update started');
  assert.deepEqual(f.updates.running(), ['codex']);
  f.updates.hold(true);
  f.one.go();
  await checking;
  assert.deepEqual([f.updates.running(), (await f.row()).status, two.log().length], [[], 'updated', 0]);
  // Nothing is held back for the one that did not start.
  const task = f.gate.tryTask('claude');
  assert.ok(task);
  task();
  f.updates.hold(false);
  await until(async () => (await f.row('claude')).status === 'updated', 'started after the release');
});

test('a hold that arrives while an update is being prepared starts nothing', async t => {
  let looking!: () => void, looked!: () => void, looks = 0;
  const reached = new Promise<void>(done => {looking = done;}), answer = new Promise<void>(done => {looked = done;});
  // The second look is the one right before the start.
  const f = fixture(t, {processes: async () => {if (++looks === 2) {looking(); await answer;} return [self()];}});
  await f.updates.consent(true);
  const checking = f.updates.check();
  await reached;
  f.updates.hold(true);
  assert.deepEqual(f.updates.running(), []);
  looked();
  await checking;
  assert.deepEqual([f.one.log(), f.updates.running(), (await f.row()).status], [[], [], 'waiting']);
  assert.ok(f.gate.tryTask('codex'));
});

test('an update that passes the time limit is no longer running', async t => {
  const f = fixture(t, {timeoutMs: 1500});
  f.one.set({mode: 'hang'});
  await f.updates.consent(true);
  await f.updates.check();
  assert.deepEqual(f.updates.running(), []);
});

const interrupted = (file: string, more: object = {}) => writeFileSync(file, JSON.stringify({consent: true, programs: {codex: {status: 'updating',
  tried: {target: '1.1.0', day: '2026-12-31'}, repair: 'npm install -g @fake/one', ...more}}}));

test('after a cut off update a program that does not start is shown as failed with its repair, and is left alone', async t => {
  const f = fixture(t);
  // No version lookup: only the update command itself would say whether there is something new.
  f.world.programs = [{...f.one.program, lookup: undefined, repair: 'npm install -g @fake/one'}];
  f.one.set({broken: true});
  interrupted(f.file);
  const updates = f.open();
  const row = await f.row('codex', updates);
  assert.deepEqual([row.status, row.reason, row.version, row.manual], ['failed', 'version', null, 'npm install -g @fake/one']);
  await updates.check();
  f.world.now = new Date(2027, 0, 5);
  await updates.check();
  assert.equal(f.one.log().length, 0);
  // Repaired by the user: it reads as not checked yet again.
  f.one.set({broken: false});
  const again = f.open();
  assert.deepEqual([(await f.row('codex', again)).status, (await f.row('codex', again)).manual], ['unchecked', 'codex update']);
});

test('the check after a cut off update needs no consent', async t => {
  const f = fixture(t);
  f.one.set({broken: true});
  writeFileSync(f.file, JSON.stringify({consent: false, programs: {codex: {status: 'unknown', reason: 'closed'}}}));
  const updates = f.open();
  updates.start();
  await until(() => JSON.parse(readFileSync(f.file, 'utf8')).programs.codex.status === 'failed', 'checked at the start');
});

test('after a cut off update, ending processes do not keep the check waiting, and one that stays does', async t => {
  const f = fixture(t, {processes: ending()});
  f.one.set({broken: true});
  interrupted(f.file);
  assert.deepEqual([(await f.row('codex', f.open())).status, (await f.row('codex', f.open())).reason], ['failed', 'version']);
  interrupted(f.file);
  const stays = f.open({processes: async () => [self(), hidden(910001)]});
  assert.deepEqual([(await f.row('codex', stays)).status, (await f.row('codex', stays)).reason], ['unknown', 'restart']);
});

test('a program that a cut off update removed still has its row', async t => {
  const f = fixture(t);
  f.world.programs = [];
  interrupted(f.file);
  const updates = f.open();
  const row = await f.row('codex', updates);
  assert.deepEqual([row.name, row.status, row.reason, row.version, row.manual],
    ['Codex', 'failed', 'version', null, 'npm install -g @fake/one']);
  // The row says so: there is nothing to update or to switch.
  assert.equal(row.removed, true);
});

test('a program that still has a process is not called broken while it may be updating', async t => {
  const f = fixture(t);
  // No version lookup: nothing but the update command itself would stop an automatic run on the next day.
  f.world.programs = [{...f.one.program, lookup: undefined}];
  f.one.set({broken: true});
  f.world.rows = outside(f.one.pkg);
  interrupted(f.file);
  const updates = f.open();
  assert.deepEqual([(await f.row('codex', updates)).status, (await f.row('codex', updates)).reason], ['unknown', 'restart']);
  f.world.now = new Date(2027, 0, 5);
  await updates.check();
  f.world.rows = [];
  await updates.check();
  assert.deepEqual([(await f.row('codex', updates)).status, f.one.log()], ['failed', []]);
});

test('a program that does not start after its update is a failure whatever the command said', async t => {
  const f = fixture(t, {timeoutMs: 1500});
  f.one.set({mode: 'hang'});
  await f.updates.consent(true);
  const checking = f.updates.check();
  await until(() => f.one.log().length === 1, 'update started');
  f.one.set({broken: true});
  await checking;
  assert.deepEqual([(await f.row()).status, (await f.row()).reason], ['failed', 'version']);
});
