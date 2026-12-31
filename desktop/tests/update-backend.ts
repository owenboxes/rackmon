// Real project/goal APIs and host process runner; only model answers and the worker CLI are fakes.
import {RuntimeManager} from '../../backend/runtime.js';
import {createWorldServer} from '../../backend/server.js';
import {WorldStore} from '../../backend/store.js';
import {createProjectApi,projectData} from '../../backend/project-api.js';
import {createTeamApi} from '../../backend/team-api.js';
import {createGoalApi} from '../../backend/goal-api.js';
import {createHostRunner} from '../../backend/host-runner.js';
import type {Ask} from '../../backend/top-agent.js';
import {join} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
void(async()=>{
 const data=process.argv[2]!,repo=join(data,'f23-project');
 const runtime=new RuntimeManager({defaultCwd:repo,layoutFile:join(data,'workplace.json'),providers:[]});await runtime.initialize();
 if(!runtime.projectList().length)await runtime.addProject({name:'f23 project',rootCwd:repo});
 const project=runtime.projectList()[0]!,own=projectData(data,project.id);await mkdir(join(own,'org'),{recursive:true});
 await writeFile(join(own,'org','org.json'),JSON.stringify({version:1,tenants:[{id:'tenant:f23',name:'f23',topCoordinator:{id:'role:top',kind:'top',agent:'claude'},teams:[{id:'team:f23',name:'f23',owns:['src'],container:false,coordinator:{id:'role:lead',kind:'team-coordinator',agent:'claude'},members:[{id:'role:worker',kind:'worker',agent:'claude'}]}]}]}));
 const ask:Ask=async(_who,_prompt,schema)=>({ok:true,value:'tasks' in (schema as {properties:object}).properties?{summary:'f23',coverage:[{request:'f23',tasks:['task:f23']}],tasks:[{id:'task:f23',team:'team:f23',title:'f23',risk:'low',difficulty:'low',owns:['src/f23.txt'],after:[],agents:[{role:'role:lead',prompt:'f23'},{role:'role:worker',prompt:'f23'}]}]}:{summary:'f23'}});
 const projects=createProjectApi(runtime,data,options=>createTeamApi({...options,
  goals:deps=>createGoalApi({...deps,ask}),host:createHostRunner({data:join(options.data!,'teams'),folder:task=>{if(!task.folder)throw Error('missing folder');return task.folder;},ask,
   providers:async()=>[{id:'claude-code',name:'f23',file:process.execPath,args:[]}],spawn:((_file:string,_args:string[],options:object)=>spawn(process.execPath,['-e',"const fs=require('fs'),p=require('path');process.stdin.resume();const file=p.join(process.argv[1],'heartbeat.json');setInterval(()=>fs.writeFileSync(file,JSON.stringify({pid:process.pid,tick:Date.now()})),100);",data],options)) as typeof spawn})}));
 const server=createWorldServer({store:new WorldStore(),runtime,projects});await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
 const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;
 const {token}=await fetch(origin+'/api/bootstrap',{headers:{Origin:origin}}).then(r=>r.json()) as {token:string};
 const call=async(method:string,path:string,body?:unknown)=>{
  const res=await fetch(origin+path,{method,headers:{Origin:origin,'Content-Type':'application/json','x-agent-world-token':token},...(body?{body:JSON.stringify(body)}:{})});if(!res.ok)throw Error('f23 backend request failed '+res.status);return res.json();
 };
 let closing=false;
 async function status(){if(closing)return;const goals=await call('GET','/api/projects/'+encodeURIComponent(project.id)+'/goals') as {goals:{id:string;status:string}[]};const beat=await readFile(join(data,'heartbeat.json'),'utf8').then(JSON.parse,()=>({}));process.stdout.write(JSON.stringify({type:'status',count:projects.activityCount(),projects:runtime.projectList().length,goals:goals.goals.map(g=>({id:g.id,status:g.status})),...beat})+'\n');}
 const poll=setInterval(()=>{void status().catch(()=>{});},200);
 createInterface({input:process.stdin}).on('line',line=>{void(async()=>{
  if(line==='start'){await call('POST','/api/projects/'+encodeURIComponent(project.id)+'/goals',{tenant:'tenant:f23',text:'f23'});await status();}
  if(line==='status')await status();
  if(line==='quit'){closing=true;clearInterval(poll);await projects.close();runtime.close();await runtime.cleanup();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));process.exit(0);}
 })().catch(()=>{process.stdout.write('{"type":"failed"}\n');});});
 await status();
})().catch(()=>process.exit(1));
