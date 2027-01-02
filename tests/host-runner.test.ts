import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {createHostRunner,hostChanges,processList,type HostTask} from '../backend/host-runner.js';
import {RuntimeManager} from '../backend/runtime.js';

function fixture(){
  const dir=mkdtempSync(join(tmpdir(),'host-test-')),folder=join(dir,'work');
  execFileSync('git',['init',folder],{stdio:'ignore'});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null','commit','--allow-empty','-m','initial'],{cwd:folder,stdio:'ignore'});
  const cli=join(dir,'fake.cjs');
  writeFileSync(cli,`const fs=require('fs'),a=process.argv.slice(2);let p='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>{p+=s;if(a.includes('stream-json')){try{const m=JSON.parse(s);if(m.type==='user')run(m.message.content)}catch{}}});process.stdin.on('end',()=>{if(!a.includes('stream-json'))run(p)});function run(p){
if(a.includes('--settings')){if(a.at(-1)!=='-p'||!a.includes('--no-server')||!a.includes('--disable-slash-commands'))process.exit(9);console.log(JSON.stringify({status:'SUCCESS',structured_output:{answer:'sample'},usage:{input_tokens:2,output_tokens:3,cache_read_tokens:0}}));process.exit(0)}
if(!a.includes('--dangerously-bypass-approvals-and-sandbox')&&!a.includes('--dangerously-skip-permissions'))process.exit(3);
if(a.includes('resume')&&a.includes('--cwd'))process.exit(4);
const c=a.includes('stream-json'),id='12345678-1234-4234-8234-123456789012',emit=x=>console.log(JSON.stringify(x));
if(p.includes('STDERR'))process.stderr.write('MCP authentication required: unauthorized\\n');
if(p.includes('RECONNECT'))emit({type:'error',message:'stream disconnected, reconnecting: unauthorized'});
emit(c?{type:'system',subtype:'init',session_id:a.includes('--resume')?a[a.indexOf('--resume')+1]:a[a.indexOf('--session-id')+1]}:{type:'thread.started',thread_id:id});
if(p.includes('WAIT')){const child=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync('child.pid',String(child.pid));setInterval(()=>{},1000);return}
if(p.includes('LIMIT'))emit({type:'error',error:{type:'rate_limit_error'}});
else if(p.includes('LOGINFAIL')){process.stderr.write('authentication required');emit({type:'turn.failed',error:{message:'login required'}})}
else{if(!p.includes('NOEDIT'))fs.writeFileSync('result.txt',p.includes('second')?'second':'first');
if(c)emit({type:'assistant',message:{content:[{type:'text',text:p.includes('수정이 필요하면')&&!p.includes('[revision]')?'REWORK '+(/작업자 ID: ([A-Za-z0-9_:-]+)/.exec(p)?.[1]??'2')+'\\n[revision] revise':'PASS'}]}});
if(p.includes('ENDFAIL'))process.exit(0);
emit(c?{type:'result',subtype:'success',is_error:false,session_id:a.includes('--resume')?a[a.indexOf('--resume')+1]:a[a.indexOf('--session-id')+1],usage:{input_tokens:2,output_tokens:3,cache_read_input_tokens:0,cache_creation_input_tokens:0},total_cost_usd:0.001}:{type:'turn.completed',usage:{input_tokens:2,output_tokens:3,cached_input_tokens:0}})}process.exit(0)} `);
  const task:HostTask={id:'host-test',tenant:'local',team:'one',base:'a'.repeat(40),owns:['result.txt'],check:[],agents:[{role:'writer',cli:'codex',model:'gpt-6.1-sol',effort:'low',prompt:'edit'}]};
  const adapter:typeof spawn=((file:string,args:string[],options:object)=>spawn(file,[cli,...args],options)) as typeof spawn;
  const deps={data:join(dir,'data'),folder,spawn:adapter,providers:async()=>[{id:'codex' as const,name:'Codex',file:process.execPath,args:['--dangerously-bypass-approvals-and-sandbox']},{id:'claude-code' as const,name:'Claude',file:process.execPath,args:['--dangerously-skip-permissions']}]};
  return {dir,folder,task,deps,clean:()=>rmSync(dir,{recursive:true,force:true})};
}

test('host token limit blocks members, queued orders and review until raised',async()=>{
  const f=fixture();try{f.task.limits={tokens:5};f.task.agents.push({...f.task.agents[0],role:'second'});
    const r=createHostRunner(f.deps);const result=await r.run(f.task);assert.equal(result.status,'stopped');assert.match(result.reason!,/한도/);
    assert.equal(readFileSync(join(f.deps.data,'runs.jsonl'),'utf8').trim().split('\n').length,1);
    assert.equal((await r.run(f.task,true)).status,'stopped');f.task.limits.tokens=20;assert.equal((await r.run(f.task,true)).status,'pass');
  }finally{f.clean();}
});
test('host changes include new, deleted and renamed files and bind their exact bytes',()=>{
  const f=fixture();try{writeFileSync(join(f.folder,'old.txt'),'before');execFileSync('git',['add','.'],{cwd:f.folder});
    execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','base'],{cwd:f.folder,stdio:'ignore'});
    const base=execFileSync('git',['rev-parse','HEAD'],{cwd:f.folder,encoding:'utf8'}).trim();
    rmSync(join(f.folder,'old.txt'));writeFileSync(join(f.folder,'renamed.txt'),'before');writeFileSync(join(f.folder,'outside.txt'),'new');
    const first=hostChanges(f.folder,base);assert.deepEqual(first.files,['old.txt','outside.txt','renamed.txt']);
    writeFileSync(join(f.folder,'outside.txt'),'changed');assert.notEqual(hostChanges(f.folder,base).hash,first.hash);
  }finally{f.clean();}
});
test('limit reached by a review turn stops without a rework turn',async()=>{
  const f=fixture();try{f.task.limits={tokens:15};f.task.coordinator={role:'lead',cli:'claude',model:'sonnet',prompt:'coordinate'};
    const r=createHostRunner(f.deps),result=await r.run(f.task);assert.equal(result.status,'stopped');
    assert.equal(readFileSync(join(f.deps.data,'runs.jsonl'),'utf8').trim().split('\n').length,3);
  }finally{f.clean();}
});
for(const key of ['usd','tokens'] as const)test(`unknown usage blocks another turn with a ${key} limit`,async()=>{
  const f=fixture();try{const cli=join(f.dir,'fake.cjs');writeFileSync(cli,readFileSync(cli,'utf8').replace("{type:'turn.completed',usage:{input_tokens:2,output_tokens:3,cached_input_tokens:0}}","{type:'turn.completed'}"));
    f.task.limits={[key]:100};f.task.agents.push({...f.task.agents[0],role:'second'});const result=await createHostRunner(f.deps).run(f.task);
    assert.equal(result.status,'stopped');assert.equal(result.usage[key],null);assert.match(result.reason!,/알 수 없어/);
    assert.equal(readFileSync(join(f.deps.data,'runs.jsonl'),'utf8').trim().split('\n').length,1);
  }finally{f.clean();}
});
test('Claude receives its remaining dollar budget',async()=>{
  const f=fixture();let remaining:string|undefined;try{f.task.agents[0]={...f.task.agents[0],cli:'claude',model:'sonnet'};f.task.agents.push({...f.task.agents[0],role:'second'});f.task.limits={usd:0.1};
    const r=createHostRunner({...f.deps,spawn:((file:string,args:string[],options:object)=>{remaining=args[args.indexOf('--max-budget-usd')+1];return f.deps.spawn(file,args,options);}) as typeof spawn});
    assert.equal((await r.run(f.task)).status,'pass');assert.equal(Number(remaining),0.099);
  }finally{f.clean();}
});
test('a queued order cannot start a turn after the token limit',async()=>{
  const f=fixture(),entered=deferred<void>(),gate=deferred<void>();let sent=false;try{f.task.limits={tokens:5};
    const r=createHostRunner({...f.deps,providers:async()=>{entered.resolve();await gate.promise;return f.deps.providers();}});
    const done=r.run(f.task);await entered.promise;await r.order(f.task.id,'writer','queued',()=>{sent=true;});gate.resolve();
    assert.equal((await done).status,'stopped');assert.equal(sent,false);
    assert.equal(readFileSync(join(f.deps.data,'runs.jsonl'),'utf8').trim().split('\n').length,1);
  }finally{gate.resolve();f.clean();}
});
for(const key of ['callMs','taskMs'] as const)test(`host ${key} kills the real process tree`,async()=>{
  const f=fixture();let r:ReturnType<typeof createHostRunner>|undefined;try{f.task.limits={[key]:3500};f.task.agents[0].prompt='WAIT';r=createHostRunner(f.deps);
    const result=await r.run(f.task);assert.equal(result.status,'stopped');assert.match(result.reason!,/시간/);
    const pid=Number(readFileSync(join(f.folder,'child.pid'),'utf8'));assert.throws(()=>process.kill(pid,0));
  }finally{await r?.stop(f.task.id);f.clean();}
});
test('F15 review: explicit resume refreshes task time while usage remains cumulative',async()=>{
  const f=fixture();let r:ReturnType<typeof createHostRunner>|undefined;try{f.task.limits={taskMs:3500,tokens:100,usd:1};f.task.agents[0].prompt='WAIT';r=createHostRunner(f.deps);
    assert.equal((await r.run(f.task)).status,'stopped');
    const path=join(f.deps.data,'host-runs',f.task.id+'.json'),saved=JSON.parse(readFileSync(path,'utf8'));saved.usage={tokens:12,usd:0.01,knownUsd:0.01};
    // An hour already spent, far over the limit below: the resumed run passes only with fresh time. The limit is wide so a slow process start fits.
    saved.elapsedMs=3600000;writeFileSync(path,JSON.stringify(saved));f.task.limits.taskMs=60000;
    f.task.agents[0].prompt='edit';const result=await r.run(f.task,true);assert.equal(result.status,'pass',result.reason??'expected pass');
    // The interrupted legacy thread has no cumulative baseline: retain the known subtotal and
    // report the resumed call as unknown rather than charging its entire session history.
    assert.equal(result.usage.tokens,12);assert.equal(result.usage.usd,0.01);assert.equal(result.usage.partial,true);
  }finally{await r?.stop(f.task.id);f.clean();}
});
test('host sessions edit sequentially, retain args, record usage and resume',async()=>{
  const f=fixture();try{const r=createHostRunner(f.deps);f.task.agents.push({...f.task.agents[0],role:'second',prompt:'second'});
    const first=await r.run(f.task);assert.equal(first.status,'pass',JSON.stringify(first));assert.equal(readFileSync(join(f.folder,'result.txt'),'utf8'),'second');
    assert.deepEqual((await r.changes(f.task.id)).files,['result.txt']);
    assert.equal(r.status(f.task.id).host,true);assert.equal('hash' in r.status(f.task.id),false);
    assert.equal((await r.run(f.task,true)).status,'pass');assert.ok(readFileSync(join(f.deps.data,'runs.jsonl'),'utf8').includes('gpt-6.1-sol'));
  }finally{f.clean();}
});
const deferred=<T,>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};};
test('a queued order is reported as handed over only after the turn that carried it',async()=>{
  const f=fixture(),entered=deferred<void>(),gate=deferred<void>();let first=true,sent=0;
  try{
    const r=createHostRunner({...f.deps,providers:async()=>{if(first){first=false;entered.resolve();await gate.promise;}return f.deps.providers();}});
    const done=r.run(f.task);await entered.promise;
    assert.deepEqual(await r.order(f.task.id,'writer','second',()=>{sent++;}),{delivered:false});assert.equal(sent,0);
    gate.resolve();assert.equal((await done).status,'pass');
    assert.equal(sent,1);assert.equal(readFileSync(join(f.folder,'result.txt'),'utf8'),'second');
  }finally{f.clean();}
});
for(const stage of ['folder','instructions','providers','agy-providers'] as const)test(`stop while awaiting ${stage} prevents launch`,async()=>{
  const f=fixture(),entered=deferred<void>(),gate=deferred<void>();let spawned=0;
  const blocked=async()=>{entered.resolve();await gate.promise;};
  const r=createHostRunner({...f.deps,folder:async()=>{if(stage==='folder')await blocked();return f.folder;},instructions:async()=>{if(stage==='instructions')await blocked();return '';},
    providers:async()=>{if(stage==='providers'||stage==='agy-providers')await blocked();return stage==='agy-providers'?[{id:'antigravity' as const,name:'AGY',file:process.execPath,args:[]}]:f.deps.providers();},
    spawn:((...args:Parameters<typeof spawn>)=>{spawned++;return f.deps.spawn(...args);}) as typeof spawn});
  if(stage==='agy-providers'){f.task.agents=[{role:'reader',cli:'antigravity',model:'gemini-3-pro',prompt:'answer'}];f.task.requiresChanges=false;}
  try{const done=r.run(f.task);await entered.promise;const stopped=r.stop(f.task.id);gate.resolve();await stopped;assert.equal((await done).status,'stopped');assert.equal(spawned,0);}
  finally{gate.resolve();await r.stop(f.task.id).catch(()=>{});f.clean();}
});
test('MCP stderr warnings and Codex reconnect events cannot override successful finals',async()=>{const f=fixture();try{const r=createHostRunner(f.deps);for(const cli of ['codex','claude'] as const){f.task.id='warnings-'+cli;f.task.agents[0]={...f.task.agents[0],cli,model:cli==='codex'?'gpt-6.1-sol':'sonnet',prompt:'STDERR RECONNECT '+(cli==='claude'?'second':'edit')};assert.equal((await r.run(f.task)).status,'pass');}f.task.id='login';f.task.agents[0].cli='codex';f.task.agents[0].model='gpt-6.1-sol';f.task.agents[0].prompt='LOGINFAIL';const failed=await r.run(f.task);assert.equal(failed.status,'failed');assert.match(failed.reason!,/로그인/);}finally{f.clean();}});
test('damaged and finished history cannot block recovery startup',async()=>{const f=fixture();try{const r=createHostRunner(f.deps);await r.run(f.task);const dir=join(f.deps.data,'host-runs');writeFileSync(join(dir,'broken.json'),'{');assert.doesNotThrow(()=>createHostRunner(f.deps));}finally{f.clean();}});
test('PID identity lookup yields and stop during lookup still ends the child',async()=>{
  const f=fixture();let r:ReturnType<typeof createHostRunner>,pid:number|undefined,heartbeat=false,inputBeforeHeartbeat=false,stop:Promise<void>|undefined;
  try{r=createHostRunner({...f.deps,spawn:((...args:Parameters<typeof spawn>)=>{const child=f.deps.spawn(...args);pid=child.pid;
    const input=child.stdin!,end=input.end.bind(input);input.end=((...values:Parameters<typeof input.end>)=>{inputBeforeHeartbeat||=!heartbeat;return end(...values);}) as typeof input.end;
    setImmediate(()=>{heartbeat=true;stop=r.stop(f.task.id);});return child;}) as typeof spawn});
    const result=await r.run(f.task);await stop;assert.ok(heartbeat);assert.equal(inputBeforeHeartbeat,false);assert.equal(result.status,'stopped');if(pid)assert.throws(()=>process.kill(pid!,0));
  }finally{f.clean();}
});
test('stop preserves saved pass and failure outcomes',async()=>{const f=fixture();try{const r=createHostRunner(f.deps);for(const prompt of ['edit','ENDFAIL']){f.task.id='preserve-'+prompt;f.task.agents[0].prompt=prompt;const before=await r.run(f.task);await r.stop(f.task.id);assert.equal(r.status(f.task.id).status,before.status);}}finally{f.clean();}});
test('normal exit without completion, provider limit and no edit never pass',async()=>{
  const f=fixture();try{const r=createHostRunner(f.deps);for(const prompt of ['LIMIT','NOEDIT','ENDFAIL']){f.task.id=prompt;f.task.agents[0].prompt=prompt;assert.notEqual((await r.run(f.task)).status,'pass');}}
  finally{f.clean();}
});
test('Claude uses stream stdin and ends normally',async()=>{const f=fixture();try{f.task.agents[0].cli='claude';f.task.agents[0].model='claude-haiku-5-5';const r=createHostRunner(f.deps);assert.equal((await r.run(f.task)).status,'pass');}finally{f.clean();}});
test('stop confirms termination and queued orders report delivery honestly',async()=>{
  const f=fixture();try{f.task.agents[0].prompt='WAIT';const r=createHostRunner(f.deps),done=r.run(f.task);while(!existsSync(join(f.folder,'child.pid')))await new Promise(resolve=>setTimeout(resolve,20));
    const pid=Number(readFileSync(join(f.folder,'child.pid'),'utf8'));
    const peer=createHostRunner(f.deps);await assert.rejects(peer.run(f.task,true),/다른 실행기/);assert.equal(r.status(f.task.id).status,'running');assert.doesNotThrow(()=>process.kill(pid,0));
    assert.equal((await r.order(f.task.id,'writer','next')).delivered,false);await r.stop(f.task.id);assert.equal((await done).status,'stopped');assert.throws(()=>process.kill(pid,0));
    f.task.agents[0].prompt='edit';assert.equal((await r.run(f.task,true)).status,'pass');
  }finally{f.clean();}
});
test('Antigravity uses existing strict text mode with its prompt on stdin',async()=>{const f=fixture();try{const r=createHostRunner({...f.deps,providers:async()=>[{id:'antigravity',name:'AGY',file:process.execPath,args:[]}]});f.task.agents=[{role:'reader',cli:'antigravity',model:'gemini-3-pro',prompt:'answer only'}];f.task.requiresChanges=false;assert.equal((await r.run(f.task)).status,'pass');}finally{f.clean();}});
test('non-git folders detect edits without adding git metadata',async()=>{const f=fixture();try{rmSync(join(f.folder,'.git'),{recursive:true,force:true});const r=createHostRunner(f.deps);assert.equal((await r.run(f.task)).status,'pass');assert.equal(existsSync(join(f.folder,'.git')),false);}finally{f.clean();}});
test('coordinator assigns, reviews and retries one member once',async()=>{const f=fixture();try{f.task.coordinator={role:'lead',cli:'claude',model:'sonnet',prompt:'coordinate'};const r=createHostRunner(f.deps);assert.equal((await r.run(f.task)).status,'pass');assert.equal(readFileSync(join(f.deps.data,'runs.jsonl'),'utf8').trim().split('\n').length,5);}finally{f.clean();}});
test('restart ends only the recorded process and resumes the saved thread',async()=>{const f=fixture();try{f.task.agents[0].prompt='WAIT';const first=createHostRunner(f.deps),done=first.run(f.task);while(!existsSync(join(f.folder,'child.pid')))await new Promise(resolve=>setTimeout(resolve,20));const session=first.status(f.task.id).agents[0].session;const stateFile=join(f.deps.data,'host-runs',f.task.id+'.json');const saved=JSON.parse(readFileSync(stateFile,'utf8'));delete saved.owner;writeFileSync(stateFile,JSON.stringify(saved));const recovered=createHostRunner(f.deps);assert.equal((await done).status,'failed');f.task.agents[0].prompt='edit';assert.equal((await recovered.run(f.task,true)).status,'pass');assert.equal(recovered.status(f.task.id).agents[0].session,session);}finally{f.clean();}});
test('runtime starts more than 100 requests and retains recent retry keys',async()=>{
  const f=fixture();const runtime=new RuntimeManager({providers:[{id:'codex',name:'Codex',file:process.execPath,args:[]}],usageLimits:{spawn:()=>{throw Error();}},spawn:()=>{let exit=()=>{},done=false;return {write(){},resize(){},kill(){if(!done){done=true;exit();}},onData(){return {dispose(){}};},onExit(fn){exit=()=>fn({exitCode:0});return {dispose(){}};}};}});
  try{await runtime.initialize();for(let i=0;i<105;i++){const key='host-cache-key-'+String(i).padStart(5,'0');const input={provider:'codex' as const,cwd:f.folder,deskId:0,key};const info=await runtime.launch(input);assert.equal((await runtime.launch(input)).id,info.id);runtime.stop(info.id);}
    const cache=runtime['launches'];assert.equal(cache.size,100);assert.equal(cache.has('host-cache-key-00000'),false);assert.equal(cache.has('host-cache-key-00104'),true);
  }finally{runtime.close();await runtime.cleanup();f.clean();}
});
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
const unreadable='컴퓨터가 바빠 실행 중인 프로그램 목록을 읽지 못했습니다. 잠시 뒤 다시 시도하세요.';
const self=[{pid:process.pid,parent:process.ppid,start:'1'}];
for(const how of ['failing','empty','failing at the first turn'] as const)test(`process list ${how}: the task fails with its own message`,{timeout:60000},async()=>{
  const f=fixture();let spawned=0,pid:number|undefined,reads=0;const limits:number[]=[];
  try{const r=createHostRunner({...f.deps,processList:async limit=>{limits.push(limit);reads++;if(how==='empty')return [];if(how==='failing'||reads>1)throw Error('timed out');return self;},
      spawn:((...args:Parameters<typeof spawn>)=>{spawned++;const child=f.deps.spawn(...args);pid=child.pid;return child;}) as typeof spawn});
    const result=await r.run(f.task);assert.equal(result.status,'failed');assert.equal(result.reason,unreadable);
    assert.equal(limits[0],30000);assert.equal(spawned,how==='failing at the first turn'?1:0);assert.equal(existsSync(join(f.folder,'result.txt')),false);
    if(pid){while(alive(pid))await new Promise(resolve=>setTimeout(resolve,20));}
  }finally{f.clean();}
});
test('stop does not wait for a slow process list before the task starts',{timeout:20000},async()=>{
  const f=fixture(),entered=deferred<void>(),gate=deferred<typeof self>();let spawned=0;
  const r=createHostRunner({...f.deps,processList:()=>{entered.resolve();return gate.promise;},spawn:((...args:Parameters<typeof spawn>)=>{spawned++;return f.deps.spawn(...args);}) as typeof spawn});
  try{const done=r.run(f.task);await Promise.race([entered.promise,done.then(()=>assert.fail('the list was not read'))]);
    await r.stop(f.task.id);assert.equal((await done).status,'stopped');assert.equal(spawned,0);
  }finally{gate.resolve(self);await r.stop(f.task.id).catch(()=>{});f.clean();}
});
test('resuming a running task with an unreadable process list leaves its saved state alone',async()=>{
  const f=fixture();try{const r=createHostRunner({...f.deps,processList:async()=>{throw Error('timed out');}});
    const dir=join(f.deps.data,'host-runs'),path=join(dir,f.task.id+'.json');mkdirSync(dir,{recursive:true});
    const saved=JSON.stringify({host:true,status:'running',owner:{pid:2,start:'1'},agents:[{role:'writer',cli:'codex',model:'gpt-6.1-sol',pid:3,start:'1'}],cursor:0,phase:'members',usage:{tokens:0,usd:0,knownUsd:0}});
    writeFileSync(path,saved);
    await assert.rejects(r.run(f.task,true),{message:unreadable});assert.equal(readFileSync(path,'utf8'),saved);
    await assert.rejects(r.stop(f.task.id),{message:unreadable});assert.equal(readFileSync(path,'utf8'),saved);
  }finally{f.clean();}
});
test('a stop that could not read the process list can be tried again and ends the processes',{timeout:90000},async()=>{
  const f=fixture();let broken=false;f.task.agents[0].prompt='WAIT';
  const r=createHostRunner({...f.deps,processList:async limit=>{if(broken)throw Error('timed out');return processList(limit);}});
  try{const done=r.run(f.task),childFile=join(f.folder,'child.pid');while(!existsSync(childFile)||!readFileSync(childFile,'utf8'))await new Promise(resolve=>setTimeout(resolve,20));
    const pid=Number(readFileSync(childFile,'utf8'));broken=true;
    await assert.rejects(r.stop(f.task.id),{message:unreadable});assert.ok(alive(pid));assert.equal(r.status(f.task.id).status,'running');
    broken=false;await r.stop(f.task.id);assert.equal((await done).status,'stopped');assert.equal(alive(pid),false);
  }finally{broken=false;await r.stop(f.task.id).catch(()=>{});f.clean();}
});
test('a time limit still ends the child while the process list is slow',{timeout:90000},async()=>{
  const f=fixture();let pid:number|undefined;f.task.agents[0].prompt='WAIT';f.task.limits={callMs:500};
  const r=createHostRunner({...f.deps,processList:async limit=>{await new Promise(resolve=>setTimeout(resolve,1500));return processList(limit);},
    spawn:((...args:Parameters<typeof spawn>)=>{const child=f.deps.spawn(...args);pid=child.pid;return child;}) as typeof spawn});
  try{const result=await r.run(f.task);assert.equal(result.status,'stopped',result.reason??'');assert.match(result.reason!,/시간/);assert.ok(pid);assert.equal(alive(pid!),false);
  }finally{await r.stop(f.task.id).catch(()=>{});f.clean();}
});
const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms).unref());
const childId=async(folder:string)=>{const path=join(folder,'child.pid');while(!existsSync(path)||!readFileSync(path,'utf8'))await sleep(20);return Number(readFileSync(path,'utf8'));};
test('a second stop cannot report stopped while the first ending is unconfirmed',{timeout:90000},async()=>{
  const f=fixture();let reads=Infinity;f.task.agents[0].prompt='WAIT';
  // After the stop only one list can be read: the one before the kill. The later failure is slow, so the CLI has closed by then.
  const r=createHostRunner({...f.deps,processList:async limit=>{if(reads-->0)return processList(limit);await sleep(1000);throw Error('timed out');}});
  try{const done=r.run(f.task);await childId(f.folder);reads=1;
    const both=await Promise.allSettled([r.stop(f.task.id),r.stop(f.task.id)]);
    assert.deepEqual(both.map(v=>v.status),['rejected','rejected']);assert.equal((await done).status,'failed');
  }finally{reads=Infinity;await r.stop(f.task.id).catch(()=>{});f.clean();}
});
test('a time limit tries again after one unreadable process list',{timeout:90000},async()=>{
  const f=fixture();let failures=0;f.task.agents[0].prompt='WAIT';f.task.limits={callMs:10000};
  const r=createHostRunner({...f.deps,processList:async limit=>{if(failures){failures--;throw Error('timed out');}return processList(limit);}});
  try{const done=r.run(f.task),pid=await childId(f.folder);failures=1;
    const result=await Promise.race([done,sleep(40000)]);assert.ok(result,'the task ran on past its time limit');
    assert.equal(result.status,'stopped',result.reason??'');assert.match(result.reason!,/시간/);assert.equal(failures,0);assert.equal(alive(pid),false);
  }finally{failures=0;await r.stop(f.task.id).catch(()=>{});f.clean();}
});
for(const cli of ['claude','codex'] as const)test(`real ${cli}: edit, stop, resume`,{skip:process.env.HOST_RUNNER_PROBE!=='1',timeout:120000},async()=>{
  const f=fixture();let r:ReturnType<typeof createHostRunner>|undefined;
  try{
    f.task.agents=[{role:'writer',cli,model:cli==='claude'?'claude-haiku-5-5':'gpt-6.1-sol',effort:'low',prompt:'Write exactly hello to result.txt in this working folder. Do not read other files. Finish immediately.'}];
    r=createHostRunner({data:f.deps.data,folder:f.folder});
    let result=await r.run(f.task);
    if(result.status==='failed'&&cli==='claude'){
      // A failed session is never silently restarted with another model.
      f.task.id='host-sonnet';f.task.agents[0].model='sonnet';result=await r.run(f.task);
    }
    assert.equal(result.status,'pass',result.reason??'Expected successful completion');
    assert.equal(readFileSync(join(f.folder,'result.txt'),'utf8').trim(),'hello');
    f.task.followUp='Run node -e "setTimeout(()=>{},30000)" and wait for it to finish. Do nothing else.';
    const pending=r.run(f.task,true);
    while(!r.status(f.task.id).agents[0]?.pid)await new Promise(resolve=>setTimeout(resolve,20));
    await new Promise(resolve=>setTimeout(resolve,2000));
    const pid=r.status(f.task.id).agents[0].pid;await r.stop(f.task.id);assert.equal((await pending).status,'stopped');
    if(pid)assert.throws(()=>process.kill(pid,0));
    f.task.followUp='Append one newline to result.txt and finish immediately. Do nothing else.';
    assert.equal((await r.run(f.task,true)).status,'pass');
    const records=readFileSync(join(f.deps.data,'runs.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
    const cost=records.reduce((n,v)=>n+(v.usd??0),0);assert.ok(cost<0.25,'Probe exceeded its half of the budget');
  }finally{if(r)await r.stop(f.task.id).catch(()=>{});f.clean();}
});
