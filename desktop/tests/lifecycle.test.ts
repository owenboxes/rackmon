import {test,before,after} from 'node:test';
import {strict as assert} from 'node:assert';
import {spawn,execFileSync,type ChildProcess} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,readdir,access,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,delimiter} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {_electron} from 'playwright-core';
import {readyMessage} from '../policy.js';
import {copyApp,isolatedEnv,inside,root} from './packaged.js';
import {PRODUCT} from '../product.js';
let runtime='',exe='',removeApp=async()=>{};
// The user's real Start Menu: a test copy must neither add a shortcut there nor repoint one. The last test compares.
const programs=join(process.env.APPDATA??'','Microsoft','Windows','Start Menu','Programs');
const shortcuts=async()=>Promise.all((await readdir(programs).catch(()=>[] as string[])).filter(name=>name.endsWith('.lnk')&&!/^AgentWorldF23[0-9]+\.lnk$/.test(name)).sort()
 .map(async name=>{const {size,mtimeMs}=await stat(join(programs,name));return `${name} ${size} ${mtimeMs}`;}));
let shortcutsBefore:string[]=[];
before(async()=>{shortcutsBefore=await shortcuts();({runtime,exe,remove:removeApp}=await copyApp());},{timeout:180000});
after(()=>removeApp());
const environment=(dir:string):Record<string,string>=>{
 execFileSync('C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe',['/nologo','/target:exe','/out:'+join(dir,'sbx.exe'),resolve('tests/fake-sbx.cs')],{stdio:'pipe'});
 return isolatedEnv(dir);
};
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
async function gone(pid:number){for(let i=0;i<100&&alive(pid);i++)await delay(50);assert.equal(alive(pid),false,'owned process must exit');}
function nextLine(child:ChildProcess,match:(line:string)=>boolean){return new Promise<string>((accept,reject)=>{const timer=setTimeout(()=>{reject(Error('readiness timeout'));},15000);const lines=createInterface({input:child.stdout!});lines.on('line',line=>{if(match(line)){clearTimeout(timer);lines.close();accept(line);}});child.once('exit',()=>{clearTimeout(timer);reject(Error('exited before readiness'));});});}
test('stand-in shared daemon outside job survives quit and app crash',{skip:process.platform!=='win32',timeout:20000},async()=>{
 const daemon=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
 try{for(const mode of ['quit','crash']){
  const parent=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  const guard=spawn(join(runtime,'job-guard.exe'),[String(parent.pid),process.execPath,'-e',"console.log(process.pid);process.stdin.on('data',()=>process.exit());setInterval(()=>{},1000)"],{stdio:'pipe',env:isolatedEnv(tmpdir())});guard.stderr.resume();
  try{const pid=Number(await nextLine(guard,line=>/^\d+$/.test(line)));const exit=once(guard,'exit');if(mode==='quit')guard.stdin.end('quit\n');else parent.kill();await exit;await gone(pid);assert.equal(alive(daemon.pid!),true);}
  finally{guard.kill();parent.kill();}
 }}finally{const exit=once(daemon,'exit');daemon.kill();await exit;}
});
test('Windows job contains descendants on quit, backend crash and parent crash',{skip:process.platform!=='win32',timeout:40000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-job-'));
 try{
  const script=join(dir,'fixture.cjs');
  await writeFile(script,"const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});const pty=require(require('node:path').join(process.argv[2],'node_modules/node-pty'));const p=pty.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:process.cwd(),env:process.env,useConpty:true});console.log(JSON.stringify({pid:process.pid,child:c.pid,pty:p.pid}));process.stdin.on('data',()=>process.exit(0));setInterval(()=>{},1000);");
  for(const mode of ['quit','backend','parent']){
   const parent=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
   const guard=spawn(join(runtime,'job-guard.exe'),[String(parent.pid),join(runtime,'node.exe'),script,runtime],{cwd:dir,stdio:'pipe',env:isolatedEnv(dir)});guard.stderr.resume();
   try{const row=JSON.parse(await nextLine(guard,line=>line.startsWith('{')));assert.ok(alive(row.pid)&&alive(row.child)&&alive(row.pty));const exit=once(guard,'exit');if(mode==='quit')guard.stdin.end('quit\n');else if(mode==='backend')process.kill(row.pid);else parent.kill();await exit;await gone(row.pid);await gone(row.child);await gone(row.pty);}finally{guard.kill();parent.kill();}
  }
 }finally{await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('real backend readiness and clean shutdown without exposing bootstrap token',{skip:process.platform!=='win32',timeout:30000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-backend-'));
 const guard=spawn(join(runtime,'job-guard.exe'),[String(process.pid),join(runtime,'node.exe'),join(runtime,'desktop/backend.mjs'),dir,runtime],{cwd:dir,stdio:'pipe',env:isolatedEnv(dir)});guard.stderr.resume();
 try{const url=readyMessage(await nextLine(guard,line=>readyMessage(line)!==null))!;assert.equal((await fetch(url)).status,200);assert.equal((await fetch(url+'/api/bootstrap',{headers:{Origin:'https://example.com'}})).status,403);const exit=once(guard,'exit');guard.stdin.end('quit\n');await exit;await assert.rejects(fetch(url));}finally{guard.kill();await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('unpacked host service starts despite fake prewarm and owned-sandbox cleanup failures',{skip:process.platform!=='win32',timeout:30000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-sbx-offline-'));let electron:Awaited<ReturnType<typeof _electron.launch>>|undefined;
 try{
  const env=environment(dir),name='aw-'+'e'.repeat(32),boxes=join(dir,'agent-world','sandboxes');await mkdir(boxes,{recursive:true});await writeFile(join(boxes,name),name);await writeFile(join(dir,'sbx-unavailable'),'1');
  electron=await _electron.launch({executablePath:exe,env,cwd:dir});const page=await electron.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//);assert.equal((await fetch(page.url())).status,200);
  await electron.evaluate(({Tray})=>{const state=globalThis as typeof globalThis&{trayLabels:string[]};const original=Tray.prototype.setContextMenu;Tray.prototype.setContextMenu=function(menu){state.trayLabels=menu?.items.map(item=>item.label)??[];return original.call(this,menu);};});
  await page.waitForTimeout(1500);
  assert.equal(await electron.evaluate(()=>(globalThis as typeof globalThis&{trayLabels:string[]}).trayLabels.some(label=>label.includes('샌드박스 정리를 마치지 못했어요'))),true);
  assert.equal(await readFile(join(boxes,name),'utf8'),name);
  await electron.evaluate(({dialog,app})=>{dialog.showMessageBox=async()=>{throw Error('idle host must not ask');};app.quit();}).catch(()=>{});
 }finally{await electron?.close().catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('unpacked Electron readiness, isolation, blocked navigation, second instance, backend crash',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-window-'));let electron:Awaited<ReturnType<typeof _electron.launch>>|undefined;
 try{
  const start=performance.now();
  const env=environment(dir);
  electron=await _electron.launch({executablePath:exe,env,cwd:dir,timeout:20000});
  const page=await electron.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//,{timeout:30000});
  const ms=Math.round(performance.now()-start);
  assert.equal(await page.evaluate(()=>typeof (globalThis as {require?:unknown}).require),'undefined');
  // Windows titles a message box without its own title (the quit question) with the app's name.
  assert.equal(await electron.evaluate(({app})=>app.getName()),PRODUCT);
  const secure=await electron.evaluate(({BrowserWindow})=>{const web=BrowserWindow.getAllWindows()[0].webContents as unknown as {getLastWebPreferences():{sandbox:boolean;contextIsolation:boolean;nodeIntegration:boolean}};const p=web.getLastWebPreferences();return {sandbox:p.sandbox,contextIsolation:p.contextIsolation,nodeIntegration:p.nodeIntegration};});
  assert.deepEqual(secure,{sandbox:true,contextIsolation:true,nodeIntegration:false});
  const before=page.url();await page.evaluate(()=>{location.href='http://example.com';});await delay(300);assert.equal(page.url(),before);
  const second=spawn(exe,[],{env,cwd:dir,stdio:'ignore'});await once(second,'exit');assert.equal(await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length),1);
  await delay(2000);
  const metrics=await electron.evaluate(({app})=>app.getAppMetrics().map(m=>({type:m.type,workingSetKB:m.memory.workingSetSize})));
  const pid=await electron.evaluate(()=>process.pid);
  const rows=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-Command','Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize | ConvertTo-Json -Compress'],{encoding:'utf8'})) as {ProcessId:number;ParentProcessId:number;Name:string;WorkingSetSize:number}[];
  const owned=new Set([pid]);let changed=true;while(changed){changed=false;for(const row of rows)if(owned.has(row.ParentProcessId)&&!owned.has(row.ProcessId)){owned.add(row.ProcessId);changed=true;}}
  console.log(JSON.stringify({measurement:'Electron unpacked',readyMs:ms,metrics,treeWorkingSetBytes:rows.filter(r=>owned.has(r.ProcessId)).reduce((s,r)=>s+Number(r.WorkingSetSize),0)}));
  const guard=rows.find(r=>r.ParentProcessId===pid&&r.Name==='job-guard.exe');assert.ok(guard);
  const backend=rows.find(r=>r.ParentProcessId===guard.ProcessId&&r.Name==='node.exe');assert.ok(backend);
  await electron.evaluate(({BrowserWindow,Tray})=>{const state=globalThis as typeof globalThis&{failureNotices:number};state.failureNotices=0;Tray.prototype.displayBalloon=function(options){if(options.title==='작업이 멈췄어요')state.failureNotices++;};BrowserWindow.getAllWindows()[0].close();});
  process.kill(backend.ProcessId);
  await page.getByRole('heading',{name:'실행 오류',exact:true}).waitFor();assert.match(await page.textContent('body')??'',/local service/);
  assert.equal(await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isVisible()),false);
  assert.equal(await electron.evaluate(()=>(globalThis as typeof globalThis&{failureNotices:number}).failureNotices),1);
  await gone(guard.ProcessId);
  await electron.evaluate(({app})=>app.exit());await gone(pid);
 }finally{if(electron)await electron.close().catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('the page gets only frozen narrow functions, and the folder dialog belongs to the window',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-pick-'));let electron:Awaited<ReturnType<typeof _electron.launch>>|undefined;
 type Page={agentWorldDesktop:{pickFolder(options?:unknown):Promise<string|null>};ipcRenderer?:unknown;require?:unknown;localStorage:{setItem(key:string,value:string):void}};
 type Main=typeof globalThis&{dialogs:{child:boolean;options:{properties:string[];defaultPath?:string}}[];answer:{canceled:boolean;filePaths:string[]}};
 try{
  const picked=join(dir,'picked-shop');await mkdir(picked);
  electron=await _electron.launch({executablePath:exe,env:environment(dir),cwd:dir});
  const page=await electron.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//,{timeout:30000});await page.locator('nav.side').waitFor({timeout:30000});
  assert.deepEqual(await page.evaluate(()=>{const g=globalThis as unknown as Page;return {keys:Reflect.ownKeys(g.agentWorldDesktop),frozen:Object.isFrozen(g.agentWorldDesktop),ipc:typeof g.ipcRenderer,require:typeof g.require};}),
   {keys:['pickFolder','setTheme','updateState','checkUpdate','downloadUpdate','installUpdate'],frozen:true,ipc:'undefined',require:'undefined'});
  await electron.evaluate(({dialog,BrowserWindow})=>{const state=globalThis as Main;state.dialogs=[];dialog.showOpenDialog=(async(parent:unknown,options:Main['dialogs'][number]['options'])=>{state.dialogs.push({child:parent===BrowserWindow.getAllWindows()[0],options});return state.answer;}) as unknown as typeof dialog.showOpenDialog;});
  const answer=(canceled:boolean)=>electron!.evaluate((_electron,value)=>{(globalThis as Main).answer=value;},{canceled,filePaths:canceled?[]:[picked]});
  const dialogs=()=>electron!.evaluate(()=>(globalThis as Main).dialogs);

  // The button of the new project form, through the real preload and main process.
  await page.evaluate(()=>(globalThis as unknown as Page).localStorage.setItem('agent-world.lang','ko'));await page.reload();
  await page.getByRole('button',{name:'Work',exact:true}).click();await page.getByRole('button',{name:'+ 새 프로젝트'}).click();
  const form=page.getByRole('dialog'),folder=form.locator('.aw-path'),choose=form.getByRole('button',{name:'폴더 선택'});
  await answer(false);await choose.focus();await page.keyboard.press('Enter');
  await folder.getByText(picked).waitFor();
  assert.equal(await form.getByLabel('이름').inputValue(),'picked-shop');
  await answer(true);await choose.click();
  for(let i=0;i<100&&(await dialogs()).length<2;i++)await delay(50);
  assert.equal(await folder.textContent(),picked);

  const start=(value:unknown)=>page.evaluate(options=>(globalThis as unknown as Page).agentWorldDesktop.pickFolder(options),value);
  assert.equal(await start({start:join(dir,'missing')}),null);
  await assert.rejects(start({start:picked,properties:['openFile']}),/refused/);
  const shown=await dialogs();
  assert.deepEqual(shown.map(row=>row.child),[true,true,true]);
  assert.deepEqual(shown.map(row=>row.options.defaultPath),[undefined,picked,undefined]);
  for(const row of shown)assert.deepEqual(row.options.properties,['openDirectory','createDirectory']);
  await electron.evaluate(({app})=>app.quit()).catch(()=>{});
 }finally{await electron?.close().catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('window close hides, idle tray quit needs no question and preserves data',{skip:process.platform!=='win32',timeout:40000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-close-'));let electron:Awaited<ReturnType<typeof _electron.launch>>|undefined;
 try{
  electron=await _electron.launch({executablePath:exe,env:environment(dir),cwd:dir});
  const page=await electron.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//);const url=page.url(),pid=await electron.evaluate(()=>process.pid);
  const marker=join(dir,'agent-world','keep.txt');await writeFile(marker,'keep');
  await electron.evaluate(({dialog,BrowserWindow,Tray})=>{const state=globalThis as typeof globalThis&{closeNotices:number};state.closeNotices=0;Tray.prototype.displayBalloon=function(){state.closeNotices++;};dialog.showMessageBox=async()=>{throw Error('idle quit must not ask');};BrowserWindow.getAllWindows()[0].close();});
  await delay(100);assert.equal(page.isClosed(),false);assert.equal(await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isVisible()),false);assert.equal((await fetch(url)).status,200);
  const second=spawn(exe,[],{env:environment(dir),cwd:dir,stdio:'ignore'});await once(second,'exit');assert.equal(await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isVisible()),true);
  await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
  assert.equal(await electron.evaluate(()=>(globalThis as typeof globalThis&{closeNotices:number}).closeNotices),1);
  await electron.evaluate(({app})=>app.quit()).catch(()=>{});
  await gone(pid);await assert.rejects(fetch(url));assert.equal(await readFile(marker,'utf8'),'keep');
 }finally{await electron?.close().catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('a program set up while the app runs is found without opening it again, and its daemon outlives a killed app',{skip:process.platform!=='win32',timeout:90000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-setup-'));let electron:Awaited<ReturnType<typeof _electron.launch>>|undefined,daemon=0,pid=0;
 // LOCALAPPDATA is the temporary folder (isolatedEnv), so this is where the app looks for sbx after an installation.
 const bin=join(dir,'DockerSandboxes','bin');
 try{
  // The app refuses to change a PC under a test (NODE_TEST_CONTEXT). It is taken away for this one start: the PATH holds
  // Windows and the temporary folder only, so there is no winget, and nothing is asked before the stand-in is seen.
  const {NODE_TEST_CONTEXT:_,...env}=isolatedEnv(dir);
  electron=await _electron.launch({executablePath:exe,env,cwd:dir});
  const page=await electron.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//,{timeout:30000});
  pid=await electron.evaluate(()=>process.pid);
  await electron.evaluate(({Tray})=>{const state=globalThis as typeof globalThis&{trayLabels?:string[]};const original=Tray.prototype.setContextMenu;Tray.prototype.setContextMenu=function(menu){state.trayLabels=menu?.items.map(item=>item.label)??[];return original.call(this,menu);};});
  // "Installed" only now, after the window process and the service started.
  await mkdir(bin,{recursive:true});
  execFileSync('C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe',['/nologo','/target:exe','/out:'+join(bin,'sbx.exe'),resolve('tests/fake-setup-sbx.cs')],{stdio:'pipe'});
  const origin=new URL(page.url()).origin;
  const {token}=await (await fetch(origin+'/api/bootstrap',{headers:{Origin:origin}})).json() as {token:string};
  const headers={Origin:origin,'x-agent-world-token':token,'content-type':'application/json'};
  type View={job:unknown;programs:{id:string;state:string;problem:string|null}[]};
  const read=async()=>await (await fetch(origin+'/api/workplace/setup',{headers})).json() as View;
  // Found without opening the app again, and stopped: the one thing to do is to start it.
  assert.equal((await read()).programs.find(p=>p.id==='sandboxes')?.state,'off');
  const asked=await fetch(origin+'/api/workplace/setup',{method:'POST',headers,body:JSON.stringify({action:'prepare',target:'sandboxes',confirmed:true})});
  assert.equal(asked.status,200);
  let view=await asked.json() as View;
  for(let i=0;i<200&&view.job;i++){await delay(100);view=await read();}
  assert.deepEqual(view.programs.find(p=>p.id==='sandboxes'&&p.state==='ready')?.problem,null,JSON.stringify(view));
  daemon=Number(await readFile(join(bin,'daemon.pid'),'utf8'));assert.ok(alive(daemon),'the daemon runs');
  // The window process prepares sbx with its own PATH, and no longer says that it could not.
  const labels=()=>electron!.evaluate(()=>(globalThis as typeof globalThis&{trayLabels?:string[]}).trayLabels??null);
  const waiting=(rows:string[]|null)=>!rows||rows.some(label=>label.includes('샌드박스를 준비'));
  for(let i=0;i<100&&waiting(await labels());i++)await delay(100);
  assert.equal(waiting(await labels()),false,String(await labels()));
  // Ended by force, as from the task manager.
  process.kill(pid);await gone(pid);
  for(let i=0;i<100;i++){try{await fetch(origin);await delay(100);}catch{break;}}
  await assert.rejects(fetch(origin),'the service ended with the app');
  await delay(1000);assert.ok(alive(daemon),'the daemon goes on');
 }finally{
  if(daemon)try{process.kill(daemon);await gone(daemon);}catch{}
  await electron?.close().catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});
 }
});
test('explicit hidden start serves locally until reopened',{skip:process.platform!=='win32',timeout:30000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-hidden-'));let electron:Awaited<ReturnType<typeof _electron.launch>>|undefined;
 try{electron=await _electron.launch({executablePath:exe,args:['--hidden'],env:environment(dir),cwd:dir});const page=await electron.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//);
  assert.equal(await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isVisible()),false);assert.equal((await fetch(page.url())).status,200);
  const second=spawn(exe,[],{env:environment(dir),cwd:dir,stdio:'ignore'});await once(second,'exit');assert.equal(await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isVisible()),true);
  await electron.evaluate(({app})=>app.quit()).catch(()=>{});
 }finally{await electron?.close().catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('copied app reaches its first screen with a PATH that has no node',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-first-'));let electron:Awaited<ReturnType<typeof _electron.launch>>|undefined;
 try{
  const env=environment(dir);
  for(const folder of env.PATH.split(delimiter))await assert.rejects(access(join(folder,'node.exe')),'PATH must not offer node');
  electron=await _electron.launch({executablePath:exe,env,cwd:dir});
  const page=await electron.firstWindow();
  await page.locator('nav.side').waitFor({timeout:30000});await page.locator('textarea').first().waitFor();
  assert.match(page.url(),/^http:\/\/127\.0\.0\.1:\d+\//);
  await electron.evaluate(({app})=>app.quit()).catch(()=>{});
 }finally{await electron?.close().catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('every runtime module, ws and node-pty load from inside the copy',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-load-'));
 try{
  const modules:string[]=[];
  for(const folder of ['backend','shared','scripts','supervisor-poc'])for(const name of await readdir(join(runtime,folder),{recursive:true}))if(name.endsWith('.mjs'))modules.push(join(runtime,folder,name));
  const script=join(dir,'load.mjs');
  await writeFile(script,`import {createRequire} from 'node:module';import {pathToFileURL} from 'node:url';import {join} from 'node:path';
const [runtime,...modules]=process.argv.slice(2),require=createRequire(pathToFileURL(join(runtime,'backend/runtime.mjs')));
for(const file of modules)await import(pathToFileURL(file));
const resolved=['ws','node-pty'].map(name=>require.resolve(name)),ws=typeof require('ws').WebSocketServer,pty=require('node-pty');
const terminal=pty.spawn(process.execPath,['-e',"process.stdout.write('pty-ok')"],{cwd:process.cwd(),env:process.env,useConpty:true});
let output='';terminal.onData(data=>output+=data);
terminal.onExit(({exitCode})=>setTimeout(()=>{console.log(JSON.stringify({resolved,ws,exitCode,pty:output.includes('pty-ok')}));process.exit(0);},200));`);
  const out=execFileSync(join(runtime,'node.exe'),[script,runtime,...modules],{cwd:dir,env:isolatedEnv(dir),encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']});
  const row=JSON.parse(out.trim().split('\n').at(-1)!) as {resolved:string[];ws:string;exitCode:number;pty:boolean};
  for(const path of row.resolved)assert.ok(inside(runtime,path),'package must come from the copy');
  assert.deepEqual([row.ws,row.exitCode,row.pty],['function',0,true]);
  for(const name of ['ws','node-pty'])await access(join(runtime,'node_modules',name,'LICENSE'));
 }finally{await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('copied app carries the Linux tool sources used by a project without packages',{skip:process.platform!=='win32',timeout:30000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-tools-'));
 try{
  const {SandboxTools}=await import(pathToFileURL(join(runtime,'backend/sandbox-tools.mjs')).href) as typeof import('../../backend/sandbox-tools.js');
  // The box is reached only after both source files were read; no sandbox is started.
  const stop=async()=>{throw Error('샌드박스 대역');};
  await assert.rejects(new SandboxTools(join(dir,'cache'),{prepare:stop,exec:()=>{throw Error('unused');},execRoot:()=>{throw Error('unused');}}).prepare(runtime),/샌드박스 대역/);
  assert.equal(await readFile(join(runtime,'package-lock.json'),'utf8'),await readFile(join(root,'package-lock.json'),'utf8'));
  const [packed,source]=await Promise.all([runtime,root].map(async at=>JSON.parse(await readFile(join(at,'package.json'),'utf8'))));
  const {author,...expected}=source;assert.deepEqual(packed,expected);
 }finally{await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
test('the frame: its own title bar over a window that remembers its place and theme, and a failure page that can be moved',{skip:process.platform!=='win32',timeout:90000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-frame-'));let electron:Awaited<ReturnType<typeof _electron.launch>>|undefined;
 const launch=async()=>{electron=await _electron.launch({executablePath:exe,env:environment(dir),cwd:dir});const page=await electron.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//,{timeout:30000});await page.locator('nav.side').waitFor({state:'attached',timeout:30000});return page;};
 const quit=async()=>{const pid=await electron!.evaluate(()=>process.pid);await electron!.evaluate(({app})=>app.quit()).catch(()=>{});await gone(pid);await electron!.close().catch(()=>{});};
 const windowState=()=>electron!.evaluate(({BrowserWindow,nativeTheme})=>{const w=BrowserWindow.getAllWindows()[0];return {bounds:w.getNormalBounds(),maximized:w.isMaximized(),minimum:w.getMinimumSize(),theme:nativeTheme.themeSource,background:w.getBackgroundColor().toLowerCase()};});
 try{
  let page=await launch();
  // The tray's picture is read from inside the packaged archive: an empty one would leave no way to quit.
  assert.equal(await electron!.evaluate(({app,nativeImage})=>nativeImage.createFromPath(app.getAppPath()+'/assets/icon.ico').isEmpty()),false);
  // The page sees where Windows draws its buttons, and our bar leaves that room.
  const bar=await page.evaluate("(()=>{const o=navigator.windowControlsOverlay,h=document.querySelector('.aw-title');return {overlay:o.visible,height:h.getBoundingClientRect().height,room:parseFloat(getComputedStyle(h).paddingRight),drag:getComputedStyle(h).webkitAppRegion,button:getComputedStyle(h.querySelector('button')).webkitAppRegion};})()") as {overlay:boolean;height:number;room:number;drag:string;button:string};
  assert.deepEqual([bar.overlay,bar.height,bar.drag,bar.button],[true,40,'drag','no-drag']);assert.ok(bar.room>100,String(bar.room));
  assert.deepEqual((await windowState()).minimum,[720,540]);
  await electron!.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setBounds({x:60,y:40,width:1000,height:640}));
  await page.getByRole('button',{name:'설정',exact:true}).or(page.getByRole('button',{name:'Settings',exact:true})).click();
  await page.locator('.pick select').nth(1).selectOption('light');
  await page.getByRole('button',{name:'목록 접기'}).or(page.getByRole('button',{name:'Hide list'})).click();
  await delay(800);
  const before=await windowState();assert.equal(before.theme,'light');assert.equal(before.background,'#eff1f1');
  const port=new URL(page.url()).port;
  await quit();

  page=await launch();
  const after=await windowState();
  assert.deepEqual(after.bounds,before.bounds);assert.deepEqual([after.theme,after.background,after.maximized],['light','#eff1f1',false]);
  assert.equal(new URL(page.url()).port,port);
  await page.getByRole('button',{name:'목록 펼치기'}).or(page.getByRole('button',{name:'Show list'})).waitFor();
  await electron!.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].maximize());await delay(800);
  await quit();

  page=await launch();
  assert.equal((await windowState()).maximized,true);
  const pid=await electron!.evaluate(()=>process.pid);
  const rows=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-Command','Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'],{encoding:'utf8'})) as {ProcessId:number;ParentProcessId:number;Name:string}[];
  const guard=rows.find(r=>r.ParentProcessId===pid&&r.Name==='job-guard.exe')!,backend=rows.find(r=>r.ParentProcessId===guard.ProcessId&&r.Name==='node.exe')!;
  process.kill(backend.ProcessId);
  await page.getByRole('heading',{name:'실행 오류',exact:true}).waitFor();
  assert.equal(await page.evaluate("getComputedStyle(document.querySelector('header')).webkitAppRegion"),'drag');
  await electron!.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());await delay(200);
  assert.equal(await electron!.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isVisible()),false,'the failure page still closes');
  await electron!.evaluate(({app})=>app.exit());await gone(pid);
 }finally{if(electron)await electron.close().catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
// A slow npm Codex in the temporary APPDATA. Every user folder is temporary and PATH holds only Windows, so no CLI of
// this PC is found.
const slowCodex=`const fs=require('fs'),path=require('path'),at=name=>path.join(__dirname,name);
if(process.argv[2]==='--version')console.log('codex-cli '+(fs.existsSync(at('done'))?'999.0.1':'999.0.0'));
else if(process.argv[2]==='update'){fs.appendFileSync(at('log'),'start '+process.pid+'\\n');
 const wait=setInterval(()=>{if(fs.existsSync(at('go'))){clearInterval(wait);fs.writeFileSync(at('done'),'');fs.appendFileSync(at('log'),'end\\n');process.exit(0);}},100);}`;
test('quitting while a CLI is updated waits for it and then quits by itself',{skip:process.platform!=='win32',timeout:150000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-quit-update-'));let electron:Awaited<ReturnType<typeof _electron.launch>>|undefined,updater=0;
 type Main=typeof globalThis&{asked:string[]};
 try{
  const bin=join(dir,'npm','node_modules','@openai','codex','bin');await mkdir(bin,{recursive:true});await writeFile(join(bin,'codex.js'),slowCodex);
  const env={...environment(dir),USERPROFILE:dir,HOME:dir};delete (env as Record<string,string>).NODE_TEST_CONTEXT;
  electron=await _electron.launch({executablePath:exe,env,cwd:dir});
  const page=await electron.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//,{timeout:30000});
  await page.evaluate("localStorage.setItem('agent-world.lang','ko')");await page.goto(new URL('#settings',page.url()).href);await page.reload();
  const row=page.locator('[data-program=codex]');await row.waitFor({timeout:60000});
  // The rows of set up (Docker Sandboxes, Ollama) are on the same page and are not updates.
  assert.deepEqual(await page.locator('[data-program]:not([data-setup] *)').evaluateAll(rows=>rows.map(r=>r.getAttribute('data-program'))),['codex'],'only the fake is found');
  await row.getByRole('button',{name:'Codex 지금 업데이트'}).click();
  const log=()=>readFile(join(bin,'log'),'utf8').catch(()=>'');
  for(let i=0;i<600&&!(await log()).includes('start');i++)await delay(100);
  updater=Number(/start (\d+)/.exec(await log())![1]);assert.ok(alive(updater));
  const app=await electron.evaluate(()=>process.pid);
  await electron.evaluate(({dialog,app:running})=>{const state=globalThis as Main;state.asked=[];
   dialog.showMessageBox=(async(options:{message:string})=>{state.asked.push(options.message);return {response:0,checkboxChecked:false};}) as unknown as typeof dialog.showMessageBox;running.quit();});
  await page.getByRole('heading',{name:'Codex 업데이트 중',exact:true}).waitFor({timeout:15000});
  assert.match(await page.textContent('body')??'',/자동으로 종료해요/);
  // Longer than the 15 seconds the app once gave its service, with a second quit and a closed window in between.
  await delay(8000);await electron.evaluate(({app:running,BrowserWindow})=>{running.quit();BrowserWindow.getAllWindows()[0].close();});await delay(10000);
  assert.deepEqual([alive(app),alive(updater),(await log()).includes('end')],[true,true,false]);
  assert.deepEqual(await electron.evaluate(()=>(globalThis as Main).asked),[],'an update alone asks nothing, and offers no way to quit anyway');
  await writeFile(join(bin,'go'),'');
  for(let i=0;i<600&&alive(app);i++)await delay(100);
  assert.equal(alive(app),false,'quits by itself');
  assert.match(await log(),/end/);
  assert.equal(JSON.parse(await readFile(join(dir,'agent-world','agent-updates.json'),'utf8')).programs.codex.status,'updated');
 }finally{
  if(updater&&alive(updater))process.kill(updater);
  await electron?.close().catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});
 }
});
test('the packaged tests leave the Start Menu as it was',{skip:process.platform!=='win32'},async()=>{
 assert.deepEqual(await shortcuts(),shortcutsBefore);
});
