import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import type {Readable, Writable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {Admission} from './admission.js';

export type Size = {cpus: number; memoryGB: number};
export type SandboxStatus = 'running' | 'stopped' | 'absent';
export type Launch = (file: string, args: string[]) => NodeJS.EventEmitter & {
  stdin: Writable; stdout: Readable; stderr: Readable;
  kill(signal: NodeJS.Signals): boolean;
};

export function sandboxName() {
  return 'aw-' + randomUUID().replaceAll('-', '');
}

export function sandboxSize({cpus = 4, memoryGB = 3}: Partial<Size>): Size {
  if (![cpus, memoryGB].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('CPU 수와 메모리 크기는 양의 정수여야 합니다.');
  }
  return {cpus, memoryGB};
}

const blocked = 'mcp-proxy.anthropic.com:443';
const allowed = ['api.anthropic.com:443', 'chatgpt.com:443', 'auth.openai.com:443'];
const CREATE_TIMEOUT_MS = 10 * 60 * 1000;

// E-04의 --wide 표에서 활성 규칙과 이어지는 리소스 행만 읽는다. 모르는 형식은 허용하지 않는다.
function policy(table: string) {
  const allow = new Set<string>();
  const deny = new Set<string>();
  let current: Set<string> | undefined;
  let fallback = false;
  for (const line of table.split(/\r?\n/).map(s => s.trim().replace(/\s+/g, ' '))) {
    if (!line || line.startsWith('SOURCE ') || /^(when no applicable policy|decides the request\.)$/.test(line)) continue;
    if (/default-deny-all\s+network\s+-\s+-\s+deny\s+tcp,udp\s+active\s+.*Implicit fallback \*\*$/.test(line)) {
      fallback = true;
      current = undefined;
      continue;
    }
    const row = line.match(/\snetwork\s+-\s+-\s+(allow tcp|deny tcp,udp)\s+active\s+(\S+)$/);
    if (row) current = row[1] === 'allow tcp' ? allow : deny;
    const resource = row?.[2] ?? line.match(/^-\s+-\s+(\S+)$/)?.[1];
    if (!current || !resource || !/^[a-z0-9.-]+:\d+$/.test(resource)) throw new Error('네트워크 규칙을 확인하지 못했습니다.');
    current.add(resource);
  }
  if (!fallback) throw new Error('기본 네트워크 차단을 확인하지 못했습니다.');
  return {allow, deny};
}

export class Sandbox {
  private readonly dir: string;
  private readonly file: string;
  private readonly launch: Launch;
  private readonly timeoutMs: number;
  private readonly ready = new Map<string, string>();

  constructor(dir: string, file = 'sbx', launch: Launch = (exe, args) => spawn(exe, args, {windowsHide: true}),
    timeoutMs = 60000) {
    this.timeoutMs = timeoutMs;
    this.dir = join(dir, 'sandboxes');
    this.file = file;
    this.launch = launch;
    mkdirSync(this.dir, {recursive: true});
  }

  private record(name: string) {
    if (!/^aw-[a-f0-9]{32}$/.test(name)) throw new Error('샌드박스 이름을 확인하세요.');
    return join(this.dir, name);
  }

  private owned(name: string) {
    const path = this.record(name);
    try {
      if (readFileSync(path, 'utf8') === name) return path;
    } catch {}
    throw new Error('직접 만든 샌드박스만 관리할 수 있습니다.');
  }

  private async run(args: string[], codes = [0], input = '') {
    const child = this.launch(this.file, args);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.resume();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('샌드박스 응답 시간이 초과됐습니다.'));
        child.kill('SIGKILL');
      }, args[0] === 'create' ? CREATE_TIMEOUT_MS : this.timeoutMs);
      const fail = () => {
        clearTimeout(timer);
        reject(new Error('샌드박스 작업에 실패했습니다.'));
      };
      child.once('error', fail);
      child.stdin.once('error', fail);
      child.once('close', code => {
        clearTimeout(timer);
        if (codes.includes(code)) resolve(output);
        else fail();
      });
      child.stdin.end(input);
    });
  }

  async list() {
    return (await this.run(['ls', '-q'])).split(/\r?\n/).filter(Boolean);
  }

  async status(name: string): Promise<SandboxStatus> {
    const output = await this.run(['ls', '--format', 'json']);
    try {
      const rows = JSON.parse(output);
      if (Array.isArray(rows) && rows.every(r => typeof r.name === 'string' && r.name)) {
        const row = rows.find(r => r.name === name);
        if (!row) return 'absent';
        if (row.status === 'running' || row.status === 'stopped') return row.status;
      }
    } catch {}
    throw new Error('샌드박스 상태를 확인하지 못했습니다.');
  }

  async recoverCreate(name: string) {
    const path = this.record(name);
    const pending = path + '.creating';
    if (existsSync(path) || readFileSync(pending, 'utf8') !== name) throw new Error('생성 기록이 일치하지 않습니다.');
    if (await this.status(name) !== 'absent') await this.run(['rm', '--force', name]);
    unlinkSync(pending);
  }

  async create(name = sandboxName(), size: Partial<Size> = {}, team?: 'claude' | 'codex') {
    return this.createImage(name, size, team === 'codex' ? 'codex' : 'shell');
  }

  /** Whether sbx is installed and its daemon runs. Nothing is started. */
  async available() {
    try {return JSON.parse(await this.run(['daemon', 'status', '--format', 'json'])).status === 'running';}
    catch {return false;}
  }

  /** pull: ask the registry for a newer image first. It changes the image store that sbx shares on this PC. */
  async prepare<T>(image: 'shell' | 'claude' | 'codex', build: (name: string) => Promise<T>,
    admission = new Admission(dirname(this.dir), name => this.status(name)), pull = false) {
    const reservation = await admission.reserve({tenant: 'linux-tools', teamsRunning: null});
    if (!reservation.ok) throw new Error('Linux 도구 준비 대기 중입니다. ' + reservation.reason);
    const {name} = reservation;
    try {
      await this.createImage(name, {}, image, pull);
    } catch (error) {
      await admission.release(name);
      throw error;
    }
    try {
      await this.protect(name, image === 'shell' ? ['nodejs.org:443', 'registry.npmjs.org:443'] : []);
      await admission.markRunning(name);
      return await build(name);
    } finally {
      await this.remove(name, true);
      await admission.release(name);
    }
  }

  private async createImage(name: string, size: Partial<Size>, image: string, pull = false) {
    const path = this.record(name);
    const {cpus, memoryGB} = sandboxSize(size);
    const pending = path + '.creating';
    if (existsSync(path) || existsSync(pending) || await this.status(name) !== 'absent') {
      throw new Error('이미 사용 중인 샌드박스 이름입니다.');
    }
    try {
      writeFileSync(pending, name, {flag: 'wx', flush: true});
    } catch {
      throw new Error('샌드박스 생성 기록을 저장하지 못했습니다.');
    }
    if (existsSync(path)) {
      unlinkSync(pending);
      throw new Error('이미 만든 샌드박스입니다.');
    }
    try {
      await this.run(['create', '--name', name, '--cpus', String(cpus), '--memory', memoryGB + 'g',
        '--deny-network', blocked, ...pull ? ['--pull', 'always'] : [], image]);
      renameSync(pending, path);
    } catch (error) {
      await this.recoverCreate(name);
      throw error;
    }
    return name;
  }

  private async network(name: string, allowed: string[]) {
    const read = async () => policy(await this.run(['policy', 'ls', name, '--wide', '--type', 'network']));
    const before = await read();
    const extra = [...new Set([...before.allow, blocked])].filter(host => !allowed.includes(host) && !before.deny.has(host));
    const missing = allowed.filter(host => !before.allow.has(host));
    for (const host of extra) await this.run(['policy', 'deny', 'network', '--sandbox', name, host]);
    for (const host of missing) await this.run(['policy', 'allow', 'network', '--sandbox', name, host]);
    const {allow, deny} = await read();
    if (!deny.has(blocked) || allowed.some(host => !allow.has(host) || deny.has(host)) ||
        [...allow].some(host => !allowed.includes(host) && !deny.has(host))) {
      throw new Error('네트워크 허용 목록이 적용되지 않았습니다.');
    }
  }

  async start(name: string) {
    return this.protect(name, allowed);
  }

  private async protect(name: string, hosts: string[]) {
    this.owned(name);
    this.ready.delete(name);
    const root = ['exec', '-u', 'root', name];
    try {
      await this.run([...root, '/usr/bin/rm', '-f', '/usr/bin/sudo']);
      await this.run(['exec', name, 'sudo', '-n', 'true'], [127]);
      await this.run([...root, '/usr/bin/test', '!', '-e', '/usr/bin/sudo']);
      await this.run([...root, '/usr/bin/pkill', '-x', 'dockerd'], [0, 1]);
      await this.run([...root, '/usr/bin/pkill', '-x', 'containerd'], [0, 1]);
      for (let attempt = 0; ; attempt++) {
        try {
          await this.run([...root, '/usr/bin/pgrep', '-x', 'dockerd'], [1]);
          await this.run([...root, '/usr/bin/test', '!', '-S', '/var/run/docker.sock']);
          break;
        } catch (error) {
          if (attempt >= 6) throw error;
          await delay(500);
        }
      }
      await this.network(name, hosts);
      // exec가 정지된 VM을 자동 부팅해도 이전 부팅의 실행 경로는 사용할 수 없다.
      const entry = '/run/aw-' + randomUUID();
      await this.run([...root, '/usr/bin/ln', '-s', '/usr/bin/env', entry]);
      this.ready.set(name, entry);
    } catch {
      await this.stop(name);
      throw new Error('샌드박스 보호 설정을 확인하지 못해 정지했습니다.');
    }
  }

  exec(name: string, args: string[]) {
    return this.execute(name, args, []);
  }

  execRoot(name: string, args: string[]) {
    return this.execute(name, args, ['-u', 'root']);
  }

  private execute(name: string, args: string[], user: string[]) {
    this.owned(name);
    const entry = this.ready.get(name);
    if (!entry || !args.length) throw new Error('샌드박스를 먼저 시작하세요.');
    return this.launch(this.file, ['exec', '-i', ...user, name, entry, '--', ...args]);
  }

  async clearCache(name: string) {
    this.owned(name);
    if (!this.ready.has(name)) throw new Error('샌드박스를 먼저 시작하세요.');
    await this.run(['exec', '-u', 'root', name, '/usr/bin/sync']);
    await this.run(['exec', '-i', '-u', 'root', name, '/usr/bin/tee', '/proc/sys/vm/drop_caches'], [0], '3\n');
  }

  async stop(name: string) {
    this.owned(name);
    this.ready.delete(name);
    await this.run(['stop', name]);
  }

  async remove(name: string, taskFinished: boolean) {
    const path = this.owned(name);
    if (taskFinished !== true) throw new Error('과제가 끝난 뒤에만 샌드박스를 지울 수 있습니다.');
    this.ready.delete(name);
    await this.run(['rm', '--force', name]);
    unlinkSync(path);
  }
}
