// Keeps the PC's agent CLIs current with their own update commands (docs/specs/agent-updates.md).
// The app downloads no installer, never ends a program it did not start, and keeps no output, paths or command lines.
import {execFile, spawn as nodeSpawn, spawnSync, type ChildProcess, type SpawnOptions} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs';
import {mkdtemp, readdir, readFile, readlink, rm, statfs} from 'node:fs/promises';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {homedir, tmpdir} from 'node:os';
import {basename, dirname, join, posix, win32} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {Admission} from './admission.js';
import {Sandbox} from './sandbox.js';
import {SandboxTools, type CliVersions} from './sandbox-tools.js';
import type {RuntimeManager} from './runtime.js';
import {tokenEquals} from './token-compare.js';
import {parsePsRows, searchFolders} from './platform.js';
import type {AgentProgramId, AgentProgramReason, AgentProgramStatus, AgentUpdatesView, ContainerClisView,
  ErrorCode} from '../shared/app-api.js';

export const PROGRAM_NAMES: Record<AgentProgramId, string> =
  {claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', copilot: 'Copilot'};
export const waitingText = (cli: AgentProgramId) => `${PROGRAM_NAMES[cli]} 업데이트가 끝나기를 기다립니다.`;
const refusalText = (cli: AgentProgramId) => `${PROGRAM_NAMES[cli]} 업데이트 때문에 새 작업을 잠시 멈췄어요. 끝난 뒤 다시 시도해 주세요.`;

// ---- Who may use a CLI while it is updated
/** A task is new work: it waits while an update is due or running. A turn belongs to work already going on (or is a
 * short call) and waits only while the program is being replaced. An update starts when both have ended. */
export function createGate() {
  const draining = new Set<AgentProgramId>(), updating = new Set<AgentProgramId>(), count = new Map<AgentProgramId, number>();
  const waiting = new Set<() => void>(), watching = new Set<() => void>();
  const changed = () => {for (const attempt of [...waiting]) attempt(); for (const watch of [...watching]) watch();};
  const held = (cli: AgentProgramId) => draining.has(cli) || updating.has(cli);
  const replacing = (cli: AgentProgramId) => updating.has(cli);
  function take(clis: readonly AgentProgramId[]) {
    for (const cli of clis) count.set(cli, (count.get(cli) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      for (const cli of clis) count.set(cli, count.get(cli)! - 1);
      changed();
    };
  }
  /** All of the CLIs at once, so that a waiting task holds none that another task's update needs. */
  function lease(clis: readonly AgentProgramId[], blocked: (cli: AgentProgramId) => boolean, signal?: AbortSignal) {
    return new Promise<() => void>((accept, reject) => {
      const stop = () => {waiting.delete(attempt); reject(Error('업데이트 대기를 멈췄습니다.'));};
      const attempt = () => {
        if (!waiting.has(attempt) || clis.some(blocked)) return;
        waiting.delete(attempt);
        signal?.removeEventListener('abort', stop);
        accept(take(clis));
      };
      if (signal?.aborted) return stop();
      signal?.addEventListener('abort', stop, {once: true});
      waiting.add(attempt);
      attempt();
    });
  }
  return {
    task: (clis: readonly AgentProgramId[], signal?: AbortSignal) => lease([...new Set(clis)], held, signal),
    turn: (cli: AgentProgramId, signal?: AbortSignal) => lease([cli], replacing, signal),
    tryTask: (cli: AgentProgramId) => held(cli) ? null : take([cli]),
    tryTurn: (cli: AgentProgramId) => replacing(cli) ? null : take([cli]),
    state: (cli: AgentProgramId) => updating.has(cli) ? 'updating' as const : draining.has(cli) ? 'draining' as const : null,
    active: (cli: AgentProgramId) => count.get(cli) ?? 0,
    /** New tasks of this CLI wait from now on. */
    drain(cli: AgentProgramId) {draining.add(cli);},
    open(cli: AgentProgramId) {if (draining.delete(cli)) changed();},
    /** null while anything uses the CLI. The returned function ends the update. */
    begin(cli: AgentProgramId) {
      if ((count.get(cli) ?? 0) > 0 || updating.has(cli)) return null;
      updating.add(cli);
      return () => {if (updating.delete(cli)) {draining.delete(cli); changed();}};
    },
    watch(listener: () => void) {watching.add(listener); return () => {watching.delete(listener);};},
  };
}
export type Gate = ReturnType<typeof createGate>;
/** The one gate of this process: team runners and coordinator calls are made in several places. */
export const cliGate = createGate();

// ---- Running programs
export type ProcessRow = {pid: number; parent: number; name: string; path: string | null; command: string | null};
const script = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
  '@(Get-CimInstance Win32_Process|ForEach-Object{[pscustomobject]@{pid=[int]$_.ProcessId;parent=[int]$_.ParentProcessId;' +
  'name=$_.Name;path=$_.ExecutablePath;command=$_.CommandLine}})|ConvertTo-Json -Compress';

type Run = (file: string, args: string[], options: {encoding: 'utf8'; timeout: number; maxBuffer: number; env: Record<string, string>})
  => Promise<{stdout: string}>;
/** Every process of the PC. Throws when the list cannot be read; the caller then counts the program as in use. */
export async function listProcesses(platform: NodeJS.Platform = process.platform, run: Run = promisify(execFile)): Promise<ProcessRow[]> {
  if (platform === 'win32') {
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const {stdout} = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
      {encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 32 * 2 ** 20});
    const rows: unknown = JSON.parse(stdout);
    const text = (value: unknown) => typeof value === 'string' && value ? value : null;
    return (Array.isArray(rows) ? rows : [rows]).map((row: ProcessRow) => {
      if (!Number.isSafeInteger(row?.pid) || !Number.isSafeInteger(row.parent) || typeof row.name !== 'string') throw Error('process list');
      return {pid: row.pid, parent: row.parent, name: row.name, path: text(row.path), command: text(row.command)};
    });
  }
  if (platform === 'darwin') {
    // A UTF-8 locale: in the C locale ps writes a Korean folder name as escapes.
    const ps = async (columns: string) => (await run('/bin/ps', ['-A', '-ww', '-o', columns],
      {encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 2 ** 20, env: {LC_ALL: 'en_US.UTF-8'}})).stdout;
    const [base, first, all] = await Promise.all(['pid=,ppid=,ucomm=', 'pid=,comm=', 'pid=,args='].map(ps));
    return parsePsRows(base!, first!, all!);
  }
  if (platform !== 'linux') throw Error('process list');
  const rows = await Promise.all((await readdir('/proc')).filter(pid => /^\d+$/.test(pid)).map(async pid => {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const name = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
      const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      return {pid: Number(pid), parent, name, path: await readlink(`/proc/${pid}/exe`).catch(() => null),
        command: await readFile(`/proc/${pid}/cmdline`, 'utf8').then(value => value.replaceAll('\0', ' ') || null, () => null)};
    } catch {return null;}
  }));
  return rows.filter((row): row is ProcessRow => !!row);
}

/** files: executables of the program. folders: everything below is the program. names: counted when a process hides
 * its path. script: a Node program, also found by its folder in a command line. */
export type Match = {files: string[]; folders: string[]; names: string[]; script?: boolean};
// macOS may give a Korean name decomposed in one place and composed in another.
const normal = (path: string) => path.normalize('NFC').replace(/[\\/]+/g, '/').toLowerCase();
/** 'clear': its path or command line says so. 'unreadable': it hides what would tell, so it counts. */
function uses({files, folders, names, script: node}: Match, row: ProcessRow): 'clear' | 'unreadable' | null {
  const path = row.path && normal(row.path), command = row.command && normal(row.command);
  // A renamed running executable keeps its name in front: claude.exe.old.123
  if (path && (files.some(file => path === normal(file) || path.startsWith(normal(file) + '.')) ||
      folders.some(folder => path.startsWith(normal(folder) + '/')))) return 'clear';
  if (node && command && folders.some(folder => command.includes(normal(folder) + '/'))) return 'clear';
  // An npm program of macOS is run through its link, which is what the command line shows.
  if (node && command && files.some(file => command.endsWith(' ' + normal(file)) || command.includes(' ' + normal(file) + ' '))) return 'clear';
  if (!path && names.includes(row.name.toLowerCase().replace(/\.exe$/, ''))) return 'unreadable';
  return node && !command && /^node(\.exe)?$/i.test(row.name) ? 'unreadable' : null;
}
const shells = /^(node|cmd|powershell|pwsh|conhost|openconsole|bash|sh|zsh|fish|login|codex|claude|agy|opencode|copilot)(\.exe)?$/i;
/** Whose processes are looked for: those the app did not start, those it did, or both. */
export type Scope = 'all' | 'outside' | 'own';
/** Names of the processes that use the program, as "node.exe (Orca.exe)". A list that lacks this process is not
 * complete and throws. seen: when given, an unreadable row counts only if its process is one of these. */
export function holders(program: {match: Match}, rows: ProcessRow[], scope: Scope = 'all', seen?: ReadonlySet<number>): string[] {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  if (!byPid.has(process.pid)) throw Error('incomplete process list');
  function* ancestors(row: ProcessRow) {
    for (let at = byPid.get(row.parent), seen = 0; at && seen < 32; at = byPid.get(at.parent), seen++) yield at;
  }
  const found = new Set<string>();
  for (const row of rows) {
    const how = row.pid === process.pid ? null : uses(program.match, row);
    if (!how || how === 'unreadable' && seen && !seen.has(row.pid)) continue;
    if (scope !== 'all' && [...ancestors(row)].some(at => at.pid === process.pid) !== (scope === 'own')) continue;
    const by = [...ancestors(row)].find(at => !shells.test(at.name));
    found.add(by ? `${row.name} (${by.name})` : row.name);
  }
  return [...found].slice(0, 5);
}

/** holders() on a fresh list. A process that is just ending is listed for a moment with neither path nor command
 * line, so a process that only counts because it is unreadable has to be unreadable in a second list too. cancelled:
 * asked after the pause, and then nothing more is read. */
export async function inUse(program: {match: Match}, processes: () => Promise<ProcessRow[]>, scope: Scope = 'all',
  pauseMs = 1500, cancelled: () => boolean = () => false): Promise<string[]> {
  const first = await processes();
  const clear = holders(program, first, scope, new Set());
  if (clear.length || !holders(program, first, scope).length) return clear;
  await new Promise(done => setTimeout(done, pauseMs));
  if (cancelled()) return holders(program, first, scope);
  const unreadable = new Set(first.filter(row => uses(program.match, row) === 'unreadable').map(row => row.pid));
  return holders(program, await processes(), scope, unreadable);
}

// ---- Programs
export type Program = {
  /** For a program that no longer starts, when its own update command cannot run then. */
  repair?: string;
  id: AgentProgramId; name: string;
  /** How the program is started: an executable, and a script when it runs on Node. */
  start: {file: string; args: string[]; env?: Record<string, string>};
  version: string[]; update: string[];
  /** What a person types to do it. */
  manual: string;
  /** true: the update replaces files a running copy uses. false: the new version goes beside them. */
  inPlace: boolean;
  /** The user may ask for the update while programs outside the app use it. Only where that was seen to work. */
  replaceOpen?: boolean;
  match: Match;
  /** npm package whose latest version is asked. Without it the update command itself is the daily check. */
  lookup?: string;
  /** Arguments of an ACP server, asked to answer without calling a model. */
  connect?: string[];
  tested?: string;
};
type AcpProgram = {file: string; args: string[]};
const electron = (file: string): Record<string, string> => file === process.execPath && process.versions.electron ? {ELECTRON_RUN_AS_NODE: '1'} : {};

type Disk = {exists: (file: string) => boolean; real: (file: string) => string};
const disk: Disk = {exists: existsSync, real: realpathSync};
function nodeProgram(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string, files: Disk) {
  const name = platform === 'win32' ? 'node.exe' : 'node', {join} = platform === 'win32' ? win32 : posix;
  for (const folder of searchFolders(env, platform, home)) if (files.exists(join(folder, name))) return join(folder, name);
  return process.execPath;
}
/** The @openai folder of an npm Codex, from where its launcher really is. */
export const npmScope = (file: string) => /^(.*\/node_modules\/@openai)\/codex\/bin\/codex\.js$/.exec(file)?.[1];
/** The installed Claude, Codex and Antigravity CLIs. Programs that are not there are left out. */
export async function installedPrograms(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env,
  home = homedir(), files: Disk = disk, discover = async () => (await import('./runtime.js')).discoverProviders()): Promise<Program[]> {
  const providers = await discover();
  const file = (id: string) => providers.find(provider => provider.id === id)?.file ?? null;
  const {join, dirname, basename} = platform === 'win32' ? win32 : posix, mac = platform === 'darwin', found: Program[] = [];
  const real = (path: string) => {try {return files.real(path);} catch {return null;}};
  /** macOS: a process shows the path it was started by, a link or the file behind it. */
  const alsoAs = (name: string, path: string) => {
    const target = mac ? real(path) : null;
    if (target === null) return [];
    const links = searchFolders(env, platform, home).map(folder => join(folder, name)).filter(link => real(link) === target);
    return [...new Set([target, ...links])].filter(other => other !== path);
  };
  const claude = file('claude-code');
  if (claude) found.push({id: 'claude', name: PROGRAM_NAMES.claude, start: {file: claude, args: []}, version: ['--version'],
    update: ['update'], manual: 'claude update', inPlace: false, lookup: '@anthropic-ai/claude-code',
    match: {files: [claude, ...alsoAs('claude', claude)], folders: [join(home, '.local', 'share', 'claude', 'versions')], names: ['claude']}});
  const native = file('codex');
  const packages = (mac && native ? npmScope(native) : undefined)
    ?? join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm', 'node_modules', '@openai');
  const entry = join(packages, 'codex', 'bin', 'codex.js');
  // The standalone installer of macOS keeps each version in its own folder here.
  const standalone = mac && native ? /^(.*\/packages\/standalone)\//.exec(native)?.[1] : undefined;
  // The npm launcher tells Codex how it was installed, so its update is asked through the launcher.
  const npm = files.exists(entry);
  if (npm || native) {
    const node = nodeProgram(platform, env, home, files);
    found.push({id: 'codex', name: PROGRAM_NAMES.codex, version: ['--version'], update: ['update'], manual: 'codex update',
      start: npm ? {file: node, args: [entry], env: electron(node)} : {file: native!, args: []}, inPlace: true, lookup: '@openai/codex',
      ...(npm ? {replaceOpen: true, repair: 'npm install -g @openai/codex'} : {}),
      // The desktop app and editor extensions carry their own codex and do not count.
      match: npm ? {files: alsoAs('codex', entry), folders: [join(packages, 'codex'), join(packages, `codex-${mac ? 'darwin' : 'win32'}-${process.arch}`)], names: ['codex'], script: true}
        : {files: [native!, ...alsoAs('codex', native!)], folders: standalone ? [standalone] : [], names: ['codex']}});
  }
  const agy = file('antigravity');
  if (agy) found.push({id: 'antigravity', name: PROGRAM_NAMES.antigravity, start: {file: agy, args: []}, version: ['--version'],
    update: ['update'], manual: 'agy update', inPlace: true,
    match: {files: [agy, ...alsoAs('agy', agy)], folders: basename(dirname(dirname(agy))).toLowerCase() === 'agy' ? [dirname(dirname(agy))] : [], names: ['agy']}});
  const {findAgent} = await import('./agents.js');
  const opencode = findAgent('opencode', platform, env, home, files), copilot = findAgent('copilot', platform, env, home, files);
  if (opencode) {
    const program = opencodeProgram(opencode);
    program.match.files.push(...alsoAs('opencode', opencode.file));
    // An npm OpenCode runs from its package folder.
    const folder = mac ? /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(real(opencode.file) ?? '')?.[1] : undefined;
    if (folder) {program.match.folders.push(folder); program.match.script = true;}
    found.push(program);
  }
  if (copilot) {
    const program = copilotProgram(copilot);
    program.match.files.push(...alsoAs('copilot', copilot.args[0]!.startsWith('-') ? copilot.file : copilot.args[0]!));
    found.push(program);
  }
  return found;
}
/** For the ACP finder of backend/agents.ts: {file: node, args: [npm-loader.js, ...ACP arguments]}. */
export function copilotProgram({file, args}: AcpProgram): Program {
  const [entry, ...connect] = args;
  // The native program of macOS: its own file is what runs and what an update replaces.
  if (entry?.startsWith('-')) return {id: 'copilot', name: PROGRAM_NAMES.copilot, start: {file, args: [], env: {COPILOT_AUTO_UPDATE: 'false'}},
    version: ['--no-auto-update', '--version'], update: ['update'], manual: 'copilot update', inPlace: true,
    lookup: '@github/copilot', connect: args, tested: '1.0.126', match: {files: [file], folders: [], names: ['copilot']}};
  return {id: 'copilot', name: PROGRAM_NAMES.copilot, start: {file, args: [entry!], env: {...electron(file), COPILOT_AUTO_UPDATE: 'false'}},
    // No channel argument: it would be saved as a setting.
    version: ['--no-auto-update', '--version'], update: ['update'], manual: 'copilot update', repair: 'npm install -g @github/copilot',
    inPlace: false,
    lookup: '@github/copilot', connect, tested: '1.0.126',
    match: {files: [], folders: [dirname(entry!)], names: ['copilot'], script: true}};
}
/** For the ACP finder: {file: opencode.exe, args: ['acp']}. winget versions are not npm's, so there is no lookup. */
export function opencodeProgram({file, args}: AcpProgram): Program {
  const winget = /[\\/]WinGet[\\/](Packages[\\/][^\\/]+|Links)[\\/]/i.test(file);
  const method = winget ? ['--method', 'winget'] : [];
  return {id: 'opencode', name: PROGRAM_NAMES.opencode, start: {file, args: [], env: {OPENCODE_DISABLE_AUTOUPDATE: 'true'}},
    version: ['--version'], update: ['upgrade', ...method], manual: ['opencode upgrade', ...method].join(' '), inPlace: true,
    connect: args, tested: '2.7.0',
    match: {files: [file, join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links', 'opencode.exe')],
      folders: winget ? [dirname(file)] : [], names: ['opencode']}};
}

// ---- Versions
const semver = /\b\d+\.\d+\.\d+\b/;
function newer(left: string, right: string) {
  const a = left.split('.').map(Number), b = right.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}
/** Asks the public npm registry. Nothing about the user is sent. null: offline or no clear answer. */
export async function latestVersion(name: string, ask: typeof fetch = fetch): Promise<string | null> {
  try {
    const response = await ask(`https://registry.npmjs.org/${name}/latest`,
      {signal: AbortSignal.timeout(5000), redirect: 'error', credentials: 'omit', headers: {accept: 'application/json'}});
    if (!response.ok) return null;
    const text = await response.text();
    const version = text.length < 2 ** 20 ? (JSON.parse(text) as {version?: unknown}).version : null;
    return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : null;
  } catch {return null;}
}

// ---- The CLIs that teams run in containers
const DAY = 86400000;
const images = ['claude', 'codex'] as const;
type Image = typeof images[number];

/** The version the official sbx image on Docker Hub is labelled with. Anonymous: only the name of the repository is
 * sent. null: offline or no clear answer. */
export async function imageVersion(image: Image, ask: typeof fetch = fetch): Promise<string | null> {
  const read = async (url: string, headers: Record<string, string>) => {
    const response = await ask(url, {signal: AbortSignal.timeout(5000), redirect: 'error', credentials: 'omit', headers});
    const text = response.ok ? await response.text() : '';
    return JSON.parse(text.length < 2 ** 20 ? text : '');
  };
  try {
    const {token} = await read(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:sbx/${image}:pull`, {});
    const index = await read(`https://registry-1.docker.io/v2/sbx/${image}/manifests/latest`,
      {accept: 'application/vnd.oci.image.index.v1+json', authorization: `Bearer ${token}`});
    const version = index.annotations?.['org.opencontainers.image.version'];
    return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : null;
  } catch {return null;}
}

type Obstacle = 'team' | 'disk' | 'memory' | 'failed';
/** Asked before each temporary sandbox of a refresh, because a team may start or the disk fill between them. */
class RefreshAdmission extends Admission {
  refused?: Obstacle;
  private stages = 0;
  constructor(appData: string, status: Sandbox['status'], capacity: ConstructorParameters<typeof Admission>[2],
    private readonly obstacle: () => Promise<Obstacle | null>, private readonly admitted: (name: string) => void,
    private readonly pause: () => Promise<unknown>) {
    super(appData, status, capacity);
  }
  override async reserve(...args: Parameters<Admission['reserve']>): ReturnType<Admission['reserve']> {
    for (let waits = 0; ; waits++) {
      const found = await this.obstacle();
      if (found) return {ok: false, reason: this.refused = found};
      const result = await super.reserve(...args);
      if (result.ok) {
        this.stages++;
        // Written down before the sandbox is made.
        this.admitted(result.name);
        return result;
      }
      // The memory of the sandbox just removed comes back only after a while. Nothing is pulled yet at the first
      // stage, so only a later one waits for it, up to three minutes.
      if (!this.stages || waits === 12) {
        this.refused = 'memory';
        return result;
      }
      await this.pause();
    }
  }
}

export type ContainerOptions = {
  appData: string;
  tools?: Pick<SandboxTools, 'versions' | 'refresh'>;
  box?: Pick<Sandbox, 'available' | 'status' | 'remove' | 'recoverCreate'>;
  latest?: (image: Image) => Promise<string | null>;
  /** Free bytes on the tightest drive the refresh writes to. */
  free?: () => Promise<number>;
  capacity?: ConstructorParameters<typeof Admission>[2];
  pause?: () => Promise<unknown>;
  now?: () => number;
};
type ContainerState = {attemptedAt?: number; checkedAt?: string; available?: CliVersions | null;
  status?: ContainerClisView['status']; reason?: ContainerClisView['reason'];
  /** A version of the registry that a pull did not bring. */
  nothing?: string; temps?: {name: string; pid: number}[]};

function alive(pid: number) {
  try {process.kill(pid, 0); return true;}
  catch (error) {return (error as NodeJS.ErrnoException).code !== 'ESRCH';}
}
/** The app's cache and the image store of sbx, which is in the user's own app data. */
async function freeBytes(appData: string) {
  const store = process.platform === 'win32' ? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local') : homedir();
  const free = await Promise.all([appData, store].map(async path => {const at = await statfs(path); return at.bavail * at.bsize;}));
  return Math.min(...free);
}

/** Refreshes the bundle that teams get from the official images: with consent, at most once a day, when sbx runs, no
 * team is starting and the disk has room. The images sbx keeps are shared with the whole PC and none is removed. */
export function createContainerClis({appData, tools, box, latest = imageVersion, free = () => freeBytes(appData),
  capacity, pause = () => delay(15000), now = Date.now}: ContainerOptions) {
  // A test that hands in no fakes must never pull an image or make a sandbox.
  const off = (!tools || !box) && !!process.env.NODE_TEST_CONTEXT;
  const sandbox = new Sandbox(appData);
  const sbx = box ?? sandbox, bundles = tools ?? new SandboxTools(join(appData, 'sandbox-tools'), sandbox);
  const file = join(appData, 'container-clis.json');
  const load = (): ContainerState => {
    try {return JSON.parse(readFileSync(file, 'utf8')) ?? {};} catch {return {};}
  };
  let state = load(), closed = false, wanted = false, refreshing = false, running: Promise<void> | undefined;
  const save = () => {
    mkdirSync(appData, {recursive: true});
    writeFileSync(file + '.tmp', JSON.stringify(state), {mode: 0o600, flush: true});
    renameSync(file + '.tmp', file);
  };
  const set = (status: ContainerClisView['status'], reason: ContainerClisView['reason'] = null) => {
    Object.assign(state, {status, reason});
    save();
  };
  const recorded = (name: string) => ['', '.creating'].some(end => existsSync(join(appData, 'sandboxes', name + end)));
  /** A team holds a reservation that is not running yet while its sandbox and tools are made. */
  function teamStarting() {
    try {
      const rows = JSON.parse(readFileSync(join(appData, 'admission.json'), 'utf8')) as {pid: number; running: boolean}[];
      return rows.some(row => !row.running && alive(row.pid));
    } catch (error) {return (error as NodeJS.ErrnoException).code !== 'ENOENT';}
  }
  const obstacle = async (): Promise<Obstacle | null> => closed || !wanted ? 'failed' : teamStarting() ? 'team'
    : await free().catch(() => 0) < 10 * 2 ** 30 ? 'disk' : null;

  /** Removes temporary sandboxes that a cut off refresh left, and only those this file names. */
  async function cleanUp() {
    const mine = (state.temps ?? []).filter(temp => temp.pid === process.pid || !alive(temp.pid));
    if (!mine.length) return;
    const made = mine.filter(temp => recorded(temp.name));
    if (made.length && await sbx.available()) {
      for (const {name} of made) {
        // Both check this app's own record of the sandbox before anything is removed.
        try {await sbx.remove(name, true);}
        catch {try {await sbx.recoverCreate(name);} catch { /* Still recorded: tried again at the next check. */ }}
        if (!recorded(name)) await new Admission(appData, value => sbx.status(value)).release(name).catch(() => {});
      }
    }
    state.temps = state.temps!.filter(temp => !mine.includes(temp) || recorded(temp.name));
    save();
  }

  async function run() {
    state = load();
    await cleanUp();
    if (!wanted || closed) return;
    const current = await bundles.versions();
    if (!current) return;
    const since = state.attemptedAt === undefined ? Infinity : now() - state.attemptedAt;
    if (since < DAY || !await sbx.available()) return;
    const [claude, codex] = await Promise.all(images.map(image => latest(image)));
    const available = claude && codex ? {claude, codex} : null;
    Object.assign(state, {checkedAt: new Date(now()).toISOString(), available});
    const key = available && available.claude + ' ' + available.codex;
    if (available) {
      const due = images.some(image => newer(available[image], current[image]))
        && !images.some(image => newer(current[image], available[image]));
      if (!due) return set(state.status === 'updated' ? 'updated' : 'latest');
      if (state.nothing === key) return save();
    } else if (since < 7 * DAY) return save();
    const blocked = await obstacle();
    if (blocked) return set('waiting', blocked);
    const admission = new RefreshAdmission(appData, name => sbx.status(name), capacity, obstacle, name => {
      // From here on it is the try of the day. Should the app end now, the next start reads "failed".
      state.attemptedAt = now();
      state.temps = [...state.temps ?? [], {name, pid: process.pid}];
      set('failed', 'failed');
    }, pause);
    refreshing = true;
    try {
      const result = await bundles.refresh(admission);
      if (closed) return;
      if (result === 'same' && key) {state.nothing = key; set('failed', 'nothing');}
      else set(result === 'switched' ? 'updated' : 'latest');
    } catch {
      if (!closed) set(admission.refused && admission.refused !== 'failed' ? 'waiting' : 'failed', admission.refused ?? 'failed');
    } finally {
      refreshing = false;
      await cleanUp();
    }
  }

  return {
    /** allowed: the user's consent. One check at a time. */
    check(allowed: boolean): Promise<void> {
      wanted = allowed;
      if (closed || off) return Promise.resolve();
      return running ??= run().catch(() => {try {set('failed', 'failed');} catch {}}).finally(() => {running = undefined;});
    },
    /** null: no bundle was ever built on this PC, so there is nothing to show. */
    async view(): Promise<ContainerClisView | null> {
      const current = await bundles.versions().catch(() => undefined);
      if (current === null) return null;
      const saved = load();
      return {claude: current?.claude ?? null, codex: current?.codex ?? null, available: saved.available ?? null,
        status: refreshing ? 'updating' : current ? saved.status ?? 'unchecked' : 'failed',
        reason: refreshing ? null : current ? saved.reason ?? null : 'failed', checkedAt: saved.checkedAt ?? null};
    },
    close() {closed = true;},
  };
}
export type ContainerClis = ReturnType<typeof createContainerClis>;

// ---- Updates
export type Options = {
  /** Consent and the last results of this PC. */
  file: string;
  programs?: () => Promise<Program[]>;
  processes?: () => Promise<ProcessRow[]>;
  gate?: Gate;
  spawn?: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
  latest?: (name: string) => Promise<string | null>;
  /** What the app itself does with a CLI: a chat turn that will end, or an open terminal that may not. */
  busy?: (cli: AgentProgramId) => 'turn' | 'session' | null;
  now?: () => Date;
  timeoutMs?: number; firstMs?: number; everyMs?: number; outsideMs?: number; appMs?: number; recheckMs?: number;
  containers?: Pick<ContainerClis, 'check' | 'view' | 'close'>;
};
type Entry = {automatic?: boolean; status?: AgentProgramStatus; reason?: AgentProgramReason | null; checkedAt?: string;
  tried?: {target: string | null; day: string; failed?: boolean};
  /** The command that repairs the program, kept for when an update leaves it gone. */
  repair?: string};
const broken = (state: Entry) => state.status === 'failed' && state.reason === 'version';
type Saved = {consent: boolean | null; programs: Partial<Record<AgentProgramId, Entry>>};
/** An update that is due. target undefined: not looked up yet; null: the command itself finds out. */
type Pending = {manual: boolean; target?: string | null; next: number; looked?: number; running?: boolean;
  /** The user asked to update it while outside programs use it. */
  open?: boolean; reason?: AgentProgramReason; holders?: string[]};
type Blocked = [AgentProgramReason, string[]];

function killTree(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (child.pid !== undefined) {
    if (process.platform === 'win32') {
      spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        {windowsHide: true, timeout: 5000});
      return;
    }
    try {process.kill(-child.pid, 'SIGKILL'); return;} catch {}
  }
  child.kill('SIGKILL');
}

export function createAgentUpdates({file, programs = installedPrograms, processes = listProcesses, gate = cliGate, spawn, latest = latestVersion,
  busy = () => null, now = () => new Date(), timeoutMs = 15 * 60000, firstMs = 60000, everyMs = 4 * 3600000, outsideMs = 60000,
  appMs = 2000, recheckMs = 1500, containers}: Options) {
  const pending = new Map<AgentProgramId, Pending>();
  const versions = new Map<AgentProgramId, {value: string | null; at: number; reading?: Promise<string | null>}>();
  const closers = new Set<() => void>();
  let closed = false, held = false, queue = Promise.resolve(), checks = Promise.resolve();
  /** The programs whose update command is under way. */
  const installing = new Set<AgentProgramId>();
  let retry: ReturnType<typeof setTimeout> | undefined, first: ReturnType<typeof setTimeout> | undefined, every: ReturnType<typeof setInterval> | undefined;

  const saved: Saved = {consent: null, programs: {}};
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof value?.consent === 'boolean') saved.consent = value.consent;
    if (value?.programs && typeof value.programs === 'object') saved.programs = value.programs;
  } catch { /* Missing or damaged: not asked yet. */ }
  const entry = (id: AgentProgramId) => saved.programs[id] ??= {};
  const save = () => {
    mkdirSync(dirname(file), {recursive: true, mode: 0o700});
    writeFileSync(file + '.tmp', JSON.stringify(saved), {mode: 0o600, flush: true});
    renameSync(file + '.tmp', file);
  };
  // Nobody watched the end of an update the last run left behind.
  for (const item of Object.values(saved.programs)) if (item?.status === 'updating') Object.assign(item, {status: 'unknown', reason: 'restart'});
  // It may have left the program unable to start: each of these is looked at once.
  const doubtful = new Set(Object.keys(saved.programs).filter(id => {
    const state = saved.programs[id as AgentProgramId];
    return state?.status === 'unknown' && (state.reason === 'restart' || state.reason === 'closed');
  }) as AgentProgramId[]);
  let verifying: Promise<void> | undefined;
  const today = () => {const date = now(); return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`.replace(/-(\d)(?!\d)/g, '-0$1');};

  /** No shell, no window, closed input, limited time, and at most 4 KiB read. */
  async function execute(program: Program, args: string[], {time, read}: {time: number; read?: boolean}) {
    type Result = {code: number | null; text: string; why?: 'start' | 'timeout' | 'closed'};
    const none = (why: Result['why']): Result => ({code: null, text: '', why});
    // A test that hands in no spawner must never update a CLI that is really installed.
    if (!read && !spawn && process.env.NODE_TEST_CONTEXT) return none('start');
    const {childEnvironment} = await import('./runtime.js');
    // An empty folder: a command looked up from here finds nothing that was put there.
    const cwd = await mkdtemp(join(tmpdir(), 'aw-update-'));
    const discard = () => void rm(cwd, {recursive: true, force: true, maxRetries: 5}).catch(() => {});
    if (closed) {discard(); return none('closed');}
    return new Promise<Result>(done => {
      let text = '', why: Result['why'], over = false, child: ChildProcess;
      let fallback: ReturnType<typeof setTimeout> | undefined;
      try {
        child = (spawn ?? nodeSpawn)(program.start.file, [...program.start.args, ...args], {cwd, shell: false, windowsHide: true,
          env: {...childEnvironment(), ...program.start.env}, stdio: ['ignore', read ? 'pipe' : 'ignore', 'ignore'],
          detached: process.platform !== 'win32'});
      } catch {discard(); return done(none('start'));}
      const finish = (code: number | null) => {
        if (over) return;
        over = true;
        clearTimeout(timer); clearTimeout(fallback);
        closers.delete(leave);
        if (why !== 'closed') discard();
        done({code, text, why});
      };
      // Ending an installer half way can break the program, so closing does not kill an update: it goes on if this process
      // stays or if nothing ties it to this process. The desktop app's job object does tie it, and ends every child with
      // the app, so the app holds new updates and waits for a running one before it quits (desktop/update-stop.ts).
      const leave = () => {why = 'closed'; if (read) killTree(child); child.unref(); finish(null);};
      const timer = setTimeout(() => {why = 'timeout'; killTree(child); fallback = setTimeout(() => finish(null), 5000);}, time);
      closers.add(leave);
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {if (text.length < 4096) text += chunk.slice(0, 4096 - text.length);});
      child.stdout?.on('error', () => {});
      child.once('error', () => {why ??= 'start'; finish(null);});
      child.once('close', finish);
    });
  }
  /** One initialize message of ACP: the program answers without a model. */
  async function connects(program: Program) {
    const {childEnvironment} = await import('./runtime.js');
    return new Promise<boolean>(done => {
      let text = '', answered = false, child: ChildProcess;
      try {
        child = (spawn ?? nodeSpawn)(program.start.file, [...program.start.args, ...program.connect!], {shell: false, windowsHide: true,
          cwd: tmpdir(), env: {...childEnvironment(), ...program.start.env}, stdio: ['pipe', 'pipe', 'ignore'],
          detached: process.platform !== 'win32'});
      } catch {return done(false);}
      const end = () => {killTree(child);};
      const timer = setTimeout(end, 20000);
      closers.add(end);
      child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
        if (answered || (text += chunk).length > 65536) return end();
        for (const line of text.split('\n').slice(0, -1)) {
          try {const message = JSON.parse(line); if (message?.id === 1 && message.result) answered = true;} catch {}
        }
        if (answered) end();
      });
      for (const stream of [child.stdin!, child.stdout!]) stream.on('error', () => {});
      child.once('error', () => {});
      child.once('close', () => {clearTimeout(timer); closers.delete(end); done(answered);});
      child.stdin!.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: 1, clientCapabilities: {}}}) + '\n');
    });
  }
  /** The version the program says it has; null when it does not run. Kept for a minute unless fresh. */
  async function version(program: Program, fresh: boolean): Promise<string | null> {
    let known = versions.get(program.id);
    if (!fresh && known && !known.reading && Date.now() - known.at < 60000) return known.value;
    if (known?.reading) {
      const value = await known.reading;
      if (!fresh) return value;
    }
    const reading = execute(program, program.version, {time: 15000, read: true})
      .then(result => result.code === 0 && !result.why ? semver.exec(result.text)?.[0] ?? null : null, () => null);
    versions.set(program.id, known = {value: known?.value ?? null, at: 0, reading});
    const value = await reading;
    versions.set(program.id, {value, at: Date.now()});
    return value;
  }

  /** Says "failed" for a program that a cut off update left unable to start. It is never repaired from here. */
  function verify() {
    return verifying ??= (async () => {
      if (!doubtful.size) return;
      const list = await programs();
      for (const id of [...doubtful]) {
        const program = list.find(value => value.id === id);
        if (program && await version(program, true) === null) {
          // Without this app a cut off update may still be running: nothing is said while the program has a process.
          if (program.inPlace && await look(program, 'all')) continue;
        } else if (program) {
          doubtful.delete(id);
          continue;
        }
        if (closed) return;
        doubtful.delete(id);
        if (installing.has(id) || pending.has(id)) continue;
        Object.assign(entry(id), {status: 'failed', reason: 'version'});
        save();
      }
    })().catch(() => {}).finally(() => {verifying = undefined;});
  }

  /** null: nothing is in the way. A process of the app's own that no lease covers may stay for long. */
  async function look(program: Program, scope: Scope): Promise<Blocked | null> {
    try {
      const found = await inUse(program, processes, scope, recheckMs, () => closed);
      return found.length ? [scope === 'own' ? 'app-session' : 'outside', found] : null;
    } catch {return ['process-list', []];}
  }
  function wait(id: AgentProgramId, item: Pending, [reason, found]: Blocked) {
    if (closed) return;
    item.reason = reason;
    item.holders = found;
    item.next = Date.now() + (reason === 'app-task' ? appMs : outsideMs);
    // Only work that is sure to end holds new tasks back.
    if (reason !== 'app-task') gate.open(id);
    entry(id).checkedAt = now().toISOString();
    save();
  }
  async function apply(program: Program, item: Pending) {
    const {id} = program, before = await version(program, true);
    // Read again right before the start.
    const blocked = program.inPlace ? await look(program, item.open && program.replaceOpen ? 'own' : 'all') : null;
    if (blocked) return wait(id, item, blocked);
    if (busy(id) === 'session') return wait(id, item, ['app-session', []]);
    if (closed) return;
    // No await between this and the note in "installing": who holds and then reads running() misses no start.
    if (held) return gate.open(id);
    installing.add(id);
    try {await install(program, item, before);}
    finally {installing.delete(id);}
  }
  async function install(program: Program, item: Pending, before: string | null) {
    const {id} = program, state = entry(id), target = item.target ?? null;
    Object.assign(state, {status: 'updating', reason: null, repair: program.repair ?? program.manual, tried: {target, day: today()}});
    doubtful.delete(id);
    // Kept before the start, so that a restart does not repeat it today. Without the note there is no update.
    save();
    const result = await execute(program, program.update, {time: timeoutMs});
    if (closed || result.why === 'closed') return;
    const after = result.why === 'start' ? before : await version(program, true);
    // A program that no longer starts is said first, whatever the command reported.
    const reason: AgentProgramReason | null = result.why !== 'start' && after === null ? 'version' : result.why ? result.why
      : result.code !== 0 ? 'exit' : program.connect && !await connects(program) ? 'connect' : null;
    if (closed) return;
    Object.assign(state, {reason, checkedAt: now().toISOString(),
      status: reason === 'timeout' ? 'unknown' : reason ? 'failed' : before !== after ? 'updated' : 'latest'});
    if (reason) state.tried!.failed = true;
    pending.delete(id);
    save();
  }
  async function attempt(id: AgentProgramId) {
    const item = pending.get(id);
    if (!item || held || Date.now() < item.next) return;
    const program = (await programs()).find(value => value.id === id);
    if (!program || !item.manual && (saved.consent !== true || entry(id).automatic === false)) {
      pending.delete(id);
      return gate.open(id);
    }
    if (item.target === undefined) item.target = program.lookup ? await latest(program.lookup) : null;
    // A program outside the app may never close: look for it before holding any task back.
    if (program.inPlace && !(item.open && program.replaceOpen) && (gate.state(id) !== 'draining' || Date.now() - (item.looked ?? 0) >= outsideMs)) {
      const blocked = await look(program, 'outside');
      item.looked = Date.now();
      // Switched off or closed while looking: nothing may be held for it any more.
      if (closed || pending.get(id) !== item) return;
      if (blocked) return wait(id, item, blocked);
    }
    if (closed || held || pending.get(id) !== item) return;
    const app = busy(id);
    if (app === 'session') return wait(id, item, ['app-session', []]);
    gate.drain(id);
    const release = app ? null : gate.begin(id);
    if (!release) return wait(id, item, ['app-task', []]);
    item.running = true;
    try {await apply(program, item);}
    finally {item.running = false; release();}
  }
  function schedule() {
    clearTimeout(retry);
    if (closed || held || !pending.size) return;
    const next = Math.min(...[...pending.values()].map(item => item.next));
    retry = setTimeout(() => void pump(), Math.max(1, next - Date.now()));
    retry.unref();
  }
  /** One program at a time. */
  function pump() {
    return queue = queue.then(async () => {
      for (const id of [...pending.keys()]) {
        if (closed) return;
        try {await attempt(id);}
        catch {
          pending.delete(id);
          gate.open(id);
          Object.assign(entry(id), {status: 'failed', reason: 'start'});
          try {save();} catch {}
        }
      }
      schedule();
    });
  }
  async function lookForNew() {
    await verify();
    if (closed || saved.consent !== true) return;
    for (const program of await programs()) {
      const {id} = program, state = entry(id);
      // Still in doubt whether it starts: nothing runs on it until that is known.
      if (state.automatic === false || pending.has(id) || doubtful.has(id)) continue;
      // A program that does not start is the user's to repair: no update runs on it by itself.
      if (broken(state) && await version(program, true) === null) continue;
      if (broken(state)) Object.assign(state, {status: 'unchecked', reason: null});
      let target: string | null = null;
      if (program.lookup) {
        target = await latest(program.lookup);
        const current = target && await version(program, true);
        if (closed) return;
        if (!target || !current) continue;
        state.checkedAt = now().toISOString();
        const due = newer(target, current);
        if (!due && state.status !== 'updated') Object.assign(state, {status: 'latest', reason: null});
        save();
        // A version that failed is not tried again; one that did not arrive is tried once a day.
        if (!due || state.tried?.target === target && (state.tried.failed || state.tried.day === today())) continue;
      } else if (state.tried?.day === today()) continue;
      if (closed) return;
      if (!pending.has(id)) pending.set(id, {manual: false, target, next: 0});
    }
    await pump();
  }
  const check = () => {
    // Not awaited: pulling an image takes minutes and holds no program of this PC back. Held: the app is about to quit.
    if (!held) void containers?.check(saved.consent === true && images.some(id => saved.programs[id]?.automatic !== false));
    return checks = checks.then(lookForNew).catch(() => {});
  };

  const unwatch = gate.watch(() => {
    const ready = [...pending].filter(([id, item]) => item.reason === 'app-task' && !item.running && !gate.active(id));
    if (!ready.length) return;
    for (const [, item] of ready) {item.reason = undefined; item.next = 0;}
    void pump();
  });

  return {
    check,
    /** The programs whose update command is under way. */
    running: () => [...installing],
    /** Held: no update starts; a running one finishes. Released: the waiting ones go on. */
    hold(value: boolean) {
      if (held === value) return;
      held = value;
      if (!held) return void pump();
      clearTimeout(retry);
      for (const [id, item] of pending) if (!item.running) gate.open(id);
    },
    ids: async () => (await programs()).map(program => program.id),
    async view(): Promise<AgentUpdatesView> {
      await verify();
      const list = await programs();
      // A program that an update removed is no longer found, and still gets its row.
      const lost = (Object.entries(saved.programs) as [AgentProgramId, Entry][])
        .filter(([id, state]) => broken(state) && state.repair && !list.some(program => program.id === id))
        .map(([id, state]) => ({id, name: PROGRAM_NAMES[id], version: null, available: null, checkedAt: state.checkedAt ?? null,
          status: 'failed' as const, reason: 'version' as const, holders: [], automatic: state.automatic !== false,
          openUpdate: false, untested: false, manual: state.repair!, removed: true}));
      const found = await Promise.all(list.map(async program => {
        const {id} = program, state = saved.programs[id] ?? {};
        // The program is not started while it is being replaced.
        const current = pending.get(id)?.running ? versions.get(id)?.value ?? null : await version(program, false);
        const item = pending.get(id);
        // Repaired since: the failure is not repeated.
        const dead = broken(state) && current === null, fixed = broken(state) && current !== null;
        return {id, name: program.name, version: current, available: item?.target ?? null, checkedAt: state.checkedAt ?? null,
          status: item ? item.running ? 'updating' as const : 'waiting' as const : fixed ? 'unchecked' as const : state.status ?? 'unchecked',
          reason: item ? item.running ? null : item.reason ?? null : fixed ? null : state.reason ?? null,
          holders: item && !item.running ? item.holders ?? [] : [], automatic: state.automatic !== false,
          openUpdate: !!(program.replaceOpen && item && !item.running && item.reason === 'outside'),
          untested: !!(program.tested && current && current !== program.tested),
          manual: dead ? program.repair ?? program.manual : program.manual};
      }));
      return {consent: saved.consent, programs: [...found, ...lost], containers: await containers?.view() ?? null};
    },
    async consent(automatic: boolean) {
      saved.consent = automatic;
      save();
      if (automatic) {void check(); return;}
      void containers?.check(false);
      for (const [id, item] of pending) if (!item.manual && !item.running) {pending.delete(id); gate.open(id);}
    },
    async automatic(id: AgentProgramId, automatic: boolean) {
      entry(id).automatic = automatic;
      save();
      const item = pending.get(id);
      if (!automatic && item && !item.manual && !item.running) {pending.delete(id); gate.open(id);}
    },
    /** "지금 업데이트": no consent is needed, and the same waiting applies. open: "켜진 채로 업데이트", which does not
     * wait for programs outside the app and still waits for the app's own work. */
    update(id: AgentProgramId, open = false): Promise<void> {
      if (closed) return Promise.resolve();
      const item = pending.get(id), asked = {manual: true, next: 0, ...(open ? {open} : {})};
      if (item) Object.assign(item, asked);
      else pending.set(id, asked);
      return pump();
    },
    /** Whether "켜진 채로 업데이트" exists for this program at all. */
    replaceable: async (id: AgentProgramId) => (await programs()).some(program => program.id === id && !!program.replaceOpen),
    start() {
      if (closed || every) return;
      void verify();
      first = setTimeout(() => void check(), firstMs);
      every = setInterval(() => void check(), everyMs);
      first.unref(); every.unref();
    },
    close() {
      if (closed) return;
      closed = true;
      containers?.close();
      clearTimeout(retry); clearTimeout(first); clearInterval(every);
      unwatch();
      for (const id of pending.keys()) gate.open(id);
      let left = false;
      for (const state of Object.values(saved.programs)) {
        if (state?.status === 'updating') {Object.assign(state, {status: 'unknown', reason: 'closed'}); left = true;}
      }
      if (left) try {save();} catch {}
      for (const end of [...closers]) end();
    },
  };
}
export type AgentUpdates = ReturnType<typeof createAgentUpdates>;

// ---- Wiring into the app
const CLI_OF: Record<string, AgentProgramId> = {'claude-code': 'claude', codex: 'codex', antigravity: 'antigravity'};
const PROVIDER_OF: Partial<Record<AgentProgramId, string>> = {claude: 'claude-code', codex: 'codex', antigravity: 'antigravity'};

export function appSessions(runtime: Pick<RuntimeManager, 'snapshot'>) {
  return (id: AgentProgramId) => {
    let turn = false;
    for (const terminal of runtime.snapshot().terminals) {
      if (terminal.provider !== PROVIDER_OF[id] || terminal.state !== 'running') continue;
      if (terminal.kind !== 'chat') return 'session' as const;
      turn ||= terminal.activity === 'busy';
    }
    return turn ? 'turn' as const : null;
  };
}

type Method = (...args: any[]) => any;
/** Puts the gate in front of the calls of the runtime that start a CLI. A new chat or terminal waits like a task and
 * is told why; a message in an open chat waits only while the program is being replaced. */
export function guardRuntime(runtime: RuntimeManager, gate: Gate = cliGate) {
  const desk = (id: unknown) => runtime.snapshot().desks.find(value => value.id === id)?.provider;
  function guard(target: any, name: string, kind: 'task' | 'turn', providers: (...args: any[]) => unknown[], async: boolean) {
    const original: Method | undefined = target?.[name];
    if (typeof original !== 'function') return;
    target[name] = (...args: any[]) => {
      const releases: (() => void)[] = [], end = () => {for (const release of releases) release();};
      for (const provider of providers(...args)) {
        const cli = CLI_OF[String(provider)];
        if (!cli) continue;
        const release = kind === 'task' ? gate.tryTask(cli) : gate.tryTurn(cli);
        if (release) {releases.push(release); continue;}
        end();
        const error = Error(refusalText(cli));
        if (async) return Promise.reject(error);
        throw error;
      }
      let result: any;
      try {result = original.apply(target, args);} catch (error) {end(); throw error;}
      if (typeof result?.then === 'function') return result.finally(end);
      end();
      return result;
    };
  }
  const claude = () => ['claude-code'];
  guard(runtime, 'launch', 'task', input => [input?.provider], true);
  guard(runtime, 'create', 'task', input => Array.isArray(input?.members) ? input.members.map((member: any) => member?.provider) : [], true);
  guard(runtime, 'reopen', 'task', input => [desk(input?.deskId)], true);
  guard(runtime, 'startChat', 'task', claude, true);
  guard(runtime, 'startDeskChat', 'task', input => [desk(input?.deskId)], true);
  guard(runtime, 'sendChat', 'turn', claude, false);
  guard(runtime, 'sendDeskChat', 'turn', input => [desk(input?.deskId)], false);
  guard((runtime as any).onboarding, 'auth', 'turn', provider => [provider], true);
  // Reading Codex's usage starts Codex. During its update the kept reading is shown.
  const read: Method | undefined = (runtime as any).usageLimits;
  if (typeof read === 'function') (runtime as any).usageLimits = async (refresh: boolean) => {
    const release = refresh ? gate.tryTurn('codex') : null;
    try {return await read.call(runtime, !!release);}
    finally {release?.();}
  };
}

/** GET and POST /api/workplace/agent-updates. */
export async function agentUpdatesRequest(req: IncomingMessage, res: ServerResponse, token: string, updates: AgentUpdates | undefined) {
  const reply = (status: number, value: unknown) => {res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'}); res.end(JSON.stringify(value));};
  const refuse = (status: number, code: ErrorCode, error: string) => reply(status, {error, code});
  try {
    const origin = `http://${req.headers.host}`;
    if (!tokenEquals(req.headers['x-agent-world-token'], token) || req.headers.origin && req.headers.origin !== origin ||
        req.method !== 'GET' && req.headers.origin !== origin) return refuse(403, 'FORBIDDEN', '허용되지 않은 요청입니다.');
    if (!updates) return refuse(404, 'NOT_FOUND', '에이전트 프로그램 설정을 사용할 수 없어요.');
    if (req.method === 'GET') return reply(200, await updates.view());
    if (req.method !== 'POST') return refuse(405, 'METHOD', '허용되지 않은 메서드입니다.');
    if (!req.headers['content-type']?.startsWith('application/json')) return refuse(415, 'CONTENT_TYPE', 'JSON만 허용합니다.');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {if ((size += chunk.length) <= 4096) chunks.push(chunk as Buffer);}
    if (size > 4096) return refuse(413, 'TOO_LARGE', '요청이 너무 큽니다.');
    let body: any;
    try {body = JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {}
    const keys = body && typeof body === 'object' ? Object.keys(body).sort().join() : '';
    const known = async () => (await updates.ids()).includes(body.id);
    if (keys === 'action,automatic' && body.action === 'consent' && typeof body.automatic === 'boolean') await updates.consent(body.automatic);
    else if (keys === 'action,automatic,id' && body.action === 'auto' && typeof body.automatic === 'boolean' && await known()) {
      await updates.automatic(body.id, body.automatic);
    } else if (keys === 'action,id' && body.action === 'update' && await known()) void updates.update(body.id);
    else if (keys === 'action,id' && body.action === 'update-open' && await updates.replaceable(body.id)) void updates.update(body.id, true);
    else return refuse(400, 'INVALID', '요청을 확인하세요.');
    return reply(200, await updates.view());
  } catch {
    if (!res.headersSent) refuse(500, 'INTERNAL', '에이전트 프로그램을 확인하지 못했어요.');
  }
}
