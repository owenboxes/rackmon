// The commands of "set up" that must outlive the app: the two installers, the Ollama app and the sbx daemon
// (docs/specs/setup.md 8). The service runs under a guard that ends everything it started, so in the desktop app the
// window process runs these, outside the guard. It is asked by one of these names only: the file, the arguments and the
// environment are made here, from this PC. Without the desktop app the service runs them itself, from the same table.
// Nothing a program prints is read, logged or passed on. No electron import.
import {execFile, spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, posix, win32} from 'node:path';
import {parsePsProcesses, searchFolders, setupFolders} from '../backend/platform.js';

export const KEPT = ['install-sbx', 'install-ollama', 'start-sbx', 'start-ollama'] as const;
export type Kept = typeof KEPT[number];
/** code: the exit code; for start-ollama 0 once it runs. busy: an installer of this app has not ended. absent: a program
 * it needs is not there. failed: it could not be started. refused: not one of the names. */
export type KeptResult = {code: number | null} | {error: 'busy' | 'absent' | 'failed' | 'refused'};
export type Keeper = (name: Kept) => Promise<KeptResult>;
export type Env = Record<string, string | undefined>;
export type Pc = {platform: NodeJS.Platform; env: Env; home: string; exists(path: string): boolean};
export type Command = {file: string; args: string[]; env?: Record<string, string>};

// ---- Finding
export function findProgram(id: 'sandboxes' | 'ollama', {platform, env, home, exists}: Pc) {
  const windows = platform === 'win32', join = windows ? win32.join : posix.join;
  const name = (id === 'sandboxes' ? 'sbx' : 'ollama') + (windows ? '.exe' : '');
  const folder = [...searchFolders(env, platform, home), ...setupFolders(platform, env, home)[id]]
    .find(folder => exists(join(folder, name)));
  return folder === undefined ? undefined : {folder, file: join(folder, name)};
}
/** The tray app of Ollama, which also serves. */
export function ollamaApp({platform, env, home, exists}: Pc) {
  const places = platform === 'win32' ? setupFolders(platform, env, home).ollama.map(folder => win32.join(folder, 'ollama app.exe'))
    : platform === 'darwin' ? ['/Applications/Ollama.app', posix.join(home, 'Applications', 'Ollama.app')] : [];
  return places.find(path => exists(path));
}
export const findBrew = ({exists}: Pc) => ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find(path => exists(path));

// ---- The table
const WINGET_IDS = {'install-sbx': 'Docker.sbx', 'install-ollama': 'Ollama.Ollama'} as const;
const BREW_ARGS = {'install-sbx': ['install', 'docker/tap/sbx'], 'install-ollama': ['install', '--cask', 'ollama-app']} as const;
export const BREW_ENV = {NONINTERACTIVE: '1', HOMEBREW_NO_INSTALL_UPGRADE: '1', HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1'};

/** undefined: this PC has not what the name needs. */
export function keptCommand(name: Kept, pc: Pc): Command | undefined {
  const windows = pc.platform === 'win32', mac = pc.platform === 'darwin';
  if (name === 'install-sbx' || name === 'install-ollama') {
    if (windows) return {file: 'winget', args: ['install', '--id', WINGET_IDS[name], '-e', '--source', 'winget', '--silent',
      '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity', '--no-upgrade']};
    const brew = mac ? findBrew(pc) : undefined;
    return brew ? {file: brew, args: [...BREW_ARGS[name]], env: BREW_ENV} : undefined;
  }
  if (name === 'start-sbx') {
    const found = findProgram('sandboxes', pc);
    return found && {file: found.file, args: ['daemon', 'start', '--detach']};
  }
  const app = ollamaApp(pc);
  if (app !== undefined) return mac ? {file: '/usr/bin/open', args: ['-a', app, '--args', 'hidden']} : {file: app, args: []};
  const found = findProgram('ollama', pc);
  return found && {file: found.file, args: ['serve']};
}

const SECRET = /(?:_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
/** No key or token of the app's environment reaches an installer or the programs it leaves running. */
export const withoutSecrets = (env: Env) => Object.fromEntries(Object.entries(env)
  .filter((row): row is [string, string] => typeof row[1] === 'string' && !SECRET.test(row[0])));

// ---- Running
/** The second a process began, undefined when it cannot be read. Asked only when an earlier installer left a mark. */
function startedAt(pid: number) {
  return new Promise<number | undefined>(done => {
    if (process.platform === 'win32') {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`],
        {timeout: 20_000, windowsHide: true}, (error, out) => {
          const at = error ? NaN : Date.parse(out.trim());
          done(Number.isNaN(at) ? undefined : at / 1000);
        });
    } else {
      execFile('/bin/ps', ['-o', 'pid=,ppid=,pgid=,state=,lstart=', '-p', String(pid)],
        {timeout: 5000, env: {LC_ALL: 'C', TZ: 'UTC'}}, (error, out) => {
          try {done(error ? undefined : Number(parsePsProcesses(out)[0]?.start) || undefined);} catch {done(undefined);}
        });
    }
  });
}
/** No installer takes longer; an older mark is not believed, whatever has the number now. */
const OLDEST_MS = 6 * 60 * 60_000;
/** Whether the installer that the mark names still runs. The number may since be another process's: then its start
 * differs. When the start cannot be read it counts as running, so that no second installer is started beside it. */
async function installerRuns(marker: string) {
  let mark: {pid?: unknown; at?: unknown};
  try {mark = JSON.parse(await readFile(marker, 'utf8'));} catch {return false;}
  const {pid, at} = mark ?? {};
  if (!Number.isSafeInteger(pid) || (pid as number) < 1 || typeof at !== 'number' || Date.now() - at > OLDEST_MS) return false;
  try {process.kill(pid as number, 0);} catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;}
  const started = await startedAt(pid as number);
  return started === undefined || Math.abs(started * 1000 - at) < 30_000;
}

/** Runs what a name stands for, detached and without pipes, so that it goes on when the app is gone. The app never ends
 * it. marker: a file that says which installer runs, read after the app was opened again. */
export function keeper({command, env, marker}: {command(name: Kept): Command | undefined; env(): Env; marker: string}): Keeper {
  let installing = false;
  const start = ({file, args, env: extra}: Command) => spawn(file, args,
    {detached: true, stdio: 'ignore', windowsHide: true, env: {...withoutSecrets(env()), ...extra}, cwd: homedir()});
  const ended = (child: ReturnType<typeof start>) => new Promise<KeptResult>(done => {
    child.once('error', () => done({error: 'failed'}));
    child.once('exit', code => done({code}));
    child.unref();
  });
  return async name => {
    if (!KEPT.includes(name)) return {error: 'refused'};
    const install = name.startsWith('install-');
    if (install) {
      if (installing) return {error: 'busy'};
      installing = true;
    }
    try {
      if (install && await installerRuns(marker)) return {error: 'busy'};
      const wanted = command(name);
      if (!wanted) return {error: 'absent'};
      const child = start(wanted);
      if (name === 'start-ollama') {
        return await new Promise<KeptResult>(done => {
          child.once('error', () => done({error: 'failed'}));
          child.once('spawn', () => done({code: 0}));
          child.unref();
        });
      }
      const result = ended(child);
      if (!install || child.pid === undefined) return await result;
      // A mark that cannot be written only means a restarted app cannot tell.
      await mkdir(dirname(marker), {recursive: true}).then(() => writeFile(marker, JSON.stringify({pid: child.pid, at: Date.now()}), {mode: 0o600})).catch(() => {});
      const done = await result;
      await rm(marker, {force: true}).catch(() => {});
      return done;
    } catch {
      return {error: 'failed'};
    } finally {
      if (install) installing = false;
    }
  };
}
export const markerFile = (data: string) => (process.platform === 'win32' ? win32.join : posix.join)(data, 'setup-install.json');
/** The real table on this PC, for the window process and for a service without one. */
export function realKeeper(data: string, env: () => Env = () => process.env): Keeper {
  return keeper({marker: markerFile(data), env, command(name) {
    // A test that reaches this far would install on the PC that runs it.
    if (process.env.NODE_TEST_CONTEXT) throw Error('tests must not change this PC');
    return keptCommand(name, {platform: process.platform, env: process.env, home: homedir(), exists: existsSync});
  }});
}

/** Says whether set up is installing or starting sbx. The window process starts no daemon of its own then: the two
 * starts would meet, and the one that fails would show as a failed set up. */
export function watchSandboxes(keep: Keeper) {
  let count = 0;
  return {
    keep: (async name => {
      const sbx = name === 'install-sbx' || name === 'start-sbx';
      if (sbx) count++;
      try {return await keep(name);} finally {if (sbx) count--;}
    }) as Keeper,
    underWay: () => count > 0,
  };
}

// ---- Between the service and the window process: one line each way.
// Service: {"type":"run","id":1,"name":"install-sbx"}. Window process: ran 1 {"code":0}
/** The service's end. */
export function keptClient(send: (row: unknown) => void) {
  let last = 0, over = false;
  const waiting = new Map<number, (result: KeptResult) => void>();
  return {
    keep: ((name: Kept) => new Promise<KeptResult>(done => {
      if (over) return done({error: 'failed'});
      waiting.set(++last, done);
      send({type: 'run', id: last, name});
    })) as Keeper,
    /** false: the line is not an answer. */
    answer(line: string) {
      const match = /^ran (\d+) (\{.*\})$/.exec(line);
      if (!match) return false;
      let result: KeptResult;
      try {result = JSON.parse(match[2]!);} catch {result = {error: 'failed'};}
      waiting.get(Number(match[1]))?.(result);
      waiting.delete(Number(match[1]));
      return true;
    },
    /** The window process is gone: nothing more will be answered. */
    gone() {
      over = true;
      for (const done of waiting.values()) done({error: 'failed'});
      waiting.clear();
    },
  };
}
/** The window process's end. A row with anything else in it, or another name, runs nothing. */
export function keptServer(keep: Keeper, reply: (line: string) => void, done?: (name: Kept, result: KeptResult) => void) {
  return async (row: unknown) => {
    const asked = row && typeof row === 'object' ? row as Record<string, unknown> : {};
    if (asked.type !== 'run' || !Number.isSafeInteger(asked.id)) return false;
    const name = KEPT.find(name => name === asked.name);
    if (!name || Object.keys(asked).sort().join() !== 'id,name,type') {
      reply(`ran ${asked.id} {"error":"refused"}`);
      return true;
    }
    const result = await keep(name).catch((): KeptResult => ({error: 'failed'}));
    reply(`ran ${asked.id} ${JSON.stringify(result)}`);
    done?.(name, result);
    return true;
  };
}
