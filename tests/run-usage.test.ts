import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {totalTokens,validateRun,type RunRecord} from '../shared/run-usage.mjs';

test('ACP records keep local zero distinct and Copilot cost unknown',()=>{
 const r:RunRecord={id:'run:local',task:null,tenant:null,team:null,performedBy:null,agent:'opencode',model:'ornith-1.5:9b',effort:null,step:'implementation',startedAt:null,seconds:1,toolCalls:null,input:10,output:2,cached:0,cacheWrite:0,cacheWrite1h:0,usd:0,usdSource:'local',result:'stopped',firstPass:null,rework:0,tag:null,quality:'partial',lessons:null};
 for(const result of ['stopped','fail','pass'] as const)assert.doesNotThrow(()=>validateRun({...r,result}));
 for(const agent of ['claude','codex','antigravity','copilot'] as const){assert.throws(()=>validateRun({...r,agent,model:'sample',usdSource:'local'}));assert.throws(()=>validateRun({...r,agent,model:'sample',usdSource:'cli'}));}
 assert.throws(()=>validateRun({...r,model:'remote:cloud'}));
 assert.doesNotThrow(()=>validateRun({...r,agent:'copilot',model:'cli',usd:null,usdSource:'unknown'}));
 for(const agent of ['claude','codex','antigravity'] as const)assert.doesNotThrow(()=>validateRun({...r,agent,model:'old-model',usd:1,usdSource:'cli'}));
});

test('totalTokens counts writes once and requires all four counts', () => {
  const usage = {input: 100, cached: 20, cacheWrite: 10, cacheWrite1h: 4, output: 5};
  assert.equal(totalTokens(usage), 135);
  assert.equal(totalTokens({...usage, cacheWrite1h: null}), 135);
  assert.equal(totalTokens({input: 0, cached: 0, cacheWrite: 0, output: 0}), 0);
  for (const field of ['input', 'cached', 'cacheWrite', 'output']) {
    assert.equal(totalTokens({...usage, [field]: null}), null);
  }
});

test('a CLI-confirmed zero-usage command failure can have zero cost, unknown usage cannot',()=>{
  const record:RunRecord={id:'run:zero',task:null,tenant:null,team:null,performedBy:null,agent:'claude',model:'haiku',effort:null,step:'implementation',startedAt:null,seconds:1,toolCalls:null,input:0,cached:0,cacheWrite:0,cacheWrite1h:0,output:0,usd:0,usdSource:'cli',result:'fail',firstPass:null,rework:0,tag:null,quality:'partial',lessons:null};
  assert.doesNotThrow(()=>validateRun(record));assert.throws(()=>validateRun({...record,input:null}));assert.throws(()=>validateRun({...record,input:1}));
  assert.doesNotThrow(()=>validateRun({...record,model:'claude-haiku-5-5',usdSource:'price-table'}));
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
