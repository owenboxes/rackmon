import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHmac} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,rm,symlink,appendFile,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {RuntimeManager} from '../backend/runtime.js';

const id=randomUUID(),other=randomUUID();
const complete=JSON.stringify({type:'event_msg',payload:{type:'task_complete'}})+'\r\n';
async function until(check:()=>boolean){
 for(let i=0;i<100&&!check();i++)await sleep(15);
 assert.ok(check(),'expected terminal change');
}
async function fixture(t:TestContext,provider:'codex'|'antigravity'='codex'){
 // The real path: a CLI records the folder it really runs in, and records behind a link are refused.
 const dir=await realpath(await mkdtemp(join(tmpdir(),'terminal-'))),file=join(dir,'policy.json'),folder=join(dir,'sessions','2026','12','30');
 await mkdir(folder,{recursive:true});
 const policy=(model:string)=>writeFile(file,JSON.stringify({version:1,agents:{[provider]:{model}}}));
 await policy('old');
 const calls:string[][]=[];
 let emit:(data:string)=>void,sign:(state:'busy'|'idle',conversationId:string,bad?:boolean)=>void,fail=false;
 const runtime=new RuntimeManager({providers:[{id:provider,name:provider,file:process.execPath,args:['--dangerously-skip-permissions']}],
 modelSettingsFile:file,agySettingsFile:join(dir,'none'),usageLimits:{spawn:()=>{throw Error();}},spawn:(_,args,{env})=>{
  calls.push(args);if(fail)throw Error();
  let exit:()=>void,done=false;
  sign=(state,conversationId,bad)=>{
   const at=Date.now(),nonce=randomUUID(),event={type:'agy-state' as const,state,conversationId};
   const proof=createHmac('sha256',env.AGENT_WORLD_EVENT_SECRET).update(nonce+':'+at+':'+JSON.stringify(event)).digest('hex');
   runtime.activity.receive(env.AGENT_WORLD_EVENT_TERMINAL,nonce,at,bad?'':proof,event);
  };
  return {write(){},resize(){},kill(){if(!done){done=true;exit();}},onData(fn){emit=fn;return{dispose(){}};},onExit(fn){exit=()=>fn({exitCode:0});return{dispose(){}};}};
 }});
 t.after(async()=>{runtime.close();await runtime.cleanup();await rm(dir,{recursive:true,force:true});});
 await runtime.initialize();if(provider==='antigravity')runtime.configureHookUrl('http://127.0.0.1:49152');
 const info=await runtime.launch({provider,cwd:dir,deskId:0,key:randomUUID()});
 const entry=runtime.terminal(info.id);entry.codexTokenRoot=dir;
 return {calls,entry,runtime,dir,fail(){fail=true;},input:(s:string)=>runtime.input(info.id,s),
  change:async(model='new')=>{await policy(model);runtime['modelChanged']();},
  sign:(state:'busy'|'idle',session:string=id,bad=false)=>sign(state,session,bad),
  folder,osc:(data:string)=>emit(data),
  title:(state:string,session=id)=>{for(const c of '\x1b]2;'+session.slice(0,29)+'... | '+state+'\x1b\\')emit(c);},
  record:(session:string=id,cwd=dir)=>writeFile(join(folder,'rollout-date-'+session+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id:session,cwd}})+'\r\n'+complete)};
}
test('fragmented OSC, busy switch, automatic replies and latest model',async t=>{
 const f=await fixture(t);await f.record();
 f.title('Ready');f.input('hello\r');f.title('Starting');f.title('Working');await f.change();await f.change('latest');
 assert.match(f.entry.output,/대기/);assert.equal(f.calls.length,1);
 f.input('\x1b[1;10R\x1b[I\x1b[O');f.title('Ready');await until(()=>f.calls.length===2);
 const args=f.calls[1];assert.equal(args[0],'resume');assert.equal(args.at(-1),id);
 assert.ok(args.includes('latest')&&args.includes('tui.terminal_title=["session-id","run-state"]'));
 f.title('Ready',other);await until(()=>f.runtime.terminal(f.runtime.snapshot().desks[0].terminalId!).output.includes('달라'));
});
for(const reason of ['duplicate','wrong cwd','missing','shutdown','draft','encoded key','queued','new']){
 test('Codex keeps terminal safe on '+reason,async t=>{
  const f=await fixture(t);
  if(reason!=='missing')await f.record(id,reason==='wrong cwd'?tmpdir():f.dir);
  if(reason==='duplicate')await f.record(id.slice(0,29)+(id.endsWith('0000000')?'1111111':'0000000'));
  f.title('Working');if(reason==='queued')f.input('later\r');f.title('Ready');
  if(reason==='draft')f.input('unfinished');
  if(reason==='encoded key')f.input('\x1b[97u');
  if(reason==='new')f.title('Ready',other);
  await f.change();if(reason==='shutdown'){f.runtime.close();await sleep(100);}
  assert.equal(f.calls.length,1);
  if(reason!=='shutdown'){await until(()=>/대기|유지/.test(f.entry.output));assert.equal(f.entry.info.state,'running');}
 });
}
for(const [name,text] of [['status','/status\r'],['empty Enter','\r'],['paste','a\rb\r'],['CRLF','a\r\n']]){
 test('idle Codex releases unconsumed Enter after '+name,async t=>{
  const f=await fixture(t);await f.record();f.title('Working');f.title('Ready');
  t.mock.timers.enable({apis:['setTimeout']});
  f.input(text);await f.change();assert.equal(f.calls.length,1);
  t.mock.timers.tick(3000);
  await until(()=>f.calls.length===2);assert.equal(f.calls[1].at(-1),id);
 });
}
test('AGY stays open when busy arrives two seconds after Enter',async t=>{
 const f=await fixture(t,'antigravity');f.sign('busy');f.sign('idle');
 t.mock.timers.enable({apis:['setTimeout']});
 f.input('message\r');await f.change();t.mock.timers.tick(2000);
 assert.equal(f.entry.info.state,'running');
 f.sign('busy');t.mock.timers.tick(3000);
 assert.equal(f.entry.info.state,'running');assert.equal(f.calls.length,1);
 f.sign('idle');await until(()=>f.calls.length===2);
});
test('a queued turn interrupts the idle wait and only its completion allows switching',async t=>{
 const f=await fixture(t,'antigravity');f.sign('busy');f.input('later\r\n');await f.change();
 t.mock.timers.enable({apis:['setTimeout']});
 f.sign('idle');t.mock.timers.tick(100);f.sign('busy');t.mock.timers.tick(3000);
 assert.equal(f.calls.length,1);assert.equal(f.entry.info.state,'running');
 f.sign('idle');await until(()=>f.calls.length===2);
});
test('new input during the wait protects a draft and restarts the idle interval on Enter',async t=>{
 const f=await fixture(t,'antigravity');f.sign('busy');f.sign('idle');
 t.mock.timers.enable({apis:['setTimeout']});
 f.input('\r');await f.change();t.mock.timers.tick(200);f.input('draft');t.mock.timers.tick(3000);
 assert.equal(f.entry.info.state,'running');f.input('\r');t.mock.timers.tick(200);f.input('\r');
 t.mock.timers.tick(2999);assert.equal(f.entry.info.state,'running');
 t.mock.timers.tick(1);await until(()=>f.calls.length===2);
});
for(const end of ['stop','close']){
 test('idle wait is unreferenced and cleared on '+end,async t=>{
  const f=await fixture(t);f.title('Working');f.title('Ready');f.input('\r');await f.change();
  assert.equal(f.entry.session?.idleTimer?.hasRef(),false);
  if(end==='stop')f.runtime.stop(f.entry.info.id);else f.runtime.close();
  assert.equal(f.entry.session?.idleTimer,undefined);
 });
}
test('AGY rejects malformed or unauthenticated IDs and resets history on /new',async t=>{
 const f=await fixture(t,'antigravity');
 assert.throws(()=>f.sign('idle',id,true));assert.throws(()=>f.sign('idle',id+'\n'));
 f.sign('busy');f.sign('idle');f.input('/new\r');f.sign('idle',other);await f.change();
 assert.match(f.entry.output,/기록/);assert.equal(f.calls.length,1);
 f.sign('busy',other);f.sign('idle',other);await until(()=>f.calls.length===2);
 const args=f.calls[1];assert.equal(args[args.indexOf('--conversation')+1],other);assert.ok(args.includes('--settings'));
});
test('AGY waits for a submitted draft and reports failed resume without fresh session',async t=>{
 const f=await fixture(t,'antigravity');f.sign('busy');f.sign('idle');f.input('draft');await f.change();
 assert.match(f.entry.output,/대기/);assert.equal(f.calls.length,1);f.fail();
 f.input('\r');f.sign('busy');f.sign('idle');await until(()=>f.entry.output.includes('못했'));
 assert.equal(f.calls.length,2);assert.ok(f.calls[1].includes(id));
});
test('Codex rejects a forged Ready while the rollout still has an active turn',async t=>{
 const f=await fixture(t);await f.record();f.title('Working');
 await appendFile(join(f.folder,'rollout-date-'+id+'.jsonl'),JSON.stringify({type:'event_msg',payload:{type:'task_started'}})+'\n');
 f.osc('\x1b]0;'+id.slice(0,29)+'... | Ready\x07');await f.change();
 await until(()=>f.entry.output.includes('유지')||f.calls.length>1);assert.equal(f.calls.length,1);
});
test('Codex rejects a linked sessions directory',async t=>{
 const f=await fixture(t);await f.record();const root=join(f.dir,'linked');await mkdir(root);
 await symlink(join(f.dir,'sessions'),join(root,'sessions'),'junction');f.entry.codexTokenRoot=root;
 f.title('Working');f.title('Ready');await f.change();
 await until(()=>f.entry.output.includes('유지'));assert.equal(f.calls.length,1);
});
test('input during lookup cancels the switch, then a submitted turn releases it',async t=>{
 const f=await fixture(t);await f.record();f.title('Working');f.title('Ready');await f.change();f.input('text');
 await until(()=>f.entry.output.includes('대기'));assert.equal(f.calls.length,1);
 f.input('\r');f.title('Working');f.title('Ready');await until(()=>f.calls.length===2);
});
test('another terminal using the same session blocks resume before closing',async t=>{
 const f=await fixture(t,'antigravity');f.sign('busy');f.sign('idle');
 await f.runtime.launch({provider:'antigravity',cwd:f.dir,deskId:1,key:randomUUID()});
 f.sign('idle');await f.change();
 assert.equal(f.calls.length,2);assert.match(f.entry.output,/사용 중/);assert.equal(f.entry.info.state,'running');
});
