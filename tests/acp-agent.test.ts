import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,writeFile,mkdir,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {AcpClient,permittedPath} from '../backend/acp-agent.js';
import {validateModelId} from '../shared/model-settings.mjs';
import {createHostRunner,acquireLocalTurn,type HostTask} from '../backend/host-runner.js';
import {allowed,validateOrg} from '../shared/org.mjs';
import {agentEnvironment,findAgent,listAgents,ACP_AGENTS} from '../backend/agents.js';
test('Copilot hides shell tools and denies shell as a second boundary',()=>{const args:readonly string[]=ACP_AGENTS.copilot.args;assert.ok(args.includes('--excluded-tools'));for(const name of ['shell','bash','powershell'])assert.ok(args.includes(name));assert.ok(args.includes('--deny-tool'));});
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
for(const [label,args,expected] of [['name',['tool-name=lsp'],'lsp'],['title only',['tool-title=doom_loop'],'doom_loop'],['name before a title with content',['tool-name=todowrite','tool-title=SYNTHETIC_CONTENT'],'todowrite'],['content as a title',['tool-title=cat SYNTHETIC_CONTENT'],null],['unlisted name',['tool-name=SYNTHETIC_CONTENT'],null]] as const)
 test('unknown permission diagnostics keep only a listed tool name: '+label,async()=>{const events:any[]=[];const child=spawn(process.execPath,[resolve('tests/fakes/acp.mjs'),'permission','continue','unknown',...args],{stdio:'pipe'}),c=new AcpClient(child,{folder:process.cwd(),owns:[],event:e=>events.push(e)});try{await c.initialize();await c.session();await assert.rejects(c.prompt('test'));const event=events.find(e=>e.type==='permission');assert.equal(event.name,expected);assert.equal(event.allowed,false);assert.doesNotMatch(JSON.stringify(events),/SYNTHETIC_CONTENT/);}finally{c.dispose();child.kill();}});
test('checks are disclosed as not run even without any shell request',async()=>{const child=spawn(process.execPath,[resolve('tests/fakes/acp.mjs')],{stdio:'pipe'}),c=new AcpClient(child,{folder:process.cwd(),owns:[]});try{await c.initialize();await c.session();assert.match((await c.prompt('test')).answer,/명령을 실행할 수 없어 에이전트의 검사를 실행하지 않았습니다\.$/);}finally{c.dispose();child.kill();}});
for(const plain of [false,true])test('local model service errors retain numeric memory guidance '+plain,async()=>{const dir=await mkdtemp(join(tmpdir(),'acp-model-error-'));try{const runner=createHostRunner({data:dir,folder:dir,prepareLocal:async()=>{const message='메모리가 약 1.4GB 부족합니다';throw plain?{message,code:'NO_SPACE',status:409}:Object.assign(Error(message),{code:'NO_SPACE',status:409});}});const result=await runner.run({id:'memory',tenant:'fixture',team:'fixture',base:'a'.repeat(40),owns:[],check:[],requiresChanges:false,agents:[{role:'worker',cli:'opencode',model:'ornith-1.5:9b',prompt:'test'}]});assert.equal(result.reason,'메모리가 약 1.4GB 부족합니다');}finally{await rm(dir,{recursive:true,force:true});}});
for(const [name,raw] of Object.entries({absolute:{pattern:'/outside'},drive:{include:'C:outside'},parent:{pattern:'**/../outside'},windowsParent:{include:'x\\..\\outside'},nullInput:null,unknown:{pattern:'sample',follow:true},nullPath:{path:null}}))test('root search rejects unsafe or unclear input '+name,async()=>{const child=spawn(process.execPath,[resolve('tests/fakes/acp.mjs'),'permission','continue','search','no-location','raw='+JSON.stringify(raw),'expect-deny'],{stdio:'pipe'}),c=new AcpClient(child,{folder:process.cwd(),owns:[]});try{await c.initialize();await c.session();await c.prompt('test');}finally{c.dispose();child.kill();}});
for(const raw of [{path:'../outside'},{path:null},null])test('search validates input even when locations are present '+JSON.stringify(raw),async()=>{const child=spawn(process.execPath,[resolve('tests/fakes/acp.mjs'),'permission','continue','search','raw='+JSON.stringify(raw)],{stdio:'pipe'}),c=new AcpClient(child,{folder:process.cwd(),owns:[]});try{await c.initialize();await c.session();await assert.rejects(c.prompt('test'));}finally{c.dispose();child.kill();}});
test('agents discovery error is an HTTP failure, never an unhandled rejection',async()=>{
 // Only Windows reads a folder while it looks for the programs, so a search that fails is put in.
 const server=createWorldServer({store:new WorldStore(),agents:()=>listAgents(()=>{throw Error('discovery failed');})});
 try{await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const address=server.address() as {port:number};const response=await fetch('http://127.0.0.1:'+address.port+'/api/agents',{signal:AbortSignal.timeout(3000)});assert.equal(response.status,500);
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});
test('Windows discovery fails on a package folder that is not a folder, and other systems do not read it',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'acp-route-'));
 try{await mkdir(join(dir,'Microsoft','WinGet'),{recursive:true});await writeFile(join(dir,'Microsoft','WinGet','Packages'),'not a folder');
  assert.throws(()=>findAgent('opencode','win32',{LOCALAPPDATA:dir},dir),{code:'ENOTDIR'});
  assert.equal(findAgent('opencode','darwin',{LOCALAPPDATA:dir,PATH:''},dir,{exists:()=>false,real:file=>file}),null);
 }finally{await rm(dir,{recursive:true,force:true});}
});
for(const mode of ['shell','terminal','search','search-no-location','search-root','search-input','search-file','search-protected','outside','unknown','replay'])test('review regression '+mode,async()=>{
 const dir=await mkdtemp(join(tmpdir(),'acp-review-'));await writeFile(join(dir,'note.txt'),'sample');
 if(mode==='search-protected')await writeFile(join(dir,'.env'),'SYNTHETIC_SECRET');
 const args=mode==='replay'?['replay']:['permission','continue',...mode==='shell'?['long','expect-deny']:mode==='search'?['search','expect-allow']:mode==='search-protected'?['search','expect-allow']:mode==='search-root'?['search','no-location','raw={"pattern":"sample"}','expect-allow']:mode==='search-input'?['search','no-location','input','expect-allow']:mode==='search-no-location'?['search','no-location','expect-deny']:mode==='search-file'?['search','file','expect-allow']:[mode,'expect-deny']];
 const child=spawn(process.execPath,[resolve('tests/fakes/acp.mjs'),...args],{cwd:dir,stdio:'pipe'}),c=new AcpClient(child,{folder:dir,owns:['note.txt'],timeout:3000});
 try{await c.initialize();await c.session(mode==='replay'?'fake':undefined);await c.localModel('ornith-1.5:9b');
  if(mode==='outside'||mode==='unknown')await assert.rejects(c.prompt('test'));
  else{const result=await c.prompt('test');if(mode==='shell'||mode==='terminal'){assert.match(result.answer,/명령 요청 1회.*검사를 실행하지 않았습니다\.$/);assert.ok(result.answer.length<=32768);assert.match((await c.prompt('again')).answer,/명령 요청 1회/);}if(mode==='replay'){assert.ok(result.answer.startsWith('완료\n'));assert.equal(result.usage.input,null);}}
 }finally{c.dispose();if(child.exitCode===null){const closed=new Promise<void>(r=>child.once('close',()=>r()));child.kill();await closed;}await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});}
});
test('OpenCode has private settings and fixed local provider',async()=>{const dir=await mkdtemp(join(tmpdir(),'acp-env-'));try{const env=agentEnvironment('opencode',dir,{name:'ornith-1.5:9b',context:32768});for(const key of ['XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CACHE_HOME','OPENCODE_DB'])assert.ok(env[key]?.startsWith(dir));const config=JSON.parse(env.OPENCODE_CONFIG_CONTENT!);assert.equal(config.autoupdate,false);assert.equal(config.provider.ollama.options.baseURL,'http://127.0.0.1:11434/v1');assert.deepEqual(config.enabled_providers,['ollama']);assert.equal(config.permission.bash,'deny');assert.equal(config.permission.read,'ask');assert.equal(config.permission.edit,'ask');assert.equal(config.permission.external_directory,'ask');assert.equal(config.permission.webfetch,'deny');for(const action of ['glob','grep','list'])assert.equal(config.permission[action],'ask');for(const action of ['skill','subagent','question','opencode_*','automation_*'])assert.equal(config.permission[action],'deny');assert.equal(Object.keys(config.permission)[0],'*','specific rules follow the default so they win');assert.deepEqual(Object.entries(config.permission).filter(([,v])=>v==='allow'),[]);}finally{await rm(dir,{recursive:true,force:true});}});
test('one local turn at a time and a waiter can stop',async()=>{const signal=new AbortController();const release=await acquireLocalTurn(signal.signal);const waiting=new AbortController();const pending=acquireLocalTurn(waiting.signal);waiting.abort();await assert.rejects(pending);release();const next=await acquireLocalTurn(signal.signal);next();});
test('ACP agents are workers only and never fallbacks or container members',()=>{for(const agent of ['opencode','copilot']){for(const kind of ['top','advisor','team-coordinator'])assert.equal(allowed(kind,agent).ok,false);assert.equal(allowed('worker',agent).ok,true);
 const org={version:1,tenants:[{id:'tenant:one',name:'one',topCoordinator:{id:'role:top',kind:'top',agent:'claude'},teams:[{id:'team:one',name:'one',container:false,owns:['src'],members:[{id:'role:worker',kind:'worker',agent}]}]}]};assert.equal(validateOrg(org).ok,true);org.tenants[0].teams[0].container=true;assert.equal(validateOrg(org).ok,false);
}});
for(const mode of ['local','wrong','drift','cancelled','permission'])test('ACP model barrier and completion '+mode,async()=>{
 const child=spawn(process.execPath,[resolve('tests/fakes/acp.mjs'),mode],{stdio:'pipe'});
 const c=new AcpClient(child,{folder:process.cwd(),owns:[]});
 try{await c.initialize();await c.session();
  if(mode==='wrong')await assert.rejects(c.localModel('ornith-1.5:9b'));
  else{await c.localModel('ornith-1.5:9b');if(mode==='drift'||mode==='cancelled'||mode==='permission')await assert.rejects(c.prompt('작업'));else assert.ok((await c.prompt('작업')).answer.startsWith('완료\n'));}
 }finally{c.dispose();child.kill();}
});
test('local names and cloud rejection',()=>{assert.equal(validateModelId('opencode','ornith-1.5:9b').ok,true);assert.equal(validateModelId('opencode','qwen:cloud').ok,false);});
test('links outside the task are refused',async t=>{const dir=await mkdtemp(join(tmpdir(),'acp-link-'));try{await mkdir(join(dir,'repo'));await mkdir(join(dir,'out'));try{await symlink(join(dir,'out'),join(dir,'repo','link'),process.platform==='win32'?'junction':'dir');}catch{t.skip('link creation unavailable');return;}assert.equal(await permittedPath(join(dir,'repo'),['link'],join(dir,'repo','link','new'),true),false);}finally{await rm(dir,{recursive:true,force:true});}});
test('resolved paths stay inside task and ownership',async()=>{const dir=await mkdtemp(join(tmpdir(),'acp-path-'));try{await mkdir(join(dir,'repo'));await writeFile(join(dir,'repo','a'),'a');assert.equal(await permittedPath(join(dir,'repo'),['a'],join(dir,'repo','a'),true),true);assert.equal(await permittedPath(join(dir,'repo'),['a'],join(dir,'out'),false),false);assert.equal(await permittedPath(join(dir,'repo'),['b'],join(dir,'repo','a'),true),false);}finally{await rm(dir,{recursive:true,force:true});}});
for(const cli of ['opencode','copilot'] as const)test('host ACP run record and resume '+cli,async()=>{
 const dir=await mkdtemp(join(tmpdir(),'acp-host-'));const runner=createHostRunner({data:join(dir,'data'),folder:dir,prepareLocal:async()=>({name:'ornith-1.5:9b',context:32768}),acpProgram:()=>({file:process.execPath,args:[resolve('tests/fakes/acp.mjs'),cli==='opencode'?'local':'copilot','host']})});
 const task:HostTask={id:'acp',tenant:'fixture',team:'fixture',base:'a'.repeat(40),owns:[],requiresChanges:false,check:[],agents:[{role:'writer',cli,model:cli==='opencode'?'ornith-1.5:9b':'cli',prompt:'test'}]};
 try{const result=await runner.run(task);assert.equal(result.status,'pass',result.reason??'');assert.equal(result.usage.usd,cli==='opencode'?0:null);assert.equal(result.usage.tokens,12);assert.equal((await runner.run(task,true)).status,'pass');}finally{await runner.stop(task.id).catch(()=>{});await rm(dir,{recursive:true,force:true});}
});
test('the Copilot version check may not update Copilot',async()=>{
 const seen:Record<string,string|undefined>={},inherited=process.env.COPILOT_AUTO_UPDATE;delete process.env.COPILOT_AUTO_UPDATE;
 try{await listAgents(id=>({file:id,args:id==='copilot'?['npm-loader.js','--acp']:['acp']}),async(file,_args,options)=>{seen[file]=options.env.COPILOT_AUTO_UPDATE;return {stdout:'1.0.0'};});
  assert.deepEqual(seen,{opencode:undefined,copilot:'false'});
 }finally{if(inherited!==undefined)process.env.COPILOT_AUTO_UPDATE=inherited;}
});
