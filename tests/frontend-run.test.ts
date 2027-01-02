// Work screen logic against the fake server's goals.
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AGENT_STATUSES, TASK_STATUSES, type GoalView, type TaskView} from '../shared/app-api.js';
import {createClient} from '../frontend/core/client.js';
import {agentKind, attention, canChangeModel, canDecide, canUseCliCommands, commandOrderState, defaultNode, flowWiring, graph, isActive, isQueued, isShortResult, mapTeams, orderState, ordersFor, roleNames,
  working} from '../frontend/run/logic.js';
import {parseMarkdown} from '../frontend/run/markdown.js';
import {words} from '../frontend/run/words.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

async function load(t: TestContext, scenario: Scenario) {
  const fake = await startFakeApi({scenario});
  t.after(() => fake.close());
  const api = createClient({base: fake.url, headers: {origin: fake.url}}), params = {id: FAKE_PROJECT};
  return {goals: (await api.call('GET /api/projects/:id/goals', {params})).goals,
    org: (await api.call('GET /api/projects/:id/org', {params})).org};
}

test('the graph shows the teams that have tasks, with finished ones apart', async t => {
  const {goals, org} = await load(t, 'working'), view = graph(goals.find(g => g.id === 'goal:g-run')!, org);
  assert.deepEqual(view.top, {id: 'role:top', agent: 'claude'});
  assert.deepEqual(view.teams.map(x => [x.id, x.container, x.coordinator]), [['team:web', true, 'role:web-lead'], ['team:docs', false, null]]);
  assert.deepEqual(view.teams[0]!.open.map(x => x.id), ['task:api', 'task:style', 'task:audit']);
  const done = graph(goals.find(g => g.id === 'goal:g-done')!, org);
  assert.deepEqual(done.teams.map(x => [x.open.length, x.done.length]), [[0, 1], [0, 1]]);
  assert.deepEqual(graph(goals.find(g => g.id === 'goal:g-plan')!, org).teams, []);
});

test('the graph still draws when the team was removed or the settings cannot be read', async t => {
  const {goals} = await load(t, 'large'), goal = goals.find(g => g.id === 'goal:g-a')!;
  const view = graph(goal, null);
  assert.deepEqual(view.top, {id: null, agent: null});
  assert.deepEqual(view.teams.map(x => [x.id, x.name, x.container]), [['team:app', 'app', true], ['team:server', 'server', true], ['team:data', 'data', true]]);
});

test('an order the server keeps for later is queued while the work goes on, not failed', () => {
  const server = readFileSync(new URL('../backend/coordinator.ts', import.meta.url), 'utf8');
  for (const reason of ['다음 차례에 전달합니다.', '다음에 부를 때 전달합니다.']) {
    assert.ok(server.includes(`'${reason}'`), 'the screen matches the server sentence: ' + reason);
    assert.equal(isQueued(reason), true);
    assert.equal(orderState({delivered: false, reason}, 'running'), 'queued');
    // Once the work has ended there is no next turn.
    for (const ended of ['done', 'unchecked', 'failed'] as const) assert.equal(orderState({delivered: false, reason}, ended), 'undelivered');
    // A stopped or paused work hands it over when it is resumed.
    assert.equal(orderState({delivered: false, reason}, 'stopped'), 'held');
  }
  assert.equal(orderState({delivered: false, reason: '지금 실행 중이 아닙니다.'}, 'stopped'), 'undelivered');
  assert.equal(orderState({delivered: true, reason: null}, 'stopped'), 'delivered');
  assert.match(words.ko.onResume, /이어가면/);
  assert.match(words.en.onResume, /resume/);
  assert.equal(orderState({delivered: false, reason: '지금 실행 중이 아닙니다.'}, 'running'), 'undelivered');
  assert.equal(orderState({delivered: true, reason: null}, 'done'), 'delivered');
  assert.equal(isQueued(null), false);
});

test('orders to one role are gathered from every task and the goal, oldest first', () => {
  const order = (role: string, at: string, text: string) => ({role, text, at, delivered: true, reason: null});
  const goal = {orders: [order('role:a', '2026-01-03', 'c')], tasks: [
    {orders: [order('role:a', '2026-01-02', 'b'), order('role:b', '2026-01-01', 'x')]},
    {orders: [order('role:a', '2026-01-01', 'a')]},
  ]} as unknown as GoalView;
  assert.deepEqual(ordersFor(goal, 'role:a').map(o => o.text), ['a', 'b', 'c']);
});

test('only an applied task is green, also for a finished agent', () => {
  for (const task of TASK_STATUSES) for (const agent of AGENT_STATUSES)
    assert.equal(agentKind(agent, task) === 'done', agent === 'done' && task === 'applied', `${agent} ${task}`);
  assert.equal(agentKind('failed', 'failed'), 'fail');
  assert.equal(agentKind('done', 'unchecked'), 'wait');
  assert.equal(agentKind('working', 'running'), 'work');
});

test('actions are offered only where they apply', () => {
  assert.deepEqual(TASK_STATUSES.filter(canChangeModel), ['running', 'waiting', 'paused']);
  assert.ok(isActive('needs-user') && !isActive('stopped') && !isActive('unchecked'));
  const task = {container: true, status: 'needs-user', hash: 'h1'} as TaskView;
  assert.ok(canDecide(task, {hash: 'h1'}));
  assert.ok(!canDecide(task, {hash: 'h0'}), 'the shown result must be the waiting one');
  assert.ok(!canDecide(task, undefined));
  assert.ok(!canDecide({...task, status: 'running'} as TaskView, {hash: 'h1'}));
  assert.ok(!canDecide({...task, container: false, approval: null} as TaskView, {hash: 'h1'}), 'host teams have no approval');
  assert.ok(canDecide({...task,container:false,approval:{status:'needs-user',level:'human',by:'program',reason:'확인'}} as TaskView,{hash:'h1'}));
});

test('stored names are found by role id, for the top coordinator too', async t => {
  const {org} = await load(t, 'working'), tenant = org!.tenants[0]!;
  assert.equal(roleNames(org).size, 0);
  tenant.topCoordinator.name = '총괄';
  tenant.teams[0]!.coordinator!.name = 'Lead';
  tenant.teams[1]!.members[0]!.name = '정리 담당';
  assert.deepEqual([...roleNames(org)], [['role:top', '총괄'], ['role:web-lead', 'Lead'], ['role:docs-1', '정리 담당']]);
  assert.equal(roleNames(null).size, 0);
});

const done = (id: string, team: string, status: TaskView['status'], more: Partial<TaskView> = {}) =>
  ({id, team, status, title: id, agents: [], startedAt: null, endedAt: null, ...more}) as TaskView;
const of = (tasks: TaskView[], more: Partial<GoalView> = {}) => ({tasks, ...more}) as GoalView;

test('the box chosen at first: the working team, then the one that needs the user, then the last one', () => {
  const order = ['team:a', 'team:b', 'team:c'];
  assert.equal(defaultNode(of([done('1', 'team:a', 'needs-user'), done('2', 'team:b', 'running')]), order), 'team:b');
  assert.equal(defaultNode(of([done('1', 'team:a', 'running'), done('2', 'team:b', 'running')]), order), 'team:a');
  assert.equal(defaultNode(of([done('1', 'team:a', 'applied'), done('2', 'team:c', 'needs-user'), done('3', 'team:b', 'failed')]), order), 'team:c');
  assert.equal(defaultNode(of([done('1', 'team:a', 'applied', {endedAt: '2026-01-02T00:00:00.000Z'}), done('2', 'team:c', 'applied', {endedAt: '2026-01-01T00:00:00.000Z'})]), order), 'team:a');
  assert.equal(defaultNode(of([done('1', 'team:b', 'pending'), done('2', 'team:a', 'pending')]), order), 'team:b');
  // A split task runs nothing itself: its parts say who works.
  assert.equal(defaultNode(of([done('1', 'team:a', 'running', {parts: ['2']}), done('2', 'team:c', 'running', {parent: '1'})]), order), 'team:c');
  assert.equal(defaultNode(of([]), order), 'coordinator');
});

test('teal is only for tasks that run and agents that work now', () => {
  const agent = (role: string, status: 'working' | 'idle') => ({role, cli: 'claude' as const, model: 'm', status, doing: null});
  assert.deepEqual(working(of([done('1', 'team:a', 'running', {agents: [agent('role:1', 'working'), agent('role:2', 'idle')]}),
    done('2', 'team:b', 'waiting'), done('3', 'team:c', 'running', {parts: ['4']})])),
  {teams: new Set(['team:a']), agents: new Set(['role:1'])});
});

test('a team asks for attention with its most urgent task', () => {
  const tasks = (...status: TaskView['status'][]) => status.map((s, i) => done(String(i), 'team:a', s));
  assert.equal(attention(tasks('waiting', 'failed', 'needs-user')), 'needs-user');
  assert.equal(attention(tasks('stopped', 'blocked', 'running')), 'blocked');
  assert.equal(attention(tasks('running', 'applied', 'pending', 'checked')), null);
  assert.equal(attention([done('1', 'team:a', 'failed', {parts: ['2']})]), null);
});

test('the map takes the wiring the goal saved; an old goal gets the default one over the teams of now', async t => {
  const {goals, org} = await load(t, 'working'), goal = goals.find(g => g.id === 'goal:g-run')!;
  assert.deepEqual(flowWiring(goal), {modules: [], cables: []});
  assert.deepEqual(flowWiring({...goal, wiring: {version: 1, modules: [], teams: ['team:web'], cables: [{from: 'goal', to: 'coordinator', normal: true}]}}),
    {modules: [], cables: [{from: 'goal', to: 'coordinator'}]});
  const teams = mapTeams(goal, org, id => id.slice(5));
  assert.deepEqual(teams.map(x => [x.key, x.name, x.container, x.coordinator, x.agents.map(a => a.key)]),
    [['team:web', 'web', true, 'role:web-lead', ['role:web-lead', 'role:web-1']], ['team:docs', 'docs', false, null, ['role:docs-1']]]);
  assert.deepEqual(teams[0]!.agents.map(a => a.coord), [true, false]);
  // Without the settings, or for a team that is gone, the tasks say who was there.
  const lost = mapTeams(goal, null, id => id.slice(5));
  assert.deepEqual(lost.map(x => [x.key, x.name, x.agents.map(a => a.key)]),
    [['team:web', 'web', ['role:web-lead', 'role:web-1']], ['team:docs', 'docs', ['role:docs-1']]]);
  // The saved wiring's teams are all shown, also one without a task.
  const saved = mapTeams({...goal, tasks: [], wiring: {version: 1, modules: [], cables: [], teams: ['team:docs', 'team:web']}}, org, id => id);
  assert.deepEqual(saved.map(x => x.key), ['team:docs', 'team:web']);
});

test('CLI commands allow container Claude coordinators and preserve host reviewer exclusions', () => {
  const hostRun = {container: false, status: 'running' as const};
  assert.equal(canUseCliCommands(hostRun, {role: 'role:docs-1', cli: 'claude'}, null), true);
  assert.equal(canUseCliCommands(hostRun, {role: 'role:docs-1', cli: 'claude'}, 'role:docs-lead'), true);
  assert.equal(canUseCliCommands(hostRun, {role: 'role:docs-lead', cli: 'claude'}, 'role:docs-lead'), false, 'coordinator excluded');
  assert.equal(canUseCliCommands({container: true, status: 'running'}, {role: 'role:web-1', cli: 'claude'}, null), true);
  assert.equal(canUseCliCommands({container:true,status:'running'},{role:'role:lead',cli:'claude'},'role:lead'),true);
  assert.equal(canUseCliCommands(hostRun, {role: 'role:docs-1', cli: 'codex'}, null), false, 'non-claude excluded');
  for (const status of TASK_STATUSES.filter(s => s !== 'running'))
    assert.equal(canUseCliCommands({container: false, status}, {role: 'role:docs-1', cli: 'claude'}, null), false, status);
});

test('command order states distinguish queued, running, done, failed, and ended-without-result', () => {
  assert.equal(commandOrderState({delivered: false, reason: '다음 차례에 전달합니다.'}, 'running'), 'queued');
  assert.equal(commandOrderState({delivered: true, reason: null}, 'running'), 'running');
  assert.equal(commandOrderState({delivered: true, reason: null, result: {ok: true, text: 'ok'}}, 'running'), 'done');
  assert.equal(commandOrderState({delivered: true, reason: null, result: {ok: true, text: 'ok'}}, 'done'), 'done');
  assert.equal(commandOrderState({delivered: true, reason: null, result: {ok: false, text: '실패 이유'}}, 'running'), 'failed');
  assert.equal(commandOrderState({delivered: false, reason: null, result: {ok: false, text: '작업이 멈춰 실행하지 않았습니다.'}}, 'stopped'), 'failed');
  assert.equal(commandOrderState({delivered: false, reason: '지금 실행할 수 없습니다.'}, 'running'), 'failed');
  for (const ended of ['done', 'stopped', 'failed', 'unchecked'] as const) {
    assert.equal(commandOrderState({delivered: true, reason: null}, ended), 'not-run', `delivered without result on ${ended}`);
    assert.equal(commandOrderState({delivered: false, reason: '다음 차례에 전달합니다.'}, ended), 'not-run', `queued without result on ${ended}`);
  }
  assert.equal(isShortResult('one\ntwo\nthree'), true);
  assert.equal(isShortResult('one\r\ntwo\r\nthree\r\n'), true);
  assert.equal(isShortResult('one\ntwo\nthree\nfour'), false);
});

test('markdown parser handles /context tables, headings, code fences, lists, and leaves raw HTML inert', () => {
  const sample = [
    '## Context Usage',
    '',
    '**Model:** claude-sonnet-4-6',
    '',
    '| Category | Tokens | Percentage |',
    '| --- | ---: | ---: |',
    '| System prompt | 3.2k | 1.6% |',
    '| Messages | 18.4k | 9.2% |',
    '',
    '- item one',
    '- <script>alert(1)</script>',
    '',
    '```',
    '<b>raw</b>',
    '```',
  ].join('\n');
  const blocks = parseMarkdown(sample);
  assert.deepEqual(blocks.map(b => b.kind), ['heading', 'text', 'table', 'list', 'code']);
  assert.deepEqual(blocks[2], {kind: 'table', headers: ['Category', 'Tokens', 'Percentage'],
    rows: [['System prompt', '3.2k', '1.6%'], ['Messages', '18.4k', '9.2%']]});
  assert.deepEqual(blocks[3], {kind: 'list', items: ['item one', '<script>alert(1)</script>']});
  assert.deepEqual(blocks[4], {kind: 'code', text: '<b>raw</b>'});
});
