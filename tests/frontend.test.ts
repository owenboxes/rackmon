import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {GOAL_STATUSES, TASK_STATUSES} from '../shared/app-api.js';
import type {ChatItem, Desk, RuntimeSnapshot} from '../shared/workplace.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';
import {blockedBy, chooseDesk, createSender, droppedFront, historyItems, modelLabel, sessionDesk, splitBlocks, trimOverlap, type Session} from '../frontend/chat/logic.js';
import {ApiFailure, createClient, errorText} from '../frontend/core/client.js';
import {relativeTime, statusKind} from '../frontend/core/format.js';
import {parseRoute, routeHash, type Route} from '../frontend/core/route.js';
import {common, errorWords} from '../frontend/i18n/common.js';
import {dict} from '../frontend/i18n/dict.js';

test('the address keeps every screen, ids with colons included', () => {
  const routes: Route[] = [{view: 'chat'}, {view: 'chat', conversation: 'c-1'}, {view: 'work'}, {view: 'settings'},
    {view: 'project', project: 'p'}, {view: 'build', project: 'p'}, {view: 'run', project: 'p', goal: 'goal:g/1'}];
  for (const route of routes) assert.deepEqual(parseRoute(routeHash(route)), route);
  for (const hash of ['', '#', '#nothing', '#project', '#run/p', '#%E0%A4%A']) assert.deepEqual(parseRoute(hash), {view: 'chat'}, hash);
});

test('only success is green', () => {
  assert.deepEqual(GOAL_STATUSES.filter(s => statusKind(s) === 'done'), ['done']);
  assert.deepEqual(TASK_STATUSES.filter(s => statusKind(s) === 'done'), ['applied']);
  assert.equal(statusKind('unchecked'), 'wait');
  assert.equal(statusKind('failed'), 'fail');
});

test('relative time reads in both languages', () => {
  const now = Date.parse('2026-01-05T12:00:00.000Z');
  assert.equal(relativeTime('2026-01-05T09:00:00.000Z', now, 'en'), '3 hours ago');
  assert.equal(relativeTime(now + 2 * 86400_000, now, 'ko'), '모레');
  assert.equal(relativeTime(now - 5000, now, 'en'), 'now');
  assert.equal(relativeTime('nonsense', now, 'en'), '');
});

test('a missing word fails the typecheck', () => {
  // @ts-expect-error the English dictionary lacks "b"
  dict({a: '가', b: '나'}, {a: 'A'});
  // @ts-expect-error and may not invent keys
  dict({a: '가'}, {a: 'A', c: 'C'});
  assert.deepEqual(Object.keys(common.en), Object.keys(common.ko));
  assert.deepEqual(Object.keys(errorWords.en), Object.keys(errorWords.ko));
});

test('AI text is split into plain text and code, never markup', () => {
  assert.deepEqual(splitBlocks('보기:\n```js\n<b>1</b>\n\n  2\n```\n끝'), [{code: false, text: '보기:'},
    {code: true, text: '<b>1</b>\n\n  2'}, {code: false, text: '끝'}]);
  assert.deepEqual(splitBlocks('```\nopen'), [{code: true, text: 'open'}]);
  assert.deepEqual(splitBlocks(''), []);
  assert.equal(modelLabel({modelId: 'claude-opus-5-5', label: 'Opus 5.5 · claude-opus-5-5'}, '기본'), 'Opus 5.5');
  assert.equal(modelLabel({modelId: 'opus', label: 'Opus (별칭)'}, '기본'), 'Opus (항상 최신)');
  assert.equal(modelLabel({modelId: 'cli', label: 'CLI 기본 모델'}, 'CLI default'), 'CLI default');
});

test('history does not repeat what the open run shows', () => {
  const u = (text: string): ChatItem => ({role: 'user', text}), a = (text: string): ChatItem => ({role: 'assistant', text});
  const tool: ChatItem = {role: 'tool', name: 't', summary: ''};
  assert.deepEqual(trimOverlap([u('1'), a('2'), u('3'), a('4')], [u('3'), tool, a('4')]), [u('1'), a('2')]);
  assert.deepEqual(trimOverlap([u('1'), a('2'), u('3')], [u('3'), a('4')]), [u('1'), a('2')]);
  assert.deepEqual(trimOverlap([u('1'), a('2')], []), [u('1'), a('2')]);
  assert.deepEqual(trimOverlap([u('1'), a('yes, of course')], [a('yes')]), [u('1'), a('yes, of course')]);
  assert.deepEqual(trimOverlap([u('1'), a('x'.repeat(3000))], [a('x'.repeat(1500))]), [u('1')]);
  assert.deepEqual(historyItems({status: 'ok', done: true, cursor: null, bounded: false, sections: [{sessionKey: 's', provider: 'codex',
    autoStarted: false, state: 'ok', complete: true, entries: [{entryKey: '1', kind: 'thinking', text: 'no'}, {entryKey: '2', kind: 'user', text: 'yes'}]}]}),
  [u('yes')]);
});

test('items the server drops from a long run are found again', () => {
  const u = (text: string): ChatItem => ({role: 'user', text});
  assert.deepEqual(droppedFront([u('1'), u('2'), u('3')], [u('2'), u('3'), u('4')]), [u('1')]);
  assert.deepEqual(droppedFront([u('1'), u('2')], [u('1'), u('2'), u('3')]), []);
  assert.deepEqual(droppedFront([u('1'), u('2')], [u('9')]), [u('1'), u('2')]);
  assert.deepEqual(droppedFront([], [u('1')]), []);
});

test('a reply that grows or is cut between two snapshots is the same item', () => {
  const u = (text: string): ChatItem => ({role: 'user', text}), a = (text: string): ChatItem => ({role: 'assistant', text});
  const tool: ChatItem = {role: 'tool', name: 't', summary: ''}, note: ChatItem = {role: 'system-note', text: 'n'};
  assert.deepEqual(droppedFront([u('q'), a('Hel')], [u('q'), a('Hello')]), []);
  assert.deepEqual(droppedFront([u('q'), a('Hel')], [u('q'), a('Hello'), tool]), []);
  assert.deepEqual(droppedFront([u('old'), u('q'), a('Hel')], [u('q'), a('Hello'), tool]), [u('old')]);
  // A note added while the reply still streams, such as a waiting model change.
  assert.deepEqual(droppedFront([u('q'), a('Hel'), note], [u('q'), a('Hello'), note]), []);
  // Cut at the end, and at the front.
  assert.deepEqual(droppedFront([u('q'), a('Hello world')], [u('q'), a('Hello')]), []);
  assert.deepEqual(droppedFront([u('q'), a('Hello world')], [a('o world')]), [u('q')]);
  // Another reply, or a change to an older one, is still a drop.
  assert.deepEqual(droppedFront([u('q'), a('Hel')], [a('Bye')]), [u('q'), a('Hel')]);
  assert.deepEqual(droppedFront([a('one'), a('two')], [a('one more'), a('two')]), [a('one'), a('two')]);
});

test('an AI is refused only when it is missing or signed out', () => {
  assert.equal(blockedBy({available: false}, 'authenticated'), 'missing');
  assert.equal(blockedBy({available: true}, 'unavailable'), 'missing');
  assert.equal(blockedBy({available: true}, 'loggedOut'), 'signedOut');
  for (const status of ['authenticated', 'unknown', 'checking', undefined]) assert.equal(blockedBy({available: true}, status), null);
});

const desk = (id: number, extra: Partial<Desk> = {}): Desk => ({id, x: 0, z: 0, ...extra});
const open = (busy: boolean) => ({runId: 'r', state: 'running' as const, busy, items: [], reason: ''});
test('a new chat takes a free desk, then the longest idle one, never a busy one', () => {
  const snapshot = (desks: Desk[], terminals: RuntimeSnapshot['terminals'] = []) =>
    ({desks, terminals, providers: [], defaultCwd: 'C:/fake'});
  const none = new Map<string, string>();
  assert.equal(chooseDesk(snapshot([desk(0, {header: true}), desk(1, {projectId: 'p'}), desk(2, {provider: 'codex'}), desk(3)]), none), 3);
  const used = new Map([['old', '2026-01-01'], ['new', '2026-02-01']]);
  assert.equal(chooseDesk(snapshot([desk(0, {chat: open(true)}), desk(1, {chat: open(false), conversationId: 'new'}),
    desk(2, {chat: open(false), conversationId: 'old'})]), used), 2);
  assert.equal(chooseDesk(snapshot([desk(0, {chat: open(true)})]), none), null);
  assert.equal(chooseDesk(snapshot([desk(0)], [{id: 't', provider: 'codex', cwd: 'C:/fake', deskId: 0, state: 'running', createdAt: '', exitCode: null}]), none), null);
});

test('a history page that lies wholly inside the open run adds nothing', () => {
  const u = (text: string): ChatItem => ({role: 'user', text}), a = (text: string): ChatItem => ({role: 'assistant', text});
  const run = [u('1'), a('2'), u('3'), a('4')];
  assert.deepEqual(trimOverlap([u('3'), a('4')], run), []);
  // An older page that partly reaches into the run.
  assert.deepEqual(trimOverlap([u('0'), u('1'), a('2')], [u('1'), a('2'), u('3'), a('4')]), [u('0')]);
});

test('a run is still found after the server gave the desk its next run id', () => {
  // The real server names a personal run's terminal after the run, and reserves a new id once it stops.
  const stopped = desk(2, {terminalId: 'run-1', chat: {runId: 'next', state: 'stopped', busy: false, items: [], reason: ''}});
  const snapshot = {desks: [stopped], terminals: [], providers: [], defaultCwd: 'C:/fake'};
  assert.equal(sessionDesk(snapshot, {deskId: 2, runId: 'run-1'}), stopped);
  assert.equal(sessionDesk(snapshot, {deskId: 2, runId: 'other'}), undefined);
});

async function fake(t: TestContext, scenario: Scenario) {
  const server = await startFakeApi({scenario, replyMs: 5});
  t.after(() => server.close());
  return {server, api: createClient({base: server.url, headers: {origin: server.url}})};
}

test('the client sends the token and a query, and reports errors by code', async t => {
  const {api} = await fake(t, 'working');
  assert.equal((await api.call('GET /api/projects')).projects.length, 1);
  assert.equal((await api.call('GET /api/projects/:id/roi', {params: {id: FAKE_PROJECT}, request: {hourlyValue: 10}})).success.samples, 2);
  const error = await api.call('POST /api/projects', {request: {name: 'x', rootCwd: 'relative'}}).then(() => assert.fail(), (e: unknown) => e as ApiFailure);
  assert.deepEqual([error.status, error.code], [400, 'INVALID']);
  assert.equal(errorText(error, 'ko'), '폴더의 절대 경로를 입력하세요.');
  assert.equal(errorText(error, 'en'), 'Check what you entered.');
  assert.equal(errorText(new ApiFailure('서버의 문장', undefined, 400), 'en'), '서버의 문장');
  assert.equal(errorText(new ApiFailure('', undefined, 0), 'en'), 'Cannot reach the server.');
  // Refusals of the settings routes are answers, not exceptions.
  assert.deepEqual(await api.call('POST /api/workplace/auth/status', {request: {provider: 'nobody' as never}}), {ok: false, error: 'invalid'});
});

test('a server restart only costs a new token', async t => {
  const first = await startFakeApi({scenario: 'working'});
  const api = createClient({base: first.url, headers: {origin: first.url}});
  await api.call('GET /api/projects');
  await first.close();
  const second = await startFakeApi({scenario: 'working', port: first.port});
  t.after(() => second.close());
  assert.equal((await api.call('GET /api/projects')).projects.length, 1);
});

test('a chat opens, stops, resumes and keeps one key for a repeated send', async t => {
  const {api} = await fake(t, 'empty');
  const send = createSender(api), lastUsed = new Map<string, string>();
  const sessions: Session[] = [];
  const base = {provider: 'claude-code' as const, conversation: null, lastUsed, opened: (s: Session) => sessions.push(s)};
  await send({...base, session: null, text: '안녕'});
  await delay(30);
  let snapshot = await api.call('GET /api/workplace');
  const first = sessions[0]!;
  assert.deepEqual(sessionDesk(snapshot, first)!.chat!.items.filter(i => i.role === 'user').map(i => i.role === 'user' && i.text), ['안녕']);
  // The same run takes the next message.
  await send({...base, session: first, text: '또'});
  assert.deepEqual(sessions[1], first);
  await delay(30);
  await api.call('POST /api/workplace/desk-chat/stop', {request: first});
  const conversation = (await api.call('GET /api/workplace/conversations')).items[0]!;
  await send({...base, conversation, session: first, text: '다시'});
  const resumed = sessions[2]!;
  assert.equal(resumed.deskId, conversation.deskId);
  assert.notEqual(resumed.runId, first.runId);
  await delay(30);
  snapshot = await api.call('GET /api/workplace');
  assert.equal(sessionDesk(snapshot, resumed)!.conversationId, conversation.id);
  assert.equal((await api.call('GET /api/workplace/conversations')).items.length, 1);
});

test('a failed send is reported and a retry does not send twice', async t => {
  const {api} = await fake(t, 'empty');
  let drop = true;
  const keys: string[] = [];
  const flaky = {...api, call: (async (route: string, options: any) => {
    const value = await (api.call as any)(route, options);
    if (route !== 'POST /api/workplace/desk-chat/send') return value;
    keys.push(options.request.key);
    // The server took it, but the answer was lost.
    if (drop) {drop = false; throw new ApiFailure('', undefined, 0);}
    return value;
  }) as typeof api.call};
  const send = createSender(flaky);
  let session: Session | null = null;
  const input = () => ({provider: 'codex' as const, conversation: null, lastUsed: new Map(), session, text: '한 번', opened: (s: Session) => {session = s;}});
  await assert.rejects(send(input()), ApiFailure);
  await delay(30);
  await send(input());
  assert.equal(keys[0], keys[1]);
  const snapshot = await api.call('GET /api/workplace');
  assert.equal(sessionDesk(snapshot, session!)!.chat!.items.filter(i => i.role === 'user').length, 1);
});

test('resending right after stop waits for the process to end', async t => {
  const {api} = await fake(t, 'empty');
  // As the real server: the stopped run's terminal stays running for a while, and the desk refuses until then.
  let closing = 0, stopped = '';
  const slow = {...api, call: (async (route: string, options: any) => {
    if (route === 'POST /api/workplace/desk-chat/prepare' && closing > 0) throw new ApiFailure('이 책상은 사용 중이에요.', undefined, 400);
    const value = await (api.call as any)(route, options);
    if (route === 'POST /api/workplace/desk-chat/stop') {
      closing = 3;
      stopped = value && (await api.call('GET /api/workplace')).desks[options.request.deskId]!.terminalId!;
    }
    if (route === 'GET /api/workplace' && closing > 0) {
      closing--;
      for (const terminal of value.terminals) if (terminal.id === stopped) terminal.state = 'running';
    }
    return value;
  }) as typeof api.call};
  const send = createSender(slow);
  let session: Session | null = null;
  const input = {provider: 'claude-code' as const, conversation: null, lastUsed: new Map<string, string>(), opened: (s: Session) => {session = s;}};
  await send({...input, session: null, text: '하나'});
  await delay(30);
  await slow.call('POST /api/workplace/desk-chat/stop', {request: session!});
  const conversation = (await api.call('GET /api/workplace/conversations')).items[0]!;
  await send({...input, conversation, session, text: '둘'});
  assert.equal(closing, 0);
});

test('orders without a task of their own stay with the goal', async t => {
  const {api} = await fake(t, 'working');
  const params = {id: FAKE_PROJECT, goal: 'goal:g-run'};
  const order = (role: string) => api.call('POST /api/projects/:id/goals/:goal/orders', {params, request: {role, text: '짧게'}});
  const goal = () => api.call('GET /api/projects/:id/goals/:goal', {params});
  assert.deepEqual((await goal()).orders, []);
  await order('role:top');
  await order('role:web-1');
  assert.deepEqual((await goal()).orders.map(o => [o.role, o.delivered]), [['role:top', true]]);
  const planning = {id: FAKE_PROJECT, goal: 'goal:g-plan'};
  await api.call('POST /api/projects/:id/goals/:goal/orders', {params: planning, request: {role: 'role:docs-1', text: '짧게'}});
  const kept = (await api.call('GET /api/projects/:id/goals/:goal', {params: planning})).orders[0]!;
  assert.deepEqual([kept.role, kept.delivered, !!kept.reason], ['role:docs-1', false, true]);
});
