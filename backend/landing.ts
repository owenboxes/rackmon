// 작업 폴더 분리와 합치기 (app-ui.md 3.1, 3.3의 4).
// 에이전트 폴더를 읽고 커밋을 만드는 git은 앱이 만든 임시 GIT_DIR에서 돈다. 저장소 설정, 필터, 훅, 합치기 드라이버를 읽지 않는다.
// 사용자 저장소에서 도는 git은 훅과 필터를 끈다. 사용자 폴더를 바꾸는 것은 마지막 `merge --ff-only` 하나다.
import {execFile} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rmdir, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, resolve, sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {PRODUCT} from '../shared/product.js';

export type Check = (folder: string) => Promise<{ok: boolean; reason?: string}>;
export type Row = [path: string, mode: string, base64: string];
type Verdict = 'passed' | 'unchecked';
export type LandResult = {settingsChanged?: true} & (
  | {status: Verdict; commit: string; branch: string; files: string[]; already?: true}
  | {status: 'conflict'; files: string[]}
  | {status: 'check-failed'; commit: string; reason: string}
  | {status: 'folder-blocked'; commit: string; files: string[]; check: Verdict; reason: string}
  | {status: 'branch-changed'; branch: string | null; reason: string; commit?: string}
  | {status: 'empty'}
  | {status: 'busy'; reason: string});

type Task = {start: string; folder?: string; ready?: boolean; commit?: string; conflicts?: string[]; parents?: string[]};
type State = {work: string; root: string; branch: string; base: string; line: string; settings: string;
  tasks: Record<string, Task>; checks: string[];
  ready?: {commit: string; onto: string; line: string; check: Verdict};
  landed?: {commit: string; line: string; check: Verdict}};
type Repo = {root: string; common: string; prefix: string; format: string};
type Out = {code: number | null; out: Buffer};
type Options = {input?: Buffer | string; env?: NodeJS.ProcessEnv; timeout?: number; ok?: number[]};
type Git = (args: string[], options?: Options) => Promise<Out>;
type Change = {path: string; oldMode: string; mode: string};

export class LandingError extends Error {}
const fail = (message: string): never => {throw new LandingError(message);};

const LONG = 600000;
const missing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code!);
const stat = (path: string) => lstat(path).catch(error => {if (missing(error)) return undefined; throw error;});
const read = (path: string) => readFile(path).catch(error => {if (missing(error) || error.code === 'EISDIR') return null; throw error;});
const text = (out: Buffer) => out.toString('utf8').trim();
const list = (out: Buffer) => out.toString('utf8').split('\0').filter(Boolean);
const inside = (parent: string, child: string) => (child + sep).toLowerCase().startsWith((parent + sep).toLowerCase());
const id = (value: string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) ? value : fail('작업 이름을 확인하세요.');

function valid(path: string) {
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..' || /[\\:\x00-\x1f]|[. ]$/.test(part) || /^(\.git|git~\d+)$/i.test(part))
      fail('허용되지 않는 경로가 있습니다. .git 안이나 잘못된 파일 이름은 바꿀 수 없습니다.');
  }
  return path;
}

function resolved(content: Buffer | null) {
  if (/^(<{7}|>{7}) /m.test(content?.toString('utf8') ?? '')) fail('충돌 표시가 남아 있습니다. 모두 고친 뒤 다시 모으세요.');
}

function run(cwd: string, env: NodeJS.ProcessEnv, args: string[], {input, timeout = 120000}: Options) {
  return new Promise<Out>(done => {
    const child = execFile('git', args, {cwd, env, windowsHide: true, timeout, maxBuffer: 256 * 2 ** 20, encoding: 'buffer'},
      (error, out) => done({code: !error ? 0 : typeof error.code === 'number' ? error.code : null, out}));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

async function checked(result: Promise<Out>, args: string[], ok = [0]) {
  const value = await result;
  // git의 오류 문장에는 경로가 들어가므로 전달하지 않는다.
  if (value.code === null || !ok.includes(value.code))
    fail(`git ${args.find(arg => /^[a-z]+(-[a-z]+)*$/.test(arg)) ?? ''} 명령에 실패했습니다. 저장소 상태를 확인하세요.`);
  return value;
}

// 링크와 정션은 따라가지 않고 그 자체만 지운다.
async function remove(path: string): Promise<void> {
  const info = await stat(path);
  if (!info) return;
  if (info.isDirectory() && !info.isSymbolicLink()) {
    for (const name of await readdir(path)) await remove(join(path, name));
    await rmdir(path);
    return;
  }
  try {await unlink(path);}
  catch (error) {
    if (info.isSymbolicLink()) await rmdir(path);
    else {await chmod(path, 0o666); await unlink(path);}
  }
}

// path의 상위 폴더(leaf이면 자신도) 가운데 링크가 있는지 본다.
async function linked(root: string, path: string, leaf: boolean) {
  let at = root;
  const parts = path.split('/');
  for (let i = 0; i < parts.length - (leaf ? 0 : 1); i++) {
    at = join(at, parts[i]);
    const info = await stat(at);
    if (!info) return false;
    if (info.isSymbolicLink()) return true;
  }
  return false;
}

function dead(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {process.kill(pid, 0); return false;}
  catch (error) {return (error as NodeJS.ErrnoException).code === 'ESRCH';}
}

// admission.ts와 같은 방식. 소유자 파일을 채운 폴더를 한 번에 공개한다. 기다려도 못 잡으면 undefined.
async function lock(target: string, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  const owner = process.pid + '-' + randomUUID(), staging = target + '.' + owner;
  await mkdir(staging, {recursive: true});
  await writeFile(join(staging, owner), '');
  const ignore = (error: NodeJS.ErrnoException) => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(error.code!)) throw error;
  };
  for (;;) {
    try {
      await rename(staging, target);
      return async () => {
        await unlink(join(target, owner));
        await rmdir(target).catch(ignore);
      };
    } catch (error) {ignore(error as NodeJS.ErrnoException);}
    try {
      const [holder] = await readdir(target);
      if (!holder || dead(Number(holder.split('-')[0]))) {
        if (holder) await unlink(join(target, holder));
        await rmdir(target);
        continue;
      }
    } catch (error) {ignore(error as NodeJS.ErrnoException);}
    if (performance.now() >= deadline) {
      await remove(staging);
      return;
    }
    await delay(25);
  }
}

export class Landing {
  private readonly repo: string;
  private readonly dir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly waitMs: number;
  private readonly project: string;

  // repo: 사용자의 폴더. dir: 저장소 밖의 앱 데이터 폴더.
  constructor({repo, dir, project, env = process.env, waitMs = 1800000}:
    {repo: string; dir: string; project: string; env?: NodeJS.ProcessEnv; waitMs?: number}) {
    this.repo = resolve(repo);
    this.dir = join(resolve(dir), id(project));
    this.project = project;
    this.waitMs = waitMs;
    this.env = Object.fromEntries(Object.entries(env).filter(([key]) =>
      !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|NAMESPACE|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|EXTERNAL_DIFF)$/i.test(key)));
    this.env.GIT_OPTIONAL_LOCKS = '0';
  }

  // 사용자 저장소의 읽기 명령.
  private user(args: string[], options: Options = {}, cwd = this.repo) {
    return checked(run(cwd, this.env, ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'core.longpaths=true', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.safecrlf=false',
      '-c', 'submodule.recurse=false', ...args], options), args, options.ok);
  }

  // 파일이나 ref를 바꿀 수 있는 명령. 설정에 있는 필터와 설정 훅까지 끈다.
  private async guarded(args: string[], options: Options = {}) {
    const names = list((await this.user(['config', '--name-only', '-z', '--get-regexp', '^(filter|hook)\\.'], {ok: [0, 1]})).out);
    const off = new Set<string>();
    for (const key of names) {
      const [section] = key.split('.'), end = key.lastIndexOf('.');
      if (end <= section.length) continue;
      const name = key.slice(0, end);
      if (name.includes('=')) fail('저장소 설정의 필터나 훅 이름을 확인하세요.');
      if (section === 'hook') off.add(name + '.enabled=false');
      else for (const value of ['clean=', 'smudge=', 'process=', 'required=false']) off.add(name + '.' + value);
    }
    return this.user([...[...off].flatMap(value => ['-c', value]), ...args], options);
  }

  private async info(): Promise<Repo> {
    const asked = await this.user(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], {ok: [0, 128]});
    if (asked.code) fail('git 저장소가 아닙니다.');
    const [root, common] = text(asked.out).split('\n');
    const prefix = text((await this.user(['rev-parse', '--show-prefix'])).out);
    const format = text((await this.user(['rev-parse', '--show-object-format'])).out);
    const apart = '작업 폴더는 프로젝트 폴더 밖에 두어야 합니다.';
    if (inside(resolve(root), this.dir) || inside(resolve(common), this.dir)) fail(apart);
    await mkdir(this.dir, {recursive: true, mode: 0o700});
    const [dir, top, git] = await Promise.all([this.dir, root, common].map(path => realpath(path)));
    if (inside(top, dir) || inside(git, dir)) fail(apart);
    return {root: top, common: git, prefix, format};
  }

  private async hold<T>(repo: Repo, name: 'land' | 'state', waitMs: number, work: () => Promise<T>, busy?: () => T) {
    const unlock = await lock(join(repo.common, 'agent-world-' + name + '.lock'), waitMs);
    if (!unlock) return busy ? busy() : fail('다른 작업이 저장소를 사용 중입니다. 잠시 뒤 다시 시도하세요.');
    try {return await work();}
    finally {await unlock();}
  }

  private file(work: string) {return join(this.dir, 'work-' + id(work) + '.json');}

  private async load(work: string, repo: Repo): Promise<State> {
    const saved = await read(this.file(work));
    if (!saved) fail('작업 기록이 없습니다.');
    let state: State;
    try {state = JSON.parse(saved!.toString('utf8'));}
    catch {return fail('작업 기록을 읽지 못했습니다.');}
    if (state.work !== work) fail('대소문자만 다른 작업 이름이 있습니다.');
    if (state.root !== repo.root) fail('프로젝트의 저장소 위치가 작업을 시작할 때와 다릅니다.');
    return state;
  }

  private async save(state: State) {
    const file = this.file(state.work), temp = file + '.' + randomUUID();
    await writeFile(temp, JSON.stringify(state), {mode: 0o600, flush: true});
    await rename(temp, file);
  }

  private update(repo: Repo, work: string, change: (state: State) => void) {
    return this.hold(repo, 'state', LONG, async () => {
      const state = await this.load(work, repo);
      change(state);
      await this.save(state);
    });
  }

  private ref(work: string, name = '') {return `refs/agent-world/${this.project}/${work}/${name}`;}

  private async keep(work: string, name: string, commit: string) {
    await this.guarded(['update-ref', this.ref(work, name), commit]);
  }

  private async identity() {
    const get = async (key: string, variable: string) =>
      this.env[variable] || text((await this.user(['config', '--get', key], {ok: [0, 1]})).out);
    const name = await get('user.name', 'GIT_AUTHOR_NAME'), email = await get('user.email', 'GIT_AUTHOR_EMAIL');
    if (!name || !email) fail('git 사용자 이름과 이메일이 없습니다. git config에 user.name과 user.email을 설정하세요.');
    return {GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email};
  }

  // 공유 설정과 훅이 작업 중에 바뀌었는지 알리기 위한 지문.
  private async settings(repo: Repo) {
    const hash = createHash('sha256').update(await read(join(repo.common, 'config')) ?? '');
    const hooks = join(repo.common, 'hooks');
    for (const name of (await readdir(hooks).catch(() => [] as string[])).sort())
      hash.update('\0' + name + '\0').update(await read(join(hooks, name)) ?? '');
    return hash.digest('hex');
  }

  // 저장소 설정을 읽지 않는 임시 GIT_DIR. 객체만 사용자 저장소의 것을 쓴다.
  private async shadow<T>(repo: Repo, folder: string | undefined, work: (git: Git, index: string) => Promise<T>) {
    const values = new Map<string, string>();
    const found = await this.user(['config', '-z', '--get-regexp',
      '^core\\.(autocrlf|eol|filemode|symlinks|ignorecase|precomposeunicode|excludesfile|attributesfile)$'], {ok: [0, 1]});
    for (const entry of list(found.out)) {
      const at = entry.indexOf('\n');
      values.set(entry.slice(0, at < 0 ? undefined : at), at < 0 ? 'true' : entry.slice(at + 1));
    }
    const home = this.env.HOME || this.env.USERPROFILE || homedir();
    if (!values.has('core.excludesfile'))
      values.set('core.excludesfile', join(this.env.XDG_CONFIG_HOME || join(home, '.config'), 'git', 'ignore'));
    for (const [key, value] of values) if (value.startsWith('~/')) values.set(key, join(home, value.slice(2)));
    const settings = [...values].map(([key, value]) => key + '=' + value).concat('core.hooksPath=/dev/null',
      'core.fsmonitor=false', 'core.safecrlf=false', 'core.longpaths=true', 'core.protectNTFS=true', 'merge.conflictStyle=merge');

    await mkdir(join(this.dir, 'tmp'), {recursive: true});
    const gitDir = await mkdtemp(join(this.dir, 'tmp', 'g-'));
    try {
      for (const name of ['objects', 'refs', 'info', 'empty']) await mkdir(join(gitDir, name));
      await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/none\n');
      await writeFile(join(gitDir, 'config'), repo.format === 'sha1' ? '[core]\n\trepositoryformatversion = 0\n\tbare = false\n'
        : `[core]\n\trepositoryformatversion = 1\n\tbare = false\n[extensions]\n\tobjectformat = ${repo.format}\n`);
      for (const name of ['info/exclude', 'info/attributes', 'shallow'])
        await copyFile(join(repo.common, name), join(gitDir, name)).catch(error => {if (!missing(error)) throw error;});
      const tree = folder ?? join(gitDir, 'empty'), index = join(gitDir, 'index');
      const base: NodeJS.ProcessEnv = {PATH: this.env.PATH ?? this.env.Path, SystemRoot: this.env.SystemRoot, TEMP: this.env.TEMP,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ATTR_NOSYSTEM: '1',
        GIT_OPTIONAL_LOCKS: '0', GIT_DIR: gitDir, GIT_WORK_TREE: tree, GIT_INDEX_FILE: index,
        GIT_OBJECT_DIRECTORY: join(repo.common, 'objects')};
      return await work((args, options = {}) => checked(run(tree, {...base, ...options.env},
        ['--no-replace-objects', ...settings.flatMap(value => ['-c', value]), ...args], options), args, options.ok), index);
    } finally {await remove(gitDir);}
  }

  private async ancestor(a: string, b: string) {
    return !(await this.user(['merge-base', '--is-ancestor', a, b], {ok: [0, 1]})).code;
  }

  private async tip(branch: string) {
    return text((await this.user(['rev-parse', '--verify', '-q', branch + '^{commit}'], {ok: [0, 1]})).out) || undefined;
  }

  private async current() {
    return text((await this.user(['symbolic-ref', '-q', 'HEAD'], {ok: [0, 1]})).out) || null;
  }

  private async commit(git: Git, tree: string, parents: string[], message: string) {
    const env = await this.identity();
    return text((await git(['commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', message], {env})).out);
  }

  private async merged(git: Git, ours: string, theirs: string) {
    const result = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs], {ok: [0, 1], timeout: LONG});
    const [tree, ...files] = list(result.out);
    return {tree, conflicts: result.code ? [...new Set(files)] : []};
  }

  private async changes(git: Git, from: string, to: string): Promise<Change[]> {
    const parts = list((await git(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', from, to])).out);
    const rows: Change[] = [];
    for (let i = 0; i < parts.length; i += 2) {
      const [oldMode, mode] = parts[i].slice(1).split(' ');
      rows.push({path: parts[i + 1], oldMode, mode});
    }
    return rows;
  }

  // 새 커밋에 넣어도 되는 변경인지 본다.
  private async vet(git: Git, start: string, tree: string) {
    const rows = await this.changes(git, start, tree);
    for (const {path, oldMode, mode} of rows) {
      valid(path);
      if (mode === '160000' || oldMode === '160000') fail('하위 저장소(서브모듈)는 바꿀 수 없습니다.');
      if (mode === '120000') fail('링크 파일은 반영할 수 없습니다.');
    }
    const files = rows.map(row => row.path);
    if (!files.length) return files;
    await git(['read-tree', tree]);
    const attrs = (await git(['check-attr', '--cached', '-z', '--stdin', 'filter'], {input: files.join('\0') + '\0'}))
      .out.toString('utf8').split('\0');
    for (let i = 2; i < attrs.length; i += 3) {
      if (attrs[i] !== 'unspecified' && attrs[i] !== 'unset') fail('git 필터(LFS 등)를 쓰는 파일은 바꿀 수 없습니다.');
    }
    return files;
  }

  private newFolder() {return join(this.dir, 'w', randomBytes(6).toString('hex'));}

  // 분리된 작업 폴더. 파일은 임시 GIT_DIR에서 꺼내므로 필터와 훅이 돌지 않는다.
  private async checkout(repo: Repo, path: string, commit: string) {
    await mkdir(dirname(path), {recursive: true});
    await this.guarded(['worktree', 'add', '--detach', '--no-checkout', path, commit], {timeout: LONG});
    const own = text((await this.user(['rev-parse', '--absolute-git-dir'], {}, path)).out);
    await this.shadow(repo, path, async git => {
      const env = {GIT_INDEX_FILE: join(own, 'index')};
      await git(['read-tree', commit], {env});
      await git(['checkout-index', '-u', '-a', '-f'], {env, timeout: LONG});
    });
  }

  private async drop(path: string) {
    if (!inside(join(this.dir, 'w'), path)) fail('앱이 만든 작업 폴더가 아닙니다.');
    await remove(path);
    // 폴더를 먼저 지웠으므로 git은 이 폴더의 등록 정보만 지운다. prune은 남의 것도 지우므로 쓰지 않는다.
    await this.guarded(['worktree', 'remove', '--force', '--force', path], {ok: [0, 128]});
  }

  // 작업의 시작점을 기록하고 줄기를 만든다. 다시 부르면 기록을 돌려준다.
  async open(work: string) {
    const repo = await this.info();
    return this.hold(repo, 'state', LONG, async () => {
      await this.identity();
      const unsaved = !!(await this.guarded(['status', '--porcelain', '-z'])).out.length;
      let state: State;
      if (await stat(this.file(work))) state = await this.load(work, repo);
      else {
        const branch = await this.current();
        if (!branch?.startsWith('refs/heads/')) fail('브랜치를 선택한 뒤 작업을 시작하세요.');
        const base = await this.tip(branch!);
        if (!base) fail('저장소에 첫 커밋이 필요합니다.');
        if ((await this.user(['for-each-ref', this.ref(work)])).out.length) fail('같은 이름의 작업 ref가 이미 있습니다.');
        state = {work, root: repo.root, branch: branch!, base: base!, line: base!, settings: await this.settings(repo), tasks: {}, checks: []};
        await this.save(state);
      }
      await this.keep(work, 'line', state.line);
      return {base: state.base, line: state.line, branch: state.branch.slice(11), unsaved};
    });
  }

  private task(state: State, task: string) {
    id(task);
    if (Object.keys(state.tasks).some(key => key !== task && key.toLowerCase() === task.toLowerCase()))
      fail('대소문자만 다른 과제 이름이 있습니다.');
    return Object.hasOwn(state.tasks, task) ? state.tasks[task] : undefined;
  }

  // latest: 사용자 브랜치의 최신 상태를 합친 곳에서 시작한다. 글자 충돌은 표시를 남겨 에이전트가 고치게 한다.
  async folder(work: string, task: string, {latest = false} = {}) {
    const repo = await this.info();
    return this.hold(repo, 'state', LONG, async () => {
      const state = await this.load(work, repo);
      let entry = this.task(state, task);
      if (!entry?.ready || !entry.folder || !await stat(entry.folder)) {
        if (entry?.folder) await this.drop(entry.folder);
        let start = state.line, conflicts: string[] = [], parents: string[] | undefined;
        if (latest) {
          const tip = await this.tip(state.branch) ?? fail('기록한 브랜치가 없습니다.');
          if (await this.ancestor(state.line, tip)) start = tip;
          else if (!await this.ancestor(tip, state.line)) await this.shadow(repo, undefined, async git => {
            const result = await this.merged(git, state.line, tip);
            for (const path of result.conflicts) {
              const blob = await git(['cat-file', 'blob', result.tree + ':' + path], {ok: [0, 128]});
              if (blob.code || !/^<{7} /m.test(blob.out.toString('utf8')))
                fail('자동으로 고칠 수 없는 충돌입니다. 지워지거나 글이 아닌 파일이 겹칩니다.');
            }
            conflicts = result.conflicts;
            if (conflicts.length) parents = [state.line, tip];
            start = await this.commit(git, result.tree, [state.line, tip], `${PRODUCT}: ${work} 최신 상태`);
          });
        }
        entry = state.tasks[task] = {start, folder: this.newFolder(), ready: false, conflicts, parents};
        await this.save(state);
        await this.keep(work, 'task/' + task, start);
        await this.checkout(repo, entry.folder!, start);
        entry.ready = true;
        await this.save(state);
      }
      return {path: entry.folder!, cwd: join(entry.folder!, repo.prefix), base: entry.start, conflicts: entry.conflicts ?? []};
    });
  }

  // 폴더에서 바뀐 모든 것을 커밋 하나로 만든다. 폴더의 HEAD, index, .git은 믿지 않는다.
  async collect(work: string, task: string) {
    const repo = await this.info();
    return this.hold(repo, 'state', LONG, async () => {
      const state = await this.load(work, repo), entry = this.task(state, task);
      const folder = entry?.folder;
      const info = folder ? await stat(folder) : undefined;
      if (!entry?.ready || !info?.isDirectory() || info.isSymbolicLink()) return fail('과제의 작업 폴더가 없습니다.');
      return this.shadow(repo, folder, async git => {
        const modes = new Map(list((await git(['ls-tree', '-r', '-z', entry.start])).out)
          .map(line => [line.slice(line.indexOf('\t') + 1), line.slice(0, 6)]));
        for (const [path, mode] of modes) {
          if (mode === '160000' && (await readdir(join(folder!, path)).catch(() => [])).length)
            fail('하위 저장소(서브모듈) 안의 변경은 반영할 수 없습니다.');
        }
        await git(['read-tree', entry.start]);
        // git add는 정션 너머까지 읽으므로 객체를 만들기 전에 목록으로 먼저 거른다.
        for (const path of list((await git(['ls-files', '-z', '--others', '--modified', '--deleted', '--exclude-standard'])).out)) {
          if (path.endsWith('/')) fail('작업 폴더 안에 새 git 저장소가 있습니다.');
          if (await linked(folder!, path, modes.get(path) !== '120000')) fail('작업 폴더에 링크나 정션이 있어 반영하지 않았습니다.');
        }
        await git(['add', '-A'], {timeout: LONG});
        const tree = text((await git(['write-tree'])).out);
        for (const path of entry.conflicts ?? []) resolved(await read(join(folder!, path)));
        return this.record(git, state, task, entry, tree);
      });
    });
  }

  private async record(git: Git, state: State, task: string, entry: Task, tree: string) {
    const files = await this.vet(git, entry.start, tree);
    const changed = files.length || entry.parents;
    entry.commit = changed ? await this.commit(git, tree, entry.parents ?? [entry.start], `${PRODUCT}: ${state.work} 과제 ${task}`) : undefined;
    await this.keep(state.work, 'task/' + task, entry.commit ?? entry.start);
    await this.save(state);
    return {commit: entry.commit ?? null, files};
  }

  // 컨테이너 결과. rows는 sandbox-files의 변경분과 같은 [경로, 방식, base64]이고 base는 컨테이너가 시작한 커밋이다.
  async addPatch(work: string, task: string, base: string, rows: Row[]) {
    const repo = await this.info();
    return this.hold(repo, 'state', LONG, async () => {
      const state = await this.load(work, repo);
      const found = this.task(state, task), prepared = found?.folder ? found : undefined;
      // folder()로 만든 과제는 그 시작점만 받는다. latest의 시작점은 아직 줄기에 없다.
      if (prepared) {
        if (!prepared.ready || base !== prepared.start) fail('과제를 시작한 커밋과 다릅니다.');
      } else if (!/^[0-9a-f]{40,64}$/.test(base) || !await this.ancestor(base, state.line)) fail('기준 커밋을 확인하세요.');
      return this.shadow(repo, undefined, async git => {
        await git(['read-tree', base]);
        const index: string[] = [];
        for (const [path, mode, body] of rows) {
          valid(path);
          if (!['100644', '100755', '0'].includes(mode)) fail('지원하지 않는 파일 방식입니다.');
          const bytes = Buffer.from(body, 'base64');
          if (bytes.toString('base64') !== body) fail('파일 형식이 잘못됐습니다.');
          const oid = mode === '0' ? '0'.repeat(base.length)
            : text((await git(['hash-object', '-w', '--no-filters', '--stdin'], {input: bytes})).out);
          index.push(`${mode} ${oid}\t${path}\0`);
        }
        await git(['update-index', '-z', '--index-info'], {input: index.join('')});
        const tree = text((await git(['write-tree'])).out);
        const entry: Task = prepared ?? (state.tasks[task] = {start: base});
        for (const path of entry.conflicts ?? []) {
          const blob = await git(['cat-file', 'blob', tree + ':' + path], {ok: [0, 128]});
          if (!blob.code) resolved(blob.out);
        }
        return this.record(git, state, task, entry, tree);
      });
    });
  }

  // 과제를 작업의 줄기에 합친다.
  async mergeTask(work: string, task: string): Promise<{status: 'merged' | 'empty'; line: string} | {status: 'conflict'; files: string[]}> {
    const repo = await this.info();
    return this.hold(repo, 'state', LONG, async () => {
      const state = await this.load(work, repo), commit = this.task(state, task)?.commit;
      if (!commit) return {status: 'empty' as const, line: state.line};
      if (!await this.ancestor(commit, state.line)) {
        if (await this.ancestor(state.line, commit)) state.line = commit;
        else {
          const conflicts = await this.shadow(repo, undefined, async git => {
            const result = await this.merged(git, state.line, commit);
            if (!result.conflicts.length)
              state.line = await this.commit(git, result.tree, [state.line, commit], `${PRODUCT}: ${work} 과제 ${task} 합치기`);
            return result.conflicts;
          });
          if (conflicts.length) return {status: 'conflict' as const, files: conflicts};
        }
        await this.save(state);
      }
      await this.keep(work, 'line', state.line);
      return {status: 'merged' as const, line: state.line};
    });
  }

  // 충돌로 끝났는지, 꺼진 뒤 다시 켠 경우까지 커밋 관계로 판단한다.
  private async landedAs(state: State, tip: string | undefined) {
    if (state.line === state.base) return;
    if (state.landed?.line === state.line) return state.landed;
    if (!tip) return;
    const ready = state.ready?.line === state.line ? state.ready : undefined;
    if (ready && (await this.ancestor(ready.commit, tip) ||
        list((await this.user(['log', '-g', '-z', '--format=%H', state.branch, '--'], {ok: [0, 128]})).out).includes(ready.commit)))
      return {commit: ready.commit, line: state.line, check: ready.check};
    if (await this.ancestor(state.line, tip)) return {commit: state.line, line: state.line, check: 'unchecked' as const};
  }

  async status(work: string) {
    const repo = await this.info();
    const state = await this.load(work, repo);
    const landed = await this.landedAs(state, await this.tip(state.branch));
    return {base: state.base, line: state.line, branch: state.branch.slice(11),
      landed: landed ? {commit: landed.commit, check: landed.check} : null,
      waiting: !landed && state.ready?.line === state.line ? state.ready.commit : null};
  }

  // 작업의 줄기를 사용자의 브랜치에 합친다. 저장소마다 한 번에 하나만 한다.
  async land(work: string, check?: Check): Promise<LandResult> {
    const repo = await this.info();
    await this.load(work, repo);
    return this.hold<LandResult>(repo, 'land', this.waitMs, async () => {
      const result = await this.landLocked(repo, work, check);
      const state = await this.load(work, repo);
      return await this.settings(repo) === state.settings ? result : {...result, settingsChanged: true};
    }, () => ({status: 'busy', reason: '다른 작업을 합치는 중입니다.'}));
  }

  private async landLocked(repo: Repo, work: string, check?: Check): Promise<LandResult> {
    let state = await this.load(work, repo);
    const branch = state.branch.slice(11);
    const switched = async (commit?: string) => ({status: 'branch-changed' as const, commit,
      branch: (await this.current())?.replace('refs/heads/', '') ?? null,
      reason: `작업을 시작한 브랜치(${branch})가 선택되어 있지 않아 합치지 않았습니다.`});
    const done = async (value: NonNullable<State['landed']>, files: string[], already?: true): Promise<LandResult> => {
      await this.update(repo, work, next => {next.landed = value;});
      return {status: value.check, commit: value.commit, branch, files, already};
    };

    if (state.line === state.base) return {status: 'empty'};
    for (let attempt = 0; attempt < 3; attempt++) {
      state = await this.load(work, repo);
      const line = state.line;
      const earlier = await this.landedAs(state, await this.tip(state.branch));
      if (earlier) return done(earlier, [], true);
      if (await this.current() !== state.branch) return switched();
      const onto = await this.tip(state.branch);
      if (!onto || !await this.ancestor(state.base, onto))
        return {status: 'branch-changed', branch, reason: `브랜치(${branch})의 이전 기록이 바뀌어 합치지 않았습니다.`};

      let ready = state.ready;
      if (!ready || ready.line !== line || ready.onto !== onto || (check && ready.check !== 'passed')) {
        const built = await this.shadow(repo, undefined, async git => {
          if (await this.ancestor(onto, line)) return {commit: line, conflicts: []};
          const result = await this.merged(git, onto, line);
          return result.conflicts.length ? {commit: '', conflicts: result.conflicts}
            : {commit: await this.commit(git, result.tree, [onto, line], `${PRODUCT}: 작업 ${work} 반영`), conflicts: []};
        });
        if (built.conflicts.length) return {status: 'conflict', files: built.conflicts};
        const next = ready = {commit: built.commit, onto, line, check: 'unchecked' as Verdict};
        await this.keep(work, 'ready', next.commit);
        await this.update(repo, work, value => {value.ready = next;});
        if (check) {
          const reason = await this.verify(repo, work, next.commit, check);
          if (reason !== undefined) {
            await this.update(repo, work, value => {delete value.ready;});
            return {status: 'check-failed', commit: next.commit, reason};
          }
          next.check = 'passed';
          await this.update(repo, work, value => {value.ready = next;});
        }
      }

      if (await this.current() !== state.branch) return switched(ready.commit);
      if (await this.tip(state.branch) !== onto) continue;
      const moved = await this.forward(repo, state.branch, onto, ready.commit);
      if (moved.ok) return done({commit: ready.commit, line, check: ready.check}, moved.files);
      // 반영한 뒤에 사용자가 커밋했거나 브랜치를 바꿨거나, 결과를 받지 못한 경우.
      const after = await this.landedAs(await this.load(work, repo), await this.tip(state.branch));
      if (after) return done(after, moved.files, true);
      if (await this.tip(state.branch) !== onto) continue;
      // 확인한 직후에 사용자가 브랜치를 바꾸면 다른 브랜치가 앞으로 갈 수 있다. 숨기지 않고 알린다.
      if (moved.ran && await this.tip('HEAD') === ready.commit)
        return {...await switched(ready.commit), reason: '합치는 순간 브랜치가 바뀌어 다른 브랜치에 반영됐습니다. git 기록을 확인하세요.'};
      return {status: 'folder-blocked', commit: ready.commit, files: moved.files, check: ready.check, reason: moved.reason};
    }
    return {status: 'branch-changed', branch, reason: '브랜치가 계속 바뀌어 합치지 못했습니다. 잠시 뒤 다시 시도하세요.'};
  }

  // 검사 실패 이유. 통과하면 undefined.
  private async verify(repo: Repo, work: string, commit: string, check: Check) {
    const path = this.newFolder();
    await this.update(repo, work, state => {state.checks.push(path);});
    try {
      await this.checkout(repo, path, commit);
      try {
        const result = await check(join(path, repo.prefix));
        return result.ok === true ? undefined : String(result.reason || '검사에 실패했습니다.').slice(0, 4000);
      } catch {
        return '검사를 실행하지 못했습니다.';
      }
    } finally {
      // 검사가 남긴 프로세스가 파일을 잡고 있으면 cleanup이 나중에 지운다.
      await this.drop(path).then(() => this.update(repo, work, state => {state.checks = state.checks.filter(item => item !== path);}))
        .catch(() => {});
    }
  }

  // 사용자의 폴더를 commit까지 앞으로 옮긴다. 겹치면 건드리지 않고, git이 중간에 실패하면 되돌린다.
  private async forward(repo: Repo, branch: string, onto: string, commit: string) {
    return this.shadow(repo, undefined, async git => {
      const changes = await this.changes(git, onto, commit);
      const files = changes.map(change => change.path);
      const dirty = new Set(list((await this.guarded(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=no'])).out)
        .map(line => line.slice(3).toLowerCase()));
      const deleted = new Set(changes.filter(change => change.mode === '000000').map(change => change.path.toLowerCase()));
      const blocked: string[] = [];
      for (const {path, oldMode} of changes) {
        const added = oldMode === '000000' && !deleted.has(path.toLowerCase());
        // 폴더가 파일로 바뀌는 경우의 안쪽 파일은 git이 확인한다.
        const replaced = [...deleted].some(item => item.startsWith(path.toLowerCase() + '/'));
        if (dirty.has(path.toLowerCase()) || await linked(repo.root, path, false) || (added && !replaced && await stat(join(repo.root, path))))
          blocked.push(path);
      }
      if (blocked.length) return {ok: false, ran: false, files: blocked,
        reason: '고치고 있는 파일과 겹쳐 합치지 않았습니다. 저장하고 정리한 뒤 다시 합치세요.'};

      const before = new Map<string, Buffer | null>();
      for (const path of files) before.set(path, await read(join(repo.root, path)));
      const merge = await this.guarded(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--no-squash', '--no-stat',
        '--no-verify-signatures', '-q', commit], {timeout: LONG, ok: [0, 1, 2, 128]}).catch(() => ({code: null}));
      const here = await this.current() === branch;
      if (merge.code === 0 && here && await this.tip(branch) === commit) return {ok: true, ran: true, files, reason: ''};
      // 브랜치가 바뀌었으면 폴더의 내용을 되돌리지 않는다.
      if (!here || await this.tip(branch) !== onto) return {ok: false, ran: true, files,
        reason: '합치는 동안 브랜치가 바뀌었습니다. git 상태를 확인하세요.'};

      // 잠긴 파일이 있으면 git은 일부만 쓰고 실패한다. 새 내용이 된 파일만 원래대로 돌린다.
      const left: string[] = [];
      for (const {path, oldMode} of changes) {
        const target = join(repo.root, path), old = before.get(path)!;
        try {
          const now = await read(target);
          if (now === null ? old === null : old !== null && now.equals(old)) continue;
          if (now !== null) {
            // 줄바꿈 속성까지 적용해 꺼낸 새 내용. 임시 GIT_DIR이라 저장소의 필터는 돌지 않는다.
            const written = await git(['cat-file', '--filters', commit + ':' + path], {env: {GIT_ATTR_SOURCE: commit}, ok: [0, 128]});
            if (written.code || !written.out.equals(now)) {
              left.push(path);
              continue;
            }
          }
          if (old === null) {
            await unlink(target);
            for (let parent = dirname(target); parent !== repo.root && !(await readdir(parent)).length; parent = dirname(parent))
              await rmdir(parent);
          } else {
            await mkdir(dirname(target), {recursive: true});
            await writeFile(target, old, {mode: oldMode === '100755' ? 0o755 : 0o644});
          }
        } catch {left.push(path);}
      }
      return {ok: false, ran: true, files: left.length ? left : files, reason: left.length
        ? '합치지 못했고 일부 파일이 바뀐 채 남았습니다. 표시한 파일을 확인하세요.'
        : '다른 프로그램이 파일이나 git을 사용 중이라 합치지 못했습니다. 닫은 뒤 다시 합치세요.'};
    });
  }

  // 작업이나 과제의 폴더와 ref를 지운다. 이미 합친 커밋은 남는다.
  async discard(work: string, task?: string) {
    const repo = await this.info();
    await this.hold(repo, 'land', this.waitMs, () => this.hold(repo, 'state', LONG, async () => {
      const state = await this.load(work, repo);
      const names = task === undefined ? Object.keys(state.tasks) : this.task(state, task) ? [task] : [];
      for (const path of [...names.map(name => state.tasks[name].folder), ...task === undefined ? state.checks : []])
        if (path) await this.drop(path);
      const refs = task === undefined
        ? text((await this.user(['for-each-ref', '--format=%(refname)', this.ref(work)])).out).split('\n').filter(Boolean)
        : names.map(name => this.ref(work, 'task/' + name));
      for (const ref of refs) await this.guarded(['update-ref', '-d', ref]);
      if (task === undefined) await unlink(this.file(work));
      else {
        for (const name of names) delete state.tasks[name];
        await this.save(state);
      }
    }));
  }

  // 남은 검사 폴더와, 사용자 브랜치까지 반영된 과제의 폴더를 지운다.
  async cleanup() {
    const repo = await this.info();
    await this.hold(repo, 'land', this.waitMs, () => this.hold(repo, 'state', LONG, async () => {
      for (const name of await readdir(this.dir)) {
        const match = name.match(/^work-(.+)\.json$/);
        if (!match) continue;
        const state = await this.load(match[1], repo);
        for (const path of [...state.checks]) {
          await this.drop(path);
          state.checks = state.checks.filter(item => item !== path);
        }
        for (const entry of Object.values(state.tasks)) {
          if (state.landed && entry.folder && entry.commit && await this.ancestor(entry.commit, state.landed.line)) {
            await this.drop(entry.folder);
            delete entry.folder;
            entry.ready = false;
          }
        }
        await this.save(state);
      }
      await remove(join(this.dir, 'tmp'));
    }));
  }
}
