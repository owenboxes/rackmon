import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {runCli, type Activity} from '../backend/agent-runner-cli.js';

test('Codex nudge requires an open turn and records the real steer acknowledgement', async () => {
  for (const accepted of [true, false]) {
    const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true});
    let message!: (text: string) => Promise<boolean>;
    const emit = (data: unknown) => child.stdout.write(JSON.stringify(data)+'\n');
    child.stdin.on('data', data => {
      const request = JSON.parse(String(data));
      if (request.method === 'turn/steer') {
        assert.equal(request.params.expectedTurnId, 'turn');
        emit(accepted ? {id: request.id, result: {}} : {id: request.id, error: {code: -32600}});
      }
    });
    const done = runCli({cli: 'codex', model: 'model', initial: 'session', prompt: '', signal: new AbortController().signal,
      ready() {}, rate() {}, window() {}, measure() {}, begin() {}, finalUsage() {}, allow: () => true,
      launch: () => child as never, warning() {}, message: send => {message = send;}});
    assert.equal(await message('알림'), false);
    emit({id: 2, result: {thread: {id: 'session'}, model: 'model'}});
    assert.equal(await message('알림'), false);
    emit({id: 3, result: {turn: {id: 'turn'}}});
    assert.equal(await message('알림'), accepted);
    child.emit('close', 0); await done;
    assert.equal(await message('알림'), false);
  }
});

async function stream(cli: 'claude'|'codex', events: object[], activity?: (event: Activity) => void) {
  const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true});
  const done = runCli({cli, model: 'model', initial: 'session', prompt: '', signal: new AbortController().signal,
    ready() {}, rate() {}, window() {}, measure() {}, begin() {}, finalUsage() {}, allow: () => true,
    launch: () => child as never, warning() {}, activity, workFolder: '/work'});
  // The real app-server refuses unknown client requests; this fixture only emits server notifications.
  for (const event of events) child.stdout.write(JSON.stringify(event)+'\n');
  child.emit('close', 0); return done;
}
test('Codex item lifecycle exposes only reduced command, salted hash, relative paths and outcome', async () => {
  const events: Activity[] = [];
  const item = {id: 'item1', type: 'commandExecution', command: 'npm test --token=private', status: 'inProgress'};
  await stream('codex', [
    {method: 'item/started', params: {item}},
    {method: 'item/completed', params: {item: {...item, status: 'failed', exitCode: 1}}},
    {method: 'item/completed', params: {item: {id: 'file1', type: 'fileChange', status: 'completed', changes: [{path: '/work/src/a.ts'}, {path: '/home/private/file'}]}}},
  ], e => events.push(e));
  assert.equal(events[0].command, 'npm test'); assert.match(events[0].hash!, /^[a-f0-9]{16}$/);
  assert.equal(events[0].hash, events[1].hash); assert.equal(events[1].failed, true);
  assert.deepEqual(events.find(e => e.phase === 'finished' && e.tool === 'edit')?.files, ['src/a.ts']); assert.doesNotMatch(JSON.stringify(events), /private|token/);
  const other: Activity[] = []; await stream('codex', [{method: 'item/started', params: {item}}], e => other.push(e));
  assert.notEqual(events[0].hash, other[0].hash);
});
test('Claude tool use/result is deduplicated and never forwards arguments or result text', async () => {
  const events: Activity[] = [];
  const call = {type: 'tool_use', id: 'tool1', name: 'Bash', input: {command: 'node secret.js --password=hidden'}};
  await stream('claude', [
    {type: 'assistant', message: {content: [call]}}, {type: 'assistant', message: {content: [call]}},
    {type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'tool1', is_error: true, content: 'private result'}]}},
  ], e => events.push(e));
  assert.equal(events.length, 2); assert.equal(events[0].command, 'node <script>'); assert.equal(events[1].failed, true);
  assert.doesNotMatch(JSON.stringify(events), /secret|hidden|private/);
});
test('without activity callback existing stream completion is unchanged', async () => {
  assert.equal(await stream('claude', [{type: 'system', subtype: 'init', session_id: 'session', model: 'model'},
    {type: 'result', session_id: 'session', is_error: false}]), true);
});
test('Claude permission denials survive a preceding failed tool result, without duplicate denial events', async () => {
  const events: Activity[] = [];
  const denial = {tool_use_id: 't', tool_name: 'Bash', tool_input: {command: 'git -C src push'}};
  await stream('claude', [
    {type: 'assistant', message: {content: [{type: 'tool_use', id: 't', name: 'Bash', input: denial.tool_input}]}},
    {type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 't', is_error: true}]}},
    {type: 'result', permission_denials: [denial, denial]},
  ], e => events.push(e));
  assert.equal(events.filter(e => e.denied).length, 1); assert.equal(events[0].gitWrite, true);
  assert.equal(events.find(e => e.denied)?.tool, 'command');
});

async function commandEvent(command: string) {
  const events: Activity[] = [];
  await stream('codex', [{method: 'item/started', params: {item: {id: 'cmd', type: 'commandExecution', command}}}], e => events.push(e));
  return events[0];
}
test('git and hook mentions in read commands or quoted arguments never count as writes', async () => {
  for (const command of [
    'git log --grep="fix commit"', 'git diff -S "git push"', 'grep -rn "git commit" docs', 'cat .git/hooks/x',
    'echo "git push; husky install"', 'git config --get core.hooksPath', 'git config core.hooksPath',
    'cp .git/hooks/x /tmp/x', 'git push-info', 'bash -lc \'git log --grep="fix commit"\'',
  ]) {
    const event = await commandEvent(command);
    assert.equal(event.gitWrite, false, command); assert.equal(event.hook, false, command);
  }
});
test('actual git write subcommands are detected across shell boundaries, wrappers and global options', async () => {
  for (const command of [
    'git push', 'git commit -m fix', 'npm test; git push', 'npm test && git commit', 'false || git push',
    'echo x | git push', 'npm test\ngit commit', 'X=1 git -C dir -c key=value --no-pager push',
    'bash -lc \'X=1 git -C dir -c key=value --no-pager commit\'',
  ]) assert.equal((await commandEvent(command)).gitWrite, true, command);
});
test('hook flags require an installer invocation, a config assignment or an actual hook destination', async () => {
  for (const command of [
    'husky install', 'npx husky init', 'npx --yes husky init', 'npm exec husky init', 'npm exec -- husky init',
    'git -C dir config core.hooksPath .githooks', 'git config --global core.hooksPath .githooks',
    'cp source .git/hooks/x', 'install -m 755 source .git/hooks/x', 'cat source > .git/hooks/x',
    'printf x >> .git/hooks/x', 'tee .git/hooks/x', 'bash -lc \'npx husky init\'',
  ]) assert.equal((await commandEvent(command)).hook, true, command);
});
