import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fsPromises, {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {acquireLocalTurn} from '../backend/host-runner.js';
import {createLocalChat, type LocalChatOptions} from '../backend/local-chat.js';
import {createLocalModels, ModelError} from '../backend/local-models.js';
import {CHAT_RULE} from '../backend/top-agent.js';
import type {LocalChatView} from '../shared/conversations.js';
import {fakeOllama} from './fakes/ollama.js';

const MODEL = 'qwen3.5-4b:q4_k_m';

async function until<T>(read: () => T | false | undefined | Promise<T | false | undefined>): Promise<T> {
  for (let i = 0; i < 1000; i++) {
    const value = await read();
    if (value) return value;
    await delay(5);
  }
  assert.fail('did not happen');
}

async function setup(t: TestContext, extra: Partial<LocalChatOptions> = {}) {
  const fake = await fakeOllama([{name: MODEL, size: 1000, digest: 'd1', capabilities: ['completion', 'thinking']}]);
  const root = await mkdtemp(join(tmpdir(), 'local-chat-')), dir = join(root, 'chats');
  const models = createLocalModels({data: join(root, 'models'), ollama: fake.url, lmstudio: fake.url, huggingFace: null,
    gpu: async () => null, freeMemory: () => null, diskFree: async () => null});
  const made: ReturnType<typeof createLocalChat>[] = [];
  const service = (more: Partial<LocalChatOptions> = {}) => {
    made.push(createLocalChat({dir, models, ollama: fake.url, ...extra, ...more}));
    return made.at(-1)!;
  };
  t.after(async () => {
    for (const chat of made) await chat.close();
    // Every turn has been given back: a leak would hang the next test here.
    (await acquireLocalTurn(AbortSignal.timeout(5000)))();
    await models.close();
    await fake.close();
    await rm(root, {recursive: true, force: true, maxRetries: 5});
  });
  const chat = service();
  const send = (id: string, text: string, more: {model?: string; key?: string; create?: boolean} = {}, on = chat) =>
    on.send(id, {model: MODEL, text, key: randomUUID(), create: true, ...more});
  const done = (id: string, on = chat) => until<LocalChatView>(async () => {const view = await on.get(id); return !view.busy && view;});
  /** The nth streaming request to the model server. */
  const asked = (n: number) => until(() => fake.state.chats[n]);
  const file = async (id: string) => JSON.parse(await readFile(join(dir, id + '.json'), 'utf8'));
  return {fake, root, dir, models, chat, service, send, done, asked, file};
}
/** As when another program holds the chat file: no new text can be put in its place, until allow(). */
function hold(t: TestContext) {
  let refused = 0;
  const mock = t.mock.method(fsPromises, 'rename', async () => {refused++; throw Object.assign(Error('held'), {code: 'EPERM'});});
  const allow = () => {mock.mock.restore(); syncBuiltinESMExports();};
  syncBuiltinESMExports();
  t.after(allow);
  /** One save is six tries. */
  return {allow, gaveUp: () => until(() => refused >= 6)};
}
const last = (view: LocalChatView) => view.messages.at(-1)!;
const contents = (body: any) => body.messages.map((m: any) => m.content);

test('a chat streams straight from Ollama, without tools, and keeps the server counts', async t => {
  const {chat, send, done, asked, file, fake} = await setup(t);
  const id = randomUUID();
  const first = await send(id, '안녕');
  assert.equal(first.busy, true);
  // What was asked is on disk before any answer.
  assert.equal((await file(id)).messages[0].text, '안녕');
  const stream = await asked(0);
  assert.equal(stream.body.stream, true);
  assert.equal(stream.body.tools, undefined);
  assert.equal(stream.body.think, false);
  assert.equal(stream.body.truncate, false);
  assert.equal(stream.body.shift, false);
  assert.match(stream.body.model, /^aw32k-/);
  assert.equal(fake.state.calls.find(c => c.path === '/api/create')!.body.parameters.num_ctx, 32768);
  assert.deepEqual(stream.body.messages[0], {role: 'system', content: CHAT_RULE});
  assert.match(stream.body.messages[0].content, /이 대화에는 작업 폴더가 없다/);
  assert.match(stream.body.messages[0].content, /현재 폴더.*앱 내부 경로.*말하지/);
  assert.match(stream.body.messages[0].content, /Chat은 폴더와 연결되지 않으며 파일 작업은 Work에서/);
  stream.send({message: {role: 'assistant', content: '', thinking: '속으로 생각'}, done: false});
  stream.say('<think>숨길 생각</think>반갑');
  await until(async () => last(await chat.get(id)).text === '반갑');
  assert.equal((await chat.get(id)).phase, 'answering');
  stream.say('습니다.');
  stream.end('stop', [31, 9]);
  const view = await done(id);
  assert.deepEqual(last(view), {role: 'assistant', text: '반갑습니다.', state: 'done', tokens: {input: 31, output: 9}});
  assert.equal(view.title, '안녕');
  const saved = JSON.stringify(await file(id));
  assert.doesNotMatch(saved, /생각|WORK_HINT|"role":"system"/);
});

test('a repeated request sends once, and a second message waits for the answer', async t => {
  const {chat, send, asked, done} = await setup(t);
  const id = randomUUID(), key = randomUUID();
  await send(id, '하나', {key});
  assert.equal((await send(id, '하나', {key})).messages.length, 2);
  await assert.rejects(send(id, '둘'), {code: 'CONVERSATION_BUSY'});
  await assert.rejects(chat.remove(id), {code: 'CONVERSATION_BUSY'});
  await assert.rejects(send(randomUUID(), '없는 대화', {create: false}), {code: 'NOT_FOUND'});
  (await asked(0)).say('답');
  (await asked(0)).end();
  await done(id);
});

test('a timed save that failed is tried again while the model pauses', async t => {
  const {chat, send, asked, file} = await setup(t);
  const id = randomUUID();
  await send(id, '긴 이야기');
  const stream = await asked(0);
  stream.say('옛날에');
  // The file is read only once the answer has started: a save that is refused at the start ends it.
  await until(async () => last(await chat.get(id)).text);
  await until(async () => (await file(id)).messages[1].text === '옛날에');
  const held = hold(t);
  stream.say(' 호랑이가');
  await held.gaveUp();
  held.allow();
  // Nothing more comes from the model.
  await until(async () => (await file(id)).messages[1].text === '옛날에 호랑이가');
});

test('a finished answer that could not be saved stays in the chat and is written later', async t => {
  const {chat, send, asked, done, file} = await setup(t);
  const id = randomUUID(), key = randomUUID();
  await send(id, '질문');
  (await asked(0)).say('전부');
  await until(async () => last(await chat.get(id)).text);
  const held = hold(t);
  (await asked(0)).end('stop', [5, 2]);
  await held.gaveUp();
  const answer = {role: 'assistant', text: '전부', state: 'done', tokens: {input: 5, output: 2}};
  assert.deepEqual(last(await done(id)), answer);
  // A send that cannot be saved changes nothing, so that the same request sends it later.
  await assert.rejects(send(id, '둘', {key}), {code: 'WRITE_FAILED'});
  await assert.rejects(chat.rename(id, '이름'), {code: 'WRITE_FAILED'});
  assert.deepEqual([(await chat.get(id)).messages.length, (await chat.get(id)).customName], [2, null]);
  held.allow();
  await until(async () => (await file(id)).messages[1].state === 'done');
  assert.deepEqual((await file(id)).messages[1], answer);
  assert.equal((await send(id, '둘', {key})).messages.length, 4);
  (await asked(1)).end();
  await done(id);
});

test('closing the app tries once more to save a finished answer', async t => {
  const {chat, send, asked, file} = await setup(t);
  const id = randomUUID();
  await send(id, '질문');
  (await asked(0)).say('반쯤');
  await until(async () => last(await chat.get(id)).text);
  const held = hold(t);
  await assert.rejects(chat.stop(id), {code: 'WRITE_FAILED'});
  assert.deepEqual([last(await chat.get(id)).state, last(await chat.get(id)).text], ['stopped', '반쯤']);
  held.allow();
  await chat.close();
  assert.deepEqual((await file(id)).messages[1], {role: 'assistant', text: '반쯤', state: 'stopped'});
});

test('a chat deleted while its answer waits to be saved stays deleted', async t => {
  const {chat, send, asked, dir} = await setup(t);
  const id = randomUUID();
  await send(id, '질문');
  (await asked(0)).say('반쯤');
  await until(async () => last(await chat.get(id)).text);
  const held = hold(t);
  await assert.rejects(chat.stop(id), {code: 'WRITE_FAILED'});
  await chat.remove(id);
  held.allow();
  // Longer than the wait before the next try.
  await delay(1200);
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(chat.get(id), {code: 'NOT_FOUND'});
});

test('stop keeps the partial answer, marked, and the chat goes on after a restart', async t => {
  const {chat, service, send, asked, done, file} = await setup(t);
  const id = randomUUID();
  await send(id, '긴 이야기');
  const stream = await asked(0);
  stream.say('옛날에');
  await until(async () => last(await chat.get(id)).text);
  // Written while it streams, also when the model pauses, so that a crash keeps it; read by another copy it counts as cut.
  stream.say(' 호랑이가');
  await until(async () => (await file(id)).messages[1].text === '옛날에 호랑이가');
  const crashed = service();
  assert.equal(last(await crashed.get(id)).state, 'cut');
  await chat.stop(id);
  await until(() => stream.closed);
  assert.deepEqual([last(await chat.get(id)).state, last(await chat.get(id)).text, (await chat.get(id)).busy], ['stopped', '옛날에 호랑이가', false]);
  await chat.close();
  const again = service();
  assert.equal((await again.list())[0]!.title, '긴 이야기');
  await send(id, '계속해', {create: false}, again);
  const next = await asked(1);
  assert.deepEqual(contents(next.body), [CHAT_RULE, '긴 이야기', '옛날에 호랑이가', '계속해']);
  next.say('살았다.');
  next.end();
  assert.equal(last(await done(id, again)).state, 'done');
});

test('it waits its turn behind a team turn, says so, can be stopped while waiting, and holds the turn only while answering', async t => {
  const {chat, send, asked, done, fake} = await setup(t);
  const team = await acquireLocalTurn(new AbortController().signal);
  const first = randomUUID(), second = randomUUID();
  await send(first, '기다려');
  await delay(30);
  assert.equal((await chat.get(first)).phase, 'waiting');
  assert.deepEqual(fake.state.calls, []);
  await chat.stop(first);
  assert.equal(last(await chat.get(first)).state, 'stopped');
  await send(second, '이번엔');
  await delay(30);
  assert.equal(chat.active(), 1);
  team();
  const stream = await asked(0);
  let taken = false;
  const after = acquireLocalTurn(new AbortController().signal).then(release => {taken = true; release();});
  await delay(30);
  assert.equal(taken, false);
  stream.say('네');
  stream.end();
  await done(second);
  await after;
  assert.equal(chat.active(), 0);
});

test('stopping while the model loads keeps the turn until the load ends', async t => {
  let loaded!: () => void, loading = false;
  const {chat, send, fake} = await setup(t, {models: {view: async () => {throw Error('unused');},
    prepareModel: () => new Promise(resolve => {loading = true; loaded = () => resolve({name: 'x', context: 32768});})}});
  const id = randomUUID();
  await send(id, '안녕');
  await until(() => loading);
  assert.equal((await chat.get(id)).phase, 'loading');
  await chat.stop(id);
  assert.equal(last(await chat.get(id)).state, 'stopped');
  let taken = false;
  const after = acquireLocalTurn(new AbortController().signal).then(release => {taken = true; release();});
  await delay(30);
  assert.equal(taken, false);
  assert.equal(chat.active(), 1);
  loaded();
  await after;
  assert.equal(fake.state.chats.length, 0);
});

test('old turns are left out when the chat no longer fits, and the chat says so once', async t => {
  const systemTokens = Math.ceil(Buffer.byteLength(CHAT_RULE) / 3) + 8;
  let context = Math.ceil((450 + systemTokens) / 0.75);
  const {chat, send, asked, done, file} = await setup(t, {models: {view: async () => {throw Error('unused');},
    prepareModel: async () => ({name: MODEL, context})}});
  const id = randomUUID(), long = (n: number) => n + ' ' + '가'.repeat(150);
  const turn = async (n: number) => {
    await send(id, long(n));
    const stream = await asked(n);
    stream.say('답 ' + n);
    stream.end('stop', [0, 0]);
    // No count from the server: the app estimates.
    const view = await done(id);
    return {view, sent: contents(stream.body) as string[]};
  };
  await turn(0);
  await turn(1);
  assert.equal((await chat.get(id)).noticeAt, null);
  const third = await turn(2);
  assert.deepEqual(third.sent, [CHAT_RULE, long(1), '답 1', long(2)]);
  assert.equal(third.view.noticeAt, 4);
  // Nothing is lost from the record, and the notice stays where it first was.
  const fourth = await turn(3);
  assert.deepEqual(fourth.sent, [CHAT_RULE, long(2), '답 2', long(3)]);
  assert.equal(fourth.view.noticeAt, 4);
  assert.equal(fourth.view.messages.length, 8);
  assert.equal((await file(id)).from, 4);
});

test('system rule tokens are counted in the context budget when trimming older turns', async t => {
  const systemTokens = Math.ceil(Buffer.byteLength(CHAT_RULE) / 3) + 8;
  // Fits two short turns without the system prompt, but exceeds the budget once the system prompt is counted.
  const msg = '가'.repeat(30); // ~38 estimated tokens each
  const budgetWithoutSystem = 200;
  const context = Math.ceil((budgetWithoutSystem + systemTokens - 60) / 0.75);
  const {send, asked, done} = await setup(t, {models: {view: async () => {throw Error('unused');},
    prepareModel: async () => ({name: MODEL, context})}});
  const id = randomUUID();
  for (const n of [0, 1, 2]) {
    await send(id, `${n} ${msg}`);
    const stream = await asked(n);
    stream.say(`답 ${n} ${msg}`);
    stream.end('stop', [0, 0]);
    await done(id);
  }
  const lastBody = (await asked(2)).body;
  assert.equal(lastBody.messages[0].role, 'system');
  assert.equal(lastBody.messages[0].content, CHAT_RULE);
  assert.ok(lastBody.messages.length < 6, 'system prompt budget triggered trimming of older turns');
});

test('when the server still finds it too long, more is left out; a message too long alone is said', async t => {
  const {send, asked, done, fake} = await setup(t);
  const id = randomUUID();
  for (const n of [0, 1]) {
    await send(id, '질문 ' + n);
    (await asked(n)).say('답 ' + n);
    (await asked(n)).end();
    await done(id);
  }
  const over = 'the prompt is longer than the context length currently available to the model';
  fake.state.refuseChat = body => body.messages.length > 2 ? over : null;
  await send(id, '셋째');
  const stream = await asked(2);
  assert.deepEqual(contents(stream.body), [CHAT_RULE, '셋째']);
  stream.say('네');
  stream.end();
  assert.equal((await done(id)).noticeAt, 4);
  fake.state.refuseChat = () => over;
  await send(id, '넷째');
  assert.deepEqual([last(await done(id)).state, last(await done(id)).problem], ['failed', 'too-long']);
});

test('a broken, cut or empty answer is never complete', async t => {
  const {chat, send, asked, done} = await setup(t);
  const run = async (n: number, act: (stream: Awaited<ReturnType<typeof asked>>, id: string) => unknown) => {
    const id = randomUUID();
    await send(id, '질문');
    await act(await asked(n), id);
    return last(await done(id));
  };
  assert.deepEqual(await run(0, s => {s.say('반쯤'); s.res.end();}), {role: 'assistant', text: '반쯤', state: 'cut'});
  assert.equal((await run(1, s => {s.say('길다'); s.end('length');})).state, 'cut');
  assert.deepEqual([(await run(2, s => s.end())).state, (await run(3, s => s.end())).problem], ['failed', 'empty']);
  const memory = await run(4, s => {s.say('반'); s.send({error: 'model requires more system memory (9 GiB) than is available (2 GiB)'}); s.res.end();});
  assert.deepEqual([memory.state, memory.problem, memory.detail], ['cut', 'memory', 'model requires more system memory (9 GiB) than is available (2 GiB)']);
  const other = await run(5, s => {s.send({error: 'failed at C:\\Users\\name\\blob'}); s.res.end();});
  assert.deepEqual([other.state, other.problem, other.detail], ['failed', 'server', undefined]);
  // Cut only after the app has the text: what it has not read is lost with the connection, and that answer is 'failed'.
  assert.equal((await run(6, async (s, id) => {s.say('반'); await until(async () => last(await chat.get(id)).text); s.res.destroy();})).state, 'cut');
});

test('Ollama off, a deleted model and too little memory are said in the chat', async t => {
  const {service, send, done, fake, models} = await setup(t);
  const id = randomUUID();
  await send(id, '안녕', {model: 'gone:1b'});
  assert.equal(last(await done(id)).problem, 'deleted');
  const full = service({models: {view: models.view, prepareModel: async () => {throw new ModelError(409, 'NO_SPACE', '메모리가 약 2.0GB 부족합니다.');}}});
  const short = randomUUID();
  await send(short, '안녕', {}, full);
  assert.deepEqual([last(await done(short, full)).problem, last(await done(short, full)).detail], ['memory', '메모리가 약 2.0GB 부족합니다.']);
  const off = service({ollama: 'http://127.0.0.1:1', models: createLocalModels({data: join(tmpdir(), 'unused'), ollama: 'http://127.0.0.1:1', huggingFace: null})});
  const away = randomUUID();
  await send(away, '안녕', {}, off);
  assert.equal(last(await done(away, off)).problem, 'off');
  assert.equal(fake.state.chats.length, 0);
});

test('one unreadable file is shown as such and touches no other', async t => {
  const {chat, send, asked, done, dir} = await setup(t);
  const good = randomUUID(), bad = randomUUID();
  await send(good, '멀쩡한 대화');
  (await asked(0)).say('네');
  (await asked(0)).end();
  await done(good);
  await writeFile(join(dir, bad + '.json'), '{"version":1,"id":');
  await writeFile(join(dir, 'notes.json'), 'x');
  const before = await readFile(join(dir, good + '.json'), 'utf8');
  const list = await chat.list();
  assert.deepEqual(list.map(c => [c.id, c.unreadable]).sort(), [[good, false], [bad, true]].sort());
  await assert.rejects(chat.get(bad), {code: 'READ_ONLY'});
  await assert.rejects(send(bad, '덮어쓰지 마'), {code: 'READ_ONLY'});
  await assert.rejects(chat.rename(bad, '이름'), {code: 'READ_ONLY'});
  assert.equal(await readFile(join(dir, bad + '.json'), 'utf8'), '{"version":1,"id":');
  await chat.remove(bad);
  // Text left by a write the app did not finish goes with its chat.
  await writeFile(join(dir, `.${bad}.${randomUUID()}.tmp`), 'x');
  await writeFile(join(dir, bad + '.json'), 'x');
  await chat.remove(bad);
  assert.deepEqual((await readdir(dir)).sort(), [good + '.json', 'notes.json'].sort());
  assert.equal(await readFile(join(dir, good + '.json'), 'utf8'), before);
});

test('the routes need the token and this origin, take only a UUID, and rename and delete', async t => {
  const {chat, asked, done, dir} = await setup(t);
  const server = createServer((req, res) => void chat.request(req, res, req.url!, 'secret').then(handled => {if (!handled) res.writeHead(418).end();}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {'x-agent-world-token': 'secret', origin: url}) => {
    const response = await fetch(url + path, {method, headers: {...headers, ...(body === undefined ? {} : {'content-type': 'application/json'})},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    return {status: response.status, value: response.status === 418 ? null : await response.json() as any};
  };
  const id = randomUUID(), path = '/api/local-chats/' + id;
  assert.equal((await call('GET', '/api/local-chats', undefined, {})).status, 403);
  assert.equal((await call('POST', path + '/delete', {}, {'x-agent-world-token': 'secret'})).status, 403);
  assert.equal((await call('POST', path + '/delete', {}, {'x-agent-world-token': 'secret', origin: 'http://example.com'})).status, 403);
  for (const bad of ['..', '%2e%2e%2fstate', 'a'.repeat(36), '']) {
    const reply = await call('POST', `/api/local-chats/${bad}/send`, {model: MODEL, text: '안녕', key: randomUUID(), create: true});
    assert.ok([400, 404, 418].includes(reply.status), bad + ' ' + reply.status);
  }
  assert.equal((await call('POST', path + '/send', {model: MODEL, text: ' ', key: randomUUID(), create: true})).status, 400);
  assert.equal((await call('GET', '/api/other')).status, 418);
  assert.deepEqual((await call('GET', '/api/local-chat-models')).value, {server: 'ready', models: [MODEL]});
  assert.equal((await call('POST', path + '/send', {model: MODEL, text: '안녕', key: randomUUID(), create: true})).status, 200);
  (await asked(0)).say('네');
  (await asked(0)).end();
  await done(id);
  assert.equal((await call('POST', path + '/name', {customName: '  새 이름 '})).status, 200);
  assert.equal((await call('GET', '/api/local-chats')).value.chats[0].customName, '새 이름');
  assert.equal((await call('GET', path)).value.messages.length, 2);
  assert.equal((await call('POST', path + '/stop', {})).status, 200);
  assert.equal((await call('POST', path + '/delete', {})).status, 200);
  assert.deepEqual(await readdir(dir), []);
  assert.equal((await call('GET', path)).status, 404);
});

test('closing the app marks a running answer as cut', async t => {
  const {chat, send, asked, file} = await setup(t);
  const id = randomUUID();
  await send(id, '안녕');
  (await asked(0)).say('반쯤');
  await until(async () => last(await chat.get(id)).text);
  await chat.close();
  assert.deepEqual((await file(id)).messages[1], {role: 'assistant', text: '반쯤', state: 'cut'});
  await assert.rejects(send(id, '또'), {code: 'BUSY'});
});
