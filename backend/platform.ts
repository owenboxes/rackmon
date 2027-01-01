// What differs between operating systems, as small functions that take the platform, so that every branch can be
// tried on any PC (docs/specs/macos.md). Nothing here starts a program or reads a file.
import {homedir} from 'node:os';
import {posix, win32} from 'node:path';

type Env = Record<string, string | undefined>;

/** Where the app keeps its data. */
export function dataFolder(platform: NodeJS.Platform = process.platform, env: Env = process.env, home = homedir()) {
  if (platform === 'win32') return win32.join(env.LOCALAPPDATA ?? win32.join(home, 'AppData', 'Local'), 'agent-world');
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'agent-world');
  return posix.join(env.XDG_DATA_HOME ?? posix.join(home, '.local', 'share'), 'agent-world');
}

/** An app opened from its icon on macOS gets only the system folders as PATH. These are added after it: Homebrew
 * (Apple silicon and Intel), the native installers of Claude Code, Codex, Antigravity, Copilot and OpenCode, and
 * Docker Desktop. No login shell is run, because its environment holds secrets. */
export function withToolPath(path: string | undefined, platform: NodeJS.Platform = process.platform, home = homedir()) {
  if (platform !== 'darwin') return path ?? '';
  const folders = path ? path.split(':').filter(Boolean) : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const added = [posix.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', posix.join(home, '.opencode', 'bin'),
    posix.join(home, '.docker', 'bin'), '/Applications/Docker.app/Contents/Resources/bin'];
  return [...new Set([...folders, ...added])].join(':');
}

/** The folders a program is looked for in. */
export function searchFolders(env: Env = process.env, platform: NodeJS.Platform = process.platform, home = homedir()) {
  const path = platform === 'darwin' ? withToolPath(env.PATH, platform, home) : env.PATH ?? '';
  return path.split(platform === 'win32' ? ';' : ':').filter(Boolean);
}

/** Where the installers of Docker Sandboxes and Ollama put them. A running app does not see what an installer added
 * to PATH, so these are looked in too. */
export function setupFolders(platform: NodeJS.Platform = process.platform, env: Env = process.env, home = homedir()) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? win32.join(home, 'AppData', 'Local');
    return {sandboxes: [win32.join(local, 'DockerSandboxes', 'bin')], ollama: [win32.join(local, 'Programs', 'Ollama')]};
  }
  const brew = platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [];
  return {sandboxes: brew, ollama: brew};
}

/** PATH with the folder at its end, so that it never hides a program found before. */
export function withFolder(path: string | undefined, folder: string, platform: NodeJS.Platform = process.platform) {
  const mark = platform === 'win32' ? ';' : ':', folders = (path ?? '').split(mark).filter(Boolean);
  const plain = (value: string) => platform === 'win32' ? value.replace(/\\$/, '').toLowerCase() : value;
  return folders.some(other => plain(other) === plain(folder)) ? path! : [...folders, folder].join(mark);
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const started = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+[A-Z][a-z]{2} ([A-Z][a-z]{2})\s+(\d{1,2}) (\d\d):(\d\d):(\d\d) (\d{4})\s*$/;

/** `ps -A -o pid=,ppid=,pgid=,state=,lstart=` in the C locale and UTC. start is the second the process began, which
 * tells a reused number apart. A zombie has ended. A line that cannot be read makes the whole list unreadable. */
export function parsePsProcesses(output: string) {
  const lines = output.split('\n').filter(line => line.trim());
  if (!lines.length) throw Error('process list');
  return lines.flatMap(line => {
    const match = started.exec(line), month = match ? months.indexOf(match[5]!) : -1;
    if (!match || month < 0) throw Error('process list');
    const [, pid, parent, group, state, , day, hour, minute, second, year] = match;
    if (state!.startsWith('Z')) return [];
    return [{pid: Number(pid), parent: Number(parent), group: Number(group),
      start: String(Date.UTC(Number(year), month, Number(day), Number(hour), Number(minute), Number(second)) / 1000)}];
  });
}

/** One free text column after the pid, so that spaces in it are no separators. */
function column(output: string) {
  return new Map(output.split('\n').filter(line => line.trim()).map(line => {
    const match = /^\s*(\d+)(?: (.*))?$/.exec(line);
    if (!match) throw Error('process list');
    return [Number(match[1]), (match[2] ?? '').trimEnd()] as const;
  }));
}

/** Joins `ps -o pid=,ppid=,ucomm=`, `pid=,comm=` and `pid=,args=`. comm is argv[0] as the program was started, not
 * the path of its file: only an absolute one is a path. ps writes "(ucomm)" when it may not read the arguments, and
 * "<defunct>" for a zombie. */
export function parsePsRows(base: string, firstArguments: string, allArguments: string) {
  const first = column(firstArguments), all = column(allArguments);
  return base.split('\n').filter(line => line.trim()).flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (!match) throw Error('process list');
    const pid = Number(match[1]), ucomm = match[3]!.trim(), argv0 = first.get(pid), command = all.get(pid);
    if (argv0 === '<defunct>' || command === '<defunct>') return [];
    const hidden = !argv0 || argv0 === `(${ucomm})`;
    // A login shell is started as "-zsh".
    const name = hidden ? ucomm : argv0.slice(argv0.lastIndexOf('/') + 1).replace(/^-/, '') || ucomm;
    return [{pid, parent: Number(match[2]), name, path: !hidden && argv0.startsWith('/') ? argv0 : null,
      command: hidden || !command || command === `(${ucomm})` ? null : command}];
  });
}

/** `sysctl -n kern.bootsessionuuid`: a UUID, or nothing. */
export function bootSessionId(output: string) {
  const id = output.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : '';
}

/** Bytes that can be had, from `vm_stat`; null when not read. */
export function parseVmStat(output: string): number | null {
  const size = /page size of (\d+) bytes/.exec(output)?.[1];
  // Free (printed without the speculative pages), speculative and inactive: estimated as what macOS can hand out.
  const pages = ['free', 'speculative', 'inactive'].map(name => new RegExp(`^Pages ${name}:\\s+(\\d+)\\.`, 'm').exec(output)?.[1]);
  return size && pages.every(Boolean) ? pages.reduce((sum, count) => sum + Number(count), 0) * Number(size) : null;
}
