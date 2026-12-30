import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const next = fileURLToPath(new URL('../', import.meta.url));
const spec = {
  id: 991246, name: 'model-settings-fixture', title: 'fixture',
  prompt: 'RISK: low — model settings test fixture',
  owns: ['owned.txt'], checks: [{name: 'fixture', node: ['-e', ''], countTests: true}],
};
const verify = {
  brief: 'Model settings fixture verification',
  script: 'scripts/verify-model-fixture.ts',
  report: 'artifacts/qa-991246-model-fixture.json',
  run: ['-e', ''],
};

function fixture(t, settings = {}) {
  const root = fs.mkdtempSync(path.join(next, 't6-fixtures/tmp-model-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const here = path.join(root, 'supervisor-poc/next');
  const appdata = path.join(root, 'data/appdata');
  const agent = path.join(here, 't6-fixtures/agent.mjs');
  const argvFile = path.join(root, 'artifacts/argv.jsonl');
  const taskFile = path.join(here, 'fixture/task.json');
  const runDir = path.join(here, 'fixture/run');
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
  };
  for (const file of ['queue.mjs', 'dispatch.mjs', 'supervisor.mjs', 'qa-report.mjs', 'qa-static-check.mjs', 'check-output.mjs', 'codex-report.mjs', 'agy-text.mjs', 'qa-sandbox.mjs', 't6-fixtures/sandbox.mjs', 'review-brief.mjs']) {
    write(path.join(here, file), fs.readFileSync(path.join(next, file)));
  }
  for (const file of ['shared/run-usage.mjs', 'config/prices.json']) write(path.join(root, file), fs.readFileSync(path.join(next, '../..', file)));
  write(path.join(root, 'shared/model-settings.mjs'), fs.readFileSync(path.join(next, '../../shared/model-settings.mjs')));
  write(path.join(here, 't6-fixtures/original.mjs'), fs.readFileSync(path.join(next, 't6-fixtures/agent.mjs')));
  write(agent, `
    import fs from 'node:fs';
    const [agent, ...args] = process.argv.slice(2);
    const promptAt = agent === 'codex' ? args.length - 1 : args.indexOf('-p') + 1;
    const fixturePrompt = args[promptAt].includes('model settings test fixture');
    args[promptAt] = '<prompt>';
    if (agent === 'codex' && args[1] === 'resume') {
      process.env.SUPERVISOR_FIXTURE_EDITS = JSON.stringify([{phase: 'codex', file: 'owned.txt', content: String(Date.now())}]);
    }
    const checkpoint = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(runDir, 'checkpoint.json'))}, 'utf8'));
    fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify({agent, args, fixturePrompt, checkpointArgs: checkpoint.modelArgs?.[agent]}) + '\\n');
    await import('./original.mjs');
  `);
  fs.mkdirSync(path.dirname(argvFile), {recursive: true});
  write(taskFile, JSON.stringify({...spec, ...settings, project: '../../..'}));
  if (settings.verify) write(path.join(root, verify.script), '');
  const extra = {};
  function invoke(module, ...args) {
    const result = spawnSync(process.execPath, [path.join(here, module), ...args], {
      cwd: root, encoding: 'utf8', timeout: 15000, windowsHide: true,
      env: {...process.env, APPDATA: appdata, HOME: appdata, USERPROFILE: appdata, SUPERVISOR_TEST_AGENT: agent,
        SUPERVISOR_FIXTURE_PROJECT: root, SUPERVISOR_FIXTURE_EDITS: '[]', SUPERVISOR_FIXTURE_QA_REPORT: '',
        SUPERVISOR_FIXTURE_QA_VERDICT: 'SCRIPT_ERROR', ...extra},
    });
    assert.ifError(result.error);
    return result;
  }
  const records = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return {
    retire: () => write(taskFile, JSON.stringify({...spec, agent:'agy', project:'../../..'})),
    replayCheckpoint: turn => {
      const state = JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8'));
      write(path.join(runDir, 'checkpoint.json'), JSON.stringify({...state, stage: 'Codex 실행', pid: 0, pendingTurn: turn}));
    },
    extra, runs: () => records(path.join(here, 'runs.jsonl')),
    breakRecords: () => fs.mkdirSync(path.join(here, 'runs.jsonl')),
    policy: (contents, location = 'appdata') => write(
      path.join(location === 'appdata' ? path.join(appdata, 'Agent World') : path.join(root, 'data'), 'model-settings.local.json'),
      typeof contents === 'string' ? contents : JSON.stringify(contents),
    ),
    run(...args) {
      if (args[0] === '--verify') {
        // Exercise manual verification rather than dispatch's queued delegation.
        const queueFile = path.join(here, 'queue.json');
        const queue = JSON.parse(fs.readFileSync(queueFile));
        queue.items = queue.items.filter(item => !(item.id === spec.id && item.status === 'queued'));
        fs.writeFileSync(queueFile, JSON.stringify(queue));
      }
      const result = invoke('supervisor.mjs', taskFile, ...args);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const {launch, status} = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json'), 'utf8'));
      return {
        brief: fs.readFileSync(path.join(runDir, 'review-brief.md'), 'utf8'), launch, status, stderr: result.stderr, finishes: records(path.join(runDir, 'events.jsonl')).filter(event => event.event === 'agent_finished'),
        turns: records(argvFile),
        starts: records(path.join(runDir, 'events.jsonl')).filter(event => event.event === 'agent_started'),
      };
    },
    feedback: () => {
      const file = path.join(runDir, 'feedback.txt');
      write(file, 'Rework fixture');
      return file;
    },
    check(fields) {
      const file = path.join(here, 'spec.json');
      write(file, JSON.stringify({...spec, id: spec.id + 1, ...fields,
        ...(fields.verify && {verify: {...fields.verify, report: 'artifacts/qa-991247-model-fixture.json'}})}));
      return invoke('dispatch.mjs', 'check', file);
    },
  };
}

const policy = effort => ({version: 1, agents: {codex: {effort}}});
const codexOnly = rows => rows.filter(row => row.agent === 'codex');
const codexFlags = args => args.flatMap((arg, i) =>
  arg === '-m' || (arg === '-c' && args[i + 1].startsWith('model_reasoning_effort=')) ? [arg, args[i + 1]] : [],
);

test('Codex exec places the default medium effort before the final prompt', t => {
  const {launch, turns: [{args, fixturePrompt, checkpointArgs}], starts} = fixture(t).run();
  assert.equal(args[0], 'exec');
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=medium']);
  assert.ok(fixturePrompt, 'the last argument is the task prompt');
  assert.deepEqual(checkpointArgs, ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=medium']);
  assert.deepEqual(launch, {policyFile: 'none', codex: {
    modelArg: 'gpt-6.1-sol', effortArg: 'medium', source: {model: 'app', effort: 'app'}, fallbackReason: null,
  }});
  assert.deepEqual(starts[0].launch, launch);
});

test('Codex passes a custom model and records why its effort was omitted', t => {
  const {launch, turns: [{args}]} = fixture(t, {model: 'gpt-x', effort: 'high'}).run();
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-x']);
  assert.equal(launch.codex.modelArg, 'gpt-x');
  assert.equal(launch.codex.effortArg, null);
  assert.ok(launch.codex.fallbackReason);
});

for (const effort of [undefined, 'high', 'cli']) test(`APPDATA policy with task effort ${effort}`, t => {
  const f = fixture(t, {effort});
  f.policy(policy('low'), 'appdata');
  f.policy(policy('medium'), 'project');
  const {launch, turns: [{args}]} = f.run();
  assert.equal(launch.policyFile, 'appdata');
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-6.1-sol', ...(effort === 'cli' ? [] : ['-c', `model_reasoning_effort=${effort ?? 'low'}`])]);
});

test('project policy is used when the APPDATA file is absent', t => {
  const f = fixture(t);
  f.policy(policy('low'), 'project');
  const {launch, turns: [{args}]} = f.run();
  assert.equal(launch.policyFile, 'project');
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=low']);
});

test('invalid APPDATA policy keeps its origin, records the error, and uses defaults', t => {
  const f = fixture(t);
  f.policy('private invalid policy');
  f.policy(policy('low'), 'project');
  const {launch, turns: [{args}], starts} = f.run();
  assert.equal(launch.policyFile, 'appdata');
  assert.ok(launch.policyError);
  assert.doesNotMatch(JSON.stringify(launch), /private invalid policy/);
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=medium']);
  assert.deepEqual(starts[0].launch, launch);
});

for (const first of [{effort: 'low'}, {model: 'gpt-x', effort: 'high'}]) {
  test(`Codex resume refreshes flags (${first.model ?? first.effort}) across Supervisor runs`, t => {
    const f = fixture(t);
    f.policy({version: 1, agents: {codex: first}});
    const initial = f.run();
    const expected = first.model ? ['-m', 'gpt-x'] : ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=low'];
    assert.deepEqual(codexFlags(initial.turns[0].args), expected);
    f.policy(policy('medium'));
    const resumed = f.run('--rework', f.feedback());
    assert.equal(resumed.status, 'VERIFY_PENDING');
    const args = codexOnly(resumed.turns)[1].args;
    assert.deepEqual(args.slice(0, 2), ['exec', 'resume']);
    assert.ok(args.includes('fixture-thread'));
    assert.deepEqual(codexFlags(args), ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=medium']);
    const {agy, ...implementation} = resumed.launch;
    assert.deepEqual(codexOnly(resumed.starts)[1].launch, implementation);
    assert.deepEqual(resumed.starts.at(-1).launch.agy, agy);
  });
}

for (const effort of ['high', undefined]) test(`AGY verify uses ${effort ?? 'medium'} before -p on every conversation turn`, t => {
  const f = fixture(t, {verify: {...verify, model:'gemini-pro-orchestrator', effort}});
  assert.equal(f.run().status, 'QA_DELEGATED');
  const initial = f.run('--verify');
  f.policy({version: 1, agents: {antigravity: {effort: 'low'}}});
  const {launch, turns, starts} = f.run('--verify');
  const agy = turns.filter(turn => turn.agent === 'agy');
  assert.ok(agy.length > 1);
  for (const [i, {args}] of agy.entries()) {
    const index = args.indexOf('--effort');
    assert.ok(index >= 0 && index < args.indexOf('-p'));
    assert.equal(args[index + 1], effort ?? (i < initial.turns.length - 1 ? 'medium' : 'low'));
    if (i > 0) assert.equal(args[args.indexOf('--conversation') + 1], 'fixture-agy');
  }
  assert.equal(launch.agy.effortArg, effort ?? 'low');
  assert.deepEqual(starts.at(-1).launch, launch);
});

test('reject AGY implementation before invoking agent', t => {
  const f = fixture(t, {agent: 'agy'});
  assert.match(f.check({agent: 'agy'}).stderr, /구현/);
  assert.throws(() => f.run(), /구현/);
  const old = fixture(t);
  old.run();
  old.replayCheckpoint(null);
  old.retire();
  const restored = old.run('--recover');
  assert.equal(restored.status, 'INTERRUPTED');
  assert.equal(restored.turns.length, 1);
});

test('strict AGY uses no workspace or file grant', t => {
  const f = fixture(t, {verify});
  f.run();
  const {args} = f.run('--verify').turns.find(turn => turn.agent === 'agy');
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.toolPermission, 'strict');
  assert.deepEqual(settings.permissions.allow, []);
  assert.deepEqual(settings.permissions.deny.sort(), ['command(*)','mcp(*)','read_file(*)']);
  assert.ok(!args.includes('--add-dir') && !args.includes('--dangerously-skip-permissions'));
});

test('dispatch check validates model and effort for both implementation and verification', t => {
  const f = fixture(t);
  for (const [fields, field] of [
    [{team: '../bad'}, 'team'], [{team: null}, 'team'], [{team: 'sk-fake'}, 'team'], [{model: '-rf'}, 'model'], [{effort: 'huge'}, 'effort'],
    [{verify: {...verify, model: '-rf'}}, 'verify.model'], [{verify: {...verify, effort: 'huge'}}, 'verify.effort'],
    [{agent: 'agy', model: '-rf'}, 'model'],
  ]) {
    const result = f.check(fields);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.ok(result.stderr.includes(field + ':'), result.stderr);
  }
  for (const fields of [{effort: 'high'}, {model: 'gpt-x', effort: 'cli', verify: {...verify, model: 'agy-x', effort: 'high'}}]) {
    const result = f.check(fields);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
});

const A = 'gpt-6.1-sol', B = 'gpt-6.2-sol';
const choose = (f, model, turn = {}) => {
  f.policy({version: 1, agents: {codex: {model}}});
  f.extra.SUPERVISOR_FIXTURE_TURN = JSON.stringify(turn);
};
test('Turn A B A retains the thread and records the reported model', t => {
  const f = fixture(t);
  choose(f, A);
  f.run();
  choose(f, B, {model: 'gpt-6.3-astra'});
  f.run('--rework', f.feedback());
  choose(f, A);
  const result = f.run('--rework', f.feedback());
  const turns = codexOnly(result.turns), finishes = codexOnly(result.finishes);
  assert.deepEqual(turns.map(t => codexFlags(t.args)[1]), [A, B, A]);
  assert.ok(turns.slice(1).every(t => t.args.at(-2) === 'fixture-thread'));
  assert.deepEqual(finishes.map(e => e.requested_model), [A, B, A]);
  assert.equal(finishes[1].actual_model, 'gpt-6.3-astra');
  assert.ok(finishes.every(e => e.session_id === 'fixture-thread'));
});

test('Turn records price only cumulative differences with the reported model', async t => {
  const {priceUsage, validateRun} = await import('../../../shared/run-usage.mjs');
  const f = fixture(t, {team: 'red'});
  const usage = n => ({input_tokens: n * 10, cached_input_tokens: 2 * n, cache_write_input_tokens: 0, output_tokens: n});
  choose(f, A, {usage: usage(2)});
  f.run();
  choose(f, B, {model: 'gpt-6.3-astra', usage: usage(3)});
  f.run('--rework', f.feedback());
  const all = f.runs();
  all.forEach(validateRun);
  const records = codexOnly(all);
  assert.deepEqual(records.map(r => [r.input, r.cached, r.output, r.rework]), [[16,4,2,0], [8,2,1,1]]);
  const r = records[1];
  assert.equal(r.model, 'gpt-6.3-astra');
  assert.equal(r.usd, priceUsage(r.model, r).usd);
  assert.ok(r.usd > 0);
  assert.equal(r.team, 'team:red');
});

for (const [turn, status, count] of [
  [{fail: 'unsupported model', only: B}, 'VERIFY_PENDING', 3],
  [{fail: 'unsupported model'}, 'NEEDS_USER', 3],
  [{fail: 'rate limit'}, 'RATE_LIMITED', 2],
  [{fail: 'unauthorized'}, 'AUTH_REQUIRED', 2],
  [{fail: 'timed out'}, 'TIMED_OUT', 2],
  [{thread_id: 'different'}, 'NEEDS_USER', 3],
]) test('Turn retry ' + status + ' ' + (turn.fail ?? 'wrong id'), t => {
  const f = fixture(t);
  f.run();
  choose(f, B, turn);
  const result = f.run('--rework', f.feedback());
  assert.equal(result.status, status);
  const turns = codexOnly(result.turns);
  assert.equal(turns.length, count);
  assert.equal(codexOnly(f.runs()).length, count);
  if (count === 3) assert.equal(codexFlags(turns[2].args)[1], A);
  assert.ok(turns.slice(1).every(t => t.args.at(-2) === 'fixture-thread'));
});

test('Turn record errors are visible and nonfatal', t => {
  const f = fixture(t);
  f.breakRecords();
  const result = f.run();
  assert.equal(result.status, 'VERIFY_PENDING');
  assert.match(result.stderr, /실행 기록/);
});

test('Turn replay after append deduplicates the completed row', t => {
  const f = fixture(t);
  f.run();
  const [turn] = f.runs();
  f.replayCheckpoint(turn);
  assert.equal(f.run('--recover').status, 'INTERRUPTED');
  assert.deepEqual(f.runs(), [turn]);
});

test('Turn AGY rejects a different resumed conversation and keeps unknown usage null', t => {
  const f = fixture(t, {verify});
  f.run();
  f.run('--verify');
  f.extra.SUPERVISOR_FIXTURE_TURN = JSON.stringify({conversation_id: 'other-conversation'});
  const result = f.run('--verify');
  assert.equal(result.status, 'NEEDS_USER');
  const last = f.runs().at(-1);
  assert.equal(last.agent, 'antigravity');
  assert.equal(last.step, 'check');
  assert.equal(last.result, 'fail');
  assert.equal(last.input, null);
  assert.equal(last.usd, null);
});

test('no verify uses policy for advisory review on start and recheck', t => {
  const f = fixture(t, {model:'gpt-x'});
  f.policy({version:1, agents:{antigravity:{model:'gemini-4-hydrogen-low'}}});
  f.extra.SUPERVISOR_FIXTURE_EDITS = JSON.stringify([{phase:'codex', file:'owned.txt'}]);
  for (const flags of [[], ['--recheck']]) {
    const result = f.run(...flags);
    assert.equal(result.status, 'VERIFY_PENDING');
    assert.match(result.brief, /fixture finding/);
    assert.equal(result.launch.agy.modelArg, 'gemini-4-hydrogen-low');
  }
});

test('AGY does not send conflicting effort on a level-specific model', t => {
  const f = fixture(t, {verify:{...verify, model:'gemini-4-hydrogen-low'}});
  f.extra.SUPERVISOR_FIXTURE_QA_VERDICT = 'PASS';
  f.run();
  const result = f.run('--verify');
  assert.equal(result.status, 'REVIEW_PENDING');
  for (const {args} of result.turns.filter(t => t.agent === 'agy')) assert.ok(!args.includes('--effort'));
});
