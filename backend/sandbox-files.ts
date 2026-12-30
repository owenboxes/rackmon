import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import type {Admission} from './admission.js';
import type {Sandbox} from './sandbox.js';

type Runner = Pick<Sandbox, 'exec'>;
type Row = [string, string, string];
type Files = Map<string, [mode: string, body: string]>;
const limit = 8 * 2 ** 20;
const tailBytes = 8192;
const root = '/tmp/aw';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const decode = (bytes: Buffer) => new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);

function valid(path: string) {
  if (path.length > 4096 || path.split('/').length > 128) throw new Error('경로가 너무 깁니다.');
  for (const part of path.split('/')) {
    if (!part || /[\\:*?"<>|\x00-\x1f\x7f\p{Cs}]|[. ]$/u.test(part) ||
        /^\.git$|~[0-9]+(?:\.|$)|^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part)) {
      throw new Error('허용되지 않는 경로 또는 파일 이름입니다.');
    }
  }
}

// 기존 경로도 남겨 두어 삭제와 추가로 위장한 대소문자 변경을 막는다.
function paths() {
  const seen = new Map<string, string>();
  return (path: string) => {
    valid(path);
    let prefix = '';
    for (const part of path.split('/')) {
      prefix += (prefix ? '/' : '') + part;
      const key = prefix.normalize('NFC').toLowerCase().toUpperCase();
      const value = prefix + (prefix === path ? '' : '/');
      if (seen.has(key) && seen.get(key) !== value) throw new Error('기존 경로와 충돌합니다.');
      seen.set(key, value);
    }
  };
}

function git(dir: string, args: string[], input?: string) {
  const result = spawnSync('git', ['--no-replace-objects', '--no-lazy-fetch', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false', ...args], {
    cwd: dir, windowsHide: true, input, maxBuffer: 128 * 2 ** 20,
    env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_OPTIONAL_LOCKS: '0'},
  });
  if (result.status !== 0) throw new Error('기준 저장소를 읽지 못했습니다.');
  return result.stdout;
}

// PC에서는 작업 폴더 변환이나 diff를 거치지 않고 객체만 읽는다.
function snapshot(dir: string, base: string) {
  if (!/^[0-9a-f]{40}$/.test(base) || decode(git(dir, ['cat-file', '-t', base])).trim() !== 'commit') {
    throw new Error('기준 커밋을 확인하세요.');
  }
  const tree = decode(git(dir, ['rev-parse', base + '^{tree}'])).trim();
  const entries = decode(git(dir, ['ls-tree', '-rz', base])).split('\0').slice(0, -1);
  const register = paths();
  const index = new Map<string, string>();
  const ids = entries.map(entry => {
    const match = entry.match(/^(100644|100755) blob ([a-f0-9]{40})\t([\s\S]+)$/);
    if (!match) throw new Error('기준 커밋에 링크 또는 지원하지 않는 파일이 있습니다.');
    register(match[3]);
    index.set(match[3], match[1] + ' ' + match[2] + ' 0');
    return match[2];
  });
  const data = git(dir, ['cat-file', '--batch'], ids.map(id => id + '\n').join(''));
  let offset = 0;
  const rows: Row[] = Array.from(index, ([path, entry]) => {
    const end = data.indexOf(10, offset);
    const [id, type, size] = data.toString('ascii', offset, end).split(' ');
    offset = end + 1;
    const bytes = data.subarray(offset, offset + Number(size));
    offset += bytes.length + 1;
    if (type !== 'blob' || !entry.includes(id) || bytes.length !== Number(size)) throw new Error('파일을 읽지 못했습니다.');
    return [path, entry.slice(0, 6), bytes.toString('base64')];
  });
  const author = 'sandbox <sandbox> 1000000000 +0000';
  const commit = 'tree ' + tree + '\nauthor ' + author + '\ncommitter ' + author + '\n\n' + base + '\n';
  const head = createHash('sha1').update('commit ' + commit.length + '\0' + commit).digest('hex');
  return {rows, index, tree, commit, head};
}

// Applied patches and the one under judgement follow the same rules; only the latter is limited to owns.
function readPatch(bytes: Buffer, base: string, files: Files, owns?: string[]): Row[] {
  if (bytes.length > limit) throw new Error('변경분 크기가 한도를 넘었습니다.');
  let patch;
  try {
    patch = JSON.parse(decode(bytes));
  } catch {
    throw new Error('변경분 형식을 읽을 수 없습니다.');
  }
  if (!Array.isArray(patch) || patch[0] !== base) throw new Error('기준 커밋이 다릅니다.');
  if (patch.length > 10001) throw new Error('변경분의 파일 수가 한도를 넘었습니다.');
  const register = paths();
  const seen = new Set<string>();
  for (const path of files.keys()) register(path);
  return patch.slice(1).map((row, i) => {
    try {
      if (!Array.isArray(row) || row.length !== 3 || !row.every(value => typeof value === 'string')) {
        throw new Error('변경분 형식이 잘못됐습니다.');
      }
      const [path, mode, body] = row;
      register(path);
      if (seen.has(path)) throw new Error('경로가 중복됩니다.');
      seen.add(path);
      if (owns && !owns.some(owner => path === owner || path.startsWith(owner + '/'))) {
        throw new Error('담당 범위를 벗어난 경로입니다.');
      }
      const old = files.get(path);
      if (mode === 'large') throw new Error('파일 크기가 한도를 넘었습니다.');
      if (mode === '0') {
        if (!old || body) throw new Error('삭제 형식이 잘못됐습니다.');
      } else if (mode !== (old?.[0] ?? '100644')) {
        throw new Error('링크, 하위 저장소 또는 권한 변경은 허용되지 않습니다.');
      }
      if (Buffer.from(body, 'base64').toString('base64') !== body) throw new Error('파일 형식이 잘못됐습니다.');
      return [path, mode, body];
    } catch (error) {
      throw new Error('변경분 ' + (i + 1) + '번째 항목에서 ' + (error as Error).message);
    }
  });
}

// The files a task sees: the base commit with the already applied patches laid over it, oldest first.
function layer(base: string, start: Files, applied: Buffer[]) {
  const files: Files = new Map(start), rows: Row[] = [];
  for (const patch of applied) for (const row of readPatch(patch, base, files)) {
    const [path, mode, body] = row;
    if (mode === '0') files.delete(path);
    else files.set(path, [mode, body]);
    rows.push(row);
  }
  return {files, rows};
}

// Hunks of two byte strings. It runs outside any repository, on two fixed file names in an empty folder.
function hunks(folder: string, before: Buffer, after: Buffer) {
  writeFileSync(join(folder, 'before'), before);
  writeFileSync(join(folder, 'after'), after);
  const result = spawnSync('git', ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', 'before', 'after'], {
    cwd: folder, windowsHide: true, maxBuffer: 64 * 2 ** 20,
    env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CEILING_DIRECTORIES: tmpdir()},
  });
  if (result.status !== 0 && result.status !== 1) throw new Error('변경 내용을 만들지 못했습니다.');
  const text = result.stdout.toString('utf8');
  const start = text.search(/^@@/m);
  return start < 0 ? '' : text.slice(start);
}

// Bytes that are not text are only named, never shown in a lossy form.
function readable(bytes: Buffer) {
  try {return !bytes.includes(0) && decode(bytes) !== undefined;}
  catch {return false;}
}

// 출력은 신뢰할 수 없는 진단 자료다. 오류 문장과 분리해 메모리에만 둔다.
export class CheckError extends Error {
  readonly timedOut: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(timedOut: boolean, exitCode: number | null, stdout: Buffer, stderr: Buffer) {
    super(timedOut ? '샌드박스 검사 시간이 초과됐습니다.' : '샌드박스 검사에 실패했습니다.');
    this.timedOut = timedOut;
    this.exitCode = exitCode;
    const utf8Tail = (data: Buffer) => {
      const bytes = data.subarray(-tailBytes);
      let start = 0;
      while ((bytes[start] & 0xc0) === 0x80) start++;
      return bytes.toString('utf8', start);
    };
    const clean = (data: Buffer) => {
      const text = utf8Tail(data).replace(/\r\n/g, '\n').replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '');
      return utf8Tail(Buffer.from(text));
    };
    this.stdout = clean(stdout);
    this.stderr = clean(stderr);
  }
}

function run(box: Runner, name: string, args: string[], input?: Buffer, checkTimeoutMs?: number) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = box.exec(name, args);
    const chunks: Buffer[] = [];
    let total = 0;
    let stdout: Buffer = Buffer.alloc(0), stderr: Buffer = Buffer.alloc(0);
    const tail = (previous: Buffer, chunk: Buffer) =>
      Buffer.concat([previous, chunk.subarray(-tailBytes)]).subarray(-tailBytes);
    const timer = setTimeout(() => fail(checkTimeoutMs ? new CheckError(true, null, stdout, stderr)
      : new Error('샌드박스 파일 전송 시간이 초과됐습니다.')), checkTimeoutMs ?? 300000);
    function fail(error = new Error('샌드박스 검사 또는 파일 전송에 실패했습니다.')) {
      clearTimeout(timer);
      reject(error);
      child.kill('SIGKILL');
    }
    child.once('error', () => fail());
    child.stdin.once('error', () => fail());
    child.stdout.once('error', () => fail());
    child.stderr.once('error', () => fail()).on('data', chunk => {
      if (checkTimeoutMs) stderr = tail(stderr, chunk);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (checkTimeoutMs) {
        stdout = tail(stdout, chunk);
        return;
      }
      total += chunk.length;
      if (total > limit) {
        child.stdout.destroy();
        fail(new Error('샌드박스 출력 크기가 한도를 넘었습니다.'));
      }
      else chunks.push(chunk);
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else if (checkTimeoutMs) reject(new CheckError(false, code, stdout, stderr));
      else reject(new Error('샌드박스 검사 또는 파일 전송에 실패했습니다.'));
    });
    child.stdin.end(input);
  });
}

// 새 VM 안에서만 실행한다. 인덱스는 원본 바이트로 만들고 checkout 필터를 거치지 않는다.
const seed = String.raw`
import base64,json,os,subprocess,sys
from pathlib import Path
tree,commit,rows,agents,changes,applied=json.load(sys.stdin)
root=Path('/tmp/aw')
root.mkdir()
main=root/'main'
main.mkdir()
os.chdir(main)
def git(*args,data=None):
    return subprocess.check_output(['git','-c','core.hooksPath=/dev/null',*args],input=data).strip()
def write(row):
    path,mode,body=row
    p=Path(path)
    if mode=='0':
        p.unlink()
        return
    p.parent.mkdir(parents=True,exist_ok=True)
    p.write_bytes(base64.b64decode(body))
    p.chmod(0o755 if mode=='100755' else 0o644)
git('init','--template=','--object-format=sha1')
index=[]
for path,mode,body in rows:
    oid=git('hash-object','-w','--stdin',data=base64.b64decode(body))
    index.append(mode.encode()+b' '+oid+b'\t'+path.encode()+b'\0')
git('update-index','-z','--index-info',data=b''.join(index))
if git('write-tree').decode()!=tree: sys.exit(1)
head=git('hash-object','-w','-t','commit','--stdin',data=commit.encode())
Path('.git/HEAD').write_bytes(head+b'\n')
for row in rows+applied+changes: write(row)
for agent in agents:
    os.chdir(main)
    git('worktree','add','--detach','--no-checkout',root/agent,head)
    os.chdir(root/agent)
    git('read-tree','HEAD')
    for row in rows+applied: write(row)
`;

// 무시 여부만 빈 인덱스와 기준 커밋의 규칙으로 판별한다. 작업 저장소의 설정과 파일은 읽지 않는다.
const scan = String.raw`
import base64,hashlib,json,os,stat,subprocess,sys,tempfile
from pathlib import Path
base,head,files,rules=json.load(sys.stdin)
agent=Path(sys.argv[1]).name
os.chdir(sys.argv[1])
meta=Path('.git' if agent=='main' else '/tmp/aw/main/.git/worktrees/'+agent)
if Path('.git').is_symlink() or meta.is_symlink() or (meta/'HEAD').is_symlink(): base=None
elif agent!='main' and Path('.git').read_text().strip()!='gitdir: '+str(meta): base=None
elif (meta/'HEAD').read_text().strip()!=head: base=None
print('['+json.dumps(base),end='')
def emit(path,mode,body=''):
    print(','+json.dumps([path,mode,body]),end='')
def compare(path,mode,size):
    if not stat.S_ISREG(mode) or Path(path).name.lower()=='.git':
        emit(path,'link')
        return
    if size>8388608 and path not in files:
        emit(path,'large')
        return
    with open(path,'rb') as f:
        sha=hashlib.file_digest(f,'sha256').hexdigest()
        kind='100755' if mode&0o111==0o111 else 'invalid' if mode&0o111 else '100644'
        if files.pop(path,None)!=[kind,sha]:
            f.seek(0)
            emit(path,kind,base64.b64encode(f.read(8388609)).decode())
pending=[]
skipped=0
tracked_dirs={p.as_posix() for path in files for p in Path(path).parents}
def flush():
    global skipped
    if not pending: return
    names=b''.join(os.fsencode(query)+b'\0' for _,_,_,query in pending)
    result=subprocess.run(['git','-c','core.ignoreCase=false','check-ignore','--no-index','-z','--stdin'],
        cwd=clean,env=env,input=names,stdout=subprocess.PIPE)
    if result.returncode not in (0,1): sys.exit(1)
    ignored=set(result.stdout.split(b'\0'))
    for path,mode,size,query in pending:
        if os.fsencode(query) in ignored: skipped+=1
        else: compare(path,mode,size)
    pending.clear()
def walk(folder):
    for item in os.scandir(folder):
        path=Path(item.path).as_posix()
        if path=='.git': continue
        info=item.stat(follow_symlinks=False)
        mode=info.st_mode
        git_entry=item.name.lower()=='.git'
        if (git_entry and folder=='.') or (path in tracked_dirs and not stat.S_ISDIR(mode)):
            emit(path,'link')
        elif stat.S_ISDIR(mode) and not git_entry and path not in files: walk(path)
        elif path in files or not rules: compare(path,mode,info.st_size)
        else:
            # .git 자체를 무시하는 규칙으로 숨길 수 없도록 부모 폴더를 검사한다.
            pending.append((path,mode,info.st_size,folder+'/' if git_entry else path))
            if len(pending)>=4096: flush()
with tempfile.TemporaryDirectory() as clean:
    env=dict(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL=os.devnull,HOME=clean)
    if os.name=='nt': env.update(SystemRoot=os.environ['SystemRoot'],PATH=os.environ['PATH'])
    repo=Path(clean)/'.git'
    (repo/'objects').mkdir(parents=True)
    (repo/'refs').mkdir()
    (repo/'HEAD').write_text('ref: refs/heads/main\n')
    for path,data in rules.items():
        dest=Path(clean)/path
        dest.parent.mkdir(parents=True,exist_ok=True)
        dest.write_bytes(base64.b64decode(data))
    walk('.')
    flush()
for path in files: emit(path,'0')
print(']')
print(skipped,end='')
`;

function agentName(name: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error('에이전트 폴더 이름을 확인하세요.');
  return name;
}

export class SandboxFiles {
  private readonly dir: string;
  private readonly base: string;
  private readonly owns: string[];
  private readonly source: ReturnType<typeof snapshot>;
  private readonly applied: Buffer[];
  private readonly start: Files;
  private readonly current: ReturnType<typeof layer>;
  private checked?: string;

  // applied: patches of earlier tasks that were approved and applied to the folder without a commit.
  constructor(dir: string, base: string, owns: string[], applied: Buffer[] = []) {
    this.dir = resolve(dir);
    this.base = base;
    this.owns = owns.map(path => {
      const name = path.replaceAll('\\', '/').replace(/\/$/, '');
      valid(name);
      return name;
    });
    this.source = snapshot(this.dir, base);
    this.start = new Map(this.source.rows.map(([path, mode, body]) => [path, [mode, body]]));
    this.applied = applied.map(patch => Buffer.from(patch));
    this.current = layer(base, this.start, this.applied);
  }

  private async load(box: Runner, name: string, agents: string[], changes: Row[]) {
    const {tree, commit, rows} = this.source;
    await run(box, name, ['python3', '-I', '-c', seed],
      Buffer.from(JSON.stringify([tree, commit, rows, agents.map(agentName), changes, this.current.rows])));
  }

  async put(box: Runner, name: string, agents: string[] = []) {
    await this.load(box, name, agents, []);
    return [root + '/main', ...agents.map(agent => root + '/' + agent)];
  }

  private parse(bytes: Buffer): Row[] {
    return readPatch(bytes, this.base, this.current.files, this.owns);
  }

  async collect(box: Runner, name: string, agent = 'main') {
    const {head} = this.source;
    const rows = [...this.current.files];
    const files = Object.fromEntries(rows.map(([path, [mode, data]]) => [path, [mode, digest(Buffer.from(data, 'base64'))]]));
    const rules = Object.fromEntries(rows.filter(([path]) => path === '.gitignore' || path.endsWith('/.gitignore'))
      .map(([path, [, data]]) => [path, data]));
    const output = await run(box, name, ['python3', '-I', '-c', scan, root + '/' + agentName(agent)],
      Buffer.from(JSON.stringify([this.base, head, files, rules])));
    const split = output.lastIndexOf(10);
    const count = output.toString('utf8', split + 1);
    if (split < 0 || !/^\d{1,15}$/.test(count)) throw new Error('건너뛴 파일 수의 형식이 잘못됐습니다.');
    const bytes = output.subarray(0, split);
    this.parse(bytes);
    return Object.assign(bytes, {skipped: Number(count)});
  }

  // tools는 PC에서 별도로 준비한 신뢰된 Linux tar.gz (bin/, node_modules/)만 받는다.
  async check(box: Pick<Sandbox, 'create' | 'start' | 'remove' | 'exec'>,
    admission: Pick<Admission, 'reserve' | 'markRunning' | 'release'>,
    request: Omit<Parameters<Admission['reserve']>[0], 'name'>, patch: Buffer, command: string[], tools?: Buffer,
    timeoutMs = 600000) {
    this.checked = undefined;
    const bytes = Buffer.from(patch);
    const changes = this.parse(bytes);
    if (!command.length) throw new Error('검사 명령이 없습니다.');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw new Error('검사 시간 제한을 확인하세요.');
    const {tenant, teamsRunning, cpus, memoryGB} = request;
    const reservation = await admission.reserve({tenant, teamsRunning, cpus, memoryGB});
    if (!reservation.ok) return reservation;
    const {name} = reservation;
    try {
      await box.create(name, {cpus, memoryGB});
    } catch (error) {
      await admission.release(name);
      throw error;
    }
    try {
      await box.start(name);
      await admission.markRunning(name);
      await this.load(box, name, [], changes);
      if (tools) await run(box, name, ['tar', '-xzf', '-', '-C', root], tools);
      await run(box, name, ['/usr/bin/env', '-C', root + '/main',
        'PATH=/tmp/aw/bin:/tmp/aw/node_modules/.bin:/usr/local/bin:/usr/bin:/bin', ...command], undefined, timeoutMs);
    } finally {
      await box.remove(name, true);
      await admission.release(name);
    }
    this.checked = digest(bytes);
    return {ok: true as const, hash: this.checked};
  }

  // What an approver reads, made from the same bytes that were checked.
  diff(patch: Buffer) {
    const changes = this.parse(patch);
    const folder = mkdtempSync(join(tmpdir(), 'aw-diff-'));
    try {
      const parts = changes.map(([path, mode, body]) => {
        const old = this.current.files.get(path);
        const before = Buffer.from(old?.[1] ?? '', 'base64'), after = Buffer.from(body, 'base64');
        const head = 'diff --git a/' + path + ' b/' + path + '\n' +
          (!old ? 'new file mode ' + mode + '\n' : mode === '0' ? 'deleted file mode ' + old[0] + '\n' : '');
        const names = [old ? 'a/' + path : '/dev/null', mode === '0' ? '/dev/null' : 'b/' + path];
        if (!readable(before) || !readable(after)) return head + 'Binary files ' + names[0] + ' and ' + names[1] + ' differ\n';
        return head + '--- ' + names[0] + '\n+++ ' + names[1] + '\n' + hunks(folder, before, after);
      });
      return {files: changes.map(([path]) => path), diff: parts.join('')};
    } finally {rmSync(folder, {recursive: true, force: true, maxRetries: 3});}
  }

  // For a check this program recorded before a restart. The caller keeps the hash apart from the patch.
  restore(patch: Buffer, savedHash: string) {
    if (digest(patch) !== savedHash) throw new Error('저장한 변경분과 해시가 다릅니다.');
    this.checked = savedHash;
  }

  // applied: every patch now in the folder, including ones applied after this task was checked.
  apply(patch: Buffer, approvedHash: string, applied: Buffer[] = this.applied) {
    const bytes = Buffer.from(patch);
    if (!this.checked) throw new Error('최종 검사를 먼저 통과해야 합니다.');
    if (this.checked !== approvedHash) throw new Error('승인된 변경분과 다릅니다.');
    if (this.checked !== digest(bytes)) throw new Error('검사한 변경분과 해시가 다릅니다.');
    const now = layer(this.base, this.start, applied).files;
    // Patches carry whole files, so a path another task changed since the check must not be written.
    for (const [path] of this.parse(bytes)) {
      if (now.get(path)?.join() !== this.current.files.get(path)?.join()) {
        throw new Error('검사한 뒤 반영된 다른 변경과 같은 파일이 겹칩니다. 다시 검사하세요.');
      }
    }
    const changes = readPatch(bytes, this.base, now, this.owns);
    try {
      this.clean(changes, now);
    } catch {
      throw new Error('작업 폴더가 기준 커밋과 다르거나 경로가 안전하지 않습니다.');
    }
    applyFiles(this.dir, changes, now);
    this.checked = undefined;
  }

  private clean(changes: Row[], files: Files) {
    const read = (...args: string[]) => decode(git(this.dir, args));
    const {index, rows} = this.source;
    // HEAD and the index never move, because applying writes files only.
    if (read('rev-parse', 'HEAD').trim() !== this.base || read('rev-parse', '--show-prefix').trim()) throw new Error();
    const staged = read('ls-files', '-zs').split('\0').slice(0, -1);
    if (staged.length !== index.size || staged.some(line => {
      const [entry, path] = line.split('\t');
      return index.get(path) !== entry;
    })) throw new Error();
    const dirs = new Map<string, Set<string>>();
    const inspect = (path: string) => {
      let dir = this.dir;
      for (const part of path.split('/')) {
        if (!dirs.has(dir)) dirs.set(dir, new Set(readdirSync(dir)));
        const exact = dirs.get(dir)!.has(part);
        dir = join(dir, part);
        const stat = lstatSync(dir, {throwIfNoEntry: false});
        if (!stat && !exact) return;
        if (!stat || !exact || stat.isSymbolicLink()) throw new Error();
      }
      return lstatSync(dir);
    };
    for (const [path, [mode, data]] of files) {
      const stat = inspect(path);
      if (!stat?.isFile() || (process.platform !== 'win32' && Boolean(stat.mode & 0o111) !== (mode === '100755'))) throw new Error();
      const bytes = readFileSync(join(this.dir, path));
      const expected = Buffer.from(data, 'base64');
      if (!bytes.equals(expected) && (bytes.includes(0) || expected.includes(13) ||
          !Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1').equals(expected))) throw new Error();
    }
    for (const [path] of rows) if (!files.has(path) && inspect(path)?.isFile()) throw new Error();
    for (const [path] of changes) if (!files.has(path) && inspect(path)) throw new Error();
  }
}

function applyFiles(dir: string, rows: Row[], existing: Files) {
  const undo: (() => void)[] = [];
  const backups: string[] = [];
  try {
    for (const [path, mode, body] of rows) {
      const target = join(dir, path);
      if (existing.has(path)) {
        const backup = target + '.' + randomUUID();
        renameSync(target, backup);
        backups.push(backup);
        undo.push(() => renameSync(backup, target));
      } else {
        let parent = dir;
        for (const part of path.split('/').slice(0, -1)) {
          const folder = join(parent, part);
          if (!lstatSync(folder, {throwIfNoEntry: false})) {
            mkdirSync(folder);
            undo.push(() => rmdirSync(folder));
          }
          parent = folder;
        }
      }
      if (mode === '0') continue;
      const temp = target + '.' + randomUUID();
      try {
        writeFileSync(temp, Buffer.from(body, 'base64'), {flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644});
        renameSync(temp, target);
      } catch (error) {
        if (lstatSync(temp, {throwIfNoEntry: false})) unlinkSync(temp);
        throw error;
      }
      undo.push(() => unlinkSync(target));
    }
  } catch {
    let failed = false;
    for (const restore of undo.reverse()) {
      try { restore(); } catch { failed = true; }
    }
    if (failed) throw new Error('변경분 복원에 실패했습니다. 백업 파일을 확인하세요.');
    throw new Error('변경분 적용에 실패해 원래 상태로 복원했습니다.');
  }
  for (const backup of backups) unlinkSync(backup);
}
