import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {TeamRunner} from '../backend/agent-runner.js';
import {createCoordinator, type Approve, type GoalRunner, type GoalTask, type RunState} from '../backend/coordinator.js';
import {readOrg} from '../backend/org-store.js';
import type {Ask} from '../backend/top-agent.js';

const base = 'a'.repeat(40);
const team = (name: string, agent = 'claude') => ({id: 'team:' + name, name, owns: ['src/' + name],
  coordinator: {id: `role:${name}-lead`, kind: 'team-coordinator', agent},
  members: [{id: `role:${name}-1`, kind: 'worker', agent: 'claude'}]});
const organisation = (top = 'claude') => ({version: 1, accounts: [{id: 'account:one', agent: 'claude', label: '첫 계정'}],
  tenants: [{id: 'tenant:main', name: '메인', topCoordinator: {id: 'role:top', kind: 'top', agent: top},
    limits: {teamsRunning: 2}, teams: [team('web'), team('api', 'codex'), team('docs')]}]});
const work = (name: string, teamName: string, after: string[] = [], file = name) => ({
  id: 'task:' + name, team: 'team:' + teamName, title: name + ' 작업', risk: 'low', difficulty: 'low',
  owns: [`src/${teamName}/${file}.ts`], after: after.map(a => 'task:' + a),
  agents: [{role: `role:${teamName}-lead`, prompt: name + ' 지시'}],
});
const plan = (...tasks: ReturnType<typeof work>[]) => ({summary: '계획', tasks, coverage: [{request: '목표', tasks: tasks.map(t => t.id)}]});
const goal = {id: 'goal:demo', tenant: 'tenant:main', text: '화면과 API를 만들어 주세요', base, check: ['npm', 'test']};

// Answers planning and summary calls; records what the top coordinator was shown.
function fakeAsk(...plans: unknown[]) {
  const prompts: string[] = [], whos: {cli: string; model: string; role: string}[] = [];
  const ask: Ask = async (who, prompt, schema) => {
    whos.push(who);
    prompts.push(prompt);
    const usage = {input: 10, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 5, usd: 0.01};
    if (!('tasks' in (schema as {properties: object}).properties)) return {ok: true, value: {summary: '요약입니다.'}, usage};
    const next = plans.shift();
    if (next === undefined) return {ok: false, reason: '준비한 답이 없습니다.'};
    return {ok: true, value: next, usage};
  };
  return {ask, prompts, whos};
}

type Script = (task: GoalTask, resume: boolean) => Partial<RunState> | Promise<Partial<RunState>>;
// Refuses what TeamRunner refuses: wrong resume flags, unchecked or repeated applies, a folder that differs.
function fakeRunner(script: Script = () => ({}), verify: () => {status: 'pass' | 'waiting' | 'failed'; reason?: string} = () => ({status: 'pass'})) {
  const states = new Map<string, RunState>(), folder: string[] = [], stopped: string[] = [], events: string[] = [];
  const runs: {task: GoalTask; resume: boolean}[] = [], verified: string[][] = [];
  let checked = 0;
  const runner: GoalRunner = {
    status(id) {
      const state = states.get(id);
      if (!state) throw Object.assign(Error('없음'), {code: 'ENOENT'});
      return {...state};
    },
    async run(task, resume = false) {
      const previous = states.get(task.id);
      if (resume && !previous) throw Error('같은 과제와 팀으로 재개하세요.');
      if (!resume && previous) throw Error('이미 시작한 과제입니다. 재개하세요.');
      if (previous?.applied) throw Error('이미 변경분을 적용한 과제입니다.');
      runs.push({task, resume});
      events.push('run ' + task.id);
      states.set(task.id, {status: 'running'});
      const state: RunState = {status: 'pass', hash: 'hash-' + ++checked, usage: {tokens: 100, usd: 0.1}, ...await script(task, resume)};
      states.set(task.id, state);
      events.push('ran ' + task.id);
      return {...state};
    },
    stop(id) { stopped.push(id); },
    async apply(id, hash, applied) {
      const state = states.get(id);
      if (!state || state.status !== 'pass' || state.hash !== hash || state.applied) throw Error('검사와 승인이 끝난 변경분을 찾지 못했습니다.');
      if (applied.slice().sort().join() !== folder.slice().sort().join()) throw Error('작업 폴더가 기준 커밋과 다릅니다.');
      folder.push(id);
      state.applied = true;
      events.push('apply ' + id);
    },
    async checkApplied(_task, applied) { verified.push(applied); return verify(); },
  };
  return {runner, states, folder, stopped, events, runs, verified};
}

function setup(t: TestContext, options: {plans?: unknown[]; script?: Script; approve?: Approve; top?: string;
  verify?: Parameters<typeof fakeRunner>[1]} = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'aw-goal-'));
  t.after(() => rmSync(repo, {recursive: true, force: true, maxRetries: 3}));
  mkdirSync(join(repo, 'data', 'org'), {recursive: true});
  writeFileSync(join(repo, 'data', 'org', 'org.json'), JSON.stringify(organisation(options.top)));
  const top = fakeAsk(...options.plans ?? [plan(work('web', 'web'))]);
  const fake = fakeRunner(options.script, options.verify);
  const approvals: Parameters<Approve>[0][] = [], sleeps: number[] = [];
  const approve: Approve = async input => {
    approvals.push(input);
    return options.approve ? options.approve(input) : {status: 'approved', by: 'role:top', reason: '확인했습니다.'};
  };
  const make = () => createCoordinator({repo, ask: top.ask, runner: fake.runner, readOrg, approve,
    lessons: () => '교훈: 먼저 시험을 만든다', sleep: async ms => { sleeps.push(ms); await tick(); },
    project: {ready(b: string) { if (b !== base) throw Error('기준 커밋이 현재 커밋과 다릅니다.'); }, files: () => ['src/web/a.ts', 'README.md']}});
  return {repo, top, ...fake, approvals, sleeps, make, co: make()};
}
const statuses = (view: {tasks: {id: string; status: string}[]}) => Object.fromEntries(view.tasks.map(t => [t.id, t.status]));

test('runs waves at once, applies before dependents start, checks the whole result, then summarises', async t => {
  // Neither task of the first wave can finish until both have started.
  let started = 0, open = () => {};
  const both = new Promise<void>(resolve => { open = resolve; });
  const env = setup(t, {plans: [plan(work('web', 'web'), work('api', 'api'), work('docs', 'docs', ['web', 'api']))],
    script: async task => {
      if (task.team === 'team:docs') return {};
      if (++started === 2) open();
      await both;
      return {};
    }});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'done');
  assert.equal(view.summary, '요약입니다.');
  assert.deepEqual(env.events.slice(0, 2), ['run task:demo_web', 'run task:demo_api']);
  assert.equal(started, 2);
  const docs = env.runs.find(r => r.task.id === 'task:demo_docs')!;
  assert.deepEqual(docs.task.applied?.slice().sort(), ['task:demo_api', 'task:demo_web']);
  assert.ok(env.events.indexOf('apply task:demo_web') < env.events.indexOf('run task:demo_docs'));
  assert.ok(env.events.indexOf('apply task:demo_api') < env.events.indexOf('run task:demo_docs'));
  assert.equal(env.verified.length, 1);
  assert.equal(env.verified[0].length, 3);
  assert.equal(env.approvals[0].task.risk, 'low');
  const api = env.runs.find(r => r.task.id === 'task:demo_api')!.task;
  assert.deepEqual([api.agents[0].cli, api.agents[0].model, api.base], ['codex', 'gpt-6.1-sol', base]);
  assert.match(api.agents[0].prompt, /api 지시[\s\S]*src\/api\/api\.ts[\s\S]*교훈: 먼저 시험을 만든다/);
  assert.deepEqual(env.top.whos[0], {role: 'role:top', cli: 'claude', model: 'claude-opus-5-5'});
  assert.match(env.top.prompts[0], /team:web[\s\S]*src\/web\/a\.ts[\s\S]*교훈/);
  assert.ok(view.relations.some(r => r.join(' ') === 'task:demo_web partOf goal:demo'));
  assert.ok(view.relations.some(r => r.join(' ') === 'task:demo_docs dependsOn task:demo_api'));
  assert.ok(!JSON.stringify(view).includes('지시'), 'prompts stay inside');
  assert.equal(view.usage.calls, 2);
  assert.equal(view.usage.usd, 0.02);
  const records = readFileSync(join(env.repo, 'data', 'goals', 'demo.runs.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(records.map(r => [r.task, r.tenant, r.performedBy, r.usd]), Array(2).fill([null, 'tenant:main', 'role:top', 0.01]));
});

test('sends plan errors back once and fails on the second bad plan without running anything', async t => {
  const bad = plan(work('web', 'web', ['nope']));
  const env = setup(t, {plans: [bad, plan()]});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'failed');
  assert.match(env.top.prompts[1], /존재하지 않는 작업 번호/);
  assert.match(view.reason!, /작업/);
  assert.equal(env.runs.length, 0);
  assert.equal(env.top.prompts.length, 2);
  assert.equal((await env.co.resume(goal.id)).status, 'failed');
  assert.equal(env.top.prompts.length, 2, 'a failed goal is not paid for again');
});

test('a direction question waits for the user and continues with the answer', async t => {
  const env = setup(t, {plans: [{question: '웹만 만들까요?'}, plan(work('web', 'web'))]});
  const asked = await env.co.start(goal);
  assert.deepEqual([asked.status, asked.question], ['needs-user', '웹만 만들까요?']);
  assert.equal((await env.co.resume(goal.id)).status, 'needs-user');
  assert.equal(env.top.prompts.length, 1);
  const done = await env.co.answer(goal.id, '네, 웹만');
  assert.equal(done.status, 'done');
  assert.match(env.top.prompts[1], /웹만 만들까요[\s\S]*네, 웹만/);
});

test('a rejection is reworked once in the same session, then fails only dependents and re-plans once', async t => {
  const env = setup(t, {
    plans: [plan(work('web', 'web'), work('api', 'api'), work('docs', 'docs', ['web'])),
      plan(work('other', 'api', [], 'other')),
      plan(work('web2', 'web', [], 'web'), work('docs2', 'docs', ['web2'], 'docs'))],
    approve: async ({task}) => task.id === 'task:demo_web'
      ? {status: 'rejected', by: 'role:top', reason: '빈 화면입니다.'} : {status: 'approved', by: 'role:top', reason: '좋습니다.'},
  });
  const view = await env.co.start(goal);
  assert.equal(view.status, 'done');
  const web = env.runs.filter(r => r.task.id === 'task:demo_web');
  assert.deepEqual(web.map(r => r.resume), [false, true]);
  assert.match(web[1].task.agents[0].prompt, /빈 화면입니다/);
  assert.deepEqual(statuses(view), {'task:demo_web': 'replaced', 'task:demo_api': 'done', 'task:demo_docs': 'replaced',
    'task:demo_r_web2': 'done', 'task:demo_r_docs2': 'done'});
  assert.match(env.top.prompts[1], /빈 화면입니다/);
  assert.match(env.top.prompts[2], /담당 파일/, 'a replacement that ignores the failed files is refused');
  assert.ok(!env.folder.includes('task:demo_web'));
});

test('a second failed round ends the goal as failed', async t => {
  const env = setup(t, {plans: [plan(work('web', 'web'), work('api', 'api')), plan(work('again', 'web', [], 'web'))],
    script: task => task.team === 'team:web' ? {status: 'failed', reason: '차례를 마치지 못했습니다.', hash: undefined} : {}});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'failed');
  assert.equal(statuses(view)['task:demo_api'], 'done');
  assert.equal(statuses(view)['task:demo_r_again'], 'failed');
  assert.equal(env.verified.length, 0);
  assert.equal(env.top.prompts.filter(p => p.includes('task:')).length >= 2, true);
});

test('waiting is retried with resume after a delay and is not a failure', async t => {
  let count = 0;
  const env = setup(t, {script: () => ++count < 3 ? {status: 'waiting', reason: '메모리 부족', hash: undefined} : {}});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'done');
  assert.deepEqual(env.runs.map(r => r.resume), [false, true, true]);
  assert.equal(env.sleeps.length, 2);
  assert.ok(env.sleeps.every(ms => ms >= 5000));
  assert.equal(env.top.prompts.length, 2);
});

test('a limit stop pauses the goal; resume continues the unfinished task only, also after a restart', async t => {
  let limited = true;
  const env = setup(t, {plans: [plan(work('web', 'web'), work('api', 'api'))],
    script: task => task.team === 'team:api' && limited ? {status: 'stopped', reason: '한도에 도달했습니다. 한도를 올릴까요?', hash: undefined} : {}});
  const paused = await env.co.start(goal);
  assert.equal(paused.status, 'stopped');
  assert.match(paused.reason!, /한도/);
  assert.equal(env.top.prompts.length, 1);
  limited = false;
  const view = await env.make().resume(goal.id);
  assert.equal(view.status, 'done');
  assert.deepEqual(env.runs.map(r => [r.task.id, r.resume]),
    [['task:demo_web', false], ['task:demo_api', false], ['task:demo_api', true]]);
});

test('restart after pass, after approval and after apply never runs a finished task again', async t => {
  let broken = true;
  const env = setup(t);
  const apply = env.runner.apply;
  env.runner.apply = async (...args) => {
    if (broken) throw Error('작업 폴더가 기준 커밋과 다릅니다.');
    return apply(...args);
  };
  const paused = await env.co.start(goal);
  assert.equal(paused.status, 'stopped');
  assert.equal(paused.tasks[0].status, 'approval');
  broken = false;
  assert.equal((await env.make().resume(goal.id)).status, 'done');
  assert.equal(env.approvals.length, 1, 'a recorded approval is reused for the same hash');
  assert.equal(env.runs.length, 1);
  // The folder was changed but the goal file was not saved: the runner state decides.
  const file = join(env.repo, 'data', 'goals', 'demo.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(saved, {status: 'running', applied: []});
  saved.rows[0].status = 'running';
  writeFileSync(file, JSON.stringify(saved));
  assert.equal(env.make().status(goal.id).status, 'stopped');
  assert.equal((await env.make().resume(goal.id)).status, 'done');
  assert.equal(env.runs.length, 1);
  assert.deepEqual(env.verified.at(-1), ['task:demo_web']);
});

test('an approval question goes to approve again with the answer; the answer itself approves nothing', async t => {
  const env = setup(t, {approve: async ({answer}) => answer
    ? {status: 'approved', by: 'role:top', reason: '사용자 뜻을 확인했습니다.'}
    : {status: 'needs-user', by: 'role:top', reason: '방향을 바꿀까요?'}});
  const asked = await env.co.start(goal);
  assert.deepEqual([asked.status, asked.question, env.folder.length], ['needs-user', '방향을 바꿀까요?', 0]);
  const view = await env.co.answer(goal.id, '그대로 진행');
  assert.equal(view.status, 'done');
  assert.equal(env.approvals[1].answer, '그대로 진행');
  assert.equal(env.runs.length, 1);
});

test('anything other than an exact approval applies nothing', async t => {
  for (const verdict of [{status: 'ok', by: 'x', reason: ''}, {status: 'approved', by: 'x', reason: '', hash: 'other'}]) {
    const env = setup(t, {plans: [plan(work('web', 'web'))], approve: async () => verdict as never});
    const view = await env.co.start(goal);
    assert.equal(view.status, 'failed');
    assert.equal(env.folder.length, 0);
  }
});

test('a failed check of the combined result is reported as failure', async t => {
  const env = setup(t, {verify: () => ({status: 'failed', reason: '새 샌드박스에서 최종 검사를 통과하지 못했습니다.'})});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'failed');
  assert.match(view.reason!, /함께 검사/);
  assert.equal(view.tasks[0].status, 'done');
});

test('stop asks the runner to stop, applies nothing and stays stopped', async t => {
  let release = () => {};
  const env = setup(t, {script: () => new Promise(resolve => { release = () => resolve({}); })});
  const running = env.co.start(goal);
  while (!env.runs.length) await tick();
  await assert.rejects(env.co.start({...goal, id: 'goal:second'}), /실행 중/);
  assert.equal(env.co.stop(goal.id).status, 'stopped');
  while (!env.stopped.length) await tick();
  release();
  assert.equal((await running).status, 'stopped');
  assert.equal(env.folder.length, 0);
  assert.equal(env.approvals.length, 0);
});

test('refuses unsafe goals before any paid call', async t => {
  const env = setup(t);
  for (const bad of [{...goal, id: 'demo'}, {...goal, id: 'goal:a_b'}, {...goal, id: 'goal:sk-abc'}, {...goal, id: 'goal:con'},
    {...goal, text: ' '}, {...goal, base: 'b'.repeat(40)}, {...goal, check: []}, {...goal, tenant: 'tenant:none'},
    {...goal, limits: {tokens: -1}}]) await assert.rejects(env.co.start(bad), /[가-힣]/);
  const codex = setup(t, {top: 'codex'});
  await assert.rejects(codex.co.start(goal), /[가-힣]/);
  rmSync(join(env.repo, 'data', 'org', 'org.json'));
  await assert.rejects(env.co.start(goal), /조직 설정/);
  assert.equal(env.top.prompts.length + codex.top.prompts.length, 0);
});

test('long goal and task names stay unique within the runner id limit', async t => {
  const long = 'x'.repeat(36);
  const env = setup(t, {plans: [plan(work(long + '-a', 'web', [], 'a'), work(long + '-b', 'api', [], 'b'))]});
  assert.equal((await env.co.start({...goal, id: 'goal:' + 'g'.repeat(40)})).status, 'done');
  const ids = env.runs.map(r => r.task.id);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.every(id => /^task:[a-zA-Z0-9][a-zA-Z0-9_-]{0,55}$/.test(id)));
});

test('drives the real team runner: overlay ids, saved patch, apply and the combined check', async t => {
  const env = setup(t);
  const applies: string[][] = [], checks: string[][] = [];
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  let turn = 0;
  // A claude CLI that answers one turn.
  const agent = (args: string[]) => {
    const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true});
    const session = args[args.indexOf('--session-id') + 1], model = args[args.indexOf('--model') + 1];
    const emit = (value: unknown) => child.stdout.write(JSON.stringify(value) + '\n');
    let started = false;
    child.stdin.on('data', data => {
      if (started || !data.toString().includes('"type":"user"')) return;
      started = true;
      const usage = {input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 3};
      setImmediate(() => {
        emit({type: 'system', subtype: 'init', session_id: session, model});
        emit({type: 'stream_event', session_id: session, event: {type: 'message_start', message: {id: 'm' + ++turn, model, usage}}});
        emit({type: 'stream_event', session_id: session, event: {type: 'message_delta', usage: {output_tokens: 3}}});
        emit({type: 'result', session_id: session, is_error: false, usage});
      });
    });
    return child as never;
  };
  const runner = new TeamRunner(join(env.repo, 'data', 'teams'), {
    accounts: async () => ['aw-one'],
    admission: {async reserve() { return {ok: true as const, name: 'box' + turn}; }, async markRunning() {}, async release() {}},
    box: {async create(name: string) { return name; }, async start() {}, async stop() {}, async remove() {}},
    tools: {async install() { return {} as never; }, async check() { return Buffer.alloc(0); }},
    files: (task, applied) => ({
      async put() {},
      async collect() { return Buffer.from(JSON.stringify([base, [task.owns[0], '100644', 'YQ==']])); },
      async check(patch: Buffer) { checks.push(applied.map(digest)); return {ok: true as const, hash: digest(patch)}; },
      restore(patch: Buffer, saved: string) { assert.equal(digest(patch), saved); },
      apply(_patch: Buffer, _hash: string, now: Buffer[]) { applies.push(now.map(digest)); },
      diff: () => ({files: task.owns, diff: 'diff'}),
    }),
    async recover() {}, async history() { return Object.assign([], {partial: false}); },
    async open() {
      return {start: (_folder: string, _cli: string, args: string[]) => agent(args), async stop() {}, async memoryBytes() { return 0; }} as never;
    },
  });
  const top = fakeAsk(plan(work('web', 'web'), work('api', 'docs', ['web'], 'b')));
  const seen: string[][] = [];
  const co = createCoordinator({repo: env.repo, ask: top.ask, runner, readOrg,
    approve: async ({task, state}) => { seen.push(runner.changes(task.id).files); return {status: 'approved', by: 'role:top', reason: '확인', hash: state.hash}; },
    project: {ready() {}, files: () => []}});
  const view = await co.start(goal);
  assert.equal(view.status, 'done', String(view.reason));
  assert.deepEqual(seen, [['src/web/web.ts'], ['src/docs/b.ts']]);
  const web = runner.status('task:demo_web').hash!, docs = runner.status('task:demo_api').hash!;
  assert.deepEqual(checks, [[], [web], [web, docs]]);
  assert.deepEqual(applies, [[], [web]]);
});

test('a resumed team starts while the other team is still working', async t => {
  let limited = true, finish = () => {};
  const other = new Promise<void>(resolve => { finish = resolve; });
  const env = setup(t, {plans: [plan(work('web', 'web'), work('api', 'api'))], script: async task => {
    if (task.team === 'team:api') { await other; return {}; }
    return limited ? {status: 'stopped', reason: '한도에 도달했습니다. 한도를 올릴까요?', hash: undefined} : {};
  }});
  const running = env.co.start(goal);
  while (!env.events.includes('ran task:demo_web') || statuses(env.co.status(goal.id))['task:demo_web'] !== 'stopped') await tick();
  limited = false;
  await env.co.resume(goal.id);
  for (let i = 0; i < 300 && !env.events.includes('apply task:demo_web'); i++) await new Promise(done => setTimeout(done, 10));
  const early = env.events.includes('apply task:demo_web');
  finish();
  assert.equal((await running).status, 'done');
  assert.ok(early, 'the resumed team did not wait for the other one');
  assert.equal(env.runs.filter(r => r.task.id === 'task:demo_web').length, 2);
});

test('the approver and the audit decision see what the user was asked and answered', async t => {
  const env = setup(t, {plans: [{question: '반올림 방향은요?'}, plan(work('web', 'web'))]});
  assert.equal((await env.co.start(goal)).status, 'needs-user');
  assert.equal((await env.co.answer(goal.id, '반올림으로 해 주세요')).status, 'done');
  assert.match(env.approvals[0].goal.text, /^화면과 API[\s\S]*반올림 방향은요\?[\s\S]*반올림으로 해 주세요/);
});

test('a plan that leaves out a requested part is sent back and never ends as done', async t => {
  const left = {...plan(work('web', 'web')), coverage: [{request: '화면', tasks: ['task:web']}, {request: 'API', tasks: []}]};
  const env = setup(t, {plans: [left, {...left, coverage: undefined}]});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'failed');
  assert.match(view.reason!, /coverage/);
  assert.equal(env.runs.length, 0);
  assert.match(env.top.prompts[1], /coverage/);
});

test('a team coordinator with a worker is told not to edit, one that works alone is not', async t => {
  const two = work('web', 'web');
  two.agents.push({role: 'role:web-1', prompt: '구현'});
  const env = setup(t, {plans: [plan(two, work('api', 'api'))]});
  assert.equal((await env.co.start(goal)).status, 'done');
  const prompts = (id: string) => env.runs.find(r => r.task.id === id)!.task.agents.map(a => a.prompt.includes('당신은 이 과제에서 파일을 고치지 않습니다'));
  assert.deepEqual(prompts('task:demo_web'), [true, false]);
  assert.deepEqual(prompts('task:demo_api'), [false]);
});
