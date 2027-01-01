import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createCoordinator, type Classifier} from '../backend/coordinator.js';
import {tempRepo, fakeRunner} from './fakes/goal-repo.js';
import type {Ask} from '../backend/top-agent.js';
import {createTeamApi} from '../backend/team-api.js';
import {createGoalApi} from '../backend/goal-api.js';

const team = (id = 'one') => ({id: 'team:' + id, name: id, owns: ['src/' + id], coordinator: {id: 'role:' + id, kind: 'team-coordinator', agent: 'claude'}, members: []});
const goal = {id: 'goal:patch', tenant: 'tenant:main', text: '작업해 주세요', check: ['npm', 'test']};
function setup(t: any, patch: any, change: (org: any) => void = () => {}, options: Partial<Parameters<typeof createCoordinator>[0]> = {}, script?: Parameters<typeof fakeRunner>[0]) {
  const env = tempRepo(t, {'src/one/a.ts': 'a'}), fake = fakeRunner(script, undefined, task => ({[task.owns[0] + '/out.ts']: 'changed'}));
  const org: any = {version: 1, tenants: [{id: goal.tenant, name: 'main', topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, teams: [team(), team('two')], patch}]};
  change(org);
  mkdirSync(join(env.repo, 'data/org'), {recursive: true});
  writeFileSync(join(env.repo, 'data/org/org.json'), JSON.stringify(org));
  let calls = 0;
  const make = () => createCoordinator({repo: env.repo, landing: env.landing, runner: fake.runner, readOrg: async () => ({org}),
    ask: async () => {calls++; return {ok: false, reason: '준비한 답이 없습니다.'};},
    approve: async () => ({status: 'approved', by: 'user', reason: '확인'}), ...options});
  return {...env, ...fake, co: make(), make, org, calls: () => calls};
}
const direct = {version: 1, modules: [], cables: [{from: 'goal', to: 'team:one'}]};
test('direct task skips planning, is high risk, and keeps resolved wiring', async t => {
  const e = setup(t, direct);
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.equal(result.tasks[0]?.risk, 'high');
  assert.deepEqual(e.runs[0]?.task.owns, ['src/one']);
  assert.equal(e.runs[0]?.task.agents.length, 1);
  assert.equal((result as any).wiring.cables[0].to, 'team:one');
});
test('invalid wiring refuses start without falling back', async t => {
  const e = setup(t, {...direct, cables: [{from: 'goal', to: 'team:missing'}]});
  await assert.rejects(e.co.start(goal), /배선/);
  assert.equal(e.calls(), 0);
  assert.equal(e.runs.length, 0);
});

const classification = (by: any = {type: 'model', agent: 'claude'}) => ({version: 1, modules: [{id: 'classify:test', kind: 'classify', name: 'test', branches: [{id: 'a', name: 'A', hint: ''}], by}], cables: [{from: 'goal', to: 'classify:test'}, {from: 'classify:test', out: 'a', to: 'team:one'}, {from: 'classify:test', out: 'unknown', to: 'team:two'}]});
const classifier: Classifier = {classifyPrompt: () => 'classify', classifySchema: () => ({}), readChoice: value => value as any,
  chooseByRule: () => ({branch: 'a', reason: 'rule'}), localAsk: async () => ({ok: true, value: {branch: 'a', reason: 'local'}})};
for (const [name, answer] of [
  ['success', {ok: true, value: {branch: 'a', reason: 'easy'}}],
  ['bad answer', {ok: true, value: {branch: 'missing', reason: 'bad'}}],
  ['failure', {ok: false, reason: '호출 실패'}],
] as const) test('classification ' + name + ' records its route and usage', async t => {
  const e = setup(t, classification(), () => {}, {classifier: () => classifier, ask: async () => ({...answer, usage: {input: 1, output: 1, usd: 0.01}}) as any});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.equal(result.route?.[0]?.branch, name === 'success' ? 'a' : 'unknown');
  assert.equal(result.tasks[0]?.team, name === 'success' ? 'team:one' : 'team:two');
  assert.ok(result.route?.[0]?.reason);
  assert.equal(result.usage.calls, 2);
});
test('rule routing never calls the classifier model', async t => {
  const e = setup(t, classification({type: 'rule', rules: []}), () => {}, {classifier: () => classifier});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.equal(e.calls(), 1, 'only summary');
  assert.equal(result.route?.[0]?.branch, 'a');
});
test('opencode uses measured localAsk', async t => {
  let local = 0;
  const e = setup(t, classification({type: 'model', agent: 'opencode', model: 'tiny'}), () => {}, {
    ask: async () => ({ok: true, value: {summary: '완료'}, usage: {input: 0, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0}}),
    classifier: () => ({...classifier, localAsk: async () => {local++; return {ok: true, value: {branch: 'a', reason: 'local'}, usage: {input: 2, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 3}};}})});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.equal(local, 1);
  assert.equal(result.usage.calls, 2);
  assert.ok(result.usage.tokens >= 5);
  assert.equal(result.usage.usd, 0);
  assert.equal(result.usage.partial, false);
  const runs = readFileSync(join(e.repo, 'data/goals/patch.runs.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.equal(runs[0].agent, 'opencode');
});
test('stopping during classification leaves an attempt, and restart takes unknown without another call', async t => {
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(r => {entered = r;}), barrier = new Promise<void>(r => {release = r;});
  let classified = 0;
  const ask: Ask = async (_who, prompt) => {if (prompt === 'classify') {classified++; entered(); await barrier;} return {ok: true, value: {branch: 'a', reason: 'easy'}};};
  let signal!: AbortSignal;
  const e = setup(t, classification(), () => {}, {classifier: stopped => {signal = stopped; return classifier;}, ask});
  const pending = e.co.start(goal);
  await inside;
  e.co.stop(goal.id); release();
  assert.equal(signal.aborted, true);
  assert.equal((await pending).status, 'stopped');
  e.org.tenants[0].patch = direct;
  const result = await e.make().resume(goal.id);
  assert.equal(result.status, 'done');
  assert.equal(classified, 1);
  assert.equal(result.route?.[0]?.branch, 'unknown');
  assert.equal(result.tasks[0]?.team, 'team:two');
});
test('failure wording does not impersonate a stop signal', async t => {
  const e = setup(t, classification(), () => {}, {classifier: () => classifier, ask: async () => ({ok: false, reason: '사용량 한도에 닿았습니다.'})});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.equal(result.route?.[0]?.branch, 'unknown');
  assert.equal(e.runs.length, 1);
});
test('classifier usage reaching the goal cap stops before dispatch', async t => {
  const e = setup(t, classification(), () => {}, {classifier: () => classifier, ask: async () => ({ok: true, value: {branch: 'a', reason: 'easy'}, usage: {input: 10, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 10, usd: 0.01}})});
  const result = await e.co.start({...goal, limits: {tokens: 5}});
  assert.equal(result.status, 'stopped');
  assert.equal(e.runs.length, 0);
});
test('missing saved team stops resume instead of resolving current patch', async t => {
  const e = setup(t, direct, () => {}, {}, () => ({status: 'stopped', reason: '한도'}));
  assert.equal((await e.co.start(goal)).status, 'stopped');
  e.org.tenants[0].teams.shift();
  const result = await e.make().resume(goal.id);
  assert.equal(result.status, 'stopped');
  assert.match(result.reason!, /배선/);
  assert.equal(e.runs.length, 1);
});
test('failed direct task replans the entire goal and requires coverage without matching failed owns', async t => {
  const prompts: string[] = [];
  let plans = 0;
  const task = {id: 'task:whole', team: 'team:two', title: '전체', risk: 'high', difficulty: 'high', owns: ['src/two'], after: [], agents: [{role: 'role:two', prompt: '전체 목표'}]};
  const e = setup(t, direct, () => {}, {ask: async (_who, prompt, schema: any) => {
    prompts.push(prompt);
    if (!schema.properties.tasks) return {ok: true, value: {summary: 'done'}};
    return {ok: true, value: {summary: 'whole', tasks: [task], ...(plans++ ? {coverage: [{request: '전체', tasks: [task.id]}]} : {})}};
  }}, task => task.id.endsWith('_direct') ? {status: 'failed', reason: '실패'} : {});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.equal(plans, 2);
  assert.match(prompts[0]!, /목표 전체를 처음부터/);
  assert.doesNotMatch(prompts[0]!, /대신할 과제만/);
  assert.match(prompts[1]!, /coverage/);
  assert.equal(e.runs.at(-1)?.task.team, 'team:two');
});
test('classification wiring needs an injected classifier', async t => {
  const e = setup(t, {version: 1, modules: [{id: 'classify:test', kind: 'classify', name: 'test', branches: [{id: 'a', name: 'A', hint: ''}], by: {type: 'rule', rules: []}}], cables: [{from: 'goal', to: 'classify:test'}, {from: 'classify:test', out: 'a', to: 'team:one'}]});
  await assert.rejects(e.co.start(goal), /분류/);
});
for (const [name, change] of [
  ['data', (o: any) => {o.tenants[0].teams[0].owns = ['data'];}],
  ['checkPlan', (o: any) => {o.tenants[0].teams[0].owns = ['../escape'];}],
  ['advisor', (o: any) => {o.tenants[0].teams[0].coordinator.kind = 'advisor';}],
  ['configuredTask', (o: any) => {o.tenants[0].teams[0].coordinator.model = 'cli';}],
] as const) test('direct task refuses ' + name, async t => {
  const e = setup(t, direct, change);
  const result = await e.co.start(goal);
  assert.notEqual(result.status, 'done');
  assert.equal(e.runs.length, 0);
  assert.match(result.reason ?? '', /data|담당|경로|역할|구성|설정|모델/);
});

test('coordinator only sees wired teams and rejects another team', async t => {
  const prompts: string[] = [];
  const e = setup(t, {version: 1, modules: [], cables: [{from: 'coordinator', to: 'team:one'}]}, () => {}, {ask: async (_who, prompt) => {
    prompts.push(prompt);
    return {ok: true, value: {summary: '계획', tasks: [{id: 'task:bad', team: 'team:two', title: 'wrong', risk: 'low', difficulty: 'low', owns: ['src/two'], after: [], agents: [{role: 'role:two', prompt: 'work'}]}], coverage: [{request: '목표', tasks: ['task:bad']}]}};
  }});
  assert.equal((await e.co.start(goal)).status, 'failed');
  assert.match(prompts[0]!, /team:one/);
  assert.doesNotMatch(prompts[0]!, /team:two/);
  assert.equal(e.runs.length, 0);
});
test('repair cannot use a team outside reachable wiring', async t => {
  const e = setup(t, direct);
  let repairs = 0;
  const land = e.landing.land.bind(e.landing);
  e.landing.land = async (...args) => {
    if (repairs++ === 0) return {status: 'conflict', files: ['src/two/out.ts']} as any;
    return land(...args);
  };
  const result = await e.co.start(goal);
  assert.equal(result.status, 'failed');
  assert.equal(e.runs.length, 1);
});
test('corrupt saved wiring stops resume', async t => {
  const e = setup(t, direct, () => {}, {}, () => ({status: 'stopped', reason: '한도'}));
  await e.co.start(goal);
  const file = join(e.repo, 'data/goals/patch.json'), state = JSON.parse(readFileSync(file, 'utf8'));
  state.wiring.cables = [];
  writeFileSync(file, JSON.stringify(state));
  const result = await e.make().resume(goal.id);
  assert.equal(result.status, 'stopped');
  assert.match(result.reason!, /배선/);
  assert.equal(e.runs.length, 1);
});
test('legacy goal without wiring plans normally even when current patch is different', async t => {
  const e = setup(t, direct, () => {}, {}, task => task.id.endsWith('_direct') ? {status: 'stopped', reason: '한도'} : {});
  await e.co.start(goal);
  const file = join(e.repo, 'data/goals/patch.json'), state = JSON.parse(readFileSync(file, 'utf8'));
  delete state.wiring; delete state.direct; state.rows = [];
  writeFileSync(file, JSON.stringify(state));
  e.org.tenants[0].patch = {invalid: true};
  let calls = 0;
  const co = createCoordinator({repo: e.repo, landing: e.landing, runner: e.runner, readOrg: async () => ({org: e.org}),
    approve: async () => ({status: 'approved', by: 'top', reason: '확인'}),
    ask: async (_who, _prompt, schema: any) => {calls++; return {ok: true, value: schema.properties.tasks ? {summary: '계획', tasks: [{id: 'task:old', team: 'team:two', title: 'old', risk: 'high', difficulty: 'high', owns: ['src/two'], after: [], agents: [{role: 'role:two', prompt: 'work'}]}], coverage: [{request: '목표', tasks: ['task:old']}]} : {summary: '완료'}};}});
  const result = await co.resume(goal.id);
  assert.equal(result.status, 'done');
  assert.equal(result.wiring, undefined);
  assert.equal(result.route, undefined);
  assert.equal(calls, 2);
});
test('direct host task receives normal checks and high risk approval', async t => {
  const states = new Map();
  let checks = 0, approvals = 0;
  const e = setup(t, direct, o => {o.tenants[0].teams[0].container = false;}, {
    host: {status(id) {const state = states.get(id); if (!state) throw Object.assign(Error(), {code: 'ENOENT'}); return state;}, stop() {},
      async run(task) {mkdirSync(join(task.folder!, 'src/one'), {recursive: true}); writeFileSync(join(task.folder!, 'src/one/out.ts'), 'host'); const state = {status: 'pass' as const, usage: {tokens: 1, usd: 0.01}}; states.set(task.id, state); return state;}},
    command: async () => {checks++; return true;},
    approve: async input => {approvals++; assert.equal(input.task.risk, 'high'); return {status: 'approved', by: 'top', reason: '확인'};},
  });
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.ok(checks >= 2);
  assert.equal(approvals, 1);
});

const planned = (id: string) => ({id: 'task:' + id, team: 'team:' + id, title: id, risk: 'high', difficulty: 'high',
  owns: ['src/' + id], after: [], agents: [{role: 'role:' + id, prompt: 'work'}]});
const plannedAnswer = (...ids: string[]) => ({summary: '계획', tasks: ids.map(planned), coverage: [{request: '목표', tasks: ids.map(id => 'task:' + id)}]});
for (const agent of ['copilot', 'opencode']) for (const route of ['direct', 'planned']) test(`review: ${agent} host ${route} accepts its default model`, async t => {
  const states = new Map();
  let runs = 0;
  const e = setup(t, route === 'direct' ? direct : undefined, o => {
    Object.assign(o.tenants[0].teams[0], {container: false}); o.tenants[0].teams[0].coordinator.agent = agent;
  }, {host: {status(id) {if (!states.has(id)) throw Object.assign(Error(), {code: 'ENOENT'}); return states.get(id);}, stop() {},
    async run(task) {runs++; assert.equal(task.agents[0]?.cli, agent); if (agent === 'copilot') assert.equal(task.agents[0]?.model, 'cli');
      mkdirSync(join(task.folder!, 'src/one'), {recursive: true}); writeFileSync(join(task.folder!, 'src/one/out.ts'), 'host');
      const state = {status: 'pass' as const, usage: {tokens: 1, usd: 0.01}}; states.set(task.id, state); return state;}},
    command: async () => true, ask: async (_who, _prompt, schema: any) => ({ok: true, value: schema.properties.tasks ? plannedAnswer('one') : {summary: '완료'}})});
  assert.equal((await e.co.start(goal)).status, 'done');
  assert.equal(runs, 1);
});
for (const known of [true, false]) test(`review: normal wiring keeps per-task limits with ${known ? 'known' : 'unknown'} coordinator usage`, async t => {
  let calls = 0;
  const e = setup(t, undefined, () => {}, {ask: async (_who, _prompt, schema: any) => {
    calls++; return {ok: true, value: schema.properties.tasks ? plannedAnswer('one', 'two') : {summary: '완료'},
      ...(known ? {usage: {input: 1, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 1, usd: 0.01}} : {})};
  }}, () => ({usage: {tokens: 4, usd: 0.01}}));
  const result = await e.co.start({...goal, limits: {tokens: 5}});
  assert.equal(result.status, 'done');
  assert.equal(calls, 2, 'planning and summary remain unchanged');
  assert.equal(result.summary, '완료');
  assert.equal(e.runs.length, 2);
});
test('review: unknown classification usage alone does not stop dispatch', async t => {
  const e = setup(t, classification(), () => {}, {classifier: () => classifier, ask: async () => ({ok: true, value: {branch: 'a', reason: 'easy'}})});
  const result = await e.co.start({...goal, limits: {tokens: 5}});
  assert.equal(result.status, 'done');
  assert.equal(result.route?.[0]?.branch, 'a');
  assert.equal(e.runs.length, 1);
});
test('review: normal wiring tolerates removal of an unrelated team', async t => {
  const e = setup(t, undefined, () => {}, {ask: async (_who, _prompt, schema: any) => ({ok: true, value: schema.properties.tasks ? plannedAnswer('one') : {summary: '완료'}})}, () => {
    e.org.tenants[0].teams.pop(); return {};
  });
  assert.equal((await e.co.start(goal)).status, 'done');
});
test('review: normal wiring replans with newly added teams', async t => {
  let plans = 0;
  const e = setup(t, undefined, () => {}, {ask: async (_who, prompt, schema: any) => {
    if (!schema.properties.tasks) return {ok: true, value: {summary: '완료'}};
    if (plans++) assert.match(prompt, /team:three/);
    return {ok: true, value: plans === 1 ? plannedAnswer('one') : plannedAnswer('one', 'three')};
  }}, task => {
    if (task.id !== 'task:patch_one') return {};
    e.org.tenants[0].teams.push(team('three'));
    writeFileSync(join(e.repo, 'data/org/org.json'), JSON.stringify(e.org));
    return {status: 'failed', reason: '실패'};
  });
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.ok(e.runs.some(r => r.task.team === 'team:three'));
});
test('review: team api passes prepareLocal to goal classification', async t => {
  const e = tempRepo(t);
  const prepareLocal = async (name: string) => ({name, context: 4096});
  let received: typeof prepareLocal | undefined;
  const teams = createTeamApi({repo: e.repo, runner: fakeRunner().runner as any, prepareLocal, goals: deps => {
    received = deps.prepareModel; return createGoalApi(deps);
  }});
  t.after(() => teams.close());
  assert.equal(received, prepareLocal);
  assert.deepEqual(await received!('tiny'), {name: 'tiny', context: 4096});
});
