// What "set up" starts must outlive the desktop app, and nothing else may (desktop/kept.ts). Tried with real
// processes and the real guard: job-guard.cs on Windows, mac-guard.ts on a mac. Every program here is a stand-in that
// only waits; none installs anything, and each ends by itself after two minutes.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {after, before, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {rolldown} from 'rolldown';
import {startPath} from '../desktop/platform.js';
import {KEPT, keeper, keptClient, keptCommand, keptServer, markerFile, watchSandboxes, withoutSecrets, type Command, type Kept, type KeptResult} from '../desktop/kept.js';

const windows = process.platform === 'win32';
const csc = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';
const skip = windows && !existsSync(csc) ? 'the C# compiler is not there to build the guard' : false;

// ---- The table and the two ends of the line

const pc = (platform: NodeJS.Platform, files: string[]) => ({platform, home: platform === 'win32' ? 'C:\\Users\\u' : '/Users/u',
  env: (platform === 'win32' ? {PATH: 'C:\\Windows', LOCALAPPDATA: 'C:\\L'} : {PATH: '/usr/bin'}) as Record<string, string>,
  exists: (path: string) => files.includes(path)});

test('a name stands for one fixed command, made from this PC alone', () => {
  const win = pc('win32', ['C:\\L\\DockerSandboxes\\bin\\sbx.exe', 'C:\\L\\Programs\\Ollama\\ollama app.exe']);
  assert.deepEqual(keptCommand('install-sbx', win)!.args.slice(0, 3), ['install', '--id', 'Docker.sbx']);
  assert.deepEqual(keptCommand('install-ollama', win)!.args.slice(0, 3), ['install', '--id', 'Ollama.Ollama']);
  assert.deepEqual(keptCommand('start-sbx', win), {file: 'C:\\L\\DockerSandboxes\\bin\\sbx.exe', args: ['daemon', 'start', '--detach']});
  assert.deepEqual(keptCommand('start-ollama', win), {file: 'C:\\L\\Programs\\Ollama\\ollama app.exe', args: []});
  const mac = pc('darwin', ['/opt/homebrew/bin/brew', '/Applications/Ollama.app']);
  assert.deepEqual(keptCommand('install-ollama', mac)!.args, ['install', '--cask', 'ollama-app']);
  assert.deepEqual(keptCommand('start-ollama', mac), {file: '/usr/bin/open', args: ['-a', '/Applications/Ollama.app', '--args', 'hidden']});
  assert.equal(keptCommand('start-sbx', mac), undefined);
  assert.equal(keptCommand('install-sbx', pc('darwin', [])), undefined, 'no Homebrew');
});

test('the PATH of the window process holds the folders programs are installed in, once', () => {
  const env = {LOCALAPPDATA: 'C:\\L'};
  const path = startPath('win32', 'C:\\Windows', env, 'C:\\Users\\u');
  assert.equal(path, 'C:\\Windows;C:\\L\\DockerSandboxes\\bin;C:\\L\\Programs\\Ollama');
  assert.equal(startPath('win32', path, env, 'C:\\Users\\u'), path);
  assert.ok(startPath('darwin', '/usr/bin', {}, '/Users/u').split(':').includes('/opt/homebrew/bin'));
});

test('no key or token goes to what is started', () => {
  assert.deepEqual(withoutSecrets({PATH: 'p', ANTHROPIC_API_KEY: 'k', GH_TOKEN: 't', DB_PASSWORD: 'w', X: undefined}), {PATH: 'p'});
});

test('an unknown name, or anything beside the name, runs nothing', async () => {
  const ran: string[] = [], replies: string[] = [];
  const serve = keptServer(async name => {ran.push(name); return {code: 0};}, line => replies.push(line));
  for (const [id, row] of [{name: 'install-git'}, {name: 'cmd.exe'}, {name: '__proto__'}, {name: 7},
    {name: 'install-sbx', args: ['x']}, {name: 'start-sbx', file: 'C:\\evil.exe'}, {}].entries()) {
    assert.equal(await serve({type: 'run', id: id + 1, ...row}), true);
  }
  assert.deepEqual(ran, []);
  assert.deepEqual(replies, [1, 2, 3, 4, 5, 6, 7].map(id => `ran ${id} {"error":"refused"}`));
  for (const row of [null, 'run', {type: 'status'}, {type: 'run', name: 'install-sbx'}, {type: 'run', id: '1', name: 'install-sbx'}]) {
    assert.equal(await serve(row), false, JSON.stringify(row));
  }
  assert.equal(await serve({type: 'run', id: 8, name: 'start-sbx'}), true);
  assert.deepEqual(ran, ['start-sbx']);
  // The same name through the runner itself.
  const run = keeper({marker: join(tmpdir(), 'never-written'), env: () => ({}), command: () => {throw Error('not asked');}});
  assert.deepEqual(await run('rm' as Kept), {error: 'refused'});
});

test('the service end takes answers, and gives up when the window process is gone', async () => {
  const sent: any[] = [], kept = keptClient(row => sent.push(row));
  const first = kept.keep('install-sbx'), second = kept.keep('start-ollama');
  assert.deepEqual(sent, [{type: 'run', id: 1, name: 'install-sbx'}, {type: 'run', id: 2, name: 'start-ollama'}]);
  assert.equal(kept.answer('status'), false);
  assert.equal(kept.answer('ran 2 {"code":0}'), true);
  assert.deepEqual(await second, {code: 0});
  kept.gone();
  assert.deepEqual(await first, {error: 'failed'});
  assert.deepEqual(await kept.keep('start-sbx'), {error: 'failed'});
});

test('while set up installs or starts sbx, the window process is told not to start a daemon of its own', async () => {
  const end = new Map<Kept, (result: KeptResult) => void>();
  let fail = false;
  const watched = watchSandboxes(name => fail ? Promise.reject(Error('no')) : new Promise(done => end.set(name, done)));
  assert.equal(watched.underWay(), false);
  const ollama = watched.keep('start-ollama'), install = watched.keep('install-sbx'), start = watched.keep('start-sbx');
  assert.equal(watched.underWay(), true);
  end.get('install-sbx')!({code: 0});await install;
  assert.equal(watched.underWay(), true, 'the daemon is still being started');
  end.get('start-sbx')!({code: 0});await start;
  assert.equal(watched.underWay(), false, 'what is Ollama alone does not hold it');
  end.get('start-ollama')!({code: 0});await ollama;
  fail = true;
  await assert.rejects(watched.keep('install-sbx'));
  assert.equal(watched.underWay(), false);
});

// ---- Real processes

let dir = '', guard: {file: string; args: string[]};

// Writes its number, then waits. "installer" also leaves a program behind, as an installer that starts the app does.
const STAND_IN = `const {spawn}=require('node:child_process'),fs=require('node:fs'),path=require('node:path');
const [dir,name]=process.argv.slice(2);
const write=()=>{fs.writeFileSync(path.join(dir,name+'.new'),String(process.pid));fs.renameSync(path.join(dir,name+'.new'),path.join(dir,name+'.pid'));};
const leave=child=>spawn(process.execPath,[__filename,dir,child],{detached:true,stdio:'ignore',windowsHide:true}).unref();
write();
if(name==='installer')leave('left-by-installer');
// "sbx daemon start --detach": leaves the daemon and ends.
if(name==='starter'){leave('daemon');process.exit(0);}
setTimeout(()=>process.exit(0),120000);`;

// The service under the guard, with the agents it starts. how=itself: it starts the installer as it would without the
// desktop app. how=app: it asks the window process.
const SERVICE = `import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {keptClient} from './kept.mjs';
const [dir,how]=process.argv.slice(2),stand=dir+'/stand-in.cjs';
const kept=keptClient(row=>process.stdout.write(JSON.stringify(row)+'\\n'));
createInterface({input:process.stdin}).on('line',line=>kept.answer(line));
spawn(process.execPath,[stand,dir,'agent'],{stdio:'ignore'});
spawn(process.execPath,[stand,dir,'agent-detached'],{stdio:'ignore',detached:true,windowsHide:true});
spawn(process.execPath,[stand,dir,'service'],{stdio:'ignore'});
if(how==='itself')spawn(process.execPath,[stand,dir,'installer'],{detached:true,stdio:'ignore',windowsHide:true}).unref();
else{void kept.keep('install-ollama');await kept.keep('start-ollama');await kept.keep('start-sbx');}
setInterval(()=>{},1000);`;

// Stands for the window process: it starts the guard as main.ts does and serves it with the real runner and a table of
// stand-ins.
const APP = `import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {keeper,keptServer,markerFile} from './kept.mjs';
const [dir,how,file,...args]=process.argv.slice(2);
const stand=name=>({file:process.execPath,args:[dir+'/stand-in.cjs',dir,name]});
const table={'install-ollama':stand('installer'),'start-ollama':stand('tray'),'start-sbx':stand('starter')};
const child=spawn(file,[...args.map(a=>a==='APP'?String(process.pid):a),dir+'/service.mjs',dir,how],{stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'});
child.stderr.resume();
const serve=keptServer(keeper({marker:markerFile(dir),env:()=>process.env,command:name=>table[name]}),line=>child.stdin.write(line+'\\n'));
createInterface({input:child.stdout}).on('line',line=>{try{void serve(JSON.parse(line));}catch{}});
setInterval(()=>{},1000);`;

const alive = (pid: number) => {try {process.kill(pid, 0); return true;} catch {return false;}};
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) {if (ok()) return; await delay(50);}
  assert.fail(what);
}
const pidFile = (folder: string, name: string) => join(folder, name + '.pid');
const pidOf = (folder: string, name: string) => Number(readFileSync(pidFile(folder, name), 'utf8'));
/** Every stand-in that wrote its number, whatever the test did. */
function end(folder: string) {
  for (const file of readdirSync(folder)) if (file.endsWith('.pid')) {
    try {process.kill(Number(readFileSync(join(folder, file), 'utf8')), 'SIGKILL');} catch {}
  }
}

before(async () => {
  if (skip) return;
  dir = await mkdtemp(join(tmpdir(), 'aw-kept-'));
  const bundle = async (input: string, file: string) => {
    const built = await rolldown({input: resolve(input), platform: 'node', resolve: {extensionAlias: {'.js': ['.ts', '.js']}}});
    try {await built.write({file: join(dir, file), format: 'es', codeSplitting: false});} finally {await built.close();}
  };
  await bundle('desktop/kept.ts', 'kept.mjs');
  if (windows) {
    const exe = join(dir, 'job-guard.exe');
    execFileSync(csc, ['/nologo', '/target:exe', '/out:' + exe, resolve('desktop/job-guard.cs')], {stdio: 'pipe'});
    guard = {file: exe, args: ['APP', process.execPath]};
  } else {
    await bundle('desktop/job-guard.ts', 'job-guard.mjs');
    guard = {file: process.execPath, args: [join(dir, 'job-guard.mjs'), 'APP', process.execPath]};
  }
});
after(async () => {if (dir) await rm(dir, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});});

/** Starts the app and what hangs under it, waits until each name runs, and kills the app by force. */
async function killedApp(how: 'app' | 'itself', names: string[]) {
  const folder = await mkdtemp(join(dir, how + '-'));
  await writeFile(join(folder, 'stand-in.cjs'), STAND_IN);
  await writeFile(join(folder, 'kept.mjs'), readFileSync(join(dir, 'kept.mjs')));
  await writeFile(join(folder, 'service.mjs'), SERVICE);
  await writeFile(join(folder, 'app.mjs'), APP);
  const app = spawn(process.execPath, [join(folder, 'app.mjs'), folder, how, guard.file, ...guard.args], {stdio: 'ignore'});
  try {
    await until(() => names.every(name => existsSync(pidFile(folder, name))), 'started: ' + readdirSync(folder).join());
    // Longer than one look of the mac guard, so that it has seen the whole tree.
    await delay(2500);
    for (const name of names) assert.ok(alive(pidOf(folder, name)), name + ' runs before');
    app.kill('SIGKILL');
    await until(() => ['service', 'agent', 'agent-detached'].every(name => !alive(pidOf(folder, name))),
      'the service and every agent end with the app');
    // Time for the guard to finish with the rest.
    await delay(1500);
    return {folder, running: names.filter(name => alive(pidOf(folder, name)))};
  } catch (error) {
    app.kill('SIGKILL');
    end(folder);
    throw error;
  }
}

const KEPT_NAMES = ['installer', 'left-by-installer', 'tray', 'daemon'];
const OWNED = ['service', 'agent', 'agent-detached'];

test('the app is killed: installer, Ollama and daemon go on; the service and its agents do not', {skip, timeout: 90_000}, async () => {
  const {folder, running} = await killedApp('app', [...OWNED, ...KEPT_NAMES]);
  try {assert.deepEqual(running, KEPT_NAMES);} finally {end(folder);}
});

test('what the service starts itself ends with the app, detached or not: why the window process runs these', {skip, timeout: 90_000}, async () => {
  const {folder, running} = await killedApp('itself', [...OWNED, 'installer', 'left-by-installer']);
  try {
    // A mac guard follows parents and groups: a detached installer is still its child. Nothing is left on either system.
    assert.deepEqual(running, []);
  } finally {end(folder);}
});

test('opened again while an installer runs: no second installer, until it has ended', {skip, timeout: 60_000}, async () => {
  const folder = await mkdtemp(join(dir, 'again-')), marker = markerFile(folder);
  await writeFile(join(folder, 'stand-in.cjs'), STAND_IN);
  const started: string[] = [];
  const make = () => keeper({marker, env: () => process.env, command: (name: Kept): Command => {
    const label = name + '-' + (started.push(name));
    return {file: process.execPath, args: [join(folder, 'stand-in.cjs'), folder, label]};
  }});
  try {
    const before = make(), first = before('install-sbx');
    await until(() => existsSync(marker) && existsSync(pidFile(folder, 'install-sbx-1')), 'the installer runs and left its mark');
    assert.deepEqual(await before('install-ollama'), {error: 'busy'}, 'the same app: one at a time');
    // A new app knows nothing but the mark.
    const again = make();
    for (const name of ['install-sbx', 'install-ollama'] as const) assert.deepEqual(await again(name), {error: 'busy'}, name);
    assert.equal(started.length, 1);
    process.kill(pidOf(folder, 'install-sbx-1'), 'SIGKILL');
    await first;
    assert.equal(existsSync(marker), false);
    const second: Promise<KeptResult> = again('install-sbx');
    await until(() => existsSync(pidFile(folder, 'install-sbx-2')), 'it starts now');
    process.kill(pidOf(folder, 'install-sbx-2'), 'SIGKILL');
    await second;

    // A mark left behind whose number is now another process's (here: ours) is not believed.
    for (const mark of [{pid: process.pid, at: Date.now() - 3_600_000}, {pid: process.pid, at: 0}, {pid: -1, at: Date.now()}, 'nonsense']) {
      await writeFile(marker, JSON.stringify(mark));
      const label = 'install-sbx-' + (started.length + 1), run = again('install-sbx');
      await until(() => existsSync(pidFile(folder, label)), 'runs despite ' + JSON.stringify(mark));
      process.kill(pidOf(folder, label), 'SIGKILL');
      await run;
    }
  } finally {end(folder);}
});

test('the table names exactly what the window process may run', () => {
  assert.deepEqual([...KEPT], ['install-sbx', 'install-ollama', 'start-sbx', 'start-ollama']);
});
