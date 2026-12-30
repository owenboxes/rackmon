import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {totalTokens} from '../shared/run-usage.mjs';

test('totalTokens counts writes once and requires all four counts', () => {
  const usage = {input: 100, cached: 20, cacheWrite: 10, cacheWrite1h: 4, output: 5};
  assert.equal(totalTokens(usage), 135);
  assert.equal(totalTokens({...usage, cacheWrite1h: null}), 135);
  assert.equal(totalTokens({input: 0, cached: 0, cacheWrite: 0, output: 0}), 0);
  for (const field of ['input', 'cached', 'cacheWrite', 'output']) {
    assert.equal(totalTokens({...usage, [field]: null}), null);
  }
});

test('plain Node prices and appends once without warnings from another directory', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'run-usage-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const url = new URL('../shared/run-usage.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-'], {
    cwd, encoding: 'utf8', input: `
      import {appendRun, priceUsage} from ${JSON.stringify(url.href)};
      const model = 'claude-opus-5-6';
      const usage = {input: 100, cached: 20, cacheWrite: 10, cacheWrite1h: 0, output: 5};
      const run = {
        id: 'run:1', task: 'task:1', tenant: 'tenant:a', team: 'team:b', performedBy: 'role:c',
        agent: 'claude', model, effort: 'medium', step: 'implementation',
        startedAt: '2026-01-01T00:00:00Z', seconds: 10, toolCalls: 3, ...usage, ...priceUsage(model, usage),
        result: 'pass', firstPass: true, rework: 0, tag: null, quality: 'complete', lessons: [],
      };
      await appendRun('runs.jsonl', run);
      await appendRun('runs.jsonl', run);
    `,
  });
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  const record = JSON.parse(await readFile(join(cwd, 'runs.jsonl'), 'utf8'));
  assert.equal(record.usd, 0.000554);
  assert.equal(record.usdSource, 'price-table');
});
