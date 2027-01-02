// The coordinator with the real host runner (F6) and a fake CLI process. No model is called.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createCoordinator, type HostRunner} from '../backend/coordinator.js';
import {readOrg} from '../backend/org-store.js';
import type {Ask} from '../backend/top-agent.js';
import {fakeRunner, tempRepo} from './fakes/goal-repo.js';

// Answers as the lead or the worker, depending on what it is asked. The worker writes its file in the folder it runs in.
const cli = `
const {mkdirSync, writeFileSync} = require('node:fs');
let input = '';
process.stdin.on('data', data => input += data);
process.stdin.on('end', () => {
  const args = process.argv.slice(2), at = args.indexOf('--resume');
  const session = args[(at < 0 ? args.indexOf('--session-id') : at) + 1];
  const prompt = JSON.parse(input).message.content;
  const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
  emit({type: 'system', subtype: 'init', session_id: session});
  let answer = 'ok';
  if (prompt.includes('결과를 확인하세요')) answer = 'PASS';
  else if (!prompt.includes('작업 지시를 작성하세요')) {
    mkdirSync('src/web', {recursive: true});
    writeFileSync('src/web/web.ts', 'written by the host team\\n');
  }
  emit({type: 'assistant', message: {content: [{type: 'text', text: answer}]}});
  emit({type: 'result', subtype: 'success', is_error: false, session_id: session, usage: {input_tokens: 2, output_tokens: 3}});
});
`;
// F6 lands separately; this runs once its file is there.
const merged = existsSync(new URL('../backend/host-runner.ts', import.meta.url));

test('a host team runs on the real host runner: lead and worker, checked, collected and landed', {skip: !merged, timeout: 120_000}, async t => {
  const env = tempRepo(t), script = join(env.root, 'cli.cjs'), data = join(env.repo, 'data');
  writeFileSync(script, cli);
  mkdirSync(join(data, 'org'), {recursive: true});
  writeFileSync(join(data, 'org', 'org.json'), JSON.stringify({version: 1, tenants: [{id: 'tenant:main', name: '메인',
    topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, teams: [{id: 'team:web', name: 'web', owns: ['src/web'], container: false,
      coordinator: {id: 'role:lead', kind: 'team-coordinator', agent: 'claude'}, members: [{id: 'role:dev', kind: 'worker', agent: 'claude'}]}]}]}));
  const module = '../backend/host-runner.js';
  const {createHostRunner} = await import(module);
  const prompts: number[] = [];
  const host: HostRunner = createHostRunner({data: join(data, 'teams'), folder: (task: {folder: string}) => task.folder,
    providers: async () => [{id: 'claude-code', file: process.execPath, args: []}],
    spawn: ((_file: string, args: string[], options: object) => {
      prompts.push(args.length);
      return spawn(process.execPath, [script, ...args], options);
    }) as typeof spawn});
  const ask: Ask = async (_who, _prompt, schema) => 'tasks' in (schema as {properties: object}).properties
    ? {ok: true, value: {summary: '계획', coverage: [{request: '목표', tasks: ['task:a']}], tasks: [{id: 'task:a', team: 'team:web', title: '화면',
      risk: 'low', difficulty: 'low', owns: ['src/web/web.ts'], after: [],
      agents: [{role: 'role:lead', prompt: '나누기'}, {role: 'role:dev', prompt: '쓰기'}]}]}}
    : {ok: true, value: {summary: '요약'}};
  const co = createCoordinator({repo: env.repo, ask, runner: fakeRunner().runner, host, readOrg, landing: env.landing,
    approve: async () => {throw Error('a host team asks for no approval');}, command: async () => true});
  t.after(() => co.close());
  const view = await co.start({id: 'goal:host', tenant: 'tenant:main', text: '화면을 만들어 주세요', check: ['node', '--test']});
  assert.equal(view.status, 'done', JSON.stringify([view.reason, view.tasks.map(task => task.reason)]));
  assert.equal(env.read('src/web/web.ts'), 'written by the host team\n');
  assert.equal(prompts.length, 3, 'the lead assigns, the worker writes, the lead reviews');
  assert.equal(view.usage.calls, 2);
  const records = readFileSync(join(data, 'teams', 'runs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => r.performedBy), ['role:lead', 'role:dev', 'role:lead']);
});

test('a slash command that edits an outside file reaches the existing ownership approval guard', {timeout:120000},async t=>{
  const env=tempRepo(t),script=join(env.root,'command.cjs'),data=join(env.repo,'data');
  writeFileSync(script,cli.replace("let answer = 'ok';","let answer = 'ok'; if (prompt === '/outside') writeFileSync('outside.txt', 'outside');"));
  mkdirSync(join(data,'org'),{recursive:true});writeFileSync(join(data,'org','org.json'),JSON.stringify({version:1,tenants:[{id:'tenant:main',name:'main',topCoordinator:{id:'role:top',kind:'top',agent:'claude'},teams:[{id:'team:web',name:'web',owns:['src/web'],container:false,members:[{id:'role:dev',kind:'worker',agent:'claude'}]}]}]}));
  const {createHostRunner}=await import('../backend/host-runner.js');let queued=false;const results:boolean[]=[];
  const host=createHostRunner({data:join(data,'teams'),folder:task=>task.folder!,providers:async()=>[{id:'claude-code',name:'Claude',file:process.execPath,args:[]}],
    spawn:((file:string,args:string[],options:object)=>{const child=spawn(file,[script,...args],options),input=child.stdin!,end=input.end.bind(input);input.end=((text:string)=>{if(!queued){queued=true;host.command('task:outside_a','role:dev',{name:'outside',args:''},v=>{if(v.result)results.push(v.result.ok);});}return end(text);}) as typeof input.end;return child;}) as typeof spawn});
  const ask:Ask=async(_who,_prompt,schema)=>({ok:true,value:'tasks' in (schema as {properties:object}).properties?{summary:'plan',coverage:[{request:'work',tasks:['task:a']}],tasks:[{id:'task:a',team:'team:web',title:'web',risk:'low',difficulty:'low',owns:['src/web/web.ts'],after:[],agents:[{role:'role:dev',prompt:'write'}]}]}:{summary:'done'}});
  const co=createCoordinator({repo:env.repo,landing:env.landing,runner:fakeRunner().runner,host,readOrg,ask,approve:async()=>{throw Error('outside must be held before approval');},command:async()=>true});t.after(()=>co.close());
  const result=await co.start({id:'goal:outside',tenant:'tenant:main',text:'work',check:['node','--test']});assert.deepEqual(results,[true]);assert.equal(result.status,'needs-user');assert.match(result.tasks[0].approval!.reason,/담당 밖/);assert.equal(env.git('status','--porcelain'),'');
});
