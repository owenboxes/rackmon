import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,readdir,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RuntimeManager} from '../backend/runtime.js';
import {suggestCheck,initProjectGit} from '../backend/project-store.js';
import {idleChatSeat} from '../backend/runtime.js';
import {EventEmitter} from 'node:events';

test('seat reuse chooses the longest idle personal chat and refuses busy or header desks',()=>{
 const rows=[{id:'busy',deskId:0,kind:'chat',state:'running',activity:'busy',createdAt:'2020-01-01'},
 {id:'header',deskId:1,kind:'chat',state:'running',activity:'idle',createdAt:'2020-01-01'},
 {id:'new',deskId:2,kind:'chat',state:'running',activity:'idle',activityAt:'2024-01-01',createdAt:'2020-01-01'},
 {id:'old',deskId:3,kind:'chat',state:'running',activity:'idle',activityAt:'2023-01-01',createdAt:'2020-01-01'}];
 assert.equal(idleChatSeat(rows,[1]),'old');assert.equal(idleChatSeat(rows.slice(0,2),[1]),undefined);
});
test('a thirteenth chat prepares the oldest idle personal seat, keeps busy seats and replays the key',async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'aw-chat-seat-')));
 const runtime=new RuntimeManager({layoutFile:join(dir,'layout.json'),defaultCwd:dir,providers:[{id:'codex',name:'Codex',file:process.execPath,args:[]}],usageLimits:{spawn:()=>{throw Error('fake limits');}},onboarding:{gate:false}});
 try{
  await runtime.initialize();const state=runtime as any,stopped:number[]=[];
  for(const desk of state.desks){
   const id='12345678-1234-4234-8234-'+String(desk.id).padStart(12,'0');Object.assign(desk,{provider:'codex',projectCwd:dir,terminalId:id});if(desk.id===0)desk.header=true;
   const info={id,deskId:desk.id,kind:'chat',state:'running',activity:desk.id===0||desk.id===3?'idle':'busy',activityAt:'2020-01-01',createdAt:'2020-01-01',provider:'codex',cwd:dir};
   const events=new EventEmitter(),chat={exitedState:false,snapshot:()=>({state:info.activity}),stop(){stopped.push(desk.id);chat.exitedState=true;info.state='exited';events.emit('exit',null);}};
   state.entries.set(id,{info,events,deskChat:chat,pty:{kill(){}},output:''});
  }
  const desk=state.desks[11],input={deskId:11,provider:'codex',cwd:'',key:'seat-reuse-key-0001',expected:{provider:'codex',cwd:dir,projectId:null,terminalId:desk.terminalId,runId:null}};
  const prepared=await runtime.prepareDeskChat(input);assert.equal(prepared.deskId,3);assert.deepEqual(stopped,[3]);
  assert.deepEqual(await runtime.prepareDeskChat(input),prepared);assert.equal(prepared.snapshot.desks[3].projectCwd,dir);
 }finally{runtime.close();await runtime.cleanup();await rm(dir,{recursive:true,force:true});}
});

test('old layouts load and project settings survive without writing into repos',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-project-'));let runtime:RuntimeManager|undefined;
 try{
  const repo=join(dir,'repo'),layoutFile=join(dir,'app','layout.json');await mkdir(repo);await mkdir(join(dir,'app'));
  const id='12345678-1234-4234-8234-123456789abc';
  await writeFile(layoutFile,JSON.stringify({version:2,projects:[{id,name:'old',rootCwd:repo}],desks:[]}));
  runtime=new RuntimeManager({layoutFile,providers:[],onboarding:{gate:false}});await runtime.initialize();
  assert.equal(runtime.projectList()[0].instructions,'');await runtime.patchProject(id,{instructions:'지침',pinned:true,check:['npm','test']});runtime.close();await runtime.cleanup();
  runtime=new RuntimeManager({layoutFile,providers:[],onboarding:{gate:false}});await runtime.initialize();
  assert.equal(runtime.projectList()[0].instructions,'지침');assert.deepEqual(await readdir(repo),[]);
 }finally{runtime?.close();await runtime?.cleanup();await rm(dir,{recursive:true,force:true});}
});
test('check suggestions are read only and git refuses secrets and enclosing repos',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-project-'));
 try{await writeFile(join(dir,'package.json'),JSON.stringify({scripts:{test:'node --test'}}));assert.deepEqual(await suggestCheck(dir),['npm','test']);
  await writeFile(join(dir,'.env.local'),'example');await assert.rejects(initProjectGit(dir),/\.env.local/);
  assert.equal((await readdir(dir)).includes('.git'),false);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('explicit git init makes the first commit and refuses existing and nested repositories',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-project-git-'));
 try{
  await writeFile(join(dir,'hello.txt'),'hello');await initProjectGit(dir);
  await assert.rejects(initProjectGit(dir),error=>(error as {code:string}).code==='GIT_READY');
  await mkdir(join(dir,'nested'));await assert.rejects(initProjectGit(join(dir,'nested')),error=>(error as {code:string}).code==='GIT_READY');
 }finally{await rm(dir,{recursive:true,force:true});}
});
