import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {configuredTask, TeamRunner, type Task} from '../backend/agent-runner.js';
import {readHistory} from '../backend/agent-runner-history.js';

const haiku = 'claude-haiku-5-5', luna = 'gpt-6-luna';
function fixture(t: TestContext, cli: 'claude' | 'codex' = 'claude') {
  const dir = mkdtempSync(join(tmpdir(), 'aw-team-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const events: string[] = [], sent: any[] = [], sessions: string[] = [];
  const task: Task = {id: 'task:x', team: 'team:x', tenant: 'tenant:x', base: 'a'.repeat(40),
    owns: ['a'], check: ['private-check'], agents: [{role: 'role:x', cli, model: cli === 'claude' ? haiku : luna, prompt: 'private-text'}]};
  let fault = '', calls = 0, used = 0, tokens = 10, empty = false, history: any[] = [];
  let alert: (s: string) => void, during: () => void = () => {};
  function step(s: string) {
    events.push(s);
    if (fault === s) throw Error('private-error');
  }
  const deps = {
    admission: {
      async reserve(_: unknown, memory: (s: string) => number) {
        used = memory('box');
        step('reserve');
        return fault === 'wait' ? {ok: false as const, reason: '메모리 부족'} : {ok: true as const, name: 'box'};
      },
      async markRunning() {step('mark')}, async release() {step('release')},
    },
    box: {async create() {step('create'); return 'box'}, async start() {step('boot')}, async stop() {step('off')},
      async remove() {step('remove')}, async status() {return 'stopped' as const}},
    tools: {async install() {step('tools'); return {claude: 'a', codex: 'b', 'codex-exec-server': 'c', 'codex-code-mode-host': 'd'}}, async check() {return Buffer.alloc(0)}},
    files: () => ({
      async put() {step('put')},
      apply() {step('apply')},
      async collect() {step('collect'); return Buffer.from(JSON.stringify(empty ? [task.base] : [task.base, ['a', '100644', 'YQ==']]))},
      async check() {
        step('check');
        if (fault === 'busy') return {ok: false as const, reason: '메모리 부족'};
        return {ok: true as const, hash: 'digest'};
      },
    }),
    async recover() {step('recover')}, async history() {return history},
    async open(_: string, _hash: unknown, notify: (s: string) => void) {
      step('guard'); alert = notify;
      return {
        async memoryBytes() {return 123},
        async stop(agent?: string) {step(agent ? 'kill-'+agent : 'kill')},
        start(agent: string, provider: string, args: string[], account?: string) {
          step('launch');
          const n = ++calls;
          if (args.includes('--include-partial-messages')) events.push('stream');
          assert.ok(args.includes(provider === 'claude'?'--strict-mcp-config': 'mcp_servers={}'));
          assert.ok(args.includes(provider === 'claude'?'Agent,Task': 'features.multi_agent=false'));
          assert.ok(!args.join(' ').includes('private-'));
          const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true});
          const emit = (obj: unknown) => child.stdout.write(JSON.stringify(obj)+'\r\n');
          const model = args[args.indexOf('--model')+1];
          const sid = args[args.indexOf(args.includes('--resume')?'--resume': '--session-id')+1];
          if (provider === 'claude') sessions.push(sid);
          events.push(account ?? '-');
          child.stdin.on('data', data => {
            if (account && data.toString() === account) return;
            const req = JSON.parse(data.toString());
            sent.push(req);
            queueMicrotask(() => {
              if (req.method === 'initialize') emit({id: req.id, result: {}});
              if (req.method === 'thread/start' || req.method === 'thread/resume') {
                sessions.push(req.params.threadId ?? 'thread-1');
                emit({id: req.id, result: {thread: {id: 'thread-1'}, model: req.params.model}});
              }
              if (req.method === 'turn/start') {
                emit({id: req.id, result: {turn: {id: 't'+n}}});
                emit({method: 'thread/tokenUsage/updated', params: {threadId: 'thread-1', turnId: 't'+n,
                  tokenUsage: {total: {inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0}, last: {inputTokens: tokens}}}});
                emit({method: 'turn/completed', params: {threadId: 'thread-1', turn: {id: 't'+n, status: fault === 'result'?'failed': 'completed'}}});
              }
              if (req.type === 'control_response') return emit({type: 'result', session_id: sid, is_error: false});
              if (req.type !== 'user' || !req.message.content.includes('private-text')) return;
              during();
              if (fault === 'silent') return;
              if (fault === 'rogue') return alert('등록되지 않은 CLI');
              emit({type: 'system', subtype: 'init', session_id: sid, model});
              emit({type: 'rate_limit_event', rate_limit_info: {rateLimitType: 'five_hour', utilization: 0.7, resetsAt: 123, org: 'private-org', unifiedWindows: {seven_day: {utilization: 0.4, resetsAt: 654}}}});
              const streamed = ['delta','gap','interrupted','short'].includes(fault);
              const usage = {input_tokens: tokens, output_tokens: streamed ? 8 : 0,
                cache_read_input_tokens: streamed ? 7 : 0, cache_creation_input_tokens: streamed ? 3 : 0,
                cache_creation: {ephemeral_1h_input_tokens: 0}};
              const message = {id: 'm'+n, model, usage};
              const stream = (event: unknown) => emit({type: 'stream_event', session_id: sid, event});
              stream({type: 'message_start', message});
              if (fault === 'interrupted') return alert('등록되지 않은 CLI');
              emit({type: 'assistant', session_id: sid, message});
              stream({type: 'message_delta', usage: {output_tokens: streamed ? 301 : 0}});
              stream({type: 'message_stop'});
              if (fault === 'hook') return emit({type: 'control_request', request_id: 'hook', request: {subtype: 'hook_callback', callback_id: 'budget'}});
              if (fault === 'hang-after') return;
              emit({type: 'result', session_id: fault === 'sid'?'wrong': sid,
                usage: {...usage, output_tokens: fault === 'gap' ? 330 : fault === 'short' ? 20 : streamed ? 301 : 0},
                modelUsage: {[model]: {contextWindow: fault === 'small'?6: 10000}}, is_error: fault === 'result' || (fault === 'once' && n === 2), result: '완료'});
            });
          });
          return child;
        },
      };
    },
  };
  const runner = new TeamRunner(dir, deps);
  return {task, runner, dir, events, sent, sessions, restart: () => new TeamRunner(dir, deps),
    fault: (s: string) => fault = s, during: (fn: () => void) => during = fn, tokens: (n: number) => tokens = n,
    empty: () => empty = true, history: (h: any[]) => history = h, used: () => used};
}

test('startup unwinds every failed phase and reports admission wait', async t => {
  for (const phase of ['create', 'boot', 'mark', 'tools', 'put', 'guard', 'launch', 'wait']) {
    const f = fixture(t); f.fault(phase);
    const result = await f.runner.run(f.task);
    assert.equal(result.status, phase === 'wait'?'waiting': 'failed', phase);
    if (phase !== 'wait') assert.ok(f.events.includes('release'));
    if (!['create', 'wait'].includes(phase)) assert.ok(f.events.includes('remove'));
    if (phase === 'wait') assert.match(result.reason!, /메모리/);
  }
});

test('Claude queues changes, retains A B A and account rates across recovery, redacts state', async t => {
  const f = fixture(t);
  f.task.agents[0].account = 'alias';
  await assert.rejects(f.runner.run(f.task), /계정/);
  f.task.accounts = ['alias'];
  f.during(() => f.runner.model('task:x', 'role:x', 'claude-sonnet-5-5'));
  const a = await f.runner.run(f.task);
  assert.equal(a.status, 'pass');
  assert.equal(a.agents[0].pending?.model, 'claude-sonnet-5-5');
  assert.equal(a.agents[0].rates?.five_hour?.utilization, 0.7);
  assert.equal(a.agents[0].rates?.seven_day?.resetsAt, 654);
  f.during(() => {});
  const b = await f.restart().run(f.task, true);
  assert.equal(b.agents[0].model, 'claude-sonnet-5-5');
  f.runner.model('task:x', 'role:x', haiku);
  assert.equal((await f.runner.run(f.task, true)).agents[0].model, haiku);
  assert.equal(new Set(f.sessions).size, 1);
  assert.ok(f.events.indexOf('recover')<f.events.lastIndexOf('launch'));
  assert.ok(f.events.includes('alias'));
  for (const file of readdirSync(f.dir, {recursive: true, withFileTypes: true})) if (file.isFile())
    assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), /private-|완료/);
});

test('Codex replays totals once, steers at 80%, stops at 90%, resumes on increased budget', async t => {
  const f = fixture(t, 'codex'); f.task.limits = {tokens: 100}; f.tokens(80);
  assert.equal((await f.runner.run(f.task)).usage?.tokens, 80);
  assert.ok(f.sent.some(m => m.method === 'turn/steer'));
  f.task.limits.tokens = 300;
  assert.equal((await f.runner.run(f.task, true)).usage?.tokens, 80);
  f.tokens(280);
  assert.equal((await f.runner.run(f.task, true)).status, 'stopped');
  f.task.limits.tokens = 2000; f.tokens(300);
  assert.equal((await f.runner.run(f.task, true)).status, 'pass');
  assert.equal(new Set(f.sessions).size, 1);
});

test('resume errors retry once with previous model, never silently replace session', async t => {
  for (const mode of ['once', 'sid', 'result', 'codex']) {
    const f = fixture(t, mode === 'codex'?'codex': 'claude');
    await f.runner.run(f.task);
    f.runner.model('task:x', 'role:x', mode === 'codex'?'gpt-6-sol': 'claude-sonnet-5-5');
    f.fault(mode === 'codex'?'result': mode);
    const result = await f.runner.run(f.task, true);
    assert.equal(result.status, mode === 'once'?'pass': 'failed');
    assert.equal(f.sessions.length, 3);
    assert.equal(new Set(f.sessions).size, 1);
    assert.ok(f.events.indexOf('kill-main')<f.events.lastIndexOf('launch'));
  }
});

test('rejects unknown price, smaller context, unapproved handoff, extra workers and unsupported CLI', async t => {
  const f = fixture(t); f.task.limits = {usd: 1};
  await f.runner.run(f.task);
  assert.throws(() => f.runner.model('task:x', 'role:x', 'unknown'), /단가/);
  assert.throws(() => f.runner.model('task:x', 'role:x', haiku, {context: 1}), /문맥/);
  assert.throws(() => f.runner.model('task:x', 'role:x', luna, {cli: 'codex'}), /인계/);
  f.runner.model('task:x', 'role:x', luna, {cli: 'codex', handoff: true});
  f.task.agents[0].handoff = 'private-note';
  assert.equal((await f.runner.run(f.task, true)).agents[0].session, 'thread-1');
  f.task.agents = Array(6).fill(f.task.agents[0]);
  await assert.rejects(f.runner.run(f.task), /에이전트/);
  f.task.agents = [{...f.task.agents[0], cli: 'antigravity' as 'codex'}];
  await assert.rejects(f.runner.run(f.task), /에이전트/);
});

test('time, rogue CLI, manual stop, late usage and false completion', async t => {
  for (const phase of ['silent', 'rogue', 'manual', 'empty', 'check', 'collect']) {
    const f = fixture(t); f.fault(phase);
    if (phase === 'silent') f.task.limits = {callMs: 50};
    if (phase === 'manual') f.during(() => f.runner.stop('task:x'));
    if (phase === 'empty') f.empty();
    const result = await f.runner.run(f.task);
    assert.equal(result.status, ['empty', 'check', 'collect'].includes(phase)?'failed': 'stopped', phase);
    assert.ok(f.events.includes('kill'));
  }
});



test('keeps reserved filenames separate from role names and includes actual sessions in run records', async t => {
  const f = fixture(t);
  f.task.agents[0].role = 'role:stop';
  f.during(() => f.runner.model(f.task.id, 'role:stop', 'claude-sonnet-5-5'));
  assert.equal((await f.runner.run(f.task)).status, 'pass');
  f.during(() => {});
  const result = await f.runner.run(f.task, true);
  assert.equal(result.agents[0].model, 'claude-sonnet-5-5');
  const records = readFileSync(join(f.dir, 'runs.jsonl'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => r.model), [haiku, 'claude-sonnet-5-5']);
  assert.ok(records.every(r => r.id.startsWith('run:'+f.sessions[0]+'_') && r.usd>0));
});

test('late usage, shorter histories and unknown sessions cannot reduce a task total', async t => {
  const f = fixture(t);
  const a = await f.runner.run(f.task);
  const usage = {input: 30, output: 1, cached: 0, cacheWrite: 0, cacheWrite1h: 0};
  f.history([{session: a.agents[0].session, id: 'm1', model: haiku, usage}, {session: 'other', id: 'foreign', model: haiku, usage}]);
  const b = await f.runner.run(f.task, true);
  assert.equal(b.usage?.tokens, 72);
  assert.equal(b.usage?.partial, true);
  f.history([]);
  assert.equal((await f.runner.run(f.task, true)).usage?.tokens, 82);
});

test('one coordinator and four separate workers, all stopped together on aggregated budget', async t => {
  const f = fixture(t);
  f.task.agents = Array.from({length: 5}, (_, i) => ({...f.task.agents[0], role: 'role:a'+i}));
  f.task.limits = {tokens: 100};
  f.tokens(19);
  const r = await f.runner.run(f.task);
  assert.equal(f.events.filter(e => e === 'launch').length, 5);
  assert.equal(r.status, 'stopped');
  assert.equal(r.usage?.tokens, 95);
  assert.equal(f.events.filter(e => e === 'kill').length, 1);
});

test('a live team publishes fresh memory to the next admission request', async t => {
  const f = fixture(t);
  let other: ReturnType<TeamRunner['run']> | undefined;
  f.during(() => {
    if (!other) other = f.runner.run({...f.task, id: 'task:y'});
  });
  await f.runner.run(f.task);
  await other;
  assert.equal(f.used(), 123);
});

test('rejected price before launch, task timeout and interrupted Codex count', async t => {
  const f = fixture(t, 'codex');
  f.task.limits = {usd: 1};
  f.task.agents[0].model = 'unknown';
  await assert.rejects(f.runner.run(f.task), /단가/);
  assert.equal(f.events.length, 0);
  f.task.agents[0].model = luna;
  f.task.limits = {taskMs: 0};
  assert.equal((await f.runner.run(f.task)).status, 'stopped');
  assert.ok(!f.events.includes('launch'));
});


test('Claude hook rejects overcommit and timers still apply after a measurement', async t => {
  for (const mode of ['hook', 'hang-after']) {
    const f = fixture(t);
    f.task.limits = {tokens: 100, callMs: 100};
    f.tokens(60); f.fault(mode);
    const state = await f.runner.run(f.task);
    assert.equal(state.status, 'stopped');
    assert.equal(state.usage?.tokens, 60);
  }
});

test('a changed task file cannot weaken final verification on resume', async t => {
  const f = fixture(t);
  await f.runner.run(f.task);
  f.task.check = ['other'];
  await assert.rejects(f.runner.run(f.task, true), /같은 과제/);
});

test('allows retry after a launch failure without leaving a sandbox or ledger lock', async t => {
  const f = fixture(t); f.fault('launch');
  await f.runner.run(f.task);
  f.fault('');
  assert.equal((await f.runner.run(f.task)).status, 'pass');
});

test('remembered context size blocks a switch back to a smaller model', async t => {
  const f = fixture(t); f.fault('small');
  await f.runner.run(f.task);
  f.runner.model('task:x', 'role:x', 'claude-sonnet-5-5');
  await f.runner.run(f.task, true);
  assert.throws(() => f.runner.model('task:x', 'role:x', haiku), /문맥/);
});

test('a stopped model change stays queued until a turn actually starts', async t => {
  const f = fixture(t);
  await f.runner.run(f.task);
  f.runner.model('task:x', 'role:x', 'claude-sonnet-5-5');
  f.task.limits = {tokens: 10};
  const r = await f.runner.run(f.task, true);
  assert.equal(r.status, 'stopped');
  assert.equal(r.agents[0].pending?.model, 'claude-sonnet-5-5');
  f.task.limits.tokens = 1000;
  assert.equal((await f.runner.run(f.task, true)).agents[0].model, 'claude-sonnet-5-5');
});

test('a successful tool turn checks fresh changes and returns a verified patch for later approval', async t => {
  const f = fixture(t);
  const r = await f.runner.run(f.task);
  assert.equal(r.status, 'pass');
  assert.ok(r.hash);
  assert.equal(f.events.indexOf('off')<f.events.indexOf('check'), true);
  await assert.rejects(f.runner.apply(f.task.id, 'wrong'));
  await assert.rejects(f.restart().apply(f.task.id, r.hash!));
  assert.ok(!f.events.includes('apply'));
  await f.runner.apply(f.task.id, r.hash!);
  assert.ok(f.events.includes('apply'));
});

test('organization narrows limits and ownership, and rejects extra unregistered roles', async t => {
  const f = fixture(t);
  const dir = join(f.dir, 'data', 'org');
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'org.json'), JSON.stringify({version: 1, tenants: [{
    id: 'tenant:x', name: 'X', topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, limits: {teamsRunning: 1},
    teams: [{id: 'team:x', name: 'X', owns: ['a'], coordinator: {id: 'role:x', kind: 'team-coordinator', agent: 'claude'},
      members: [], limits: {tokensPerTask: 101, usdPerTask: 2}}]}]}));
  f.task.limits = {tokens: 999, usd: 1};
  const task = await configuredTask(f.dir, f.task);
  assert.equal(task.teamsRunning, 1);
  assert.deepEqual(task.limits, {tokens: 101, usd: 1});
  await assert.rejects(configuredTask(f.dir, {...f.task, owns: ['ab']}));
  f.task.agents.push({...f.task.agents[0], role: 'role:y'});
  await assert.rejects(configuredTask(f.dir, f.task));
});

test('team CLI loads TypeScript in node, rejects extra arguments and hides private input', () => {
  const child = spawnSync(process.execPath, ['scripts/team.mjs', 'start', 'unknown.json', 'private-text'], {encoding: 'utf8'});
  assert.equal(child.status, 1);
  assert.match(child.stdout, /약간 넘을 수 있는 한도.*보안 경계가 아닙니다/);
  assert.match(child.stderr, /사용법/);
  assert.doesNotMatch(child.stdout+child.stderr, /private-text/);
});

test('Claude delta replaces assistant estimates and result only adds missing tokens', async t => {
  for (const fault of ['delta','gap','short']) {
    const f = fixture(t);
    f.fault(fault);
    const result = await f.runner.run(f.task);
    assert.equal(result.usage?.tokens, fault === 'gap' ? 350 : 321);
    assert.ok(f.events.includes('stream'));
    assert.equal(result.usage?.partial, fault === 'gap');
    const record = JSON.parse(readFileSync(join(f.dir,'runs.jsonl'),'utf8'));
    assert.equal(record.output, fault === 'gap' ? 330 : 301);
  }
});

test('Claude interruption counts known input but keeps output unknown', async t => {
  const f = fixture(t);
  f.fault('interrupted');
  const result = await f.runner.run(f.task);
  assert.equal(result.usage?.tokens, 20);
  assert.equal(result.usage?.unknown, 1);
  assert.equal(result.status, 'stopped');
});

test('Claude delta triggers stop before a result arrives', async t => {
  const f = fixture(t);
  f.task.limits = {tokens: 350};
  f.fault('delta');
  const result = await f.runner.run(f.task);
  assert.equal(result.status, 'stopped');
  assert.equal(result.usage?.tokens, 321);
});

test('history reads dotted model IDs around a corrupt row and marks partial', async t => {
  const f = fixture(t);
  const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill: () => true});
  const line = (model: string, n: number) => JSON.stringify(['codex','thread-1',model,null,{input_tokens:n,output_tokens:1}]);
  child.stdin.on('finish', () => {
    child.stdout.write([line('gpt-5.6-luna',1),'bad',line('not valid',2),line('gpt-6.3-astra',3)].join('\r\n'));
    child.emit('close',0);
  });
  const history = await readHistory({exec: () => child}, 'box');
  assert.deepEqual(history.map(h=>h.model), ['gpt-5.6-luna','gpt-6.3-astra']);
  assert.equal(history.partial, true);
  f.history(history);
  assert.equal((await f.runner.run(f.task)).usage?.partial,true);
});

test('waiting for verification resumes collection and checks without another model call', async t => {
  const f = fixture(t);
  f.fault('busy');
  assert.equal((await f.runner.run(f.task)).status, 'waiting');
  f.fault('');
  await assert.rejects(f.restart().run({...f.task,owns:['b']},true));
  await assert.rejects(f.restart().run({...f.task,check:['other']},true));
  const result = await f.restart().run(f.task,true);
  assert.equal(result.status, 'pass');
  assert.equal(f.events.filter(e=>e==='launch').length,1);
  assert.equal(f.events.filter(e=>e==='collect').length,2);
  assert.equal(result.usage?.tokens,10);
});

test('a successful model fallback is visible in status and the CLI', async t => {
  const f = fixture(t);
  await f.runner.run(f.task);
  f.runner.model(f.task.id,'role:x','claude-sonnet-5-5');
  f.fault('once');
  const result = await f.runner.run(f.task,true);
  assert.equal(result.status,'pass');
  assert.match(f.restart().status(f.task.id).agents[0].notice ?? '',/새 모델로 이어가지 못해 이전 모델로 계속/);
  assert.match(readFileSync('scripts/team.mjs','utf8'),/a\.notice/);
});

test('remove only after successful apply and report cleanup failure without reapplying', async t => {
  for (const mode of ['','remove','apply']) {
    const f = fixture(t);
    const result = await f.runner.run(f.task);
    f.fault(mode);
    assert.ok(!f.events.includes('remove'));
    if (mode === 'apply') {
      await assert.rejects(async()=>f.runner.apply(f.task.id,result.hash!));
      assert.ok(!f.events.includes('remove'));
      continue;
    }
    await f.runner.apply(f.task.id,result.hash!);
    const state = f.restart().status(f.task.id);
    assert.ok(f.events.indexOf('remove')>f.events.indexOf('apply'));
    assert.equal(state.status,'pass');
    assert.equal(state.applied,true);
    assert.equal(state.name, mode === 'remove' ? 'box' : undefined);
    if (mode === 'remove') assert.match(state.reason ?? '',/적용.*삭제/);
    await assert.rejects(async()=>f.runner.apply(f.task.id,result.hash!));
    await assert.rejects(f.runner.run(f.task,true));
  }
});

test('result corrections do not double count a later matching transcript', async t => {
  const f = fixture(t);
  f.fault('gap');
  f.during(() => f.history([{session: f.sessions[0], id: 'm1', model: haiku,
    usage: {input: 10, cached: 7, cacheWrite: 3, cacheWrite1h: 0, output: 330}}]));
  const result = await f.runner.run(f.task);
  assert.equal(result.usage?.tokens, 350);
  assert.equal(result.usage?.partial, true);
});

test('a passed check clears the pending phase for the next rework turn', async t => {
  const f = fixture(t);
  f.fault('busy');
  await f.runner.run(f.task);
  f.fault('');
  await f.runner.run(f.task, true);
  await f.runner.run(f.task, true);
  assert.equal(f.events.filter(e => e === 'launch').length, 2);
});

test('apply cannot remove a sandbox while a separate runner resumes the same task', async t => {
  const f = fixture(t);
  const state = await f.runner.run(f.task);
  const next = f.restart().run(f.task, true);
  await assert.rejects(f.runner.apply(f.task.id, state.hash!));
  await next;
  assert.ok(!f.events.includes('apply'));
  assert.ok(!f.events.includes('remove'));
});
