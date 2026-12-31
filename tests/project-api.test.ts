import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RuntimeManager} from '../backend/runtime.js';
import {createProjectApi,projectData} from '../backend/project-api.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';

test('project routes isolate org, goals and settings, authenticate and close lazy APIs',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-project-api-')),app=join(dir,'app');await mkdir(app);
 const runtime=new RuntimeManager({layoutFile:join(app,'layout.json'),providers:[],onboarding:{gate:false}});await runtime.initialize();
 const projects=createProjectApi(runtime,app),server=createWorldServer({store:new WorldStore(),runtime,projects});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 try{
  const {token}=await (await fetch(base+'/api/bootstrap')).json();
  const call=async(method:string,path:string,value?:unknown)=>{const res=await fetch(base+path,{method,headers:{'x-agent-world-token':token,Origin:base,'Content-Type':'application/json'},...(value===undefined?{}:{body:JSON.stringify(value)})});return {status:res.status,body:await res.json()};};
  const ids:string[]=[];
  for(const name of ['a','b']){const repo=join(dir,name);await mkdir(repo);const res=await call('POST','/api/projects',{name,rootCwd:repo});assert.equal(res.status,201);ids.push(res.body.id);}
  const path=(i:number,suffix='')=>`/api/projects/${ids[i]}${suffix}`;
  assert.equal((await call('PATCH',path(0),{instructions:'첫 번째',pinned:true})).status,200);
  assert.equal((await call('GET','/api/projects')).body.projects[1].instructions,'');
  const org={version:1,tenants:[{id:'tenant:a',name:'A',topCoordinator:{id:'role:top',kind:'top',agent:'claude'},teams:[]}]};
  assert.equal((await call('PUT',path(0,'/org'),{org,revision:null})).status,200);
  assert.equal((await call('GET',path(1,'/org'))).body.org,null);
  const goals=join(projectData(app,ids[0]),'goals');await mkdir(goals,{recursive:true});
  await writeFile(join(goals,'one.json'),JSON.stringify({id:'goal:one',tenant:'tenant:a',status:'done',text:'첫 목표',rows:[],usage:{tokens:0,usd:0,partial:false}}));
  assert.equal((await call('GET',path(0,'/goals'))).body.goals.length,1);assert.deepEqual((await call('GET',path(1,'/goals'))).body.goals,[]);
  assert.equal((await call('POST',path(0,'/git'),{action:'land',goal:'goal:one'})).body.code,'NOT_HELD');
  assert.equal((await fetch(base+path(0,'/org'))).status,403);
  assert.deepEqual(await readdir(join(dir,'a')),[]);assert.deepEqual(await readdir(join(dir,'b')),[]);
 }finally{await projects.close();runtime.close();await runtime.cleanup();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});}
});

test('activity sums the projects already opened and opens none to count',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-project-activity-')),app=join(dir,'app');await mkdir(app);
 const runtime=new RuntimeManager({layoutFile:join(app,'layout.json'),providers:[],onboarding:{gate:false}});await runtime.initialize();
 t.after(async()=>{runtime.close();await runtime.cleanup();await rm(dir,{recursive:true,force:true});});
 const counts=[2,3];let made=0;
 const projects=createProjectApi(runtime,app,(()=>{const count=counts[made++]!;return {activityCount:()=>count,subscribeGoals(){},busy:async()=>false,close:async()=>{}};}) as never);
 for(const name of ['a','b','c']){const repo=join(dir,name);await mkdir(repo);await runtime.addProject({name,rootCwd:repo});}
 assert.equal(projects.activityCount(),0);assert.equal(made,0);
 const [a,b]=runtime.projectList();projects.forProject(a!);projects.forProject(b!);
 assert.equal(projects.activityCount(),5);assert.equal(made,2);
 await projects.close();
});
