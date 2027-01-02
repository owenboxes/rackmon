import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createCoordinator,type HostRunner,type RunState} from '../backend/coordinator.js';
import type {Org} from '../shared/org.mjs';
import type {OrderView} from '../shared/app-api.js';
import {fakeRunner,tempRepo} from './fakes/goal-repo.js';

async function fixture(t:TestContext,container=false,recoveryProbe=false){
  const env=tempRepo(t);let started!:()=>void,finish!:(s:RunState)=>void,phase='members',sent=0,active=false;
  const recoveredWhileRunning:OrderView[]=[],stateFile=join(env.repo,'data','goals','command.json');
  if(recoveryProbe){
    const open=env.landing.open.bind(env.landing);
    env.landing.open=async(...args)=>{const opened=await open(...args);
      // The first waiting() scan happens inside launch(), after jobs.set(). A goal file can
      // still contain a pending command at that point; only a runner without a job may recover it.
      mkdirSync(join(env.repo,'data','goals'),{recursive:true});
      writeFileSync(stateFile,JSON.stringify({id:'goal:command',status:'running',order:1,rows:[],orders:[{role:'role:dev',text:'/context',command:{name:'context',args:''},at:new Date().toISOString(),delivered:false,reason:'다음 차례에 전달합니다.'}]}));
      return opened;};
  }
  const ready=new Promise<void>(r=>started=r),done=new Promise<RunState>(r=>finish=r);
  const org={version:1,tenants:[{id:'tenant:main',name:'main',topCoordinator:{id:'role:top',kind:'top',agent:'claude'},teams:[{id:'team:web',name:'web',owns:['src'],container,
    coordinator:{id:'role:lead',kind:'team-coordinator',agent:'claude'},members:[{id:'role:dev',kind:'worker',agent:'claude'},{id:'role:other',kind:'worker',agent:'codex'}]}]}]} as Org;
  let update:((value:Pick<OrderView,'delivered'|'reason'|'result'>)=>void)|undefined;
  const host:HostRunner={run:async()=>{active=true;started();return done;},status:()=>{if(!active)throw Object.assign(Error('missing'),{code:'ENOENT'});return {status:'running'};},stop:()=>finish({status:'stopped'}),commands:async()=>[{name:'context',about:'context',hint:'',kind:'builtin'}],
    command:(_id,_role,_command,changed)=>{if(phase!=='members')return {delivered:false,reason:'지금 이 팀원에게 명령어를 실행할 수 없습니다.'};sent++;update=changed;return {delivered:false,reason:'다음 차례에 전달합니다.'};}};
  const plan={summary:'plan',coverage:[{request:'work',tasks:['task:web']}],tasks:[{id:'task:web',team:'team:web',title:'web',risk:'low',difficulty:'low',owns:['src/web.ts'],after:[],agents:[{role:'role:lead',prompt:'lead'},{role:'role:dev',prompt:'write'},{role:'role:other',prompt:'read'}]}]};
  const fake=fakeRunner(async()=>{started();return done;});
  if(container){fake.runner.commands=(_id,role)=>role==='role:other'?[]:[{name:'context',about:'context',hint:'',kind:'builtin'}];fake.runner.command=host.command;}
  const co=createCoordinator({repo:env.repo,landing:env.landing,runner:fake.runner,host,readOrg:async()=>({org}),ask:async(_who,_prompt,schema)=>({ok:true,value:'tasks' in (schema as {properties:object}).properties?plan:{summary:'done'}}),approve:async()=>({status:'approved',by:'program',reason:'test'}),command:async()=>true,
    changed:recoveryProbe?()=>{const state=JSON.parse(readFileSync(stateFile,'utf8'));if(co.busy('goal:command')&&state.orders?.[0]?.result)recoveredWhileRunning.push(state.orders[0]);}:undefined});
  t.after(()=>{finish({status:'stopped'});co.close();});
  const running=co.start({id:'goal:command',tenant:'tenant:main',text:'work',check:['node','--test']});await Promise.race([ready,running.then(value=>{throw Error(JSON.stringify(value));})]);
  return {co,env,running,finish,recoveredWhileRunning,phase:(p:string)=>phase=p,get sent(){return sent;},update:(value:Pick<OrderView,'delivered'|'reason'|'result'>)=>update?.(value)};
}
test('the first waiting scan never recovers or saves commands for a goal with a live job',async t=>{
  const f=await fixture(t,false,true);assert.equal(f.co.busy('goal:command'),true);assert.deepEqual(f.recoveredWhileRunning,[]);f.finish({status:'stopped'});await f.running;
});
test('command validation rejects roles, unknown names and multiline arguments without order history',async t=>{
  const f=await fixture(t);for(const [role,name,args] of [['role:lead','context',''],['role:other','context',''],['role:dev','model',''],['role:dev','missing',''],['role:dev','context','two\nlines'],['role:dev','context','x'.repeat(1001)]]){const result=await f.co.order('goal:command',role,'display',{name,args});assert.equal(result.delivered,false);assert.notEqual('reason' in result&&result.reason,'다음 차례에 전달합니다.');}
  assert.equal(f.sent,0);assert.deepEqual(f.co.status('goal:command').tasks[0].orders,[]);f.finish({status:'stopped'});await f.running;
});
test('command records follow queued, running, completed states and use command metadata',async t=>{
  const f=await fixture(t);assert.equal((await f.co.commands('goal:command','task:command_web')).length,1);
  assert.deepEqual(await f.co.order('goal:command','role:dev','untrusted display',{name:'context',args:''}),{delivered:false,reason:'다음 차례에 전달합니다.'});
  let record=f.co.status('goal:command').tasks[0].orders[0];assert.equal(record.text,'/context');assert.equal(record.delivered,false);assert.equal(record.result,undefined);
  f.update({delivered:true,reason:null});record=f.co.status('goal:command').tasks[0].orders[0];assert.equal(record.delivered,true);assert.equal(record.result,undefined);
  f.update({delivered:true,reason:null,result:{ok:true,text:'answer'}});assert.equal(f.co.status('goal:command').tasks[0].orders[0].result?.ok,true);
  f.phase('review');assert.notEqual((await f.co.order('goal:command','role:dev','display',{name:'context',args:''}) as {reason:string}).reason,'다음 차례에 전달합니다.');assert.equal(f.sent,1);f.finish({status:'stopped'});await f.running;
});
test('C52 container coordinators can execute their reported commands and reject absent personal names',async t=>{
  const f=await fixture(t,true);assert.equal((await f.co.commands('goal:command','task:command_web')).length,1);
  assert.equal((await f.co.order('goal:command','role:lead','display',{name:'context',args:''}) as {reason:string}).reason,'다음 차례에 전달합니다.');
  assert.notEqual((await f.co.order('goal:command','role:dev','display',{name:'personal-only',args:''}) as {reason:string}).reason,'다음 차례에 전달합니다.');assert.equal(f.co.status('goal:command').tasks[0].orders.length,1);f.finish({status:'stopped'});await f.running;
});
test('persisted unfinished commands are settled when read after restart',async t=>{
  const f=await fixture(t);await f.co.order('goal:command','role:dev','display',{name:'context',args:''});f.finish({status:'stopped'});await f.running;
  const path=join(f.env.repo,'data','goals','command.json'),state=JSON.parse(readFileSync(path,'utf8'));state.rows[0].orders[0].delivered=true;delete state.rows[0].orders[0].result;writeFileSync(path,JSON.stringify(state));
  const record=f.co.status('goal:command').tasks[0].orders[0];assert.equal(record.delivered,false);assert.deepEqual(record.result,{ok:false,text:'작업이 멈춰 실행하지 않았습니다.'});
});
