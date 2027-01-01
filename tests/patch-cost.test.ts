import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {aggregate, schedule, runOne, report, type RunSpec} from '../scripts/patch-cost.mjs';
import type {Ask} from '../backend/top-agent.js';

test('cost totals keep missing usage unknown and never double count one-hour writes', () => {
  assert.deepEqual(aggregate([{input: 10, cached: 20, cacheWrite: 3, cacheWrite1h: 2, output: 4, usd: .1}]),
    {withCache: 37, withoutCache: 17, usd: .1, calls: 1, unknownTokens: 0, unknownUsd: 0});
  assert.equal(aggregate([{input: null, cached: 0, cacheWrite: 0, output: 1, usd: null}]).withCache, null);
  assert.equal(aggregate([]).usd, null);
});

test('fixed schedule has two excluded pilot runs and twelve alternating measured runs', () => {
  const rows = schedule();
  assert.equal(rows.filter(r => r.phase === 'pilot').length, 2);
  assert.equal(rows.filter(r => r.phase === 'measure').length, 12);
  assert.equal(new Set(rows.map(r => r.key)).size, 14);
  rows.forEach((r, i) => assert.equal(r.classified, i % 2 === 0));
});

test('20 percent boundary passes; incomplete or uncounted measurements stay unverified', () => {
  const root=mkdtempSync(join(tmpdir(),'aw-cost-report-'));
  const rows=schedule().filter(r=>r.phase==='measure').map(spec=>({...spec,status:'done',correct:true,route:'coordinator',seconds:1,root,reason:null,
    usage:{withCache:spec.classified?80:100,withoutCache:10,usd:.1,calls:1,unknownTokens:0,unknownUsd:0}}));
  assert.equal(report(root,rows).passed,true);
  assert.equal(report(root,rows.slice(1)).passed,null);
  assert.equal(report(root,rows.map((r,i)=>i===0?{...r,usage:{...r.usage,withCache:null}}:r)).passed,null);
  assert.equal(report(root,rows.map((r,i)=>i===0?{...r,correct:false}:r)).passed,false);
});

test('product workspace cannot be selected as measurement storage', async () => {
  await assert.rejects(runOne(process.cwd(),{key:'unsafe',phase:'pilot',goal:'e1',classified:true}),/system temp/);
});

const spec0: RunSpec = {key:'unused',phase:'pilot',goal:'none',classified:true};
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

test('a temporary folder that is itself reached through a link is accepted, as /var on macOS', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-cost-link-')), link = join(dir, 'link');
  mkdirSync(join(dir, 'real'));
  symlinkSync(join(dir, 'real'), link, linkType);
  const names = ['TMPDIR', 'TEMP', 'TMP'], before = names.map(name => process.env[name]);
  t.after(() => {
    names.forEach((name, i) => {if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i];});
    unlinkSync(link); rmSync(dir, {recursive: true, force: true});
  });
  for (const name of names) process.env[name] = link;
  assert.equal(tmpdir(), link);
  // The unknown goal is looked at after the storage has been accepted.
  await assert.rejects(runOne(join(link, 'out'), spec0), /Unknown goal/);
});

test('a link under the temporary folder that leads outside is refused before anything is made', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-cost-out-'));
  const links: string[] = [];
  t.after(() => {for (const link of links) unlinkSync(link); rmSync(dir, {recursive: true, force: true});});
  for (const [i, target] of [process.cwd(), homedir()].entries()) {
    const link = join(dir, 'link' + i), name = 'aw-cost-refused-' + randomUUID();
    symlinkSync(target, link, linkType);
    links.push(link);
    await assert.rejects(runOne(join(link, name), spec0), /system temp/);
    assert.equal(existsSync(join(target, name)), false);
  }
});

test('real goal API and host runner with fake models: direct route, hidden checks, metering, no repeat', {timeout: 120000}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'aw-cost-test-'));
  const cli = join(root, 'fake.cjs');
  writeFileSync(cli, `let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{
    const args=process.argv.slice(2);const at=args.includes('--resume')?args.indexOf('--resume'):args.indexOf('--session-id');const session=args[at+1];
    const prompt=JSON.parse(input).message.content;
    if(!prompt.includes('작업 지시를 작성하세요')&&!prompt.includes('결과를 확인하세요'))
      require('node:fs').writeFileSync('src/strings.mjs', "export const title = s => s.trim().split(/\\\\s+/).filter(Boolean).map(w => w[0].toUpperCase()+w.slice(1)).join(' ');\\n");
    const emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');
    emit({type:'system',subtype:'init',session_id:session});
    emit({type:'assistant',message:{id:'msg:'+Date.now(),content:[{type:'text',text:'PASS'}],usage:{input_tokens:10,output_tokens:2,cache_read_input_tokens:0,cache_creation_input_tokens:0}}});
    emit({type:'result',subtype:'success',is_error:false,session_id:session,usage:{input_tokens:10,output_tokens:2,cache_read_input_tokens:0,cache_creation_input_tokens:0},total_cost_usd:.001});
  });`);
  const ask: Ask = async (_who, _prompt, schema: any) => ({ok: true,
    value: schema.properties.branch ? {branch:'easy',reason:'small'} : schema.properties.decision ? {decision:'approve',reason:'checked'} : schema.properties.tasks ? {summary:'plan',coverage:[{request:'goal',tasks:['task:a']}],tasks:[{id:'task:a',team:'team:code',title:'fix title',risk:'low',difficulty:'low',owns:['src/strings.mjs'],after:[],agents:[{role:'role:lead',prompt:'assign'},{role:'role:worker',prompt:'fix title'}]}]} : {summary:'done'},
    usage: {input:5,cached:0,cacheWrite:0,cacheWrite1h:0,output:2,usd:.001}});
  const spec: RunSpec = {key:'fake',phase:'pilot',goal:'e1',classified:true};
  const row = await runOne(root, spec, {ask, host: {
    providers: async () => [{id:'claude-code',name:'fake',file:process.execPath,args:[]}],
    spawn: ((_file:string, args:string[], options:object) => spawn(process.execPath,[cli,...args],options)) as typeof spawn}});
  assert.equal(row.status, 'done', JSON.stringify(row));
  assert.equal(row.correct, true);
  assert.equal(row.route, 'team:code');
  assert.ok(row.usage.calls >= 4, 'classifier, direct lead, approval and summary');
  assert.ok(row.usage.withCache! > 0);
  assert.equal((await runOne(root,spec,{ask})).seconds,row.seconds,'completed row is reused');
  assert.ok(readFileSync(join(root,'fake','result.json'),'utf8').includes('withCache'));
  const baseline = await runOne(root,{...spec,key:'fake-off',classified:false},{ask,host:{
    providers:async()=>[{id:'claude-code',name:'fake',file:process.execPath,args:[]}],
    spawn:((_file:string,args:string[],options:object)=>spawn(process.execPath,[cli,...args],options)) as typeof spawn}});
  assert.equal(baseline.status,'done',JSON.stringify(baseline));
  assert.equal(baseline.correct,true);
  assert.equal(baseline.route,'coordinator');
  assert.ok(baseline.usage.calls>row.usage.calls,'baseline includes planning and a lead/worker/review cycle');
});
