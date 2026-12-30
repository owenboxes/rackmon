import {randomUUID} from 'node:crypto';
import {mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {cpus, freemem} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {sandboxName, sandboxSize, type SandboxStatus, type Size} from './sandbox.js';

const GB = 2 ** 30;
const overhead = Math.ceil(0.7 * GB);
type Request = Partial<Size> & {tenant: string; teamsRunning: number | null; name?: string};
type Reservation = Size & {name: string; tenant: string; pid: number; running: boolean; version: string};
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

// 소유자 파일까지 채운 폴더를 한 번에 공개한다. 회수자가 겹쳐도 새 소유자의 파일은 지울 수 없다.
async function lock(dir: string, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  const target = join(dir, 'admission.lock');
  const owner = process.pid + '-' + randomUUID();
  const staging = join(dir, owner);
  mkdirSync(staging, {recursive: true});
  writeFileSync(join(staging, owner), '');
  for (;;) {
    if (performance.now() >= deadline) {
      unlinkSync(join(staging, owner));
      rmdirSync(staging);
      throw new Error('예약 잠금을 기다리는 시간이 초과됐습니다. 실행 중인 프로그램을 확인하세요.');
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

export class Admission {
  private readonly dir: string;
  private readonly status: (name: string) => Promise<SandboxStatus>;
  private readonly timeoutMs: number;
  private readonly capacity: () => {freeBytes: number; cpus: number};

  constructor(dir: string, status: Admission['status'],
    capacity = () => ({freeBytes: freemem(), cpus: cpus().length}), timeoutMs = 5000) {
    this.dir = dir;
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
      const result = change(rows);
      const tmp = file + '.' + randomUUID();
      writeFileSync(tmp, JSON.stringify(rows), {flush: true});
      renameSync(tmp, file);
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
      const {tenant, teamsRunning, name = sandboxName()} = request;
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
      if (rows.some(r => r.name === name)) return {ok: false, reason: '예약 중'};
      if (teamsRunning !== null && rows.filter(r => r.tenant === tenant).length >= teamsRunning) {
        return {ok: false, reason: '팀 수 한도'};
      }
      // 시작 중이면 전액, 실행 중이면 PC 여유량에 이미 반영된 실측값만 빼고 나머지 한도와 여유분을 예약한다.
      let needed = 6 * GB + size.memoryGB * GB + overhead;
      for (const row of rows) {
        const used = row.running ? usedBytes(row.name) : 0;
        const limit = row.memoryGB * GB;
        needed += limit + overhead - (Number.isSafeInteger(used) && used > 0 ? Math.min(used, limit) : 0);
      }
      const host = this.capacity();
      if (!(host.freeBytes >= needed)) return {ok: false, reason: '메모리 부족'};
      if (!(rows.reduce((sum, r) => sum + r.cpus, size.cpus) <= host.cpus)) return {ok: false, reason: 'CPU 부족'};
      rows.push({...size, name, tenant, pid: process.pid, running: false, version: randomUUID()});
      return {ok: true, name};
    });
  }

  markRunning(name: string) {
    return this.update(rows => {
      const row = rows.find(r => r.name === name && r.pid === process.pid);
      if (!row) throw new Error('예약을 찾지 못했습니다.');
      row.running = true;
    });
  }

  release(name: string) {
    return this.update(rows => {
      const index = rows.findIndex(r => r.name === name && r.pid === process.pid);
      if (index >= 0) rows.splice(index, 1);
    });
  }
}
