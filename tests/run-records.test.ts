import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {appendRun, importSupervisor, normalizeUsage, priceCalls, priceUsage, summarizeRuns, type RunRecord} from '../backend/run-records.js';
import {taskPerformance} from '../backend/task-performance.js';

const at = '2026-01-01T00:00:00Z';
const run: RunRecord = {
  id: 'run:1', task: 'task:1', tenant: 'tenant:a', team: 'team:b', performedBy: 'role:c',
  agent: 'claude', model: 'claude-opus-5-6', effort: 'medium', step: 'implementation',
  startedAt: at, seconds: 10, toolCalls: 3, input: 100, cached: 20, cacheWrite: 10, cacheWrite1h: 0, output: 5,
  usd: 2, usdSource: 'cli', result: 'pass', firstPass: true, rework: 0, tag: null, quality: 'complete', lessons: [],
};
async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'runs-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return {root, file: join(root, 'runs', 'runs.jsonl')};
}

test('Claude counts the final usage of each message once', () => {
  const message = (id: string, output_tokens: number) => ({id, usage: {input_tokens: 50,
    cache_read_input_tokens: 10, cache_creation_input_tokens: 5, cache_creation: {ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 0}, output_tokens}});
  const usage = normalizeUsage('claude', [message('a', 1), message('a', 3), message('b', 2)]);
  assert.deepEqual(usage, {input: 100, cached: 20, cacheWrite: 10, cacheWrite1h: 0, output: 5});
  // 100*4 + 20*0.2 + 10*5 + 5*20 = 554
  assert.deepEqual(priceUsage(run.model, usage), {usd: 0.000554, usdSource: 'price-table'});
});

test('Codex and Antigravity subtract resumed totals and keep thinking inside output', () => {
  const codex = normalizeUsage('codex', [{input_tokens: 165, cached_input_tokens: 40, cache_write_input_tokens: 15, output_tokens: 8}],
    {input_tokens: 35, cached_input_tokens: 20, cache_write_input_tokens: 5, output_tokens: 3});
  assert.deepEqual(codex, {input: 100, cached: 20, cacheWrite: 10, cacheWrite1h: 0, output: 5});
  // 800 + 8 + 100 + 200
  assert.equal(priceUsage('gpt-6.3-astra', codex).usd, 0.001108);
  const agy = normalizeUsage('antigravity', [{input_tokens: 150, cache_read_tokens: 30, output_tokens: 10, thinking_tokens: 2}],
    {input_tokens: 50, cache_read_tokens: 10, output_tokens: 5});
  assert.deepEqual(agy, {input: 100, cached: 20, cacheWrite: 0, cacheWrite1h: 0, output: 5});
  // 150 + 1.5 + 37.5
  assert.equal(priceUsage('gemini-4-hydrogen-medium', agy, at).usd, 0.000189);
  assert.deepEqual(priceUsage('orchestrator', agy), {usd: null, usdSource: 'unknown'});
  assert.equal(normalizeUsage('codex', []).input, null);
  assert.equal(normalizeUsage('antigravity', [{input_tokens: 1}], {input_tokens: 2}).input, null);
});

test('rejects private and invalid fields before append', async t => {
  const {file} = await setup(t);
  for (const patch of [{text: 'private'}, {tag: 'private text'}, {model: '../private'}, {input: -1},
    {seconds: NaN}, {lessons: [{}]}, {result: 'stopped'}, {usd: null}, {performedBy: 'team:x'}]) {
    await assert.rejects(appendRun(file, {...run, ...patch} as RunRecord));
  }
  await assert.rejects(readFile(file));
});

test('concurrent processes append one intact line per run', async t => {
  const {file} = await setup(t);
  await Promise.all([1, 2, 3].map(i => promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e',
      "import {appendRun} from './backend/run-records.ts'; await appendRun(process.argv[1],JSON.parse(process.argv[2]))",
      file, JSON.stringify({...run, id: 'run:' + i})])));
  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.deepEqual(lines.map(line => JSON.parse(line).id).sort(), ['run:1', 'run:2', 'run:3']);
});

test('imports Supervisor data once, preserving unknowns and omitting prose', async t => {
  const {root, file} = await setup(t);
  await mkdir(join(root, 'a', 'run'), {recursive: true});
  const events = [{dir: 'a', task: 7, action: 'approved', at}, {dir: 'b', task: 8, action: 'stopped', at}];
  await writeFile(join(root, 'tasks.jsonl'), events.map(x => JSON.stringify(x)).join('\r\n'));
  const summary = {task: 7, why: 'private', seconds: 15, rework: 1, launch: {codex: {modelArg: 'gpt-6.3-astra'}},
    tokens: {codex: {input: 100, cached: 20, output: 5}, agy: {input: 0, cached: 0, output: 0}}};
  await writeFile(join(root, 'a', 'run', 'summary.json'), JSON.stringify(summary));
  await importSupervisor(root, file);
  await importSupervisor(root, file);
  const data = await readFile(file, 'utf8');
  assert.doesNotMatch(data, /private/);
  const rows = data.trim().split('\n').map(x => JSON.parse(x));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => [r.result, r.firstPass, r.input, r.cacheWrite, r.usd, r.quality]),
    [['pass', false, 100, null, null, 'partial'], ['stopped', null, null, null, null, 'partial']]);
});

test('ROI includes failures and rework, reports denominators and waits for 20 observations', () => {
  const rows: RunRecord[] = [run, {...run, task: 'task:2', result: 'fail', firstPass: false, usd: 1, toolCalls: 15},
    {...run, task: 'task:3', result: 'unknown', firstPass: null, usd: 3, rework: 1, toolCalls: 50, quality: 'partial'}];
  const stats = summarizeRuns(rows, 30);
  assert.deepEqual(stats.success, {rate: 0.5, samples: 2});
  assert.deepEqual(stats.firstPass, {rate: 0.5, samples: 2});
  assert.equal(stats.costPerSuccess, 3);
  assert.equal(stats.breakEvenMinutes, 6);
  assert.equal(summarizeRuns(rows).breakEvenMinutes, null);
  assert.equal(stats.seconds, '기록 부족');
  assert.equal(stats.difficulty.low.samples, 1);
  assert.equal(stats.difficulty.medium.samples, 1);
  assert.equal(stats.difficulty.high.samples, 1);
  assert.deepEqual(summarizeRuns(Array.from({length: 20}, (_, seconds) => ({...run, task: null, seconds}))).seconds,
    {median: 9.5, min: 0, max: 19});
  assert.equal(summarizeRuns([...rows, {...run, usd: null, usdSource: 'unknown', quality: 'partial'}]).costPerSuccess, null);
});

test('task performance prices each Claude launch in USD and preserves unknown prices', async t => {
  const {root} = await setup(t);
  const headerUsageFile = join(root, 'header.jsonl');
  const call = {kind: 'call', at, sessionId: 'one', input: 100, cacheCreation: 10, cacheRead: 20, output: 5};
  const launch = {kind: 'launch', at, sessionId: 'one', modelArg: run.model};
  async function cost(modelArg: string) {
    await writeFile(headerUsageFile, [launch, call, {...launch, modelArg}, call].map(x => JSON.stringify(x)).join('\r\n'));
    return (await taskPerformance({supervisorFolder: root, headerUsageFile})).efficiency.daily[0].claude.costUnits;
  }
  // Opus 554 + Sonnet 277 millionths
  assert.equal(await cost('claude-sonnet-5-6'), 0.000831);
  const daily = (await taskPerformance({supervisorFolder: root, headerUsageFile})).efficiency.daily;
  assert.equal(daily[0].claude.costIsMinimum, true);
  assert.equal(await cost('unpriced'), null);
});

test('imports historical attempts without duplicating aggregate usage or task outcomes', async t => {
  const {root, file} = await setup(t);
  await mkdir(join(root, 'x', 'run'), {recursive: true});
  const events = [{action: 'new', status: 'FAIL', seconds: 13}, {action: 'rework', seconds: 9}, {action: 'approved'}];
  await writeFile(join(root, 'tasks.jsonl'), events.map(e => JSON.stringify({...e, at, task: 9, dir: 'x'})).join('\n'));
  const summary = {task: 9, rework: 1, seconds: 9, tokens: {
    codex: {input: 100, cached: 20, output: 5}, agy: {input: 50, cached: 10, output: 2}}};
  await writeFile(join(root, 'x', 'run', 'summary.json'), JSON.stringify(summary));
  await importSupervisor(root, file);
  const runs = (await readFile(file, 'utf8')).trim().split('\n').map(x => JSON.parse(x));
  assert.deepEqual(runs.map(r => r.input), [null, 100, 50]);
  assert.deepEqual(runs.map(r => r.seconds), [13, 9, null]);
  assert.deepEqual(summarizeRuns(runs).success, {samples: 1, rate: 1});
});

test('rejects invented prices and stopped records that claim zero cost', async t => {
  const {file} = await setup(t);
  await assert.rejects(appendRun(file, {...run, model: 'missing', usdSource: 'price-table', usd: 0}));
  await assert.rejects(appendRun(file, {...run, result: 'stopped', firstPass: null, quality: 'partial', usd: 0}));
});

test('retries count once, add tool calls and cannot earn first pass', () => {
  const attempts: RunRecord[] = [{...run, result: 'fail', firstPass: false, toolCalls: 7}, run];
  const summary = summarizeRuns(attempts);
  assert.deepEqual(summary.success, {samples: 1, rate: 1});
  assert.deepEqual(summary.firstPass, {samples: 1, rate: 0});
  assert.equal(summary.difficulty.medium.samples, 1);
  assert.equal(summary.costPerSuccess, 4);
  assert.equal(summarizeRuns(Array(20).fill(run)).seconds, '기록 부족');
  assert.equal(summarizeRuns([run, {...run, task: null, rework: 1, firstPass: null}]).firstPass.rate, 0.5);
});

test('first-pass samples require evidence and a retry overrides an apparent first pass', () => {
  const unknown = {...run, firstPass: null, rework: null, quality: 'partial' as const};
  assert.deepEqual(summarizeRuns([unknown]).firstPass, {samples: 0, rate: null});
  const stats = summarizeRuns([unknown, {...run, task: 'task:2'}, {...unknown, task: 'task:3', rework: 1},
    {...run, task: 'task:4'}, {...unknown, task: 'task:4', firstPass: false}]);
  assert.deepEqual(stats.success, {samples: 4, rate: 1});
  assert.deepEqual(stats.firstPass, {samples: 3, rate: 1 / 3});
});

test('accepts mixed Claude write durations up to the all-hour upper bound', async t => {
  const {file} = await setup(t);
  const base = {input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 10};
  const messages = [{id: 'a', usage: {...base, cache_creation: {ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 8}}},
    {id: 'b', usage: base}];
  const record = {...run, ...normalizeUsage('claude', messages), ...priceCalls('claude', run.model, messages, at)};
  assert.equal(record.cacheWrite1h, null);
  assert.equal(record.quality, 'partial');
  // 8 one-hour writes at 8 plus 12 writes at 5, maximum 20 at 8.
  assert.equal(record.usd, 0.000124);
  await appendRun(file, record);
  await assert.rejects(appendRun(file, {...record, id: 'run:2', usd: 0.000161}));
});

test('cost coverage distinguishes missing and lower-bound amounts', () => {
  const missing: RunRecord = {...run, quality: 'partial', usd: null, usdSource: 'unknown'};
  const summary = summarizeRuns([run, missing, {...missing, task: null}, {...run, task: null}]);
  assert.deepEqual(summary.costCoverage, {complete: 1, partial: 1, unknown: 1, minimumUsd: 4});
  assert.equal(summary.costPerSuccess, null);
  assert.equal(summary.breakEvenMinutes, null);
});

test('Claude split cache writes, missing split, prompt tiers and Gemini expiry', async t => {
  const usage = normalizeUsage('claude', [{id: 'a', usage: {input_tokens: 100, cache_read_input_tokens: 20,
    cache_creation_input_tokens: 10, cache_creation: {ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 4}, output_tokens: 5}}]);
  assert.equal(usage.cacheWrite1h, 4);
  // 400 + 4 + 30 + 32 + 100
  assert.equal(priceUsage(run.model, usage).usd, 0.000566);
  assert.equal(priceUsage(run.model, {...usage, cacheWrite1h: null}).quality, 'partial');
  const {file} = await setup(t);
  await assert.rejects(appendRun(file, {...run, cacheWrite1h: 11}));
  await assert.rejects(appendRun(file, {...run, cacheWrite1h: null}));
  const gemini = {...run, cacheWrite: 0, cacheWrite1h: 0};
  assert.equal(priceUsage('gemini-4-neon', gemini, '2027-01-11T23:59:59Z').usd, 0.000378);
  assert.equal(priceUsage('gemini-4-neon', gemini, '2027-01-12T00:00:00Z').usd, null);
  assert.equal(priceUsage('gemini-4-neon', {...gemini, startedAt: '2027-01-12T00:00:00Z'}).usd, null);
});

test('long aggregate estimates use short rates as a minimum, individual calls use their own tier', () => {
  const total = {...run, model: 'gpt-6.2-astra', agent: 'codex' as const, input: 272000};
  const price = priceUsage(total.model, total);
  // 272000*8 + 8 + 100 + 200
  assert.equal(price.usd, 2.176308);
  assert.equal(price.quality, 'partial');
  const summary = summarizeRuns([{...total, ...price}]);
  assert.equal(summary.costPerSuccess, null);
  assert.equal(summary.costCoverage.minimumUsd, 2.176308);
  // (2176000 + 8 + 100)*2 + 300
  assert.equal(priceUsage(total.model, total, at, true).usd, 4.352516);
});

test('task performance prices Haiku per call across the threshold', async t => {
  const {root} = await setup(t);
  const file = join(root, 'header.jsonl');
  const call = {kind: 'call', at, sessionId: 'one', model: 'claude-haiku-5-5', input: 100000, cacheRead: 0, cacheCreation: 0, output: 10};
  await writeFile(file, [call, {...call, input: 100001}].map(x => JSON.stringify(x)).join('\n'));
  // 10000 + 5 + 50000.5 + 25
  const daily = (await taskPerformance({supervisorFolder: root, headerUsageFile: file})).efficiency.daily;
  assert.equal(daily[0].claude.costUnits, 0.0600305);
});

test('prices deduplicated Claude messages and Codex call deltas before adding them', () => {
  const msg = (id: string, input_tokens: number) => ({id, usage: {input_tokens, cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0, output_tokens: 10}});
  const haiku = priceCalls('claude', 'claude-haiku-5-5', [msg('x', 1), msg('x', 100000), msg('y', 100001)], at);
  assert.equal(haiku.usd, 0.0600305);
  const snapshot = (input_tokens: number) => ({input_tokens, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0});
  // 272000 short + 272001 long at Terra rates
  const terra = priceCalls('codex', 'gpt-6.1-terra', [snapshot(272100), snapshot(544101)], at, snapshot(100));
  assert.equal(terra.usd, 0.816002);
});

test('all additional model prices cover short prompt and hour-write rates', () => {
  // 100 input, 20 cached, 10 writes, 5 output
  for (const [model, millionths] of [['gpt-6-luna', 13.95], ['gpt-6-sol', 279], ['gpt-6-astra', 1395],
    ['claude-fable-5-2', 1104], ['claude-haiku-5-5', 13.95]] as const) {
    assert.equal(priceUsage(model, run).usd, millionths / 1e6);
  }
  assert.equal(priceUsage('claude-fable-5-2', {...run, cacheWrite1h: 10}).usd, 0.001164);
});

test('native supervisor turns replace totals and attempts per task', async t => {
  const {root, file} = await setup(t);
  await appendRun(join(root, 'runs.jsonl'), run);
  await writeFile(join(root, 'tasks.jsonl'), [1, 1, 2].map(task =>
    JSON.stringify({task, dir: 'job-' + task, action: 'run', status: 'FAIL'})).join('\r\n'));
  await importSupervisor(root, file);
  await importSupervisor(root, file);
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.filter(r => r.task === 'task:1'), [run]);
  assert.equal(rows.filter(r => r.task === 'task:2').length, 1);
});
