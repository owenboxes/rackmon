import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createHostRunner,type HostTask} from '../backend/host-runner.js';
import {createClaudeCommandsReader} from '../backend/claude-commands.js';
import {discoverProviders} from '../backend/runtime.js';
import {priceUsage} from '../shared/run-usage.mjs';

function fixture(cli:'claude'|'codex'='claude',transform=(text:string)=>text){
  const dir=mkdtempSync(join(tmpdir(),'host-command-')),script=join(dir,'cli.cjs');
  // The fake keeps cumulative counters, just like a resumed print CLI.
  writeFileSync(script,`const fs=require('fs'),a=process.argv.slice(2);let raw='';process.stdin.on('data',b=>raw+=b);process.stdin.on('end',()=>{const c=a.includes('stream-json'),p=c?JSON.parse(raw).message.content:raw;let n=0;try{n=+fs.readFileSync('count','utf8')}catch{}n++;fs.writeFileSync('count',String(n));const id=a.includes('--resume')?a[a.indexOf('--resume')+1]:a.includes('--session-id')?a[a.indexOf('--session-id')+1]:'thread';const emit=e=>console.log(JSON.stringify(e));emit(c?{type:'system',subtype:'init',session_id:id}:{type:'thread.started',thread_id:id});if(c)emit({type:'assistant',message:{content:[{type:'text',text:'answer'}]}});emit(c?{type:'result',subtype:'success',is_error:false,session_id:id,result:'answer',total_cost_usd:n*.01,usage:{input_tokens:2,output_tokens:3,cache_read_input_tokens:0,cache_creation_input_tokens:0},modelUsage:{haiku:{inputTokens:n*2,outputTokens:n*3,cacheReadInputTokens:0,cacheCreationInputTokens:0}}}:{type:'turn.completed',usage:{input_tokens:n*2,output_tokens:n*3,cached_input_tokens:0}});});`);
  writeFileSync(script,transform(readFileSync(script,'utf8')));
  const children=new Set<number>(),inputs:string[]=[],hook:{input?:(text:string)=>void;providers?:()=>boolean}={};
  const task:HostTask={id:'usage',tenant:'local',team:'team',base:'a'.repeat(40),owns:[],check:[],requiresChanges:false,agents:[{role:'writer',cli,model:cli==='claude'?'claude-haiku-5-5':'gpt-6.1-sol',prompt:'answer'}]};
  const runner=createHostRunner({data:join(dir,'data'),folder:dir,providers:async()=>hook.providers?.()===false?[]:[{id:cli==='claude'?'claude-code':'codex',name:cli,file:process.execPath,args:[]}],spawn:((file:string,args:string[],options:object)=>{const child=spawn(file,[script,...args],options);children.add(child.pid!);child.once('close',()=>children.delete(child.pid!));const input=child.stdin!,end=input.end.bind(input);input.end=((text:string)=>{inputs.push(text);hook.input?.(text);return end(text);}) as typeof input.end;return child;}) as typeof spawn,
    processList:async()=>[{pid:process.pid,parent:process.ppid,start:'1'},...[...children].filter(pid=>{try{process.kill(pid,0);return true;}catch{return false;}}).map(pid=>({pid,parent:process.pid,start:'2'}))]});
  return {dir,task,runner,inputs,hook,clean:()=>rmSync(dir,{recursive:true,force:true})};
}
test('C52 host resume after a forced exit never subtracts the uncommitted cumulative cost',async()=>{
  const unit=priceUsage('claude-haiku-5-5',{input:2,cached:0,cacheWrite:0,cacheWrite1h:0,output:3}).usd!;
  const f=fixture('claude',s=>s.replace("n++;fs.writeFileSync('count',String(n));","n++;process.on('exit',code=>{if(code===0)fs.writeFileSync('count',String(n));});").replace('total_cost_usd:n*.01',`total_cost_usd:n*${unit}`).replace('});});',"});if(!fs.existsSync('forced')){fs.writeFileSync('forced','1');process.exit(7);}});"));
  try{assert.equal((await f.runner.run(f.task)).status,'failed');const next=await f.runner.run(f.task,true);assert.equal(next.status,'pass');assert.ok(Math.abs(next.usage.knownUsd-2*unit)<1e-12);const records=readFileSync(join(f.dir,'data','runs.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));assert.equal(records[1].usdSource,'price-table');}finally{f.clean();}
});
test('coordinator orders queued during member work reach review without blocking the event loop',{timeout:12000},async()=>{
  // A synchronous spin also blocks node:test's own timeout. Run the probe without test-worker
  // isolation so the parent's independent timeout can kill exactly the spinning process.
  await promisify(execFile)(process.execPath,['--import','tsx','--test','--test-isolation=none','--test-name-pattern=^coordinator order subprocess probe$',fileURLToPath(import.meta.url)],
    {env:{...process.env,NODE_TEST_CONTEXT:undefined,HOST_COORDINATOR_ORDER_PROBE:'1'},timeout:8000,killSignal:'SIGKILL',windowsHide:true});
});
test('coordinator order subprocess probe',{skip:process.env.HOST_COORDINATOR_ORDER_PROBE!=='1'},async()=>{
  const f=fixture('claude',s=>s.replace("text:'answer'","text:'PASS'"));let sent=0;
  f.task.coordinator={...f.task.agents[0],role:'lead'};
  f.hook.input=()=>{if(f.inputs.length===2)void f.runner.order(f.task.id,'lead','review-note',()=>sent++);};
  try{assert.equal((await f.runner.run(f.task)).status,'pass');assert.equal(f.inputs.length,3);const review=JSON.parse(f.inputs[2]).message.content;assert.match(review,/결과를 확인하세요/);assert.match(review,/review-note/);assert.equal(sent,1);}finally{f.clean();}
});
for(const budgetError of ['error_max_budget_usd','budget_exceeded'])for(const command of [false,true])test(`user cost limit ${budgetError} stops ${command?'command':'ordinary turn'} without account waiting`,async()=>{
  const f=fixture('claude',s=>s.replace("subtype:'success',is_error:false",`subtype:${command?"p==='/budget'":"true"}?'${budgetError}':'success',is_error:${command?"p==='/budget'":"true"}`));const results:any[]=[];
  f.task.limits={usd:10};f.hook.input=()=>{if(command&&f.inputs.length===1){f.runner.command(f.task.id,'writer',{name:'budget',args:''},v=>results.push(v));f.runner.command(f.task.id,'writer',{name:'context',args:''},v=>results.push(v));}};
  try{const state=await f.runner.run(f.task);assert.equal(state.status,'stopped');assert.equal(state.reason,'비용 한도에 도달했습니다. 한도를 높인 뒤 재개하세요.');if(command){assert.deepEqual(results[1].result,{ok:false,text:state.reason});assert.deepEqual(results[2],{delivered:false,reason:null,result:{ok:false,text:'작업이 멈춰 실행하지 않았습니다.'}});assert.equal(f.inputs.length,2);}}finally{f.clean();}
});
for(const cli of ['claude','codex'] as const)test(`B088 ${cli} charges only resumed turn deltas`,async()=>{
  const f=fixture(cli);try{await f.runner.run(f.task);const second=await f.runner.run(f.task,true);assert.equal(second.usage.tokens,10);if(cli==='claude')assert.equal(second.usage.usd,.02);}finally{f.clean();}
});

test('commands are isolated FIFO turns after the first session, ordinary orders keep their own turn',async()=>{
  const f=fixture(),updates:unknown[][]=[[],[]];let sent=0;
  f.hook.input=()=>{if(f.inputs.length!==1)return;void f.runner.order(f.task.id,'writer','ordinary',()=>sent++);
    for(const [i,name] of ['context','code-review'].entries())assert.equal(f.runner.command(f.task.id,'writer',{name,args:i?'low':''},value=>updates[i].push(value)).reason,'다음 차례에 전달합니다.');};
  try{assert.equal((await f.runner.run(f.task)).status,'pass');const contents=f.inputs.map(text=>JSON.parse(text).message.content);assert.equal(contents.length,4);assert.equal(contents[1],'/context');assert.equal(contents[2],'/code-review low');assert.match(contents[3],/ordinary/);assert.doesNotMatch(contents[1],/프로젝트|ordinary/);assert.equal(sent,1);assert.deepEqual(updates[0],[{delivered:true,reason:null},{delivered:true,reason:null,result:{ok:true,text:'answer'}}]);assert.match(contents[3],/\[사용자가 실행한 명령어 \/code-review의 결과\]/);assert.doesNotMatch(contents[3],/명령어 \/context의 결과/);}finally{f.clean();}
});
for(const name of ['empty','fail','compact'] as const)test(`command ${name} failure stays local and later commands run`,async()=>{
  const f=fixture('claude',s=>s.replace("if(c)emit({type:'assistant'","if(c&&p!=='/empty'&&p!=='/compact')emit({type:'assistant'").replace("result:'answer'","result:p==='/empty'||p==='/compact'?'':'answer'").replace("subtype:'success',is_error:false","subtype:p==='/fail'?'error':'success',is_error:p==='/fail'"));const results:any[]=[];
  f.hook.input=()=>{if(f.inputs.length===1){f.runner.command(f.task.id,'writer',{name,args:''},v=>results.push(v));f.runner.command(f.task.id,'writer',{name:'context',args:''},v=>results.push(v));}};
  try{assert.equal((await f.runner.run(f.task)).status,'pass');assert.equal(results[1].result.ok,false);if(name==='empty')assert.equal(results[1].result.text,'답이 비어 있습니다.');assert.equal(results[3].result.ok,true);assert.equal(f.inputs.length,3);}finally{f.clean();}
});
test('compact needs a matching boundary and formats its token counts',async()=>{
  const f=fixture('claude',s=>s.replace("if(c)emit({type:'assistant'","if(p==='/compact')emit({type:'system',subtype:'compact_boundary',session_id:id,compact_metadata:{pre_tokens:36055,post_tokens:10498}});if(c)emit({type:'assistant'"));const results:any[]=[];
  f.hook.input=()=>{if(f.inputs.length===1)f.runner.command(f.task.id,'writer',{name:'compact',args:''},v=>results.push(v));};
  try{assert.equal((await f.runner.run(f.task)).status,'pass');assert.deepEqual(results[1].result,{ok:true,text:'토큰 36,055 → 10,498'});}finally{f.clean();}
});
test('command rate limits stop the task in waiting and settle remaining commands',async()=>{
  const f=fixture('claude',s=>s.replace("if(c)emit({type:'assistant'","if(p==='/limit')emit({type:'error',error:{type:'rate_limit_error'}});if(c)emit({type:'assistant'").replace("subtype:'success',is_error:false","subtype:p==='/limit'?'error':'success',is_error:p==='/limit'"));const results:any[]=[];
  f.hook.input=()=>{if(f.inputs.length===1)for(const name of ['limit','context'])f.runner.command(f.task.id,'writer',{name,args:''},v=>results.push(v));};
  try{assert.equal((await f.runner.run(f.task)).status,'waiting');assert.equal(f.inputs.length,2);assert.equal(results[1].result.ok,false);assert.deepEqual(results[2],{delivered:false,reason:null,result:{ok:false,text:'작업이 멈춰 실행하지 않았습니다.'}});}finally{f.clean();}
});
test('stop during a command settles it and cancels the remaining queue',async()=>{
  const f=fixture('claude',s=>s.replace("if(c)emit({type:'assistant'","if(p==='/wait'){setInterval(()=>{},1000);return;}if(c)emit({type:'assistant'"));const results:any[]=[];let stopped:Promise<void>|undefined;
  f.hook.input=()=>{if(f.inputs.length===1)for(const name of ['wait','context'])f.runner.command(f.task.id,'writer',{name,args:''},v=>results.push(v));if(f.inputs.length===2)setImmediate(()=>stopped=f.runner.stop(f.task.id));};
  try{assert.equal((await f.runner.run(f.task)).status,'stopped');await stopped;assert.equal(f.inputs.length,2);assert.equal(results[1].result.ok,false);assert.equal(results[2].delivered,false);}finally{await f.runner.stop(f.task.id);f.clean();}
});
test('zero result usage falls back to increasing modelUsage, while context remains real zero',async()=>{
  const f=fixture('claude',s=>s.replace("usage:{input_tokens:2,output_tokens:3,cache_read_input_tokens:0,cache_creation_input_tokens:0}","usage:p.startsWith('/')?{input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0}:{input_tokens:2,output_tokens:3,cache_read_input_tokens:0,cache_creation_input_tokens:0}").replace("modelUsage:{haiku:{inputTokens:n*2,outputTokens:n*3","modelUsage:{haiku:{inputTokens:(p==='/context'?n-1:n)*2,outputTokens:(p==='/context'?n-1:n)*3"));
  f.hook.input=()=>{if(f.inputs.length===1)for(const name of ['code-review','context'])f.runner.command(f.task.id,'writer',{name,args:''},()=>{});};
  try{const state=await f.runner.run(f.task);assert.equal(state.status,'pass');assert.equal(state.usage.tokens,10);const rows=readFileSync(join(f.dir,'data','runs.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));assert.equal(rows[1].input,2);assert.equal(rows[2].input,0);assert.equal(rows[2].output,0);}finally{f.clean();}
});
test('failed Claude turns retain their cumulative baseline for resume',async()=>{
  const f=fixture('claude',s=>s.replace("subtype:'success',is_error:false","subtype:n===1?'error':'success',is_error:n===1"));
  try{assert.equal((await f.runner.run(f.task)).status,'failed');const next=await f.runner.run(f.task,true);assert.equal(next.status,'pass');assert.equal(next.usage.usd,.02);assert.equal(next.usage.tokens,10);}finally{f.clean();}
});
test('command replies are bounded before they enter the shared context',async()=>{
  const f=fixture('claude',s=>s.replace("text:'answer'","text:p.startsWith('/')?'x'.repeat(9000):'answer'"));let result='';
  f.hook.input=()=>{if(f.inputs.length===1){f.runner.command(f.task.id,'writer',{name:'skill',args:''},v=>{if(v.result)result=v.result.text;});void f.runner.order(f.task.id,'writer','next');}};
  try{assert.equal((await f.runner.run(f.task)).status,'pass');assert.equal(result.length,8000);assert.equal(JSON.parse(f.inputs[2]).message.content.includes('x'.repeat(8001)),false);}finally{f.clean();}
});
test('a command whose CLI disappears fails locally and the next command still runs',async()=>{
  const f=fixture();let calls=0;const results:boolean[]=[];f.hook.providers=()=>++calls!==2;
  f.hook.input=()=>{if(f.inputs.length===1)for(const name of ['skill','context'])f.runner.command(f.task.id,'writer',{name,args:''},v=>{if(v.result)results.push(v.result.ok);});};
  try{assert.equal((await f.runner.run(f.task)).status,'pass');assert.deepEqual(results,[false,true]);assert.equal(f.inputs.length,2);}finally{f.clean();}
});
test('context alone cannot satisfy requiresChanges and plain slash text stays an ordinary order',async()=>{
  const f=fixture();f.task.owns=['required.txt'];f.task.requiresChanges=true;
  f.hook.input=()=>{if(f.inputs.length===1){f.runner.command(f.task.id,'writer',{name:'context',args:''},()=>{});void f.runner.order(f.task.id,'writer','/compact');}};
  try{const state=await f.runner.run(f.task);assert.equal(state.status,'failed');assert.match(state.reason!,/변경이 없어/);assert.equal(JSON.parse(f.inputs[1]).message.content,'/context');assert.match(JSON.parse(f.inputs[2]).message.content,/사용자 직접 지시\]\n\/compact/);}finally{f.clean();}
});
test('review phase and inactive tasks reject commands, including after resuming a saved review',async()=>{
  const f=fixture();f.task.coordinator={...f.task.agents[0],role:'lead'};let rejected=0;
  f.hook.input=raw=>{const text=JSON.parse(raw).message.content;if(text.includes('결과를 확인하세요')){assert.notEqual(f.runner.command(f.task.id,'writer',{name:'context',args:''},()=>assert.fail('rejected command recorded')).reason,'다음 차례에 전달합니다.');rejected++;}};
  try{assert.notEqual(f.runner.command(f.task.id,'writer',{name:'context',args:''},()=>{}).reason,'다음 차례에 전달합니다.');await f.runner.run(f.task);assert.equal(rejected,1);
    const path=join(f.dir,'data','host-runs','usage.json'),state=JSON.parse(readFileSync(path,'utf8'));state.phase='review';state.status='waiting';writeFileSync(path,JSON.stringify(state));await f.runner.run(f.task,true);assert.equal(rejected,2);assert.equal(f.inputs.some(raw=>JSON.parse(raw).message.content==='/context'),false);
  }finally{f.clean();}
});
for(const cli of ['claude','codex'] as const)test(`B088 legacy ${cli} snapshot establishes a baseline without charging history`,async()=>{
  const f=fixture(cli);try{await f.runner.run(f.task);const path=join(f.dir,'data','host-runs','usage.json'),s=JSON.parse(readFileSync(path,'utf8'));delete s.agents[0].claudeUsage;delete s.agents[0].codexUsage;s.usage={tokens:5,usd:.01,knownUsd:.01};writeFileSync(path,JSON.stringify(s));f.task.limits={tokens:100,usd:1};const second=await f.runner.run(f.task,true);assert.equal(second.status,'pass');assert.equal(second.usage.tokens,cli==='codex'?5:10);const rows=readFileSync(join(f.dir,'data','runs.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));if(cli==='codex'){assert.equal(rows[1].input,null);assert.equal(second.usage.usd,.01);assert.equal(second.usage.partial,true);}else assert.equal(rows[1].usdSource,'price-table');}finally{f.clean();}
});

test('B52 real Haiku: initialize, context and compact in one temporary session', {skip:process.env.B52_REAL!=='1',timeout:180000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),'b52-haiku-')),results:{name:string;ok:boolean;text:string}[]=[];let runner:ReturnType<typeof createHostRunner>|undefined,turns=0;
  try{
    const providers=await discoverProviders();assert.ok(providers.some(p=>p.id==='claude-code'&&p.file));
    const commands=await createClaudeCommandsReader({providers:async()=>providers})(dir);
    const strict=await createClaudeCommandsReader({providers:async()=>providers.map(p=>p.id==='claude-code'?{...p,args:[...p.args,'--strict-mcp-config']}:p)})(dir);
    assert.deepEqual(strict,commands,'strict MCP discovery must preserve the reported command list');
    assert.ok(commands.some(c=>c.name==='context'));assert.ok(commands.some(c=>c.name==='compact'));
    const task:HostTask={id:'probe',tenant:'local',team:'one',base:'a'.repeat(40),owns:[],requiresChanges:false,check:[],limits:{usd:.15,callMs:90000,taskMs:150000},agents:[{role:'writer',cli:'claude',model:'haiku',prompt:'Reply READY. Do not use tools or modify any files.'}]};
    runner=createHostRunner({data:join(dir,'data'),folder:dir,providers:async()=>providers,spawn:((file:string,args:string[],options:object)=>{const child=spawn(file,args,options),input=child.stdin!,end=input.end.bind(input);input.end=((text:string)=>{turns++;if(turns===1)for(const name of ['context','compact'])runner!.command(task.id,'writer',{name,args:''},value=>{if(value.result)results.push({name,...value.result});});return end(text);}) as typeof input.end;return child;}) as typeof spawn});
    const state=await runner.run(task);assert.equal(state.status,'pass',state.reason??'Expected successful completion');assert.equal(turns,3);assert.equal(results.length,2);assert.ok(results.every(r=>r.ok),results.map(r=>r.name+': '+r.ok).join(', '));assert.match(results[1].text,/^토큰 [\d,]+ → [\d,]+$/);assert.ok(state.usage.knownUsd<=.15);
  }finally{await runner?.stop('probe');rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
