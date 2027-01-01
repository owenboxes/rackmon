// Doing a passed task again on a team without a container: the real host runner with a fake model CLI that counts its turns.
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {cliGate} from '../backend/agent-updates.js';
import {createCoordinator, type Approve, type HostRunner} from '../backend/coordinator.js';
import {createHostRunner, type HostTask} from '../backend/host-runner.js';
import type {Ask} from '../backend/top-agent.js';
import {fakeRunner, tempRepo} from './fakes/goal-repo.js';

const goal = {id: 'goal:review', tenant: 'tenant:main', text: '인사말 함수를 만들어 주세요', check: ['npm', 'test']};
const usage = {input: 10, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 10, usd: 0.01};
const SENT_BACK = '빈 이름을 처리하세요';

// Every turn is logged with its prompt, and writes new bytes so that a rework changes the result.
const cli = (log: string) => `const fs = require('fs'), a = process.argv.slice(2);
const session = a.includes('--resume') ? a[a.indexOf('--resume') + 1] : a[a.indexOf('--session-id') + 1];
let input = '';
process.stdin.on('data', s => {input += s;}).on('end', () => {
  const prompt = JSON.parse(input).message.content, log = ${JSON.stringify(log)};
  fs.appendFileSync(log, JSON.stringify(prompt) + '\\n');
  const turn = fs.readFileSync(log, 'utf8').trim().split('\\n').length;
  fs.mkdirSync('src/one', {recursive: true}); fs.writeFileSync('src/one/out.ts', 'export const version = ' + turn + ';\\n');
  const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
  emit({type: 'system', subtype: 'init', session_id: session});
  emit({type: 'assistant', message: {content: [{type: 'text', text: 'PASS'}]}});
  emit({type: 'result', subtype: 'success', is_error: false, session_id: session, usage: {input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}, total_cost_usd: 0.001});
});
`;

function fixture(t: TestContext) {
  const env = tempRepo(t, {'src/one/a.ts': 'a\n'}), data = join(env.repo, 'data'), log = join(env.root, 'turns.jsonl');
  writeFileSync(join(env.root, 'cli.cjs'), cli(log));
  const real = () => createHostRunner({data: join(data, 'teams'), folder: task => task.folder!,
    providers: async () => [{id: 'claude-code', name: 'Claude', file: process.execPath, args: []}],
    spawn: ((_file: string, args: string[], options: object) => spawn(process.execPath, [join(env.root, 'cli.cjs'), ...args], options)) as typeof spawn});
  const turns = (): string[] => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return {...env, data, real, turns};
}

function goals(t: TestContext, verdicts: string[], approve?: Approve) {
  const e = fixture(t);
  const org: any = {version: 1, tenants: [{id: goal.tenant, name: 'main', topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'},
    teams: [{id: 'team:one', name: 'one', owns: ['src/one'], container: false, approvals: true,
      coordinator: {id: 'role:one', kind: 'team-coordinator', agent: 'claude', model: 'claude-sonnet-5-6'}, members: []}],
    patch: {version: 1, modules: [{id: 'review:r', kind: 'review', name: '검토', agent: 'claude', model: 'claude-haiku-5-5'}],
      cables: [{from: 'team:one', to: 'review:r'}, {from: 'review:r', out: 'back', to: 'maker', limit: 2}]}}]};
  mkdirSync(join(e.data, 'org'), {recursive: true});
  writeFileSync(join(e.data, 'org', 'org.json'), JSON.stringify(org));
  const approvals: string[] = [];
  const ask: Ask = async (_who, _prompt, schema: any) => {
    if (schema.properties.decision) {
      const next = verdicts.shift() ?? 'pass';
      return {ok: true, value: next === 'pass' ? {decision: 'pass', reason: '좋습니다'} : {decision: 'back', reason: next}, usage};
    }
    if (schema.properties.tasks) return {ok: true, value: {summary: '계획', coverage: [{request: '인사말', tasks: ['task:a']}], tasks: [{id: 'task:a', team: 'team:one',
      title: '인사말', risk: 'low', difficulty: 'low', owns: ['src/one'], after: [], agents: [{role: 'role:one', prompt: 'hello 함수를 만드세요'}]}]}};
    return {ok: true, value: {summary: '완료'}};
  };
  const answer: Approve = approve ?? (async input => ({status: 'needs-user', by: 'program', level: 'human', reason: '확인해 주세요', hash: input.state.hash}));
  const make = (host: HostRunner = e.real()) => {
    const co = createCoordinator({repo: e.repo, landing: e.landing, runner: fakeRunner().runner, host, readOrg: async () => ({org}), ask,
      approve: async input => {approvals.push(input.state.hash!); return answer(input);}, command: async () => true});
    t.after(() => co.close());
    return co;
  };
  const saved = () => JSON.parse(readFileSync(join(e.data, 'goals/review.json'), 'utf8'));
  return {...e, make, approvals, saved};
}

test('sent back host work reaches the model once more with the reason, is reviewed again and still needs the approval', async t => {
  const e = goals(t, [SENT_BACK]);
  const waiting = await e.make().start(goal);
  assert.equal(waiting.status, 'needs-user', waiting.reason ?? waiting.tasks[0]?.reason ?? '');
  assert.equal(e.turns().length, 2);
  assert.ok(!e.turns()[0]!.includes(SENT_BACK));
  assert.ok(e.turns()[1]!.includes(SENT_BACK));
  assert.deepEqual(waiting.tasks[0]!.reviews!.map(r => [r.round, r.decision]), [[1, 'back'], [2, 'pass']]);
  assert.equal(e.approvals.length, 1);
  assert.equal(e.approvals[0], e.saved().rows[0].resultHash, 'the approval is asked about the reworked bytes');
  // Reopened while it waits, and again once it is approved: nothing is paid for.
  const co = e.make();
  assert.equal((await co.resume(goal.id)).status, 'needs-user');
  assert.equal(e.turns().length, 2);
  const done = await co.userDecision(goal.id, waiting.tasks[0]!.id, 'approve', e.approvals[0]!);
  assert.equal(done.status, 'done', done.reason ?? done.tasks[0]?.reason ?? '');
  assert.equal(e.turns().length, 2);
  assert.match(e.read('src/one/out.ts'), /version = 2/);
});

// Only a reviewer sends a host task back to its model by itself: a refused approval stops the task.
for (const by of ['the user', 'the coordinator']) test(`a host result refused by ${by} is not run again by resuming`, async t => {
  const e = goals(t, [], by === 'the user' ? undefined : async input => ({status: 'rejected', by: 'top', reason: '이름 설명을 더하세요', hash: input.state.hash}));
  let view = await e.make().start(goal);
  if (by === 'the user') view = await e.make().userDecision(goal.id, view.tasks[0]!.id, 'reject', e.approvals[0]!);
  assert.equal(view.tasks[0]!.status, 'stopped', view.reason ?? '');
  assert.equal(e.turns().length, 1);
  await e.make().resume(goal.id);
  assert.equal(e.turns().length, 1);
});

test('a rework that finished just before the app went away is not paid for again', async t => {
  const e = goals(t, [SENT_BACK]);
  const real = e.real();
  // The runner saved its pass; the coordinator never got to record it.
  const dying: HostRunner = {...real, async run(task, resume) {
    const state = await real.run(task, resume);
    if (resume) throw Error('앱이 꺼졌습니다.');
    return state;
  }};
  const stopped = await e.make(dying).start(goal);
  assert.equal(stopped.status, 'stopped');
  assert.equal(e.turns().length, 2);
  assert.equal(e.saved().rows[0].rework.ran, false);
  const waiting = await e.make().resume(goal.id);
  assert.equal(waiting.status, 'needs-user', waiting.reason ?? waiting.tasks[0]?.reason ?? '');
  assert.equal(e.turns().length, 2);
  assert.deepEqual(waiting.tasks[0]!.reviews!.map(r => [r.round, r.decision]), [[1, 'back'], [2, 'pass']]);
});

const hostTask = (folder: string): HostTask => ({id: 'redo', tenant: 'local', team: 'one', base: 'a'.repeat(40), owns: ['src/one'], check: [], folder,
  agents: [{role: 'writer', cli: 'claude', model: 'claude-haiku-5-5', prompt: 'edit'}]});
const until = async (ready: () => unknown) => {
  for (const end = Date.now() + 60000; Date.now() < end;) {
    try {if (ready()) return;} catch {}
    await new Promise(r => setTimeout(r, 20));
  }
  throw Error('timed out');
};
const folderOf = (root: string) => {const folder = join(root, 'work'); mkdirSync(folder); return folder;};

test('a passed task that waits for a CLI update is still done again, also when the wait is all that was saved', async t => {
  const e = fixture(t), task = hostTask(folderOf(e.root)), runner = e.real();
  assert.equal((await runner.run(task)).status, 'pass');
  cliGate.drain('claude');
  let release = () => {};
  try {
    const done = runner.run(task, true);
    await until(() => runner.status(task.id).reason);
    // What an app closed during the wait would find: the turns are still to do.
    const held = JSON.parse(readFileSync(join(e.data, 'teams/host-runs/redo.json'), 'utf8'));
    assert.deepEqual([held.status, held.phase, held.cursor], ['running', 'members', 0]);
    assert.equal(e.turns().length, 1);
    release = cliGate.begin('claude')!;
    release();
    assert.equal((await done).status, 'pass');
    assert.equal(e.turns().length, 2);
  } finally {release(); cliGate.open('claude');}
});

test('a passed task done again at its limit calls the model once the limit is raised', async t => {
  const e = fixture(t), task = hostTask(folderOf(e.root)), runner = e.real();
  assert.equal((await runner.run({...task, limits: {tokens: 6}})).status, 'pass');
  assert.equal((await runner.run({...task, limits: {tokens: 5}}, true)).status, 'stopped');
  assert.equal(e.turns().length, 1);
  assert.equal((await runner.run({...task, limits: {tokens: 100}}, true)).status, 'pass');
  assert.equal(e.turns().length, 2);
});

test('work that stopped at its limit after its last turn is not paid for again', async t => {
  const e = fixture(t), task = hostTask(folderOf(e.root)), runner = e.real();
  assert.equal((await runner.run({...task, limits: {tokens: 5}})).status, 'stopped');
  assert.equal((await runner.run({...task, limits: {tokens: 100}}, true)).status, 'pass');
  assert.equal(e.turns().length, 1);
});

test('a team with its own coordinator does all of its turns again', async t => {
  const e = fixture(t), runner = e.real();
  const task: HostTask = {...hostTask(folderOf(e.root)), coordinator: {role: 'lead', cli: 'claude', model: 'claude-haiku-5-5', prompt: 'lead'}};
  assert.equal((await runner.run(task)).status, 'pass');
  assert.equal(e.turns().length, 3);
  assert.equal((await runner.run(task, true)).status, 'pass');
  assert.equal(e.turns().length, 6);
});
