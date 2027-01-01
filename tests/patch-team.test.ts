// Teams below a team (docs/specs/patch.md, 팀 아래의 팀): the rules, and the split on the real coordinator with fakes.
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {createCoordinator, type HostRunner} from '../backend/coordinator.js';
import {createGoalApi} from '../backend/goal-api.js';
import type {Ask} from '../backend/top-agent.js';
import {coordinatorTeams, reachableTeams, resolvePatch, reviewsOf, subTeams, validatePatch, type Patch} from '../shared/patch.mjs';
import type {Tenant} from '../shared/org.mjs';
import {fakeRunner, tempRepo, type Script} from './fakes/goal-repo.js';

type Deps = Parameters<typeof createCoordinator>[0];
const ids = ['lead', 'one', 'two', 'other'];
const team = (id: string, container = true) => ({id: 'team:' + id, name: id, owns: ['src/' + id], ...(container ? {} : {container: false}),
  coordinator: {id: 'role:' + id, kind: 'team-coordinator' as const, agent: 'claude' as const, model: 'claude-sonnet-5-6'}, members: []});
const tenant = (): Tenant => ({id: 'tenant:main', name: 'main', topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, teams: ids.map(id => team(id))});
const below = (...to: string[]) => to.map(id => ({from: 'team:lead', out: 'sub', to: 'team:' + id}));
const wiring = (): Patch => ({version: 1, modules: [], cables: below('one', 'two')});

// ---- Rules
test('teams below a team take work from it alone, and the coordinator does not see them', () => {
  assert.deepEqual(validatePatch(wiring(), tenant()), []);
  const resolved = resolvePatch(wiring(), tenant());
  assert.deepEqual(coordinatorTeams(resolved), ['team:lead', 'team:other']);
  assert.deepEqual(reachableTeams(resolved), ids.map(id => 'team:' + id));
  assert.deepEqual(subTeams(resolved, 'team:lead'), ['team:one', 'team:two']);
  assert.deepEqual(subTeams(resolved, 'team:one'), []);
  // Each team's result still goes its own way.
  assert.ok(ids.every(id => resolved.cables.some(c => c.from === 'team:' + id && c.out === undefined && c.to === 'merge')));
});
for (const [name, cables, words] of [
  ['itself', below('lead'), /자기 자신/],
  ['two teams above one', [...below('one'), {from: 'team:other', out: 'sub', to: 'team:one'}], /하나만/],
  ['two levels', [...below('one'), {from: 'team:one', out: 'sub', to: 'team:two'}], /한 단계/],
  ['a circle', [...below('one'), {from: 'team:one', out: 'sub', to: 'team:lead'}], /한 단계/],
  ['work from the coordinator', [...below('one'), {from: 'coordinator', to: 'team:one'}], /위 팀에서만/],
  ['work from the goal', [...below('one'), {from: 'goal', to: 'team:one'}], /위 팀에서만/],
  ['twice the same', below('one', 'one'), /하나만 남기세요/],
  ['not a team', [{from: 'team:lead', out: 'sub', to: 'merge'}], /팀에 연결/],
  ['an unknown team', [{from: 'team:lead', out: 'sub', to: 'team:gone'}], /있는 모듈이나 팀/],
  ['another jack', [{from: 'team:lead', out: 'down', to: 'team:one'}], /출력 잭/],
] as const) test('wiring refuses a team below: ' + name, () => {
  const errors = validatePatch({version: 1, modules: [], cables}, tenant());
  assert.ok(errors.some(e => words.test(e.message)), JSON.stringify(errors));
  assert.ok(resolvePatch({version: 1, modules: [], cables: [...cables]}, tenant()).errors);
});
test('the upper team needs a coordinator that answers without tools', () => {
  for (const change of [(t: any) => {delete t.coordinator;}, (t: any) => {t.coordinator.agent = 'codex';}, (t: any) => {t.coordinator.agent = 'copilot';}]) {
    const t = tenant(); change(t.teams[0]);
    assert.ok(validatePatch(wiring(), t).some(e => /위 팀에는/.test(e.message)));
  }
  for (const agent of ['antigravity', 'opencode'] as const) {
    const t = tenant(); t.teams[0]!.coordinator!.agent = agent;
    assert.deepEqual(validatePatch(wiring(), t), []);
  }
});
test('an upper team without a folder of its own can still be sent work directly', () => {
  const t = tenant(); t.teams[0]!.owns = [];
  assert.deepEqual(validatePatch({version: 1, modules: [], cables: [{from: 'goal', to: 'team:lead'}, ...below('one')]}, t), []);
});
test('a reviewer of a team below is compared with that team only, and reviews follow each team', () => {
  const t = tenant(); t.teams[0]!.coordinator!.model = 'claude-opus-5-5';
  const patch: Patch = {version: 1, modules: [{id: 'review:r', kind: 'review', name: '검토', agent: 'claude', model: 'claude-opus-5-5'}],
    cables: [...below('one'), {from: 'team:one', to: 'review:r'}, {from: 'review:r', out: 'back', to: 'maker', limit: 2}]};
  assert.deepEqual(validatePatch(patch, t), []);
  const resolved = resolvePatch(patch, t);
  assert.deepEqual(reviewsOf(resolved, 'team:one').map(r => [r.id, r.limit]), [['review:r', 2]]);
  assert.deepEqual(reviewsOf(resolved, 'team:lead'), []);
});
test('a branch named sub or back is a branch like any other', () => {
  const t = tenant();
  const patch: Patch = {version: 1, modules: [{id: 'classify:c', kind: 'classify', name: '분류',
    branches: [{id: 'sub', name: 'a', hint: ''}, {id: 'back', name: 'b', hint: ''}], by: {type: 'rule', rules: []}}],
    cables: [{from: 'goal', to: 'classify:c'}, {from: 'classify:c', out: 'sub', to: 'team:one'}, {from: 'classify:c', out: 'back', to: 'team:two'}]};
  assert.deepEqual(validatePatch(patch, t), []);
  const resolved = resolvePatch(patch, t);
  assert.ok(reachableTeams(resolved).includes('team:two'));
  assert.deepEqual(coordinatorTeams(resolved), ids.map(id => 'team:' + id));
});

// ---- The run
const goal = {id: 'goal:team', tenant: 'tenant:main', text: '두 기능을 만들어 주세요', check: ['npm', 'test']};
const part = (id: string, to: string, owns: string[] = ['src/' + to], after: string[] = [], risk = 'low') =>
  ({id: 'task:' + id, team: 'team:' + to, title: id, risk, difficulty: 'low', owns, after, agents: [{role: 'role:' + to, prompt: id + ' 작업'}]});
const answer = (...tasks: ReturnType<typeof part>[]) => ({summary: '계획', tasks, coverage: [{request: '요구', tasks: tasks.map(t => t.id)}]});
const top = () => answer(part('a', 'lead', ['src/one', 'src/two']), part('b', 'other', ['src/other'], ['task:a']));
const halves = () => answer(part('x', 'one'), part('y', 'two'));
type Reply = unknown | (() => Promise<unknown>);
type Setup = {splits?: Reply[]; plans?: Reply[]; script?: Script; deps?: Partial<Deps>; patch?: unknown; change?: (org: any) => void};
function setup(t: TestContext, {splits = [halves()], plans = [top()], script, deps = {}, patch = wiring(), change = () => {}}: Setup = {}) {
  const env = tempRepo(t, Object.fromEntries(ids.map(id => [`src/${id}/a.ts`, 'a\n'])));
  const fake = fakeRunner(script, undefined, task => Object.fromEntries(task.owns.map(own => [own + '/out.ts', task.id + '\n'])));
  const org: any = {version: 1, tenants: [{...tenant(), ...(patch ? {patch} : {})}]};
  change(org);
  mkdirSync(join(env.repo, 'data/org'), {recursive: true});
  writeFileSync(join(env.repo, 'data/org/org.json'), JSON.stringify(org));
  const prompts: {plan: string[]; split: string[]; who: Parameters<Ask>[0][]} = {plan: [], split: [], who: []};
  const approvals: {team: string; risk: string}[] = [];
  const ask: Ask = async (who, prompt, schema: any) => {
    if (!schema.properties.tasks) return {ok: true, value: {summary: '완료'}};
    const splitting = prompt.startsWith('당신은 아래 팀을 둔');
    const list = splitting ? splits : plans;
    prompts[splitting ? 'split' : 'plan'].push(prompt);
    if (splitting) prompts.who.push(who);
    const next = list.shift();
    const value = typeof next === 'function' ? await next() : next;
    return value ? {ok: true, value: structuredClone(value)} : {ok: false, reason: '준비한 답이 없습니다.'};
  };
  const make = () => createCoordinator({repo: env.repo, landing: env.landing, runner: fake.runner, readOrg: async () => ({org}), ask,
    approve: async input => {approvals.push({team: input.task.team, risk: input.task.risk}); return {status: 'approved', by: 'top', reason: '확인'};}, ...deps});
  const saved = () => JSON.parse(readFileSync(join(env.repo, 'data/goals/team.json'), 'utf8'));
  return {...env, ...fake, org, ask, prompts, approvals, make, co: make(), saved};
}
const latch = () => {
  let open!: () => void, reach!: () => void;
  const reached = new Promise<void>(r => {reach = r;}), opened = new Promise<void>(r => {open = r;});
  return {reached, reach, opened, open};
};
// Parts of two teams run side by side, so the first two may start either way round.
const order = (runs: {task: {title?: string}}[]) => {
  const titles = runs.map(r => r.task.title!);
  return [...titles.slice(0, 2).sort(), ...titles.slice(2)];
};

test('the upper team splits its task, the parts run, and what waited for the task waits for them all', async t => {
  const e = setup(t);
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  // The top coordinator sees the upper team with all the folders, and no team below it.
  assert.match(e.prompts.plan[0]!, /"id":"team:lead"[^}]*"owns":\["src\/lead","src\/one","src\/two"\]/);
  assert.doesNotMatch(e.prompts.plan[0]!, /team:one|team:two/);
  assert.equal(e.prompts.split.length, 1);
  assert.equal(e.prompts.who[0]!.role, 'role:lead');
  assert.match(e.prompts.split[0]!, /받은 과제[^]*"owns":\["src\/one","src\/two"\][^]*a 작업/);
  assert.match(e.prompts.split[0]!, /team:lead[^]*team:one[^]*team:two/);
  assert.doesNotMatch(e.prompts.split[0]!, /"id":"team:other"/);
  assert.deepEqual(order(e.runs), ['x', 'y', 'b'], 'the parts first, then what waited for the task');
  assert.deepEqual(e.runs.map(r => r.task.team).sort(), ['team:one', 'team:other', 'team:two']);
  const [a, x, y, b] = result.tasks;
  assert.deepEqual([a!.title, x!.title, y!.title, b!.title], ['a', 'x', 'y', 'b']);
  assert.deepEqual([a!.status, a!.parts], ['replaced', [x!.id, y!.id]]);
  assert.deepEqual([x!.parent, y!.parent], [a!.id, a!.id]);
  assert.deepEqual(b!.after, [x!.id, y!.id]);
  assert.deepEqual(e.approvals.map(a => a.team).sort(), ['team:one', 'team:other', 'team:two']);
  assert.equal(e.applied.length, 3);
});

for (const [name, bad, words] of [
  ['folders outside the task', answer(part('x', 'lead', ['src/lead'])), /담당 범위\(src\/one, src\/two\) 밖/],
  ['folders outside the team', answer(part('x', 'one', ['src/two'])), /담당 경로/],
  ['a team that is not below', answer(part('x', 'other', ['src/other'])), /테넌트에 속한 팀이 아닙니다/],
  ['the data folder', answer(part('x', 'one', ['src/one', 'data/x'])), /담당/],
  ['a dropped request', {...halves(), coverage: []}, /coverage/],
  ['a question', {question: '어떻게 할까요?', tasks: []}, /question/],
] as const) test('a split is refused: ' + name, async t => {
  const e = setup(t, {splits: [bad, halves()]});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.prompts.split.length, 2);
  assert.match(e.prompts.split[1]!, /직전 답의 오류/);
  assert.match(e.prompts.split[1]!, words);
  assert.deepEqual(order(e.runs), ['x', 'y', 'b']);
});
test('two refused splits fail the task, and nothing of them runs', async t => {
  const bad = answer(part('x', 'lead', ['src/lead']));
  const e = setup(t, {splits: [bad, bad]});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'failed');
  assert.equal(e.prompts.split.length, 2);
  assert.equal(e.runs.length, 0);
  assert.match(result.tasks[0]!.reason!, /두 번 나누지 못했습니다/);
  assert.equal(result.tasks[1]!.status, 'blocked');
});
test('a failed part is replanned by the top coordinator, which hears of the upper team only', async t => {
  const again = answer(part('c', 'lead', ['src/two']), part('d', 'other', ['src/other'], ['task:c']));
  const e = setup(t, {plans: [top(), again], splits: [halves(), answer(part('z', 'two'))],
    script: task => task.title === 'y' ? {status: 'failed', reason: '실패'} : {}});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.match(e.prompts.plan[1]!, /대신할 과제[^]*"title":"y","team":"team:lead"/);
  assert.doesNotMatch(e.prompts.plan[1]!, /team:two/);
  assert.equal(e.prompts.split.length, 2);
  assert.deepEqual(order(e.runs), ['x', 'y', 'z', 'd']);
});

test('the app closing after the split runs the saved parts and never splits twice', async t => {
  const first = latch();
  let calls = 0;
  // One part after the other, so that nothing else of the closed app is still running.
  const e = setup(t, {splits: [answer(part('x', 'one'), part('y', 'two', ['src/two'], ['task:x']))], script: async () => {
    if (++calls !== 1) return {};
    first.reach();
    return new Promise<never>(() => {});
  }});
  void e.co.start(goal);
  await first.reached;
  const result = await e.make().resume(goal.id);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.prompts.split.length, 1);
  assert.equal(result.tasks.length, 4);
});
test('the app closing during the split keeps its two attempts', async t => {
  const call = latch();
  const e = setup(t, {splits: [async () => {call.reach(); return new Promise<never>(() => {});}, halves()]});
  void e.co.start(goal);
  await call.reached;
  assert.equal(e.saved().rows[0].splitTries, 1);
  const result = await e.make().resume(goal.id);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.prompts.split.length, 2);
  assert.equal(result.tasks.length, 4);
});
test('a stop during the split saves no part, and resuming splits', async t => {
  const call = latch();
  const e = setup(t, {splits: [async () => {call.reach(); await call.opened; return halves();}, halves()]});
  const pending = e.co.start(goal);
  await call.reached;
  e.co.stop(goal.id); call.open();
  assert.equal((await pending).status, 'stopped');
  assert.equal(e.saved().rows.length, 2);
  const result = await e.co.resume(goal.id);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(result.tasks.length, 4);
});
test('the goal limit stops the split', async t => {
  const e = setup(t, {deps: {ask: async (_who, prompt, schema: any) => {
    assert.ok(!prompt.startsWith('당신은 아래 팀을 둔'), 'no split past the limit');
    return {ok: true, value: schema.properties.tasks ? top() : {summary: '완료'}, usage: {input: 10, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 10, usd: 0.01}};
  }}});
  const result = await e.co.start({...goal, limits: {usd: 0.005}});
  assert.equal(result.status, 'stopped');
  assert.match(result.reason!, /한도/);
  assert.equal(e.runs.length, 0);
});
test('a part keeps at least the risk of its task', async t => {
  const e = setup(t, {plans: [answer(part('a', 'lead', ['src/one'], [], 'high'))], splits: [answer(part('x', 'one', ['src/one'], [], 'low'))]});
  assert.equal((await e.co.start(goal)).status, 'done');
  assert.deepEqual(e.approvals, [{team: 'team:one', risk: 'high'}]);
});
test('parts of one team run one after another, as their own order says', async t => {
  const e = setup(t, {splits: [answer(part('second', 'one', ['src/one'], ['task:first']), part('first', 'one', ['src/one']))]});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.deepEqual(order(e.runs), ['first', 'second', 'b']);
});

test('a direct task to an upper team has all the folders, is split, and its parts on this PC are still asked about', async t => {
  const states = new Map<string, any>(), ran: string[] = [];
  const host: HostRunner = {stop() {}, status(id) {if (!states.has(id)) throw Object.assign(Error(), {code: 'ENOENT'}); return states.get(id);},
    async run(task) {
      ran.push(task.owns.join());
      mkdirSync(join(task.folder!, task.owns[0]!), {recursive: true});
      writeFileSync(join(task.folder!, task.owns[0]!, 'out.ts'), 'host\n');
      const state = {status: 'pass' as const, usage: {tokens: 1, usd: 0.01}}; states.set(task.id, state); return state;
    }};
  const e = setup(t, {patch: {version: 1, modules: [], cables: [{from: 'goal', to: 'team:lead'}, ...below('one', 'two')]},
    change: org => {for (const team of org.tenants[0].teams) team.container = false;}, deps: {host, command: async () => true}});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(e.prompts.plan.length, 0, 'no top plan');
  assert.match(e.prompts.split[0]!, /"owns":\["src\/lead","src\/one","src\/two"\]/);
  assert.deepEqual(ran.sort(), ['src/one', 'src/two']);
  assert.deepEqual(e.approvals.sort((a, b) => a.team.localeCompare(b.team)), [{team: 'team:one', risk: 'high'}, {team: 'team:two', risk: 'high'}]);
});

test('a goal without teams below another is as before', async t => {
  const e = setup(t, {patch: null, plans: [answer(part('a', 'lead'))]});
  const result = await e.co.start(goal);
  assert.equal(result.status, 'done');
  assert.equal(e.prompts.split.length, 0);
  assert.deepEqual(['parent', 'parts', 'reviews'].filter(key => key in result.tasks[0]!), []);
});

test('the goal API shows the split task with the state of its parts', async t => {
  async function call(api: ReturnType<typeof createGoalApi>, method: string, path: string, body?: unknown): Promise<any> {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as IncomingMessage;
    req.method = method;
    req.headers = {'x-agent-world-token': '', host: 'test.local', origin: 'http://test.local', 'content-type': 'application/json'};
    let value = '';
    await api.request(req, {writeHead() {}, end(text: string) {value = text;}} as unknown as ServerResponse, path, '');
    return JSON.parse(value);
  }
  const e = setup(t);
  const api = createGoalApi({repo: e.repo, landing: e.landing, runner: () => ({...e.runner, changes: (id: string) => {
    const files = e.patches.get(id)!.rows.map(row => row[0]);
    return {hash: e.states.get(id)!.hash, files, diff: files.map(file => `diff --git a/${file} b/${file}\n+x`).join('\n')};
  }}) as any,
    ask: async (who, prompt, schema: any) => schema.properties.decision ? {ok: true, value: {decision: 'approve', reason: '확인'}} : e.ask(who, prompt, schema)});
  t.after(() => api.close());
  const {id} = await call(api, 'POST', '/api/goals', {tenant: goal.tenant, text: goal.text, check: goal.check});
  let view: any;
  do {await new Promise(r => setTimeout(r, 200)); view = await call(api, 'GET', '/api/goals/' + id);}
  while (['planning', 'running', 'queued', 'landing', 'waiting'].includes(view.status));
  assert.equal(view.status, 'done', JSON.stringify(view.tasks.map((t: any) => [t.title, t.status, t.reason])));
  const [a, x, y] = view.tasks;
  assert.deepEqual(a.parts, [x.id, y.id]);
  assert.deepEqual([x.parent, y.parent], [a.id, a.id]);
  assert.deepEqual(a.agents, []);
  // The split task says what its parts say, never "failed" for having been replaced.
  assert.deepEqual([a.status, x.status, y.status], ['applied', 'applied', 'applied']);
});
