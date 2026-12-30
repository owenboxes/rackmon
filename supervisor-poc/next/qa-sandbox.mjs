import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

export function localFile(root, rel) {
  if (!rel || rel.includes('\\') || rel.includes(':') || path.isAbsolute(rel)) throw Error('파일 경로 오류');
  let target = root;
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..') throw Error('파일 경로 오류');
    target = path.join(target, part);
    const stat = fs.lstatSync(target, {throwIfNoEntry: false});
    if (stat?.isSymbolicLink()) throw Error('링크를 사용할 수 없습니다.');
  }
  return target;
}

// This wrapper runs only in the guest. Never forward script stdout as the file envelope.
const guest = String.raw`
import os,sys,json,base64,stat,subprocess,tempfile
script,report,prefix,check=sys.argv[1:]
if os.path.exists('artifacts'): os.rename('artifacts',tempfile.mkdtemp()+'/old')
os.mkdir('artifacts')
directory=os.open('artifacts',os.O_DIRECTORY|os.O_NOFOLLOW)
def run(args):
    with subprocess.Popen(args,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL) as child:
        buf=b''
        for chunk in iter(lambda: child.stdout.read(8192),b''):
            buf=(buf+chunk)[-12000:]
        return child.wait(),buf.decode('utf8','replace')
code,tail=run(['node','/tmp/aw/node_modules/tsx/dist/cli.mjs',script])
browser=any(word in tail.lower() for word in ['playwright','puppeteer','chromium','browser','chrome','firefox','webkit'])
errors=''
if check=='yes' and code==0:
    rc,diagnostic=run(['node','/tmp/aw/node_modules/typescript/bin/tsc','--noEmit','-p','tsconfig.json'])
    if rc: errors=diagnostic or '타입 검사 실패'
def read(name):
    if not name.startswith(prefix) or '/' in name: raise ValueError()
    fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=directory)
    with os.fdopen(fd,'rb') as f:
        st=os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_size>1048576: raise ValueError()
        return f.read(1048577)
files={}
if not browser:
    try: data=read(report)
    except FileNotFoundError: data=None
    if data is not None:
        files['artifacts/'+report]=base64.b64encode(data).decode()
        try: items=json.loads(data)['items']
        except Exception: items=[]
        size=len(data)
        for item in items if isinstance(items,list) else []:
            paths=item.get('evidence') if isinstance(item,dict) else None
            for file in paths if isinstance(paths,list) else []:
                if not isinstance(file,str) or not file.startswith('artifacts/'+prefix) or file in files: continue
                try: data=read(file[10:])
                except FileNotFoundError: continue
                size+=len(data)
                if size>4194304 or len(files)>=65: raise ValueError()
                files[file]=base64.b64encode(data).decode()
# Match JavaScript string length and never split a surrogate pair.
tail=tail.encode('utf-16-le')[-6000:].decode('utf-16-le','ignore') if code else ''
print(json.dumps(dict(code=code,browser=browser,files=files,errors=errors,tail=tail)))
`;

// Validate again on the host. Check the report against a fresh directory so stale evidence cannot pass.
export function unpack(result, id, report, dir) {
  if (!Number.isInteger(result.code) || typeof result.browser !== 'boolean' || typeof result.errors !== 'string' ||
      typeof result.tail !== 'string' || result.tail.length > 3000 || (result.code === 0 && result.tail !== '') ||
      !result.files || typeof result.files !== 'object' || Array.isArray(result.files)) throw Error('검증 결과 형식 오류');
  const files = new Map();
  let total = 0;
  const prefix = 'artifacts/qa-' + id + '-';
  for (const [file, raw] of Object.entries(result.files)) {
    if (!file.startsWith(prefix) || !/^[\w.-]+\.[\w-]+$/.test(file.slice(prefix.length)) ||
        typeof raw !== 'string' || raw.length > 1400000 || files.size >= 65) throw Error('증거 파일 경로 또는 크기 오류');
    const data = Buffer.from(raw, 'base64');
    total += data.length;
    if (data.toString('base64') !== raw || data.length > 1048576 || total > 4194304) throw Error('증거 파일 크기 오류');
    files.set(file, data);
  }
  let items;
  try { items = JSON.parse(files.get(report)?.toString() || '{}').items; } catch {}
  const evidence = new Set(Array.isArray(items) ? items.flatMap(item => Array.isArray(item?.evidence) ? item.evidence : []) : []);
  fs.mkdirSync(path.join(dir, 'artifacts'));
  for (const [file, bytes] of files) {
    if (file !== report && !evidence.has(file)) throw Error('보고서에 없는 증거 파일입니다.');
    fs.writeFileSync(localFile(dir, file), bytes, {flag: 'wx'});
  }
  return files;
}

export async function admittedCheck(check, waiting, signal, pause = () => delay(5000, undefined, {signal})) {
  let last;
  for (;;) {
    signal.throwIfAborted();
    const result = await check();
    if (result.ok) return;
    if (last !== result.reason) waiting(result.reason);
    last = result.reason;
    await pause();
  }
}

export async function sandboxQa({root, proj, task, changed, script, typecheck, waiting, signal}) {
  const {tsImport} = await import('tsx/esm/api');
  const [{Sandbox}, {Admission}, {SandboxFiles}, {SandboxTools}] = await Promise.all(
    ['sandbox', 'admission', 'sandbox-files', 'sandbox-tools'].map(name => tsImport('../../backend/' + name + '.ts', import.meta.url)));
  const data = path.join(root, 'data'), box = new Sandbox(data);
  const admission = new Admission(data, name => box.status(name));
  const tools = new SandboxTools(path.join(data, 'sandbox-tools'), {
    prepare: async () => { throw Error('Linux 검사 도구를 먼저 준비하세요.'); },
  });
  await tools.prepare(root);
  const archive = await tools.check();
  const git = (...args) => execFileSync('git', ['--no-lazy-fetch', ...args], {cwd: proj, encoding: 'utf8', windowsHide: true, stdio: ['ignore','pipe','pipe']});
  const base = git('rev-parse', 'HEAD').trim();
  const vf = task.verify;
  const files = new SandboxFiles(proj, base, [...task.owns, vf.script]);
  const patch = [];
  for (const file of new Set([...changed, vf.script])) {
    const mode = git('ls-tree', base, '--', file).slice(0, 6);
    const target = localFile(proj, file);
    if (file !== vf.script && fs.existsSync(target) && fs.statSync(target).size > 8 * 1024 * 1024) throw Error('검증 파일 크기 초과');
    const bytes = file === vf.script ? Buffer.from(script) : fs.existsSync(target) ? fs.readFileSync(target) : null;
    if (bytes || mode) patch.push([file, bytes ? mode || '100644' : '0', bytes?.toString('base64') || '']);
  }
  const chunks = [];
  let size = 0;
  // SandboxFiles.check owns admission, startup protections and teardown. Tap only the final check.
  const runner = {
    create: box.create.bind(box), start: box.start.bind(box), remove: box.remove.bind(box),
    exec(name, args) {
      signal.throwIfAborted();
      const child = box.exec(name, args);
      const cancel = () => child.kill('SIGKILL');
      signal.addEventListener('abort', cancel, {once: true});
      child.once('close', () => signal.removeEventListener('abort', cancel));
      if (args[0] === '/usr/bin/env') child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > 6 * 1024 * 1024) child.kill('SIGKILL');
        else chunks.push(chunk);
      });
      return child;
    },
  };
  const command = ['python3', '-I', '-c', guest, vf.script, path.basename(vf.report), 'qa-' + task.id + '-', typecheck ? 'yes' : 'no'];
  const bytes = Buffer.from(JSON.stringify([base, ...patch]));
  await admittedCheck(() => files.check(runner, admission, {tenant: 'supervisor', teamsRunning: 2},
    bytes, command, archive, (vf.timeoutSec || 900) * 1000), waiting, signal);
  if (size > 6 * 1024 * 1024) throw Error('증거 파일 크기 오류');
  return JSON.parse(Buffer.concat(chunks).toString());
}
