// sbx, the registry and the bundle are all fakes here. No sandbox is made and no image is pulled.
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Admission} from '../backend/admission.js';
import {createAgentUpdates, createContainerClis, imageVersion, type ContainerOptions} from '../backend/agent-updates.js';

const DAY = 86400000, GB = 2 ** 30;
const name = (letter: string) => 'aw-' + letter.repeat(32);

function setup(t: TestContext) {
  const appData = mkdtempSync(join(tmpdir(), 'aw-containers-'));
  t.after(() => rmSync(appData, {recursive: true, force: true}));
  mkdirSync(join(appData, 'sandboxes'));
  const world = {
    current: {claude: '2.1.358', codex: '0.180.0'} as {claude: string; codex: string} | null,
    latest: {claude: '2.1.360', codex: '0.180.0'} as {claude: string; codex: string} | null,
    result: 'switched' as 'switched' | 'same', ready: true, free: 100 * GB, memory: 64 * GB, now: Date.UTC(2027, 0, 1),
    /** Runs after the n-th temporary sandbox of a refresh was admitted. */
    during: async (_stage: number) => {},
    calls: [] as string[], lookups: 0,
  };
  const record = (sandbox: string) => join(appData, 'sandboxes', sandbox);
  const box: ContainerOptions['box'] = {
    available: async () => {world.calls.push('available'); return world.ready;},
    status: async () => 'absent',
    remove: async sandbox => {world.calls.push('remove ' + sandbox); unlinkSync(record(sandbox));},
    recoverCreate: async sandbox => {world.calls.push('recover ' + sandbox); unlinkSync(record(sandbox) + '.creating');},
  };
  const tools: ContainerOptions['tools'] = {
    versions: async () => world.current,
    refresh: async (admission?: Admission) => {
      for (let stage = 1; stage <= 3; stage++) {
        const reservation = await admission!.reserve({tenant: 'linux-tools', teamsRunning: null});
        if (!reservation.ok) throw new Error('Linux 도구 준비 대기 중입니다. ' + reservation.reason);
        world.calls.push('create ' + stage);
        try {await world.during(stage);} finally {await admission!.release(reservation.name);}
      }
      if (world.result === 'switched') world.current = world.latest ?? {claude: '2.1.360', codex: '0.180.0'};
      return world.result;
    },
  };
  const make = (more: Partial<ContainerOptions> = {}) => createContainerClis({appData, box, tools,
    latest: async image => {world.lookups++; return world.latest?.[image] ?? null;}, free: async () => world.free,
    capacity: () => ({freeBytes: world.memory, cpus: 64}), now: () => world.now, pause: async () => {}, ...more});
  const creates = () => world.calls.filter(call => call.startsWith('create')).length;
  const team = (pid = process.pid, running = false) => writeFileSync(join(appData, 'admission.json'),
    JSON.stringify([{name: name('f'), tenant: 'team', pid, running, cpus: 1, memoryGB: 1, version: 'v'}]));
  return {appData, world, make, creates, team, record};
}

test('nothing is looked up or started without consent, without a bundle or without a running sbx', async t => {
  const {world, make} = setup(t);
  const containers = make();
  await containers.check(false);
  assert.deepEqual([world.calls, world.lookups], [[], 0]);
  world.current = null;
  await containers.check(true);
  assert.deepEqual([world.calls, world.lookups, await containers.view()], [[], 0, null]);
  world.current = {claude: '2.1.358', codex: '0.180.0'};
  world.ready = false;
  await containers.check(true);
  assert.deepEqual([world.calls, world.lookups], [['available'], 0]);
});

test('a newer official image is taken once, and the next try waits a day', async t => {
  const {world, make, creates} = setup(t);
  const containers = make();
  assert.equal((await containers.view())!.status, 'unchecked');
  await containers.check(true);
  assert.equal(creates(), 3);
  assert.deepEqual(await containers.view(), {claude: '2.1.360', codex: '0.180.0', available: {claude: '2.1.360', codex: '0.180.0'},
    status: 'updated', reason: null, checkedAt: new Date(world.now).toISOString()});
  world.latest = {claude: '2.1.361', codex: '0.180.0'};
  world.calls.length = 0;
  world.now += DAY - 1;
  await containers.check(true);
  // The day is kept in a file, so a restart does not try again either.
  await make().check(true);
  assert.deepEqual(world.calls, []);
  world.now += 2;
  await containers.check(true);
  assert.equal(creates(), 3);
});

test('two checks at once make one refresh', async t => {
  const {make, creates} = setup(t);
  const containers = make();
  await Promise.all([containers.check(true), containers.check(true)]);
  assert.equal(creates(), 3);
});

test('an image that is not newer, or older for one CLI, is left alone', async t => {
  const {world, make, creates} = setup(t);
  const containers = make();
  for (const latest of [{claude: '2.1.358', codex: '0.180.0'}, {claude: '2.1.360', codex: '0.179.0'}]) {
    world.latest = latest;
    await containers.check(true);
    assert.equal(creates(), 0);
    assert.equal((await containers.view())!.status, 'latest');
  }
});

test('when the registry says nothing it tries at most once a week', async t => {
  const {world, make, creates} = setup(t);
  world.latest = null;
  world.result = 'same';
  const containers = make();
  await containers.check(true);
  assert.equal(creates(), 3);
  assert.equal((await containers.view())!.status, 'latest');
  world.now += 7 * DAY - 1;
  await containers.check(true);
  assert.equal(creates(), 3);
  world.now += 2;
  await containers.check(true);
  assert.equal(creates(), 6);
});

test('it waits, and does not count the day, while a team starts or disk or memory is short', async t => {
  const {world, make, creates, team} = setup(t);
  const containers = make();
  const waiting = async (reason: string) => {
    await containers.check(true);
    const view = (await containers.view())!;
    assert.deepEqual([view.status, view.reason, creates()], ['waiting', reason, 0]);
  };
  team();
  await waiting('team');
  team(process.pid, true);
  world.free = 10 * GB - 1;
  await waiting('disk');
  world.free = 100 * GB;
  world.memory = GB;
  await waiting('memory');
  world.memory = 64 * GB;
  await containers.check(true);
  assert.equal(creates(), 3);
});

test('a later stage waits a while for memory that is not back yet', async t => {
  const {world, make, creates} = setup(t);
  let pauses = 0, returns = 3;
  world.during = async stage => {if (stage === 2) world.memory = GB;};
  const containers = make({pause: async () => {if (++pauses === returns) world.memory = 64 * GB;}});
  await containers.check(true);
  assert.deepEqual([creates(), pauses, (await containers.view())!.status], [3, 3, 'updated']);
  // Memory that stays short ends the try of the day.
  pauses = 0;
  returns = 1000;
  world.latest = {claude: '2.1.361', codex: '0.180.0'};
  world.now += DAY;
  await containers.check(true);
  assert.deepEqual([creates(), pauses, (await containers.view())!.reason], [5, 12, 'memory']);
});

test('a team that starts in the middle stops the refresh, and that counts as the try of the day', async t => {
  const {world, make, creates, team} = setup(t);
  world.during = async stage => {if (stage === 1) team();};
  const containers = make();
  await containers.check(true);
  assert.equal(creates(), 1);
  assert.deepEqual([(await containers.view())!.status, (await containers.view())!.reason], ['waiting', 'team']);
  team(process.pid, true);
  await containers.check(true);
  assert.equal(creates(), 1);
});

test('a failure is shown, keeps the version and is tried again the next day', async t => {
  const {world, make, creates} = setup(t);
  world.during = async stage => {if (stage === 2) throw new Error('샌드박스 작업에 실패했습니다.');};
  const containers = make();
  await containers.check(true);
  assert.deepEqual(await containers.view(), {claude: '2.1.358', codex: '0.180.0', available: {claude: '2.1.360', codex: '0.180.0'},
    status: 'failed', reason: 'failed', checkedAt: new Date(world.now).toISOString()});
  world.during = async () => {};
  world.now += DAY;
  await containers.check(true);
  assert.equal(creates(), 5);
  assert.equal((await containers.view())!.status, 'updated');
});

test('a version that the image did not bring is not pulled for again', async t => {
  const {world, make, creates} = setup(t);
  world.result = 'same';
  const containers = make();
  await containers.check(true);
  assert.deepEqual([(await containers.view())!.status, (await containers.view())!.reason], ['failed', 'nothing']);
  world.now += 2 * DAY;
  await containers.check(true);
  assert.equal(creates(), 3);
  world.latest = {claude: '2.1.361', codex: '0.180.0'};
  await containers.check(true);
  assert.equal(creates(), 6);
});

test('a sandbox left by a run that was cut off is removed first, also without consent', async t => {
  const {appData, world, make, record} = setup(t);
  const dead = spawnSync(process.execPath, ['-e', '']).pid!;
  writeFileSync(record(name('a')), name('a'));
  writeFileSync(record(name('b')) + '.creating', name('b'));
  writeFileSync(record(name('c')), name('c'));
  writeFileSync(join(appData, 'container-clis.json'), JSON.stringify({temps: [{name: name('a'), pid: dead},
    {name: name('b'), pid: dead}, {name: name('c'), pid: process.ppid}, {name: name('d'), pid: dead}]}));
  await make().check(false);
  // The one that was never recorded as created goes from the list without asking sbx.
  assert.deepEqual(world.calls, ['available', 'remove ' + name('a'), 'remove ' + name('b'), 'recover ' + name('b')]);
  const saved = JSON.parse(readFileSync(join(appData, 'container-clis.json'), 'utf8'));
  assert.deepEqual(saved.temps, [{name: name('c'), pid: process.ppid}]);
  assert.equal(existsSync(record(name('c'))), true);
});

test('without fakes, a test can start no refresh', async t => {
  const {appData} = setup(t);
  let lookups = 0;
  const containers = createContainerClis({appData, latest: async () => {lookups++; return '9.9.9';}});
  await containers.check(true);
  assert.equal(lookups, 0);
  assert.equal(await containers.view(), null);
});

test('the registry answer is used only when it names a plain version', async () => {
  const asked: string[] = [];
  const registry = (annotations: unknown, ok = true) => (async (url: string | URL, init?: RequestInit) => {
    asked.push(String(url));
    assert.deepEqual([init!.redirect, init!.credentials], ['error', 'omit']);
    return String(url).startsWith('https://auth.docker.io/') ? new Response(JSON.stringify({token: 'anonymous'})) :
      new Response(JSON.stringify({annotations}), {status: ok ? 200 : 429});
  }) as typeof fetch;
  assert.equal(await imageVersion('claude', registry({'org.opencontainers.image.version': '2.1.360'})), '2.1.360');
  assert.deepEqual(asked, ['https://auth.docker.io/token?service=registry.docker.io&scope=repository:sbx/claude:pull',
    'https://registry-1.docker.io/v2/sbx/claude/manifests/latest']);
  assert.equal(await imageVersion('codex', registry({'org.opencontainers.image.version': 'latest'})), null);
  assert.equal(await imageVersion('codex', registry(undefined)), null);
  assert.equal(await imageVersion('codex', registry({'org.opencontainers.image.version': '1.0.0'}, false)), null);
  assert.equal(await imageVersion('codex', (async () => {throw new Error('offline');}) as typeof fetch), null);
});

test('updates hand the container check the consent, and show the container versions', async t => {
  const {appData} = setup(t);
  const asked: boolean[] = [];
  const containers = {check: async (allowed: boolean) => {asked.push(allowed);}, close() {asked.push(false);},
    view: async () => ({claude: '2.1.358', codex: '0.180.0', available: null, status: 'latest' as const, reason: null, checkedAt: null})};
  const updates = createAgentUpdates({file: join(appData, 'agent-updates.json'), programs: async () => [], containers,
    firstMs: 3600000, everyMs: 3600000});
  t.after(() => updates.close());
  await updates.check();
  assert.deepEqual(asked, [false]);
  await updates.consent(true);
  await updates.check();
  assert.equal(asked.at(-1), true);
  await updates.automatic('claude', false);
  await updates.check();
  assert.equal(asked.at(-1), true);
  await updates.automatic('codex', false);
  await updates.check();
  assert.equal(asked.at(-1), false);
  // While the app is about to quit, no refresh is asked for.
  const before = asked.length;
  updates.hold(true);
  await updates.check();
  assert.equal(asked.length, before);
  updates.hold(false);
  assert.equal((await updates.view()).containers!.claude, '2.1.358');
});
