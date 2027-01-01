// Docker Sandboxes (sbx) and Ollama: are they there, and one confirmed request installs, starts and connects what is
// missing (docs/specs/setup.md). The two programs, their ids and addresses are written here and nowhere else.
// Nothing an installer or sbx prints, and no path or account, is logged or sent on.
import {execFile, spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {homedir, release} from 'node:os';
import {posix, win32} from 'node:path';
import type {ErrorCode, SetupProblem, SetupProgram, SetupProgramId, SetupState, SetupStep, SetupView} from '../shared/app-api.js';
import {searchFolders, setupFolders, withFolder} from './platform.js';
import {childEnvironment} from './runtime.js';
import {tokenEquals} from './token-compare.js';

export type Env = Record<string, string | undefined>;
export type SignInProcess = {done: Promise<number | null>; enter(): void; stop(): void};
/** Everything that touches the PC. There is no default: a test that gives none can install nothing. */
export type SetupSystem = {
  platform: NodeJS.Platform; arch: string; release: string; home: string;
  /** The app's own environment. PATH grows when a program is found in the folder it installs to. */
  env: Env;
  exists(path: string): boolean;
  /** Asks a program about its state. Changes nothing. code null: not started, or no answer in time. */
  read(file: string, args: string[]): Promise<{code: number | null; out: string}>;
  /** Ollama on this PC. none: nothing listens. odd: something listens, but its version could not be read. */
  ollama(): Promise<{version: string} | 'none' | 'odd'>;
  /** A command that installs or changes something. Its output is dropped, and the app never ends it. */
  run(file: string, args: string[], extra?: Record<string, string>): Promise<number | null>;
  /** Starts a program that stays running. */
  launch(file: string, args: string[]): Promise<boolean>;
  /** `sbx login`, whose text is only searched for the link and the code. */
  signIn(file: string, args: string[], text: (chunk: string) => void): SignInProcess;
  wait(ms: number): Promise<void>;
};

const OLLAMA_VERSION = 'http://127.0.0.1:11434/api/version';
const ORDER: SetupProgramId[] = ['ollama', 'sandboxes'];
const WINGET_IDS = {sandboxes: 'Docker.sbx', ollama: 'Ollama.Ollama'} as const;
const BREW: Record<SetupProgramId, string[]> = {sandboxes: ['install', 'docker/tap/sbx'], ollama: ['install', '--cask', 'ollama-app']};
const BREW_ENV = {NONINTERACTIVE: '1', HOMEBREW_NO_INSTALL_UPGRADE: '1', HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1'};
// winget's exit codes (docs of winget-cli, returnCodes.md), as signed numbers.
const WINGET_CODES = new Map<number, SetupProblem>([
  [-1978334964, 'cancelled'], [1602, 'cancelled'],
  [-1978334967, 'restart'], [-1978334966, 'restart'], [-1978334965, 'restart'],
  [-1978335224, 'network'], [-1978334969, 'network'],
  [-1978334974, 'busy'],
  // Already installed, yet not found where it should be.
  [-1978335135, 'notfound'], [-1978334963, 'notfound'],
]);
type Seen = {state: SetupState; version: string | null; problem: SetupProblem | null; stopped?: boolean; policy?: boolean; file?: string};
type Action = 'install' | 'start' | 'policy' | 'signin';

export type Setup = ReturnType<typeof createSetup>;
export function createSetup(system: SetupSystem, times: {installMs?: number; startMs?: number; settleMs?: number; signInMs?: number} = {}) {
  if (!system) throw Error('setup needs a system');
  const {installMs = 30 * 60_000, startMs = 90_000, settleMs = 20_000, signInMs = 5 * 60_000} = times;
  const {platform, env, home} = system, windows = platform === 'win32', mac = platform === 'darwin';
  const join = windows ? win32.join : posix.join;
  const major = Number(system.release.split('.')[0]), build = Number(system.release.split('.')[2]);
  const supported = {
    // Docker: Windows 11 x64, or macOS 14 (Darwin 23) on Apple silicon. Ollama: Windows 10 22H2, or macOS 14.
    sandboxes: windows ? system.arch === 'x64' && build >= 22000 : mac && system.arch === 'arm64' && major >= 23,
    ollama: windows ? build >= 19045 : mac && major >= 23,
  };

  // ---- Finding
  function find(id: SetupProgramId) {
    const name = (id === 'sandboxes' ? 'sbx' : 'ollama') + (windows ? '.exe' : '');
    const folders = [...searchFolders(env, platform, home), ...setupFolders(platform, env, home)[id]];
    const folder = folders.find(folder => system.exists(join(folder, name)));
    return folder === undefined ? undefined : {folder, file: join(folder, name)};
  }
  /** The tray app of Ollama, which also serves. */
  function ollamaApp() {
    const places = windows ? setupFolders(platform, env, home).ollama.map(folder => join(folder, 'ollama app.exe'))
      : mac ? ['/Applications/Ollama.app', join(home, 'Applications', 'Ollama.app')] : [];
    return places.find(path => system.exists(path));
  }
  /** A program installed while the app runs, or before it was opened with an old PATH, is found by name afterwards. */
  function refreshPath() {
    for (const id of ORDER) {
      const found = find(id);
      if (found) env.PATH = withFolder(env.PATH, found.folder, platform);
    }
  }
  const brew = () => ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find(path => system.exists(path));
  const winget = async () => (await system.read('winget', ['--version'])).code === 0;

  // ---- Reading. Nothing is started or changed here.
  const json = (out: string): any => {try {return JSON.parse(out);} catch {return undefined;}};
  async function seeOllama(): Promise<Seen> {
    const answer = await system.ollama(), file = find('ollama')?.file, there = file !== undefined || ollamaApp() !== undefined;
    if (typeof answer === 'object') return {state: 'ready', version: answer.version, problem: null, file};
    const state = answer === 'odd' ? 'unknown' : there ? 'off' : supported.ollama ? 'missing' : 'unsupported';
    return {state, version: null, problem: null, file};
  }
  /** What `sbx diagnose` says per check. It exits 1 when any of them fails, also one that does not matter here. */
  async function diagnose(file: string) {
    const checks = json((await system.read(file, ['diagnose', '--format', 'json', '--no-input'])).out)?.checks;
    return (id: string): string | undefined => Array.isArray(checks) ? checks.find(c => c?.id === id)?.status : undefined;
  }
  const unable = (virtual: string | undefined) => virtual === 'fail' || virtual === 'warn';
  async function seeSandboxes(): Promise<Seen> {
    const file = find('sandboxes')?.file;
    const seen = (state: SetupState, version: string | null = null, more: Partial<Seen> = {}): Seen => ({state, version, problem: null, file, ...more});
    if (!file) return seen(supported.sandboxes ? 'missing' : 'unsupported');
    const asked = await system.read(file, ['--version']);
    const version = asked.code === 0 ? /\bv?(\d+\.\d+\.\d+)/.exec(asked.out)?.[1] ?? null : null;
    if (!version) return seen('unknown');
    const daemon = json((await system.read(file, ['daemon', 'status', '--format', 'json'])).out)?.status;
    if (daemon === 'stopped') return seen('off', version, {stopped: true});
    if (daemon !== 'running') return seen('unknown', version);
    const check = await diagnose(file);
    const signedIn = check('authentication'), virtual = check('virtualization'), policy = check('global-network-policy') === 'pass';
    const blocked = unable(virtual) ? 'virtualization' : null;
    const more = {policy, problem: blocked} as const;
    if (signedIn === 'fail' || signedIn === 'warn') return seen('signin', version, more);
    if (signedIn !== 'pass') return seen('unknown', version);
    if (blocked) return seen('off', version, more);
    if (virtual !== 'pass') return seen('unknown', version);
    // A policy that is not there yet is simply the next thing to set, not a failure.
    return seen(policy ? 'ready' : 'off', version, {policy});
  }
  const see = (id: SetupProgramId) => id === 'ollama' ? seeOllama() : seeSandboxes();

  // ---- What the screen is told. During a job it comes from memory, so that polling asks no program.
  const known = new Map<SetupProgramId, Seen>(), problems = new Map<SetupProgramId, SetupProblem>();
  let installers: Record<SetupProgramId, SetupProgram['installer']> = {sandboxes: 'page', ollama: 'page'};
  let job: SetupView['job'] = null, signIn: SetupView['signIn'] = null, running: Promise<void> | undefined;
  let installing: Promise<number | null> | undefined, cancelled = false, stopWaiting: (() => void) | undefined, closed = false;
  let reading: Promise<void> | undefined, first: Promise<void> | undefined;

  function keep(id: SetupProgramId, seen: Seen) {
    known.set(id, seen);
    const problem = problems.get(id);
    // A problem of an earlier try is over once the program got past it.
    if (problem && (seen.state === 'ready' || seen.state !== 'missing' && ['page', 'winget', 'failed', 'network', 'timeout', 'busy', 'notfound'].includes(problem)
      || problem === 'cancelled' && seen.state !== 'missing' && seen.state !== 'signin'
      || problem === 'start' && seen.state !== 'off' || problem === 'signin' && seen.state !== 'signin'
      || problem === 'policy' && seen.policy)) problems.delete(id);
    return seen;
  }
  const refresh = () => reading ??= (async () => {
    const seen = await Promise.all(ORDER.map(see));
    ORDER.forEach((id, i) => keep(id, seen[i]!));
    const how = windows ? (seen.some(one => one.state === 'missing') && !await winget() ? 'page' : 'winget') : mac && brew() ? 'brew' : 'page';
    installers = {sandboxes: how, ollama: how};
  })().finally(() => {reading = undefined;});

  async function view(): Promise<SetupView> {
    await (running ? first : refresh());
    return {os: windows ? 'windows' : mac ? 'mac' : 'other', job, signIn,
      programs: (['sandboxes', 'ollama'] as const).map(id => {
        const seen = known.get(id)!, noWinget = windows && seen.state === 'missing' && installers[id] === 'page';
        return {id, state: seen.state, version: seen.version, installer: installers[id],
          problem: seen.state === 'ready' ? null : problems.get(id) ?? seen.problem ?? (noWinget ? 'winget' : null)};
      })};
  }

  // ---- Doing
  /** The value, or undefined after ms or a cancel. The work itself goes on. */
  function within<T>(work: Promise<T>, ms: number) {
    return new Promise<T | undefined>(done => {
      const end = (value: T | undefined) => {clearTimeout(timer); stopWaiting = undefined; done(value);};
      const timer = setTimeout(() => end(undefined), ms);
      stopWaiting = () => end(undefined);
      void work.then(end, () => end(undefined));
    });
  }
  /** Asks until ready says so or ms have passed. */
  async function until(ready: () => Promise<boolean>, ms: number) {
    for (let waited = 0; ; waited += 1000) {
      if (await ready()) return true;
      if (waited >= ms || cancelled) return false;
      await system.wait(1000);
    }
  }
  const answers = async () => typeof await system.ollama() === 'object';

  async function install(id: SetupProgramId): Promise<SetupProblem | null> {
    // A second installer is never started beside one that has not ended.
    if (installing) return 'timeout';
    const how = windows ? 'winget' : mac && brew() ? 'brew' : 'page';
    if (how === 'page') return 'page';
    if (how === 'winget' && !await winget()) return 'winget';
    if (cancelled) return 'cancelled';
    const work = how === 'winget'
      ? system.run('winget', ['install', '--id', WINGET_IDS[id], '-e', '--source', 'winget', '--silent', '--accept-package-agreements',
        '--accept-source-agreements', '--disable-interactivity', '--no-upgrade'])
      : (async () => {
        // Homebrew asks for trust in Docker's tap first. An older Homebrew has no such command; the install tells.
        if (id === 'sandboxes') await system.run(brew()!, ['trust', 'docker/tap'], BREW_ENV);
        return system.run(brew()!, BREW[id], BREW_ENV);
      })();
    installing = work;
    const ended = () => {if (installing === work) installing = undefined;};
    void work.then(ended, ended);
    const result = await within(work.then(code => ({code})), installMs);
    if (!result) return cancelled ? 'cancelled' : 'timeout';
    refreshPath();
    // Whatever the installer said, only a program that is found counts.
    const after = keep(id, await see(id));
    const code = result.code === null ? null : result.code | 0, meaning = code === null ? undefined : WINGET_CODES.get(code);
    if (after.state !== 'missing') return meaning === 'restart' ? 'restart' : null;
    return meaning ?? (code === 0 ? 'notfound' : 'failed');
  }

  async function start(id: SetupProgramId, seen: Seen, installed: boolean): Promise<SetupProblem | null> {
    if (id === 'sandboxes') {
      if (await within(system.run(seen.file!, ['daemon', 'start', '--detach']), startMs) === 0) return null;
      // On a new Windows without the hypervisor feature this may be why, and signing in would not help.
      return unable((await diagnose(seen.file!))('virtualization')) ? 'virtualization' : 'start';
    }
    // The installer may already have started it.
    if (installed && await until(answers, settleMs)) return null;
    if (cancelled) return 'cancelled';
    const app = ollamaApp();
    const launched = app === undefined ? !!seen.file && await system.launch(seen.file, ['serve'])
      : mac ? await system.launch('/usr/bin/open', ['-a', app, '--args', 'hidden']) : await system.launch(app, []);
    return launched && await until(answers, startMs) ? null : 'start';
  }

  async function connect(seen: Seen): Promise<SetupProblem | null> {
    let text = '', entered = false;
    signIn = {url: null, code: null};
    const child = system.signIn(seen.file!, ['login'], chunk => {
      if (!signIn) return;
      // Colour codes would end up inside the link.
      text = (text + chunk.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')).slice(-8192);
      const url = /https:\/\/(?:[a-z0-9-]+\.)*docker\.com(?:\/[^\s"'<>]*)?(?=[\s"'<>])/i.exec(text)?.[0] ?? signIn.url;
      const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/.exec(text)?.[0] ?? signIn.code;
      signIn = {url, code};
      // "Press ENTER to open your browser" is the only question that is answered.
      if (!entered && /press\s+(?:<)?enter/i.test(text)) {entered = true; child.enter();}
    });
    const result = await within(child.done.then(() => true), signInMs);
    if (!result) child.stop();
    signIn = null;
    return cancelled ? 'cancelled' : result ? null : 'signin';
  }

  async function prepareOne(id: SetupProgramId) {
    const tried = {install: 0, start: 0, policy: 0, signin: 0} satisfies Record<Action, number>;
    let installed = false;
    // Look, do the one next thing, look again. What is already there is skipped by looking.
    while (!cancelled) {
      job = {program: id, step: 'check'};
      const seen = keep(id, await see(id));
      let next: Action | undefined;
      if (seen.state === 'missing') next = !tried.install ? 'install' : undefined;
      else if (seen.state === 'off' && (id === 'ollama' || seen.stopped)) {
        // A daemon that will not start may need the sign-in first.
        next = !tried.start ? 'start' : id === 'sandboxes' && !tried.signin ? 'signin' : tried.start < 2 && id === 'sandboxes' ? 'start' : undefined;
      } else if (seen.state === 'off' || seen.state === 'signin') {
        // Before signing in, so that sbx login has nothing left to ask. Again after it if that was too early.
        next = !seen.policy && !tried.policy ? 'policy' : seen.state === 'signin' ? (!tried.signin ? 'signin' : undefined)
          : !seen.policy && tried.signin && tried.policy < 2 ? 'policy' : undefined;
      }
      if (!next) {
        if (seen.state === 'signin') problems.set(id, 'signin');
        if (seen.state === 'off' && (id === 'ollama' || seen.stopped)) problems.set(id, 'start');
        return;
      }
      tried[next]++;
      job = {program: id, step: next};
      let problem: SetupProblem | null = null;
      if (next === 'install') {problem = await install(id); installed = true;}
      else if (next === 'start') problem = await start(id, seen, installed);
      else if (next === 'signin') problem = await connect(seen);
      // Default deny, like the policy this app is tried with. An existing policy is never changed: init refuses then.
      else if (await within(system.run(seen.file!, ['policy', 'init', 'deny-all']), startMs) !== 0) problem = 'policy';
      if (problem) problems.set(id, problem);
      else if (problems.get(id) !== 'restart') problems.delete(id);
      if (problem === 'virtualization') return;
    }
    // An installer cannot be called back.
    problems.set(id, installing ? 'timeout' : 'cancelled');
    keep(id, await see(id));
  }

  /** The user confirmed. false while an earlier request is at work. */
  function prepare(target: 'all' | SetupProgramId) {
    if (running || closed) return false;
    const targets = ORDER.filter(id => target === 'all' || target === id);
    cancelled = false;
    for (const id of targets) problems.delete(id);
    job = {program: targets[0]!, step: 'check'};
    first = refresh();
    running = (async () => {
      await first;
      for (const id of targets) {
        if (cancelled) break;
        // One that fails does not stop the other.
        try {await prepareOne(id);} catch {problems.set(id, 'failed');}
      }
    })().catch(() => {}).finally(() => {job = null; signIn = null; running = undefined;});
    return true;
  }
  /** Ends the wait and the sign-in. An installer that runs is left to finish. */
  function cancel() {
    if (!running) return;
    cancelled = true;
    stopWaiting?.();
  }

  return {view, prepare, cancel, refreshPath, busy: () => !!running || !!installing,
    /** Resolves when the current request is done. */
    settled: () => running ?? Promise.resolve(),
    close() {closed = true; cancel();}};
}

// ---- The real PC
const SECRET = /(?:_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
export function realSystem(): SetupSystem {
  const environment = (extra: Record<string, string> = {}) => ({
    ...Object.fromEntries(Object.entries(childEnvironment()).filter(([key]) => !SECRET.test(key))), ...extra});
  // A test that reaches this far would install on the PC that runs it.
  const changes = () => {if (process.env.NODE_TEST_CONTEXT) throw Error('tests must not change this PC');};
  return {
    platform: process.platform, arch: process.arch, release: release(), home: homedir(), env: process.env,
    exists: existsSync,
    wait: ms => new Promise(done => setTimeout(done, ms)),
    read: (file, args) => new Promise(done => {
      execFile(file, args, {timeout: 30_000, windowsHide: true, env: environment(), maxBuffer: 1024 * 1024}, (error, out) => {
        done({code: !error ? 0 : typeof error.code === 'number' ? error.code : null, out: String(out)});
      });
    }),
    async ollama() {
      try {
        const response = await fetch(OLLAMA_VERSION, {signal: AbortSignal.timeout(5000), redirect: 'error'});
        const version = response.ok ? (await response.json() as {version?: unknown}).version : undefined;
        return typeof version === 'string' && /^[\w.+-]{1,40}$/.test(version) ? {version} : 'odd';
      } catch (error) {
        return (error as {cause?: {code?: string}}).cause?.code === 'ECONNREFUSED' ? 'none' : 'odd';
      }
    },
    run(file, args, extra) {
      changes();
      return new Promise(done => {
        // No pipes: the installer goes on if the app is closed, and nothing it prints is read.
        const child = spawn(file, args, {detached: true, stdio: 'ignore', windowsHide: true, env: environment(extra), cwd: homedir()});
        child.once('error', () => done(null));
        child.once('exit', code => done(code));
        child.unref();
      });
    },
    launch(file, args) {
      changes();
      return new Promise(done => {
        const child = spawn(file, args, {detached: true, stdio: 'ignore', windowsHide: true, env: environment(), cwd: homedir()});
        child.once('error', () => done(false));
        child.once('spawn', () => done(true));
        child.unref();
      });
    },
    signIn(file, args, text) {
      changes();
      const child = spawn(file, args, {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: environment(), cwd: homedir()});
      child.stdin.on('error', () => {});
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text);
      return {
        done: new Promise(done => {child.once('error', () => done(null)); child.once('close', code => done(code));}),
        enter: () => {child.stdin.write('\n');},
        stop: () => {child.kill();},
      };
    },
  };
}

// ---- The route
/** GET reads the state, POST prepares or cancels. Only the three fixed targets can be asked for. */
export async function setupRequest(req: IncomingMessage, res: ServerResponse, token: string, setup: Setup | undefined) {
  const reply = (status: number, value: unknown) => {res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'}); res.end(JSON.stringify(value));};
  const refuse = (status: number, code: ErrorCode, error: string) => reply(status, {error, code});
  try {
    const origin = `http://${req.headers.host}`;
    if (!tokenEquals(req.headers['x-agent-world-token'], token) || req.headers.origin && req.headers.origin !== origin ||
        req.method !== 'GET' && req.headers.origin !== origin) return refuse(403, 'FORBIDDEN', '허용되지 않은 요청입니다.');
    if (!setup) return refuse(404, 'NOT_FOUND', '프로그램 준비를 사용할 수 없어요.');
    if (req.method === 'GET') return reply(200, await setup.view());
    if (req.method !== 'POST') return refuse(405, 'METHOD', '허용되지 않은 메서드입니다.');
    if (!req.headers['content-type']?.startsWith('application/json')) return refuse(415, 'CONTENT_TYPE', 'JSON만 허용합니다.');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {if ((size += chunk.length) <= 4096) chunks.push(chunk as Buffer);}
    if (size > 4096) return refuse(413, 'TOO_LARGE', '요청이 너무 큽니다.');
    let body: any;
    try {body = JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {}
    const keys = body && typeof body === 'object' ? Object.keys(body).sort().join() : '';
    if (keys === 'action' && body.action === 'cancel') setup.cancel();
    else if (keys === 'action,confirmed,target' && body.action === 'prepare' && body.confirmed === true
        && ['all', 'sandboxes', 'ollama'].includes(body.target)) {
      if (!setup.prepare(body.target)) return refuse(409, 'BUSY', '이미 준비하는 중이에요.');
    } else return refuse(400, 'INVALID', '요청을 확인하세요.');
    return reply(200, await setup.view());
  } catch {
    if (!res.headersSent) refuse(500, 'INTERNAL', '필요한 프로그램을 확인하지 못했어요.');
  }
}
