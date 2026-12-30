import {randomUUID} from 'node:crypto';
import type {Launch} from './sandbox.js';
import {count, normalizeUsage, row, type Row, type Usage} from '../shared/run-usage.mjs';

export type Cli = 'claude' | 'codex';
export type Snapshot = {input_tokens: number; cached_input_tokens: number; cache_write_input_tokens: number; output_tokens: number};
export type Rates = Partial<Record<'five_hour' | 'seven_day', {utilization: number; resetsAt?: number}>>;
export type Measurement = {model: string; id: string; usage?: Usage; total?: Snapshot};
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
  cli: Cli; model: string; session?: string; initial: string; prompt: string; signal: AbortSignal;
  ready: (session: string, model: string) => void;
  rate: (rates: Rates) => void;
  window: (model: string, size: number) => void;
  measure: (data: Measurement, context?: number) => void;
  begin: (id: string, input: number) => void;
  finalUsage: (usage: Usage) => void;
  allow: () => boolean;
  launch: (args: string[]) => ReturnType<Launch>;
  warning: (send: () => void) => void;
  limit?: (resetAt?: number) => void;
  loginFailed?: () => void;
};

const save = '한도의 80%에 도달했습니다. 작업을 저장하고 정리한 뒤 인계 메모를 작성하세요.';
const input = (text: string) => [{type: 'text', text, text_elements: []}];

// Only consume protocol fields. Neither stderr nor the conversation belongs in host logs.
export function runCli(o: Options) {
  const claude = o.cli === 'claude';
  const args = claude ? ['-p', '--verbose', '--include-partial-messages', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disallowedTools', 'Agent,Task',
    '--permission-mode', 'bypassPermissions', '--model', o.model,
    ...(o.session ? ['--resume', o.session] : ['--session-id', o.initial])]
    : ['app-server', '-c', 'features.multi_agent=false', '-c', 'mcp_servers={}'];
  const child = o.launch(args);
  return new Promise<boolean>(resolve => {
    let ended = false, buffer = '', session = o.session ?? (claude ? o.initial : undefined), model = o.model, turn = '', ready = false;
    let resetAt: number | undefined;
    const finish = (ok = false) => {
      if (ended) return;
      ended = true;
      o.signal.removeEventListener('abort', abort);
      child.stdin.end();
      resolve(ok && ready);
    };
    const abort = () => finish();
    const send = (data: unknown) => {
      if (!ended) child.stdin.write(JSON.stringify(data)+'\n');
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
      if (m.session_id && session && m.session_id !== session) return finish();
      if (m.type === 'system' && m.subtype === 'init') identify(m.session_id, m.model);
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
        if (m.usage && m.session_id === session) o.finalUsage(normalizeUsage('claude', [{id: 'result', usage: m.usage}]));
        const size = row(row(m.modelUsage)[model]).contextWindow;
        if (count(size) && size>0) o.window(model, size);
        finish(m.session_id === session && m.is_error === false);
      }
    }
    function receiveCodex(m: Row) {
      const p = row(m.params), result = row(m.result);
      if (m.error && m.id !== 4) {
        if (row(row(m.error).data).codexErrorInfo === 'usageLimitExceeded') o.limit?.(resetAt);
        return finish();
      }
      if (p.threadId && p.threadId !== session) return;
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
          model, approvalPolicy: 'never', sandbox: 'danger-full-access', config: {'features.multi_agent': false, mcp_servers: {}}}});
      } else if (m.id === 2) {
        identify(row(result.thread).id, result.model);
        send({id: 3, method: 'turn/start', params: {threadId: session, model: o.model, effort: 'low', input: input(o.prompt)}});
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
      } else if (m.method && m.id !== undefined) send({id: m.id, error: {code: -32601, message: '지원하지 않습니다.'}});
    }
    child.once('error', abort).once('close', abort);
    child.stdin.on('error', abort);
    child.stderr.on('error', abort).resume();
    child.stdout.setEncoding('utf8').on('error', abort).on('data', (chunk: string) => {
      if (ended) return;
      try {
        buffer += chunk;
        if (buffer.length > 8*1024*1024) return finish();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop()!;
        for (const line of lines) {
          if (ended) break;
          if (line.trim()) (claude ? receiveClaude : receiveCodex)(row(JSON.parse(line)));
        }
      } catch { finish(); }
    });
    o.signal.addEventListener('abort', abort, {once: true});
    if (o.signal.aborted) return abort();
    o.warning(() => claude ? user(save) : turn && send({id: 4, method: 'turn/steer',
      params: {threadId: session, expectedTurnId: turn, input: input(save)}}));
    if (claude) {
      send({type: 'control_request', request_id: randomUUID(), request: {subtype: 'initialize',
        hooks: {PreToolUse: [{hookCallbackIds: ['budget']}]}}});
      user(o.prompt);
    } else send({id: 1, method: 'initialize', params: {clientInfo: {name: 'agent_world', version: '1.0.0'}}});
  });
}
