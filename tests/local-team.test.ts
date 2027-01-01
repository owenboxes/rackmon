import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {RuntimeManager} from '../backend/runtime.js';
import {createProjectApi} from '../backend/project-api.js';
import {createTeamApi} from '../backend/team-api.js';
import {createGoalApi} from '../backend/goal-api.js';
import {createWorldServer} from '../backend/server.js';
import {startWorld} from '../backend/lifecycle.js';
import {WorldStore} from '../backend/store.js';
import {ModelError} from '../backend/local-models.js';
import {acquireLocalTurn} from '../backend/host-runner.js';
import type {Ask} from '../backend/top-agent.js';

const plan={summary:'작업',coverage:[{request:'작업',tasks:['task:a']}],tasks:[{id:'task:a',team:'team:a',title:'작업',risk:'low',difficulty:'low',owns:['src/a.mjs'],after:[],agents:[{role:'role:dev',prompt:'파일 수정'}]}]};
const org={version:1,tenants:[{id:'tenant:a',name:'시험',topCoordinator:{id:'role:top',kind:'top',agent:'claude'},teams:[{id:'team:a',name:'시험',container:false,owns:['src'],members:[{id:'role:dev',kind:'worker',agent:'opencode',model:'ornith-1.5:9b'}]}]}]};
async function fixture(prepare:(name:string)=>Promise<{name:string;context:number}>){
 const root=await mkdtemp(join(tmpdir(),'local-team-')),repo=join(root,'repo'),app=join(root,'app');await mkdir(repo);await mkdir(join(repo,'src'));await writeFile(join(repo,'src','a.mjs'),'export const a=0;');
 const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,stdio:'ignore'});git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@localhost');git('add','.');git('commit','-qm','initial');
 const runtime=new RuntimeManager({layoutFile:join(app,'layout.json'),providers:[],onboarding:{gate:false}});await runtime.initialize();const project=await runtime.addProject({name:'시험',rootCwd:repo});
 let service:{prepareModel:typeof prepare}|undefined;const names:string[]=[];
 const ask:Ask=async(_who,_text,schema)=>'tasks' in (schema as {properties:object}).properties?{ok:true,value:plan}:{ok:false,reason:'시험에서 호출하지 않습니다.'};
 const projects=createProjectApi(runtime,app,options=>createTeamApi({...options,goals:deps=>createGoalApi({...deps,ask})}),name=>{names.push(name);return service!.prepareModel(name);});
 projects.forProject(project);assert.equal(names.length,0);service={prepareModel:prepare};
 const server=createWorldServer({store:new WorldStore(),runtime,projects});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
 const {token}=await (await fetch(base+'/api/bootstrap')).json();
 const call=async(method:string,suffix:string,body?:unknown)=>{const r=await fetch(base+'/api/projects/'+project.id+suffix,{method,headers:{Origin:base,'x-agent-world-token':token,'content-type':'application/json'},...body===undefined?{}:{body:JSON.stringify(body)}});const value=await r.json();assert.ok(r.ok,JSON.stringify(value));return value;};
 await call('PUT','/org',{revision:null,org});
 const start=()=>call('POST','/goals',{tenant:'tenant:a',text:'작업',check:[process.execPath,'-e','process.exit(0)']});
 return {names,start,call,projects,async close(){await projects.close();runtime.close();await runtime.cleanup();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});}};
}
async function until<T>(read:()=>Promise<T>,accept:(v:T)=>boolean){for(let n=0;n<300;n++){const value=await read();if(accept(value))return value;await delay(50);}throw Error('시험 상태를 기다리는 시간이 지났습니다.');}
for(const [code,message] of [['BUSY','지우는 중인 모델입니다.'],['NO_SPACE','메모리가 약 1.4GB 부족합니다. 다른 프로그램을 닫고 다시 시도하세요.'],['NO_SERVER','Ollama에 연결할 수 없습니다. Ollama를 켜고 다시 시도하세요.']] as const)test('project team reaches lazy model service and preserves '+code,async()=>{
 const f=await fixture(async()=>{throw new ModelError(409,code,message);});try{const started=await f.start();const view=await until(()=>f.call('GET','/goals/'+started.id),v=>v.tasks.some((t:any)=>t.reason===message));assert.ok(f.names.length>0);assert.ok(f.names.every(n=>n==='ornith-1.5:9b'));assert.ok(view.tasks.some((t:any)=>t.reason===message));}finally{await f.close();}
});
test('live local wait reason reaches goal without releasing a team slot and clears at turn start',async()=>{
 const release=await acquireLocalTurn(new AbortController().signal);let released=false;const unlock=()=>{if(!released){released=true;release();}};let reject!:(e:Error)=>void,entered=false;
 const f=await fixture(()=>{entered=true;return new Promise((_r,no)=>{reject=no;});});
 try{const started=await f.start(),reason='다른 로컬 모델 작업이 끝나기를 기다립니다.';const waiting=await until(()=>f.call('GET','/goals/'+started.id),v=>v.tasks.some((t:any)=>t.reason===reason));assert.equal(waiting.status,'running');assert.equal(waiting.reason,reason);assert.equal(waiting.tasks[0].agents[0].doing,reason);assert.equal(f.projects.activityCount(),1);assert.equal(entered,false);
  unlock();await until(async()=>entered,v=>v);const active=await f.call('GET','/goals/'+started.id);assert.equal(active.status,'running');assert.ok(active.tasks.every((t:any)=>t.reason!==reason));assert.notEqual(active.reason,reason);assert.equal(f.projects.activityCount(),1);
 }finally{unlock();reject?.(new ModelError(409,'NO_SERVER','Ollama에 연결할 수 없습니다.'));await f.close();}
});
test('the started app connects team turns to its own model service',async t=>{
 const root=await mkdtemp(join(tmpdir(),'local-world-')),repo=join(root,'repo');await mkdir(join(repo,'src'),{recursive:true});await writeFile(join(repo,'src','a.mjs'),'export const a=0;');
 const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,stdio:'ignore'});git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@localhost');git('add','.');git('commit','-qm','initial');
 // A model server with no downloaded model: only the app's own service asks it.
 const real=globalThis.fetch;let asked=0;t.mock.method(globalThis,'fetch',(input:string|URL|Request,init?:RequestInit)=>String(input).startsWith('http://127.0.0.1:11434/')?(asked++,Promise.resolve(new Response('{"models":[]}'))):real(input,init));
 const ask:Ask=async(_who,_text,schema)=>'tasks' in (schema as {properties:object}).properties?{ok:true,value:plan}:{ok:false,reason:'시험에서 호출하지 않습니다.'};
 const world=await startWorld({port:0,appData:join(root,'app'),approvalDataRoot:join(root,'approval'),approvalEndpointRoot:join(root,'endpoint'),providers:[],onboarding:{gate:false},goals:deps=>createGoalApi({...deps,ask})});
 try{const project=await world.runtime.addProject({name:'시험',rootCwd:repo});const {token}=await (await real(world.url+'/api/bootstrap')).json();
  const call=async(method:string,suffix:string,body?:unknown)=>{const r=await real(world.url+'/api/projects/'+project.id+suffix,{method,headers:{Origin:world.url,'x-agent-world-token':token,'content-type':'application/json'},...body===undefined?{}:{body:JSON.stringify(body)}});const value=await r.json();assert.ok(r.ok,JSON.stringify(value));return value;};
  await call('PUT','/org',{revision:null,org});const goal=await call('POST','/goals',{tenant:'tenant:a',text:'작업',check:[process.execPath,'-e','process.exit(0)']});
  const view=await until(()=>call('GET','/goals/'+goal.id),v=>v.tasks.some((x:any)=>x.status==='failed'));assert.equal(view.tasks[0].reason,'내려받지 않은 모델입니다.');assert.ok(asked>0);
 }finally{await world.close();await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});}
});
