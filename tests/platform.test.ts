// The macOS branches, run on any PC with made-up command output. Passing here says nothing about a real Mac.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bootSessionId, dataFolder, parsePsProcesses, parsePsRows, parseVmStat, searchFolders, withToolPath} from '../backend/platform.js';
import {bootIdentity} from '../backend/limit-ledger.js';
import {childEnvironment, providerCandidates, sameFolder} from '../backend/runtime.js';
import {findAgent} from '../backend/agents.js';
import {endTerminal, endTrees, processList} from '../backend/host-runner.js';
import {copilotProgram, holders, installedPrograms, listProcesses, npmScope} from '../backend/agent-updates.js';
import {UsageLimits} from '../backend/usage-limits.js';
import {prepareModel} from '../backend/local-models.js';
import {fakeOllama} from './fakes/ollama.js';

const home = '/Users/a';

test('the data folder of each platform is decided in one place', () => {
  assert.equal(dataFolder('darwin', {XDG_DATA_HOME: '/x'}, home), '/Users/a/Library/Application Support/agent-world');
  assert.equal(dataFolder('linux', {}, home), '/Users/a/.local/share/agent-world');
  assert.equal(dataFolder('linux', {XDG_DATA_HOME: '/x'}, home), '/x/agent-world');
  assert.equal(dataFolder('win32', {LOCALAPPDATA: 'C:\\L'}, 'C:\\Users\\a'), 'C:\\L\\agent-world');
  assert.equal(dataFolder('win32', {}, 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Local\\agent-world');
});

test('an app opened from its icon gets the install folders after its short PATH, on macOS only', () => {
  const path = withToolPath('/usr/bin:/bin', 'darwin', home).split(':');
  assert.deepEqual(path.slice(0, 2), ['/usr/bin', '/bin']);
  for (const folder of ['/opt/homebrew/bin', '/usr/local/bin', '/Users/a/.local/bin', '/Users/a/.opencode/bin', '/Users/a/.docker/bin']) {
    assert.ok(path.includes(folder), folder);
  }
  assert.equal(withToolPath(path.join(':'), 'darwin', home), path.join(':'), 'adding twice changes nothing');
  assert.ok(withToolPath(undefined, 'darwin', home).split(':').includes('/usr/bin'), 'no PATH at all still finds the system tools');
  assert.equal(withToolPath('/usr/bin', 'linux', home), '/usr/bin');
  assert.equal(withToolPath('C:\\a;C:\\b', 'win32', 'C:\\Users\\a'), 'C:\\a;C:\\b');
  assert.deepEqual(searchFolders({PATH: 'C:\\a;;C:\\b'}, 'win32', 'C:\\Users\\a'), ['C:\\a', 'C:\\b']);
  assert.deepEqual(searchFolders({PATH: '/usr/bin:'}, 'linux', home), ['/usr/bin']);
});

test('a child of the app on macOS can start what the install folders hold', () => {
  const env = childEnvironment({PATH: '/usr/bin', HOME: home, CLAUDECODE: '1'}, 'darwin');
  assert.ok(env.PATH!.split(':').includes('/opt/homebrew/bin'));
  assert.equal(env.CLAUDECODE, undefined);
  assert.deepEqual(childEnvironment({PATH: 'x', HOME: home}, 'win32'), {PATH: 'x', HOME: home});
});

test('the three CLIs are looked for in the install folders of macOS, and Windows looks where it did', () => {
  const mac = providerCandidates('darwin', {PATH: '/usr/bin'}, home, 'arm64');
  for (const [id, file] of [['claude-code', '/Users/a/.local/bin/claude'], ['codex', '/opt/homebrew/bin/codex'],
    ['codex', '/Users/a/.local/bin/codex'], ['antigravity', '/Users/a/.local/bin/agy']] as const) assert.ok(mac[id].includes(file), file);
  const win = providerCandidates('win32', {PATH: 'C:\\t'}, 'C:\\Users\\a', 'x64');
  assert.deepEqual(win.antigravity, ['C:\\Users\\a\\AppData\\Local\\agy\\bin\\agy.exe', 'C:\\t\\agy.exe']);
  assert.deepEqual(win['claude-code'], ['C:\\Users\\a\\.local\\bin\\claude.exe', 'C:\\t\\claude.exe']);
  assert.equal(win.codex.length, 2);
});

test('OpenCode and Copilot are found in the macOS install folders', () => {
  const files = (...present: string[]) => ({exists: (file: string) => present.includes(file), real: (file: string) => file});
  const env = {PATH: '/usr/bin'};
  assert.deepEqual(findAgent('opencode', 'darwin', env, home, files('/Users/a/.opencode/bin/opencode')),
    {file: '/Users/a/.opencode/bin/opencode', args: ['acp']});
  const native = findAgent('copilot', 'darwin', env, home, files('/opt/homebrew/bin/copilot'))!;
  assert.equal(native.file, '/opt/homebrew/bin/copilot');
  assert.equal(native.args[0], '--acp');
  const npm = findAgent('copilot', 'darwin', env, home, {exists: file => file === '/usr/local/bin/copilot',
    real: () => '/usr/local/lib/node_modules/@github/copilot/npm-loader.js'})!;
  assert.deepEqual([npm.file, npm.args[0]], [process.execPath, '/usr/local/lib/node_modules/@github/copilot/npm-loader.js']);
  assert.equal(findAgent('opencode', 'darwin', env, home, files()), null);
});

test('a native Copilot is updated as itself, not as a Node script', () => {
  const program = copilotProgram({file: '/opt/homebrew/bin/copilot', args: ['--acp', '--no-auto-update']});
  assert.deepEqual([program.start.file, program.start.args, program.connect, program.inPlace], ['/opt/homebrew/bin/copilot', [], ['--acp', '--no-auto-update'], true]);
  assert.deepEqual(program.match, {files: ['/opt/homebrew/bin/copilot'], folders: [], names: ['copilot']});
});

test('an npm Codex is known by where its launcher really is', () => {
  assert.equal(npmScope('/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js'), '/opt/homebrew/lib/node_modules/@openai');
  assert.equal(npmScope('/Users/a/.codex/packages/standalone/releases/1/bin/codex'), undefined);
});

const started = 'Fri Jan  1 19:36:45 2027';
const epoch = String(Date.UTC(2027, 0, 1, 19, 36, 45) / 1000);

test('ps lines give the number, parent, group and start time; a zombie is not running', () => {
  assert.deepEqual(parsePsProcesses(`    1     0     1 Ss   ${started}\n  501     1   501 R+   ${started}    \n  502   501   501 Z    ${started}\n`),
    [{pid: 1, parent: 0, group: 1, start: epoch}, {pid: 501, parent: 1, group: 501, start: epoch}]);
  for (const bad of ['', '  PID  PPID\n', `1 0 1 S Fri Foo  1 19:36:45 2027\n`, `x 0 1 S ${started}\n`]) assert.throws(() => parsePsProcesses(bad), bad);
});

test('the macOS process list is read in the C locale and UTC, and a failure is not an empty list', async () => {
  const seen: unknown[] = [];
  const rows = await processList(1000, 'darwin', async (file, args, options) => {seen.push(file, args, options.env);
    return {stdout: `  7   1   7 S    ${started}\n`};});
  assert.equal(rows[0]!.start, epoch);
  assert.deepEqual(seen, ['/bin/ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,state=,lstart='], {LC_ALL: 'C', TZ: 'UTC'}]);
  await assert.rejects(processList(1000, 'darwin', async () => {throw Error('exit 1');}));
  await assert.rejects(processList(1000, 'darwin', async () => ({stdout: 'garbage\n'})));
});

const psOutput = {
  'pid=,ppid=,ucomm=': '    1     0 launchd\n   10     1 2.1.0\n   11     1 node\n   12     1 LM Studio\n   13     1 codex\n   14     1 gone\n',
  'pid=,comm=': '    1 /sbin/launchd\n   10 claude\n   11 node\n   12 /Applications/LM Studio.app/Contents/MacOS/LM Studio\n   13 (codex)\n   14 <defunct>\n',
  'pid=,args=': '    1 /sbin/launchd\n   10 claude --resume x\n   11 node /opt/homebrew/bin/codex exec\n   12 /Applications/LM Studio.app/Contents/MacOS/LM Studio\n   13 (codex)\n   14 <defunct>\n',
};

test('ps columns become rows: only an absolute argv0 is a path, hidden arguments and zombies are not read', () => {
  const rows = parsePsRows(psOutput['pid=,ppid=,ucomm='], psOutput['pid=,comm='], psOutput['pid=,args=']);
  assert.deepEqual(rows.map(row => row.pid), [1, 10, 11, 12, 13]);
  assert.deepEqual(rows[1], {pid: 10, parent: 1, name: 'claude', path: null, command: 'claude --resume x'});
  assert.equal(rows[3]!.name, 'LM Studio');
  assert.deepEqual(rows[4], {pid: 13, parent: 1, name: 'codex', path: null, command: null});
  assert.throws(() => parsePsRows('junk\n', '', ''));
});

test('the macOS list finds a CLI typed by name and an npm script started through its link', async () => {
  const asked: string[] = [];
  const rows = await listProcesses('darwin', async (_file, args, options) => {
    asked.push(options.env.LC_ALL!);
    return {stdout: psOutput[args.at(-1) as keyof typeof psOutput]};
  });
  assert.deepEqual(asked, ['en_US.UTF-8', 'en_US.UTF-8', 'en_US.UTF-8']);
  const all = [...rows, {pid: process.pid, parent: 1, name: 'node', path: '/n/node', command: 'node t'}];
  assert.deepEqual(holders({match: {files: ['/x/claude'], folders: [], names: ['claude']}}, all), ['claude (launchd)']);
  assert.deepEqual(holders({match: {files: ['/opt/homebrew/bin/codex'], folders: ['/opt/homebrew/lib/node_modules/@openai/codex'], names: [], script: true}}, all),
    ['node (launchd)']);
});

test('a Korean folder name matches whether it is written composed or decomposed', () => {
  const row = {pid: 2, parent: 1, name: 'x', path: '/Users/a/' + '한글'.normalize('NFD') + '/x', command: 'x'};
  assert.equal(holders({match: {files: [], folders: ['/Users/a/' + '한글'.normalize('NFC')], names: []}},
    [row, {pid: process.pid, parent: 1, name: 'node', path: null, command: null}]).length, 1);
});

test('a stop on macOS ends the group and every descendant, also one in a group of its own, and confirms it', async () => {
  let running = [{pid: 10, parent: 1, group: 10, start: '5'}, {pid: 11, parent: 10, group: 11, start: '6'},
    {pid: 12, parent: 11, group: 11, start: '7'}, {pid: 20, parent: 1, group: 20, start: '5'}, {pid: process.pid, parent: 1, group: 1, start: '1'}];
  const signals: number[] = [];
  let reads = 0;
  await endTrees(async () => {
    // Still listed once after the signals, as a process that is only now ending.
    if (++reads > 2) running = running.filter(p => p.pid === 20 || p.pid === process.pid);
    return running;
  }, [{pid: 10, start: '5'} as never], undefined, [], {platform: 'darwin', kill: pid => {signals.push(pid);}, wait: async () => {}});
  assert.deepEqual([...new Set(signals)].sort((a, b) => a - b), [-10, 10, 11, 12]);
  assert.equal(reads, 3);
});

test('a running stop also ends what a CLI that already exited left in its group; a stored one does not', async () => {
  const left = [{pid: 11, parent: 1, group: 10, start: '6'}, {pid: 12, parent: 1, group: 10, start: '4'}, {pid: process.pid, parent: 1, group: 1, start: '1'}];
  for (const live of [true, false]) {
    const signals: number[] = [];
    let running = left;
    await endTrees(async () => running, [{pid: 10, start: '5'} as never], undefined, [],
      {platform: 'darwin', live, kill: pid => {signals.push(pid); running = running.filter(p => p.pid !== pid);}, wait: async () => {}});
    // 12 started before the CLI did, so it is not one of its children.
    assert.deepEqual(signals.filter(pid => pid > 0), live ? [11] : []);
  }
});

test('a process that survives is reported, and an unreadable list is not "all ended"', async () => {
  const running = [{pid: 10, parent: 1, group: 10, start: '5'}, {pid: process.pid, parent: 1, group: 1, start: '1'}];
  const options = {platform: 'darwin' as const, kill: () => {}, wait: async () => {}};
  await assert.rejects(endTrees(async () => running, [{pid: 10, start: '5'} as never], undefined, [], options), /하위 프로세스 종료/);
  let reads = 0;
  await assert.rejects(endTrees(async () => {if (reads++) throw Error('x'); return running;}, [{pid: 10, start: '5'} as never], undefined, [], options), /목록을 읽지 못/);
});

test('the boot id of macOS is the boot session UUID, and anything else proves nothing', () => {
  const uuid = '0A1B2C3D-4E5F-6071-8293-A4B5C6D7E8F9';
  assert.equal(bootSessionId(uuid + '\n'), uuid);
  for (const bad of ['', 'kern.bootsessionuuid: ' + uuid, uuid.slice(1)]) assert.equal(bootSessionId(bad), '');
  const seen: unknown[] = [];
  const read = (file: string, args: readonly string[]) => {seen.push(file, args); return uuid + '\n';};
  assert.match(bootIdentity('darwin', read), /^[a-f0-9]{64}$/);
  assert.deepEqual(seen, ['/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']]);
  assert.equal(bootIdentity('darwin', () => {throw Error('timed out');}), '');
});

const vmStat = (page: number, rows: Record<string, number>) => `Mach Virtual Memory Statistics: (page size of ${page} bytes)\n` +
  Object.entries(rows).map(([name, pages]) => `${(name + ':').padEnd(30)} ${String(pages).padStart(16)}.\n`).join('');
const memory = {'Pages free': 100, 'Pages active': 999, 'Pages inactive': 200, 'Pages speculative': 30, 'Pages purgeable': 999, 'File-backed pages': 999};

test('free memory of macOS is free, speculative and inactive pages; an unread value is null', () => {
  assert.equal(parseVmStat(vmStat(16384, memory)), 330 * 16384);
  assert.equal(parseVmStat(vmStat(4096, memory)), 330 * 4096);
  const {'Pages inactive': _, ...lacking} = memory;
  assert.equal(parseVmStat(vmStat(16384, lacking)), null);
  assert.equal(parseVmStat('Pages free: 1.\n'), null);
});

test('on macOS a loaded model gives its whole size back, since its memory is the PC memory', async t => {
  const other = {name: 'granite4.2:3b', size: 2e9, digest: 'aaaaaaaaaaaaaaaa', capabilities: ['completion']};
  const wanted = {name: 'ornith-1.5:9b', size: 6e9, digest: 'bbbbbbbbbbbbbbbb', capabilities: ['completion']};
  const fake = await fakeOllama([other, wanted]);
  t.after(() => fake.close());
  await prepareModel(other.name, {ollama: fake.url, gpu: async () => null, freeMemory: () => 100e9});
  const loaded = (await (await fetch(fake.url + '/api/ps')).json() as {models: {size?: number; size_vram?: number}[]}).models;
  const back = loaded.reduce((sum, m) => sum + (m.size ?? 0), 0);
  assert.ok(back > 0 && loaded.some(m => m.size_vram), 'the fake reports a model in graphics memory');
  const room = {ollama: fake.url, gpu: async () => null, freeMemory: async () => 7.4e9 - back};
  await assert.rejects(prepareModel(wanted.name, {...room, platform: 'win32'}), /메모리가/);
  await prepareModel(wanted.name, {...room, platform: 'darwin'});
});

test('the usage reader on macOS is ended with the native process its npm launcher started', async () => {
  const signals: [number, string][] = [];
  let spawned: {detached?: boolean} = {};
  const {PassThrough} = await import('node:stream');
  const {EventEmitter} = await import('node:events');
  const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), pid: 4321,
    exitCode: null, signalCode: null, kill: () => true});
  const limits = new UsageLimits({executable: '/x/codex', platform: 'darwin', timeoutMs: 5,
    kill: (pid, signal) => {signals.push([pid, signal]);},
    spawn: (_file, _args, options) => {spawned = options as never; return child as never;}});
  await limits.refresh();
  assert.equal(spawned.detached, true);
  assert.deepEqual(signals, [[-4321, 'SIGKILL']]);
});

const providers = (codex: string | null, claude: string | null = null) => async () => [
  {id: 'codex' as const, name: 'Codex', file: codex, args: []}, {id: 'claude-code' as const, name: 'Claude Code', file: claude, args: []},
  {id: 'antigravity' as const, name: 'Antigravity', file: null, args: []}];
/** links: a path and the file it leads to. Every other path leads to itself if it is listed in present. */
const disk = (links: Record<string, string>, present: string[] = []) => {
  const known = new Set([...Object.keys(links), ...Object.values(links), ...present]);
  return {exists: (file: string) => known.has(file), real: (file: string) => {
    if (!known.has(file)) throw Error('ENOENT');
    return links[file] ?? file;
  }};
};

test('the programs of macOS are matched by their links and their real files', async () => {
  const scope = '/opt/homebrew/lib/node_modules/@openai', launcher = scope + '/codex/bin/codex.js';
  const files = disk({'/opt/homebrew/bin/codex': launcher, '/Users/a/.local/bin/claude': '/Users/a/.local/share/claude/versions/2.1.0',
    '/opt/homebrew/bin/opencode': '/opt/homebrew/lib/node_modules/opencode-ai/bin/opencode'});
  const found = await installedPrograms('darwin', {PATH: '/usr/bin'}, home, files, providers(launcher, '/Users/a/.local/share/claude/versions/2.1.0'));
  const match = (id: string) => found.find(program => program.id === id)!.match;
  assert.deepEqual(match('codex'), {files: ['/opt/homebrew/bin/codex'], names: ['codex'], script: true,
    folders: [scope + '/codex', `${scope}/codex-darwin-${process.arch}`]});
  assert.ok(match('claude').files.includes('/Users/a/.local/bin/claude'));
  assert.ok(match('opencode').files.includes('/opt/homebrew/lib/node_modules/opencode-ai/bin/opencode'), 'the real file of the link');
  assert.deepEqual([match('opencode').folders, match('opencode').script], [['/opt/homebrew/lib/node_modules/opencode-ai'], true]);
});

test('a standalone Codex of macOS is matched in every version folder', async () => {
  const root = '/Users/a/.codex/packages/standalone', file = root + '/releases/1/bin/codex';
  const found = await installedPrograms('darwin', {PATH: '/usr/bin'}, home, disk({'/Users/a/.local/bin/codex': file}), providers(file));
  assert.deepEqual(found.find(program => program.id === 'codex')!.match, {files: [file, '/Users/a/.local/bin/codex'], folders: [root], names: ['codex']});
});

test('on macOS one folder under two names is one folder, by its number on the disk', async () => {
  const info = async (path: string) => {
    if (path.includes('gone')) throw Error('ENOENT');
    return {dev: 1n, ino: path.toLowerCase() === '/users/a/proj' ? 7n : 8n};
  };
  assert.equal(await sameFolder('/Users/a/Proj', '/Users/a/proj', 'darwin', info), true);
  assert.equal(await sameFolder('/Users/a/Proj', '/Users/a/other', 'darwin', info), false);
  assert.equal(await sameFolder('/Users/a/gone', '/Users/a/gone', 'darwin', info), false);
  for (const platform of ['win32', 'linux'] as const) assert.equal(await sameFolder('/Users/a/Proj', '/Users/a/proj', platform, info), false);
});

test('stopping a terminal off Windows hangs up first and then ends what it had started', async () => {
  const done: string[] = [];
  let running = [{pid: 30, parent: process.pid, group: 30, start: '5'}, {pid: 31, parent: 30, group: 31, start: '6'},
    {pid: process.pid, parent: 1, group: 1, start: '1'}];
  await endTerminal({pid: 30, kill: () => {done.push('hangup'); running = running.filter(p => p.pid !== 30);}},
    {platform: 'darwin', list: async () => {done.push('list'); return running;}, wait: async () => {},
      kill: pid => {done.push(String(pid)); running = running.filter(p => p.pid !== pid);}});
  assert.deepEqual(done.slice(0, 2), ['list', 'hangup']);
  assert.ok(done.includes('31'), 'a tool in a group of its own');
  const blind: (number | string)[] = [];
  await endTerminal({pid: 30, kill: () => {blind.push('hangup');}}, {platform: 'darwin', list: async () => {throw Error('x');},
    wait: async () => {}, kill: pid => {blind.push(pid);}});
  assert.deepEqual(blind, ['hangup', -30]);
});
