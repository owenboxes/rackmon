// The review module (docs/specs/patch.md, 검토 모듈) on the real coordinator, with fake models and runners.
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {classifySchema, createLocalAsk} from '../backend/classify.js';
import {createCoordinator, type GoalRunner, type HostRunner} from '../backend/coordinator.js';
import {createGoalApi} from '../backend/goal-api.js';
import type {Ask} from '../backend/top-agent.js';
import {fakeRunner, tempRepo, type Script} from './fakes/goal-repo.js';

type Deps = Parameters<typeof createCoordinator>[0];
const goal = {id: 'goal:review', tenant: 'tenant:main', text: '인사말 함수를 만들어 주세요', check: ['npm', 'test']};
const reviewer = (id = 'r', agent = 'claude') => ({id: 'review:' + id, kind: 'review', name: '검토 ' + id, agent,
  model: agent === 'claude' ? 'claude-haiku-5-5' : agent === 'opencode' ? 'tiny' : 'gemini-3.6-flash'});
const wiring = (limit = 2, ...modules: ReturnType<typeof reviewer>[]) => {
  const chain = modules.length ? modules : [reviewer()];
  return {version: 1, modules: chain, cables: [{from: 'team:one', to: chain[0]!.id},
    ...chain.flatMap((m, i) => [{from: m.id, out: 'back', to: 'maker', limit}, ...chain[i + 1] ? [{from: m.id, out: 'pass', to: chain[i + 1]!.id}] : []])]};
};
const planned = {summary: '계획', coverage: [{request: '인사말', tasks: ['task:a']}], tasks: [{id: 'task:a', team: 'team:one', title: '인사말', risk: 'low',
  difficulty: 'low', owns: ['src/one'], after: [], agents: [{role: 'role:one', prompt: 'hello 함수를 만드세요'}]}]};
const usage = {input: 10, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 10, usd: 0.01};
type Answer = Awaited<ReturnType<Ask>>;
/** 'pass', a reason for sending back, or a whole answer of its own. */
type Verdict = string | (() => Answer | Promise<Answer>);
const verdict = (v: string): Answer => ({ok: true, value: v === 'pass' ? {decision: 'pass', reason: '좋습니다'} : {decision: 'back', reason: v}, usage});

type Setup = {verdicts?: Verdict[]; patch?: unknown; script?: Script; deps?: Partial<Deps>; container?: boolean;
  change?: (runner: GoalRunner) => void};
function setup(t: TestContext, {verdicts = [], patch = wiring(), script, deps = {}, container = true, change}: Setup = {}) {
  const env = tempRepo(t, {'src/one/a.ts': 'a\n'});
  let written = 0;
  const fake = fakeRunner(script, undefined, task => ({'src/one/out.ts': `export const version = ${++written}; // ${task.id}\n`}));
  const runner: GoalRunner = {...fake.runner, changes(id) {
    const state = fake.states.get(id)!, rows = fake.patches.get(id)!.rows;
    return {hash: state.hash!, files: rows.map(r => r[0]), diff: rows.map(r => `+++ b/${r[0]}\n+${Buffer.from(r[2], 'base64')}`).join('\n')};
  }};
  change?.(runner);
  const org: any = {version: 1, tenants: [{id: goal.tenant, name: 'main', topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'},
    teams: [{id: 'team:one', name: 'one', owns: ['src/one'], ...(container ? {} : {container: false}),
      coordinator: {id: 'role:one', kind: 'team-coordinator', agent: 'claude', model: 'claude-sonnet-5-6'}, members: []}],
    ...(patch ? {patch} : {})}]};
  mkdirSync(join(env.repo, 'data/org'), {recursive: true});
  writeFileSync(join(env.repo, 'data/org/org.json'), JSON.stringify(org));
  const reviews: {who: Parameters<Ask>[0]; prompt: string}[] = [], approvals: string[] = [], plans: string[] = [];
  const ask: Ask = async (who, prompt, schema: any) => {
    if (schema.properties.decision) {
      reviews.push({who, prompt});
      const next = verdicts.shift() ?? 'pass';
      return typeof next === 'function' ? next() : verdict(next);
    }
    if (schema.properties.tasks) {plans.push(prompt); return plans.length > 1 ? {ok: false, reason: '다시 계획하지 않습니다.'} : {ok: true, value: structuredClone(planned)};}
    return {ok: true, value: {summary: '완료'}};
  };
  const make = () => createCoordinator({repo: env.repo, landing: env.landing, runner, readOrg: async () => ({org}), ask,
    approve: async input => {approvals.push(input.state.hash!); return {status: 'approved', by: 'top', reason: '확인', hash: input.state.hash};}, ...deps});
  const saved = () => JSON.parse(readFileSync(join(env.repo, 'data/goals/review.json'), 'utf8'));
  return {...env, ...fake, runner, org, ask, reviews, approvals, plans, make, co: make(), saved};
}
const latch = () => {
  let open!: () => void, reach!: () => void;
  const reached = new Promise<void>(r => {reach = r;}), opened = new Promise<void>(r => {open = r;});
  return {reached, reach, opened, open};
};

test('a passed review comes before the approval, which is still needed', async t => {
  const e = setup(t);
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.reviews.length, 1);
  assert.deepEqual([e.reviews[0]!.who.cli, e.reviews[0]!.who.model], ['claude', 'claude-haiku-5-5']);
  assert.match(e.reviews[0]!.who.role, /^role:review_/);
  assert.match(e.reviews[0]!.prompt, /hello 함수를 만드세요/);
  assert.match(e.reviews[0]!.prompt, /npm test 명령을 직접 실행했고 통과했습니다/);
  assert.match(e.reviews[0]!.prompt, /export const version = 1/);
  assert.deepEqual(e.approvals, ['hash-1']);
  assert.deepEqual(result.tasks[0]!.reviews, [{module: 'review:r', name: '검토 r', agent: 'claude', model: 'claude-haiku-5-5', round: 1, decision: 'pass', reason: '좋습니다'}]);
  // Planning, the review and the summary are the goal's own calls.
  assert.equal(result.usage.calls, 3);
  assert.ok(result.usage.tokens >= 20);
});

test('sent back work is fixed in the same session, checked and reviewed again', async t => {
  const e = setup(t, {verdicts: ['빈 이름을 처리하세요']});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.deepEqual(e.runs.map(r => r.resume), [false, true]);
  assert.match(e.runs[1]!.task.agents[0]!.prompt, /빈 이름을 처리하세요/);
  assert.doesNotMatch(e.runs[0]!.task.agents[0]!.prompt, /빈 이름을 처리하세요/);
  assert.deepEqual(result.tasks[0]!.reviews!.map(r => [r.round, r.decision, r.reason]), [[1, 'back', '빈 이름을 처리하세요'], [2, 'pass', '좋습니다']]);
  assert.deepEqual(e.approvals, ['hash-2'], 'only the passed bytes are approved');
  assert.match(e.read('src/one/out.ts'), /version = 2/);
  const records = readFileSync(join(e.repo, 'data/teams/runs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => [r.step, r.result, r.tag]), [['review', 'fail', 'review-defect']]);
});

test('at the limit the task fails and the goal goes on as after any failed task', async t => {
  const e = setup(t, {verdicts: ['하나', '둘', '셋'], patch: wiring(2)});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'failed');
  assert.equal(e.runs.length, 3, 'the first run and two send-backs');
  assert.equal(e.reviews.length, 3);
  assert.equal(result.tasks[0]!.status, 'failed');
  assert.match(result.tasks[0]!.reason!, /횟수를 넘었습니다. 셋/);
  assert.equal(e.plans.length, 3, 'the one replan, asked twice');
  assert.equal(e.approvals.length, 0);
  assert.equal(e.applied.length, 0);
});

test('a rework that gives the same bytes still uses a round', async t => {
  const e = setup(t, {verdicts: ['하나', '둘', '셋'], patch: wiring(2), script: () => ({hash: 'same'})});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'failed');
  assert.equal(e.reviews.length, 3);
  assert.equal(e.runs.length, 3);
});

for (const [name, bad] of [
  ['a failed call', () => ({ok: false as const, reason: '호출 실패'})],
  ['another decision', () => ({ok: true as const, value: {decision: 'maybe', reason: '글'}})],
  ['an extra field', () => ({ok: true as const, value: {decision: 'pass', reason: '글', also: 1}})],
  ['a send-back without a reason', () => ({ok: true as const, value: {decision: 'back', reason: ' '}})],
] as const) test('an unreadable review is no pass: ' + name, async t => {
  const e = setup(t, {verdicts: [bad, bad]});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'stopped');
  assert.match(result.reason!, /답을 읽지 못했습니다/);
  assert.equal(e.reviews.length, 2, 'asked once more');
  assert.equal(e.approvals.length, 0);
  assert.equal(e.applied.length, 0);
  assert.equal(result.tasks[0]!.reviews, undefined);
  // Resuming asks again: the goal is not stuck for good.
  const resumed = await e.co.resume(goal.id);
  assert.equal(resumed.status, 'done', resumed.reason ?? '');
  assert.equal(e.reviews.length, 3);
  assert.equal(e.runs.length, 1);
});
test('one unreadable answer is asked again and then counts', async t => {
  const e = setup(t, {verdicts: [() => ({ok: false, reason: '호출 실패'}), 'pass']});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.equal(e.reviews.length, 2);
  assert.equal(e.saved().rows[0].reviewTries, undefined);
});

test('other bytes than the checked ones stop the review and nothing is approved', async t => {
  let moved = true;
  const e = setup(t, {change: runner => {
    const real = runner.changes!;
    runner.changes = id => moved ? {...real(id), hash: 'other'} : real(id);
  }});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'stopped');
  assert.match(result.reason!, /검사한 결과와 다릅니다/);
  assert.equal(e.reviews.length, 0);
  assert.equal(e.approvals.length, 0);
  moved = false;
  assert.equal((await e.co.resume(goal.id)).status, 'done');
});

test('a verdict is about its bytes: after an approval rework the new result is reviewed again', async t => {
  let refused = false;
  const e = setup(t, {deps: {approve: async input => {
    const first = !refused; refused = true;
    return {status: first ? 'rejected' : 'approved', by: 'top', reason: '다시', hash: input.state.hash};
  }}});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.reviews.length, 2);
  assert.match(e.reviews[1]!.prompt, /version = 2/);
});

test('send-backs of a review do not use up the one rework after a refused approval', async t => {
  let refused = 0;
  const e = setup(t, {verdicts: ['하나', 'pass', 'pass'], deps: {approve: async input =>
    ({status: refused++ ? 'approved' : 'rejected', by: 'top', reason: '다시', hash: input.state.hash})}});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.runs.length, 3);
});
test('and a review send-back does not give a second approval rework', async t => {
  const e = setup(t, {verdicts: ['pass', '하나', 'pass'], deps: {approve: async input =>
    ({status: 'rejected', by: 'top', reason: '반려', hash: input.state.hash})}});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'failed');
  assert.equal(e.runs.length, 3);
  assert.equal(result.tasks[0]!.reason, '반려');
});

test('the user still approves a passed result, and is not reviewed a second time', async t => {
  const e = setup(t, {deps: {approve: async input => ({status: 'needs-user', by: 'program', level: 'human', reason: '확인해 주세요', hash: input.state.hash})}});
  const waiting = await e.co.start(goal);
  assert.equal(waiting.status, 'needs-user');
  assert.equal(e.applied.length, 0);
  const result = await e.co.userDecision(goal.id, waiting.tasks[0]!.id, 'approve', 'hash-1');
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.reviews.length, 1);
});

test('a result too large to show has not passed: the user decides about exactly those bytes', async t => {
  const e = setup(t, {change: runner => {
    const real = runner.changes!;
    runner.changes = id => ({...real(id), diff: '+' + 'x'.repeat(60001)});
  }});
  const waiting = await e.co.start(goal);
  assert.equal(waiting.status, 'needs-user');
  assert.match(waiting.question!, /다 보여 줄 수 없어/);
  assert.equal(e.reviews.length, 0);
  assert.equal(e.applied.length, 0);
  await assert.rejects(e.co.userDecision(goal.id, waiting.tasks[0]!.id, 'approve', 'hash-other'), /다릅니다/);
  const result = await e.co.userDecision(goal.id, waiting.tasks[0]!.id, 'approve', 'hash-1');
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.reviews.length, 0);
  assert.deepEqual(e.approvals, ['hash-1'], 'letting it past the review is not the approval');
});
test('what the user lets past a review can still be refused by the approval', async t => {
  const e = setup(t, {deps: {approve: async input => ({status: 'rejected', by: 'program', reason: '담당 밖 변경', hash: input.state.hash})}, change: runner => {
    const real = runner.changes!;
    runner.changes = id => ({...real(id), diff: 'Binary files a and b differ'});
  }});
  const waiting = await e.co.start(goal);
  const again = await e.co.userDecision(goal.id, waiting.tasks[0]!.id, 'approve', 'hash-1');
  // The rework after the refusal gives new bytes, which the user is asked about again.
  assert.equal(again.status, 'needs-user');
  assert.equal(e.applied.length, 0);
  const result = await e.co.userDecision(goal.id, again.tasks[0]!.id, 'approve', 'hash-2');
  assert.equal(result.status, 'failed');
  assert.equal(result.tasks[0]!.reason, '담당 밖 변경');
  assert.equal(e.applied.length, 0);
});
test('a second reviewer that can see it still reviews after the user let it pass the first', async t => {
  const e = setup(t, {patch: wiring(2, reviewer('small', 'antigravity'), reviewer('big')), change: runner => {
    const real = runner.changes!;
    runner.changes = id => ({...real(id), diff: '+' + 'x'.repeat(20000)});
  }});
  const waiting = await e.co.start(goal);
  assert.equal(waiting.status, 'needs-user');
  const result = await e.co.userDecision(goal.id, waiting.tasks[0]!.id, 'approve', 'hash-1');
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.deepEqual(e.reviews.map(r => r.who.model), ['claude-haiku-5-5']);
});

test('two reviews in a row: a send-back of the second runs both again', async t => {
  const e = setup(t, {patch: wiring(2, reviewer('a'), reviewer('b')), verdicts: ['pass', '고치세요', 'pass', 'pass']});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.deepEqual(result.tasks[0]!.reviews!.map(r => [r.module, r.round, r.decision]),
    [['review:a', 1, 'pass'], ['review:b', 1, 'back'], ['review:a', 2, 'pass'], ['review:b', 2, 'pass']]);
  assert.equal(e.runs.length, 2);
});

test('a stop during a review counts nothing, and resuming asks again', async t => {
  const call = latch();
  const e = setup(t, {verdicts: [async () => {call.reach(); await call.opened; return verdict('버려지는 답');}, '고치세요', 'pass']});
  const pending = e.co.start(goal);
  await call.reached;
  e.co.stop(goal.id); call.open();
  assert.equal((await pending).status, 'stopped');
  assert.equal(e.saved().rows[0].reviews, undefined);
  assert.equal(e.saved().rows[0].reviewTries, undefined);
  const result = await e.co.resume(goal.id);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.deepEqual(result.tasks[0]!.reviews!.map(r => r.decision), ['back', 'pass']);
  assert.equal(e.runs.length, 2);
});

test('the app closing during a review does not count it twice', async t => {
  const call = latch();
  const e = setup(t, {patch: wiring(1), verdicts: [async () => {call.reach(); return new Promise<Answer>(() => {});}, '고치세요', 'pass']});
  void e.co.start(goal);
  await call.reached;
  assert.equal(e.saved().rows[0].reviewTries, 1);
  const result = await e.make().resume(goal.id);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.deepEqual(result.tasks[0]!.reviews!.map(r => [r.round, r.decision]), [[1, 'back'], [2, 'pass']]);
});

test('the app closing during the rework does not count the send-back twice', async t => {
  const rework = latch();
  let calls = 0;
  const e = setup(t, {patch: wiring(1), verdicts: ['고치세요', 'pass'], script: async () => {
    if (++calls !== 2) return {};
    rework.reach();
    return new Promise<never>(() => {});
  }});
  void e.co.start(goal);
  await rework.reached;
  const result = await e.make().resume(goal.id);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.reviews.length, 2);
  assert.deepEqual(result.tasks[0]!.reviews!.map(r => r.decision), ['back', 'pass']);
  assert.match(e.runs.at(-1)!.task.agents[0]!.prompt, /고치세요/);
});

test('the goal limit stops the rework and further reviews, also after resuming', async t => {
  const e = setup(t, {verdicts: ['고치세요']});
  const result = await e.co.start({...goal, limits: {tokens: 15}});
  assert.equal(result.status, 'stopped');
  assert.match(result.reason!, /한도/);
  assert.equal(e.runs.length, 1);
  assert.equal(e.approvals.length, 0);
  assert.equal(result.tasks[0]!.reviews!.length, 1, 'the paid verdict is kept');
  assert.equal((await e.co.resume(goal.id)).status, 'stopped');
  assert.equal(e.runs.length, 1);
  assert.equal(e.reviews.length, 1);
});
test('a limit already reached asks for no review', async t => {
  const e = setup(t, {deps: {ask: async (_who, _prompt, schema: any) => ({ok: true, value: schema.properties.tasks ? structuredClone(planned) : {summary: '완료'}, usage})}});
  const result = await e.co.start({...goal, limits: {usd: 0.005}});
  assert.equal(result.status, 'stopped');
  assert.equal(e.reviews.length, 0);
  assert.equal(result.usage.calls, 1, 'the plan only: a stopped goal asks for no summary');
  assert.equal(e.approvals.length, 0);
});

test('a model on this PC reviews through the local call', async t => {
  let local = 0;
  const e = setup(t, {patch: wiring(2, reviewer('r', 'opencode')), deps: {classifier: () => ({localAsk: async () => {local++; return verdict('pass');}}) as any}});
  assert.equal((await e.co.start(goal)).status, 'done');
  assert.equal(local, 1);
  assert.equal(e.reviews.length, 0);
});

test('without wiring nothing changes: no review and no new fields', async t => {
  const e = setup(t, {patch: null});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.equal(e.reviews.length, 0);
  assert.deepEqual(['reviews', 'parent', 'parts'].filter(key => key in result.tasks[0]!), []);
  assert.doesNotMatch(e.plans[0]!, /받은 과제|아래 팀을 둔/);
});

function hostSetup(t: TestContext, options: Setup & {outside?: boolean} = {}) {
  const runs: {task: Parameters<HostRunner['run']>[0]; resume: boolean}[] = [], states = new Map<string, any>();
  const host: HostRunner = {stop() {}, status(id) {if (!states.has(id)) throw Object.assign(Error(), {code: 'ENOENT'}); return states.get(id);},
    async run(task, resume = false) {
      runs.push({task, resume});
      mkdirSync(join(task.folder!, 'src/one'), {recursive: true});
      writeFileSync(join(task.folder!, 'src/one/out.ts'), `version ${runs.length}\n`);
      if (options.outside) writeFileSync(join(task.folder!, 'extra.txt'), 'extra\n');
      const state = {status: 'pass' as const, usage: {tokens: 1, usd: 0.01}};
      states.set(task.id, state);
      return state;
    }};
  let checks = 0;
  const e = setup(t, {...options, container: false, deps: {host, command: async () => {checks++; return true;}, ...options.deps}});
  return {...e, hostRuns: runs, checks: () => checks};
}

// ---- The reviewer is never the model that made the result, whatever the settings have become since saving.
const anyModel = {id: 'review:r', kind: 'review', name: '검토 r', agent: 'claude'} as ReturnType<typeof reviewer>;
const usersModel = (model: string) => ({version: 1 as const, agents: {claude: {model}}});
/** One line of the runners' record of what was billed. */
const billed = (repo: string, task: string, performedBy: string, model: string) => {
  mkdirSync(join(repo, 'data/teams'), {recursive: true});
  appendFileSync(join(repo, 'data/teams/runs.jsonl'), JSON.stringify({id: 'run:' + Math.random().toString(36).slice(2), task, tenant: goal.tenant,
    team: 'team:one', performedBy, agent: 'claude', model, effort: null, step: 'implementation', startedAt: new Date().toISOString(), seconds: 1,
    toolCalls: 0, input: 1, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 1, usd: null, usdSource: 'unknown', result: 'pass',
    quality: 'partial', firstPass: null, rework: 0, tag: null, lessons: null}) + '\n');
};
/** Nothing was asked, nothing passed and nothing went on; the reason says which model and why. */
function heldBack(e: ReturnType<typeof setup>, result: Awaited<ReturnType<ReturnType<typeof setup>['co']['start']>>, model: string) {
  assert.equal(result.status, 'stopped', result.reason ?? '');
  assert.match(result.reason!, /검토를 부르지 않았습니다/);
  assert.ok(result.reason!.includes(model), result.reason!);
  assert.equal(e.reviews.length, 0);
  assert.equal(e.approvals.length, 0);
  assert.equal(e.applied.length, 0);
  assert.equal(result.tasks[0]!.reviews, undefined);
  assert.equal(e.saved().rows[0].reviewTries, undefined);
}

test("the reviewer is not asked while the user's model policy gives it the model the work was made with", async t => {
  let policy: {version: 1; agents?: {claude: {model: string}}} = usersModel('claude-sonnet-5-6');
  const e = setup(t, {patch: wiring(2, anyModel), deps: {policy: async () => policy}});
  heldBack(e, await e.co.start(goal), 'claude-sonnet-5-6');
  heldBack(e, await e.co.resume(goal.id), 'claude-sonnet-5-6');
  assert.equal(e.runs.length, 1);
  policy = {version: 1};
  const resumed = await e.co.resume(goal.id);
  assert.equal(resumed.status, 'done', resumed.reason ?? '');
  assert.deepEqual(e.reviews.map(r => r.who.model), ['claude-opus-5-6']);
  assert.equal(e.runs.length, 1, 'the work itself is not redone');
});

test('a model the work was billed under counts, though the task was planned with another', async t => {
  let repo = '';
  const e = setup(t, {script: task => {billed(repo, task.id, 'role:one', 'claude-haiku-5-5-20260101'); return {};}});
  repo = e.repo;
  heldBack(e, await e.co.start(goal), 'claude-haiku-5-5');
});

for (const [name, state] of [
  ['the session running now', {agents: [{role: 'role:one', cli: 'claude', model: 'claude-haiku-5-5'}]}],
  ['a session another AI took over from', {agents: [{role: 'role:one', cli: 'codex', model: 'gpt-6.1-sol'}],
    past: [{role: 'role:auditjudge', key: 'k', aliases: {}}, {role: 'role:one', cli: 'claude', model: 'haiku'}]}],
] as const) test('the reviewer is not asked when its model is that of ' + name, async t => {
  const e = setup(t, {script: () => state as never});
  heldBack(e, await e.co.start(goal), 'claude-haiku-5-5');
});

test("only this task's own workers count: not the reviewer, not another task", async t => {
  let repo = '';
  const e = setup(t, {verdicts: ['고치세요'], script: task => {
    billed(repo, task.id, 'role:review_0000000000000000', 'claude-haiku-5-5');
    billed(repo, 'task:another', 'role:one', 'claude-haiku-5-5');
    appendFileSync(join(repo, 'data/teams/runs.jsonl'), 'a broken line\n');
    return {};
  }});
  repo = e.repo;
  // Sent back once: the second round reads a record that already holds the reviewer's own call.
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.reviews.length, 2);
});

test('what was made before a model change restarted the task still counts', async t => {
  const e = setup(t, {verdicts: [() => ({ok: false, reason: 'x'}), () => ({ok: false, reason: 'x'})]});
  assert.equal((await e.co.start(goal)).status, 'stopped');
  const saved = e.saved();
  saved.rows[0].restarts = 1;
  writeFileSync(join(e.repo, 'data/goals/review.json'), JSON.stringify(saved));
  billed(e.repo, 'task:' + createHash('sha256').update(`${saved.rows[0].id} 1`).digest('hex').slice(0, 40), 'role:one', 'claude-haiku-5-5');
  const resumed = await e.co.resume(goal.id);
  assert.equal(resumed.status, 'stopped');
  assert.match(resumed.reason!, /검토를 부르지 않았습니다/);
  assert.equal(e.reviews.length, 2, 'no further call');
});

test('a team on this PC is held the same way', async t => {
  const e = hostSetup(t, {patch: wiring(2, anyModel), deps: {policy: async () => usersModel('claude-sonnet-5-6')}});
  heldBack(e, await e.co.start(goal), 'claude-sonnet-5-6');
});

test('a team on this PC really runs again after a send-back, and is checked again', async t => {
  const e = hostSetup(t, {verdicts: ['고치세요']});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.deepEqual(e.hostRuns.map(r => r.resume), [false, true]);
  assert.match(e.hostRuns[1]!.task.agents[0]!.prompt, /고치세요/);
  assert.equal(e.checks(), 3, 'both results and the merged one');
  assert.deepEqual(result.tasks[0]!.reviews!.map(r => r.decision), ['back', 'pass']);
  assert.equal(e.read('src/one/out.ts'), 'version 2\n');
  assert.match(e.reviews[1]!.prompt, /version 2/);
});
test('a team on this PC fails at the limit', async t => {
  const e = hostSetup(t, {verdicts: ['하나', '둘'], patch: wiring(1)});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'failed');
  assert.equal(e.hostRuns.length, 2);
});
test('a changed folder is reviewed again before it is merged', async t => {
  const e = hostSetup(t, {outside: true});
  const waiting = await e.co.start(goal);
  assert.equal(waiting.status, 'needs-user');
  assert.equal(e.reviews.length, 1, 'reviewed before the question about the outside file');
  const task = waiting.tasks[0]!, first = e.saved().rows[0].resultHash;
  writeFileSync(join(e.hostRuns[0]!.task.folder!, 'src/one/out.ts'), 'edited meanwhile\n');
  await assert.rejects(e.co.userDecision(goal.id, task.id, 'approve', first), /다릅니다/);
  const result = await e.co.userDecision(goal.id, task.id, 'approve', e.saved().rows[0].resultHash);
  assert.equal(e.reviews.length, 2);
  assert.match(e.reviews[1]!.prompt, /edited meanwhile/);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.hostRuns.length, 1);
  assert.equal(e.read('src/one/out.ts'), 'edited meanwhile\n');
});

// ---- The screens' view
async function call(api: ReturnType<typeof createGoalApi>, method: string, path: string, body?: unknown): Promise<any> {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as IncomingMessage;
  req.method = method;
  req.headers = {'x-agent-world-token': '', host: 'test.local', origin: 'http://test.local', 'content-type': 'application/json'};
  let value = '';
  await api.request(req, {writeHead() {}, end(text: string) {value = text;}} as unknown as ServerResponse, path, '');
  return JSON.parse(value);
}
test('the goal API passes the diff to the reviewer and shows who said what', async t => {
  const e = setup(t, {verdicts: ['고치세요']});
  const api = createGoalApi({repo: e.repo, landing: e.landing, runner: () => e.runner as any, ask: async (who, prompt, schema: any) =>
    schema.properties.decision?.enum.includes('approve') ? {ok: true, value: {decision: 'approve', reason: '확인'}} : e.ask(who, prompt, schema)});
  t.after(() => api.close());
  const {id} = await call(api, 'POST', '/api/goals', {tenant: goal.tenant, text: goal.text, check: goal.check});
  let view: any;
  do {await new Promise(r => setTimeout(r, 200)); view = await call(api, 'GET', '/api/goals/' + id);}
  while (['planning', 'running', 'queued', 'landing', 'waiting'].includes(view.status));
  assert.equal(view.status, 'done', view.reason ?? '');
  assert.deepEqual(view.tasks[0].reviews.map((r: any) => [r.name, r.round, r.decision, r.reason, 'hash' in r]),
    [['검토 r', 1, 'back', '고치세요', false], ['검토 r', 2, 'pass', '좋습니다', false]]);
  assert.match(e.reviews[0]!.prompt, /\+\+\+ b\/src\/one\/out\.ts/);
});

// ---- A model on this PC answers a review or a split at more than the length of a classification.
test('only a classification answer is held to 300 tokens, and a cut answer still fails', async t => {
  const asked: number[] = [];
  let done = 'stop';
  t.mock.method(globalThis, 'fetch', async (url: string, init: {body: string}) => {
    if (url.endsWith('/api/show')) return Response.json({capabilities: []});
    asked.push(JSON.parse(init.body).options.num_predict);
    return Response.json({message: {content: '{"decision":"pass","reason":"ok"}'}, done: true, done_reason: done, prompt_eval_count: 1, eval_count: 1});
  });
  const ask = createLocalAsk({prepare: async () => ({name: 'tiny', context: 32768}), acquire: async () => () => {}});
  const who = {role: 'role:x', cli: 'opencode' as const, model: 'tiny'};
  await ask(who, 'p', classifySchema([{id: 'a', name: 'A', hint: ''}]));
  await ask(who, 'p', {type: 'object', properties: {decision: {type: 'string'}}});
  await ask(who, 'p', {type: 'object', properties: {tasks: {type: 'array'}}});
  assert.deepEqual(asked, [300, 4000, 4000]);
  done = 'length';
  assert.equal((await ask(who, 'p', {type: 'object', properties: {decision: {type: 'string'}}})).ok, false);
});
