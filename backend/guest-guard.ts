import {randomUUID} from 'node:crypto';
import type {Sandbox} from './sandbox.js';

type Box = Pick<Sandbox, 'execRoot' | 'stop'>;
type Alert = (reason: string) => void;
type Cli = 'claude' | 'codex';
const python = ['/usr/bin/python3', '-ISu', '-c'];

// /run의 잠금을 잡은 채 실행 세대를 확인하고 cgroup에 들어간다.
// 정지가 먼저 잠금을 잡았다면 늦게 도착한 sbx exec도 실행할 수 없다.
const common = String.raw`
import fcntl, os, sys, time
from pathlib import Path
run = Path('/run/aw-guard')
cg = Path('/sys/fs/cgroup/aw')
bins = Path('/opt/aw-cli')
gate = run/'active'
generation = sys.argv[1]

def secure(path):
    st = path.lstat()
    if path.is_symlink() or st.st_uid != 0 or st.st_mode & 0o022:
        raise PermissionError()

for path in (Path('/'), run.parent, bins.parent):
    secure(path)
run.mkdir(0o700, exist_ok=True)
secure(run)
lock = os.open(run, os.O_DIRECTORY)
def acquire():
    fcntl.flock(lock, fcntl.LOCK_EX)
def release():
    fcntl.flock(lock, fcntl.LOCK_UN)
def identity(pid):
    fields = Path('/proc', str(pid), 'stat').read_bytes().rsplit(b') ', 1)[1].split()
    return fields[19], int(fields[1])
`;

const launch = common + String.raw`
import pwd
agent, cli = sys.argv[2:4]
acquire()
if gate.read_text() != generation or (run/('stop-'+agent)).exists():
    sys.exit(1)
group = cg/agent
group.mkdir(exist_ok=True)
pid = os.getpid()
(group/'cgroup.procs').write_text(str(pid))
(run/str(pid)).write_bytes(identity(pid)[0])
exe = bins/cli
secure(bins)
secure(exe)
release()
user = pwd.getpwnam('agent')
if not user.pw_uid or not user.pw_gid:
    sys.exit(1)
os.setgroups([])
os.setgid(user.pw_gid)
os.setuid(user.pw_uid)
os.environ.update(HOME=user.pw_dir, USER='agent', LOGNAME='agent')
os.chdir('/tmp/aw/'+agent)
os.execv(exe, [cli, *sys.argv[4:]])
`;

const control = common + String.raw`
import ctypes, hashlib, select, stat, struct, threading

# 감시 스레드와 제어 루프가 동시에 보내도 한 줄씩 전달한다.
def reply(*parts):
    os.write(1, (' '.join(map(str, parts))+'\n').encode('ascii'))

def stop(agent):
    acquire()
    try:
        if not (cg.parent/'cgroup.controllers').is_file():
            raise OSError()
        if agent == '*':
            gate.unlink(missing_ok=True)
            group = cg
        else:
            (run/('stop-'+agent)).touch()
            group = cg/agent
        if not group.exists():
            return
        (group/'cgroup.kill').write_text('1')
        deadline = time.monotonic() + 2
        while 'populated 0' not in (group/'cgroup.events').read_text().splitlines():
            if time.monotonic() >= deadline:
                raise TimeoutError()
            time.sleep(.01)
    finally:
        release()

if generation == 'recover':
    stop('*')
    reply('recovered')
    sys.exit()
owner = (run/'owner').open('a')
fcntl.flock(owner, fcntl.LOCK_EX | fcntl.LOCK_NB)
stop('*')
cg.mkdir(exist_ok=True)
bins.mkdir(exist_ok=True)
secure(bins)

# E-18 이미지의 실행 파일만 허용한다. 설치 위치의 파일은 복사한 뒤 검증한다.
sources = {
    'claude': ('/home/agent/.local/share/claude/versions/2.1.358',
               'b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5'),
    'codex': ('/home/agent/.codex/packages/standalone/releases/0.180.0-x86_64-unknown-linux-musl/bin/codex',
              '046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b'),
    'codex-exec-server': ('/home/agent/.codex/packages/standalone/releases/0.180.0-x86_64-unknown-linux-musl/bin/codex-exec-server',
                          '75b4aa670ea729f73730eb7f81950d937322c9b8a97b234e0b22326410aa23d6')
}
known, sizes, cache = {}, set(), {}
def digest(path, st):
    key = (st.st_dev, st.st_ino, st.st_size, st.st_ctime_ns)
    if key not in cache:
        if len(cache) >= 256:
            cache.clear()
        with open(path, 'rb') as src:
            cache[key] = hashlib.file_digest(src, 'sha256').hexdigest()
    return cache[key]

for cli, (source, expected) in sources.items():
    dest = bins/cli
    if not dest.exists():
        if not os.path.exists(source):
            continue
        tmp = bins/(cli+'.tmp')
        tmp.unlink(missing_ok=True)
        with open(tmp, 'xb') as out:
            os.fchmod(out.fileno(), 0o600)
            with os.fdopen(os.open(source, os.O_RDONLY|os.O_NONBLOCK|os.O_NOFOLLOW), 'rb') as src:
                info = os.fstat(src.fileno())
                if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size < 512*1024**2:
                    raise ValueError()
                remaining = info.st_size
                while remaining:
                    chunk = src.read(min(remaining, 1024**2))
                    if not chunk:
                        raise ValueError()
                    out.write(chunk)
                    remaining -= len(chunk)
        if digest(tmp, tmp.stat()) != expected:
            raise ValueError()
        tmp.chmod(0o755)
        tmp.rename(dest)
    secure(dest)
    st = dest.stat()
    if digest(dest, st) != expected:
        raise ValueError()
    if cli != 'codex-exec-server':
        known[expected] = cli
        sizes.add(st.st_size)
if not known:
    raise ValueError()

# E-19: 변조한 사본, 새 마운트, ld.so, 짧은 메모리 실행, 프록시 직접 호출은 놓칠 수 있다.
lib = ctypes.CDLL(None)
lib.fanotify_mark.argtypes = [ctypes.c_int, ctypes.c_uint, ctypes.c_uint64, ctypes.c_int, ctypes.c_char_p]
fan = lib.fanotify_init(3, os.O_RDONLY) # FAN_CLOEXEC | FAN_NONBLOCK
if fan < 0:
    raise OSError()
for row in Path('/proc/mounts').read_bytes().splitlines():
    mount, kind = row.split()[1:3]
    if kind in (b'overlay', b'ext4', b'tmpfs', b'xfs', b'btrfs'):
        if lib.fanotify_mark(fan, 0x101, 0x1000, -100, mount) and mount == b'/':
            raise OSError()
if lib.fanotify_mark(fan, 0x101, 0x1000, -100, b'/'):
    raise OSError()

def registered(pid):
    try:
        return (run/str(pid)).read_bytes() == identity(pid)[0]
    except (FileNotFoundError, ProcessLookupError):
        return False

def suspect(pid, path, st, event=False):
    if st.st_size not in sizes or registered(pid):
        return False
    proc = Path('/proc', str(pid))
    if not event:
        # fork 직후에는 자식도 exec 전까지 부모의 실행 파일을 가리킨다.
        time.sleep(.03)
    # OPEN_EXEC는 exec 완료보다 앞서 온다. 이전 프로그램의 인자를 신뢰하지 않는다.
    until = time.monotonic() + (.03 if event else 0)
    while True:
        try:
            if os.path.samestat((proc/'exe').stat(), st):
                _, parent = identity(pid)
                with (proc/'cmdline').open('rb') as cmd:
                    args = cmd.read(4096).split(b'\0')
                if args[0] and os.path.samestat((proc/'exe').stat(), st):
                    break
        except (FileNotFoundError, ProcessLookupError):
            return False
        if time.monotonic() >= until:
            return False
        time.sleep(.0005)
    cli = known.get(digest(path, st))
    if not cli:
        return False
    # 이름이나 플래그만으로 예외를 허용하지 않는다.
    if os.path.samestat((bins/cli).stat(), st):
        if cli == 'claude' and os.path.basename(args[0]) in (b'rg', b'ugrep', b'bfs'):
            if any(a.split(b'=')[0] in (b'-p', b'--print', b'--model', b'--output-format') for a in args[1:]):
                return True
            try:
                # Claude의 셸과 그 하위 셸도 내장 검색 도구를 호출한다.
                while parent > 1:
                    if registered(parent):
                        return False
                    parent = identity(parent)[1]
                return True
            except (FileNotFoundError, ProcessLookupError):
                return False
        if cli == 'codex' and registered(parent) and len(args)>1 and args[1].startswith(b'--codex-run-as-process-'):
            return False
    return True

def scan():
    for pid in os.listdir('/proc'):
        if pid.isdigit():
            path = Path('/proc', pid, 'exe')
            try:
                if suspect(pid, path, path.stat()):
                    return True
            except (FileNotFoundError, ProcessLookupError):
                pass
    return False

def events():
    data = os.read(fan, 4096)
    offset = 0
    while offset < len(data):
        length, version, _, _, mask, fd, pid = struct.unpack_from('IBBHQii', data, offset)
        if version != 3 or length < 24 or fd < 0:
            raise OSError()
        offset += length
        try:
            if suspect(pid, '/proc/self/fd/'+str(fd), os.fstat(fd), True):
                return True
        finally:
            os.close(fd)
    return False

def monitor():
    if scan():
        reply('rogue')
        return
    reply('ready', *known.values())
    heartbeat = 0
    while True:
        if (select.select([fan], [], [], .08)[0] and events()) or scan():
            reply('rogue')
            return
        if time.monotonic() >= heartbeat:
            reply('alive')
            heartbeat = time.monotonic()+.4

threading.excepthook = lambda _: os._exit(1)
acquire()
for marker in run.glob('stop-*'):
    marker.unlink()
gate.write_text(generation)
release()
threading.Thread(target=monitor, daemon=True).start()
for line in sys.stdin:
    op, seq, *args = line.split()
    if op == 'memory':
        mem = {r.split()[0]: int(r.split()[1]) for r in Path('/proc/meminfo').read_text().splitlines()}
        reply('memory', seq, (mem['MemTotal:']-mem['MemAvailable:'])*1024)
    elif op == 'stop':
        stop(args[0])
        reply('empty', seq)
        if args[0] == '*':
            sys.exit()
stop('*')
`;

export function recoverAgents(box: Box, name: string) {
  return connect(box, name, 'recover', () => {}).then(() => {});
}

export function openGuard(box: Box, name: string, alert: Alert) {
  return connect(box, name, randomUUID(), alert);
}

function connect(box: Box, name: string, generation: string, alert: Alert) {
  const agents = new Set<string>();
  const pending = new Map<number, {kind: string; resolve: (value: number) => void;
    reject: (error: Error) => void; timer: NodeJS.Timeout}>();
  let ready = false;
  let closed = false;
  let all: Promise<void> | undefined;
  let sequence = 0;
  let buffer = '';
  let helper: ReturnType<Box['execRoot']>;
  const installed = new Set<string>();
  let resolveReady!: (guard: typeof guardApi) => void;
  let rejectReady!: (error: Error) => void;
  const opening = new Promise<typeof guardApi>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let watchdog = setTimeout(fail, generation === 'recover' ? 2000 : 15000);

  function fail() {
    if (closed) return;
    closed = true;
    clearTimeout(watchdog);
    for (const request of pending.values()) clearTimeout(request.timer);
    const reject = (message: string) => {
      const error = new Error(message);
      rejectReady(error);
      for (const request of pending.values()) request.reject(error);
      alert(message);
    };
    box.stop(name).then(
      () => reject('감시 또는 정지를 확인할 수 없어 샌드박스를 정지했습니다.'),
      () => reject('샌드박스 정지에 실패했습니다. 상태를 확인하세요.'),
    );
  }

  function request(kind: string, agent?: string) {
    return new Promise<number>((resolve, reject) => {
      if (closed || all) throw new Error('감시가 종료됐습니다.');
      const id = ++sequence;
      pending.set(id, {kind, resolve, reject, timer: setTimeout(fail, 2000)});
      try {
        helper.stdin.write((agent ? 'stop ' + id + ' ' + agent : 'memory ' + id) + '\n');
      } catch {
        fail();
      }
    });
  }

  const guardApi = {
    start(agent: string, cli: Cli, args: string[]) {
      if (closed || all || agents.has(agent) || !/^[a-zA-Z0-9_-]{1,64}$/.test(agent) ||
          !installed.has(cli)) throw new Error('에이전트를 시작할 수 없습니다.');
      agents.add(agent);
      return box.execRoot(name, [...python, launch, generation, agent, cli, ...args]);
    },
    memoryBytes: () => request('memory'),
    stop(agent?: string): Promise<void> {
      if (all) return all;
      if (agent !== undefined && !agents.has(agent)) return Promise.reject(new Error('등록되지 않은 에이전트입니다.'));
      const result = request('empty', agent ?? '*').then(() => {});
      if (agent === undefined) all = result;
      return result;
    },
  };

  function receive(line: string) {
    if (closed) return;
    if (!ready) {
      if (generation === 'recover' ? line !== 'recovered' : !/^ready (claude( codex)?|codex)$/.test(line)) return fail();
      for (const cli of line.split(' ').slice(1)) installed.add(cli);
      clearTimeout(watchdog);
      ready = true;
      if (generation === 'recover') closed = true;
      else watchdog = setTimeout(fail, 2000);
      resolveReady(guardApi);
      return;
    }
    if (line === 'alive') {
      clearTimeout(watchdog);
      watchdog = setTimeout(fail, 2000);
      return;
    }
    if (line === 'rogue') {
      guardApi.stop().catch(() => {});
      alert('등록되지 않은 CLI가 실행되어 팀을 정지합니다.');
      return;
    }
    const match = /^(empty|memory) ([1-9]\d*)(?: (\d+))?$/.exec(line);
    if (!match) return fail();
    const id = Number(match[2]);
    const item = pending.get(id);
    const value = Number(match[3] ?? 0);
    if (!item || item.kind !== match[1] || !Number.isSafeInteger(value) ||
        (item.kind === 'memory') !== (match[3] !== undefined)) return fail();
    if (all && id === sequence && pending.size !== 1) return fail();
    pending.delete(id);
    clearTimeout(item.timer);
    if (all && id === sequence) {
      closed = true;
      clearTimeout(watchdog);
      helper.stdin.end();
    }
    item.resolve(value);
  }

  try {
    helper = box.execRoot(name, [...python, control, generation]);
    helper.on('error', fail).once('close', fail);
    helper.stdin.on('error', fail);
    helper.stderr.on('error', fail).resume();
    helper.stdout.on('error', fail).once('end', fail).on('data', chunk => {
      if (closed) return;
      if (chunk.length > 4096) return fail();
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop()!;
      if (buffer.length > 96 || lines.some(line => line.length > 96)) return fail();
      for (const line of lines) receive(line);
    });
  } catch {
    fail();
  }
  return opening;
}
