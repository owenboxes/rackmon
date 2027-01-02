import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {AGENT_STATUSES, API_ROUTES, ERROR_CODES, GOAL_STATUSES, TASK_STATUSES, apiPath, goalSucceeded, matchRoute, taskSucceeded, teamSummary,
  usesContainer, type ApiRequest, type ApiResponse, type ApiRoute, type AppOrg, type AppTeam, type GoalView, type Roi,
  type TokenItem, type UsageSource, type WorkplaceMessage} from '../shared/app-api.js';
import {FAKE_PROJECT, SCENARIOS, checkOrg, startFakeApi, type Scenario} from './fakes/app-api.js';
import type {summarizeRuns} from '../backend/run-records.js';
import type {UsageLimits} from '../backend/usage-limits.js';
import type {TokenTotals} from '../backend/token-totals.js';
import type {SupervisorTokenItem} from '../backend/supervisor-feed.js';
import type {Onboarding} from '../backend/onboarding.js';
import type {AuthResult} from '../shared/onboarding.js';

// Typecheck fails if the declared usage answer drifts from what the server computes today.
export const roiMatches = (summary: ReturnType<typeof summarizeRuns>): Omit<Roi, 'partial' | 'coordinator' | 'skipped'> => summary;

export const usageMatches = (source: ReturnType<UsageLimits['snapshot']>[string]): UsageSource => source;
export const tokensMatch = (item: ReturnType<TokenTotals['snapshot']>['items'][number] | SupervisorTokenItem): TokenItem => item;
export const authMatches = (result: Awaited<ReturnType<Onboarding['auth']>>): AuthResult => result;

const id = FAKE_PROJECT;
type Params<K extends ApiRoute> = Parameters<typeof apiPath<K>> extends [K, ...infer R] ? R[0] : never;
type Sent = {params?: Record<string, string>; body?: unknown; headers?: Record<string, string>; query?: string};

async function open(t: TestContext, scenario: Scenario, options: {replyMs?: number; staticRoot?: string} = {}) {
  const fake = await startFakeApi({scenario, replyMs: 10, ...options});
  t.after(() => fake.close());
  const auth = {'x-agent-world-token': fake.token, origin: fake.url};
  const raw = async (route: ApiRoute, {params = {}, body, headers = auth, query = ''}: Sent = {}) => {
    const {method, path} = apiPath(route, params as never);
    const response = await fetch(fake.url + path + query, {method, headers: {...headers, ...(method === 'GET' ? {} : {'content-type': 'application/json'})},
      ...(method === 'GET' ? {} : {body: JSON.stringify(body ?? {})})});
    return {status: response.status, value: await response.json() as any};
  };
  const call = async <K extends ApiRoute>(route: K, params?: Params<K>, body?: ApiRequest<K>): Promise<ApiResponse<K>> => {
    const {status, value} = await raw(route, {params: params as Record<string, string>, body});
    assert.ok(status < 300, `${route} ${status} ${value.error}`);
    return value;
  };
  const refused = async (status: number, code: string | undefined, route: ApiRoute, sent: Sent = {}) => {
    const reply = await raw(route, sent);
    assert.equal(reply.status, status, `${route} ${reply.value.error}`);
    assert.equal(reply.value.code, code);
    assert.match(reply.value.error, /[가-힣]/);
  };
  const events = async () => {
    const abort = new AbortController(), seen: any[] = [];
    t.after(() => abort.abort());
    const response = await fetch(fake.url + '/api/events', {signal: abort.signal});
    const reader = response.body!.getReader();
    void (async () => {
      let text = '';
      for (;;) {
        const {done, value} = await reader.read();
        if (done) return;
        text += new TextDecoder().decode(value);
        const frames = text.split('\n\n');
        text = frames.pop()!;
        for (const frame of frames) if (frame.startsWith('event: app\n')) seen.push(JSON.parse(frame.split('data: ')[1]!));
      }
    })().catch(() => {});
    return async (wanted: Record<string, unknown>) => {
      for (let i = 0; i < 200; i++) {
        if (seen.some(event => Object.entries(wanted).every(([k, v]) => event[k] === v))) return;
        await delay(5);
      }
      assert.fail('event not received: ' + JSON.stringify(wanted));
    };
  };
  const goals = async () => (await call('GET /api/projects/:id/goals', {id})).goals;
  const goal = async (name: string) => (await call('GET /api/projects/:id/goals/:goal', {id, goal: 'goal:g-' + name}));
  return {fake, auth, raw, call, refused, events, goals, goal};
}

test('the contract stays browser-safe and its helpers agree with the route map', async () => {
  const source = await readFile(new URL('../shared/app-api.ts', import.meta.url), 'utf8');
  const imports = source.split('\n').filter(line => line.startsWith('import'));
  assert.ok(imports.length && imports.every(line => line.startsWith('import type ') && !/node:|backend/.test(line)), imports.join('\n'));
  for (const route of API_ROUTES) {
    const params = Object.fromEntries([...route.matchAll(/:([a-z]+)/g)].map(m => [m[1]!, 'goal:a/b']));
    const {method, path} = apiPath(route, params as never);
    assert.deepEqual(matchRoute(method, path), {route, params}, route);
  }
  assert.deepEqual(matchRoute('DELETE', '/api/projects'), {allowed: ['GET', 'POST']});
  assert.equal(matchRoute('GET', '/api/nothing'), null);
  assert.equal(matchRoute('GET', '/api/projects/%E0%A4%A/org'), null);
  assert.equal(new Set(ERROR_CODES).size, ERROR_CODES.length);
  assert.deepEqual(GOAL_STATUSES.filter(goalSucceeded), ['done']);
  assert.deepEqual(TASK_STATUSES.filter(taskSucceeded), ['applied']);
  assert.ok(usesContainer({}) && !usesContainer({container: false}));
  assert.deepEqual(teamSummary(null), {teams: 0, agents: 0, containerTeams: 0});
});

test('every scenario answers, keeps valid teams and never shows failure as success', async t => {
  const goalStates = new Set<string>(), taskStates = new Set<string>(), agentStates = new Set<string>();
  for (const scenario of SCENARIOS) await t.test(scenario, async t => {
    const {call, goals} = await open(t, scenario);
    const {projects} = await call('GET /api/projects');
    assert.equal((await call('GET /api/bootstrap')).workplace, true);
    const snapshot = await call('GET /api/workplace');
    assert.equal(snapshot.providers.length, 3);
    if (scenario === 'empty') {
      assert.deepEqual(projects, []);
      assert.deepEqual((await call('GET /api/workplace/conversations')).items, []);
      assert.equal(snapshot.providers.find(p => p.id === 'antigravity')!.available, false);
      assert.deepEqual(await call('GET /api/workplace/onboarding'), {ok: true, state: null, gate: true});
      assert.equal((await call('GET /api/workplace/usage-limits')).codex.status, 'unavailable');
      return;
    }
    const {org} = await call('GET /api/projects/:id/org', {id});
    assert.deepEqual(checkOrg(org), []);
    const list = await goals(), teams = org!.tenants[0]!.teams;
    for (const g of list) {
      goalStates.add(g.status);
      if (g.status === 'done') assert.ok(g.tasks.every(x => x.status === 'applied'), g.id);
      for (const x of g.tasks) {
        taskStates.add(x.status);
        for (const a of x.agents) {
          agentStates.add(a.status);
          assert.equal(a.doing !== null, a.status === 'working', x.id);
          assert.ok(x.status === 'running' || a.status !== 'working', x.id);
        }
        assert.equal(x.container, usesContainer(teams.find(team => team.id === x.team)!), x.id);
        if (!x.container) assert.equal(x.approval, null);
        const changes = await call('GET /api/projects/:id/goals/:goal/tasks/:task/changes', {id, goal: g.id, task: x.id});
        assert.equal(changes.hash, x.hash);
        assert.equal(changes.files.length > 0, x.hash !== null);
      }
    }
    if (scenario === 'large') {
      assert.deepEqual([teams.length, projects[0]!.team.agents, list.length], [4, 16, 6]);
      assert.equal((await call('GET /api/projects/:id/goals/:goal/tasks/:task/changes', {id, goal: 'goal:g-e', task: 'task:e1'})).truncated, true);
    }
    if (scenario === 'failed') assert.ok(list.every(g => g.status === 'failed'));
    if (scenario === 'limit-paused') assert.ok(list.every(g => g.limit && !goalSucceeded(g.status)));
    const roi = await call('GET /api/projects/:id/roi', {id});
    assert.equal(roi.success.samples, list.flatMap(g => g.tasks).filter(x => x.status === 'applied' || x.status === 'failed').length);
  });
  assert.deepEqual(GOAL_STATUSES.filter(s => !goalStates.has(s)), []);
  assert.deepEqual(TASK_STATUSES.filter(s => !taskStates.has(s)), []);
  assert.deepEqual(AGENT_STATUSES.filter(s => !agentStates.has(s)), []);
});

test('refuses like the real server: host, origin, token, method, body', async t => {
  const {fake, auth, refused} = await open(t, 'working');
  await refused(403, 'FORBIDDEN', 'GET /api/projects', {headers: {}});
  await refused(403, 'FORBIDDEN', 'POST /api/projects', {headers: {'x-agent-world-token': auth['x-agent-world-token']}});
  await refused(403, 'FORBIDDEN', 'GET /api/projects', {headers: {...auth, origin: 'https://evil.test'}});
  await refused(403, undefined, 'GET /api/workplace', {headers: {}});
  await refused(403, 'FORBIDDEN', 'GET /api/workplace/conversations', {headers: {}});
  await refused(400, 'INVALID', 'POST /api/projects', {body: {name: 'x', rootCwd: 'C:/fake/x', extra: 1}});
  await refused(413, 'TOO_LARGE', 'POST /api/projects', {body: {name: 'x'.repeat(200_000)}});
  const send = (path: string, init: RequestInit) => fetch(fake.url + path, init);
  assert.equal((await send('/api/projects', {method: 'POST', headers: auth, body: '{}'})).status, 415);
  assert.equal((await send('/api/projects', {method: 'POST', headers: {...auth, 'content-type': 'application/json'}, body: '{'})).status, 400);
  assert.equal((await send('/api/projects', {method: 'DELETE', headers: auth})).status, 405);
  assert.equal((await send('/api/unknown', {headers: auth})).status, 404);
  const status = await new Promise<number>(done => request({port: fake.port, host: '127.0.0.1', path: '/api/bootstrap',
    headers: {host: 'evil.test'}}, res => {res.resume(); done(res.statusCode!);}).end());
  assert.equal(status, 403);
});

test('projects change, start history and announce it', async t => {
  const {call, refused, events} = await open(t, 'working');
  const event = await events();
  const made = await call('POST /api/projects', undefined, {name: ' 새 프로젝트 ', rootCwd: 'C:/fake/new'});
  assert.deepEqual([made.name, made.git.state, made.team.teams], ['새 프로젝트', 'none', 0]);
  await event({type: 'project', project: made.id});
  await refused(409, 'DUPLICATE', 'POST /api/projects', {body: {name: 'b', rootCwd: 'c:\\fake\\new'}});
  await refused(400, 'INVALID', 'POST /api/projects', {body: {name: 'b', rootCwd: 'relative'}});
  const patch = {pinned: true, instructions: '지침', setup: ['npm', 'ci'], check: null};
  await call('PATCH /api/projects/:id', {id: made.id}, patch);
  const saved = (await call('GET /api/projects')).projects.find(p => p.id === made.id)!;
  assert.deepEqual([saved.pinned, saved.instructions, saved.setup, saved.check], [true, '지침', ['npm', 'ci'], null]);
  await refused(400, 'INVALID', 'PATCH /api/projects/:id', {params: {id: made.id}, body: {check: 'npm test'}});
  await refused(404, 'NOT_FOUND', 'PATCH /api/projects/:id', {params: {id: 'nope'}, body: {}});
  assert.equal((await call('POST /api/projects/:id/git', {id: made.id}, {action: 'init'})).git.state, 'ready');
  await refused(409, 'GIT_READY', 'POST /api/projects/:id/git', {params: {id: made.id}, body: {action: 'init'}});
});

test('team settings follow the real rules and the revision', async t => {
  const {call, refused, events} = await open(t, 'working');
  const event = await events();
  const before = await call('GET /api/projects/:id/org', {id});
  const edit = (change: (teams: AppTeam[], org: AppOrg) => void) => {
    const org = structuredClone(before.org!);
    change(org.tenants[0]!.teams, org);
    return {params: {id}, body: {org, revision: before.revision}};
  };
  const agent = 'antigravity';
  for (const change of [
    (teams: AppTeam[]) => {delete teams[0]!.coordinator;},
    (teams: AppTeam[]) => {teams[0]!.coordinator!.agent = agent;},
    (teams: AppTeam[]) => {teams[0]!.members[0]!.agent = agent;},
    (teams: AppTeam[]) => {teams[0]!.coordinator!.fallback = [agent];},
    (teams: AppTeam[]) => {teams[0]!.members[0]!.fallback = [agent];},
    (teams: AppTeam[]) => {teams[1]!.container = true;},
    (teams: AppTeam[]) => {(teams[1] as {container: unknown}).container = 'no';},
    (_: AppTeam[], org: AppOrg) => {org.tenants[0]!.topCoordinator.agent = 'codex';},
  ]) await refused(400, 'ORG_INVALID', 'PUT /api/projects/:id/org', edit(change));
  assert.deepEqual(await call('GET /api/projects/:id/org', {id}), before);

  // A host team may use an AGY coordinator, and a container team may be coordinated by Codex.
  const sent = edit(teams => {teams[0]!.coordinator!.agent = 'codex'; teams[1]!.coordinator = {id: 'role:docs-lead', kind: 'team-coordinator', agent: 'antigravity'};});
  const saved = await call('PUT /api/projects/:id/org', {id}, sent.body);
  assert.notEqual(saved.revision, before.revision);
  await event({type: 'org', project: id});
  assert.equal((await call('GET /api/projects/:id/org', {id})).org!.tenants[0]!.teams[0]!.coordinator!.agent, 'codex');
  await refused(409, 'ORG_CONFLICT', 'PUT /api/projects/:id/org', sent);
});

test('goals start, answer, stop, resume, and take orders and model changes', async t => {
  const {call, refused, events, goal} = await open(t, 'working');
  const event = await events();
  const made = await call('POST /api/projects/:id/goals', {id}, {tenant: 'tenant:main', text: '새 일'});
  assert.equal(made.status, 'planning');
  await event({type: 'goal', goal: made.id, status: 'planning'});
  assert.equal((await call('GET /api/projects/:id/goals/:goal', {id, goal: made.id})).text, '새 일');
  await refused(400, 'INVALID', 'POST /api/projects/:id/goals', {params: {id}, body: {tenant: 'tenant:none', text: '일'}});

  const run = {id, goal: 'goal:g-run'};
  assert.deepEqual(await call('POST /api/projects/:id/goals/:goal/orders', run, {role: 'role:web-1', text: '짧게'}), {delivered: true});
  const late = await call('POST /api/projects/:id/goals/:goal/orders', run, {role: 'role:docs-1', text: '짧게'});
  assert.equal(late.delivered, false);
  await refused(400, 'INVALID', 'POST /api/projects/:id/goals/:goal/orders', {params: run, body: {role: 'role:none', text: '짧게'}});

  const [api, , , guide] = (await goal('run')).tasks;
  assert.deepEqual(api!.orders.map(o => [o.role, o.text, o.delivered, o.reason]).at(-1), ['role:web-1', '짧게', true, null]);
  assert.equal(guide!.orders[0]!.delivered, false);
  assert.ok(guide!.orders[0]!.reason && Date.parse(guide!.orders[0]!.at));

  const agent = {...run, task: 'task:api'};
  await call('POST /api/projects/:id/goals/:goal/tasks/:task/model', agent, {role: 'role:web-1', model: 'claude-haiku-5-5', handoff: 'claude'});
  const changed = (await goal('run')).tasks[0]!.agents[1]!;
  assert.deepEqual([changed.cli, changed.model, changed.status], ['claude', 'claude-haiku-5-5', 'working']);
  await refused(400, 'INVALID', 'POST /api/projects/:id/goals/:goal/tasks/:task/model', {params: agent, body: {role: 'role:web-1', model: 'bad model'}});

  await refused(409, 'NOT_RESUMABLE', 'POST /api/projects/:id/goals/:goal/resume', {params: run});
  assert.equal((await call('POST /api/projects/:id/goals/:goal/stop', run, {})).status, 'stopped');
  await event({type: 'goal', goal: 'goal:g-run', status: 'stopped'});
  assert.equal((await goal('run')).tasks[0]!.status, 'stopped');
  assert.ok((await goal('run')).tasks[0]!.agents.every(a => a.status === 'stopped' && a.doing === null));
  await call('POST /api/projects/:id/goals/:goal/resume', run, {});
  assert.equal((await goal('run')).tasks[0]!.status, 'running');
  await refused(409, 'NOT_RUNNING', 'POST /api/projects/:id/goals/:goal/stop', {params: {id, goal: 'goal:g-done'}});
});

test('a container team needs git', async t => {
  const {call, refused} = await open(t, 'working');
  const made = await call('POST /api/projects', undefined, {name: 'n', rootCwd: 'C:/fake/n'});
  const body = {tenant: 'tenant:main', text: '일'};
  await refused(409, 'ORG_MISSING', 'POST /api/projects/:id/goals', {params: {id: made.id}, body});
  const {org} = await call('GET /api/projects/:id/org', {id});
  await call('PUT /api/projects/:id/org', {id: made.id}, {org: org!, revision: null});
  await refused(409, 'NOT_GIT', 'POST /api/projects/:id/goals', {params: {id: made.id}, body});
});

test('questions, approvals and held results need the user', async t => {
  const {call, refused, goal} = await open(t, 'needs-user');
  const approve = {id, goal: 'goal:g-approve'}, payment = {...approve, task: 'task:payment'};
  const hash = (await goal('approve')).tasks[0]!.hash!;
  const decision = 'POST /api/projects/:id/goals/:goal/tasks/:task/decision';
  await refused(409, 'DECISION_PENDING', 'POST /api/projects/:id/goals/:goal/answer', {params: approve, body: {text: '승인'}});
  await refused(409, 'HASH_MISMATCH', decision, {params: payment, body: {decision: 'approve', hash: 'x'}});
  await refused(409, 'NO_APPROVAL', decision, {params: {...approve, task: 'task:receipt'}, body: {decision: 'approve', hash}});
  assert.equal((await goal('approve')).tasks[0]!.status, 'needs-user');
  await call(decision, payment, {decision: 'approve', hash});
  const after = await goal('approve');
  assert.deepEqual([after.status, ...after.tasks.map(x => x.status)], ['running', 'applied', 'running']);

  await call('POST /api/projects/:id/goals/:goal/answer', {id, goal: 'goal:g-ask'}, {text: '고쳐 주세요'});
  assert.equal((await goal('ask')).question, null);

  assert.equal((await goal('held')).hold!.files[0], 'web/header.ts');
  await call('POST /api/projects/:id/git', {id}, {action: 'land', goal: 'goal:g-held'});
  const landed = await goal('held');
  assert.deepEqual([landed.status, landed.hold], ['done', null]);
  await refused(409, 'NOT_HELD', 'POST /api/projects/:id/git', {params: {id}, body: {action: 'land', goal: 'goal:g-held'}});
});

test('stopping a held goal keeps its result', async t => {
  const {call, goal} = await open(t, 'needs-user');
  const held = {id, goal: 'goal:g-held'};
  await call('POST /api/projects/:id/goals/:goal/stop', held, {});
  assert.ok((await goal('held')).hold);
  assert.equal((await call('POST /api/projects/:id/goals/:goal/resume', held, {})).status, 'needs-user');
  await call('POST /api/projects/:id/goals/:goal/stop', held, {});
  await call('POST /api/projects/:id/git', {id}, {action: 'land', goal: held.goal});
  assert.deepEqual([(await goal('held')).status, (await goal('held')).hold], ['done', null]);
});

test('a rejected result is a failure', async t => {
  const {call, goal} = await open(t, 'needs-user');
  const hash = (await goal('approve')).tasks[0]!.hash!;
  await call('POST /api/projects/:id/goals/:goal/tasks/:task/decision', {id, goal: 'goal:g-approve', task: 'task:payment'}, {decision: 'reject', hash});
  const after: GoalView = await goal('approve');
  assert.deepEqual([after.status, ...after.tasks.map(x => x.status)], ['failed', 'failed', 'blocked']);
});

test('a chat without a project runs, replies over the socket and is kept', async t => {
  const {fake, call, raw, refused} = await open(t, 'empty');
  const messages: WorkplaceMessage[] = [];
  const socket = new WebSocket(fake.url.replace('http', 'ws') + '/api/workplace/events', ['agent-world', fake.token], {origin: fake.url});
  t.after(() => socket.terminate());
  socket.on('message', data => messages.push(JSON.parse(data.toString())));
  await once(socket, 'open');
  const stranger = new WebSocket(fake.url.replace('http', 'ws') + '/api/workplace/events', ['agent-world', 'wrong'], {origin: fake.url});
  await once(stranger, 'error');

  const first = await call('GET /api/workplace'), expected = {provider: null, cwd: null, projectId: null, terminalId: null, runId: null};
  const prepare = {deskId: 0, provider: 'claude-code' as const, cwd: first.defaultCwd, key: 'k'.repeat(20), expected};
  await refused(400, undefined, 'POST /api/workplace/desk-chat/prepare', {body: {...prepare, provider: 'antigravity'}});
  const prepared = await call('POST /api/workplace/desk-chat/prepare', undefined, prepare), {runId} = prepared;
  assert.deepEqual(await call('POST /api/workplace/desk-chat/prepare', undefined, prepare), prepared);
  await refused(400, undefined, 'POST /api/workplace/desk-chat/prepare', {body: {...prepare, deskId: 1}});
  await refused(409, 'TARGET_CHANGED', 'POST /api/workplace/desk-chat/prepare', {body: {...prepare, key: 'p'.repeat(20)}});
  const start = {deskId: 0, runId, key: 's'.repeat(20)};
  const terminal = await call('POST /api/workplace/desk-chat/start', undefined, start);
  assert.deepEqual(await call('POST /api/workplace/desk-chat/start', undefined, start), terminal);
  await refused(400, undefined, 'POST /api/workplace/desk-chat/start', {body: {...start, deskId: 1}});
  assert.equal((await call('GET /api/workplace')).terminals.length, 1);
  const said = {deskId: 0, runId, text: '안녕', key: 'm'.repeat(20)};
  await call('POST /api/workplace/desk-chat/send', undefined, said);
  for (let i = 0; i < 200 && !messages.at(-1)?.snapshot.desks[0]!.chat?.items.some(x => x.role === 'assistant'); i++) await delay(5);
  assert.equal(messages.at(-1)!.snapshot.desks[0]!.chat!.busy, false);

  const conversation = (await call('GET /api/workplace/conversations')).items[0]!.id, params = {conversation};
  assert.equal((await call('GET /api/workplace/conversations/:conversation/topic', params)).topic, '안녕');
  const history = await call('GET /api/workplace/conversations/:conversation/history', params);
  assert.equal(history.status === 'ok' && history.sections[0]!.entries.length, 2);
  const renamed = await call('POST /api/workplace/conversations/:conversation/name', params, {customName: '인사', expectedCustomName: null});
  await refused(409, 'NAME_CHANGED', 'POST /api/workplace/conversations/:conversation/name', {params, body: {customName: 'x', expectedCustomName: null}});
  await refused(409, 'CONVERSATION_BUSY', 'POST /api/workplace/conversations/:conversation/delete',
    {params, body: {expectedState: renamed.conversation.stateKey}});
  await call('POST /api/workplace/desk-chat/stop', undefined, {deskId: 0, runId});
  assert.equal((await call('GET /api/workplace')).desks[0]!.chat!.state, 'stopped');
  assert.equal((await raw('POST /api/workplace/desk-chat/send', {body: said})).status, 400);
  await call('POST /api/workplace/conversations/:conversation/delete', params, {expectedState: renamed.conversation.stateKey});
  assert.deepEqual((await call('GET /api/workplace/conversations')).items, []);

  const settings = await call('GET /api/workplace/model-settings');
  assert.ok(settings.catalog.length);
  const chosen = await call('POST /api/workplace/model-settings', undefined, {kind: 'agent', agent: 'claude', model: 'claude-haiku-5-5'});
  assert.equal(chosen.next.claude.model, 'claude-haiku-5-5');
});

test('the settings screen reads setup, logins and limits in the shapes of today', async t => {
  const {fake, auth, raw, call} = await open(t, 'working');
  assert.deepEqual(await call('GET /api/workplace/onboarding'),
    {ok: true, gate: true, state: {selectedAgents: ['claude-code', 'codex', 'antigravity'], firstSetupCompleted: true}});
  const state = {selectedAgents: ['codex' as const], firstSetupCompleted: true};
  assert.deepEqual(await call('POST /api/workplace/onboarding', undefined, state), {ok: true, state});
  const bad = await raw('POST /api/workplace/onboarding', {body: {selectedAgents: [], firstSetupCompleted: true}});
  assert.deepEqual([bad.status, bad.value], [400, {ok: false, error: 'invalid'}]);

  const codex = {provider: 'codex' as const};
  assert.deepEqual(await call('POST /api/workplace/auth/logout', undefined, codex), {ok: true, provider: 'codex', status: 'loggedOut'});
  assert.deepEqual(await call('POST /api/workplace/auth/status', undefined, codex), {ok: true, provider: 'codex', status: 'loggedOut'});
  assert.deepEqual(await call('POST /api/workplace/auth/login', undefined, codex), {ok: true, provider: 'codex', status: 'authenticated'});
  const agy = {provider: 'antigravity' as const};
  assert.equal((await call('POST /api/workplace/auth/logout', undefined, agy) as {guide?: string}).guide, 'agy-logout-manual');
  assert.equal((await call('POST /api/workplace/auth/login', undefined, agy) as {action?: string}).action, 'terminal');
  const busy = await raw('POST /api/workplace/auth/status', {body: agy});
  assert.deepEqual([busy.status, busy.value], [409, {ok: false, error: 'busy'}]);
  const socket = new WebSocket(fake.url.replace('http', 'ws') + '/api/workplace/auth/terminal', ['agent-world', fake.token], {origin: fake.url});
  t.after(() => socket.terminate());
  const seen: string[] = [];
  socket.on('message', data => {
    seen.push(JSON.parse(data.toString()).type);
    if (seen.length === 1) socket.send(JSON.stringify({type: 'input', data: '\r'}));
  });
  await once(socket, 'close');
  assert.deepEqual(seen, ['output', 'exit']);
  for (let i = 0; i < 200 && (await raw('POST /api/workplace/auth/status', {body: agy})).status === 409; i++) await delay(5);
  assert.deepEqual(await call('POST /api/workplace/auth/status', undefined, agy), {ok: true, provider: 'antigravity', status: 'authenticated'});

  const limits = await call('GET /api/workplace/usage-limits');
  assert.equal(limits.codex.status, 'ok');
  assert.ok(limits.claude && limits.tokens.items.length && limits.tokens.unavailable.some(x => x.source === 'app-pty-agy'));
  await delay(5);
  const resets = (view: typeof limits) => [view.codex, view.claude!].map(x => x.fivehour && 'resetsAt' in x.fivehour && x.fivehour.resetsAt);
  assert.deepEqual(resets(await call('GET /api/workplace/usage-limits')), resets(limits));

  const stranger = await raw('POST /api/workplace/auth/status', {body: codex, headers: {}});
  assert.deepEqual([stranger.status, stranger.value], [403, {ok: false, error: 'token'}]);
  const foreign = await raw('POST /api/workplace/auth/status', {body: codex, headers: {'x-agent-world-token': auth['x-agent-world-token']}});
  assert.deepEqual([foreign.status, foreign.value], [403, {ok: false, error: 'origin'}]);
  const wrong = await fetch(fake.url + '/api/workplace/auth/status', {headers: auth});
  assert.deepEqual([wrong.status, await wrong.json()], [405, {ok: false, error: 'invalid'}]);
});

test('every route of the map has a handler', async t => {
  const {fake, auth} = await open(t, 'working');
  for (const route of API_ROUTES) {
    const params = Object.fromEntries([...route.matchAll(/:([a-z]+)/g)].map(m => [m[1]!, m[1] === 'id' ? id : 'none']));
    const {method, path} = apiPath(route, params as never), abort = new AbortController();
    const response = await fetch(fake.url + path, {method, signal: abort.signal,
      headers: {...auth, ...(method === 'GET' ? {} : {'content-type': 'application/json'})}, ...(method === 'GET' ? {} : {body: '{}'})});
    assert.ok(![405, 415, 500].includes(response.status), `${route} ${response.status}`);
    if (route !== 'GET /api/events') assert.notEqual((await response.json() as {error?: string}).error, 'API를 찾을 수 없습니다.', route);
    abort.abort();
  }
});

test('runs on its own and serves a built front end without leaving its folder', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fake-app-'));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>x</title>');
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fakes/app-api.ts', import.meta.url)),
    '--scenario', 'empty', '--static', root, '--port', '0'], {cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit']});
  t.after(async () => {
    if (child.exitCode === null) {const gone = once(child, 'exit'); child.kill(); await gone;}
    await rm(root, {recursive: true, force: true});
  });
  const [line] = await once(child.stdout, 'data', {signal: AbortSignal.timeout(20000)});
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(String(line))![0];
  const page = await fetch(url + '/');
  assert.match(await page.text(), /<title>x/);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'self'/);
  const {token} = await (await fetch(url + '/api/bootstrap')).json() as {token: string};
  assert.ok(!String(line).includes(token));
  assert.equal((await fetch(url + '/..%2f..%2fpackage.json')).status, 404);
  assert.equal((await fetch(url + '/%E0%A4%A')).status, 400);
});
