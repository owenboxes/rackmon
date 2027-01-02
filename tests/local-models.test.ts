import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createLocalModels, fitOf, prepareModel, type LocalModelOptions} from '../backend/local-models.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
import {MODEL_CATALOG} from '../shared/model-catalog.js';
import type {ModelsView} from '../shared/models.js';
import {fakeOllama} from './fakes/ollama.js';

const GB = 1e9;
const granite = {name: 'granite4.2:3b', size: 2.2 * GB, digest: 'aaaaaaaaaaaaaaaa', capabilities: ['completion', 'tools', 'thinking']};
const ornith = {name: 'ornith-1.5:9b', size: 6.55 * GB, digest: 'bbbbbbbbbbbbbbbb', capabilities: ['completion', 'tools', 'vision'], context: 262144};

async function setup(t: TestContext, models: Parameters<typeof fakeOllama>[0] = [], more: Partial<LocalModelOptions> = {}) {
  const fake = await fakeOllama(models), data = await mkdtemp(join(tmpdir(), 'local-models-'));
  const options: LocalModelOptions = {data: join(data, 'models'), ollama: fake.url, lmstudio: fake.url, huggingFace: null,
    gpu: async () => ({name: 'Test GPU', total: 8 * GB, free: 6 * GB}), memory: () => 16 * GB, freeMemory: () => 100 * GB, diskFree: async () => 100 * GB,
    installed: () => false, ...more};
  const made: ReturnType<typeof createLocalModels>[] = [];
  const service = () => {made.push(createLocalModels(options)); return made.at(-1)!;};
  t.after(async () => {
    await Promise.all(made.map(s => s.close()));
    await fake.close();
    await rm(data, {recursive: true, force: true});
  });
  return {fake, data, options, service, models: service()};
}
const row = (view: ModelsView, id: string) => view.models.find(m => m.id === id)!;
const until = async (ready: () => unknown) => {
  // By the clock: the whole suite runs many heavy tests at once.
  for (const end = Date.now() + 30_000; Date.now() < end;) {if (await ready()) return; await delay(5);}
  assert.fail('timed out');
};
const refused = (status: number, code: string) => (error: any) => {
  assert.equal(`${error.status} ${error.code}`, `${status} ${code}`, error.message);
  assert.match(error.message, /[가-힣]/);
  return true;
};

test('the catalog states unknown facts as null and cites its sources', () => {
  assert.equal(new Set(MODEL_CATALOG.map(m => m.id)).size, MODEL_CATALOG.length);
  for (const m of MODEL_CATALOG) {
    assert.deepEqual(m.sources, [`https://ollama.com/library/${m.id}`, `https://huggingface.co/${m.huggingFace}`]);
    assert.ok(m.scores.every(s => s.label.ko && s.label.en && s.by), m.id);
    assert.equal(m.released.basis === 'registered', ['lfm3:1.7b', 'mimo-v2.6:9b'].includes(m.id), m.id);
  }
  assert.deepEqual(MODEL_CATALOG.filter(m => m.coding).map(m => [m.id, m.coding!.passed, m.coding!.runs]),
    [['qwen3.5:4b', 4, 6], ['qwen3.5:9b', 4, 6], ['ornith-1.5:9b', 6, 6], ['granite4.2:3b', 2, 6]]);
  const q4 = MODEL_CATALOG.find(m => m.id === 'qwen3.5:4b')!;
  assert.ok(q4, 'qwen3.5:4b is in the catalog');
  assert.equal(q4.use, 'summary');
  assert.equal(q4.vision, true);
  assert.equal(q4.bytes, 3_324_173_757);
  assert.equal(q4.maker, 'Alibaba (Qwen)');
  assert.equal(q4.license.name, 'Apache 2.0');
  assert.equal(q4.context, 256 * 1024);
  assert.equal(q4.huggingFace, 'Qwen/Qwen3.5-4B');
  assert.equal(q4.likes?.count, 1486);
  assert.equal(q4.likes?.readAt, '2027-01-01');
  const gr = MODEL_CATALOG.find(m => m.id === 'granite4.2:3b')!;
  assert.match(gr.summary.ko, /8.*2/);
  assert.match(gr.summary.en, /2\s+of\s+8/i);
});

test('fit by free graphics memory on 8, 12, 16, 24 GB and without a card', () => {
  const needs = [4.5, 7.9, 16.5, 20.5, 67.5].map(n => n * GB);
  const on = (free: number | null, memory: number) => needs.map(need => fitOf(need, free === null ? null : {free: free * GB}, memory * GB));
  assert.deepEqual(on(6, 16), ['good', 'fair', 'slow', 'hard', 'hard']);
  assert.deepEqual(on(11, 32), ['good', 'good', 'fair', 'slow', 'hard']);
  assert.deepEqual(on(15, 32), ['good', 'good', 'fair', 'fair', 'hard']);
  assert.deepEqual(on(23, 64), ['good', 'good', 'good', 'good', 'slow']);
  assert.deepEqual(on(null, 16), ['slow', 'slow', 'hard', 'hard', 'hard']);
  assert.deepEqual(on(null, 128), ['slow', 'slow', 'slow', 'slow', 'slow']);
  assert.equal(fitOf(null, {free: 6 * GB}, 16 * GB), 'unknown');
});

test('lists installed models, never cloud, remote or our own copies, and recommends per use', async t => {
  const {fake, models} = await setup(t, [granite, ornith,
    {name: 'aw32k-granite4.2-3b-latest-00000000:aaaaaaaaaaaa', size: 1, digest: 'c'},
    {name: 'gpt-oss:120b-cloud', size: 1, digest: 'd'}, {name: 'big:cloud', size: 1, digest: 'e'},
    {name: 'far:1b', size: 1, digest: 'f', remote_model: 'x', remote_host: 'https://example.test'},
    {name: 'mine:7b', size: 4 * GB, digest: 'g', capabilities: ['completion', 'vision']}]);
  fake.state.lm = [{type: 'llm', key: 'lm/one', size_bytes: 3 * GB, max_context_length: 8192, capabilities: {vision: true, trained_for_tool_use: false}},
    {type: 'embedding', key: 'lm/embed', size_bytes: 1}];
  const view = await models.view();
  assert.deepEqual(view.models.map(m => m.id), [...MODEL_CATALOG.map(m => m.id), 'mine:7b', 'lm/one']);
  assert.deepEqual(view.servers, [{id: 'ollama', state: 'ready', version: '0.40.26'}, {id: 'lmstudio', state: 'ready', version: null}]);
  assert.deepEqual(row(view, 'ornith-1.5:9b').installed, {bytes: 6.55 * GB, vision: true, tools: true, context: 262144});
  assert.deepEqual([row(view, 'granite4.2:3b').fit, row(view, 'ornith-1.5:9b').fit], ['good', 'fair']);
  assert.equal(row(view, 'mine:7b').info, null);
  assert.equal(row(view, 'mine:7b').installed!.tools, false);
  assert.equal(row(view, 'lm/one').server, 'lmstudio');
  assert.deepEqual(view.recommended.map(r => [r.use, r.model]), [['chat', 'qwen3.5:9b'], ['summary', 'qwen3.5:4b'], ['coding', 'ornith-1.5:9b']]);
  assert.ok(view.recommended.every(r => r.why.ko && r.why.en));
});

test('granite4.2:3b is never recommended for summary across GPU sizes and without a GPU', async t => {
  for (const gpuFree of [null, 2, 4, 5.5, 6, 11, 15, 23]) {
    const {models} = await setup(t, [], {
      gpu: async () => gpuFree === null ? null : {name: 'Test GPU', total: Math.max(8, gpuFree + 2) * GB, free: gpuFree * GB},
      memory: () => 32 * GB,
    });
    const summary = (await models.view()).recommended.find(r => r.use === 'summary')!;
    assert.notEqual(summary.model, 'granite4.2:3b', `gpuFree=${gpuFree}`);
    if (gpuFree === null || gpuFree >= 6) assert.equal(summary.model, 'qwen3.5:4b', `gpuFree=${gpuFree}`);
  }
});

test('memory of a loaded model counts as free; nothing is recommended when nothing fits; server states', async t => {
  const {fake, options, models} = await setup(t, [granite], {gpu: async () => ({name: 'g', total: 8 * GB, free: 1 * GB})});
  fake.state.loaded = [{name: granite.name, size: 5 * GB, size_vram: 5 * GB, context_length: 32768}];
  assert.equal((await models.view()).pc.gpu!.free, 6 * GB);

  const small = createLocalModels({...options, gpu: async () => null, memory: () => 4 * GB, ollama: 'http://127.0.0.1:1', lmstudio: 'http://127.0.0.1:1', installed: id => id === 'ollama'});
  t.after(() => small.close());
  const view = await small.view();
  assert.deepEqual(view.servers.map(s => s.state), ['stopped', 'missing']);
  assert.ok(view.recommended.every(r => r.model === null));
  assert.ok(view.models.every(m => m.installed === null));
  await assert.rejects(small.download('lfm3:1.7b'), refused(409, 'NO_SERVER'));
});

test('download: progress, one at a time, stop, restart, continue, finish', async t => {
  const {fake, service, models} = await setup(t);
  await models.download('lfm3:1.7b');
  await until(() => fake.state.pulls.length);
  const first = fake.state.pulls[0]!;
  first.send({status: 'pulling', digest: 'sha256:1', total: 1.7 * GB, completed: 0.5 * GB});
  await until(async () => row(await models.view(), 'lfm3:1.7b').download?.done === 0.5 * GB);
  assert.equal(row(await models.view(), 'lfm3:1.7b').installed, null);
  await models.download('lfm3:1.7b');
  await assert.rejects(models.download('other'), refused(409, 'BUSY'));
  await assert.rejects(models.remove('lfm3:1.7b', true), refused(409, 'BUSY'));
  await models.stop('lfm3:1.7b');
  await until(() => first.closed);
  let shown = row(await models.view(), 'lfm3:1.7b');
  assert.deepEqual([shown.download!.state, shown.download!.done, shown.installed], ['stopped', 0.5 * GB, null]);
  await models.close();

  const again = service();
  shown = row(await again.view(), 'lfm3:1.7b');
  assert.equal(shown.download!.state, 'stopped');
  await again.download('lfm3:1.7b');
  await until(() => fake.state.pulls.length === 2);
  fake.state.pulls[1]!.finish({size: 1.7 * GB});
  await again.settled();
  shown = row(await again.view(), 'lfm3:1.7b');
  assert.equal(shown.download, null);
  assert.equal(shown.installed!.bytes, 1.7 * GB);
});

test('a download that errors, ends early or is cut off is failed or stopped, never installed', async t => {
  const {fake, service, models} = await setup(t);
  const pull = async (name: string, end: (p: (typeof fake.state.pulls)[number]) => void) => {
    const count = fake.state.pulls.length;
    await models.download(name);
    await until(() => fake.state.pulls.length > count);
    end(fake.state.pulls.at(-1)!);
    await models.settled();
    const shown = (await models.view()).models.find(m => m.id === name)!;
    assert.equal(shown.installed, null);
    return shown.download!;
  };
  let failed = await pull('nothing:1b', p => p.res.end(JSON.stringify({error: 'pull model manifest: file does not exist'}) + '\n'));
  assert.equal(failed.state, 'failed');
  assert.match(failed.reason!, /이름/);
  failed = await pull('lfm3:1.7b', p => p.res.end(JSON.stringify({status: 'pulling', digest: 'x', total: 10, completed: 10}) + '\n'));
  assert.equal(failed.state, 'failed');
  failed = await pull('lies:1b', p => p.res.end(JSON.stringify({status: 'success'}) + '\n'));
  assert.equal(failed.state, 'failed');
  failed = await pull('far:1b', p => p.finish({remote_host: 'https://example.test'}));
  assert.match(failed.reason!, /외부/);
  assert.equal(fake.state.models.length, 0);

  await models.download('cut:1b');
  await until(() => fake.state.pulls.some(p => p.name === 'cut:1b'));
  await models.close();
  assert.equal((await service().view()).models.find(m => m.id === 'cut:1b')!.download!.state, 'stopped');
});

test('download checks the disk first and again when the size appears; bad names are refused', async t => {
  let free = 4 * GB;
  const {fake, models} = await setup(t, [], {diskFree: async () => free});
  await assert.rejects(models.download('lfm3:1.7b'), refused(409, 'NO_SPACE'));
  assert.equal(fake.state.pulls.length, 0);
  assert.equal(row(await models.view(), 'lfm3:1.7b').download, null);
  await models.download('unlisted:7b');
  await until(() => fake.state.pulls.length);
  fake.state.pulls[0]!.send({status: 'pulling', digest: 'x', total: 5 * GB, completed: 0});
  await models.settled();
  const shown = (await models.view()).models.find(m => m.id === 'unlisted:7b')!;
  assert.equal(shown.download!.state, 'failed');
  assert.match(shown.download!.reason!, /디스크/);

  free = 100 * GB;
  for (const name of ['gpt-oss:120b-cloud', 'x:cloud', 'X:CLOUD', 'y-cloud', 'evil.test/ns/model', '../x', 'a b', '', 'aw32k-x:1', 'http://x/y', 5]) {
    await assert.rejects(models.download(name), refused(400, 'INVALID'), String(name));
  }
  assert.equal(fake.state.pulls.length, 1);
});

test('a continued download is checked against the disk like a new one', async t => {
  const {fake, models} = await setup(t, [], {diskFree: async () => 7 * GB});
  await models.download('library/seeing:7b');
  await until(() => fake.state.pulls.length);
  assert.equal(fake.state.pulls[0]!.name, 'seeing:7b');
  fake.state.pulls[0]!.send({status: 'pulling', digest: 'part', total: 1 * GB, completed: 1 * GB});
  fake.state.pulls[0]!.send({status: 'pulling', digest: 'model', total: 5 * GB, completed: 0});
  await models.settled();
  await assert.rejects(models.download('seeing:7b'), refused(409, 'NO_SPACE'));
  assert.equal(fake.state.pulls.length, 1);
  assert.equal((await models.view()).models.find(m => m.id === 'seeing:7b')!.download!.state, 'failed');
});

test('prepareModel makes a 32K name once, reports the real length and follows a new download', async t => {
  const {fake, models} = await setup(t, [granite, {...ornith, name: 'tiny:1b', context: 8192}]);
  const [a, b] = await Promise.all([models.prepareModel('granite4.2:3b'), models.prepareModel('granite4.2:3b')]);
  assert.deepEqual(a, b);
  assert.match(a.name, /^aw32k-[a-z0-9._-]+:aaaaaaaaaaaa$/);
  assert.equal(a.context, 32768);
  await prepareModel('granite4.2:3b', {ollama: fake.url, gpu: async () => null, freeMemory: () => 100 * GB});
  assert.equal(fake.state.calls.filter(c => c.path === '/api/create').length, 1);
  assert.equal((await models.prepareModel('tiny:1b')).context, 8192);
  assert.ok(!(await models.view()).models.some(m => m.id.startsWith('aw32k-')));

  fake.state.models.find(m => m.name === granite.name)!.digest = 'cccccccccccccccc';
  const next = await models.prepareModel('granite4.2:3b');
  assert.match(next.name, /:cccccccccccc$/);
  assert.ok(!fake.state.models.some(m => m.name === a.name));
  await assert.rejects(models.prepareModel('absent:1b'), refused(404, 'NOT_FOUND'));
  await assert.rejects(models.prepareModel('x:cloud'), refused(400, 'INVALID'));
});

// A mac shares its memory with the graphics, so nothing of the graphics memory is added and more is missing there.
for (const {platform, missing, other} of [{platform: 'win32', missing: /1\.4GB/, other: 2}, {platform: 'darwin', missing: /6\.4GB/, other: 7}] as const)
test('before a load the memory free now counts, with what a loaded model gives back; the rating does not move (' + platform + ')', async t => {
  let free = 100 * GB;
  const {fake, models} = await setup(t, [ornith], {platform, gpu: async () => ({name: 'g', total: 8 * GB, free: 5 * GB}), freeMemory: () => free});
  const fit = row(await models.view(), ornith.name).fit;
  free = 1 * GB;
  assert.equal(row(await models.view(), ornith.name).fit, fit);
  const short = (e: any) => refused(409, 'NO_SPACE')(e) && missing.test(e.message) && /다른 프로그램/.test(e.message);
  await assert.rejects(models.prepareModel(ornith.name), short);
  await assert.rejects(models.test(ornith.name), short);
  assert.ok(!fake.state.calls.some(c => ['/api/create', '/api/generate', '/api/chat'].includes(c.path)));
  fake.state.loaded = [{name: 'other:1b', size: other * GB, size_vram: 1 * GB, context_length: 4096}];
  assert.equal((await models.prepareModel(ornith.name)).context, 32768);
});

test('a model the server reports as remote is never prepared, tested or sent anything', async t => {
  const {fake, models} = await setup(t, [{name: 'far:1b', size: 1, digest: 'f', remote_host: 'https://example.test'}]);
  await assert.rejects(models.prepareModel('far:1b'), refused(400, 'INVALID'));
  await assert.rejects(models.test('far:1b'), refused(404, 'NOT_FOUND'));
  assert.ok(!fake.state.calls.some(c => ['/api/create', '/api/generate', '/api/chat'].includes(c.path)));
});

test('test run: measured values are kept, the model is unloaded, failure is not success', async t => {
  const {fake, service, models} = await setup(t, [granite]);
  await models.test('granite4.2:3b');
  assert.equal(row(await models.view(), 'granite4.2:3b').testing, true);
  await models.settled();
  const shown = row(await models.view(), 'granite4.2:3b');
  assert.equal(shown.testError, null);
  const {at, ...measured} = shown.measured!;
  assert.ok(Date.parse(at));
  assert.deepEqual(measured, {tokensPerSecond: 50, gpuPercent: 50, context: 32768, tools: {passed: 3, of: 5}});
  assert.equal(shown.needBytes, 4.4 * GB + 5e8);
  assert.deepEqual(fake.state.loaded, []);
  assert.ok(fake.state.calls.filter(c => c.path === '/api/chat').every(c => c.body.think === false && c.body.options.num_ctx === undefined));
  assert.equal(row(await service().view(), 'granite4.2:3b').measured!.tokensPerSecond, 50);

  fake.state.failChat = true;
  await models.test('granite4.2:3b');
  await models.settled();
  assert.match(row(await models.view(), 'granite4.2:3b').testError!, /실패/);
  assert.deepEqual(fake.state.loaded, []);
});

test('delete: teams are asked about, a running turn is refused, our copy goes with it', async t => {
  let busy = 0;
  const root = await mkdtemp(join(tmpdir(), 'local-models-org-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const file = join(root, 'org.json');
  await writeFile(file, JSON.stringify({version: 1, tenants: [{teams: [{id: 't', name: '화면 팀', members: [{agent: 'opencode', model: 'ornith-1.5:9b'}]}]}]}));
  const {fake, models} = await setup(t, [granite, ornith], {busy: () => busy, organisations: () => [{project: '내 앱', file}, {project: 'empty', file: join(root, 'none.json')}]});
  assert.deepEqual(row(await models.view(), 'ornith-1.5:9b').usedBy, [{project: '내 앱', team: '화면 팀'}]);
  await models.prepareModel('ornith-1.5:9b');
  await assert.rejects(models.remove('ornith-1.5:9b', false), (e: any) => refused(409, 'IN_USE')(e) && e.message.includes('내 앱 · 화면 팀'));
  busy = 1;
  await assert.rejects(models.remove('ornith-1.5:9b', true), refused(409, 'BUSY'));
  await assert.rejects(models.test('ornith-1.5:9b'), refused(409, 'BUSY'));
  busy = 0;
  await models.remove('ornith-1.5:9b', true);
  assert.deepEqual(fake.state.models.map(m => m.name), [granite.name]);

  await writeFile(file, '{broken');
  const fresh = createLocalModels({data: join(root, 'data'), ollama: fake.url, lmstudio: fake.url, huggingFace: null, organisations: () => [{project: 'p', file}]});
  t.after(() => fresh.close());
  await assert.rejects(fresh.remove('granite4.2:3b', false), refused(409, 'IN_USE'));
  await assert.rejects(fresh.remove('absent:1b', true), refused(404, 'NOT_FOUND'));
  assert.equal(fake.state.models.length, 1);
});

test('delete is refused while the model is tested; only the record of a stopped download is removed', async t => {
  const {fake, models} = await setup(t, [granite]);
  await models.test('granite4.2:3b');
  await assert.rejects(models.remove('granite4.2:3b', true), refused(409, 'BUSY'));
  await models.settled();
  await models.download('lfm3:1.7b');
  await until(() => fake.state.pulls.length);
  await models.stop('lfm3:1.7b');
  await models.remove('lfm3:1.7b', false);
  assert.equal(row(await models.view(), 'lfm3:1.7b').download, null);
  await assert.rejects(models.stop('lfm3:1.7b'), refused(404, 'NOT_FOUND'));
});

test('likes are read once a day, only after the screen asked, and send nothing about the user', async t => {
  const {fake, options} = await setup(t);
  const models = createLocalModels({...options, huggingFace: fake.url + '/hf'});
  t.after(() => models.close());
  const server = createWorldServer({store: new WorldStore(), models});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(done => {server.closeAllConnections(); server.close(() => done());}));
  const url = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const {token} = await (await fetch(url + '/api/bootstrap')).json() as {token: string};
  const asked = () => fake.state.calls.filter(c => c.path.startsWith('/hf/'));
  const get = async () => (await (await fetch(url + '/api/models', {headers: {'x-agent-world-token': token}})).json()) as ModelsView;
  await models.view();
  assert.equal(asked().length, 0);
  await get();
  await models.settled();
  assert.equal(row(await get(), 'lfm3:1.7b').info!.likes!.count, 7);
  await models.settled();
  assert.match(await readFile(join(options.data, 'likes.json'), 'utf8'), /openai\/gpt-oss-120b/);
  assert.equal(asked().length, MODEL_CATALOG.length);
});

test('routes: token, origin, method, body and error codes', async t => {
  const {models} = await setup(t, [granite]);
  const server = createWorldServer({store: new WorldStore(), models});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(done => {server.closeAllConnections(); server.close(() => done());}));
  const url = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const {token} = await (await fetch(url + '/api/bootstrap')).json() as {token: string};
  const auth = {'x-agent-world-token': token, origin: url, 'content-type': 'application/json'};
  const ask = async (method: string, path: string, body?: string, headers: Record<string, string> = auth) => {
    const response = await fetch(url + path, {method, headers, body});
    return [response.status, (await response.json() as {code?: string}).code];
  };
  assert.deepEqual(await ask('GET', '/api/models'), [200, undefined]);
  assert.deepEqual(await ask('GET', '/api/models', undefined, {}), [403, 'FORBIDDEN']);
  assert.deepEqual(await ask('POST', '/api/models/delete', '{"model":"x"}', {'x-agent-world-token': token, 'content-type': 'application/json'}), [403, 'FORBIDDEN']);
  assert.deepEqual(await ask('POST', '/api/models/delete', '{"model":"x"}', {...auth, origin: 'https://evil.test'}), [403, undefined]);
  assert.deepEqual(await ask('DELETE', '/api/models'), [405, 'METHOD']);
  assert.deepEqual(await ask('GET', '/api/models/test'), [405, 'METHOD']);
  assert.deepEqual(await ask('POST', '/api/models/nope', '{}'), [404, 'NOT_FOUND']);
  assert.deepEqual(await ask('POST', '/api/models/test', '{}', {...auth, 'content-type': 'text/plain'}), [415, 'CONTENT_TYPE']);
  assert.deepEqual(await ask('POST', '/api/models/test', '{'), [400, 'INVALID']);
  assert.deepEqual(await ask('POST', '/api/models/test', '{"model":"x","confirmed":true}'), [400, 'INVALID']);
  assert.deepEqual(await ask('POST', '/api/models/delete', '{"model":"x","confirmed":"yes"}'), [400, 'INVALID']);
  assert.deepEqual(await ask('POST', '/api/models/test', JSON.stringify({model: 'x'.repeat(5000)})), [413, 'TOO_LARGE']);
  assert.deepEqual(await ask('POST', '/api/models/download/stop', '{"model":"granite4.2:3b"}'), [404, 'NOT_FOUND']);
  assert.deepEqual(await ask('POST', '/api/models/test', '{"model":"granite4.2:3b"}'), [200, undefined]);
  await models.settled();
});

for (const [gb, wired, expected] of [[16, 0, 16 * 2 / 3], [36, 0, 24], [48, 0, 36], [48, 8192, 8192 * 1048576 / GB]])
test(`Mac shared memory estimate ${gb}/${wired}`, async t => {
  const {fake, models} = await setup(t, [granite], {platform: 'darwin', gpu: undefined, memory: () => gb * GB,
    command: async (file, args) => file.endsWith('system_profiler')
      ? JSON.stringify({SPDisplaysDataType: [{sppci_model: 'Apple M4 Pro', sppci_cores: '20'}]})
      : args.includes('hw.memsize') ? String(gb * GB) : args.includes('iogpu.wired_limit_mb') ? String(wired) : 'Apple M4 Pro'});
  fake.state.loaded = [{name: 'other', size: 3 * GB, size_vram: 3 * GB, context_length: 32768}];
  const view = await models.view(), gpu = view.pc.gpu!;
  assert.equal(gpu.name, 'Apple M4 Pro');
  assert.equal(gpu.shared, true);
  assert.equal(gpu.cores, 20);
  assert.ok(Math.abs(gpu.total - expected * GB) < 1);
  assert.equal(gpu.free, gpu.total);
  assert.equal(row(view, granite.name).fit, 'good');
  assert.equal(fitOf(gpu.total + 1, gpu, gb * GB), 'hard');
  await assert.rejects(prepareModel(granite.name, {ollama: fake.url, platform: 'darwin', freeMemory: () => 1,
    gpu: async () => gpu}), refused(409, 'NO_SPACE'));
  assert.ok(!fake.state.calls.some(c => c.path === '/api/create'));
});

test('Intel Mac shows GPU name with CPU fit; failed Mac commands fall back to memory', async t => {
  for (const fail of [false, true]) {
    const {models} = await setup(t, [granite], {platform: 'darwin', gpu: undefined,
      command: async (file, args) => {
        if (fail) throw new Error('unavailable');
        return file.endsWith('system_profiler') ? JSON.stringify({SPDisplaysDataType: [{sppci_model: 'Intel Iris Plus'}]})
          : args.includes('hw.memsize') ? String(16 * GB) : 'Intel Core i5';
      }});
    const view = await models.view();
    assert.equal(view.pc.memory, 16 * GB);
    assert.equal(view.pc.gpu?.name ?? null, fail ? null : 'Intel Iris Plus');
    assert.equal(view.pc.gpu?.shared, undefined);
    assert.equal(row(view, granite.name).fit, 'slow');
  }
});

test('Mac optional wired limit and GPU cores may be unavailable', async t => {
  const bytes = 36 * 1073741824;
  const {models} = await setup(t, [], {platform: 'darwin', gpu: undefined, memory: () => bytes,
    command: async (file, args) => {
      if (args.includes('iogpu.wired_limit_mb')) throw new Error('missing sysctl');
      return file.endsWith('system_profiler') ? '{"SPDisplaysDataType":[{"sppci_model":"Apple M4"}]}'
        : args.includes('hw.memsize') ? String(bytes) : 'Apple M4';
    }});
  const gpu = (await models.view()).pc.gpu!;
  assert.equal(gpu.total, bytes * 2 / 3);
  assert.equal(gpu.cores, undefined);
  assert.equal(gpu.shared, true);
});
