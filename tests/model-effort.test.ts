import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CATALOG, supportedEfforts} from '../shared/model-settings.mjs';
import {modelOptions, effortOptions, changeModel, changeEffort} from '../frontend/ui/model-effort-logic.js';
test('Antigravity groups models and only offers real suffixes', () => {
  assert.equal(modelOptions('antigravity', CATALOG).filter(o => o.value === 'gemini-4-neon').length, 1);
  assert.deepEqual(effortOptions('antigravity', 'gemini-4-carbon-high', CATALOG), ['low','medium','high']);
  assert.equal(changeEffort({agent:'antigravity',model:'gemini-4-neon-high',effort:''},'xhigh',CATALOG).model,'gemini-4-neon-xhigh');
});
test('model changes retain supported effort and clear unsupported effort', () => {
  assert.equal(changeModel({agent:'codex',model:'gpt-6-sol',effort:'max'},'gpt-6.1-sol',CATALOG).effort,'max');
  assert.equal(changeModel({agent:'codex',model:'gpt-6-sol',effort:'max'},'unknown',CATALOG).effort,'');
  assert.deepEqual(effortOptions('opencode','local',CATALOG),[]);
  assert.deepEqual(effortOptions('antigravity','gemini-pro-orchestrator',CATALOG),[]);
});
test('only cache verified Codex models gain max and xhigh', () => {
  assert.ok(supportedEfforts('codex','gpt-6.3-astra')?.includes('max'));
  assert.ok(supportedEfforts('codex','gpt-6.1-sol')?.includes('xhigh'));
  assert.deepEqual(supportedEfforts('codex','gpt-5.6-sol'),['low','medium','high']);
});
test('model labels remove repeated IDs, localize latest aliases and disambiguate collisions', () => {
  const catalog = [
    {provider:'claude',modelId:'a',label:'Same · a',efforts:[],source:''},
    {provider:'claude',modelId:'b',label:'Same · b',efforts:[],source:''},
    {provider:'claude',modelId:'opus',label:'Opus (별칭)',efforts:[],source:''},
    {provider:'claude',modelId:'claude-opus-5-6',label:'Opus 5.6 · claude-opus-5-6',efforts:[],source:''},
  ] as const;
  const options=modelOptions('claude',catalog,'en');
  assert.equal(options.find(o=>o.value==='a')?.label,'Same · a');
  assert.equal(options.find(o=>o.value==='b')?.label,'Same · b');
  assert.equal(options.find(o=>o.value==='opus')?.label,'Opus (always latest)');
  assert.equal(options.find(o=>o.value==='claude-opus-5-6')?.label,'Opus 5.6');
});
