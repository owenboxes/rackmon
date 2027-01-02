// What is kept of each login's limits, and what the usage route says about it.
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AccountBlocks} from '../backend/account-switch.js';
import {UsageStore, aiUsage, keepPcReadings, usageStore} from '../backend/account-usage.js';
import {projectData} from '../backend/project-api.js';
import {RuntimeManager} from '../backend/runtime.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
import type {AccountView, AiUsage, UsageLimitsView} from '../shared/app-api.js';

const hour = 3600_000, day = 24 * hour, now = Date.UTC(2027, 0, 1, 3);
const iso = (at: number) => new Date(at).toISOString();
function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-usage-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}
// Every login in order, to compare them one after another.
const logins = (ais: AiUsage[]): (AccountView & {ai: string})[] => ais.flatMap(ai => ai.accounts.map(a => ({...a, ai: ai.id})));
const accountViews = async (...args: Parameters<typeof aiUsage>) => logins(await aiUsage(...args));
const saved = (dir: string) => readFileSync(join(dir, 'account-usage.json'), 'utf8');

// Only what the views read. Sources are those of backend/usage-limits.ts.
function runtime(snapshot: Record<string, unknown> = {}, options: {running?: string[]; claude?: unknown} = {}) {
  return {usageLimits: async () => snapshot, claudeLimits: () => options.claude ?? null,
    snapshot: () => ({terminals: (options.running ?? []).map(provider => ({provider, state: 'running'}))})} as unknown as RuntimeManager;
}
function org(dir: string, ids: string[]) {
  mkdirSync(join(dir, 'org'), {recursive: true});
  writeFileSync(join(dir, 'org', 'org.json'), JSON.stringify({version: 1,
    accounts: ids.map(id => ({id, agent: id.includes('codex') ? 'codex' : 'claude', label: 'secret-label'})),
    tenants: [{id: 'tenant:a', name: 'a', topCoordinator: {id: 'role:top', agent: 'claude', kind: 'top'},
      teams: [{id: 'team:a', name: 'a', owns: ['src/'], coordinator: {id: 'role:lead', agent: 'claude', kind: 'team-coordinator'}, members: []}]}]}));
}

test('a reading is kept per window, a partial one leaves the other with its own time, an older one is ignored', t => {
  const dir = folder(t), store = new UsageStore(dir);
  store.keep('account:one', {fivehour: {percent: 40, resetAt: now + hour, at: now}, weekly: {percent: 10, resetAt: now + day, at: now}});
  store.keep('account:one', {fivehour: {percent: 55, at: now + 1000}});
  store.keep('account:one', {weekly: {percent: 99, resetAt: now + day, at: now - 1000}});
  assert.deepEqual(new UsageStore(dir).read('account:one'), {
    // The reset time of the running window stays when a later event has none.
    fivehour: {percent: 55, resetAt: now + hour, at: now + 1000}, weekly: {percent: 10, resetAt: now + day, at: now}});
  assert.ok(!saved(dir).includes('one') && !saved(dir).includes('account:'), 'no account id on disk');
  assert.deepEqual(readdirSync(dir), ['account-usage.json'], 'no temporary file stays');
});

test('a bad value, a broken file and a missing folder mean unknown and never throw', t => {
  const dir = folder(t);
  writeFileSync(join(dir, 'account-usage.json'), '{broken');
  const store = new UsageStore(dir);
  assert.deepEqual(store.read('claude'), {});
  store.keep('claude', {fivehour: {percent: 101, at: now}, weekly: {percent: Number.NaN, at: now}});
  assert.deepEqual(store.read('claude'), {});
  store.keep('claude', {fivehour: {percent: 1, at: now}});
  assert.equal(new UsageStore(dir).read('claude').fivehour!.percent, 1);
  const gone = new UsageStore(join(dir, 'gone'));
  gone.keep('claude', {fivehour: {percent: 1, at: now}});
  assert.ok(!existsSync(join(dir, 'gone')), 'writing does not create folders');
});

test('one store per folder counts who is working', t => {
  const dir = folder(t), store = usageStore(dir);
  assert.equal(usageStore(dir + '/'), store);
  const first = store.begin('account:one'), second = store.begin('account:one');
  first();
  first();
  assert.equal(store.busy('account:one'), true);
  second();
  assert.equal(store.busy('account:one'), false);
});

test('the list has this PC first, then the registered accounts of every project, without ids or names', async t => {
  const dir = folder(t), a = join(dir, 'a'), b = join(dir, 'b'), store = new UsageStore(dir);
  org(a, ['account:owen-work', 'account:codex-extra']);
  org(b, ['account:owen-work', 'account:spare']);
  store.keep('account:spare', {fivehour: {percent: 0, resetAt: now + hour, at: now}});
  const views = await accountViews(runtime({}, {running: ['claude-code']}), store, [a, b, join(dir, 'none')], now);
  assert.deepEqual(views.map(v => [v.ai, v.number, v.label, v.inUse]), [
    ['claude-code', 1, '이 컴퓨터', true], ['claude-code', 2, '계정 2', false], ['claude-code', 3, '계정 3', false],
    ['codex', 1, '이 컴퓨터', false], ['antigravity', 1, '이 컴퓨터', false]]);
  assert.deepEqual(views[1]!.limits, [{fivehour: null, weekly: null}], 'never read is not 0 or 100');
  const ais = await aiUsage(runtime(), store, [a], now);
  assert.deepEqual(ais.map(x => [x.id, x.name]), [['claude-code', 'Claude'], ['codex', 'Codex'], ['antigravity', 'Antigravity']]);
  assert.deepEqual(views[2]!.limits[0]!.fivehour, {usedPercent: 0, resetsAt: iso(now + hour), validUntil: iso(now + hour), readAt: iso(now)});
  assert.deepEqual(views[4]!.limits.map(l => [l.name, l.rest]), [['Gemini', undefined], [undefined, true]]);
  assert.doesNotMatch(JSON.stringify(views), /owen|spare|account:|secret-label|codex-extra/);
  assert.ok(!existsSync(join(a, 'teams')), 'reading blocks creates nothing');
});

test('a passed reset time is unknown, and a reading without one lasts only as long as its window', async t => {
  const dir = folder(t), store = new UsageStore(dir);
  store.keep('claude', {fivehour: {percent: 90, resetAt: now, at: now - hour}, weekly: {percent: 30, at: now - 6 * day}});
  store.keep('codex', {fivehour: {percent: 20, at: now - 6 * hour}, weekly: {percent: 20, at: now - 8 * day}});
  const [claude, codex] = await accountViews(runtime(), store, [], now);
  assert.deepEqual(claude!.limits[0], {fivehour: {readAt: iso(now - hour)},
    weekly: {usedPercent: 30, resetsAt: null, validUntil: iso(now + day), readAt: iso(now - 6 * day)}});
  assert.deepEqual(codex!.limits[0], {fivehour: {readAt: iso(now - 6 * hour)}, weekly: {readAt: iso(now - 8 * day)}});
});

test('this PC: what the existing reading and the Claude hook give is kept, and the made up AGY reset is not shown', async t => {
  const store = new UsageStore(folder(t));
  const at = now - 60_000;
  const pc = runtime({
    codex: {status: 'partial', fivehour: {usedPercent: 18, resetsAt: iso(now + hour), readAt: iso(at)}, weekly: {stale: true, readAt: iso(at)}},
    claude: {status: 'unavailable', fivehour: null, weekly: null},
    'agy-gemini': {status: 'ok', fivehour: {usedPercent: 0, resetsAt: iso(at + 600_000), readAt: iso(at)},
      weekly: {usedPercent: 12, resetsAt: iso(now + day), readAt: iso(at)}},
  }, {claude: {fiveHour: {usedPercent: 28, resetsAt: (now + 2 * hour) / 1000}, weekly: null, readAt: iso(at), terminalId: 'private'}});
  await keepPcReadings(pc, store);
  const [claude, codex, agy] = await accountViews(pc, store, [], now);
  assert.deepEqual(claude!.limits[0]!.fivehour, {usedPercent: 28, resetsAt: iso(now + 2 * hour), validUntil: iso(now + 2 * hour), readAt: iso(at)});
  assert.equal(claude!.limits[0]!.weekly, null);
  assert.equal(codex!.limits[0]!.weekly, null, 'a reading without a number is not kept');
  assert.deepEqual(agy!.limits[0]!.fivehour, {usedPercent: 0, resetsAt: null, validUntil: iso(at + 600_000), readAt: iso(at)});
  assert.equal((agy!.limits[0]!.weekly as {resetsAt: string}).resetsAt, iso(now + day));
});

test('a block shows with its real reset time only, from every project, and Codex containers are this PC', async t => {
  const dir = folder(t), a = join(dir, 'a'), b = join(dir, 'b'), store = new UsageStore(dir);
  org(a, ['account:one', 'account:two', 'account:three']);
  const blocks = (data: string) => new AccountBlocks(join(data, 'teams', 'account-blocks.dat'));
  await blocks(a).block({account: 'account:one', agent: 'claude', at: now, resetAt: now + hour, reason: 'limit'});
  await blocks(a).block({account: 'account:two', agent: 'claude', at: now, reason: 'limit'});
  await blocks(a).block({account: 'account:three', agent: 'claude', at: now - day, resetAt: now - 1, reason: 'limit'});
  await blocks(b).block({account: 'account:one', agent: 'claude', at: now, resetAt: now + 2 * hour, reason: 'limit'});
  await blocks(b).block({account: 'codex-pc', agent: 'codex', at: now, resetAt: now + hour, reason: 'limit'});
  const done = store.begin('codex');
  const views = await accountViews(runtime(), store, [a, b], now);
  done();
  assert.deepEqual(views.map(v => v.blockedUntil), [undefined, iso(now + 2 * hour), null, undefined, iso(now + hour), undefined]);
  assert.equal(views[4]!.inUse, true);
  writeFileSync(join(b, 'teams', 'account-blocks.dat'), 'broken');
  assert.equal((await accountViews(runtime(), store, [a, b], now))[1]!.blockedUntil, iso(now + hour));
});

test('the usage route adds the accounts from the app data folder, and nothing without one', async t => {
  const dir = folder(t), root = join(dir, 'repo');
  mkdirSync(root);
  const server = async (layoutFile?: string) => {
    const manager = new RuntimeManager({providers: [], layoutFile, usageLimits: {spawn: () => {throw Error('no process in this test');}}});
    const world = createWorldServer({store: new WorldStore(), runtime: manager});
    t.after(() => {manager.close(); world.closeAllConnections(); world.close();});
    await manager.initialize();
    await new Promise<void>(done => world.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(world.address() as {port: number}).port}`;
    const {token} = await (await fetch(base + '/api/bootstrap')).json() as {token: string};
    const read = async () => await (await fetch(base + '/api/workplace/usage-limits', {headers: {'X-Agent-World-Token': token}})).json() as UsageLimitsView;
    return {manager, read};
  };
  assert.equal((await (await server()).read()).ais, undefined);

  const {manager, read} = await server(join(dir, 'workplace.json'));
  await manager.addProject({name: '가게', rootCwd: root});
  const own = projectData(dir, manager.projectList()[0]!.id);
  org(own, ['account:owen-work']);
  usageStore(dir).keep('account:owen-work', {fivehour: {percent: 25, resetAt: Date.now() + hour, at: Date.now()}});
  const view = await read();
  assert.deepEqual(logins(view.ais!).map(v => v.label), ['이 컴퓨터', '계정 2', '이 컴퓨터', '이 컴퓨터']);
  assert.equal((logins(view.ais!)[1]!.limits[0]!.fivehour as {usedPercent: number}).usedPercent, 25);
  assert.doesNotMatch(JSON.stringify(view) + saved(dir), /owen|account:/);
});
