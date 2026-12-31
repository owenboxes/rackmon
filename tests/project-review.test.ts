import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,rm,writeFile,readFile,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Admission,shareAdmission} from '../backend/admission.js';
import {RuntimeManager} from '../backend/runtime.js';
import {initProjectGit} from '../backend/project-store.js';
import {createRunner} from '../backend/agent-runner.js';
import {SandboxTools} from '../backend/sandbox-tools.js';
import {createProjectApi} from '../backend/project-api.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
import {createTeamApi} from '../backend/team-api.js';
const exec=promisify(execFile),GB=2**30;
async function folder(t:TestContext){const dir=await mkdtemp(join(tmpdir(),'aw-f2-review-'));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return dir;}
async function chatRuntime(t:TestContext){
 const dir=await folder(t),runtime=new RuntimeManager({layoutFile:join(dir,'layout.json'),defaultCwd:dir,providers:[{id:'codex',name:'Codex',file:process.execPath,args:[]}],usageLimits:{spawn:()=>{throw Error('fake limits');}},onboarding:{gate:false}});
 await runtime.initialize();t.after(async()=>{runtime.close();await runtime.cleanup();});const state=runtime as any,stopped:number[]=[];
 for(const desk of state.desks){
  const id='12345678-1234-4234-8234-'+String(desk.id).padStart(12,'0');Object.assign(desk,{provider:'codex',projectCwd:dir,terminalId:id});if(desk.id===0)desk.header=true;
  const info={id,deskId:desk.id,kind:'chat',state:'running',activity:[0,3,4].includes(desk.id)?'idle':'busy',activityAt:`2020-01-${String(desk.id+1).padStart(2,'0')}`,createdAt:'2020-01-01',provider:'codex',cwd:dir};
  const events=new EventEmitter(),chat={exitedState:false,snapshot:()=>({state:info.activity}),stop(){stopped.push(desk.id);setImmediate(()=>{chat.exitedState=true;info.state='exited';events.emit('exit',null);});}};
  state.entries.set(id,{info,events,deskChat:chat,pty:{kill(){}},output:''});
 }
 const input=(key:string)=>{const desk=state.desks[11];return {deskId:11,provider:'codex',cwd:dir,key,expected:{provider:'codex',cwd:dir,projectId:null,terminalId:desk.terminalId,runId:null}};};
 return {runtime,state,stopped,input,dir};
}
test('legacy admission ignores dead processes and counts live memory and CPU without editing legacy files',async t=>{
 const dir=await folder(t),legacy=join(dir,'old'),app=join(dir,'app'),data=join(app,'project');await mkdir(legacy);await mkdir(app);
 const child=spawn(process.execPath,['-e',''],{stdio:'ignore',windowsHide:true});await once(child,'exit');
 const row={name:'aw-'+'1'.repeat(32),tenant:'same',pid:child.pid,cpus:4,memoryGB:3,running:true,version:'old'};
 const file=join(legacy,'admission.json');await writeFile(file,JSON.stringify([row]));shareAdmission(data,app,legacy);
 const dead=new Admission(data,async()=>'running',()=>({freeBytes:12*GB,cpus:16}));const request={tenant:'same',teamsRunning:8};
 const first=await dead.reserve(request);assert.equal(first.ok,true);if(first.ok)await dead.release(first.name);
 await writeFile(file,JSON.stringify([{...row,pid:process.pid}]));const before=await readFile(file,'utf8');
 assert.deepEqual(await dead.reserve(request),{ok:false,reason:'메모리 부족'});
 const cpu=new Admission(data,async()=>'running',()=>({freeBytes:32*GB,cpus:7}));assert.deepEqual(await cpu.reserve(request),{ok:false,reason:'CPU 부족'});
 const room=new Admission(data,async()=>'running',()=>({freeBytes:32*GB,cpus:8}));assert.equal((await room.reserve(request)).ok,true);assert.equal(await readFile(file,'utf8'),before);
});
test('concurrent chat preparation holds each reused seat until its preparation has completed',async t=>{
 const {runtime,state,input}=await chatRuntime(t),original=state.persist.bind(state);let release!:()=>void,claimed!:()=>void;
 const held=new Promise<void>(r=>release=r),reached=new Promise<void>(r=>claimed=r);let first=true;
 state.persist=async()=>{if(first){first=false;claimed();await held;}return original();};
 const a=runtime.prepareDeskChat(input('concurrent-seat-0001'));await reached;
 try{assert.equal(state.pendingDesks.has(3),true);
  const b=runtime.prepareDeskChat(input('concurrent-seat-0002'));release();
  const results=await Promise.all([a,b]);assert.deepEqual(results.map(r=>r.deskId).sort(),[3,4]);assert.equal(state.pendingDesks.size,0);
 }finally{release();await a.catch(()=>{});}
});
test('create waits for an idle chat process exit before starting its replacement',async t=>{
 const {runtime,state,stopped,dir}=await chatRuntime(t);state.start=async(input:any)=>{assert.equal(state.entries.get(state.desks[input.deskId].terminalId)?.info.state,'exited');return {id:'replacement',deskId:input.deskId};};
 const result=await runtime.create({kind:'individual',cwd:dir,members:[{provider:'codex'}],key:'create-idle-seat-001'});
 assert.equal(result.terminals[0].deskId,3);assert.deepEqual(stopped,[3]);assert.equal(state.pendingDesks.size,0);
});
test('project folder patch rechecks a start that happens during filesystem awaits',async t=>{
 const dir=await folder(t),other=join(dir,'other');await mkdir(other);
 const runtime=new RuntimeManager({layoutFile:join(dir,'layout.json'),providers:[],onboarding:{gate:false}});await runtime.initialize();t.after(async()=>{runtime.close();await runtime.cleanup();});
 const project=await runtime.addProject({name:'one',rootCwd:dir}),state=runtime as any;state.desks[0].projectId=project.id;
 const patch=runtime.patchProject(project.id,{rootCwd:other});await Promise.resolve();state.pendingDesks.add(0);
 await assert.rejects(patch,error=>(error as {code:string}).code==='BUSY');assert.equal(runtime.projectList()[0].rootCwd,project.rootCwd);state.pendingDesks.clear();
});
test('git init excludes installed and generated folders, preserves files and uses configured identity',async t=>{
 const dir=await folder(t);await exec('git',['init'],{cwd:dir,windowsHide:true});
 await exec('git',['config','user.name','Project Fixture'],{cwd:dir,windowsHide:true});await exec('git',['config','user.email','fixture'],{cwd:dir,windowsHide:true});
 for(const name of ['node_modules','dist','build','.venv','venv','__pycache__','target','.next']){await mkdir(join(dir,name));await writeFile(join(dir,name,'.env'),'fixture');}
 await symlink(dir,join(dir,'node_modules','linked'),process.platform==='win32'?'junction':'dir');await writeFile(join(dir,'hello.txt'),'keep');
 await initProjectGit(dir);
 const git=async(args:string[])=>(await exec('git',args,{cwd:dir,windowsHide:true})).stdout.trim();
 assert.equal(await git(['show','-s','--format=%an']),'Project Fixture');assert.equal(await git(['show','-s','--format=%ae']),'fixture');
 assert.equal(await git(['ls-tree','-r','--name-only','HEAD']),'hello.txt');assert.equal(await readFile(join(dir,'dist','.env'),'utf8'),'fixture');
 assert.match(await readFile(join(dir,'.git','info','exclude'),'utf8'),/node_modules/);
 await assert.rejects(initProjectGit(dir),error=>(error as {code:string}).code==='GIT_READY');
});
test('init retries after a post-init failure when the repository still has no commit',async t=>{
 const dir=await folder(t);await exec('git',['init'],{cwd:dir,windowsHide:true});await writeFile(join(dir,'.git','index.lock'),'held');
 await assert.rejects(initProjectGit(dir),error=>(error as {code:string}).code==='WRITE_FAILED');
 await rm(join(dir,'.git','index.lock'));await initProjectGit(dir);
 assert.ok((await exec('git',['rev-parse','HEAD'],{cwd:dir,windowsHide:true})).stdout.trim());
});
test('sandbox tools share the app cache and default scripts retain the source cache',async t=>{
 const dir=await folder(t),app=join(dir,'app');await mkdir(app);await writeFile(join(dir,'package-lock.json'),JSON.stringify({packages:{'node_modules/fixture':{}}}));const caches:string[]=[];
 t.mock.method(SandboxTools.prototype,'prepare',async function(this:any){caches.push(this.cache);return 'archive';});t.mock.method(SandboxTools.prototype,'install',async()=>{});
 const a=createRunner(dir,{data:join(dir,'a'),admissionData:app}),b=createRunner(dir,{data:join(dir,'b'),admissionData:app}),old=createRunner(dir);
 for(const runner of [a,b,old])await (runner as any).deps.tools.install('unused');
 assert.deepEqual(caches,[join(app,'sandbox-tools'),join(app,'sandbox-tools'),join(dir,'data','sandbox-tools')]);
});
test('goal stop bypasses a pending settings write while PATCH and PUT org still exclude each other',async t=>{
 const dir=await folder(t),app=join(dir,'app');await mkdir(app);const runtime=new RuntimeManager({layoutFile:join(app,'layout.json'),providers:[],onboarding:{gate:false}});await runtime.initialize();
 let release!:()=>void,reached!:()=>void;const held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>reached=r);const seen:string[]=[];
 const fake=((options:any)=>({subscribe(){},subscribeGoals(){},activityCount:()=>0,async busy(){return false;},async land(){},async close(){},async request(req:any,res:any,path:string){seen.push(path);if(path==='/api/org'){reached();await held;}res.writeHead(200,{'Content-Type':'application/json'});res.end('{}');return true;}})) as typeof createTeamApi;
 const projects=createProjectApi(runtime,app,fake),project=await runtime.addProject({name:'one',rootCwd:dir}),server=createWorldServer({store:new WorldStore(),runtime,projects});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{release();await projects.close();runtime.close();await runtime.cleanup();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await (await fetch(base+'/api/bootstrap')).json(),path=`/api/projects/${project.id}`;
 const call=(method:string,suffix:string,body:unknown)=>fetch(base+path+suffix,{method,headers:{'x-agent-world-token':token,Origin:base,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const settings=call('PUT','/org',{});await entered;
 try{const stop=await call('POST','/goals/goal:one/stop',{});assert.equal(stop.status,200);assert.ok(seen.includes('/api/goals/goal:one/stop'));assert.equal((await call('PATCH','',{name:'two'})).status,409);}
 finally{release();await settings;}
});
