import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync,
  truncateSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {validateModelId} from '../shared/model-settings.mjs';
import {bootSessionId} from './platform.js';
import {count, normalizeUsage, positive, priceUsage, totalTokens, type Usage} from '../shared/run-usage.mjs';

export type Limits = {tokens?: number | null; usd?: number | null; taskMs?: number | null; callMs?: number | null};
export type Call = {agent: string; session: string; id: string; model: string};
type Snapshot = Record<'input_tokens' | 'cached_input_tokens' | 'cache_write_input_tokens' | 'output_tokens', number>;
type Size = {tokens: number; usd: number};
type Pending = Size & {agent: string; session: string; model: string; start?: number; input?: number};
type Event =
  | {kind: 'open'; at: number}
  | {kind: 'reserve'; key: string; call: Pending}
  | {kind: 'start'; key: string; at: number; input: number}
  | {kind: 'end'; key: string; agent: string; session: string; tokens: number; usd: number | null;
      interrupted: boolean; snapshot?: Snapshot; partial: boolean}
  | {kind:'supplement';key:string;agent:string;tokens:number;usd:number|null;expectedTokens:number;expectedUsd:number}
  | {kind: 'codex'; agents: string[]}
  | {kind: 'warn' | 'partial' | 'reject' | 'recover'};

const zero = {input: 0, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0};
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const validId = (s: string) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(s);
const keyOf = (c: Call) => hash(c.session + '/' + c.id);
const instant = (n: number) => count(n) && n <= 8640000000000000;
const size = (n: unknown): n is number => count(n) && n <= 100_000_000;
const round = (n: number) => Number(n.toFixed(12));
const price = (model: string, u: Usage, at: number) => priceUsage(model, u, new Date(at).toISOString(), true);

// Wall time minus uptime can change while a writer is still alive. Use only
// boot identifiers supplied by the OS. Missing or unreadable IDs prove nothing.
type Read = (file: string, args: readonly string[]) => string;
const readProgram: Read = (file, args) => execFileSync(file, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000});

export function bootIdentity(platform: NodeJS.Platform = process.platform, read: Read = readProgram) {
  try {
    if (platform === 'darwin') {
      // Made once at each boot. kern.boottime would not do: it moves when the clock is set.
      const id = bootSessionId(read('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']));
      if (id) return hash(id);
    }
    if (platform === 'linux') {
      const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (/^[0-9a-f-]{36}$/.test(id)) return hash(id);
    }
    if (platform === 'win32' && process.env.SystemRoot) {
      const key = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters';
      const result = execFileSync(join(process.env.SystemRoot, 'System32', 'reg.exe'), ['query', key, '/v', 'BootId'],
        {windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000});
      const id = /BootId\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(result);
      if (id) return hash(String(parseInt(id[1], 16)));
    }
  } catch { /* Fall back to PID liveness and manual recovery. */ }
  return '';
}
// Read when a lock first needs it, and again until it is read: on a busy PC reg.exe can take seconds.
let known = '';
const bootId = () => known ||= bootIdentity();

// Publish a populated directory atomically. A competing stale-lock collector can
// only remove the exact owner it saw. Signal zero is a liveness query only.
function lock(file: string) {
  const dir = file + '.lock', owner = process.pid + '-' + randomUUID(), temp = dir + '.' + owner;
  const boot = bootId();
  mkdirSync(temp, {recursive: true});
  writeFileSync(join(temp, owner), boot);
  let reason = '한도 장부를 다른 프로그램이 사용 중이거나 잠글 수 없습니다.';
  try {
    if (existsSync(dir)) {
      const [holder] = readdirSync(dir);
      if (holder) {
        const pid = Number(holder.split('-')[0]);
        if (!count(pid) || !pid) throw new Error();
        const previous = readFileSync(join(dir, holder), 'utf8');
        let stale = !!boot && /^[a-f0-9]{64}$/.test(previous) && previous !== boot;
        if (!stale) {
          try { process.kill(pid, 0); }
          catch (error) { stale = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
        }
        if (!stale) {
          reason = `한도 장부가 사용 중일 수 있습니다. PID ${pid}의 프로그램을 확인하세요. 이 장부를 사용하는 프로그램이 없을 때만 장부 파일 이름 뒤에 .lock이 붙은 폴더를 삭제하세요.`;
          throw new Error();
        }
        unlinkSync(join(dir, holder));
      }
      rmdirSync(dir);
    }
    renameSync(temp, dir);
  } catch {
    unlinkSync(join(temp, owner));
    rmdirSync(temp);
    throw new Error(reason);
  }
  return () => {
    unlinkSync(join(dir, owner));
    try { rmdirSync(dir); } catch { /* another opener may already own it */ }
  };
}

export class LimitLedger {
  private readonly file: string;
  private readonly limits: Limits;
  private unlock?: () => void;
  private bytes = 0;
  private digest = '';
  private since = 0;
  private warned = false;
  private partial = false;
  private rejected = 0;
  private tokens = 0;
  private usd = 0;
  private unknownPrice = false;
  private pending = new Map<string, Pending>();
  private sessions = new Set<string>();
  private totals = new Map<string, {key: string; snapshot: Snapshot; baseline?: Snapshot}>();
  private recorded = new Map<string, Size & {interrupted: boolean; agent: string}>();
  private supplements=new Map<string,Size&{agent:string}>();
  private unknown = 0;
  private stopped = new Set<string>();
  private history = new Map<string, {calls: Map<string, Size>; last: Size; growth: Size}>();

  // The path identifies one task. Only the host supplies limits and timestamps (ms).
  constructor(file: string, limits: Limits, now: number) {
    if (!instant(now) || [limits.tokens, limits.taskMs, limits.callMs].some(n => n != null && !count(n)) ||
        (limits.usd != null && !positive(limits.usd))) throw new Error('한도 또는 시각이 잘못되었습니다.');
    this.file = file;
    this.limits = {...limits};
    try {
      mkdirSync(dirname(file), {recursive: true});
      this.unlock = lock(file);
      if (!existsSync(file) && !existsSync(file + '.head')) {
        this.save({kind: 'open', at: now});
        return;
      }
      const head = JSON.parse(readFileSync(file + '.head', 'utf8'));
      const data = readFileSync(file);
      if (!count(head.bytes) || !head.bytes || head.bytes > data.length) throw new Error();
      const lines = data.subarray(0, head.bytes).toString('utf8').split(/\r?\n/);
      if (lines.pop() !== '') throw new Error();
      for (const line of lines) {
        this.digest = hash(this.digest + line);
        this.apply(JSON.parse(line));
      }
      if (this.digest !== head.digest) throw new Error();
      this.bytes = head.bytes;
      if (data.length > this.bytes) truncateSync(file, this.bytes);
      if (this.pending.size) this.save({kind: 'recover'});
    } catch (error) {
      if (!this.unlock && error instanceof Error && error.message.startsWith('한도')) throw error;
      this.close();
      throw new Error('한도 장부를 읽을 수 없습니다. 파일을 확인하세요.');
    }
  }

  close() {
    this.unlock?.();
    this.unlock = undefined;
  }

  // A flushed append becomes visible only after the small commit marker is replaced.
  private save(event: Event) {
    if (!this.unlock) throw new Error('한도 장부가 닫혔습니다.');
    const line = JSON.stringify(event);
    this.digest = hash(this.digest + line);
    this.bytes += Buffer.byteLength(line) + 1;
    try {
      appendFileSync(this.file, line + '\n', {flush: true});
      writeFileSync(this.file + '.tmp', JSON.stringify({bytes: this.bytes, digest: this.digest}), {flush: true});
      renameSync(this.file + '.tmp', this.file + '.head');
      this.apply(event);
    } catch {
      this.close();
      throw new Error('한도 장부를 저장하지 못했습니다. 작업을 멈추세요.');
    }
  }

  private apply(e: Event) {
    switch (e.kind) {
      case 'open': this.since = e.at; return;
      case 'warn': this.warned = true; return;
      case 'partial': this.partial = true; return;
      case 'reject': this.rejected++; this.partial = true; return;
      case 'supplement': {
        const old=this.supplements.get(e.key)??{tokens:0,usd:0};
        this.tokens=Math.max(0,this.tokens+e.tokens-old.tokens);this.usd=Math.max(0,round(this.usd+(e.usd??0)-old.usd));
        this.unknownPrice ||= e.usd===null;
        this.supplements.set(e.key,{tokens:e.tokens,usd:e.usd??0,agent:e.agent});
        this.updateHistory(e.agent,e.key,{tokens:e.expectedTokens,usd:e.expectedUsd});return;
      }
      case 'reserve':
        this.sessions.add(e.call.session);
        this.stopped.delete(e.call.agent);
        this.pending.set(e.key, e.call);
        return;
      case 'start': {
        const call = this.pending.get(e.key)!;
        call.start = e.at;
        call.input = e.input;
        return;
      }
      case 'recover':
        for (const [key, call] of this.pending) {
          if (call.start != null) {
            this.apply(this.interruption(key, call));
            this.stopped.add(call.agent);
          }
        }
        this.pending.clear();
        return;
      case 'codex':
        for (const agent of e.agents) {
          if (this.stopped.has(agent)) continue;
          this.stopped.add(agent);
          const active = [...this.pending].filter(([,c]) => c.agent === agent);
          const current = active.find(([,c]) => c.start != null) ?? active[0];
          if (current) this.apply(this.interruption(...current));
          else this.unknown++;
          for (const [key] of active) this.pending.delete(key);
        }
        return;
      case 'end': {
        this.pending.delete(e.key);
        this.partial ||= e.partial || !this.sessions.has(e.session);
        this.sessions.add(e.session);
        if (e.snapshot) {
          const prev = this.totals.get(e.session);
          const baseline = prev?.key === e.key ? prev.baseline : prev?.snapshot;
          this.totals.set(e.session, {key: e.key, snapshot: e.snapshot, baseline});
        }
        const old = this.recorded.get(e.key);
        const tokens = Math.max(old?.tokens ?? 0, e.tokens);
        const usd = Math.max(old?.usd ?? 0, e.usd ?? 0);
        this.tokens += tokens - (old?.tokens ?? 0);
        this.usd = round(this.usd + (usd - (old?.usd ?? 0)));
        this.unknownPrice ||= e.usd === null;
        this.unknown += Number(e.interrupted) - Number(old?.interrupted ?? false);
        this.recorded.set(e.key, {tokens, usd, interrupted: e.interrupted, agent: e.agent});
        if (!e.interrupted) this.updateHistory(e.agent, e.key, {tokens, usd});
      }
    }
  }

  private updateHistory(agent: string, key: string, current: Size) {
    const h = this.history.get(agent);
    if (!h) {
      this.history.set(agent, {calls: new Map([[key, current]]), last: current, growth: {tokens: 0, usd: 0}});
      return;
    }
    const correction = h.calls.has(key);
    h.calls.set(key, current);
    // Only corrections can invalidate an earlier maximum. Map retains completion order.
    if (correction) {
      h.growth = {tokens: 0, usd: 0};
      h.last = h.calls.values().next().value!;
    }
    for (const value of correction ? h.calls.values() : [current]) {
      h.growth.tokens = Math.max(h.growth.tokens, value.tokens - h.last.tokens);
      h.growth.usd = Math.max(h.growth.usd, round(value.usd - h.last.usd));
      h.last = value;
    }
  }

  private reject(): never {
    this.save({kind: 'reject'});
    throw new Error('호출 정보나 사용량이 잘못되었습니다.');
  }

  private validate(c: Call, now: number) {
    if (!c || Array.isArray(c) || !validId(c.id) || !validId(c.session) || !validId(c.agent) ||
        !validateModelId('claude', c.model).ok || !instant(now)) this.reject();
    const key = keyOf(c);
    const known = this.pending.get(key) ?? this.recorded.get(key) ?? this.supplements.get(key);
    if (known && known.agent !== hash(c.agent)) this.reject();
    return key;
  }

  private interruption(key: string, call: Pending): Event {
    const tokens = call.input ?? 0;
    const usd = price(call.model, {...zero, input: tokens}, call.start ?? this.since).usd;
    return {kind: 'end', key, agent: call.agent, session: call.session, tokens, usd, interrupted: true, partial: false};
  }

  interrupt(c: Call) {
    const key = this.validate(c, this.since), call = this.pending.get(key);
    if (call) this.save(this.interruption(key, call));
    else if (!this.recorded.has(key)) this.reject();
  }

  stopCodex(agents: string[]) {
    if (!Array.isArray(agents) || agents.length > 5 || !agents.every(validId)) this.reject();
    this.save({kind: 'codex', agents: [...new Set(agents.map(hash))]});
  }

  unregistered() { this.save({kind: 'partial'}); }

  /** Only the provisional part may shrink. Identified transcript messages remain immutable. */
  supplement(c:Call,expected:Usage,covered:Usage,usd:number|null,coveredUsd:number,now:number){
    const key=this.validate(c,now);
    const fields=['input','cached','cacheWrite','output'] as const;
    if(!fields.every(k=>size(expected[k])&&size(covered[k]))||!size(totalTokens(expected))||usd!==null&&!positive(usd)||!positive(coveredUsd))this.reject();
    const tokens=fields.reduce((sum,k)=>sum+Math.max(0,expected[k]!-covered[k]!),0);
    if(!size(tokens))this.reject();
    const amount=usd===null?null:round(Math.max(0,usd-coveredUsd));
    const old=this.supplements.get(key);
    if(old&&old.tokens===tokens&&amount===old.usd)return;
    this.save({kind:'supplement',key,agent:hash(c.agent),tokens,usd:amount,expectedTokens:totalTokens(expected)!,expectedUsd:usd??0});
  }

  private threshold(fraction: number) {
    const {tokens, usd} = this.limits;
    if (tokens != null && this.tokens >= fraction * tokens) return 'tokens';
    if (usd != null && (this.usd >= fraction * usd || (this.usd > 0 && this.usd >= round(fraction * usd)))) return 'usd';
    return null;
  }

  private reason(now: number) {
    if (!instant(now)) this.reject();
    const {taskMs, callMs, usd} = this.limits;
    if (taskMs != null && now - this.since >= taskMs) return 'task';
    if (callMs != null && [...this.pending.values()].some(c => c.start != null && now - c.start >= callMs)) return 'call';
    if (usd != null && this.unknownPrice) return 'unknown-price';
    return this.threshold(0.9);
  }

  check(now: number) {
    const stop = this.reason(now);
    const warn = !this.warned && !!this.threshold(0.8);
    if (warn) this.save({kind: 'warn'});
    return {warn, stop, tokens: this.tokens, usd: this.unknownPrice || this.unknown ? null : this.usd, knownUsd: this.usd,
      unknown: this.unknown, partial: this.partial || !!this.unknown || this.unknownPrice, rejected: this.rejected};
  }

  reserve(c: Call, now: number) {
    const key = this.validate(c, now);
    if (this.pending.has(key) || this.recorded.has(key)) return {ok: false, reason: '이미 처리한 호출입니다.'};
    const stop = this.reason(now);
    if (stop) return {ok: false, reason: '한도에 도달했거나 비용을 확인할 수 없습니다.', stop};
    const {tokens, usd} = this.limits;
    if (usd != null && price(c.model, zero, now).usd === null) return {ok: false, reason: '모델 단가를 알 수 없습니다.'};
    const agent = hash(c.agent), h = this.history.get(agent);
    // Cold start: one share per possible team member (coordinator + four workers).
    const call = {agent, session: hash(c.session), model: c.model,
      tokens: h ? h.last.tokens + h.growth.tokens : Math.ceil((tokens ?? 0) / 5),
      usd: h ? h.last.usd + h.growth.usd : (usd ?? 0) / 5};
    let projected = this.tokens + call.tokens, cost = this.usd + call.usd;
    for (const p of this.pending.values()) {
      projected += Math.max(p.tokens, p.input ?? 0);
      cost += Math.max(p.usd, price(p.model, {...zero, input: p.input ?? 0}, p.start ?? now).usd ?? 0);
    }
    if (tokens != null && projected > tokens) return {ok: false, reason: '예상 토큰이 한도를 넘습니다.'};
    if (usd != null && round(cost) > usd) return {ok: false, reason: '예상 비용이 한도를 넘습니다.'};
    this.save({kind: 'reserve', key, call});
    return {ok: true} as const;
  }

  start(c: Call, now: number, input = 0) {
    const key = this.validate(c, now), call = this.pending.get(key);
    if (!call || call.model !== c.model || !size(input)) this.reject();
    if (this.limits.usd != null && price(c.model, zero, now).usd === null) throw new Error('모델 단가를 알 수 없습니다.');
    if (call.start == null) this.save({kind: 'start', key, at: now, input});
  }

  // Use the same identity for live and historical messages. Unreserved sessions
  // can add usage, but mark the result as incomplete.
  complete(c: Call, usage: Usage, now: number) {
    const key = this.validate(c, now);
    if (!usage || Array.isArray(usage) || !size(usage.input) || !size(usage.cached) || !size(usage.cacheWrite) ||
        !size(usage.output) || (usage.cacheWrite1h !== null &&
        (!size(usage.cacheWrite1h) || usage.cacheWrite1h > usage.cacheWrite))) this.reject();
    this.finish(c, key, usage, now);
  }

  cumulative(c: Call, values: Snapshot, now: number) {
    const key = this.validate(c, now);
    if (!values || Array.isArray(values)) this.reject();
    const {input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens} = values;
    const snapshot = {input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens};
    if (!Object.values(snapshot).every(n => count(n) && n <= 10_000_000_000) ||
        cached_input_tokens + cache_write_input_tokens > input_tokens) this.reject();
    const last = this.totals.get(hash(c.session)), previous = last?.snapshot;
    if (previous && input_tokens <= previous.input_tokens && output_tokens <= previous.output_tokens &&
        cached_input_tokens <= previous.cached_input_tokens && cache_write_input_tokens <= previous.cache_write_input_tokens) return;
    if (last?.key !== key && this.recorded.get(key)?.interrupted === false) return;
    const usage = normalizeUsage('codex', [snapshot], last?.key === key ? last.baseline : previous);
    if (!size(totalTokens(usage))) this.reject();
    this.finish(c, key, usage, now, snapshot);
  }

  private finish(c: Call, key: string, usage: Usage, now: number, snapshot?: Snapshot) {
    const old = this.recorded.get(key);
    const call = this.pending.get(key);
    const tokens = totalTokens(usage);
    if (!size(tokens)) this.reject();
    if (old?.interrupted && tokens < old.tokens) return;
    const at = call?.start ?? now;
    const cost = price(c.model, usage, at);
    const input = call?.input ?? 0;
    const short = tokens < input;
    const floor = short && call ? price(call.model, {...zero, input}, at).usd : 0;
    const usd = cost.usd === null || floor === null ? null : Math.max(cost.usd, floor);
    if (old && !old.interrupted && tokens <= old.tokens && (usd ?? 0) <= old.usd && !snapshot) return;
    this.save({kind: 'end', key, agent: hash(c.agent), session: hash(c.session), tokens: Math.max(input, tokens), usd,
      interrupted: false, snapshot, partial: short || cost.quality === 'partial'});
  }
}
