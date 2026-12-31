// Work graph logic against the fake server's goals.
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AGENT_STATUSES, TASK_STATUSES, type GoalView, type TaskView} from '../shared/app-api.js';
import {createClient} from '../frontend/core/client.js';
import {agentKind, canChangeModel, canDecide, graph, isActive, isQueued, orderState, ordersFor, roleNames} from '../frontend/run/logic.js';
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
