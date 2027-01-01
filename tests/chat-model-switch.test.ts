import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
import {randomUUID,createHmac} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HeaderChat,type ChatSpawn} from '../backend/header-chat.js';
import {CodexDeskTurn,AgyDeskTurn} from '../backend/desk-turn.js';
import {RuntimeManager} from '../backend/runtime.js';
import {TokenTotals} from '../backend/token-totals.js';
import type {ModelPolicy} from '../shared/model-settings.mjs';

const id='3db284de-ff43-4553-a180-9cef3bc15329';
const policy=(model:string):ModelPolicy=>({version:1,agents:{claude:{model},codex:{model},antigravity:{model}}});
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
function fixture(){
 const calls:string[][]=[],children:ReturnType<ChatSpawn>[]=[];
 const spawn:ChatSpawn=(_,args,opts)=>{
  assert.equal(opts.shell,false);calls.push(args);
  const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),
   stdin:{write:()=>true,end(){}},kill(){child.emit('exit',0);child.emit('close',0);return true;}});
  children.push(child);return child;
 };
 const emit=(event:unknown)=>children.at(-1)!.stdout.emit('data',JSON.stringify(event)+'\r\n');
 const close=(code=0)=>children.at(-1)!.emit('close',code);
 return {calls,children,emit,close,options:{spawn,file:'fixture',env:{},cwd:tmpdir()}};
}
function claude(personal=false,usageFile?:string){
 const f=fixture(),totals=new TokenTotals();
 const chat=new HeaderChat({...f.options,args:[],sessionId:id,desk:{id:0,x:0,z:0,provider:'claude-code',header:!personal},
  personal:personal||undefined,persistSession:true,modelSettings:{policy:policy('sonnet')},usageFile,tokenTotals:totals,
  rotation:personal?undefined:{enabled:()=>true,reserve:async()=>assert.fail(),persist:async()=>assert.fail()}});
 return {...f,chat,totals};
}
for (const busy of [false,true]) test('effort-only change resumes personal Claude after response, busy='+busy,async t=>{
 const f=fixture();
 const chat=new HeaderChat({...f.options,args:[],sessionId:id,desk:{id:0,x:0,z:0,provider:'claude-code'},
  personal:true,persistSession:true,modelSettings:{policy:policy('sonnet')}});
 t.after(()=>chat.stop());
 chat.send('one','a'.repeat(16));
 if(!busy)f.emit({type:'result',is_error:false});
 chat.updatePolicy({version:1,agents:{claude:{model:'sonnet',effort:'high'}}});
 assert.equal(f.calls.length,1);
 if(busy)f.emit({type:'result',is_error:false});
 chat.send('two','b'.repeat(16));await tick();
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[1]![f.calls[1]!.indexOf('--effort')+1],'high');
 assert.ok(f.calls[1]!.includes('--resume'));
 assert.ok(f.calls[1]!.includes(id));
});
for(const timing of ['stopped','preparing','persisting'])test('header applies the pending model on restart when '+timing,async t=>{
 const f=fixture(),sentModels:string[]=[];let stopped=false,persisted='';
 const spawn:ChatSpawn=(file,args,opts)=>{
  const child=f.options.spawn(file,args,opts);
  child.stdin.write=()=>{sentModels.push(args[args.indexOf('--model')+1]);return true;};
  return child;
 };
 const chat=new HeaderChat({...f.options,spawn,args:[],sessionId:id,desk:{id:0,x:0,z:0,provider:'claude-code',header:true},
  modelSettings:{policy:policy('sonnet')},rotation:{
   enabled:()=>true,reserve:async()=>assert.fail(),readHandoff:async()=>Buffer.from('## 시작\n- 다음 할 일: 없음\n'),
   prepareRestart:async()=>{if(timing==='preparing')chat.updatePolicy(policy('opus'));return undefined;},
   persist:async session=>{persisted=session.claudeSessionId;if(timing==='persisting')chat.updatePolicy(policy('opus'));}
  }});
 t.after(()=>chat.stop());chat.events.on('process-stopped',()=>{stopped=true;});
 f.emit({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',id:'rotate',input:{command:'npm run handoff:rotate'}}]}});
 f.emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:'rotate'}]}});
 f.emit({type:'result',is_error:false});await tick();f.emit({type:'result',is_error:false});await tick();
 assert.equal(stopped,true);
 if(timing==='stopped')chat.updatePolicy(policy('opus'));
 chat.send('next','n'.repeat(16));await tick();
 assert.equal(chat.launchSettings?.modelArg,'opus');assert.deepEqual(sentModels,['sonnet','opus']);
 assert.notEqual(persisted,id);assert.ok(f.calls.at(-1)!.includes(persisted));
 assert.equal(chat.snapshot().state,'busy');
});
for(const acted of [false,true])test('Claude records failed switch usage exactly once, tool='+acted,async t=>{
 const {chat,emit,totals,calls}=claude();t.after(()=>chat.stop());
 const records=t.mock.method(totals,'record');
 chat.send('one','a'.repeat(16));emit({type:'result',is_error:false});
 chat.updatePolicy(policy('opus'));chat.send('two','b'.repeat(16));await tick();
 if(acted)emit({type:'assistant',message:{content:[{type:'tool_use',name:'Read',id:'read'}]}});
 emit({type:'result',is_error:true,modelUsage:{opus:{inputTokens:1000,outputTokens:5,cacheReadInputTokens:0,cacheCreationInputTokens:0}}});
 await tick();assert.equal(calls.length,acted?2:3);
 assert.equal(records.mock.callCount(),1);
 assert.equal(totals.snapshot().items.find(item=>item.model==='opus')?.input,1000);
});
for(const Turn of [CodexDeskTurn,AgyDeskTurn])test(Turn.name+' restores omitted model arguments on rejection',()=>{
 const {options,emit,close,calls}=fixture(),chat=new Turn({...options,sessionId:id});
 chat.updatePolicy(policy('missing-model'));chat.send('one','a'.repeat(16));
 if(Turn===CodexDeskTurn){emit({type:'thread.started',thread_id:id});emit({type:'turn.failed'});}
 else{emit({event:'init',conversation_id:id});emit({event:'result',result:{status:'ERROR',conversation_id:id}});}
 close(1);assert.equal(calls.length,2);assert.ok(calls[1].includes(id));
 assert.ok(!calls[1].includes('--model')&&!calls[1].includes('-m'));chat.stop();
});
for(const busy of [false,true])test('Codex effort-only change waits for the current response, busy='+busy, t=>{
 const {options,emit,close,calls}=fixture();
 const chat=new CodexDeskTurn({...options,modelArgs:['-m','gpt-6.1-sol','-c','model_reasoning_effort=medium'],sessionId:id});
 t.after(()=>chat.stop());
 chat.send('one','a'.repeat(16));emit({type:'thread.started',thread_id:id});
 if(!busy){emit({type:'turn.completed'});close();}
 chat.updatePolicy({version:1,agents:{codex:{model:'gpt-6.1-sol',effort:'max'}}});
 assert.equal(calls.length,1);
 if(busy){emit({type:'turn.completed'});close();}
 chat.send('two','b'.repeat(16));
 assert.equal(calls.length,2);
 assert.ok(calls[1]!.includes('model_reasoning_effort=max'));
 assert.ok(calls[1]!.includes(id));
});
for(const personal of [false,true])test('Claude keeps session and retries is_error once, personal='+personal,async t=>{
 const {chat,emit,calls}=claude(personal);t.after(()=>chat.stop());
 chat.send('one','a'.repeat(16));chat.updatePolicy(policy('missing-model'));
 assert.equal(calls.length,1);assert.match(JSON.stringify(chat.snapshot()),/대기/);
 emit({type:'result',is_error:false});
 chat.send('two','b'.repeat(16));await tick();
 assert.ok(calls[1].includes('missing-model'));
 emit({type:'result',subtype:'success',is_error:true});await tick();
 assert.ok(calls[2].includes('sonnet'));
 for(const args of calls.slice(1))assert.equal(args[args.indexOf('--resume')+1],id);
 emit({type:'result',is_error:true});await tick();
 assert.equal(calls.length,3);assert.equal(chat.snapshot().state,'exited');
 assert.equal(chat.snapshot().items.filter(i=>i.role==='user').length,2);
});
for(const agent of ['codex','antigravity'] as const)test(agent+' checks final result before accepting a model',()=>{
 const {options,emit,close,calls}=fixture(),codex=agent==='codex';
 const chat=new (codex?CodexDeskTurn:AgyDeskTurn)({...options,modelArgs:[codex?'-m':'--model','old']});
 const init=()=>emit(codex?{type:'thread.started',thread_id:id}:{event:'init',conversation_id:id});
 const result=(ok:boolean)=>emit(codex?{type:ok?'turn.completed':'turn.failed'}:{event:'result',result:{status:ok?'SUCCESS':'ERROR',conversation_id:id}});
 chat.send('one','a'.repeat(16));init();chat.updatePolicy(policy('missing-model'));
 assert.match(JSON.stringify(chat.snapshot()),/대기/);result(true);close();
 chat.send('two','b'.repeat(16));init();assert.ok(calls[1].includes('missing-model'));result(false);close(1);
 assert.ok(calls[2].includes('old'));assert.ok(calls.slice(1).every(a=>a.includes(id)));
 init();result(false);close(1);assert.equal(calls.length,3);assert.throws(()=>chat.send('three','c'.repeat(16)));
 chat.stop();
});
test('Claude picks the primary window, rejects overflow and records final output',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'switch-')),file=join(dir,'usage.jsonl');
 const {chat,emit,calls}=claude(false,file);t.after(async()=>{chat.stop();await rm(dir,{recursive:true});});
 chat.send('one','a'.repeat(16));
 emit({type:'system',subtype:'init',model:'sonnet'});
 emit({type:'assistant',message:{id:'one',usage:{output_tokens:1}}});
 emit({type:'result',usage:{input_tokens:200,output_tokens:22},modelUsage:{opus:{contextWindow:100},sonnet:{contextWindow:500}}});
 const last=chat.snapshot().items.at(-1);assert.equal(last?.role==='result'&&last.contextWindow,500);
 chat.updatePolicy(policy('opus'));chat.send('two','b'.repeat(16));await tick();
 assert.equal(calls.length,1);assert.match(JSON.stringify(chat.snapshot()),/요약/);
 await (chat as any).usageWrites;
 const records=(await readFile(file,'utf8')).trim().split(/\r?\n/).map(line=>JSON.parse(line));
 assert.equal(records.find(r=>r.kind==='call').output,22);
});
test('unused AGY quota survives a missing reset only at full remaining',()=>{
 const {quotaWindow}=createRequire(import.meta.url)('../hooks/agy-statusline.cjs');
 assert.equal(quotaWindow({remaining_fraction:1},10000)?.remaining,1);
 assert.equal(quotaWindow({remaining_fraction:.5},10000),null);
});
test('non-persistent Claude changes in place only after result and matching acknowledgement',t=>{
 const f=fixture(),writes:any[]=[];
 const chat=new HeaderChat({...f.options,args:[],sessionId:id,desk:{id:0,x:0,z:0,provider:'claude-code'},
  personal:true,modelSettings:{policy:policy('sonnet')}});
 t.after(()=>chat.stop());
 f.children[0].stdin.write=line=>{writes.push(JSON.parse(line));return true;};
 chat.send('one','a'.repeat(16));chat.updatePolicy(policy('opus'));assert.equal(writes.length,1);
 f.emit({type:'result',is_error:false});chat.send('two','b'.repeat(16));
 assert.equal(writes[1]?.request?.subtype,'set_model');assert.equal(writes.length,2);
 f.emit({type:'control_response',response:{subtype:'success',request_id:'other'}});assert.equal(writes.length,2);
 f.emit({type:'control_response',response:{subtype:'success',request_id:writes[1].request_id}});
 assert.equal(writes[2]?.type,'user');assert.equal(f.calls.length,1);
});
test('a resumed Claude result does not count replayed model totals twice',async t=>{
 const {chat,emit,totals}=claude();t.after(()=>chat.stop());
 const usage={inputTokens:11,outputTokens:5,cacheReadInputTokens:0,cacheCreationInputTokens:0};
 chat.send('one','a'.repeat(16));emit({type:'result',is_error:false,modelUsage:{sonnet:usage}});
 chat.updatePolicy(policy('opus'));chat.send('two','b'.repeat(16));await tick();
 emit({type:'result',is_error:false,modelUsage:{sonnet:usage,opus:usage}});
 assert.deepEqual(totals.snapshot().items.map(i=>i.input),[11,11]);
});
test('final deltas survive repeated assistant envelopes across tool calls',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'switch-')),file=join(dir,'usage.jsonl');
 const {chat,emit}=claude(false,file);t.after(async()=>{chat.stop();await rm(dir,{recursive:true});});
 const assistant=(id:string)=>emit({type:'assistant',message:{id,usage:{output_tokens:1}}});
 assistant('first');emit({type:'stream_event',event:{type:'message_delta',usage:{output_tokens:12}}});
 assistant('first');assistant('second');emit({type:'result',usage:{output_tokens:28}});
 await (chat as any).usageWrites;
 const rows=(await readFile(file,'utf8')).trim().split(/\r?\n/).map(line=>JSON.parse(line));
 assert.deepEqual(rows.filter(row=>row.kind==='call').map(row=>row.output),[12,16]);
});
test('unverified Codex and AGY terminals get notices without input, kill or restart',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'switch-')),file=join(dir,'policy.json');
 await writeFile(file,JSON.stringify(policy('old')));
 let starts=0,kills=0,writes=0;
 const providers=(['codex','antigravity'] as const).map(id=>({id,name:id,file:process.execPath,args:[]}));
 const runtime=new RuntimeManager({providers,modelSettingsFile:file,usageLimits:{spawn:()=>{throw Error();}},spawn:()=>{
  starts++;return {write(){writes++;},kill(){kills++;},resize(){},onData:()=>({dispose(){}}),onExit:()=>({dispose(){}})};
 }});
 t.after(async()=>{runtime.close();await runtime.cleanup();await rm(dir,{recursive:true});});
 await runtime.initialize();
 const terminals=await Promise.all(providers.map(({id},deskId)=>runtime.launch({provider:id,cwd:dir,deskId,key:randomUUID()})));
 await writeFile(file,JSON.stringify(policy('new')));
 for(let i=0;i<100&&!runtime.terminal(terminals[0].id).output;i++)await new Promise(r=>setTimeout(r,25));
 for(const terminal of terminals)assert.match(runtime.terminal(terminal.id).output,/터미널을 유지/);
 assert.deepEqual([starts,kills,writes],[2,0,0]);
});
test('only authenticated Claude turn completion resumes a running terminal',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'switch-')),file=join(dir,'policy.json');
 await writeFile(file,JSON.stringify(policy('sonnet')));
 const calls:string[][]=[];let sign:(type:'Stop'|'UserPromptSubmit')=>void;
 const runtime=new RuntimeManager({providers:[{id:'claude-code',name:'Claude',file:process.execPath,args:['--dangerously-skip-permissions']}],
  modelSettingsFile:file,claudeSettingsFile:join(dir,'none'),usageLimits:{spawn:()=>{throw Error();}},spawn:(_,args,{env})=>{
   calls.push(args);let exit:()=>void,done=false;
   sign=type=>{
    const at=Date.now(),nonce=randomUUID(),event={type};
    const proof=createHmac('sha256',env.AGENT_WORLD_EVENT_SECRET).update(nonce+':'+at+':'+JSON.stringify(event)).digest('hex');
    runtime.activity.receive(env.AGENT_WORLD_EVENT_TERMINAL,nonce,at,proof,event);
   };
   return {write(){},kill(){if(!done){done=true;exit();}},resize(){},onData:()=>({dispose(){}}),onExit:fn=>{exit=()=>fn({exitCode:0});return{dispose(){}};}};
  }});
 t.after(async()=>{runtime.close();await runtime.cleanup();await rm(dir,{recursive:true});});
 await runtime.initialize();runtime.configureHookUrl('http://127.0.0.1:49152');
 const terminal=await runtime.launch({provider:'claude-code',cwd:dir,deskId:0,key:'a'.repeat(16)});
 sign!('UserPromptSubmit');await writeFile(file,JSON.stringify(policy('opus')));
 for(let i=0;i<100&&!runtime.terminal(terminal.id).output.includes('대기');i++)await new Promise(r=>setTimeout(r,25));
 assert.match(runtime.terminal(terminal.id).output,/대기/);assert.equal(calls.length,1);sign!('Stop');
 for(let i=0;i<100&&calls.length===1;i++)await new Promise(r=>setTimeout(r,25));
 assert.equal(calls.length,2);assert.ok(calls[1].includes('opus'));
 assert.equal(calls[1][calls[1].indexOf('--resume')+1],calls[0][calls[0].indexOf('--session-id')+1]);
});
test('Claude terminal uses a scoped limit collector and resumes the saved ID',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'switch-')),file=join(dir,'policy.json'),settings=join(dir,'settings.json');
 await writeFile(file,JSON.stringify(policy('sonnet')));await writeFile(settings,'{"statusLine":{}}');
 const calls:string[][]=[];
 const runtime=new RuntimeManager({providers:[{id:'claude-code',name:'Claude',file:process.execPath,args:[]}],modelSettingsFile:file,
  claudeSettingsFile:settings,usageLimits:{spawn:()=>{throw Error();}},spawn:(_,args)=>{
   calls.push(args);return {write(){},kill(){},resize(){},onData:()=>({dispose(){}}),onExit:()=>({dispose(){}})};
  }});
 t.after(async()=>{runtime.close();await runtime.cleanup();await rm(dir,{recursive:true});});
 await runtime.initialize();runtime.configureHookUrl('http://127.0.0.1:49152');
 const terminal=await runtime.launch({provider:'claude-code',cwd:dir,deskId:0,key:'a'.repeat(16)});
 assert.equal(terminal.limitsSupported,true);assert.equal(await readFile(settings,'utf8'),'{"statusLine":{}}');
 await writeFile(file,JSON.stringify(policy('opus')));runtime.stop(terminal.id);
 await runtime.reopen({deskId:0,key:'b'.repeat(16),resume:true});
 assert.equal(calls[1][calls[1].indexOf('--resume')+1],calls[0][calls[0].indexOf('--session-id')+1]);
 assert.ok(calls[1].includes('opus'));
});
