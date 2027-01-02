import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {AuditEntry, Auditor} from './auditor.js';
import {Admission,shareAdmission} from './admission.js';
import {openGuard, recoverAgents, type CliHashes} from './guest-guard.js';
import {LimitLedger, type Call, type Limits} from './limit-ledger.js';
import {Sandbox, type Size} from './sandbox.js';
import {CheckError, SandboxFiles} from './sandbox-files.js';
import {SandboxTools,toolsPreparationReason,type ToolsPreparationProgress} from './sandbox-tools.js';
import {appendRun, normalizeUsage, priceUsage, type RunRecord} from './run-records.js';
import {count, emptyUsage, totalTokens, type Usage} from '../shared/run-usage.mjs';
import {EFFORTS, supportedEfforts, resolve as resolveModel, validateModelId, type Effort} from '../shared/model-settings.mjs';
import {effectiveLimits} from '../shared/org.mjs';
import {readOrg} from './org-store.js';
import {identifier, runCli, type Cli, type Rates, type Snapshot} from './agent-runner-cli.js';
import {readHistory, type History} from './agent-runner-history.js';
import {usageStore, type UsageStore} from './account-usage.js';
import {AccountBlocks, accountName, blockEnd, decideAccount, readingBlock, registeredAccounts, type Block, type Reading} from './account-switch.js';
import {comparable} from './plan.js';
import {commandName,commandNotRun,commandClean,type ModelTotals} from './claude-commands.js';
import type {CliCommand,CliCommandInfo,OrderView} from '../shared/app-api.js';

// effort belongs to the configured model: an agent moved to the other company runs with that CLI's own default.
type Agent = {role: string; cli: Cli; model: string; effort?: Effort; prompt: string; account?: string; handoff?: string};
export type Task = {
  id: string; tenant: string; team: string; base: string; owns: string[]; check: string[]; agents: Agent[];
  limits?: Limits; size?: Partial<Size>; teamsRunning?: number | null; accounts?: string[];
  accountSwitch?: {claude?: boolean; codex?: boolean};
  // Set for a team without a container: the worktree its agents work in.
  folder?: string;
  // Set by a goal: such a task is audited while it runs, and may come without a check command.
  goal?: string; title?: string; difficulty?: 'low' | 'mid' | 'high';
  // Sent instead of the first prompt to an agent that already has a session.
  followUp?: string;
  rework?: number; lessons?: string[];
};
// What is needed to read the files of a task again, also after a restart.
// The check command is not kept: command bodies are never written to the state file.
type Source = Pick<Task, 'base' | 'owns'> & Partial<Pick<Task, 'tenant' | 'check' | 'size' | 'teamsRunning'>>;
type Change = {model: string; cli: Cli; context?: number; handoff?: boolean; effort?: string};
type CommandUsage={id:string;start:number;end:number;before:string[];messages?:string[];models:Record<string,{usage:Usage;usd:number|null}>};
type Session = {key: string; role: string; session?: string; aliases: Record<string, string>; total?: Snapshot;commandUsage?:CommandUsage[]};
type Member = Session & {cli: Cli; model: string; effort?: string; context: number; pending?: Change; rates?: Rates; account?: string; active?: boolean; notice?: string;
  claudeTotals?:{models:ModelTotals;usd?:number};
  /** A fixed sentence about the current step. Never a command or a file's text. */
  doing?: string};
type State = {
  status: 'running' | 'waiting' | 'paused' | 'failed' | 'stopped' | 'pass'; reason?: string; name?: string; hash?: string;
  audits?: (AuditEntry & {paused?: boolean})[]; auditsUsed?: number;
  // True once every agent that was started again kept its earlier session.
  sessionContinued?: boolean;
  pending?: {records: RunRecord[]; first: boolean};
  agents: Member[]; past: Session[]; config: string; verification?: string; limits: Limits; usage?: ReturnType<LimitLedger['check']>;
  windows?: Record<string, number>;
  awaitingCheck?: boolean;
  applied?: boolean;
  source?: Source;
  switches?: {at: number; reason: 'limit'; from: string; to: string}[];
  waitingAccounts?: {account: string; resetAt?: number}[];
  continueWith?: string;
  waitUntil?: number;
};
type Guard = Awaited<ReturnType<typeof openGuard>>;
type Watch = ReturnType<Auditor['watch']>;
export type Audit = (info: {task: Task; used: number; history: AuditEntry[]; onUsed: (used: number) => void;
  onPause: (entry: AuditEntry) => void; onStop: (entry: AuditEntry) => void}) =>
  Watch | undefined | Promise<Watch | undefined>;
export type Judge = (info: {task: Task; role: string; facts: AuditEntry; signal: AbortSignal;
  askTeam?: () => Promise<{decision: 'continue'|'change'|'stop'; instruction?: string} | undefined>}) =>
  Promise<{decision: 'continue'|'change'|'stop'; instruction?: string; by?: string; fallback?: string}>;
type Deps = {
  accounts: () => Promise<string[]>;
  usage?: Pick<UsageStore, 'keep' | 'begin'>;
  admission: Pick<Admission, 'reserve' | 'markRunning' | 'release'>;
  box: Pick<Sandbox, 'start' | 'stop' | 'create' | 'remove'>;
  tools: {check:(progress?:ToolsPreparationProgress)=>Promise<Buffer>;install: (name: string, resumed?: boolean) => Promise<CliHashes>};
  files: (task: Source) => {
    put: (name: string, agents: string[]) => Promise<unknown>;
    collect: (name: string, agent: string) => Promise<Buffer>;
    check: (patch: Buffer, tools: Buffer) => Promise<{ok: false;reason: string} | {ok: true;hash: string}>;
    diff: (patch: Buffer) => {files: string[]; diff: string};
  };
  recover: (name: string) => Promise<void>;
  history: (name: string) => Promise<History>;
  open: (name: string, hashes: CliHashes, alert: (reason: string) => void) => Promise<Guard>;
  audit?: Audit;
  judge?: Judge;
  prepareJudge?: (name: string) => Promise<void>;
  // Paths that differ from the base commit in one agent's folder.
  changed?: (name: string, agent: string) => Promise<string[]>;
};
const zero = {input: 0, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0};
const ref = (s: string, kind: string) => typeof s === 'string' && s.startsWith(kind+':') && identifier(s.slice(kind.length+1));
const folder = (i: number) => i ? 'worker'+i : 'main';
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
// The same digest of the bytes that SandboxFiles returns for a checked patch.
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
// Tool names only choose a fixed sentence; their arguments are never shown.
const step = ({tool, files, command}: {tool: string; files?: string[]; command?: string}) =>
  files?.length && !/^(?:read|grep|glob)$/i.test(tool) || /edit|write|patch|filechange/i.test(tool) ? '파일을 고치고 있습니다.'
    : command !== undefined || /bash|shell|command/i.test(tool) ? '명령을 실행하고 있습니다.'
    : /read|grep|glob|search/i.test(tool) ? '코드를 읽고 있습니다.' : '작업하고 있습니다.';
function save(file: string, data: unknown) {
  const tmp = file+'.'+randomUUID();
  writeFileSync(tmp, JSON.stringify(data), {flush: true, mode: 0o600});
  renameSync(tmp, file);
}
// Admission consults the sample synchronously, including reservations held by other processes.
function memoryReader(dir: string) {
  return (name: string) => {
    try {
      const sample = read(join(dir, name+'.memory'));
      const age = Date.now()-sample.at;
      return age>=0 && age<2500 ? sample.bytes : 0;
    } catch {return 0;}
  };
}
function modelAllowed(cli: Cli, model: string, limits: Limits) {
  if (!['codex', 'claude'].includes(cli) || !validateModelId(cli, model).ok || model === 'cli' || /^sk-/i.test(model))
    throw Error('에이전트와 모델 이름을 확인하세요.');
  if (limits.usd != null && priceUsage(model, zero).usd === null) throw Error('모델 단가를 알 수 없습니다.');
}
function validate(t: Task, configured = true) {
  if (t.accountSwitch !== undefined && (!t.accountSwitch || typeof t.accountSwitch !== 'object' ||
      Array.isArray(t.accountSwitch) || Object.entries(t.accountSwitch).some(([key, value]) =>
        !['claude','codex'].includes(key) || typeof value !== 'boolean'))) throw Error('계정 자동 전환 설정은 참 또는 거짓으로 지정하세요.');
  if (t.accounts !== undefined && (!Array.isArray(t.accounts) || new Set(t.accounts).size !== t.accounts.length))
    throw Error('계정 목록을 확인하세요.');
  if (!ref(t.id, 'task') || !ref(t.team, 'team') || !ref(t.tenant, 'tenant') || !/^[a-f0-9]{40}$/.test(t.base) ||
      !Array.isArray(t.agents) || !t.agents.length || t.agents.length > 5 ||
      new Set(t.agents.map(a => a.role)).size !== t.agents.length) throw Error('과제와 에이전트 구성을 확인하세요.');
  if (!Array.isArray(t.owns) || !t.owns.length || !Array.isArray(t.check) || !t.check.length && !t.goal ||
      !t.check.every(arg => typeof arg === 'string')) throw Error('담당 파일과 검사 방법을 확인하세요.');
  for (const a of t.agents) {
    if (!ref(a.role, 'role') || typeof a.prompt !== 'string' || !a.prompt.trim()) throw Error('에이전트 지시문을 확인하세요.');
    if (configured && a.cli === 'claude' && !t.accounts?.length)
      throw Error('Claude 계정이 없습니다. 조직 설정의 accounts에 계정을 추가하고 sbx에 등록하세요.');
    if (configured && t.accounts) for (const id of t.accounts) accountName(id);
    if (configured && a.account !== undefined && (a.cli !== 'claude' || !t.accounts?.includes(a.account)))
      throw Error('등록된 계정 번호를 확인하세요.');
    if (a.effort !== undefined && !(EFFORTS as readonly string[]).includes(a.effort)) throw Error('에이전트의 추론 강도를 확인하세요.');
    modelAllowed(a.cli, a.model, t.limits ?? {});
  }
}

export function reconcile(ledger: LimitLedger, state: State, history: History) {
  if (history.partial) ledger.unregistered();
  const sessions = [...state.agents, ...state.past];
  for (const h of history) {
    try {
      const s = sessions.find(a => a.session === h.session);
      if (!s) ledger.unregistered();
      const call = {session: s?.key ?? h.session, agent: s?.role ?? 'other', model: h.model, id: s?.aliases[hash(h.id)] ?? h.id};
      if (h.total) {
        ledger.cumulative(call, h.total, Date.now());
        if (s && (!s.total || h.total.input_tokens+h.total.output_tokens > s.total.input_tokens+s.total.output_tokens)) s.total = h.total;
      } else if (h.usage) ledger.complete(call, h.usage, Date.now());
    } catch { ledger.unregistered(); }
  }
  if(!sessions.some(s=>s.commandUsage?.length))return;
  const messages=new Map<string,History[number]>(),messageCosts=new Map<string,number>();
  for(const h of history)if(h.usage){const key=hash([h.session,h.model,h.id]),old=messages.get(key);
    if(!old||(totalTokens(h.usage)??0)>(totalTokens(old.usage!)??0))messages.set(key,h);
    const amount=priceUsage(h.model,h.usage,h.at===undefined?undefined:new Date(h.at).toISOString(),true).usd;
    if(amount!==null)messageCosts.set(key,Math.max(messageCosts.get(key)??0,amount));
  }
  for(const s of sessions)for(const group of s.commandUsage??[]){
    const covered=new Map<string,{usage:Usage;usd:number}>(),seen=new Set<string>();
    for(const h of messages.values()){if(h.session!==s.session||!h.usage)continue;
      const key=hash([h.session,h.model,h.id]);if(seen.has(key)||group.before.includes(key))continue;seen.add(key);
      if(s.aliases[hash(h.id)])continue;
      if(h.at===undefined||h.source===undefined){ledger.unregistered();continue;}
      const identified=(s.commandUsage??[]).filter(g=>g.messages?.includes(key));
      const matches=identified.length?identified:(s.commandUsage??[]).filter(g=>h.at!>=g.start&&h.at!<=g.end&&!g.before.includes(key));
      if(matches.length!==1){if(matches.length>1||h.source==='sidechain')ledger.unregistered();continue;}
      if(matches[0]!==group)continue;
      const value=covered.get(h.model)??{usage:{...zero},usd:0};
      for(const k of Object.keys(zero) as (keyof Usage)[])value.usage[k]=value.usage[k]===null||h.usage[k]===null?null:value.usage[k]+h.usage[k];
      const cost=messageCosts.get(key);
      if(cost===undefined)ledger.unregistered();else value.usd+=cost;
      covered.set(h.model,value);
    }
    for(const [model,value] of Object.entries(group.models)){
      const found=covered.get(model)??{usage:{...zero},usd:0};
      if((totalTokens(found.usage)??Infinity)>(totalTokens(value.usage)??0))ledger.unregistered();
      if((['input','cached','cacheWrite','output'] as const).some(k=>(found.usage[k]??0)>(value.usage[k]??0)))ledger.unregistered();
      if(value.usd!==null&&found.usd>value.usd+1e-12)ledger.unregistered();
      // Missing transcript counts never reduce a supplement. Identified message usage was billed above.
      const usage={...found.usage};for(const k of Object.keys(zero) as (keyof Usage)[])usage[k]??=0;
      ledger.supplement({agent:s.role,session:s.key,id:group.id+'-'+hash(model).slice(0,16),model},value.usage,usage,value.usd,found.usd,Date.now());
    }
  }
}

type CommandQueued={command:CliCommand;update:(value:Pick<OrderView,'delivered'|'reason'|'result'>)=>void;result?:{ok:boolean;text:string};reason?:string;started?:boolean;limited?:boolean;auditStopped?:boolean};
type CommandRole={cli:Cli;closed:boolean;commands?:CliCommandInfo[];queue:CommandQueued[];current?:CommandQueued};

export class TeamRunner {
  // Running tasks of this process and the way to reach each of their agents.
  private live = new Map<string, Map<string, (text: string) => Promise<boolean>>>();
  private commandLive=new Map<string,Map<string,CommandRole>>();
  constructor(private dir: string, private deps: Deps) { mkdirSync(dir, {recursive: true}); }

  // Saved bytes are used only while they still match the recorded check.
  private saved(path: string, expected: string) {
    const patch = readFileSync(path);
    if (digest(patch) !== expected) throw Error('저장한 변경분이 검사한 것과 다릅니다.');
    return patch;
  }

  // The changed files and a readable diff of the checked bytes, for the approval step.
  changes(id: string) {
    const file = this.path(id), state: State = read(file);
    if (state.status !== 'pass' || !state.hash || !state.source) throw Error('검사를 통과한 변경분이 없습니다.');
    const patch = this.saved(file+(state.applied ? '.applied' : '.patch'), state.hash);
    return {hash: state.hash, ...this.deps.files(state.source).diff(patch)};
  }

  // Runs the check once on a commit, here the merged result of a work. No model is called.
  async checkApplied(task: Pick<Task, 'tenant' | 'base' | 'check' | 'size' | 'teamsRunning'>):
    Promise<{status: 'pass' | 'waiting' | 'failed'; reason?: string}> {
    const files = this.deps.files({...task, owns: []});
    try {
      const result = await files.check(Buffer.from(JSON.stringify([task.base])), await this.deps.tools.check());
      return result.ok ? {status: 'pass'} : {status: 'waiting', reason: result.reason};
    } catch (error) {
      // A sandbox that could not run is not a failed check.
      if (!(error instanceof CheckError)) throw error;
      return {status: 'failed', reason: '새 샌드박스에서 최종 검사를 통과하지 못했습니다.'};
    }
  }

  // The approved bytes as rows, with the commit the agents started from. Landing puts them into the work's line.
  patch(id: string, approvedHash: string) {
    const file = this.path(id), state: State = read(file);
    if (state.status !== 'pass' || state.hash !== approvedHash || !state.source) throw Error('검사와 승인이 끝난 변경분을 찾지 못했습니다.');
    const [base, ...rows] = JSON.parse(this.saved(file+(state.applied ? '.applied' : '.patch'), approvedHash).toString('utf8'));
    if (base !== state.source.base) throw Error('저장한 변경분이 검사한 것과 다릅니다.');
    return {base: base as string, rows: rows as [string, string, string][]};
  }

  // Marks a task whose patch is in its work's line. Nothing is written into the user's folder here.
  async apply(id: string, approvedHash: string) {
    const file = this.path(id);
    if (!existsSync(file)) throw Error('검사와 승인이 끝난 변경분을 찾지 못했습니다.');
    // Share run()'s exclusive task lock until cleanup finishes.
    const ledger = new LimitLedger(file+'.ledger', read(file).limits, Date.now());
    try {
      const state: State = read(file);
      if (state.applied || state.status !== 'pass' || state.hash !== approvedHash || !state.source)
        throw Error('검사와 승인이 끝난 변경분을 찾지 못했습니다.');
      this.saved(file+'.patch', approvedHash);
      state.applied = true;
      save(file, state);
      // No longer waiting for approval.
      renameSync(file+'.patch', file+'.applied');
      if (state.name) {
        try {
          await this.deps.box.remove(state.name, true);
          delete state.name;
        } catch {
          state.reason = '변경분은 합쳤지만 샌드박스를 삭제하지 못했습니다.';
        }
        save(file, state);
      }
      return state;
    } finally {ledger.close();}
  }

  // Delivers text to an agent that is working now. false: not working, or its CLI takes no message.
  async order(id: string, role: string, text: string) {
    return await this.live.get(id)?.get(role)?.(text) === true;
  }
  commands(id:string,role?:string):CliCommandInfo[]{
    const roles=this.commandLive.get(id);
    const active=[...roles?.entries()??[]].filter(([name,r])=>r.cli==='claude'&&!r.closed&&(role===undefined||role===name));
    if(active.some(([,r])=>r.commands===undefined))throw Error('Claude가 아직 명령어 목록을 알려 주지 않았습니다. 잠시 뒤 다시 읽으세요.');
    return structuredClone([...new Map(active.flatMap(([,r])=>r.commands??[]).map(c=>[c.name,c])).values()]);
  }
  command(id:string,role:string,value:CliCommand,update:CommandQueued['update']){
    const active=this.commandLive.get(id)?.get(role);
    if(!active||active.closed||active.cli!=='claude')return {delivered:false as const,reason:'지금 이 에이전트에게 명령어를 실행할 수 없습니다.'};
    if(!value||!commandName.test(value.name)||typeof value.args!=='string'||value.args.length>1000||/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value.args)||!active.commands?.some(c=>c.name===value.name))return {delivered:false as const,reason:'이 에이전트가 알려 준 명령어와 한 줄 인자를 확인하세요.'};
    active.queue.push({command:{...value},update});return {delivered:false as const,reason:'다음 차례에 전달합니다.'};
  }

  private path(id: string) {
    if (!ref(id, 'task')) throw Error('과제 번호를 확인하세요.');
    return join(this.dir, id.slice(5)+'.json');
  }

  status(id: string): State {
    const file = this.path(id);
    const state: State = read(file);
    for (const a of state.agents) {
      const change = file+'.model-'+a.role.slice(5);
      if (existsSync(change)) a.pending = read(change);
    }
    return state;
  }

  model(id: string, role: string, model: string, options: Partial<Omit<Change, 'model'>>={}) {
    const state = this.status(id), a = state.agents.find(a => a.role === role);
    if (!a) throw Error('에이전트를 찾지 못했습니다.');
    const {cli = a.cli, context = state.windows?.[hash(model)], handoff} = options;
    modelAllowed(cli, model, state.limits);
    if (cli !== a.cli && handoff !== true) throw Error('다른 회사로 바꾸려면 인계를 허용하세요.');
    if (context !== undefined && (!count(context) || (cli === a.cli && context < a.context))) throw Error('문맥 크기를 넘습니다. 요약 후 계속할지 결정하세요.');
    if (options.effort !== undefined && (typeof options.effort !== 'string' || options.effort !== '' && !supportedEfforts(cli, model)?.includes(options.effort as Effort))) throw Error('지원하지 않는 노력 값입니다.');
    save(this.path(id)+'.model-'+role.slice(5), {cli, model, context, handoff, ...(cli === a.cli && options.effort !== undefined ? {effort: options.effort} : {})});
    return this.status(id);
  }

  stop(id: string) {
    if (this.status(id).status === 'running') save(this.path(id)+'.stop', true);
  }

  recordAudit(id: string, decision: string) {
    const file = this.path(id), state: State = read(file);
    const entry = state.audits?.filter(a => a.paused).at(-1);
    if (state.status !== 'paused' || !entry) throw Error('일시 정지한 감사 기록이 없습니다.');
    entry.decision = decision;
    save(file, state);
  }

  private runningCodex(except: string) {
    const others: string[] = [];
    for (const entry of readdirSync(this.dir)) {
      if (!entry.endsWith('.json') || entry === except.slice(5)+'.json') continue;
      if (!ref('task:'+entry.slice(0,-5), 'task')) continue;
      let state: State;
      try {state = read(join(this.dir, entry));}
      catch {throw Error('다른 팀의 실행 상태를 확인하지 못했습니다.');}
      if (state.agents.some(a => a.cli === 'codex' && (state.status === 'running' || a.active))) others.push('task:'+entry.slice(0,-5));
    }
    return others;
  }

  async confirmCodexLogin(id: string) {
    const file = this.path(id), state = this.status(id);
    // The task lock prevents confirmation from racing this team's resume.
    const ledger = new LimitLedger(file+'.ledger', state.limits, Date.now());
    try {
      await this.blocks().clearCodex(() => {
        const current = this.status(id);
        if (current.status !== 'waiting' || !current.agents.some(a => a.cli === 'codex'))
          throw Error('한도로 대기 중인 Codex 팀에서만 로그인 변경을 확인하세요.');
        const others = this.runningCodex(id);
        if (others.length) throw Error('같은 Codex 로그인을 쓰는 팀의 차례가 끝날 때까지 기다리세요: '+others.join(', '));
      });
    } finally {ledger.close();}
  }

  // Not a .json name, so that the task list never takes it for a task.
  private blocks() {
    const file = join(this.dir, 'account-blocks.dat'), old = join(this.dir, 'account-blocks.json');
    if (existsSync(old) && !existsSync(file)) renameSync(old, file);
    return new AccountBlocks(file);
  }

  async run(task: Task, resume = false): Promise<State> {
    validate(task);
    const file = this.path(task.id), {admission, box, tools} = this.deps;
    const config = hash([task.team, task.tenant, task.base, task.owns, task.agents.map(a => a.role), task.size]);
    const {tokens, usd} = task.limits ?? {};
    const taskMs = task.limits?.taskMs ?? 3600000, callMs = task.limits?.callMs ?? 600000;
    const limits = {tokens, usd, taskMs, callMs};
    const ledger = new LimitLedger(file+'.ledger', limits, Date.now());
    const blocks = this.blocks();
    const records: RunRecord[] = [];
    let guard: Guard | undefined, name = '', created = false, timer: NodeJS.Timeout | undefined, memory: NodeJS.Timeout | undefined;
    let stopped: Promise<void> | undefined, launchedAny = false;
    let watch: Watch | undefined, working = false, scanner: NodeJS.Timeout | undefined;
    const deadlines = new Map<string, number>();
    const controller = new AbortController();
    const warnings = new Map<string, () => void>();
    const messages = new Map<string, (text: string) => Promise<boolean>>();
    const children = new Map<string, AbortController>();
    const escalations = new Map<string, AuditEntry>();
    const instructions = new Map<string, string>();
    let questions = Promise.resolve();
    const memoryPath = (n: string) => join(this.dir, n+'.memory');
    try {
      const previous: State | undefined = existsSync(file) ? read(file) : undefined;
      if (previous?.applied) throw Error('이미 변경분을 적용한 과제입니다.');
      if ((resume && !previous) || (previous && (config !== previous.config ||
          (previous.verification && previous.verification !== hash(task.check))))) throw Error('같은 과제와 팀으로 재개하세요.');
      if (!resume && previous?.name) throw Error('이미 시작한 과제입니다. 재개하세요.');
      // Sessions that existed before this call, and the agents that reported one again.
      const before = new Map(resume ? previous!.agents.flatMap(a => a.session ? [[a.role, a.session] as const] : []) : []);
      const ready = new Set<string>();
      const state: State = previous ?? {config, limits, status: 'running', past: [], agents: task.agents.map(a => ({
        role: a.role, cli: a.cli, model: a.model, key: randomUUID(), aliases: {}, context: 0}))};
      state.limits = limits;
      state.verification = hash(task.check);
      state.source = {base: task.base, owns: task.owns};
      rmSync(file+'.patch', {force: true});
      state.status = 'running';
      delete state.reason;
      delete state.hash;
      delete state.waitingAccounts;
      delete state.continueWith;
      delete state.waitUntil;
      const persist = () => save(file, state);
      const wait = async () => {
        state.continueWith = 'run(task, true)';
        if (!guard && state.name) {
          try {
            await box.stop(state.name);
            ledger.stopCodex(state.agents.filter(a => a.cli === 'codex' && a.active).map(a => a.role));
            for (const a of state.agents) a.active = false;
            await admission.release(state.name);
            state.usage = ledger.check(Date.now());
          } catch {
            state.status = 'failed';
            state.reason = '이전 샌드박스의 정지와 예약 해제를 확인하지 못했습니다. 상태를 확인하세요.';
          }
        }
        persist();
        if (guard) {
          controller.abort();
          stopped ??= guard.stop();
        }
        return false;
      };
      const accountDecision = async (a: Member) => {
        if (a.cli === 'codex') {
          const block = blocks.read().find(b => b.agent === 'codex' && b.account === 'codex-pc' &&
            blockEnd(b) > Date.now());
          if (!block) return true;
          const others = this.runningCodex(task.id);
          state.status = 'waiting';
          state.reason = 'Codex 계정 한도에 도달했습니다. 저장하고 정지했습니다. 초기화를 기다리거나 모든 Codex 팀의 차례가 끝난 뒤 사용자가 로그인을 바꾸세요.'+
            (block.resetAt === undefined ? ' 초기화 시각을 모릅니다.' : '')+
            (others.length ? ' 같은 로그인을 쓰는 실행 중 과제: '+others.join(', ') : '');
          state.waitingAccounts = [{account: 'codex-pc', resetAt: block.resetAt}];
          state.waitUntil = blockEnd(block);
          return wait();
        }
        const accounts = task.accounts!.map(id => ({id, agent: 'claude' as const}));
        a.account ??= task.agents[state.agents.indexOf(a)].account ?? accounts[0].id;
        const decision = decideAccount({accounts, current: a.account, enabled: task.accountSwitch?.claude,
          blocks: blocks.read(), readings: {}}, Date.now);
        if (decision.kind === 'switch') {
          (state.switches ??= []).push({at: Date.now(), reason: 'limit', from: a.account, to: decision.account});
          a.account = decision.account; persist(); return true;
        }
        if (decision.kind === 'wait' || (decision.kind === 'stay' && decision.blocked)) {
          state.status = decision.kind === 'wait' ? 'waiting' : 'stopped';
          state.reason = decision.kind === 'stay' ? decision.reason : undefined;
          if (decision.kind === 'wait') state.reason = '모든 Claude 계정이 한도에 도달했습니다. 초기화까지 기다린 뒤 재개하세요.';
          const held = blocks.read().filter(b => b.agent === 'claude' && accounts.some(a => a.id === b.account) &&
            blockEnd(b) > Date.now());
          // Only real reset times are shown; the five hour guess is used to wake up.
          state.waitingAccounts = held.map(({account, resetAt}) => ({account, resetAt}));
          state.waitUntil = decision.kind === 'wait' ? decision.until : held[0] && blockEnd(held[0]);
          if (state.waitUntil === undefined || held.some(b => b.resetAt === undefined && blockEnd(b) === state.waitUntil))
            state.reason += ' 초기화 시각을 모릅니다.';
          return wait();
        }
        return true;
      };
      const check = () => {
        state.usage = ledger.check(Date.now());
        if (state.usage.warn) for (const warn of warnings.values()) warn();
        if (state.usage.stop || [...deadlines.values()].some(end => Date.now()>=end))
          halt(state.usage.stop === 'unknown-price' ? '단가를 확인할 수 없습니다.' : '한도에 도달했습니다. 한도를 올릴까요?');
        if (existsSync(file+'.stop')) halt('정지 요청을 받았습니다.');
        return !controller.signal.aborted && state.status === 'running';
      };
      function halt(reason: string, status: 'stopped' | 'paused' | 'failed' = 'stopped') {
        if (controller.signal.aborted) return;
        state.status = status;
        state.reason = reason;
        controller.abort();
        if (guard) stopped ??= guard.stop().catch (() => {state.reason = '감시기가 종료되어 샌드박스 상태를 확인하세요.';});
      }
      const changes = state.awaitingCheck ? [] : state.agents.map((a, i) => {
        const path = file+'.model-'+a.role.slice(5);
        const next: Change = existsSync(path) ? read(path) : {cli: a.cli, model: a.model};
        modelAllowed(next.cli, next.model, limits);
        if (next.cli === a.cli && next.context !== undefined && next.context < a.context) throw Error('문맥이 커졌습니다. 요약 후 계속할지 결정하세요.');
        if (next.cli !== a.cli && (!next.handoff || !task.agents[i].handoff?.trim())) throw Error('인계 메모와 허용이 필요합니다.');
        if (next.cli === 'codex' && task.agents[i].account) throw Error('Codex 계정은 여기서 바꿀 수 없습니다.');
        if (next.cli === 'claude' && !task.accounts?.length)
          throw Error('Claude 계정이 없습니다. 조직 설정의 accounts에 계정을 추가하고 sbx에 등록하세요.');
        return {path, next};
      });
      if (!state.awaitingCheck) for (const a of state.agents) if (!await accountDecision(a)) return state;
      // Judged again for the model in use: a changed model may not take the role's effort.
      const effortOf = (a: Member, model = a.model) => {
        const set = task.agents.find(s => s.role === a.role);
        const effort = a.effort !== undefined ? a.effort : set?.cli === a.cli ? set.effort : undefined;
        return effort ? resolveModel({agent: a.cli, task: {model, effort: effort as Effort}}).effortArg ?? undefined : undefined;
      };
      rmSync(file+'.stop', {force: true});
      const files = this.deps.files(task);
      // The first run builds the Linux tools in sandboxes of their own: before the team takes memory, or the two can
      // never fit together. Any other failure shows again at install and is reported there.
      let tooling = '';
      let preparationReason:string|undefined;
      const preparation:ToolsPreparationProgress=step=>{
        if(step!==null){preparationReason=state.reason=toolsPreparationReason(step);persist();}
        else if(preparationReason!==undefined&&state.reason===preparationReason){delete state.reason;preparationReason=undefined;persist();}
      };
      try{await this.deps.tools.check(preparation).catch(error => {if (/^Linux 도구 준비 대기 중/.test(error?.message)) tooling = error.message;});}
      finally{preparation(null);}
      if (tooling) {state.status = 'waiting'; state.reason = tooling; persist(); return state;}
      const reservation = await admission.reserve({tenant: task.tenant, teamsRunning: task.teamsRunning === undefined?2: task.teamsRunning,
        name: state.name, cpus: task.size?.cpus, memoryGB: task.size?.memoryGB}, memoryReader(this.dir));
      if (!reservation.ok) {
        state.status = 'waiting'; state.reason = reservation.reason; persist(); return state;
      }
      name = reservation.name;
      const fresh = !state.name;
      let failure = '팀을 시작하지 못했습니다. 샌드박스와 도구를 확인하세요.';
      const sync = async () => {
        try {reconcile(ledger, state, await this.deps.history(name));}
        catch {ledger.unregistered();}
      };
      try {
        if (fresh) {
          await box.create(name, task.size, changes.some(c => c.next.cli === 'codex')?'codex': 'claude');
          created = true;
        }
        await box.start(name);
        if (!fresh) {
          await this.deps.recover(name);
          ledger.stopCodex(state.agents.filter(a => a.active && a.cli === 'codex').map(a => a.role));
          for (const a of state.agents) a.active = false;
          await sync();
        }
        await admission.markRunning(name);
        const runAgents = async () => {
          const hashes = await tools.install(name, !fresh);
          if (fresh) await files.put(name, state.agents.slice(1).map((_, i) => folder(i+1)));
          guard = await this.deps.open(name, hashes, reason => {
            ledger.unregistered();
            halt(reason.includes('등록되지')?'등록되지 않은 CLI를 발견했습니다.': '감시를 확인하지 못했습니다.');
          });
          state.name = name;
          persist();
          let sampling = false;
          const sample = async () => {
            if (sampling || !guard || stopped) return;
            sampling = true;
            try { save(memoryPath(name), {at: Date.now(), bytes: await guard.memoryBytes()}); }
            catch {if (!stopped) halt('메모리를 확인하지 못했습니다.');}
            finally {sampling = false;}
          };
          await sample();
          memory = setInterval(sample, 1000);
          timer = setInterval(() => {try {check();} catch {halt('한도를 확인하지 못했습니다.');}}, 50);
          this.live.set(task.id, messages);
          const commandRoles=new Map(state.agents.map((a,i)=>[a.role,{cli:changes[i].next.cli,closed:false,queue:[]} as CommandRole]));
          this.commandLive.set(task.id,commandRoles);
          working = true;
          try {
            watch = task.goal && this.deps.audit ? await this.deps.audit({task, used: state.auditsUsed ?? 0, history: state.audits ?? [],
              onUsed: used => {state.auditsUsed = used; persist();},
              onStop: () => halt('실행 중 감사에서 금지된 동작을 발견해 중단했습니다.', 'failed'),
              // A verdict that arrives after the agents finished pauses nothing.
              onPause: entry => {
                if (!working || controller.signal.aborted) return;
                const role = entry.agent ?? task.agents[0].role;
                const command=commandRoles.get(role)?.current;
                if(command){command.auditStopped=true;command.reason=entry.rule==='repeat'?'같은 명령을 반복해 멈췄습니다.':'실행 중 감사에서 명령어를 멈췄습니다.';children.get(role)?.abort();return;}
                (state.audits ??= []).push(entry);
                if (entry.nudged) {
                  entry.running = children.has(role);
                  const text = entry.rule === 'repeat' ? '같은 명령을 반복했습니다. 다른 방법을 쓰거나 작업을 마치세요.'
                    : entry.rule === 'stall' ? '진전 없이 작업이 이어지고 있습니다. 다른 방법을 쓰거나 작업을 마치세요.'
                    : '비슷한 과제보다 토큰을 많이 썼습니다. 다른 방법을 쓰거나 작업을 마치세요.';
                  entry.delivered = false;
                  void messages.get(role)?.(text).then(ok => {entry.delivered = ok; persist();}).catch(() => {});
                } else if (children.has(role)) {
                  entry.paused = true; entry.agent = role;
                  escalations.set(role, entry); children.get(role)!.abort();
                }
                persist();
              }}) : undefined;
          } catch {halt('실행 중 감사를 준비하지 못했습니다.');}
          if (watch && this.deps.changed) {
            const seenByAgent = state.agents.map(() => new Set<string>());
            let scanning = false;
            scanner = setInterval(async () => {
              if (scanning || stopped) return;
              scanning = true;
              try {
                for (let i = 0; i < state.agents.length; i++) {
                  const found = (await this.deps.changed!(name, folder(i))).filter(path => !seenByAgent[i].has(path) && !/^\.(claude|codex)\//.test(path));
                  if (!found.length || controller.signal.aborted) continue;
                  for (const path of found) seenByAgent[i].add(path);
                  watch!.changed(found, {cli: state.agents[i].cli, role: state.agents[i].role});
                }
              } catch { /* The checked patch is still compared with the task's files afterwards. */ }
              finally {scanning = false;}
            }, 3000);
          }
          const attempt = async (a: Member, i: number, model: string,command?:CommandQueued) => {
            if(!command&&!await accountDecision(a))return false;
            if(command&&blocks.read().some(b=>b.agent==='claude'&&b.account===a.account&&blockEnd(b)>Date.now())){command.limited=true;command.reason='계정 한도에 도달했습니다.';return false;}
            if (a.cli === 'claude' && !(await this.deps.accounts()).includes(accountName(a.account!))) {
              a.notice = 'Claude 계정이 sbx에 등록되어 있지 않습니다. 계정 등록을 확인하세요.';
              return false;
            }
            const spec = task.agents[i], agent = folder(i), startedAt = new Date().toISOString();
            const guardNow = guard!;
            const baseline=a.claudeTotals;
            let beforeHistory:History=[];
            if(command){
              if(!a.session||!baseline){command.reason='이 세션의 사용량 기준값을 확인할 수 없어 명령어를 실행하지 않았습니다.';return false;}
              try{beforeHistory=structuredClone(await this.deps.history(name));if(beforeHistory.partial)throw Error();reconcile(ledger,state,beforeHistory);}
              catch{ledger.unregistered();command.reason='기록의 사용량 기준값을 읽지 못해 명령어를 실행하지 않았습니다.';return false;}
            }
            let pending: Call | undefined;
            const reserve = () => {
              if (!check()) return false;
              if (pending) return true;
              const call = {agent: a.role, session: a.key, id: randomUUID(), model};
              const result = ledger.reserve(call, Date.now());
              if (!result.ok) {halt(result.reason!); return false;}
              pending = call;
              if (a.cli === 'codex'||command) ledger.start(call, Date.now());
              return true;
            };
            if (!reserve()) return false;
            const childController = new AbortController();
            children.set(a.role, childController);
            const abortChild = () => childController.abort();
            controller.signal.addEventListener('abort', abortChild, {once: true});
            if (controller.signal.aborted) abortChild();
            deadlines.set(a.role, Date.now()+callMs);
            const calls = new Map<string, {usage: Usage;model: string}>();
            let launched = false, actual = model, ok = false, toolCalls = 0;
            let totals:Member['claudeTotals'],normalExit=false;
            a.active = true;
            delete a.rates;
            persist();
            // Codex containers use this PC's login.
            const login = a.cli === 'codex' ? 'codex' : a.account!, done = this.deps.usage?.begin(login);
            try {
              let refused = false;
              const pendingBlocks: Promise<void>[] = [];
              const recordBlock = (block: Block) => pendingBlocks.push(blocks.block(block).catch(() => {
                halt('계정 한도 기록을 저장하지 못했습니다. 파일을 확인한 뒤 재개하세요.');
              }));
              ok = await runCli({cli: a.cli, model, effort: effortOf(a, model), session: a.session, initial: a.key, signal: childController.signal,
                command:command?.command,
                gracefulExit:normal=>{normalExit=normal;},
                maxBudgetUsd:command&&usd!=null?Math.max(0,usd-ledger.check(Date.now()).knownUsd):undefined,
                commandResult:result=>{if(command)command.result=result;},
                commands:value=>{const role=commandRoles.get(a.role);if(role)role.commands=value;},
                totals:(models,amount)=>{totals=models?{models,...(amount!==undefined?{usd:amount}:{})}:command?.command.name==='context'&&baseline?{...baseline,...(amount!==undefined?{usd:amount}:{})}:undefined;},
                budgetExceeded:()=>{if(command)command.reason='비용 한도에 도달했습니다. 한도를 높인 뒤 재개하세요.';halt('비용 한도에 도달했습니다. 한도를 높인 뒤 재개하세요.');},
                prompt: instructions.get(a.role) ?? (task.followUp && a.session ? task.followUp : (spec.handoff ? spec.handoff+'\n' : '')+spec.prompt),
                workFolder: '/tmp/aw/'+agent,
                activity: event => {
                  if (event.phase === 'started') {
                    toolCalls++;
                    const doing = step(event);
                    if (a.doing !== doing) {a.doing = doing; persist();}
                  }
                  void watch?.activity({cli: a.cli, role: a.role}, event).catch(() => {});
                },
                launch: args => {
                  const child = guardNow.start(agent, a.cli, args, a.cli === 'claude' ? accountName(a.account!) : undefined);
                  launched = launchedAny = true;
                  if(command){command.started=true;command.update({delivered:true,reason:null});}
                  const {path, next} = changes[i];
                  if (existsSync(path) && hash(read(path)) === hash(next)) rmSync(path);
                  return child;
                },
                ready: (session, m) => {
                  modelAllowed(a.cli, m, {});
                  a.session = session; actual = m;
                  ready.add(a.role);
                  persist();
                  if (usd!=null && priceUsage(m, zero).usd === null) halt('모델 단가를 알 수 없습니다.');
                },
                rate: r => {
                  a.rates = {...a.rates, ...r};
                  const reading: Reading = {at: Date.now()};
                  // Only the windows of this event: an older one would get a new read time.
                  const kept = (w: Rates['five_hour']) => w && {percent: Math.round(w.utilization*10000)/100,
                    resetAt: w.resetsAt === undefined ? undefined : w.resetsAt*1000, at: reading.at};
                  this.deps.usage?.keep(login, {fivehour: kept(r.five_hour), weekly: kept(r.seven_day)});
                  for (const key of ['five_hour','seven_day'] as const) if (a.rates[key]) reading[key] = {
                    percent: a.rates[key]!.utilization*100,
                    resetAt: a.rates[key]!.resetsAt === undefined ? undefined : a.rates[key]!.resetsAt!*1000};
                  const block = readingBlock({id: a.cli === 'codex' ? 'codex-pc' : a.account!, agent: a.cli}, reading, Date.now);
                  if (block) recordBlock(block);
                  persist();
                },
                limit: resetAt => {
                  refused = true;
                  recordBlock({account: a.cli === 'codex' ? 'codex-pc' : a.account!, agent: a.cli,
                    at: Date.now(), resetAt, reason: 'limit'});
                },
                loginFailed: () => {a.notice = 'Claude 로그인이 만료되었거나 거부되었습니다. 사용자가 계정 등록을 확인하세요.';if(command){command.reason=a.notice;halt(a.notice);}},
                window: (m, size) => {(state.windows ??= {})[hash(m)] = size;},
                warning: send => warnings.set(a.role, send),
                message: send => messages.set(a.role, send),
                allow: reserve,
                begin: (id, input) => {
                  if(command)return;
                  const key = hash(id);
                  if (a.aliases[key] || !reserve() || !pending) return;
                  a.aliases[key] = pending.id;
                  ledger.start(pending, Date.now(), input);
                  persist();
                },
                finalUsage: totals => {
                  if(command)return;
                  const gap = {...zero};
                  for (const k of Object.keys(gap) as (keyof Usage)[]) {
                    const known = [...calls.values()].reduce((sum, c) => sum+(c.usage[k] ?? 0), 0);
                    gap[k] = Math.max(0, (totals[k] ?? 0)-known);
                  }
                  gap.cacheWrite1h = Math.min(gap.cacheWrite1h, gap.cacheWrite);
                  if (!Object.values(gap).some(Boolean)) return;
                  ledger.unregistered();
                  // Keep the last message's identity so its final transcript cannot bill the gap again.
                  const last = pending ? undefined : [...calls.keys()].at(-1);
                  const id = last ?? pending?.id ?? randomUUID();
                  const prior = calls.get(id);
                  const usage: Usage = {...gap};
                  if (prior) for (const k of Object.keys(gap) as (keyof Usage)[]) {
                    usage[k] = prior.usage[k] === null ? null : prior.usage[k]+gap[k];
                  }
                  const billed = prior?.model ?? actual;
                  ledger.complete({agent: a.role, session: a.key, id: a.aliases[hash(id)] ?? id, model: billed}, usage, Date.now());
                  pending = undefined;
                  calls.set(id, {model: billed, usage});
                  check();
                },
                measure: ({id, model: m, total, usage}, context) => {
                  if(command)return;
                  const key = hash(id);
                  if (total && a.total && total.input_tokens<=a.total.input_tokens && total.output_tokens<=a.total.output_tokens) return;
                  if (context !== undefined) a.context = context;
                  deadlines.set(a.role, Date.now()+callMs);
                  // The CLI supplies a message ID only after admission. Preserve the link for transcript replay.
                  if (pending && (!a.aliases[key] || a.aliases[key] === pending.id)) {
                    a.aliases[key] = pending.id;
                    persist();
                    pending = undefined;
                  }
                  const call = {agent: a.role, session: a.key, id: a.aliases[key] ?? id, model: m};
                  if (total) {
                    ledger.cumulative(call, total, Date.now());
                    usage = normalizeUsage('codex', [total], a.total);
                    a.total = total;
                  } else if (usage) ledger.complete(call, usage, Date.now());
                  if (usage) calls.set(id, {usage, model: m});
                  check(); persist();
                  const own = [...calls.values()];
                  void watch?.usage({tokens: own.reduce((sum, c) => sum+(totalTokens(c.usage) ?? 0),0),
                    usd: own.reduce((sum, c) => sum+(priceUsage(c.model, c.usage).usd ?? 0),0)}, {cli: a.cli, role: a.role}).catch(() => {});
                },
              });
              await Promise.all(pendingBlocks);
              if (refused) {if(command){command.limited=true;command.reason='계정 한도에 도달했습니다.';}else{a.notice = '계정 한도에 도달했습니다.';a.model = model;}ok = false;}
            } finally {
              done?.();
              warnings.delete(a.role);
              messages.delete(a.role);
              children.delete(a.role);
              controller.signal.removeEventListener('abort', abortChild);
              deadlines.delete(a.role);
              if (childController.signal.aborted && a.cli === 'codex') ledger.stopCodex([a.role]);
              else if (pending) {if(command&&totals)ledger.complete(pending,{...zero},Date.now());else ledger.interrupt(pending);}
              if (launched) try {await guardNow.stop(agent);} catch {halt('에이전트 정지를 확인하지 못했습니다.', 'failed'); throw Error('에이전트 정지 실패');}
              if(command&&totals&&baseline){
                const group:CommandUsage={id:randomUUID(),start:Date.parse(startedAt),end:Date.now(),before:beforeHistory.filter(h=>h.session===a.session).map(h=>hash([h.session,h.model,h.id])),models:{}};
                const entries=Object.entries(totals.models),cost=totals.usd!==undefined&&baseline.usd!==undefined&&totals.usd>=baseline.usd?totals.usd-baseline.usd:undefined;
                const deltas=entries.map(([m,end])=>{const start=baseline.models[m],usage={...zero} as Usage;let valid=true;
                  for(const k of ['input','cached','cacheWrite','output'] as const){const n=end.usage[k],old=start?.usage[k]??0;if(n===null||old===null||n<old){valid=false;break;}usage[k]=n-old;}
                  usage.cacheWrite1h=usage.cacheWrite===0?0:null;
                  return {model:m,usage,valid,usd:end.usd!==undefined&&(start?.usd===undefined||end.usd>=start.usd)?end.usd-(start?.usd??0):undefined};});
                if(deltas.some(d=>!d.valid)||totals.usd!==undefined&&baseline.usd!==undefined&&totals.usd<baseline.usd){ledger.unregistered();if(usd!=null||tokens!=null)halt('명령어 사용량을 확인하지 못해 중단했습니다.');}
                const exactModelCosts=deltas.every(d=>d.usd!==undefined)&&(cost===undefined||Math.abs(deltas.reduce((sum,d)=>sum+d.usd!,0)-cost)<1e-9);
                if(!exactModelCosts&&deltas.length>1)ledger.unregistered();
                const weight=deltas.reduce((sum,d)=>sum+(priceUsage(d.model,d.usage,startedAt).usd??0),0);let allocated=0;
                for(const [index,d] of deltas.entries()){
                  if(!d.valid){ledger.unregistered();continue;}
                  const amount=exactModelCosts?d.usd!:cost!==undefined?(index===deltas.length-1?Math.max(0,cost-allocated):weight>0?cost*(priceUsage(d.model,d.usage,startedAt).usd??0)/weight:0):d.usd??priceUsage(d.model,d.usage,startedAt).usd;
                  allocated+=amount??0;group.models[d.model]={usage:d.usage,usd:amount};calls.set(group.id+'-'+hash(d.model).slice(0,16),{model:d.model,usage:d.usage});
                }
                (a.commandUsage??=[]).push(group);
                // Publish the stable supplement identity before its ledger entry, so restart can
                // replay the same key even if the process exits between the two durable writes.
                persist();
                // Bill the model snapshot before waiting for transcript I/O or starting another command.
                for(const [m,value] of Object.entries(group.models))ledger.supplement({agent:a.role,session:a.key,id:group.id+'-'+hash(m).slice(0,16),model:m},value.usage,{...zero},value.usd,0,Date.now());
                check();persist();
                try{
                  const after=await this.deps.history(name);
                  group.messages=after.filter(h=>h.session===a.session&&!a.aliases[hash(h.id)]&&h.source!==undefined&&h.at!==undefined&&h.at>=group.start&&h.at<=group.end&&!group.before.includes(hash([h.session,h.model,h.id]))).map(h=>hash([h.session,h.model,h.id]));
                  persist();reconcile(ledger,state,after);persist();
                }catch{ledger.unregistered();}
              }else if(command&&launched){ledger.unregistered();if(usd!=null||tokens!=null)halt('명령어 사용량을 확인하지 못해 중단했습니다.');}
              if(a.cli==='claude'){if(totals&&normalExit)a.claudeTotals=totals;else if(launched)delete a.claudeTotals;}
              a.active = false;
              delete a.doing;
              persist();
              check();
              for (const used of new Set(calls.size ? [...calls.values()].map(c => c.model) : [actual])) {
                const data = [...calls.values()].filter(c => c.model === used);
                const usage: Usage = data.length ? {...zero} : emptyUsage();
                for (const {usage: u} of data) for (const k of Object.keys(usage) as (keyof Usage)[])
                  usage[k] = usage[k] === null || u[k] === null ? null : usage[k]+u[k];
                const cost = priceUsage(used, usage, startedAt);
                if (cost.usd !== null) {
                  const amounts = data.map(c => priceUsage(used, c.usage, startedAt, true).usd);
                  if (amounts.every((n): n is number => n !== null)) cost.usd = amounts.reduce((sum, n) => sum+n, 0);
                }
                const commandCost=command?a.commandUsage?.at(-1)?.models[used]?.usd:undefined;
                if(commandCost!==undefined&&commandCost!==null){cost.usd=commandCost;cost.usdSource='cli';
                  if(commandCost===0&&!ok&&totalTokens(usage)!==0){cost.usd=null;cost.usdSource='unknown';}}
                records.push({id: 'run:'+(a.session ?? a.key)+'_'+randomUUID(), task: task.id, tenant: task.tenant,
                  team: task.team, performedBy: a.role, agent: a.cli, model: used, effort: (effortOf(a, used) ?? (a.cli === 'codex'?'low': null)) as RunRecord['effort'],
                  step: 'implementation', startedAt, seconds: (Date.now()-Date.parse(startedAt))/1000, toolCalls,
                  ...usage, ...cost, result: ok?'pass': 'fail', quality: 'partial', firstPass: null,
                  rework: task.goal ? task.rework ?? 0 : null, tag: null, lessons: task.lessons ?? null});
              }
            }
            return ok;
          };
          const finishAgent=async(a:Member,i:number,model:string)=>{
            const role=commandRoles.get(a.role)!;
            try{while(role.queue.length&&!controller.signal.aborted){
              const q=role.current=role.queue.shift()!;
              const beforeNotice=a.notice;
              try{const ok=await attempt(a,i,model,q);q.update(!q.started&&controller.signal.aborted?commandNotRun:{delivered:q.started===true,reason:null,result:{ok:ok&&!controller.signal.aborted&&!q.auditStopped,text:commandClean(q.reason??(q.auditStopped?'같은 명령을 반복해 멈췄습니다.':q.result?.text||state.reason||'명령어를 실행하지 못했습니다.')).slice(0,8000)}});}
              catch(error){q.update({delivered:q.started===true,reason:null,result:{ok:false,text:state.reason??'명령어의 안전한 종료를 확인하지 못했습니다.'}});throw error;}
              finally{a.notice=beforeNotice;role.current=undefined;}
              if(q.limited)break;
            }
            // No await between the empty check and closing admission for this role.
            role.closed=true;
            for(const q of role.queue.splice(0))q.update(commandNotRun);
            return !controller.signal.aborted;
            }finally{role.closed=true;for(const q of role.queue.splice(0))q.update(commandNotRun);}
          };
          const results = await Promise.allSettled(state.agents.map(async (a, i) => {
            try{
            const {next} = changes[i];
            if (!check()) return false;
            if (a.cli !== next.cli) {
              state.past.push({...a});
              Object.assign(a, {cli: next.cli, model: next.model, key: randomUUID(), session: undefined, total: undefined,
                context: 0, aliases: {}, account: undefined, effort: '',claudeTotals:undefined,commandUsage:undefined});
            }
            const previousModel = a.model, retry = !!a.session;
            if (next.effort !== undefined && next.cli === a.cli) a.effort = next.effort;
            delete a.notice;
            const decide = (entry: AuditEntry) => {
              const decision = questions.then(async () => {
              let answer: Awaited<ReturnType<Judge>> = {decision: 'stop'};
              if (!controller.signal.aborted && this.deps.judge) {
                const timed = new AbortController();
                let asking: Promise<{decision: 'continue'|'change'|'stop'; instruction?: string} | undefined> | undefined;
                const abort = () => timed.abort();
                controller.signal.addEventListener('abort', abort, {once: true});
                const timer = setTimeout(abort, 60000);
                try {
                  const runQuestion = async () => {
                    const lead = state.agents[0];
                    if (lead.cli !== 'codex' || !this.deps.prepareJudge || !guard || !check()) return;
                    await this.deps.prepareJudge(name);
                    if (timed.signal.aborted || !check()) return;
                    const session: Session = {key: randomUUID(), role: 'role:auditjudge', aliases: {}};
                    const call = {agent: session.role, session: session.key, model: lead.model, id: randomUUID()};
                    if (!ledger.reserve(call, Date.now()).ok) {check(); return;}
                    ledger.start(call, Date.now());
                    state.past.push(session); persist();
                    let text = '', measured: Snapshot | undefined, opened = false, ok = false;
                    const startedAt = new Date().toISOString();
                    const local = new AbortController(), localTimer = setTimeout(() => local.abort(), 30000);
                    try {
                      ok = await runCli({cli: 'codex', model: lead.model, effort: effortOf(lead), initial: session.key, signal: AbortSignal.any([timed.signal, local.signal]),
                        workFolder: '/tmp/aw/auditjudge', readOnly: true,
                        prompt: '이 감사 중단만 결정하세요. 도구를 쓰거나 파일을 바꾸지 마세요. JSON 객체 하나만 답하세요: {"decision":"continue"}, {"decision":"change","instruction":"바꿀 지시"}, 또는 {"decision":"stop"}. 사실: '+JSON.stringify({role: a.role, rule: entry.rule, kind: entry.kind, metrics: entry.metrics}),
                        launch: args => {const child = guard!.start('auditjudge', 'codex', args); opened = true; return child;},
                        ready: id => {session.session = id; persist();}, answer: value => {text = value.slice(0, 4000);},
                        allow: check, warning() {}, rate() {}, window() {}, begin() {}, finalUsage() {},
                        measure: value => {if (value.total) {measured = value.total; session.total = measured;
                          session.aliases[hash(value.id)] = call.id; ledger.cumulative(call, measured, Date.now()); check(); persist();}},
                      });
                    } finally {
                      clearTimeout(localTimer);
                      try {ledger.stopCodex([session.role]);} finally {
                        if (opened) try {await guard!.stop('auditjudge');} catch {
                          halt('에이전트 정지를 확인하지 못했습니다.', 'failed');
                          state.status = 'failed'; state.reason = '에이전트 정지를 확인하지 못했습니다.'; persist();
                        }
                      }
                      const usage = measured ? normalizeUsage('codex', [measured]) : emptyUsage();
                      records.push({id: 'run:'+randomUUID(), task: task.id, tenant: task.tenant, team: task.team,
                        performedBy: lead.role, agent: 'codex', model: lead.model, effort: (effortOf(lead) ?? 'low') as RunRecord['effort'], step: 'review', startedAt,
                        seconds: (Date.now()-Date.parse(startedAt))/1000, toolCalls: 0, ...usage, ...priceUsage(lead.model, usage, startedAt),
                        result: 'unknown', quality: 'partial', firstPass: null, rework: null, tag: null, lessons: null});
                    }
                    if (!ok || timed.signal.aborted || local.signal.aborted) return;
                    try {
                      const value = JSON.parse(text);
                      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['decision','instruction'].includes(k))) return;
                      if (value.decision === 'continue' || value.decision === 'stop') return {decision: value.decision as 'continue'|'stop'};
                      if (value.decision === 'change' && typeof value.instruction === 'string' && value.instruction.trim())
                        return {decision: 'change' as const, instruction: value.instruction.slice(0, 2000)};
                    } catch {}
                  };
                  const askTeam = () => asking ??= runQuestion().catch(() => undefined);
                  answer = await Promise.race([this.deps.judge({task, role: a.role, facts: entry, signal: timed.signal, askTeam}),
                    new Promise<never>((_, reject) => timed.signal.addEventListener('abort', () => reject(Error()), {once: true}))]);
                } catch {} finally {
                  clearTimeout(timer); timed.abort();
                  await asking;
                  controller.signal.removeEventListener('abort', abort);
                }
              }
              if (!['continue','change'].includes(answer.decision) || (answer.decision === 'change' && !answer.instruction?.trim())) answer = {...answer, decision: 'stop'};
              entry.decision = answer.decision; entry.decidedBy = answer.by ?? 'program'; entry.fallback = answer.fallback;
              if (answer.decision === 'change') instructions.set(a.role, answer.instruction!);
              else if (answer.decision === 'continue') instructions.set(a.role, '작업을 이어서 마치세요. 같은 일을 이유 없이 되풀이하지 마세요.');
              persist();
              return answer.decision !== 'stop';
              });
              questions = decision.then(() => {}, () => {});
              return decision;
            };
            const pendingAudit = state.audits?.filter(e => e.agent === a.role && e.paused).at(-1);
            if (pendingAudit?.decision === 'stop') return i !== 0;
            if (pendingAudit && !pendingAudit.decision && !await decide(pendingAudit)) return i !== 0;
            for (;;) {
              const account = a.account;
              if (await attempt(a, i, next.model)) {a.model = next.model; return await finishAgent(a,i,next.model);}
              const entry = escalations.get(a.role);
              if (entry && !controller.signal.aborted) {
                escalations.delete(a.role);
                if (await decide(entry)) continue;
                return i !== 0;
              }
              if (a.notice === '계정 한도에 도달했습니다.') {
                if (!check() || !await accountDecision(a)) return false;
                if (a.account !== account) {delete a.notice; continue;}
                return false;
              }
              break;
            }
            if (a.notice) return false;
            if (retry && !controller.signal.aborted && await attempt(a, i, previousModel)) {
              if (next.model !== previousModel) a.notice = '새 모델로 이어가지 못해 이전 모델로 계속했습니다.';
              return await finishAgent(a,i,previousModel);
            }
            return false;
            }finally{const role=commandRoles.get(a.role)!;role.closed=true;for(const q of role.queue.splice(0))q.update(commandNotRun);}
          }));
          working = false;
          clearInterval(memory);
          clearInterval(timer);
          clearInterval(scanner);
          await (stopped ??= guard.stop());
          await sync();
          return results;
        };
        const results = state.awaitingCheck ? [] : await runAgents();
        if (check() && state.status === 'running') {
          if (results.some(r => r.status === 'rejected' || !r.value)) {
            state.status = 'failed'; state.reason = state.agents.find(a => a.notice)?.notice ?? '차례를 마치지 못했습니다. 같은 세션으로 다시 시도할까요?';
          } else {
            delete state.awaitingCheck;
            failure = '변경분을 가져오지 못했습니다. 담당 파일과 변경 내용을 확인하세요.';
            // Agents cannot see each other's folders. The same bytes merge; two versions of one file cannot.
            const rows: unknown[] = [task.base], written = new Map<string, string>();
            for (let i = 0;i<state.agents.length;i++) {
              const patch = JSON.parse((await files.collect(name, folder(i))).toString('utf8'));
              if (patch[0] !== task.base) throw Error();
              for (const row of patch.slice(1)) {
                const path = String(row?.[0]), bytes = JSON.stringify(row), other = written.get(path);
                if (other === bytes) continue;
                if (other !== undefined) {
                  failure = `두 에이전트가 같은 파일을 서로 다르게 고쳐 결과를 합치지 못했습니다: ${path.slice(0, 200)}`;
                  throw Error();
                }
                written.set(path, bytes);
                rows.push(row);
              }
            }
            if (rows.length === 1) {
              failure = '변경한 파일이 없어 완료로 처리하지 않았습니다.';
              throw Error();
            }
            failure = '새 샌드박스에서 최종 검사를 통과하지 못했습니다.';
            rmSync(memoryPath(name), {force: true});
            await box.stop(name);
            await admission.release(name);
            name = '';
            const patch = Buffer.from(JSON.stringify(rows));
            // Without a check command nothing is run; reading the patch still refuses files outside the task.
            const result = task.check.length ? await files.check(patch, await tools.check())
              : (files.diff(patch), {ok: true as const, hash: digest(patch)});
            if (result.ok) {
              // Saved before the state says pass, so that a restart can still apply it.
              writeFileSync(file+'.patch', patch, {flush: true, mode: 0o600});
              state.status = 'pass'; state.hash = result.hash;
            }
            else {state.awaitingCheck = true; state.status = 'waiting'; state.reason = result.reason;}
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          state.status = 'failed';
          state.reason = failure + (error instanceof CheckError
            ? ` (검사 명령 ${error.timedOut ? '시간 초과' : '종료 코드 ' + error.exitCode})` : '');
        }
      } finally {
        working = false;
        this.live.delete(task.id);
        for(const role of this.commandLive.get(task.id)?.values()??[]){role.closed=true;if(role.current&&!role.current.result)role.current.update(commandNotRun);for(const q of role.queue.splice(0))q.update(commandNotRun);}
        this.commandLive.delete(task.id);
        clearInterval(timer); clearInterval(memory); clearInterval(scanner);
        if (watch) {
          try {
            const seen = await watch.end();
            state.auditsUsed = seen.audits;
            state.audits = [...state.audits ?? [], ...seen.findings.filter(e => !state.audits?.some(a => a.at === e.at && a.agent === e.agent && a.reason === e.reason))].slice(-64);
          } catch { /* The team result does not depend on the audit summary. */ }
        }
        if (before.size) {
          if (state.agents.some(a => before.has(a.role) && a.session && a.session !== before.get(a.role))) state.sessionContinued = false;
          else if (state.agents.some(a => before.has(a.role) && ready.has(a.role))) state.sessionContinued ??= true;
        }
        try {
          if (guard) await (stopped ?? guard.stop());
        } finally {
          if (name) {
            rmSync(memoryPath(name), {force: true});
            try {
              if (created && !launchedAny && !controller.signal.aborted) {
                await box.remove(name, true);
                delete state.name;
              }
              else if (!fresh || created) await box.stop(name);
            } finally {await admission.release(name);}
          }
        }
        state.usage = ledger.check(Date.now());
        persist();
      }
      for (const r of records) if (controller.signal.aborted) {
          // An attempt the audit ended as failed is a failure, not a pause or a user stop.
          r.result = state.status === 'failed' ? 'fail' : 'stopped';
          if (r.usd === 0) {r.usd = null; r.usdSource = 'unknown';}
      }
      // Agents finished but the check has no verdict yet: hold their records, so that none is saved without one.
      const all = [...state.pending?.records ?? [], ...records];
      const first = state.pending?.first ?? (!before.size && !task.rework);
      if (state.status !== 'pass' && state.status !== 'failed' && (state.awaitingCheck || (state.pending && controller.signal.aborted))) {
        if (all.length) {state.pending = {records: all, first}; persist();}
      } else {
        for (const r of all) {
          if (r.result === 'pass' && state.status !== 'pass') r.result = state.status === 'waiting'?'unknown': 'fail';
          // Nothing checked this work, so it is neither a success nor a first pass.
          if (r.result === 'pass' && !task.check.length) r.result = 'unknown';
          // Known only for a task that was never stopped or sent back before; anything else stays unknown.
          if (first) r.firstPass = r.result === 'pass' && state.status === 'pass' ? true : r.result === 'fail' ? false : null;
          await appendRun(join(this.dir, 'runs.jsonl'), r);
        }
        if (state.pending) {delete state.pending; persist();}
      }
      return this.status(task.id);
    } finally {ledger.close();}
  }
}

// The Linux tools carry the project's own packages. A project without any uses the app's set.
function toolSource(repo: string) {
  try {
    if (Object.keys(read(join(repo, 'package-lock.json')).packages ?? {}).some(Boolean)) return repo;
  } catch { /* No usable lock file. */ }
  return fileURLToPath(new URL('..', import.meta.url));
}

export function createRunner(repo: string, {audit, judge, data:givenData, admissionData:givenAdmissionData}: {audit?: Audit; judge?: Judge; data?:string;admissionData?:string} = {}) {
  const data=givenData??join(repo,'data'),admissionData=givenAdmissionData??data;
  shareAdmission(data,admissionData,join(repo,'data'));
  const box = new Sandbox(data), source = toolSource(repo);
  const tools = new SandboxTools(join(givenData!==undefined||givenAdmissionData!==undefined?admissionData:join(source,'data'), 'sandbox-tools'), box);
  let ready: Promise<string> | undefined;
  const prepare = () => ready ??= tools.prepare(source).catch(error => {ready = undefined; throw error;});
  // Read only listing inside the sandbox; names stay relative to the agent's folder.
  const changed = (name: string, agent: string) => new Promise<string[]>((accept, reject) => {
    const child = box.exec(name, ['git', '-C', '/tmp/aw/'+agent, '-c', 'core.fsmonitor=false', 'status', '--porcelain', '-z',
      '--untracked-files=all', '--no-renames']);
    let text = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {if (text.length < 1024*1024) text += chunk;});
    child.once('error', error => {clearTimeout(timer); reject(error);});
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(Error('변경 목록을 읽지 못했습니다.'));
      accept(text.split('\0').filter(Boolean).map(line => line.slice(3)));
    });
  });
  const admission = new Admission(admissionData, name => box.status(name),undefined,undefined,data);
  const checks = {
    reserve: (request: Parameters<Admission['reserve']>[0]) => admission.reserve(request, memoryReader(join(data, 'teams'))),
    markRunning: (name: string) => admission.markRunning(name),
    release: (name: string) => admission.release(name),
  };
  return new TeamRunner(join(data, 'teams'), {
    admission, box, accounts: registeredAccounts, usage: usageStore(admissionData), audit, judge, changed,
    prepareJudge: name => new Promise<void>((resolve, reject) => {
      const child = box.execRoot(name, ['/usr/bin/python3', '-IS', '-c',
        "import os,pwd; from pathlib import Path; p=Path('/tmp/aw/auditjudge'); p.mkdir(mode=0o700,exist_ok=True); u=pwd.getpwnam('agent'); os.chown(p,u.pw_uid,u.pw_gid)"]);
      const timer = setTimeout(() => {child.kill('SIGKILL'); reject(Error('감사 질문 폴더 준비 시간이 지났습니다.'));}, 5000);
      child.stdin.on('error', () => {}); child.stdin.end(); child.stdout.resume(); child.stderr.resume();
      child.once('error', error => {clearTimeout(timer); reject(error);});
      child.once('close', code => {clearTimeout(timer); code === 0 ? resolve() : reject(Error('감사 질문 폴더를 준비하지 못했습니다.'));});
    }),
    tools: {
      async install(name, resumed) {await prepare(); return tools.install(name, resumed);},
      async check(progress) {const off=progress?tools.onPrepare(progress):()=>{};try{await prepare();return await tools.check();}finally{off();}},
    },
    open: (name, hashes, alert) => openGuard(box, name, hashes, alert),
    recover: name => recoverAgents(box, name),
    history: name => readHistory(box, name),
    files: task => {
      const files = new SandboxFiles(repo, task.base, task.owns);
      return {
        put: (name, agents) => files.put(box, name, agents),
        diff: patch => files.diff(patch),
        collect: (name, agent) => files.collect(box, name, agent),
        check: (patch, archive) => files.check(box, checks, {
          tenant: task.tenant!, teamsRunning: task.teamsRunning === undefined?2: task.teamsRunning,
          cpus: task.size?.cpus, memoryGB: task.size?.memoryGB,
        }, patch, task.check!, archive),
      };
    },
  });
}

export async function configuredTask(repo: string, task: Task, data=join(repo,'data')) {
  validate(task, false);
  const {org} = await readOrg(join(data, 'org', 'org.json'));
  if (!org) return task;
  const team = org.tenants.find(t => t.id === task.tenant)?.teams.find(t => t.id === task.team);
  // A team without a container may have no coordinator.
  if (!team || team.coordinator && team.coordinator.id !== task.agents[0].role ||
      !task.agents.every(a => [...team.coordinator ? [team.coordinator] : [], ...team.members].some(r => r.id === a.role && r.agent === a.cli && r.kind !== 'advisor')) ||
      !task.owns.map(comparable).every(path => team.owns.map(comparable).some(root => path === root || path.startsWith(root.replace(/\/$/, '')+'/'))))
    throw Error('팀 설정과 담당 범위를 확인하세요.');
  const rules = effectiveLimits(org, team.id);
  if (task.agents.length-1>(rules.agents.value ?? 4)) throw Error('팀의 에이전트 수 한도를 넘습니다.');
  const cap = (value: number | null | undefined, max: number | null) => max === null?value: Math.min(value ?? max, max);
  const tenant = org.tenants.find(t => t.id === task.tenant)!;
  return {...task, accounts: (org.accounts ?? []).filter(a => a.agent === 'claude').map(a => a.id), accountSwitch: tenant.accountSwitch,
    teamsRunning: rules.teamsRunning.value, limits: {...task.limits,
    tokens: cap(task.limits?.tokens, rules.tokensPerTask.value), usd: cap(task.limits?.usd, rules.usdPerTask.value)}};
}
