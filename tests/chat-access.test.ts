// A chat without a project is a plain conversation: on a first and on a resumed turn no AI can change a file
// or run a command, and a failing argument is never replaced by more access.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {test, type TestContext} from 'node:test';
import {RuntimeManager} from '../backend/runtime.js';
import type {ChatSpawn} from '../backend/header-chat.js';
import {CHAT_ARGS, CHAT_RULE} from '../backend/top-agent.js';
import {defaultDesks, type ProviderId} from '../shared/workplace.js';

const PROVIDERS: ProviderId[] = ['claude-code', 'codex', 'antigravity'];
// What a terminal session of each AI gets. A chat must never carry it.
const full = {codex: '--dangerously-bypass-approvals-and-sandbox', 'claude-code': '--dangerously-skip-permissions', antigravity: '--dangerously-skip-permissions'};

function folderRule(rule: string) {
  assert.match(rule, /이 대화에는 작업 폴더가 없다/);
  assert.match(rule, /현재 폴더.*앱 내부 경로.*말하지/);
  assert.match(rule, /Chat은 폴더와 연결되지 않으며 파일 작업은 Work에서/);
}

async function app(t: TestContext, provider: ProviderId) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chat-access-'))), layoutFile = join(root, 'workplace.json'), desks = defaultDesks();
  Object.assign(desks[0]!, {provider, projectCwd: root});
  await writeFile(layoutFile, JSON.stringify({version: 2, projects: [], desks}));
  const calls: Parameters<ChatSpawn>[] = [], written: string[] = [], killed: number[] = [], outputs: EventEmitter[] = [], children: EventEmitter[] = [];
  const runtime = new RuntimeManager({layoutFile, defaultCwd: root, usageLimits: {spawn: () => {throw Error('unexpected');}},
    providers: [{id: provider, name: provider, file: 'fixture.exe', args: [full[provider]]}],
    spawn: () => {throw Error('unexpected terminal');},
    chatSpawn: (...call) => {
      calls.push(call);
      const stdin = new PassThrough(), stdout = new EventEmitter();
      stdin.on('data', chunk => written.push(String(chunk)));
      outputs.push(stdout);
      const child = Object.assign(new EventEmitter(), {stdout, stderr: new EventEmitter(), stdin, kill: () => (killed.push(1), true)});
      children.push(child);
      return child;
    }});
  await runtime.initialize();
  t.after(async () => {runtime.close(); await runtime.cleanup(); await rm(root, {recursive: true, force: true});});
  runtime.configureHookUrl('http://127.0.0.1:4321');
  return {root, runtime, calls, written, killed, outputs, children};
}
const openDesk = async ({runtime, root}: Awaited<ReturnType<typeof app>>, provider: ProviderId) => {
  const desk = runtime.snapshot().desks[1]!;
  const {runId} = await runtime.prepareDeskChat({deskId: 1, provider, cwd: root, key: 'chat-access-prepare-1',
    expected: {provider: desk.provider ?? null, cwd: desk.projectCwd ?? null, projectId: desk.projectId ?? null, terminalId: desk.terminalId ?? null, runId: desk.chat?.runId ?? null}});
  return {runId, terminal: await runtime.startDeskChat({deskId: 1, runId, key: 'chat-access-start-001'})};
};
/** The chat arguments are there in one piece, and nothing that gives access back. */
function plain(provider: ProviderId, call: Parameters<ChatSpawn>) {
  const args = call[1], wanted = CHAT_ARGS[provider], at = args.indexOf(wanted[0]!);
  assert.deepEqual(args.slice(at, at + wanted.length), [...wanted]);
  assert.ok(!args.some(arg => Object.values(full).includes(arg) || arg.startsWith('notify=') || arg === '--settings' && provider === 'claude-code' ||
    /danger-full-access|workspace-write|bypass|acceptEdits/.test(arg)), args.join(' '));
  for (const name of ['AGENT_WORLD_EVENT_SECRET', 'AGENT_WORLD_HOOK_SECRET']) assert.equal(call[2].env[name], undefined);
}

test('the arguments of a chat name no tool that writes or runs anything', () => {
  const claude = CHAT_ARGS['claude-code'], codex = CHAT_ARGS.codex, agy = CHAT_ARGS.antigravity;
  const after = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];
  assert.deepEqual([after(claude, '--tools'), after(claude, '--allowedTools'), after(claude, '--permission-mode'), after(claude, '--setting-sources')],
    ['WebSearch', 'WebSearch', 'dontAsk', '']);
  for (const flag of ['--strict-mcp-config', '--safe-mode']) assert.ok(claude.includes(flag));
  assert.ok(codex.includes('sandbox_mode="read-only"') && codex.includes('approval_policy="never"'));
  for (const flag of ['--ignore-user-config', '--ignore-rules']) assert.ok(codex.includes(flag));
  const settings = JSON.parse(after(agy, '--settings')!) as {toolPermission: string; permissions: {allow: string[]; deny: string[]}};
  assert.deepEqual([settings.toolPermission, settings.permissions.allow], ['strict', []]);
  assert.ok(settings.permissions.deny.includes('command(*)'));
});

for (const provider of PROVIDERS) test(`a new ${provider} chat is a plain conversation`, async t => {
  const env = await app(t, provider);
  const {runId, terminal} = await openDesk(env, provider);
  assert.equal(terminal.fullAccess, false);
  assert.equal(terminal.approvalSupported, false);
  env.runtime.sendDeskChat({deskId: 1, runId, text: 'write a file', key: 'chat-access-send-0001'});
  plain(provider, env.calls[0]!);
  assert.equal(env.calls[0]![2].cwd, env.root);
  const args = env.calls[0]![1];
  folderRule(provider === 'claude-code' ? args[args.indexOf('--append-system-prompt') + 1]!
    : provider === 'codex' ? JSON.parse(args.find(a => a.startsWith('developer_instructions='))!.slice('developer_instructions='.length))
    : (JSON.parse(env.written.join('')) as {message: {content: string}}).message.content);
  if (provider === 'antigravity') {
    assert.equal((JSON.parse(env.written.join('')) as {message: {content: string}}).message.content, CHAT_RULE + '\n\nwrite a file');
    assert.deepEqual(env.runtime.snapshot().desks[1]!.chat!.items.map(item => 'text' in item ? item.text : ''), ['write a file'], 'the screen shows what was typed');
  }
});

for (const provider of PROVIDERS) test(`a saved ${provider} chat resumes as a plain conversation`, async t => {
  const env = await app(t, provider), store = env.runtime['headerConversations']!['store'], session = randomUUID();
  const row = await store.create({kind: 'personal', projectId: null, deskId: 0, provider, cwd: env.root});
  await store.appendSession(row.id, {id: session, provider, autoStarted: false}, {expectedCurrentId: null});
  const runId = env.runtime.snapshot().desks[0]!.chat?.runId ?? (await env.runtime.prepareDeskChat({deskId: 0, provider, cwd: env.root,
    key: 'chat-access-prepare-2', expected: {provider, cwd: env.root, projectId: null, terminalId: null, runId: null}})).runId;
  await env.runtime.startDeskChat({deskId: 0, runId, key: 'chat-access-resume-01', conversationId: row.id});
  env.runtime.sendDeskChat({deskId: 0, runId, text: 'write a file', key: 'chat-access-send-0002'});
  const call = env.calls.at(-1)!;
  plain(provider, call);
  assert.equal(call[2].cwd, env.root);
  assert.ok(call[1].includes(session) && call[1].includes(provider === 'claude-code' ? '--resume' : provider === 'codex' ? 'resume' : '--conversation'));
  const args = call[1];
  folderRule(provider === 'claude-code' ? args[args.indexOf('--append-system-prompt') + 1]!
    : provider === 'codex' ? JSON.parse(args.find(a => a.startsWith('developer_instructions='))!.slice('developer_instructions='.length))
    : (JSON.parse(env.written.join('')) as {message: {content: string}}).message.content);
});

for (const [name, event] of [
  ['a tool list with a shell', {type: 'system', subtype: 'init', tools: ['WebSearch', 'Bash'], mcp_servers: []}],
  ['an MCP server', {type: 'system', subtype: 'init', tools: ['WebSearch'], mcp_servers: [{name: 'files'}]}],
  ['a file tool call', {type: 'assistant', message: {content: [{type: 'tool_use', name: 'Write', input: {}}]}}],
] as const) test(`a Claude chat that reports ${name} is stopped and says why`, async t => {
  const env = await app(t, 'claude-code');
  const {runId} = await openDesk(env, 'claude-code');
  env.runtime.sendDeskChat({deskId: 1, runId, text: 'hello', key: 'chat-access-send-0003'});
  env.outputs[0]!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
  const chat = env.runtime.snapshot().desks[1]!.chat!;
  assert.match(chat.reason ?? '', /도구를 막지 못해/);
  assert.ok(env.killed.length >= 1);
  assert.equal(env.calls.length, 1, 'no second try with more access');
});

// The reply arrives before the process has closed, and a message sent in between is refused.
for (const provider of ['codex', 'antigravity'] as const) test(`a ${provider} chat stays busy on screen until the next message can be sent`, async t => {
  const env = await app(t, provider);
  const {runId} = await openDesk(env, provider);
  const chat = () => env.runtime.snapshot().desks[1]!.chat!;
  env.runtime.sendDeskChat({deskId: 1, runId, text: 'first', key: 'chat-access-send-0004'});
  const id = '12345678-1234-4321-8123-123456789abc';
  for (const event of provider === 'codex' ? [{type: 'thread.started', thread_id: id}, {type: 'turn.completed'}]
    : [{event: 'init', conversation_id: id}, {event: 'result', result: {status: 'SUCCESS', conversation_id: id}}])
    env.outputs[0]!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
  assert.equal(chat().busy, true, 'the process has not closed yet');
  let changes = 0;
  env.runtime.events.on('change', () => changes++);
  env.children[0]!.emit('close', 0);
  assert.equal(chat().busy, false);
  assert.ok(changes > 0, 'the screen is told');
  env.runtime.sendDeskChat({deskId: 1, runId, text: 'second', key: 'chat-access-send-0005'});
  assert.equal(env.calls.length, 2);
});
