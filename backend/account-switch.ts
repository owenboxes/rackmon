import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

type Ai = 'claude' | 'codex';
export type Account = {id: string; agent: Ai};
export type Reading = {at: number; five_hour?: {percent: number; resetAt?: number}; seven_day?: {percent: number; resetAt?: number}};
export type Block = {account: string; agent: Ai; at: number; resetAt?: number; reason: 'limit'};
type Decision = {kind: 'stay'; account: string; blocked?: boolean; reason?: string} |
  {kind: 'switch'; account: string} | {kind: 'wait'; until?: number; accounts: string[]};
const accountId = (id: string) => typeof id === 'string' && /^account:[a-z0-9][a-z0-9-]{0,52}$/.test(id) && !id.startsWith('account:sk-');
const instant = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000;

export function accountName(id: string) {
  if (!accountId(id)) throw Error('설정의 계정 번호를 확인하세요.');
  return 'aw-'+id.slice(8);
}

export function readingBlock(account: Account, reading: Reading | undefined, clock: () => number): Block | undefined {
  const now = clock();
  if (!reading || !instant(reading.at) || reading.at > now || now-reading.at > 600000) return;
  const full = [reading.five_hour, reading.seven_day].filter(w => w?.percent === 100 &&
    (w.resetAt === undefined || !instant(w.resetAt) || w.resetAt > now));
  if (!full.length) return;
  return {account: account.id, agent: account.agent, at: reading.at, reason: 'limit',
    resetAt: full.every(w => instant(w!.resetAt)) ? Math.max(...full.map(w => w!.resetAt!)) : undefined};
}

// A rejection without a reset time ends after five hours, so that one real call can find out again.
export const blockEnd = (block: Block) => block.resetAt ?? block.at+5*3600000;

// No sandbox or model selection: callers pass accounts for exactly one AI.
export function decideAccount(input: {accounts: Account[]; current: string; enabled?: boolean;
  blocks: Block[]; readings: Record<string, Reading | undefined>}, clock: () => number): Decision {
  const {accounts, current, blocks, readings, enabled = false} = input;
  const now = clock();
  if (!accounts.length || new Set(accounts.map(a => a.agent)).size !== 1 || !accounts.some(a => a.id === current))
    throw Error('같은 AI의 등록된 계정을 확인하세요.');
  const blocked = accounts.filter(a => blocks.some(b => b.account === a.id && b.agent === a.agent &&
    blockEnd(b) > now) || !!readingBlock(a, readings[a.id], () => now));
  if (!blocked.some(a => a.id === current)) return {kind: 'stay', account: current};
  if (enabled !== true) return {kind: 'stay', account: current, blocked: true, reason: '계정 한도에 도달했고 자동 전환이 꺼져 있습니다.'};
  const start = accounts.findIndex(a => a.id === current);
  for (let n = 1; n < accounts.length; n++) {
    const a = accounts[(start+n)%accounts.length];
    if (!blocked.some(b => b.id === a.id)) return {kind: 'switch', account: a.id};
  }
  const resets = [...blocks, ...accounts.flatMap(a => readingBlock(a, readings[a.id], () => now) ?? [])]
    .filter(b => accounts.some(a => a.id === b.account && a.agent === b.agent) && blockEnd(b) > now)
    .map(blockEnd);
  return {kind: 'wait', accounts: blocked.map(a => a.id), until: resets.length ? Math.min(...resets) : undefined};
}

// sbx documents --quiet as names only. Do not request JSON or credential fields.
export function registeredAccounts(): Promise<string[]> {
  return new Promise((resolve, reject) => execFile('sbx', ['secret', 'ls', '--global', '--quiet'],
    {windowsHide: true, timeout: 15000, maxBuffer: 1024*1024}, (error, stdout) => {
      if (error) return reject(Error('등록된 계정 이름을 확인하지 못했습니다.'));
      resolve(stdout.split(/\r?\n/).map(s => s.trim()).filter(s => /^aw-[a-z0-9-]+$/.test(s)));
    }));
}

export class AccountBlocks {
  constructor(private file: string) {mkdirSync(dirname(file), {recursive: true});}

  read(): Block[] {
    if (!existsSync(this.file)) return [];
    try {
      const rows: Block[] = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!Array.isArray(rows) || !rows.every(b => (accountId(b.account) || b.account === 'codex-pc') &&
          ['claude', 'codex'].includes(b.agent) && instant(b.at) &&
          (b.resetAt === undefined || instant(b.resetAt)) && b.reason === 'limit')) throw Error();
      return rows.map(({account, agent, at, resetAt, reason}) => ({account, agent, at, resetAt, reason}));
    } catch {throw Error('계정 한도 기록을 읽지 못했습니다. 파일을 확인하세요.');}
  }

  async block(block: Block) {
    const {account, agent, at, resetAt, reason} = block;
    if ((!accountId(account) && account !== 'codex-pc') || !['claude','codex'].includes(agent) ||
        !instant(at) || (resetAt !== undefined && !instant(resetAt)) || reason !== 'limit') throw Error('계정 한도 정보를 확인하세요.');
    return this.update(rows => {
      const old = rows.find(b => b.account === account && b.agent === agent);
      // A later rejection without a timestamp cannot erase an already known reset.
      const knownReset = old?.resetAt !== undefined && old.resetAt > at ? old.resetAt : undefined;
      const merged = {account, agent, at: Math.max(at, old?.at ?? 0), reason,
        resetAt: knownReset === undefined ? resetAt : Math.max(knownReset, resetAt ?? 0)};
      return [...rows.filter(b => b.account !== account || b.agent !== agent), merged];
    });
  }

  async clearCodex(check: () => void) {
    return this.update(rows => {check(); return rows.filter(b => b.agent !== 'codex' || b.account !== 'codex-pc');});
  }

  private async update(change: (rows: Block[]) => Block[]) {
    const target = this.file+'.lock', owner = process.pid+'-'+randomUUID(), staging = target+'.'+owner;
    mkdirSync(staging); writeFileSync(join(staging, owner), '');
    const end = performance.now()+5000;
    let acquired = false;
    try {
      while (!acquired) {
        try {renameSync(staging, target); acquired = true;}
        catch (error) {
          if (!['EEXIST','ENOTEMPTY','EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
          try {
            const [holder] = readdirSync(target);
            if (holder) {
              const pid = Number(holder.split('-')[0]);
              if (Number.isSafeInteger(pid) && pid > 0) {
                try {process.kill(pid, 0);}
                catch (e) {if ((e as NodeJS.ErrnoException).code === 'ESRCH') unlinkSync(join(target, holder));}
              }
            }
            rmdirSync(target);
          } catch { /* A live owner or another collector retains the lock. */ }
          if (performance.now() >= end) throw Error('계정 한도 기록의 잠금을 확인하세요.');
          await delay(10);
        }
      }
      const rows = change(this.read());
      const tmp = this.file+'.'+randomUUID();
      writeFileSync(tmp, JSON.stringify(rows), {flush: true, mode: 0o600});
      renameSync(tmp, this.file);
    } finally {
      unlinkSync(join(acquired ? target : staging, owner));
      try {rmdirSync(acquired ? target : staging);} catch { /* A successor can already hold the lock. */ }
    }
  }
}
