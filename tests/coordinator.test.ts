import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {TeamRunner} from '../backend/agent-runner.js';
import {landingFolder, narrowedCheck, createCoordinator, type Approve, type GoalTask, type HostRunner, type RunState} from '../backend/coordinator.js';
import {GOAL_MODELS, roleModel} from '../backend/top-agent.js';
import {fakeRunner, tempRepo, type Script, type Verify, type Writes} from './fakes/goal-repo.js';
import {readOrg} from '../backend/org-store.js';
import type {HostTask} from '../backend/coordinator.js';
import type {Ask} from '../backend/top-agent.js';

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
const goal = {id: 'goal:demo', tenant: 'tenant:main', text: '화면과 API를 만들어 주세요', check: ['npm', 'test']};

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

function setup(t: TestContext, options: {plans?: unknown[]; script?: Script; approve?: Approve; top?: string; verify?: Verify;
  writes?: Writes; org?: unknown; files?: Record<string, string>; host?: HostRunner; command?: (argv: string[], cwd: string) => Promise<boolean>;
  /** How long a wait for a resource lasts; a tick when not given. */
  sleep?: () => Promise<void>;
  roles?: (org: any) => void} = {}) {
  const git = tempRepo(t, {'src/web/a.ts': 'a\n', 'README.md': 'readme\n', ...options.files});
  const {repo, landing} = git;
  mkdirSync(join(repo, 'data', 'org'), {recursive: true});
  writeFileSync(join(repo, 'data', 'org', 'org.json'), JSON.stringify(options.org ?? organisation(options.top)));
  const top = fakeAsk(...options.plans ?? [plan(work('web', 'web'))]);
  const fake = fakeRunner(options.script, options.verify, options.writes);
  const approvals: Parameters<Approve>[0][] = [], sleeps: number[] = [];
  const approve: Approve = async input => {
    approvals.push(input);
    return options.approve ? options.approve(input) : {status: 'approved', by: 'role:top', reason: '확인했습니다.'};
  };
  // Adds the model and effort a role may name, which the organisation file check learns with the screen that writes them.
  const organised = async (file: string) => {
    const result = await readOrg(file);
    if (result.org) options.roles?.(result.org);
    return result;
  };
  const make = () => createCoordinator({repo, ask: top.ask, runner: fake.runner, readOrg: organised, approve, landing, host: options.host,
    command: options.command, lessons: () => '교훈: 먼저 시험을 만든다', sleep: async ms => { sleeps.push(ms); await (options.sleep?.() ?? tick()); }});
  return {...git, top, ...fake, approvals, sleeps, make, co: make()};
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
  // The screen may be English: what the top coordinator writes follows the language of the goal.
  assert.match(env.top.prompts[0]!, /summary, title, question은 사용자의 목표를 쓴 언어로/);
  assert.match(env.top.prompts.at(-1)!, /사실의 goal을 쓴 언어로/);
  assert.equal(env.top.prompts.some(p => /한국어/.test(p)), false);
  assert.deepEqual(env.events.slice(0, 2).sort(), ['run task:demo_api', 'run task:demo_web']);
  assert.equal(started, 2);
  // Docs starts from the line that already holds both results; the user's folder is written once, at the end.
  const docs = env.runs.find(r => r.task.id === 'task:demo_docs')!;
  assert.equal(env.git('show', `${docs.task.base}:src/web/web.ts`), 'task:demo_web');
  assert.equal(env.git('show', `${docs.task.base}:src/api/api.ts`), 'task:demo_api');
  assert.equal(env.read('src/docs/docs.ts'), 'task:demo_docs\n');
  assert.equal(env.git('status', '--porcelain'), '');
  assert.ok(env.events.indexOf('apply task:demo_web') < env.events.indexOf('run task:demo_docs'));
  assert.ok(env.events.indexOf('apply task:demo_api') < env.events.indexOf('run task:demo_docs'));
  assert.equal(env.verified.length, 1, 'the whole check runs once, on the merged result');
  assert.equal(view.landed, true);
  assert.equal(env.approvals[0].task.risk, 'low');
  const api = env.runs.find(r => r.task.id === 'task:demo_api')!.task;
  assert.deepEqual([api.agents[0].cli, api.agents[0].model, api.base], ['codex', GOAL_MODELS.codex, env.base]);
  assert.match(api.agents[0].prompt, /api 지시[\s\S]*src\/api\/api\.ts[\s\S]*교훈: 먼저 시험을 만든다/);
  assert.deepEqual(env.top.whos[0], {role: 'role:top', cli: 'claude', model: 'claude-opus-5-6'});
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
  assert.ok(!env.applied.includes('task:demo_web'));
});

test('a second failed round ends the goal as failed', async t => {
  const env = setup(t, {plans: [plan(work('web', 'web'), work('api', 'api')), plan(work('again', 'web', [], 'web'))],
    script: task => task.team === 'team:web' ? {status: 'failed', reason: '차례를 마치지 못했습니다.', hash: undefined} : {}});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'failed');
  assert.equal(statuses(view)['task:demo_api'], 'done');
  assert.equal(statuses(view)['task:demo_r_again'], 'failed');
  assert.equal(env.verified.length, 0);
  assert.equal(env.git('rev-parse', 'HEAD'), env.base, 'a failed work leaves the folder as it was');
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
  const started = env.runs.map(r => [r.task.id, r.resume].join(' '));
  assert.deepEqual([started.slice(0, 2).sort(), started.slice(2)],
    [['task:demo_api false', 'task:demo_web false'], ['task:demo_api true']]);
});

test('a crash between checked, merged and landed neither runs nor lands anything twice', async t => {
  let broken: 'patch' | 'apply' | 'land' | undefined = 'patch';
  const env = setup(t);
  const {patch, apply} = env.runner, land = env.landing.land.bind(env.landing);
  env.runner.patch = (...args) => {if (broken === 'patch') throw Error('저장한 변경분을 읽지 못했습니다.'); return patch(...args);};
  env.runner.apply = async (...args) => {if (broken === 'apply') throw Error('기록하지 못했습니다.'); return apply(...args);};
  env.landing.land = (...args) => {if (broken === 'land') return Promise.reject(Error('꺼졌습니다.')); return land(...args);};
  // Checked and approved, nothing merged.
  const checked = await env.co.start(goal);
  assert.deepEqual([checked.status, checked.tasks[0].status], ['stopped', 'approval']);
  // Merged into the work, the runner not yet told.
  broken = 'apply';
  assert.equal((await env.make().resume(goal.id)).status, 'stopped');
  broken = 'land';
  const merged = await env.make().resume(goal.id);
  assert.deepEqual([merged.status, merged.tasks[0].status], ['stopped', 'done']);
  assert.equal(env.git('rev-parse', 'HEAD'), env.base);
  broken = undefined;
  assert.equal((await env.make().resume(goal.id)).status, 'done');
  assert.deepEqual([env.approvals.length, env.runs.length, env.applied.length], [1, 1, 1]);
});

test('a crash after landing and before the goal was saved lands nothing a second time', async t => {
  let crashed = true;
  const env = setup(t), land = env.landing.land.bind(env.landing);
  env.landing.land = async (...args) => {
    const result = await land(...args);
    if (crashed) throw Error('꺼졌습니다.');
    return result;
  };
  assert.equal((await env.co.start(goal)).status, 'stopped');
  const landed = env.git('rev-parse', 'HEAD'), commits = env.git('rev-list', '--count', 'HEAD');
  assert.notEqual(landed, env.base);
  crashed = false;
  const again = await env.make().resume(goal.id);
  assert.deepEqual([again.status, again.landed], ['done', true], String(again.reason));
  assert.deepEqual([env.git('rev-parse', 'HEAD'), env.git('rev-list', '--count', 'HEAD'), env.runs.length], [landed, commits, 1]);
});

test('an approval question goes to approve again with the answer; the answer itself approves nothing', async t => {
  const env = setup(t, {approve: async ({answer}) => answer
    ? {status: 'approved', by: 'role:top', reason: '사용자 뜻을 확인했습니다.'}
    : {status: 'needs-user', by: 'role:top', reason: '방향을 바꿀까요?'}});
  const asked = await env.co.start(goal);
  assert.deepEqual([asked.status, asked.question, env.applied.length], ['needs-user', '방향을 바꿀까요?', 0]);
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
    assert.equal(env.applied.length, 0);
    assert.equal(env.git('rev-parse', 'HEAD'), env.base);
  }
});

test('a merged result that fails the check is repaired once, then fails and leaves the folder as it was', async t => {
  const env = setup(t, {verify: () => ({status: 'failed', reason: '새 샌드박스에서 최종 검사를 통과하지 못했습니다.'})});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'failed');
  assert.match(view.reason!, /검사/);
  assert.deepEqual(view.tasks.map(t => [t.id, t.status]), [['task:demo_web', 'done'], ['task:demo_fix', 'done']]);
  assert.deepEqual([env.verified.length, env.runs.length], [2, 2]);
  // The repair task starts from the merged result it has to mend.
  assert.equal(env.git('show', `${env.runs[1].task.base}:src/web/web.ts`), 'task:demo_web');
  assert.equal(env.git('rev-parse', 'HEAD'), env.base);
  assert.equal(env.git('status', '--porcelain'), '');
});

test('stop asks the runner to stop, applies nothing and stays stopped', async t => {
  let release = () => {};
  const env = setup(t, {script: () => new Promise(resolve => { release = () => resolve({}); })});
  const running = env.co.start(goal);
  while (!env.runs.length) await tick();
  await assert.rejects(env.co.start(goal), /이미|실행 중/);
  assert.equal(env.co.stop(goal.id).status, 'stopped');
  while (!env.stopped.length) await tick();
  release();
  assert.equal((await running).status, 'stopped');
  assert.equal(env.applied.length, 0);
  assert.equal(env.approvals.length, 0);
});

test('refuses unsafe goals before any paid call', async t => {
  const env = setup(t);
  for (const bad of [{...goal, id: 'demo'}, {...goal, id: 'goal:a_b'}, {...goal, id: 'goal:sk-abc'}, {...goal, id: 'goal:con'},
    {...goal, text: ' '}, {...goal, tenant: 'tenant:none'},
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

test('drives the real team runner: saved patch, line commit, apply and the check of the merged result', async t => {
  const env = setup(t);
  const checks: string[] = [];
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
    files: task => ({
      async put() {},
      async collect() { return Buffer.from(JSON.stringify([task.base, [task.owns[0], '100644', 'YQ==']])); },
      async check(patch: Buffer) { checks.push(task.base); return {ok: true as const, hash: digest(patch)}; },
      diff: () => ({files: task.owns, diff: 'diff'}),
    }),
    async recover() {}, async history() { return Object.assign([], {partial: false}); },
    async open() {
      return {start: (_folder: string, _cli: string, args: string[]) => agent(args), async stop() {}, async memoryBytes() { return 0; }} as never;
    },
  });
  const top = fakeAsk(plan(work('web', 'web'), work('api', 'docs', ['web'], 'b')));
  const seen: string[][] = [];
  const co = createCoordinator({repo: env.repo, ask: top.ask, runner, readOrg, landing: env.landing,
    approve: async ({task, state}) => { seen.push(runner.changes(task.id).files); return {status: 'approved', by: 'role:top', reason: '확인', hash: state.hash}; }});
  const view = await co.start(goal);
  assert.equal(view.status, 'done', String(view.reason));
  assert.deepEqual(seen, [['src/web/web.ts'], ['src/docs/b.ts']]);
  assert.equal(env.read('src/web/web.ts'), 'a');
  assert.equal(env.read('src/docs/b.ts'), 'a');
  // Each task was checked on its own base, then the merged result once more.
  assert.equal(checks.length, 3);
  assert.equal(checks[0], env.base);
  assert.equal(env.git('show', `${checks[1]}:src/web/web.ts`), 'a');
  assert.equal(env.git('show', `${checks[2]}:src/docs/b.ts`), 'a');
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

// ---- Several works, host teams, orders and models

const gate = () => {
  let open = () => {};
  const wait = new Promise<void>(resolve => {open = resolve;});
  return {open, wait};
};
const until = async (done: () => boolean) => {
  for (let i = 0; i < 1500 && !done(); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(done(), 'timed out');
};
const first = {...goal, id: 'goal:one'}, second = {...goal, id: 'goal:two'};
// The fake answers in the order it is asked, so the second work is submitted after the first one has asked for its plan.
async function pair(env: ReturnType<typeof setup>, co = env.co) {
  const a = co.start(first);
  await until(() => env.top.prompts.length === 1);
  return [a, co.start(second)] as const;
}

test('two works overlap in time and both land', async t => {
  const both = gate();
  let started = 0;
  const env = setup(t, {plans: [plan(work('web', 'web')), plan(work('api', 'api'))], script: async () => {
    if (++started === 2) both.open();
    await both.wait;
    return {};
  }});
  const views = await Promise.all(await pair(env));
  assert.deepEqual(views.map(v => [v.status, v.landed]), [['done', true], ['done', true]], JSON.stringify(views.map(v => v.reason)));
  assert.equal(env.read('src/web/web.ts'), 'task:one_web\n');
  assert.equal(env.read('src/api/api.ts'), 'task:two_api\n');
  assert.equal(env.git('status', '--porcelain'), '');
  assert.equal(env.co.active(), false);
});

test('activity counts the works this process is executing, never ones that only wait or have ended', async t => {
  const release = gate();
  const env = setup(t, {plans: [plan(work('web', 'web')), plan(work('api', 'api'))], script: async () => {await release.wait; return {};}});
  assert.equal(env.co.activity().goals, 0);
  const works = await pair(env);
  await until(() => env.runs.length === 2);
  assert.deepEqual([env.co.activity().goals, env.co.activity().tasks.size], [2, 2]);
  release.open();
  await Promise.all(works);
  assert.deepEqual([env.co.activity().goals, env.co.activity().tasks.size], [0, 0]);
});

test('activity is zero for a work that waits for an answer, for memory or was stopped', async t => {
  const asking = setup(t, {plans: [{question: '웹만 만들까요?'}]});
  assert.equal((await asking.co.start(goal)).status, 'needs-user');
  assert.equal(asking.co.activity().goals, 0);
  // The wait itself does not end, as a real one between two tries lasts for seconds.
  const waiting = setup(t, {script: () => ({status: 'waiting', reason: '메모리 부족', hash: undefined}), sleep: () => new Promise<void>(() => {})});
  const running = waiting.co.start(goal);
  await until(() => waiting.runs.length > 0 && waiting.co.activity().goals === 0);
  assert.equal(waiting.co.busy(goal.id), true, 'it is still a live work');
  waiting.co.stop(goal.id);
  assert.equal((await running).status, 'stopped');
  assert.equal(waiting.co.activity().goals, 0);
});

test('a task that needs the same file waits, starts on the first result and lands without a repair', async t => {
  const release = gate();
  const env = setup(t, {files: {'src/web/web.ts': 'line\n'}, plans: [plan(work('web', 'web')), plan(work('web', 'web'))],
    // Both change the same line; the second sees what the first wrote.
    writes: task => ({'src/web/web.ts': `${task.id}\n`}),
    script: async task => {if (task.id === 'task:one_web') await release.wait; return {};}});
  const a = env.co.start(first);
  await until(() => env.runs.length === 1);
  const b = env.co.start(second);
  await until(() => {try {return !!env.co.status(second.id).tasks[0]?.queued;} catch {return false;}});
  const queued = env.co.status(second.id).tasks[0]!.queued!;
  assert.deepEqual([queued.code, queued.goal, queued.task, queued.files], ['same-files', first.id, 'task:one_web', ['src/web/web.ts']]);
  assert.equal(env.runs.length, 1);
  release.open();
  const done = await Promise.all([a, b]);
  assert.deepEqual(done.map(v => v.status), ['done', 'done'], JSON.stringify(done.map(v => v.reason)));
  assert.deepEqual(done.map(v => v.tasks.length), [1, 1], 'no repair task');
  assert.equal(env.git('show', `${env.runs[1]!.task.base}:src/web/web.ts`), 'task:one_web');
  assert.equal(env.read('src/web/web.ts'), 'task:two_web\n');
});

test('stopping one work leaves the other running', async t => {
  const release = gate();
  const env = setup(t, {plans: [plan(work('web', 'web')), plan(work('api', 'api'))], script: async () => {await release.wait; return {};}});
  const [a, b] = await pair(env);
  await until(() => env.runs.length === 2);
  env.co.stop(first.id);
  release.open();
  const [stopped, done] = await Promise.all([a, b]);
  assert.deepEqual([stopped.status, done.status], ['stopped', 'done'], String(done.reason));
  assert.ok(env.stopped.length === 1 && env.stopped[0]!.startsWith('task:one_'));
  assert.equal(env.git('ls-files', 'src/web/web.ts'), '', 'nothing of the stopped work reached the folder');
  assert.equal(env.read('src/api/api.ts'), 'task:two_api\n');
});

test('a file the user edits elsewhere meanwhile is kept', async t => {
  let edit = () => {};
  const env = setup(t, {script: () => {edit(); return {};}});
  edit = () => env.write('README.md', 'my own words\n');
  const view = await env.co.start(goal);
  assert.equal(view.status, 'done', String(view.reason));
  assert.equal(env.read('README.md'), 'my own words\n');
  assert.equal(env.read('src/web/web.ts'), 'task:demo_web\n');
  assert.equal(env.git('status', '--porcelain'), 'M README.md');
});

test('an unsaved edit of a file the result changes holds the landing until the user has saved', async t => {
  let edit = () => {};
  const env = setup(t, {files: {'src/web/web.ts': 'line\n'}, script: () => {edit(); return {};}});
  edit = () => env.write('src/web/web.ts', 'typed by the user\n');
  const held = await env.co.start(goal);
  assert.deepEqual([held.status, held.hold, held.landed], ['needs-user', {code: 'unsaved-files', files: ['src/web/web.ts']}, false]);
  assert.equal(env.read('src/web/web.ts'), 'typed by the user\n');
  await assert.rejects(env.co.merge(goal.id), /저장하지 않은/);
  env.git('checkout', '--', 'src/web/web.ts');
  await env.co.merge(goal.id);
  await until(() => env.co.status(goal.id).status === 'done');
  assert.equal(env.read('src/web/web.ts'), 'task:demo_web\n');
  assert.equal(env.runs.length, 1);
  await assert.rejects(env.co.merge(goal.id), /기다리는/);
});

test('without a check command nothing is checked and the work ends unchecked, never done', async t => {
  const env = setup(t);
  const view = await env.co.start({...goal, check: []});
  assert.deepEqual([view.status, view.checked, view.landed], ['unchecked', false, true]);
  assert.match(view.reason!, /검사 안 함/);
  assert.deepEqual([env.verified.length, env.runs[0]!.task.check], [0, []]);
  assert.equal(env.read('src/web/web.ts'), 'task:demo_web\n');
});

const hostOrg = () => {
  const org = organisation();
  org.tenants[0]!.teams = [{id: 'team:web', name: 'web', owns: ['src/web'], container: false,
    members: [{id: 'role:web-lead', kind: 'worker', agent: 'claude'}]} as never];
  return org;
};
const hostModels = (org: any) => {Object.assign(org.tenants[0].teams[0].members[0], {model: 'claude-haiku-5-5', effort: 'high'});};

function writingHost(write:(task:GoalTask)=>void|Promise<void>):HostRunner{
  const states=new Map<string,RunState>();return {status(id){const s=states.get(id);if(!s)throw Object.assign(Error(),{code:'ENOENT'});return s;},stop(){},async run(task){
    states.set(task.id,{status:'running'});await write(task);const s:RunState={status:'pass',usage:{tokens:7,usd:0.5}};states.set(task.id,s);return s;
  }};
}

for(const mode of ['off','outside','on','changed'] as const)test(`F15 review: autocrlf canonical result ${mode}`,async t=>{
  const org=hostOrg();if(mode==='on'||mode==='changed')(org.tenants[0]!.teams[0] as any).approvals={};let folder='';
  const host=writingHost(task=>{folder=task.folder!;mkdirSync(join(folder,'src/web'),{recursive:true});writeFileSync(join(folder,'src/web/web.ts'),'first\r\nsecond\r\n');if(mode==='outside')writeFileSync(join(folder,'README.md'),'outside\r\n');});
  const env=setup(t,{org,host,command:async()=>true,files:mode==='on'||mode==='changed'?{'.gitattributes':'*.ts text eol=lf\n'}:{},
    approve:async input=>mode==='changed'?{status:'needs-user',by:'program',reason:'확인',hash:input.state.hash}:{status:'approved',by:'role:top',reason:'확인',hash:input.state.hash}});
  env.git('config','core.autocrlf','true');env.git('config','core.eol','crlf');
  let result=await env.co.start(goal);
  if(mode==='outside'||mode==='changed'){
    assert.equal(result.status,'needs-user');const task=result.tasks[0]!,shown=await env.co.changes(goal.id,task.id);assert.ok(!shown.diff.includes('\r'));
    if(mode==='changed'){writeFileSync(join(folder,'src/web/web.ts'),'changed\r\n');await assert.rejects(env.co.userDecision(goal.id,task.id,'approve',shown.hash));
      result=env.co.status(goal.id);assert.equal(result.status,'needs-user');const latest=await env.co.changes(goal.id,task.id);assert.notEqual(latest.hash,shown.hash);
      result=await env.co.userDecision(goal.id,task.id,'approve',latest.hash);
    }else result=await env.co.userDecision(goal.id,task.id,'approve',shown.hash);
  }
  assert.equal(result.status,'done',String(result.reason));assert.equal(env.git('show','HEAD:src/web/web.ts'),mode==='changed'?'changed':'first\nsecond');
});

test('F15 review: an approved outside edit may replace a completed task of its own goal',async t=>{
  const host=writingHost(task=>{mkdirSync(join(task.folder!,'src/web'),{recursive:true});writeFileSync(join(task.folder!,task.owns[0]!),task.title+'\n');if(task.title?.startsWith('two'))writeFileSync(join(task.folder!,'src/web/one.ts'),'two replaces one\n');});
  const env=setup(t,{org:hostOrg(),host,plans:[plan(work('one','web'),work('two','web',['one']))],command:async()=>true});
  const pending=await env.co.start(goal);assert.equal(pending.status,'needs-user');const task=pending.tasks.find(r=>r.asking)!;
  const shown=await env.co.changes(goal.id,task.id),done=await env.co.userDecision(goal.id,task.id,'approve',shown.hash);
  assert.equal(done.status,'done',String(done.reason));assert.equal(env.read('src/web/one.ts'),'two replaces one\n');
});
test('F15 review: a dependent task not yet running starts from an approved outside edit',async t=>{
  const host=writingHost(task=>{mkdirSync(join(task.folder!,'src/web'),{recursive:true});
    if(task.title?.startsWith('two'))assert.equal(readFileSync(join(task.folder!,'src/web/two.ts'),'utf8'),'from one\n');
    writeFileSync(join(task.folder!,task.owns[0]!),task.title+'\n');if(task.title?.startsWith('one'))writeFileSync(join(task.folder!,'src/web/two.ts'),'from one\n');});
  const env=setup(t,{org:hostOrg(),host,plans:[plan(work('one','web'),work('two','web',['one']))],command:async()=>true});
  const pending=await env.co.start(goal),task=pending.tasks[0]!;assert.equal(pending.status,'needs-user');const shown=await env.co.changes(goal.id,task.id);
  assert.equal((await env.co.userDecision(goal.id,task.id,'approve',shown.hash)).status,'done');
});

test('F15 review: overlap with another running goal clears on resume without another approval',async t=>{
  const started=gate(),release=gate();const org=organisation();org.tenants[0]!.teams=org.tenants[0]!.teams.slice(0,2);for(const team of org.tenants[0]!.teams)(team as any).container=false;
  const host=writingHost(async task=>{if(task.team==='team:api'){started.open();await release.wait;}
    const dir=task.team==='team:api'?'src/api':'src/web';mkdirSync(join(task.folder!,dir),{recursive:true});writeFileSync(join(task.folder!,task.owns[0]!),task.team==='team:api'?'api\nkeep1\nkeep2\nkeep3\nbase\n':task.team+'\n');
    if(task.team==='team:web'){mkdirSync(join(task.folder!,'src/api'),{recursive:true});writeFileSync(join(task.folder!,'src/api/shared.ts'),'base\nkeep1\nkeep2\nkeep3\nhost outside\n');}
  });
  const env=setup(t,{org,host,plans:[plan(work('shared','api')),plan(work('own','web'))],files:{'src/api/shared.ts':'base\nkeep1\nkeep2\nkeep3\nbase\n'},command:async()=>true});
  const other=env.co.start(second);await started.wait;
  try{const pending=await env.co.start(first),task=pending.tasks[0]!;assert.equal(pending.status,'needs-user');const shown=await env.co.changes(first.id,task.id);
    const held=await env.co.userDecision(first.id,task.id,'approve',shown.hash);assert.equal(held.status,'stopped');assert.equal(held.tasks[0]!.approval?.status,'approved');
    release.open();assert.equal((await other).status,'done');
    const done=await env.co.resume(first.id);assert.equal(done.status,'done',String(done.reason));assert.equal(done.tasks[0]!.approval?.hash,shown.hash);assert.equal(env.read('src/api/shared.ts'),'api\nkeep1\nkeep2\nkeep3\nhost outside\n');
  }finally{release.open();await other;}
});

test('F15 review: a running sibling finishes while the approved overlapping task is held',async t=>{
  const started=gate(),release=gate();const org=organisation();org.tenants[0]!.teams=org.tenants[0]!.teams.slice(0,2);for(const team of org.tenants[0]!.teams)(team as any).container=false;
  const host=writingHost(async task=>{if(task.team==='team:api'){started.open();await release.wait;}mkdirSync(join(task.folder!,task.team==='team:api'?'src/api':'src/web'),{recursive:true});
    writeFileSync(join(task.folder!,task.owns[0]!),task.team==='team:api'?'api\nkeep1\nkeep2\nkeep3\nbase\n':'web\n');
    if(task.team==='team:web'){mkdirSync(join(task.folder!,'src/api'),{recursive:true});writeFileSync(join(task.folder!,'src/api/shared.ts'),'base\nkeep1\nkeep2\nkeep3\noutside\n');}});
  const env=setup(t,{org,host,plans:[plan(work('own','web'),work('shared','api'))],files:{'src/api/shared.ts':'base\nkeep1\nkeep2\nkeep3\nbase\n'},command:async()=>true});
  let collected=0;const collect=env.landing.collect.bind(env.landing);env.landing.collect=async(...args)=>{const result=await collect(...args);collected++;return result;};
  const pending=env.co.start(goal);await started.wait;
  try{await until(()=>env.co.status(goal.id).tasks.some(task=>task.asking));const task=env.co.status(goal.id).tasks.find(task=>task.asking)!;
    const shown=await env.co.changes(goal.id,task.id);await env.co.userDecision(goal.id,task.id,'approve',shown.hash);
    await until(()=>collected>=3&&env.co.activity().tasks.size===1);release.open();const held=await pending;
    assert.equal(held.status,'stopped');assert.equal(held.tasks.find(task=>task.team==='team:api')!.status,'done');
    const done=await env.co.resume(goal.id);assert.equal(done.status,'done',String(done.reason));assert.equal(done.tasks.find(row=>row.id===task.id)!.approval?.hash,shown.hash);
    assert.equal(env.read('src/api/shared.ts'),'api\nkeep1\nkeep2\nkeep3\noutside\n');
  }finally{release.open();await pending;}
});

test('F15 review: bytes changed during approval ask again instead of a bare return',async t=>{
  const org=hostOrg();(org.tenants[0]!.teams[0] as any).approvals={};let folder='',changed=false;
  const host=writingHost(task=>{folder=task.folder!;mkdirSync(join(folder,'src/web'),{recursive:true});writeFileSync(join(folder,'src/web/web.ts'),'shown\n');});
  const env=setup(t,{org,host,command:async()=>true,approve:async input=>{if(!changed){changed=true;writeFileSync(join(folder,'src/web/web.ts'),'new bytes\n');}return {status:'approved',by:'role:top',reason:'확인',hash:input.state.hash};}});
  const pending=await env.co.start(goal);assert.equal(pending.status,'needs-user');const task=pending.tasks[0]!;assert.equal(task.approval?.status,'needs-user');assert.ok(task.asking);
  const shown=await env.co.changes(goal.id,task.id);assert.match(shown.diff,/new bytes/);assert.equal((await env.co.userDecision(goal.id,task.id,'approve',shown.hash)).status,'done');
});

for(const mode of ['approve','reject','restart','stop','changed'] as const)test(`host outside files wait before collect: ${mode}`,async t=>{
  const states=new Map<string,RunState>();let folder='';
  const host:HostRunner={status(id){const s=states.get(id);if(!s)throw Object.assign(Error(),{code:'ENOENT'});return s;},stop(){},async run(task){
    folder=task.folder!;writeFileSync(join(folder,'README.md'),'outside change');mkdirSync(join(folder,'src/web'),{recursive:true});
    writeFileSync(join(folder,'src/web/web.ts'),'inside change');const s:RunState={status:'pass',usage:{tokens:7,usd:0.5}};states.set(task.id,s);return s;
  }};
  const env=setup(t,{org:hostOrg(),host,command:async()=>true});const first=await env.co.start(goal),task=first.tasks[0]!;
  assert.equal(first.status,'needs-user');assert.equal(task.approval?.status,'needs-user');assert.equal(env.read('README.md'),'readme\n');assert.equal(env.co.activity().goals,0);
  const shown=await env.co.changes(goal.id,task.id);assert.ok(shown.files.includes('README.md'));
  if(mode==='stop'){env.co.stop(goal.id);await assert.rejects(env.co.userDecision(goal.id,task.id,'approve',shown.hash));return;}
  if(mode==='changed'){writeFileSync(join(folder,'README.md'),'different bytes');await assert.rejects(env.co.userDecision(goal.id,task.id,'approve',shown.hash));return;}
  const co=mode==='restart'?env.make():env.co;
  const result=await co.userDecision(goal.id,task.id,mode==='reject'?'reject':'approve',shown.hash);
  assert.equal(result.status,mode==='reject'?'stopped':'done');assert.equal(env.read('README.md'),mode==='reject'?'readme\n':'outside change');
});

test('host opt-in uses the existing approval flow and binds the result hash',async t=>{
  const org=hostOrg();(org.tenants[0]!.teams[0] as any).approvals={};const states=new Map<string,RunState>();
  const host:HostRunner={status(id){const s=states.get(id);if(!s)throw Object.assign(Error(),{code:'ENOENT'});return s;},stop(){},async run(task){
    mkdirSync(join(task.folder!,'src/web'),{recursive:true});writeFileSync(join(task.folder!,'src/web/web.ts'),'change');const s:RunState={status:'pass',usage:{tokens:1,usd:0.001}};states.set(task.id,s);return s;}};
  const env=setup(t,{org,host,command:async()=>true});const result=await env.co.start(goal);
  assert.equal(result.status,'done');assert.equal(env.approvals.length,1);assert.equal(result.tasks[0]!.approval?.status,'approved');assert.ok(env.approvals[0]!.changes?.hash);
});

test('a host team works in its own folder, the project check runs there and no approval is asked', async t => {
  const commands: {argv: string[]; inside: boolean}[] = [], tasks: GoalTask[] = [];
  const states = new Map<string, RunState>();
  let repo = '';
  const host: HostRunner = {
    status(id) {
      const state = states.get(id);
      if (!state) throw Object.assign(Error('없음'), {code: 'ENOENT'});
      return state;
    },
    async run(task) {
      tasks.push(task);
      mkdirSync(join(task.folder!, 'src', 'web'), {recursive: true});
      writeFileSync(join(task.folder!, 'src', 'web', 'web.ts'), 'written on this PC\n');
      states.set(task.id, {status: 'pass', usage: {tokens: 7, usd: 0.5}});
      return states.get(task.id)!;
    },
    stop() {},
  };
  const env = setup(t, {org: hostOrg(), roles: hostModels, host, command: async (argv, cwd) => {commands.push({argv, inside: cwd.startsWith(repo)}); return true;}});
  repo = env.repo;
  const view = await env.co.start(goal);
  assert.equal(view.status, 'done', String(view.reason));
  assert.equal(env.read('src/web/web.ts'), 'written on this PC\n');
  assert.deepEqual([env.approvals.length, env.runs.length, view.tasks[0]!.approval, view.tasks[0]!.container], [0, 0, null, false]);
  assert.deepEqual([tasks[0]!.agents[0]!.model, tasks[0]!.agents[0]!.effort], ['claude-haiku-5-5', 'high']);
  assert.equal(commands.length, 2, 'the task folder and the merged result are both checked');
  assert.equal(env.verified.length, 0, 'work of host teams alone needs no sandbox');
  assert.ok(commands.every(c => !c.inside && c.argv.join(' ') === 'npm test'));
});

test('an order to a host agent is kept as queued and shown as delivered once a turn has carried it', async t => {
  const states = new Map<string, RunState>(), running = gate(), finish = gate();
  let handed: (() => void) | undefined;
  const host: HostRunner = {
    status(id) {
      const state = states.get(id);
      if (!state) throw Object.assign(Error('없음'), {code: 'ENOENT'});
      return state;
    },
    async run(task) {
      states.set(task.id, {status: 'running', agents: [{role: 'role:web-lead'}]} as never);
      running.open();
      await finish.wait;
      mkdirSync(join(task.folder!, 'src', 'web'), {recursive: true});
      writeFileSync(join(task.folder!, 'src', 'web', 'web.ts'), 'written on this PC\n');
      states.set(task.id, {status: 'pass'});
      return states.get(task.id)!;
    },
    stop() {},
    async order(_id, _role, _text, sent) {handed = sent; return {delivered: false};},
  };
  const env = setup(t, {org: hostOrg(), roles: hostModels, host, command: async () => true});
  const started = env.co.start(goal);
  await running.wait;
  const id = goal.id;
  assert.deepEqual(await env.co.order(id, 'role:web-lead', '짧게'), {delivered: false, reason: '다음 차례에 전달합니다.'});
  const order = () => env.co.status(id).tasks[0]!.orders[0]!;
  assert.equal(order().delivered, false);
  handed!();
  assert.deepEqual([order().delivered, order().reason], [true, null]);
  finish.open();
  assert.equal((await started).status, 'done');
});

test('without a host runner a host team is refused in plain words before any paid call', async t => {
  const env = setup(t, {org: hostOrg()});
  await assert.rejects(env.co.start(goal), /컨테이너 없는 팀/);
  assert.equal(env.top.prompts.length, 0);
});

test('a direct order reaches the running agent and its lead, never the top coordinator', async t => {
  const release = gate();
  const two = work('web', 'web');
  two.agents.push({role: 'role:web-1', prompt: '구현'});
  const env = setup(t, {plans: [plan(two)], script: async () => {await release.wait; return {};}});
  const running = env.co.start(goal);
  await until(() => env.runs.length === 1);
  const before = env.top.prompts.length;
  assert.deepEqual(await env.co.order(goal.id, 'role:web-1', '버튼을 파랗게'), {delivered: true});
  assert.deepEqual(env.orders.map(o => o.split(' ')[1]), ['role:web-1', 'role:web-lead']);
  assert.ok(env.orders.every(o => o.includes('버튼을 파랗게')));
  assert.equal(env.top.prompts.length, before);
  // An order for a role with no task is kept for its next call.
  assert.equal((await env.co.order(goal.id, 'role:top', '요약은 짧게')).delivered, false);
  await assert.rejects(env.co.order(goal.id, 'role:none', '무엇'), /역할/);
  release.open();
  const view = await running;
  assert.equal(view.status, 'done');
  assert.match(env.top.prompts.at(-1)!, /요약은 짧게/);
  assert.match(env.top.prompts.at(-1)!, /role:web-1에게 직접 지시: 버튼을 파랗게/);
  await assert.rejects(env.co.order(goal.id, 'role:web-1', '더'), /실행 중/);
  assert.deepEqual(env.runs[0]!.task.owns, ['src/web/web.ts'], 'an order widens nothing');
});

test('a role names its own model and effort; other roles and other AIs keep the default', async t => {
  const env = setup(t, {plans: [plan(work('web', 'web'), work('api', 'api'))], roles: org => {
    Object.assign(org.tenants[0].topCoordinator, {model: 'claude-fable-5-2', effort: 'high'});
    Object.assign(org.tenants[0].teams[1].coordinator, {model: 'gpt-6-luna', effort: 'high'});
  }});
  assert.equal((await env.co.start(goal)).status, 'done');
  const agent = (id: string) => env.runs.find(r => r.task.id === id)!.task.agents[0]!;
  assert.deepEqual([agent('task:demo_api').model, agent('task:demo_api').effort], ['gpt-6-luna', 'high']);
  assert.deepEqual([agent('task:demo_web').model, agent('task:demo_web').effort], [GOAL_MODELS.claude, undefined]);
  assert.deepEqual(env.top.whos[0], {role: 'role:top', cli: 'claude', model: 'claude-fable-5-2', effort: 'high'});
  // Choices made for another AI are not used, and an effort the model does not take is dropped.
  assert.deepEqual(roleModel({agent: 'codex', model: 'gpt-6-luna', effort: 'low'}, 'claude'), {model: GOAL_MODELS.claude});
  assert.deepEqual(roleModel({agent: 'codex', model: 'gpt-6-luna', effort: 'max'}, 'codex'), {model: 'gpt-6-luna', effort: 'max'});
  assert.deepEqual(roleModel({agent: 'codex', model: 'gpt-5.6-sol', effort: 'max'}, 'codex'), {model: 'gpt-5.6-sol'});
});

test('after an app restart several unfinished works resume, and each runs and lands once', async t => {
  let held = 0;
  const env = setup(t, {plans: [plan(work('web', 'web')), plan(work('api', 'api'))],
    script: () => ++held <= 2 ? new Promise<never>(() => {}) : {}});
  void await pair(env);
  await until(() => env.runs.length === 2);
  const restarted = env.make();
  assert.deepEqual([restarted.status(first.id).status, restarted.status(second.id).status], ['stopped', 'stopped']);
  const done = await Promise.all([restarted.resume(first.id), restarted.resume(second.id)]);
  assert.deepEqual(done.map(v => [v.status, v.landed]), [['done', true], ['done', true]], JSON.stringify(done.map(v => v.reason)));
  assert.deepEqual([env.runs.filter(r => r.resume).length, env.runs.length, env.applied.length], [2, 4, 2]);
  assert.equal(env.read('src/web/web.ts') + env.read('src/api/api.ts'), 'task:one_web\ntask:two_api\n');
  for (const file of ['src/web/web.ts', 'src/api/api.ts'])
    assert.equal(env.git('log', '--no-merges', '--format=%h', '--', file).split('\n').length, 1, 'each result reached the branch once');
});

test('a work is answered while another one runs', async t => {
  const release = gate();
  const env = setup(t, {plans: [{question: '어느 화면인가요?'}, plan(work('api', 'api')), plan(work('web', 'web'))],
    script: async task => {if (task.team === 'team:api') await release.wait; return {};}});
  assert.equal((await env.co.start(first)).status, 'needs-user');
  const other = env.co.start(second);
  await until(() => env.runs.length === 1);
  const answered = await env.co.answer(first.id, '첫 화면');
  assert.equal(answered.status, 'done', String(answered.reason));
  assert.equal(env.co.status(second.id).status, 'running');
  release.open();
  assert.equal((await other).status, 'done');
});

// F18: a file outside every team's folders.
const outsidePlan = (owns: string, prompt: string) => {
  const task = work('web', 'web');
  task.owns = [owns];
  task.agents[0]!.prompt = prompt;
  return plan(task);
};
const asked = 'README.md 파일이 팀의 담당 폴더 밖입니다. 팀 구성 화면에서 web 팀의 담당 폴더에 README.md를 더해 주세요.';

test('the planner is told what to do with a file outside every team, by the kind of teams it has', async t => {
  const containers = setup(t);
  await containers.co.start(goal);
  const closed = containers.top.prompts[0]!;
  assert.match(closed, /"name":"web","container":true/);
  assert.match(closed, /담당 밖 파일/);
  assert.match(closed, /question 하나를 보내세요[^\n]*팀 구성[^\n]*담당 폴더/);
  assert.doesNotMatch(closed, /"담당 밖 파일: 경로"/);
  assert.doesNotMatch(containers.runs[0]!.task.agents[0]!.prompt, /앱이 합치기 전에 사용자에게 묻습니다/);

  const hosts = setup(t, {org: hostOrg(), host: writingHost(() => {}), command: async () => true});
  await hosts.co.start(goal);
  const open = hosts.top.prompts[0]!;
  assert.match(open, /"name":"web","container":false/);
  assert.match(open, /owns에 적지 않습니다[^\n]*"담당 밖 파일: 경로"/);
  assert.doesNotMatch(open, /팀 구성 화면/);

  // With both kinds the file goes to a team that can write it, so nobody has to widen a folder.
  const mixed = organisation();
  (mixed.tenants[0]!.teams[2] as any).container = false;
  const both = setup(t, {org: mixed, host: writingHost(() => {})});
  await both.co.start(goal);
  assert.match(both.top.prompts[0]!, /"담당 밖 파일: 경로"/);
  assert.doesNotMatch(both.top.prompts[0]!, /팀 구성 화면/);
});

test('AGY host coordinator keeps worker kinds and outside edits still wait for user approval',async t=>{
 const org=hostOrg();org.tenants[0]!.teams[0]={id:'team:web',name:'web',owns:['src/web'],container:false,
  coordinator:{id:'role:web-lead',kind:'team-coordinator',agent:'antigravity'},members:[{id:'role:web-worker',kind:'worker',agent:'antigravity'}]} as never;
 const task=work('web','web');task.owns=['src/web'];task.agents.push({role:'role:web-worker',prompt:'파일을 고치세요.\n담당 밖 파일: README.md'});
 let seen:HostTask|undefined;
 const env=setup(t,{org,plans:[plan(task)],command:async()=>true,host:writingHost(task=>{seen=task;writeFileSync(join(task.folder!,'README.md'),'readme\nAGY outside\n');})});
 const held=await env.co.start(goal);assert.equal(held.status,'needs-user',String(held.reason));
 assert.equal(seen!.coordinator!.cli,'antigravity');assert.equal((seen!.coordinator as unknown as {kind:string}).kind,'team-coordinator');
 assert.equal((seen!.agents[0] as unknown as {kind:string}).kind,'worker');assert.equal(env.read('README.md'),'readme\n');
 const shown=await env.co.changes(goal.id,held.tasks[0]!.id);assert.match(shown.diff,/AGY outside/);
});

test('a host team changes a file outside its folders only after the user has seen the diff and approved', async t => {
  const prompts: string[] = [];
  const host = writingHost(task => {prompts.push(task.agents[0]!.prompt); writeFileSync(join(task.folder!, 'README.md'), 'readme\nadded\n');});
  const env = setup(t, {org: hostOrg(), host, command: async () => true,
    plans: [outsidePlan('src/web', '한 줄을 더하세요.\n담당 밖 파일: README.md')]});
  const held = await env.co.start(goal);
  assert.equal(held.status, 'needs-user', String(held.reason));
  assert.match(held.question!, /담당 밖 파일[\s\S]*README\.md/);
  assert.equal(env.read('README.md'), 'readme\n');
  assert.match(prompts[0]!, /담당 파일\(이 밖은 수정하지 마세요\. 단, "담당 밖 파일:" 줄에 적힌 파일은 고칩니다\. 앱이 합치기 전에 사용자에게 묻습니다\): src\/web/);
  assert.deepEqual(held.tasks[0]!.owns, ['src/web'], 'owns is never widened before the user has decided');
  const task = held.tasks[0]!, shown = await env.co.changes(goal.id, task.id);
  assert.match(shown.diff, /added/);
  const done = await env.co.userDecision(goal.id, task.id, 'approve', shown.hash);
  assert.equal(done.status, 'done', String(done.reason));
  assert.equal(env.read('README.md'), 'readme\nadded\n');
});

test('with container teams only the user is asked and the work goes on once the folder is widened', async t => {
  const env = setup(t, {plans: [{question: asked}, outsidePlan('README.md', '한 줄을 더하세요.')]});
  const waiting = await env.co.start(goal);
  assert.deepEqual([waiting.status, waiting.question, env.runs.length], ['needs-user', asked, 0]);
  const org = organisation();
  org.tenants[0]!.teams[0]!.owns.push('README.md');
  writeFileSync(join(env.repo, 'data', 'org', 'org.json'), JSON.stringify(org));
  const done = await env.co.answer(goal.id, '더했습니다.');
  assert.equal(done.status, 'done', String(done.reason));
  assert.match(env.top.prompts[1]!, /"owns":\["src\/web","README\.md"\]/);
  assert.equal(env.read('README.md'), 'task:demo_web\n');
});

test('a plan that keeps listing a file outside the team fails in plain words that say what to change', async t => {
  const bad = outsidePlan('README.md', '한 줄을 더하세요.');
  const env = setup(t, {plans: [bad, bad]});
  const view = await env.co.start(goal);
  assert.deepEqual([view.status, env.runs.length], ['failed', 0]);
  assert.match(view.reason!, /'README\.md' 경로가 web 팀의 담당 폴더 밖입니다\. 팀 구성 화면에서 web 팀의 담당 폴더에 이 경로를 더한 뒤 작업을 다시 맡기세요\./);
  assert.doesNotMatch(view.reason!, /tasks\.\d/);
  assert.match(env.top.prompts[1]!, /'README\.md' 경로가 web 팀의 담당 폴더 밖/);
});

test('a file that belongs to another team is named as that team\'s, not as something to widen', async t => {
  const bad = outsidePlan('src/api/a.ts', '고치세요.');
  const env = setup(t, {plans: [bad, bad]});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'failed');
  assert.match(view.reason!, /'src\/api\/a\.ts' 경로는 web 팀이 아니라 api 팀의 담당입니다/);
  assert.doesNotMatch(view.reason!, /경로를 더한 뒤/);
});

// Two teams without a container. The goal's check needs what both of them write; a check narrowed to one file only that file.
const FULL = ['npm', 'test'], PARTS = ['src/web/web.ts', 'src/api/api.ts'];
const twoHostTeams = (approvals = false) => {
  const org = organisation();
  org.tenants[0]!.teams = org.tenants[0]!.teams.slice(0, 2);
  for (const row of org.tenants[0]!.teams) Object.assign(row, {container: false, ...(approvals ? {approvals: {}} : {})});
  return org;
};
const narrowed = (name: string, file: string) => ({...work(name, name), check: [...FULL, file]});
const partsPlan = () => plan(narrowed('web', PARTS[0]!), narrowed('api', PARTS[1]!));
const partsHost = () => writingHost(task => {
  mkdirSync(join(task.folder!, 'src', task.team.slice(5)), {recursive: true});
  writeFileSync(join(task.folder!, task.owns[0]!), task.title + '\n');
});
function partCheck(full?: (cwd: string) => boolean) {
  const ran: string[][] = [];
  const command = async (argv: string[], cwd: string) => {
    ran.push(argv);
    const named = argv.slice(FULL.length);
    return !named.length && full ? full(cwd) : (named.length ? named : PARTS).every(path => existsSync(join(cwd, path)));
  };
  return {ran, command};
}
const sorted = (rows: string[][]) => rows.map(row => row.join(' ')).sort();

test('a goal split over two teams without a container ends done although the full check needs both parts', async t => {
  const check = partCheck();
  const env = setup(t, {org: twoHostTeams(), host: partsHost(), plans: [partsPlan()], command: check.command});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'done', String(view.reason));
  assert.deepEqual(sorted(check.ran.slice(0, -1)), ['npm test src/api/api.ts', 'npm test src/web/web.ts'], 'each folder ran its own check');
  assert.deepEqual(check.ran.at(-1), FULL, 'the whole check runs on the combined result');
  assert.equal(env.verified.length, 0);
});

test('parts that pass alone are never shown as done when the combined result fails the whole check', async t => {
  const check = partCheck(() => false);
  const env = setup(t, {org: twoHostTeams(), host: partsHost(), plans: [partsPlan()], command: check.command});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'failed', String(view.reason));
  assert.deepEqual([view.landed, env.git('rev-parse', 'HEAD'), existsSync(join(env.repo, PARTS[0]!))], [false, env.base, false]);
  // Two narrowed folder checks, the combined result, then the one repair: its task has no check of its own.
  assert.deepEqual(check.ran.slice(2), [FULL, FULL]);
});

test('the approval of a team without a container names the check that ran in its folder', async t => {
  const check = partCheck();
  const env = setup(t, {org: twoHostTeams(true), host: partsHost(), plans: [partsPlan()], command: check.command});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'done', String(view.reason));
  assert.deepEqual(sorted(env.approvals.map(input => input.task.check)), sorted(check.ran.slice(0, -1)));
  assert.deepEqual(env.approvals.map(input => input.goal.check), [FULL, FULL]);
});

test('a team without a container runs a narrower check only when it was accepted', async t => {
  const check = partCheck(() => true);
  const bad = plan({...work('web', 'web'), check: ['echo', 'ok']} as never);
  const env = setup(t, {org: hostOrg(), host: partsHost(), plans: [bad, plan(work('web', 'web'))], command: check.command});
  const view = await env.co.start(goal);
  assert.equal(view.status, 'done', String(view.reason));
  assert.match(env.top.prompts[1]!, /과제의 check는 목표의 검사 명령 뒤에/);
  assert.deepEqual(check.ran, [FULL, FULL], 'the refused check never ran; the task got the whole one');
});

test('a task check may name a Korean file however its owned folder was written', () => {
  const composed = '한글'.normalize('NFC'), decomposed = composed.normalize('NFD'), base = ['npm', 'test'];
  for (const [owned, written] of [[composed, decomposed], [decomposed, composed]]) {
    const check = [...base, 'src/web/' + written + '/a.test.ts'];
    assert.deepEqual(narrowedCheck(check, base, [], ['SRC/web/' + owned]), check);
    assert.throws(() => narrowedCheck([...base, 'src/web/' + written + '-other/a.test.ts'], base, [], ['src/web/' + owned]), /파일 경로/);
  }
});

test('a host team lands a Korean folder whose organisation, plan and files write the name differently', async t => {
  const composed = '한글'.normalize('NFC'), decomposed = composed.normalize('NFD');
  const org = hostOrg();
  org.tenants[0]!.teams[0]!.owns = ['src/web/' + composed];
  const host = writingHost(task => {
    mkdirSync(join(task.folder!, 'src/web/' + composed), {recursive: true});
    writeFileSync(join(task.folder!, 'src/web/' + composed + '/a.ts'), 'made\n');
  });
  const env = setup(t, {org, host, command: async () => true, plans: [plan(work('korean', 'web', [], decomposed + '/a'))]});
  const result = await env.co.start(goal);
  assert.equal(result.status, 'done', String(result.reason));
  assert.equal(env.read('src/web/' + composed + '/a.ts'), 'made\n');
});

test('a landing folder kept out of the repository is the data folder of the platform', () => {
  const inside = (platform: NodeJS.Platform, env: Record<string, string>, home: string) =>
    landingFolder(process.cwd(), join(process.cwd(), 'data'), platform, env, home).replaceAll('\\', '/');
  // Another system's folder is put together with that system's separator and this one's: compare with one.
  const path = (...parts: string[]) => join(...parts).replaceAll('\\', '/');
  assert.equal(inside('darwin', {XDG_DATA_HOME: '/x'}, '/Users/a'), path('/Users/a/Library/Application Support/agent-world', 'l'));
  assert.equal(inside('win32', {LOCALAPPDATA: 'C:\\L'}, 'C:\\Users\\a'), path('C:\\L', 'agent-world', 'l'));
  assert.equal(inside('win32', {}, 'C:\\Users\\a'), path('C:\\Users\\a', 'AppData', 'Local', 'agent-world', 'l'));
  assert.equal(inside('linux', {XDG_DATA_HOME: '/x'}, '/home/a'), path('/x', 'agent-world', 'l'));
  assert.equal(landingFolder(process.cwd(), tmpdir()), join(tmpdir(), 'l'));
});
