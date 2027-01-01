import {execFileSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {cpus, freemem} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {parseVmStat} from './platform.js';
import {sandboxName, sandboxSize, type SandboxStatus, type Size} from './sandbox.js';

const GB = 2 ** 30;
const overhead = Math.ceil(0.7 * GB);
type Request = Partial<Size> & {tenant: string; teamsRunning: number | null; name?: string};
type Reservation = Size & {name: string; tenant: string; pid: number; running: boolean; version: string;project?:string};
const locations=new Map<string,string>();
const legacyFiles=new Map<string,Map<string,string>>();
export function shareAdmission(data:string,appData:string,legacy?:string){
  locations.set(data,appData);
  if(legacy&&data!==legacy&&appData!==legacy){const files=legacyFiles.get(appData)??new Map<string,string>();files.set(join(legacy,'admission.json'),data);legacyFiles.set(appData,files);}
}
const scope=(project:string)=>createHash('sha256').update(project).digest('hex');
type Result = {ok: true; name: string} | {ok: false; reason: string};

function dead(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('예약 소유자를 확인할 수 없습니다.');
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

const timedOut = () => new Error('예약 잠금을 기다리는 시간이 초과됐습니다. 실행 중인 프로그램을 확인하세요.');
const turns = new Map<string, Promise<void>>();

// 한 프로세스에서는 한 요청만 폴더를 확인하고 나머지는 여기서 기다린다. 여럿이 함께 확인하면 Windows에서 그 폴더의
// 파일 호출이 100ms 넘게 멈춰, 뒤의 요청이 잠금 대기 시간을 넘긴다.
async function lock(dir: string, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  const ahead = turns.get(dir) ?? Promise.resolve();
  let pass!: () => void;
  const mine = new Promise<void>(done => {pass = done;});
  const tail = ahead.then(() => mine);
  turns.set(dir, tail);
  void tail.then(() => {if (turns.get(dir) === tail) turns.delete(dir);});
  const timer = new AbortController();
  try {
    await Promise.race([ahead, delay(timeoutMs, undefined, {signal: timer.signal}).then(() => {throw timedOut();})]);
    const unlock = await lockFolder(dir, deadline);
    return () => {try {unlock();} finally {pass();}};
  } catch (error) {
    pass();
    throw error;
  } finally {
    timer.abort();
  }
}

// 소유자 파일까지 채운 폴더를 한 번에 공개한다. 회수자가 겹쳐도 새 소유자의 파일은 지울 수 없다.
async function lockFolder(dir: string, deadline: number) {
  const target = join(dir, 'admission.lock');
  const owner = process.pid + '-' + randomUUID();
  const staging = join(dir, owner);
  mkdirSync(staging, {recursive: true});
  writeFileSync(join(staging, owner), '');
  for (;;) {
    if (performance.now() >= deadline) {
      unlinkSync(join(staging, owner));
      rmdirSync(staging);
      throw timedOut();
    }
    try {
      renameSync(staging, target);
      return () => {
        unlinkSync(join(target, owner));
        // 빈 폴더가 이미 회수되거나 다음 소유자로 교체됐을 수 있다.
        try {
          rmdirSync(target);
        } catch (error) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
        }
      };
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
    }
    try {
      const [holder] = readdirSync(target);
      if (holder && !dead(Number(holder.split('-')[0]))) {
        await delay(10);
        continue;
      }
      if (holder) unlinkSync(join(target, holder));
      rmdirSync(target);
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code!)) throw error;
    }
    await delay(5);
  }
}

const vmStat = () => execFileSync('/usr/bin/vm_stat', [], {encoding: 'utf8', timeout: 1000, env: {LC_ALL: 'C'}, stdio: ['ignore', 'pipe', 'ignore']});
/** macOS reports only untouched pages as free, so there vm_stat is read. Unread, that smaller count stays: a team may
 *  be refused, but never one started without room. Synchronous, to be measured under the lock with what teams use. */
export function freeBytes(platform = process.platform, read: () => string = vmStat, untouched: () => number = freemem) {
  if (platform === 'darwin') try {
    const free = parseVmStat(read());
    if (free !== null) return free;
  } catch {}
  return untouched();
}

export class Admission {
  private readonly dir: string;
  private readonly status: (name: string) => Promise<SandboxStatus>;
  private readonly timeoutMs: number;
  private readonly capacity: () => {freeBytes: number; cpus: number};
  private readonly project:string;

  constructor(dir: string, status: Admission['status'],
    capacity = () => ({freeBytes: freeBytes(), cpus: cpus().length}), timeoutMs = 5000, project=dir) {
    this.dir = locations.get(dir)??dir;
    this.project = project;
    this.status = status;
    this.timeoutMs = timeoutMs;
    this.capacity = capacity;
  }

  private read(): Reservation[] {
    try {
      return JSON.parse(readFileSync(join(this.dir, 'admission.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error('예약 기록을 읽지 못했습니다.');
    }
  }

  private async update<T>(change: (rows: Reservation[]) => T) {
    const unlock = await lock(this.dir, this.timeoutMs);
    const file = join(this.dir, 'admission.json');
    try {
      const rows = this.read();
      const before = JSON.stringify(rows);
      const result = change(rows);
      const content = JSON.stringify(rows);
      // 거절은 아무것도 바꾸지 않는다. 그래도 쓰면 디스크 flush 동안 잠금을 쥐어 다른 요청이 시간을 넘긴다.
      if (content !== before) {
        const tmp = file + '.' + randomUUID();
        writeFileSync(tmp, content, {flush: true});
        renameSync(tmp, file);
      }
      return result;
    } finally {
      unlock();
    }
  }

  async reserve(request: Request, usedBytes: (name: string) => number = () => 0): Promise<Result> {
    // 느린 상태 조회는 잠금 밖에서 하고, 소유권이 바뀌었으면 조회 결과를 버린다.
    const observations = new Map<string, {row: Reservation; status: SandboxStatus}>();
    const unlock = await lock(this.dir, this.timeoutMs);
    let snapshot: Reservation[];
    try {
      snapshot = this.read();
    } finally {
      unlock();
    }
    await Promise.all(snapshot.filter(row => dead(row.pid)).map(async row => {
      try {
        observations.set(row.name, {row, status: await this.status(row.name)});
      } catch {
        // 상태를 확인할 수 없는 예약은 유지한다.
      }
    }));
    return this.update<Result>(rows => {
      const {teamsRunning, name = sandboxName()} = request;
      const tenant=this.dir===this.project?request.tenant:JSON.stringify([scope(this.project),request.tenant]);
      const size = sandboxSize(request);
      if (!tenant || (teamsRunning !== null && (!Number.isSafeInteger(teamsRunning) || teamsRunning < 0))) {
        throw new Error('테넌트와 팀 수 한도를 확인하세요.');
      }
      for (const row of [...rows]) {
        const seen = observations.get(row.name);
        if (!seen || seen.row.version !== row.version || seen.row.pid !== row.pid || !dead(row.pid)) continue;
        if (seen.status === 'absent' || seen.status === 'stopped') {
          rows.splice(rows.indexOf(row), 1);
        } else if (seen.status === 'running' && row.name === name && row.tenant === tenant) {
          Object.assign(row, {pid: process.pid, version: randomUUID(), running: true});
          return {ok: true, name};
        }
      }
      // Old apps retain their own files. Sample live owners under the app lock; never import stale rows or edit user folders.
      const all=[...rows];
      for(const [file,project] of legacyFiles.get(this.dir)??[]){
        let legacy:Reservation[];
        try{legacy=JSON.parse(readFileSync(file,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw Error('이전 예약 기록을 읽지 못했습니다.');}
        if(!Array.isArray(legacy))throw Error('이전 예약 기록을 확인하세요.');
        for(const row of legacy){
          if(dead(row.pid))continue;
          sandboxSize(row);if(typeof row.name!=='string'||typeof row.tenant!=='string')throw Error('이전 예약 기록을 확인하세요.');
          if(!all.some(r=>r.name===row.name))all.push({...row,tenant:JSON.stringify([scope(project),row.tenant]),running:false});
        }
      }
      if (all.some(r => r.name === name)) return {ok: false, reason: '예약 중'};
      if (teamsRunning !== null && all.filter(r => r.tenant === tenant).length >= teamsRunning) {
        return {ok: false, reason: '팀 수 한도'};
      }
      // 시작 중이면 전액, 실행 중이면 PC 여유량에 이미 반영된 실측값만 빼고 나머지 한도와 여유분을 예약한다.
      let needed = 6 * GB + size.memoryGB * GB + overhead;
      for (const row of all) {
        const used = row.running ? usedBytes(row.name) : 0;
        const limit = row.memoryGB * GB;
        needed += limit + overhead - (Number.isSafeInteger(used) && used > 0 ? Math.min(used, limit) : 0);
      }
      const host = this.capacity();
      if (!(host.freeBytes >= needed)) return {ok: false, reason: '메모리 부족'};
      if (!(all.reduce((sum, r) => sum + r.cpus, size.cpus) <= host.cpus)) return {ok: false, reason: 'CPU 부족'};
      rows.push({...size, name, tenant, project:createHash('sha256').update(this.project).digest('hex'),pid: process.pid, running: false, version: randomUUID()});
      return {ok: true, name};
    });
  }

  markRunning(name: string) {
    return this.update(rows => {
      const row = rows.find(r => r.name === name && r.pid === process.pid && (r.project===undefined&&this.dir===this.project||r.project===createHash('sha256').update(this.project).digest('hex')));
      if (!row) throw new Error('예약을 찾지 못했습니다.');
      row.running = true;
    });
  }

  release(name: string) {
    return this.update(rows => {
      const index = rows.findIndex(r => r.name === name && r.pid === process.pid && (r.project===undefined&&this.dir===this.project||r.project===createHash('sha256').update(this.project).digest('hex')));
      if (index >= 0) rows.splice(index, 1);
    });
  }
}
