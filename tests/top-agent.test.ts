import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {spawn, type ChildProcess} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAsk} from '../backend/top-agent.js';

const schema = {type: 'object', properties: {answer: {type: 'string'}}, required: ['answer']};
const claude = {role: 'role:top', cli: 'claude' as const, model: 'claude-haiku-5-5'};
const agy = {role: 'role:top', cli: 'antigravity' as const, model: 'gemini-4-neon-low'};

type Launch = {file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; input: string; files: string[]};
// Refuses the argument mistakes the installed CLIs refuse.
function refuses(args: string[]) {
  const known: Record<string, number> = args.includes('--tools')
    ? {'-p': 0, '--output-format': 1, '--verbose': 0, '--model': 1, '--tools': 1, '--strict-mcp-config': 0, '--mcp-config': 1,
      '--setting-sources': 1, '--safe-mode': 0, '--disable-slash-commands': 0, '--no-session-persistence': 0, '--permission-mode': 1,
      '--json-schema': 1}
    : {'--output-format': 1, '--settings': 1, '--model': 1, '--effort': 1, '--json-schema': 1, '--no-server': 0,
      '--disable-slash-commands': 0, '-p': 1};
  for (let i = 0; i < args.length; i++) {
    if (!(args[i] in known)) return 'unknown flag ' + args[i];
    i += known[args[i]];
  }
  if (args.includes('stream-json') && !args.includes('--verbose')) return 'stream-json requires --verbose';
  if (args.includes('--effort') && /-(low|medium|high)$/.test(args[args.indexOf('--model') + 1])) return 'effort is part of the model';
  if (args.reduce((n, a) => n + a.length + 3, 0) > 32767) return 'command line too long';
}
function fake(output: (launch: Launch) => string) {
  const launches: Launch[] = [], kills: number[] = [];
  const run = (file: string, args: string[], options: {cwd?: string | URL; env?: NodeJS.ProcessEnv}) => {
    const launch: Launch = {file, args, cwd: String(options.cwd), env: options.env!, input: '', files: readdirSync(String(options.cwd))};
    launches.push(launch);
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    stdin.on('data', chunk => { launch.input += chunk; });
    const child = Object.assign(new EventEmitter(), {stdin, stdout, stderr, exitCode: null as number | null, signalCode: null,
      kill() { kills.push(launches.length); child.exitCode = 1; setImmediate(() => child.emit('close', 1)); return true; }});
    setTimeout(() => {
      if (child.exitCode !== null) return;
      const refused = refuses(args);
      if (!refused) stdout.write(output(launch));
      setImmediate(() => { if (child.exitCode === null) { child.exitCode = refused ? 1 : 0; child.emit('close', child.exitCode); } });
    }, 10);
    return child as unknown as ChildProcess;
  };
  return {launches, kills, ask: createAsk({spawn: run, executable: async cli => 'installed-' + cli, env: {HOME: 'kept-home', PATH: 'x'}})};
}
const lines = (...events: unknown[]) => events.map(e => JSON.stringify(e)).join('\n') + '\n';
const init = (over = {}) => ({type: 'system', subtype: 'init', tools: ['StructuredOutput'], mcp_servers: [], ...over});
const result = (over = {}) => ({type: 'result', subtype: 'success', is_error: false, structured_output: {answer: '네'},
  permission_denials: [], session_id: 'session-1', total_cost_usd: 0.001,
  usage: {input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 2, output_tokens: 4}, ...over});
const agyAnswer = (over = {}) => JSON.stringify({status: 'SUCCESS', structured_output: {answer: '네'}, conversation_id: 'conversation-1',
  usage: {input_tokens: 7, cache_read_tokens: 0, output_tokens: 2}, ...over});

test('claude runs once without tools, prompt on stdin, in an empty folder that is removed', async () => {
  const cli = fake(() => lines(init(), result()));
  const answer = await cli.ask(claude, '긴 지시 "따옴표"', schema);
  assert.deepEqual(answer, {ok: true, value: {answer: '네'}, session: 'session-1',
    usage: {input: 3, cached: 2, cacheWrite: 0, cacheWrite1h: 0, output: 4, usd: 0.001}});
  const [launch] = cli.launches;
  assert.equal(launch.input, '긴 지시 "따옴표"');
  assert.ok(!launch.args.join(' ').includes('긴 지시'));
  assert.equal(launch.args[launch.args.indexOf('--tools') + 1], '');
  assert.equal(launch.args[launch.args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.equal(launch.args[launch.args.indexOf('--setting-sources') + 1], '');
  assert.deepEqual(launch.files, []);
  assert.ok(!existsSync(launch.cwd));
  assert.equal(launch.env.HOME, 'kept-home');
});

for (const [name, output] of Object.entries({
  'a tool in the init list': lines(init({tools: ['StructuredOutput', 'Bash']}), result()),
  'an MCP server': lines(init({mcp_servers: [{name: 'x'}]}), result()),
  'a tool call': lines(init(), {type: 'assistant', message: {content: [{type: 'tool_use', name: 'Read'}]}}, result()),
  'no init event': lines(result()),
  'is_error with success': lines(init(), result({is_error: true})),
  'a denied action': lines(init(), result({permission_denials: [{tool_name: 'Bash'}]})),
  'no structured answer': lines(init(), result({structured_output: undefined, result: '네'})),
  'a missing required field': lines(init(), result({structured_output: {other: 1}})),
  'nothing': '',
  'broken JSON': '{\n',
})) test('claude fails on ' + name, async () => {
  const answer = await fake(() => output).ask(claude, '질문', schema);
  assert.equal(answer.ok, false);
  assert.match((answer as {reason: string}).reason, /[가-힣]/);
});

test('antigravity uses strict settings and the model suffix instead of --effort', async () => {
  const cli = fake(() => agyAnswer());
  const answer = await cli.ask(agy, '질문', schema);
  assert.deepEqual(answer, {ok: true, value: {answer: '네'}, session: 'conversation-1',
    usage: {input: 7, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 2}});
  const [launch] = cli.launches;
  assert.deepEqual(JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]),
    {toolPermission: 'strict', permissions: {allow: [], deny: ['command(*)', 'mcp(*)', 'read_file(*)']}});
  assert.ok(!launch.args.includes('--effort') && !launch.args.includes('--dangerously-skip-permissions'));
  assert.ok(launch.args.at(-1)!.startsWith('질문\n'));
  assert.deepEqual([launch.env.HOME, launch.files, existsSync(launch.cwd)], ['kept-home', [], false]);
  assert.equal((await cli.ask({...agy, model: 'gemini-pro-orchestrator'}, '질문', schema)).ok, true);
  assert.equal(cli.launches[1].args[cli.launches[1].args.indexOf('--effort') + 1], 'medium');
  const parsed = fake(() => agyAnswer({structured_output: undefined, response: '{"answer":"예"}'}));
  assert.deepEqual((await parsed.ask(agy, '질문', schema) as {value: unknown}).value, {answer: '예'});
});

test('antigravity cached tokens are not counted twice', async () => {
  // Numbers of a real call: total_tokens is input plus output.
  const usage = {input_tokens: 18190, cache_read_tokens: 12873, output_tokens: 1536, total_tokens: 19726};
  const answer = await fake(() => agyAnswer({usage})).ask(agy, '질문', schema);
  assert.deepEqual((answer as {usage: unknown}).usage, {input: 5317, cached: 12873, cacheWrite: 0, cacheWrite1h: 0, output: 1536});
});

for (const [name, output] of Object.entries({
  'a denied action': agyAnswer({denied_actions: ['command']}),
  'an empty answer': agyAnswer({structured_output: undefined, response: ''}),
  'an error status': agyAnswer({status: 'ERROR'}),
  'text that is not JSON': 'hello',
})) test('antigravity fails on ' + name, async () => {
  assert.equal((await fake(() => output).ask(agy, '질문', schema)).ok, false);
});

test('a too long antigravity prompt is refused and never cut; codex and unknown models never start', async () => {
  const cli = fake(() => agyAnswer());
  for (const prompt of ['가'.repeat(30000), '"'.repeat(16000)]) {
    assert.match((await cli.ask(agy, prompt, schema) as {reason: string}).reason, /너무 깁니다/);
  }
  assert.equal((await cli.ask({...claude, cli: 'codex' as 'claude'}, '질문', schema)).ok, false);
  assert.equal((await cli.ask({...claude, model: '--dangerously-skip-permissions'}, '질문', schema)).ok, false);
  assert.equal(cli.launches.length, 0);
});

for (const how of ['timeout', 'shutdown']) test(how + ' kills the whole process tree', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-tree-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const script = join(dir, 'cli.cjs'), pids = join(dir, 'pids');
  writeFileSync(script, `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {stdio: 'ignore'});
require('node:fs').writeFileSync(${JSON.stringify(pids)}, JSON.stringify([process.pid, child.pid]));
setTimeout(() => {}, 60000);`);
  const stop = new AbortController();
  const ask = createAsk({executable: async () => process.execPath, env: process.env, signal: stop.signal,
    timeoutMs: how === 'timeout' ? 3000 : 60000,
    spawn: (file, _args, options) => spawn(file, [script], options)});
  const pending = ask(claude, '질문', schema);
  if (how === 'shutdown') {
    while (!existsSync(pids)) await new Promise(resolve => setTimeout(resolve, 20));
    await new Promise(resolve => setTimeout(resolve, 100));
    stop.abort();
  }
  const answer = await pending;
  assert.equal(answer.ok, false);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(JSON.parse(readFileSync(pids, 'utf8')).filter(alive), []);
  if (how === 'shutdown') assert.equal((await ask(claude, '질문', schema)).ok, false);
});
