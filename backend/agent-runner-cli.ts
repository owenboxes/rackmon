import {createHmac, randomBytes, randomUUID} from 'node:crypto';
import {posix, win32} from 'node:path';
import type {Launch} from './sandbox.js';
import {count, normalizeUsage, row, type Row, type Usage} from '../shared/run-usage.mjs';
import {commandList,compactResult,finishCommand,modelTotals,type ModelTotals} from './claude-commands.js';
import type {CliCommand,CliCommandInfo} from '../shared/app-api.js';

export type Cli = 'claude' | 'codex';
export type Snapshot = {input_tokens: number; cached_input_tokens: number; cache_write_input_tokens: number; output_tokens: number};
export type Rates = Partial<Record<'five_hour' | 'seven_day', {utilization: number; resetsAt?: number}>>;
export type Measurement = {model: string; id: string; usage?: Usage; total?: Snapshot};
export type Activity = {phase: 'started'|'finished'; tool: string; command?: string; hash?: string;
  failed?: boolean; denied?: boolean; files?: string[]; hook?: boolean; gitWrite?: boolean};

// Only relative work-folder names leave the parser. Outside paths are not telemetry.
export function activityPath(value: unknown, folder?: string): string | undefined {
  if (typeof value !== 'string' || !value || /[\p{Cc}\p{Cf}]/u.test(value)) return;
  let path = value.replace(/\\/g, '/');
  if (posix.isAbsolute(path) || win32.isAbsolute(path)) {
    if (!folder) return;
    const base = folder.replace(/\\/g, '/').replace(/\/$/, '');
    if (!path.toLowerCase().startsWith(base.toLowerCase()+'/')) return;
    path = path.slice(base.length+1);
  }
  if (path.includes(':') || path.split('/').some(p => p === '..') || path.length>512) return;
  return path.replace(/^(\.\/)+/, '');
}

type ShellToken = {text: string; operator: boolean};
// A small quote-aware scanner, not a shell interpreter. Quoted data never starts a command.
function shellTokens(text: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let word = '', hasWord = false, quote = '';
  const flush = () => {if (hasWord) tokens.push({text: word, operator: false}); word = ''; hasWord = false;};
  for (let i=0; i<text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote !== "'" && i+1<text.length && /[\\"'\s;&|<>]/.test(text[i+1])) {
      word += text[++i]; hasWord = true;
    } else if (quote) {if (c === quote) quote = ''; else word += c;}
    else if (c === '"' || c === "'") {quote = c; hasWord = true;}
    else if (/[;&|<>\n]/.test(c)) {
      flush(); let op = c;
      if ('&|<>'.includes(c) && text[i+1] === c) op += text[++i];
      tokens.push({text: op, operator: true});
    } else if (/\s/.test(c)) flush();
    else {word += c; hasWord = true;}
  }
  flush(); return tokens;
}
const programName = (word: string) => word.replace(/\\/g, '/').split('/').pop()?.replace(/\.(exe|cmd|ps1)$/i, '').toLowerCase() ?? '';
const hookDestination = (word: string) => /(^|\/)\.git\/hooks(?:\/|$)/i.test(word.replace(/\\/g, '/'));
function commandWrites(text: string, depth = 0): {gitWrite: boolean; hook: boolean} {
  let gitWrite = false, hook = false;
  if (depth>4) return {gitWrite, hook};
  const parts: ShellToken[][] = [[]];
  for (const token of shellTokens(text)) {
    if (token.operator && [';','&&','||','|','&','\n'].includes(token.text)) parts.push([]);
    else parts[parts.length-1].push(token);
  }
  for (const part of parts) {
    for (let i=0; i<part.length-1; i++)
      if (part[i].operator && ['>','>>'].includes(part[i].text) && hookDestination(part[i+1].text)) hook = true;
    const words = part.slice(0, part.findIndex(t => t.operator) < 0 ? part.length : part.findIndex(t => t.operator)).map(t => t.text);
    let i = 0;
    if (programName(words[i] ?? '') === 'env') i++;
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? '')) i++;
    const program = programName(words[i++] ?? ''), args = words.slice(i);
    if (['bash','sh','zsh'].includes(program)) {
      const flag = args.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg));
      if (flag>=0 && args[flag+1] !== undefined) {
        const nested = commandWrites(args[flag+1], depth+1); gitWrite ||= nested.gitWrite; hook ||= nested.hook;
      }
    }
    if (program === 'git') {
      let j = 0;
      while (args[j]?.startsWith('-')) {
        if (['-C','-c','--git-dir','--work-tree','--namespace','--config-env'].includes(args[j])) j += 2;
        else j++;
      }
      const sub = args[j++];
      gitWrite ||= sub === 'push' || sub === 'commit';
      if (sub === 'config') {
        const config = args.slice(j), key = config.findIndex(arg => arg.toLowerCase() === 'core.hookspath');
        const reading = config.some(arg => /^(--get(?:-all|-regexp|-urlmatch)?|--list|-l|--unset(?:-all)?|--name-only)$/.test(arg))
          || ['get','list','unset'].includes(config[0]);
        hook ||= !reading && key>=0 && key<config.length-1;
      }
    }
    let installer = program, installArgs = args;
    if (program === 'npx' || (program === 'npm' && args[0] === 'exec')) {
      let j = program === 'npm' ? 1 : 0;
      while (args[j]?.startsWith('-')) {j += ['--package','-p'].includes(args[j]) ? 2 : 1;}
      installer = programName(args[j] ?? ''); installArgs = args.slice(j+1);
    }
    hook ||= ['husky','lefthook','pre-commit'].includes(installer) && ['install','init','install-hooks'].includes(installArgs[0]);
    hook ||= installer === 'simple-git-hooks' && !installArgs.some(arg => ['--help','--version'].includes(arg));
    if (['cp','mv','copy','install'].includes(program)) {
      const targetFlag = args.findIndex(arg => arg === '-t' || arg === '--target-directory');
      hook ||= hookDestination(targetFlag>=0 ? args[targetFlag+1] ?? '' : args.at(-1) ?? '');
    }
    if (['tee','touch','mkdir'].includes(program)) hook ||= args.some(hookDestination);
  }
  return {gitWrite, hook};
}

function commandFacts(text: string, salt: Buffer) {
  const tokens = text.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
  const program = (tokens[0] ?? '').replace(/^["']|["']$/g, '').replace(/\\/g, '/').split('/').pop()?.replace(/\.(exe|cmd|ps1)$/i, '').toLowerCase();
  const known = ['npm','npx','pnpm','yarn','git','node','python','python3','pytest','cargo','go','dotnet','bash','sh','pwsh','powershell'];
  const subs = ['test','run','build','install','add','remove','update','exec','push','commit','status','diff','log','show','fetch','checkout','config','init','ls','ci'];
  const sub = tokens[1] ?? '';
  const command = !program || !known.includes(program) ? 'other' : program +
    (['node','python','python3','bash','sh','pwsh','powershell'].includes(program) ? ' <script>' : subs.includes(sub) ? ' '+sub : '');
  return {command, hash: createHmac('sha256', salt).update(text).digest('hex').slice(0,16),
    ...commandWrites(text)};
}
export const identifier = (id: unknown): id is string => typeof id === 'string' &&
  /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,55}$/.test(id) && !/^sk-/i.test(id);

export function snapshot(data: Row): Snapshot {
  const values = {input_tokens: data.inputTokens ?? data.input_tokens,
    cached_input_tokens: data.cachedInputTokens ?? data.cached_input_tokens ?? 0,
    cache_write_input_tokens: data.cacheWriteInputTokens ?? data.cache_write_input_tokens ?? 0,
    output_tokens: data.outputTokens ?? data.output_tokens};
  if (!Object.values(values).every(count)) throw Error('사용량을 읽을 수 없습니다.');
  return values as Snapshot;
}

type Options = {
  cli: Cli; model: string; effort?: string; session?: string; initial: string; prompt: string; signal: AbortSignal;
  ready: (session: string, model: string) => void;
  rate: (rates: Rates) => void;
  window: (model: string, size: number) => void;
  measure: (data: Measurement, context?: number) => void;
  begin: (id: string, input: number) => void;
  finalUsage: (usage: Usage) => void;
  allow: () => boolean;
  launch: (args: string[]) => ReturnType<Launch>;
  warning: (send: () => void) => void;
  message?: (send: (text: string) => Promise<boolean>) => void;
  answer?: (text: string) => void;
  readOnly?: boolean;
  limit?: (resetAt?: number) => void;
  loginFailed?: () => void;
  activity?: (event: Activity) => void;
  workFolder?: string;
  command?:CliCommand;
  commands?:(value:CliCommandInfo[])=>void;
  totals?:(models:ModelTotals|undefined,usd:number|undefined)=>void;
  commandResult?:(value:{ok:boolean;text:string})=>void;
  budgetExceeded?:()=>void;
  maxBudgetUsd?:number;
  gracefulExit?:(normal:boolean)=>void;
};

const save = '한도의 80%에 도달했습니다. 작업을 저장하고 정리한 뒤 인계 메모를 작성하세요.';
const input = (text: string) => [{type: 'text', text, text_elements: []}];

// Only consume protocol fields. Neither stderr nor the conversation belongs in host logs.
export function runCli(o: Options) {
  const salt = o.activity ? randomBytes(32) : undefined;
  const active = new Map<string, Activity>();
  const completed = new Map<string, Activity>();
  const deniedIds = new Set<string>();
  const emit = (event: Activity) => o.activity?.(event);
  function toolStart(id: unknown, name: unknown, args: Row) {
    if (!salt || typeof id !== 'string' || active.has(id) || completed.has(id)) return;
    if (active.size >= 128) {emit({phase: 'finished', tool: 'telemetry', failed: true}); return;}
    const tool = ['Bash','PowerShell','commandExecution'].includes(String(name)) ? 'command'
      : ['Edit','Write','MultiEdit','fileChange'].includes(String(name)) ? 'edit'
      : ['Read','Glob','Grep'].includes(String(name)) ? 'read' : 'other';
    const facts = typeof args.command === 'string' ? commandFacts(args.command, salt) : {};
    const path = activityPath(args.file_path, o.workFolder);
    const event: Activity = {phase: 'started', tool, ...facts, ...(path ? {files: [path]} : {})};
    active.set(id, event); emit({...event, files: undefined});
  }
  function toolEnd(id: unknown, failed: boolean, denied = false, files?: string[]) {
    if (!salt || typeof id !== 'string' || (completed.has(id) && !denied) || (denied && deniedIds.has(id))) return;
    const start = active.get(id) ?? completed.get(id);
    active.delete(id); completed.set(id, start ?? {phase: 'finished', tool: 'other'});
    if (completed.size > 256) completed.delete(completed.keys().next().value!);
    if (denied) {deniedIds.add(id); if (deniedIds.size>256) deniedIds.delete(deniedIds.values().next().value!);}
    emit({...start, phase: 'finished', tool: start?.tool ?? 'other', failed, denied,
      files: !failed && !denied ? files ?? (start?.tool === 'edit' ? start.files : undefined) : undefined});
  }
  const claude = o.cli === 'claude';
  const args = claude ? ['-p', '--verbose', '--include-partial-messages', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disallowedTools', 'Agent,Task',
    '--permission-mode', 'bypassPermissions', '--model', o.model, ...(o.effort ? ['--effort', o.effort] : []),
    ...(o.session ? ['--resume', o.session] : ['--session-id', o.initial])]
    : ['app-server', '-c', 'features.multi_agent=false', '-c', 'mcp_servers={}'];
  if(claude&&o.command&&o.maxBudgetUsd!==undefined)args.push('--max-budget-usd',String(o.maxBudgetUsd));
  const child = o.launch(args);
  return new Promise<boolean>(resolve => {
    let ended = false, buffer = '', session = o.session ?? (claude ? o.initial : undefined), model = o.model, turn = '', ready = false;
    let resetAt: number | undefined,answer='',fallback='',compact:string|undefined,protocolOk=false;
    let awaitingExit=false,resultOk=false,exitTimer:ReturnType<typeof setTimeout>|undefined;
    const initialize=randomUUID();
    let messageId = 100;
    const messages = new Map<number, (ok: boolean) => void>();
    const finish = (ok = false) => {
      if (ended) return;
      ended = true;
      clearTimeout(exitTimer);
      for (const done of messages.values()) done(false);
      messages.clear();
      o.signal.removeEventListener('abort', abort);
      child.stdin.end();
      const passed=ok&&ready;
      if(o.command){const result=finishCommand(o.command.name,passed&&protocolOk,answer||fallback,compact);o.commandResult?.(result);resolve(result.ok);}
      else resolve(passed);
    };
    const abort = () => finish();
    const broken=()=>finish(awaitingExit&&!o.command?resultOk:false);
    const send = (data: unknown) => {
      if (!ended&&!awaitingExit) child.stdin.write(JSON.stringify(data)+'\n');
    };
    function identify(id: unknown, actual: unknown) {
      if (!identifier(id) || (session && session !== id)) throw Error();
      session = id;
      if (typeof actual === 'string') model = actual;
      o.ready(id, model);
      ready = true;
    }
    const user = (content: string) => send({type: 'user', message: {role: 'user', content}});
    let current: {id: string; model: string; usage: Usage} | undefined;
    function receiveClaude(m: Row) {
      if (m.session_id && session && m.session_id !== session) {if(!awaitingExit)finish();return;}
      if (o.activity) {
        const content = row(m.message).content;
        if (Array.isArray(content)) for (const value of content) {
          const part = row(value);
          if (m.type === 'assistant' && part.type === 'tool_use') toolStart(part.id, part.name, row(part.input));
          if (m.type === 'user' && part.type === 'tool_result') toolEnd(part.tool_use_id, part.is_error === true);
        }
        if (m.type === 'result' && Array.isArray(m.permission_denials)) for (const value of m.permission_denials) {
          const denied = row(value);
          toolStart(denied.tool_use_id, denied.tool_name, row(denied.tool_input));
          toolEnd(denied.tool_use_id, true, true);
        }
      }
      if(awaitingExit)return;
      if (m.type === 'system' && m.subtype === 'init') identify(m.session_id, m.model);
      if(m.type==='control_response'){const response=row(m.response);if((response.request_id===initialize||m.request_id===initialize)&&response.subtype==='success'&&Array.isArray(row(response.response).commands))o.commands?.(commandList(row(response.response).commands));}
      if(o.command&&m.type==='assistant')for(const part of Array.isArray(row(m.message).content)?row(m.message).content as unknown[]:[]){const value=row(part);if(value.type==='text'&&typeof value.text==='string')answer=(answer+value.text).slice(-32768);}
      if(o.command?.name==='compact'&&m.type==='system'&&m.subtype==='compact_boundary'&&m.session_id===session)compact=compactResult(m.compact_metadata);
      if (m.type === 'control_request') {
        const r = row(m.request);
        if (r.subtype !== 'hook_callback' || r.callback_id !== 'budget' || !o.allow()) return finish();
        send({type: 'control_response', response: {subtype: 'success', request_id: m.request_id, response: {continue: true}}});
      }
      if (m.type === 'rate_limit_event') {
        const r = row(m.rate_limit_info), key = r.rateLimitType;
        for (const name of ['five_hour', 'seven_day'] as const) {
          const w = row(row(r.unifiedWindows)[name] ?? (key === name ? r : null));
          if (typeof w.utilization === 'number' && w.utilization >= 0 && w.utilization <= 1) {
            o.rate({[name]: {utilization: w.utilization, resetsAt: count(w.resetsAt) ? w.resetsAt : undefined}});
            if (w.utilization === 1 && count(w.resetsAt)) resetAt = Math.max(resetAt ?? 0, w.resetsAt*1000);
          }
        }
        if (r.status === 'rejected' && ['five_hour','seven_day'].includes(String(key)))
          o.limit?.(count(r.resetsAt) ? r.resetsAt*1000 : resetAt);
      }
      if ((m.type === 'assistant' && m.error === 'rate_limit') ||
          (m.type === 'error' && row(m.error).type === 'rate_limit_error')) o.limit?.(resetAt);
      if ((m.type === 'assistant' && m.error === 'authentication_failed') ||
          (m.type === 'error' && row(m.error).type === 'authentication_error')) o.loginFailed?.();
      // The assistant envelope repeats the initial output estimate, even after a tool call.
      if (m.type === 'stream_event') {
        const event = row(m.event);
        if (event.type === 'message_start') {
          const msg = row(event.message);
          if (msg.model === '<synthetic>') return;
          identify(m.session_id, msg.model);
          if (!identifier(msg.id)) throw Error();
          const usage = normalizeUsage('claude', [msg]);
          current = {id: msg.id, model, usage};
          o.begin(msg.id, (usage.input ?? 0)+(usage.cacheWrite ?? 0)+(usage.cached ?? 0));
        } else if (event.type === 'message_delta' && current) {
          const output = row(event.usage).output_tokens;
          if (!count(output)) return;
          const usage = {...current.usage, output};
          o.measure({...current, usage}, (usage.input ?? 0)+(usage.cacheWrite ?? 0)+(usage.cached ?? 0)+output);
        } else if (event.type === 'message_stop') current = undefined;
      }
      if (m.type === 'result') {
        o.totals?.(modelTotals(m.modelUsage),typeof m.total_cost_usd==='number'&&Number.isFinite(m.total_cost_usd)&&m.total_cost_usd>=0?m.total_cost_usd:undefined);
        if(typeof m.result==='string')fallback=m.result.slice(-32768);
        if(/max_budget|budget_exceeded/.test(String(m.subtype)))o.budgetExceeded?.();
        protocolOk=m.session_id===session&&m.subtype==='success'&&m.is_error===false;
        resultOk=m.session_id===session&&m.is_error===false;
        if (m.usage && m.session_id === session) o.finalUsage(normalizeUsage('claude', [{id: 'result', usage: m.usage}]));
        const size = row(row(m.modelUsage)[model]).contextWindow;
        if (count(size) && size>0) o.window(model, size);
        if(ended)return;
        // Freeze the first result while Claude saves its cumulative counters on normal exit.
        // A forced cleanup must not turn the already confirmed ordinary turn into a failure.
        awaitingExit=true;
        exitTimer=setTimeout(()=>finish(o.command?false:resultOk),5000);
        child.stdin.end();
      }
    }
    function receiveCodex(m: Row) {
      if (typeof m.id === 'number' && messages.has(m.id)) {
        messages.get(m.id)!(!m.error); messages.delete(m.id); return;
      }
      const p = row(m.params), result = row(m.result);
      if (m.error && m.id !== 4) {
        if (row(row(m.error).data).codexErrorInfo === 'usageLimitExceeded') o.limit?.(resetAt);
        return finish();
      }
      if (p.threadId && p.threadId !== session) return;
      if (o.activity && (m.method === 'item/started' || m.method === 'item/completed')) {
        const item = row(p.item);
        if (['commandExecution','fileChange','mcpToolCall','dynamicToolCall'].includes(String(item.type))) {
          toolStart(item.id, item.type, item);
          if (m.method === 'item/completed') {
            const files = Array.isArray(item.changes) ? item.changes.flatMap(value => {
              const change = row(value), path = activityPath(change.path, o.workFolder);
              const move = activityPath(row(change.kind).move_path ?? row(change.kind).movePath, o.workFolder);
              return [...path ? [path] : [], ...move ? [move] : []];
            }) : undefined;
            toolEnd(item.id, item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0), item.status === 'declined', files);
          }
        }
      }
      if (m.method === 'account/rateLimits/updated') {
        const limits = row(p.rateLimits);
        for (const [name, value] of [['five_hour', limits.primary], ['seven_day', limits.secondary]] as const) {
          const w = row(value);
          if (typeof w.usedPercent === 'number' && w.usedPercent >= 0 && w.usedPercent <= 100) {
            o.rate({[name]: {utilization: w.usedPercent/100, resetsAt: count(w.resetsAt) ? w.resetsAt : undefined}});
            if (w.usedPercent === 100 && count(w.resetsAt)) resetAt = Math.max(resetAt ?? 0, w.resetsAt*1000);
          }
        }
      }
      if (m.id === 1) {
        send({method: 'initialized', params: {}});
        send({id: 2, method: session?'thread/resume': 'thread/start', params: {...(session?{threadId: session}: {}),
          model, approvalPolicy: 'never', sandbox: o.readOnly ? 'read-only' : 'danger-full-access',
          ...(o.workFolder ? {cwd: o.workFolder} : {}), config: {'features.multi_agent': false, mcp_servers: {}}}});
      } else if (m.id === 2) {
        identify(row(result.thread).id, result.model);
        send({id: 3, method: 'turn/start', params: {threadId: session, model: o.model, effort: o.effort ?? 'low', input: input(o.prompt)}});
      } else if (m.id === 3 || m.method === 'turn/started') {
        const id = row(m.id === 3 ? result.turn : p.turn).id;
        if (!identifier(id) || (turn && turn !== id)) return finish();
        turn = id;
      } else if (m.method === 'thread/tokenUsage/updated' && ready) {
        if (turn && p.turnId && p.turnId !== turn) return;
        const data = row(p.tokenUsage), total = snapshot(row(data.total)), last = row(data.last);
        if (count(data.modelContextWindow) && data.modelContextWindow>0) o.window(model, data.modelContextWindow);
        o.measure({model, id: 'c-'+total.input_tokens+'-'+total.output_tokens, total},
          count(last.inputTokens) ? last.inputTokens + (count(last.outputTokens)?last.outputTokens: 0) : undefined);
      } else if (m.method === 'turn/completed') {
        const outcome = row(p.turn);
        if (outcome.id === turn && outcome.status === 'failed' && row(outcome.error).codexErrorInfo === 'usageLimitExceeded') o.limit?.(resetAt);
        finish(!!turn && outcome.id === turn && outcome.status === 'completed');
      } else if (m.method === 'item/completed' && row(p.item).type === 'agentMessage' && typeof row(p.item).text === 'string') {
        o.answer?.(row(p.item).text as string);
      } else if (m.method && m.id !== undefined) send({id: m.id, error: {code: -32601, message: '지원하지 않습니다.'}});
    }
    child.once('error', broken).once('close', code=>{
      if(claude&&awaitingExit&&!ended){o.gracefulExit?.(code===0);finish(o.command?code===0&&protocolOk:resultOk);}else abort();
    });
    child.stdin.on('error', broken);
    child.stderr.on('error', broken).resume();
    child.stdout.setEncoding('utf8').on('error', broken).on('data', (chunk: string) => {
      if (ended) return;
      try {
        buffer += chunk;
        if (buffer.length > 8*1024*1024) return broken();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop()!;
        for (const line of lines) {
          if (ended) break;
          if (line.trim()) (claude ? receiveClaude : receiveCodex)(row(JSON.parse(line)));
        }
      } catch { broken(); }
    });
    o.signal.addEventListener('abort', abort, {once: true});
    if (o.signal.aborted) return abort();
    if(!o.command)o.warning(() => claude ? user(save) : turn && send({id: 4, method: 'turn/steer',
      params: {threadId: session, expectedTurnId: turn, input: input(save)}}));
    if(!o.command)o.message?.(text => {
      if (ended || awaitingExit || !ready || (!claude && !turn)) return Promise.resolve(false);
      if (claude) {user(text); return Promise.resolve(true);}
      return new Promise<boolean>(resolve => {
        const id = ++messageId;
        const timer = setTimeout(() => {messages.delete(id); resolve(false);}, 5000);
        messages.set(id, ok => {clearTimeout(timer); resolve(ok);});
        send({id, method: 'turn/steer', params: {threadId: session, expectedTurnId: turn, input: input(text)}});
      });
    });
    if (claude) {
      send({type: 'control_request', request_id: initialize, request: {subtype: 'initialize',
        hooks: {PreToolUse: [{hookCallbackIds: ['budget']}]}}});
      user(o.command?'/'+o.command.name+(o.command.args?' '+o.command.args:''):o.prompt);
    } else send({id: 1, method: 'initialize', params: {clientInfo: {name: 'agent_world', version: '1.0.0'}}});
  });
}
