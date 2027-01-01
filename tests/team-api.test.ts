import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createWorldServer} from '../backend/server.js';
import {startWorld} from '../backend/lifecycle.js';
import {WorldStore} from '../backend/store.js';
import {createTeamApi} from '../backend/team-api.js';
import {saveOrg} from '../backend/org-store.js';
import type {Task, TeamRunner} from '../backend/agent-runner.js';

const task = (id = 'task:one') => ({id, tenant: 'tenant:a', team: 'team:a', base: 'a'.repeat(40), owns: ['src'], check: ['npm', 'test'],
  agents: [{role: 'role:lead', cli: 'claude', model: 'sonnet', prompt: 'SECRET-PROMPT'}]});
const org = (tokens: number) => ({version: 1, tenants: [{id: 'tenant:a', name: 'A', topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'},
  teams: [{id: 'team:a', name: 'A', owns: ['src'], coordinator: {id: 'role:lead', kind: 'team-coordinator', agent: 'claude'}, members: [], limits: {tokensPerTask: tokens}}]}]});

function fakeRunner() {
  const states = new Map<string, any>(), runs: {task: Task; resume: boolean; save: (status?: string) => void; end: (status?: string) => void; fail: (error: Error) => void}[] = [];
  const stops: string[] = [], models: unknown[] = [];
  const state = (status: string) => ({status, config: 'SECRET-CONFIG', name: 'SECRET-SANDBOX', hash: 'SECRET-HASH', limits: {}, past: [],
    usage: {tokens: 5, usd: null, partial: false}, agents: [{role: 'role:lead', cli: 'claude', model: 'sonnet', key: 'SECRET-KEY', session: 'SECRET-SESSION',
      aliases: {a: 'SECRET-ALIAS'}, context: 0, rates: {five_hour: {utilization: 0.5, resetsAt: 1, extra: 'SECRET-RATE'}}}]});
  const runner = {
    run(input: Task, resume = false) {
      return new Promise<any>((accept, reject) => runs.push({task: input, resume, fail: reject,
        save: (status = 'running') => states.set(input.id, state(status)),
        end: (status = 'pass') => {states.set(input.id, state(status)); accept(states.get(input.id));}}));
    },
    status(id: string) {
      if (!states.has(id)) throw Object.assign(Error('missing'), {code: 'ENOENT'});
      return states.get(id);
    },
    stop(id: string) {if (states.get(id)?.status === 'running') stops.push(id);},
    model(...args: unknown[]) {models.push(args); return states.get(args[0] as string);},
  } as unknown as TeamRunner;
  return {runner, runs, stops, models};
}

async function fixture(t: TestContext, {withOrg = true, stopWaitMs = 20000} = {}) {
  const repo = await mkdtemp(join(tmpdir(), 'team-api-')), fake = fakeRunner(), teams = createTeamApi({repo, runner: fake.runner, stopWaitMs});
  if (withOrg) await saveOrg(join(repo, 'data', 'org', 'org.json'), org(100), null);
  const server = createWorldServer({store: new WorldStore(), teams});
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const {token} = await (await fetch(base + '/api/bootstrap')).json();
  const headers = {'X-Agent-World-Token': token as string, Origin: base, 'Content-Type': 'application/json'};
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(base + path, {method, headers: {...headers, ...extra}, ...(body === undefined ? {} : {body: typeof body === 'string' ? body : JSON.stringify(body)})});
    const text = await response.text();
    assert.ok(!text.includes('SECRET'), text);
    return {status: response.status, body: JSON.parse(text)};
  };
  t.after(async () => {
    for (const run of fake.runs) run.end('stopped');
    await teams.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r()));
    await rm(repo, {recursive: true, force: true});
  });
  return {repo, fake, teams, base, headers, call};
}
const until = async (check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {if (await check()) return; await delay(10);}
  assert.fail('timeout');
};

test('activity counts the runs that are live in this process and nothing that is only saved', async t => {
  const {call, fake, teams} = await fixture(t);
  assert.equal(teams.activityCount(), 0);
  assert.equal((await call('POST', '/api/teams/start', task('task:one'))).status, 202);
  assert.equal((await call('POST', '/api/teams/start', task('task:two'))).status, 202);
  assert.equal(teams.activityCount(), 2);
  fake.runs[0]!.save();
  fake.runs[0]!.end('waiting');
  await until(() => teams.activityCount() === 1);
  fake.runs[1]!.end();
  await until(() => teams.activityCount() === 0);
});

test('every team route needs the token, a local origin for writes and strict input', async t => {
  const {call, fake, base} = await fixture(t);
  const routes = [['GET', '/api/org'], ['GET', '/api/teams'], ['POST', '/api/teams/start'], ['GET', '/api/teams/task:one'],
    ['POST', '/api/teams/task:one/resume'], ['POST', '/api/teams/task:one/stop'], ['POST', '/api/teams/task:one/model'], ['GET', '/api/roi']];
  for (const [method, path] of routes) {
    const body = method === 'GET' ? undefined : {};
    assert.equal((await call(method, path, body, {'X-Agent-World-Token': 'wrong'})).status, 403, path);
    assert.equal((await call(method, path, body, {Origin: 'http://evil.test'})).status, 403, path);
    if (method !== 'GET') assert.equal((await fetch(base + path, {method, headers: {'X-Agent-World-Token': 'wrong'}})).status, 403, path);
  }
  const start = (body: unknown, extra = {}) => call('POST', '/api/teams/start', body, extra);
  assert.equal((await start(task(), {'Content-Type': 'text/plain'})).status, 415);
  assert.equal((await start('{')).status, 400);
  assert.equal((await start('x'.repeat(130 * 1024))).status, 413);
  for (const bad of [null, [], {...task(), teamsRunning: null}, {...task(), id: 'task:../x'}, {...task(), agents: [null]},
    {...task(), agents: [{...task().agents[0], env: 'x'}]}, {...task(), limits: {tokens: -1}}, {...task(), limits: {other: 1}}, {...task(), base: 'x'}])
    assert.equal((await start(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await call('GET', '/api/teams/%2e%2e%2fx')).status, 400);
  assert.equal((await call('GET', '/api/teams/task:none')).status, 404);
  assert.equal((await call('POST', '/api/teams/task:none/stop', {})).status, 404);
  assert.equal((await call('POST', '/api/teams/task:none/resume', {})).status, 404);
  assert.equal(fake.runs.length, 0);
});

test('start runs in the background, keeps the task and refuses a second start', async t => {
  const {call, fake, repo, base} = await fixture(t);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const events = (await fetch(base + '/api/events', {signal: abort.signal})).body!.getReader();
  let seen = '';
  void (async () => {try {for (;;) {const {value, done} = await events.read(); if (done) return; seen += Buffer.from(value).toString('utf8');}} catch {}})();

  const both = await Promise.all([call('POST', '/api/teams/start', task()), call('POST', '/api/teams/start', task('task:ONE'))]);
  assert.deepEqual(both.map(r => r.status).sort(), [202, 409]);
  assert.equal(fake.runs.length, 1);
  const id = fake.runs[0].task.id;
  const early = (await call('GET', '/api/teams/' + id)).body;
  assert.deepEqual([early.status, early.team, early.agents[0].role], ['running', 'team:a', 'role:lead']);
  const file = join(repo, 'data', 'team-tasks', id.slice(5) + '.json');
  assert.match(await readFile(file, 'utf8'), /SECRET-PROMPT/);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await call('POST', `/api/teams/${id}/model`, {role: 'role:lead', model: 'opus'})).status, 409);
  fake.runs[0].save();
  assert.equal((await call('POST', `/api/teams/${id}/model`, {role: 'role:lead', model: 'opus', handoff: 'codex'})).status, 200);
  assert.deepEqual(fake.models, [[id, 'role:lead', 'opus', {context: undefined, cli: 'codex', handoff: true}]]);
  fake.runs[0].end();
  await until(async () => (await call('GET', '/api/teams/' + id)).body.status === 'pass');
  const listed = (await call('GET', '/api/teams')).body.teams;
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].agents[0].rates, {five_hour: {utilization: 0.5, resetsAt: 1}});
  assert.deepEqual(listed[0].usage, {tokens: 5, usd: null, partial: false});
  assert.equal((await call('POST', '/api/teams/start', task(id))).status, 409);
  await until(() => seen.includes(`event: team\ndata: {"id":"${id}","status":"pass"}`));
  assert.ok(seen.includes(`event: team\ndata: {"id":"${id}","status":"running"}`));
  assert.ok(!seen.includes('SECRET'));
});

test('a background error becomes state and a task that never saved state can be resumed', async t => {
  const {call, fake} = await fixture(t);
  assert.equal((await call('POST', '/api/teams/start', task())).status, 202);
  fake.runs[0].fail(Error("ENOENT: open '/SECRET/path'"));
  await until(async () => (await call('GET', '/api/teams/task:one')).body.status === 'failed');
  assert.equal((await call('GET', '/api/teams/task:one')).body.reason, '과제 실행에 실패했습니다. 과제와 실행 상태를 확인하세요.');
  assert.equal((await call('POST', '/api/teams/task:one/resume', {})).status, 202);
  assert.equal(fake.runs[1].resume, false);
  assert.equal((await call('POST', '/api/teams/task:one/resume', {})).status, 409);
});

test('a run that fails after recording a pass stays passed and cannot be resumed', async t => {
  const {call, fake} = await fixture(t);
  await call('POST', '/api/teams/start', task());
  fake.runs[0].save('pass');
  fake.runs[0].fail(Error('CPU 부족'));
  await until(async () => (await call('GET', '/api/teams/task:one')).body.reason === 'CPU 부족');
  assert.equal((await call('GET', '/api/teams/task:one')).body.status, 'pass');
  assert.equal((await call('POST', '/api/teams/task:one/resume', {})).status, 409);
  assert.equal(fake.runs.length, 1);
});

test('without an organisation file nothing starts or resumes', async t => {
  const {call, fake, repo} = await fixture(t, {withOrg: false});
  const refused = await call('POST', '/api/teams/start', task());
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /조직 설정 파일이 없어/);
  await mkdir(join(repo, 'data', 'team-tasks'), {recursive: true});
  await writeFile(join(repo, 'data', 'team-tasks', 'one.json'), JSON.stringify(task()));
  assert.equal((await call('POST', '/api/teams/task:one/resume', {})).status, 409);
  assert.equal(fake.runs.length, 0);
});

test('shutdown does not wait for a run that never ends', async t => {
  const {call, teams} = await fixture(t, {stopWaitMs: 50});
  await call('POST', '/api/teams/start', task());
  const started = Date.now();
  await teams.close();
  assert.ok(Date.now() - started < 5000);
});

test('startWorld mounts the team routes for its project root', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'team-world-'));
  const world = await startWorld({port: 0, projectRoot: repo, supervisorDir: join(repo, 'supervisor'), layoutFile: join(repo, 'workplace.json'),
    supervisorRequestsFile: join(repo, 'requests.json'), dashboardActionsFile: join(repo, 'actions.jsonl'),
    approvalDataRoot: join(repo, 'approval'), approvalEndpointRoot: join(repo, 'endpoint'), providers: []});
  t.after(async () => {await world.close(); await rm(repo, {recursive: true, force: true});});
  const {token} = await (await fetch(world.url + '/api/bootstrap')).json();
  for (const path of ['/api/org', '/api/teams', '/api/roi'])
    assert.equal((await fetch(world.url + path, {headers: {'X-Agent-World-Token': token}})).status, 200, path);
  await world.close();
});

// /var on macOS is such a link: the project keeps the real path of the folder, the server is given the other one.
test('startWorld finds the project of a start folder reached through a link, also after a restart', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'team-world-link-'))), repo = join(root, 'repo'), linked = join(root, 'linked');
  t.after(() => rm(root, {recursive: true, force: true}));
  await mkdir(repo);
  await symlink(repo, linked, process.platform === 'win32' ? 'junction' : 'dir');
  for (const start of ['first', 'again']) {
    const world = await startWorld({port: 0, projectRoot: linked, layoutFile: join(root, 'workplace.json'), supervisorDir: join(root, 'supervisor'),
      supervisorRequestsFile: join(root, 'requests.json'), dashboardActionsFile: join(root, 'actions.jsonl'),
      approvalDataRoot: join(root, 'approval'), approvalEndpointRoot: join(root, 'endpoint'), providers: []});
    try {
      assert.deepEqual(world.runtime.projectList().map(project => project.rootCwd), [repo], start);
      const {token} = await (await fetch(world.url + '/api/bootstrap')).json();
      assert.equal((await fetch(world.url + '/api/teams', {headers: {'X-Agent-World-Token': token}})).status, 200, start);
    } finally {await world.close();}
  }
});

// The start folder's own data/org is read only while the project is still there, as the team routes do.
for (const moved of [false, true]) test('model users read the start folder org file ' + (moved ? 'no longer after the project moved' : 'while the project is there'), async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'team-world-org-'))), start = join(root, 'start'), other = join(root, 'other');
  t.after(() => rm(root, {recursive: true, force: true}));
  await mkdir(start);
  await mkdir(join(moved ? other : start, 'data', 'org'), {recursive: true});
  await writeFile(join(moved ? other : start, 'data', 'org', 'org.json'), JSON.stringify({version: 1,
    tenants: [{teams: [{name: '화면', members: [{model: 'ornith-1.5:9b'}]}]}]}));
  // No model server and no internet in a test.
  const real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) =>
    /^http:\/\/127\.0\.0\.1:(11434|1234)\/|^https:/.test(String(input)) ? Promise.resolve(new Response('{"models":[]}')) : real(input, init));
  const world = await startWorld({port: 0, projectRoot: start, appData: join(root, 'app'), approvalDataRoot: join(root, 'approval'),
    approvalEndpointRoot: join(root, 'endpoint'), providers: []});
  try {
    if (moved) await world.runtime.patchProject(world.runtime.projectList()[0]!.id, {rootCwd: other});
    const {token} = await (await real(world.url + '/api/bootstrap')).json();
    const view = await (await real(world.url + '/api/models', {headers: {'X-Agent-World-Token': token}})).json();
    assert.deepEqual(view.models.find((model: {id: string}) => model.id === 'ornith-1.5:9b').usedBy.map((user: {team: string}) => user.team),
      moved ? [] : ['화면']);
  } finally {await world.close();}
});

test('a stop sent before the run saves its state still arrives, and close waits for the run', async t => {
  const {call, fake, teams} = await fixture(t);
  await call('POST', '/api/teams/start', task());
  assert.equal((await call('POST', '/api/teams/task:one/stop', {})).status, 202);
  assert.equal(fake.stops.length, 0);
  fake.runs[0].save();
  await until(() => fake.stops.length > 0);
  fake.runs[0].end('stopped');
  await until(async () => (await call('GET', '/api/teams/task:one')).body.status === 'stopped');

  await call('POST', '/api/teams/task:one/resume', {});
  assert.equal(fake.runs[1].resume, true);
  fake.runs[1].save();
  fake.stops.length = 0;
  let done = false;
  const closing = teams.close().then(() => {done = true;});
  await delay(50);
  assert.ok(fake.stops.length > 0 && !done);
  assert.equal((await call('POST', '/api/teams/start', task('task:two'))).status, 503);
  fake.runs[1].end('stopped');
  await closing;
});

test('organisation settings are read only, apply again on resume; ROI reads recorded runs', async t => {
  const {call, fake, repo} = await fixture(t, {withOrg: false});
  assert.deepEqual((await call('GET', '/api/org')).body, {org: null, revision: null, limits: {}, warnings: []});
  assert.equal((await call('PUT', '/api/org', {org: org(100), revision: null})).status, 405);
  const file = join(repo, 'data', 'org', 'org.json');
  await saveOrg(file, org(100), null);
  const first = (await call('GET', '/api/org')).body;
  assert.deepEqual(first.limits['team:a'].tokensPerTask, {state: 'set', value: 100});

  await call('POST', '/api/teams/start', task());
  assert.equal(fake.runs[0].task.limits?.tokens, 100);
  fake.runs[0].end('stopped');
  await saveOrg(file, org(200), first.revision);
  await until(async () => (await call('GET', '/api/teams/task:one')).body.status === 'stopped');
  await call('POST', '/api/teams/task:one/resume', {});
  assert.equal(fake.runs[1].task.limits?.tokens, 200);

  assert.equal((await call('GET', '/api/roi')).body.samples, 0);
  await mkdir(join(repo, 'data', 'teams'), {recursive: true});
  await writeFile(join(repo, 'data', 'teams', 'runs.jsonl'), 'broken\n');
  const roi = await call('GET', '/api/roi?hourlyValue=10');
  assert.deepEqual([roi.status, roi.body.skipped], [200, 1]);
  for (const query of ['0', '-1', 'x', '', '1&hourlyValue=2']) assert.equal((await call('GET', '/api/roi?hourlyValue=' + query)).status, 400, query);
});

test('ROI adds the top coordinator calls of goals to the cost, not to the tasks', async t => {
  const {call, repo} = await fixture(t);
  const record = (id: string, task: string | null, usd: number | null, result: string) => JSON.stringify({id, task, tenant: 'tenant:main',
    team: task ? 'team:a' : null, performedBy: 'role:top', agent: 'claude', model: 'claude-haiku-5-5', effort: null,
    step: task ? 'review' : null, startedAt: '2026-01-01T00:00:00Z', seconds: 1, toolCalls: null, input: null, cached: null,
    cacheWrite: null, cacheWrite1h: null, output: null, usd, usdSource: usd === null ? 'unknown' : 'cli', result, quality: 'partial',
    firstPass: null, rework: null, tag: null, lessons: null});
  await mkdir(join(repo, 'data', 'teams'), {recursive: true});
  await mkdir(join(repo, 'data', 'goals'), {recursive: true});
  // A refused approval is already part of its task: the same call must not be added again.
  await writeFile(join(repo, 'data', 'teams', 'runs.jsonl'),
    record('run:one', 'task:one', 0.1, 'pass') + '\n' + record('run:verdict_b', 'task:two', 0.02, 'fail') + '\n');
  await writeFile(join(repo, 'data', 'goals', 'demo.runs.jsonl'),
    [record('run:goal_a', null, 0.01, 'unknown'), record('run:goal_b', null, 0.02, 'unknown'), record('run:goal_c', null, 0.04, 'fail'), 'broken'].join('\n'));
  await writeFile(join(repo, 'data', 'goals', 'demo.json'), '{}');
  const {body} = await call('GET', '/api/roi?hourlyValue=10');
  assert.equal(Number(body.costCoverage.minimumUsd.toFixed(9)), 0.17);
  assert.deepEqual([body.samples, body.success.samples, body.success.rate, body.skipped], [2, 2, 0.5, 1]);
  assert.deepEqual(body.coordinator, {calls: 2, usd: 0.05, unknown: 0});
  assert.ok(Math.abs(body.costPerSuccess - 0.17) < 1e-9);
  assert.ok(Math.abs(body.breakEvenMinutes - 1.02) < 1e-9);
  assert.equal(body.partial, true);
  await writeFile(join(repo, 'data', 'goals', 'demo.runs.jsonl'), record('run:goal_a', null, null, 'unknown'));
  const partial = (await call('GET', '/api/roi?hourlyValue=10')).body;
  assert.ok(Math.abs(partial.costPerSuccess - 0.12) < 1e-9);
  assert.equal(partial.partial, true);
  await writeFile(join(repo, 'data', 'teams', 'runs.jsonl'), record('run:one', 'task:one', null, 'pass'));
  const unknown = (await call('GET', '/api/roi?hourlyValue=10')).body;
  assert.deepEqual([unknown.costPerSuccess, unknown.breakEvenMinutes], [null, null]);
});

