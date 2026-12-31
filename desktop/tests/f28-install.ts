// Explicit real-install acceptance test. Never included in npm test or a product package.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,readFile,writeFile,cp,rm,readdir,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,basename,relative,isAbsolute} from 'node:path';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {_electron,type ElectronApplication} from 'playwright-core';
import {snapshot} from './f28-safety.js';
import {extractFile} from '@electron/asar';
const execute=promisify(execFile),root=resolve('..');
const delay=()=>new Promise(done=>setTimeout(done,200));
async function wait<T>(get:()=>Promise<T>,ok:(v:T)=>boolean,ms=60000){const end=Date.now()+ms;while(Date.now()<end){try{const v=await get();if(ok(v))return v;}catch{}await delay();}throw Error('f28 bounded wait expired');}
const run=async(file:string,args:string[],cwd?:string,env?:NodeJS.ProcessEnv)=>execute(file,args,{cwd,env,windowsHide:true,timeout:600000,maxBuffer:8*1024*1024});
const ps=async(code:string)=>(await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',code])).stdout.trim();
const before=await snapshot();assert.equal(before.folders,1,'locate production before installing');
const dir=process.env.F28_REUSE??await mkdtemp(join(tmpdir(),'f28-accept-')),stamp=Number(process.env.F28_STAMP)||Date.now(),appId='org.agentworld.f28.'+stamp;
const rel=relative(tmpdir(),dir);assert.ok(!isAbsolute(rel)&&!rel.startsWith('..')&&basename(dir).startsWith('f28-accept-'),'only an owned temporary directory may be removed');
const oldName='Agent World f28 '+stamp,newName='Rakmo f28 '+stamp,dataName='agent-world-f28-'+stamp,profileName=dataName+'-desktop';
const local=process.env.LOCALAPPDATA!,data=join(local,dataName),profile=join(local,profileName),parent=join(dir,'f28-programs'),oldInstall=join(parent,oldName),newInstall=join(parent,newName);
const results:unknown[]=[],difference:unknown[]=[];let app:ElectronApplication|undefined,payload=Buffer.alloc(0);
const server=createServer((req,res)=>{if(req.url?.startsWith('/latest.yml'))res.end(`version: 0.4.2\nfiles:\n  - url: f28-update.exe\n    sha512: ${createHash('sha512').update(payload).digest('base64')}\n    size: ${payload.length}\npath: f28-update.exe\nsha512: ${createHash('sha512').update(payload).digest('base64')}\n`);else{res.setHeader('Content-Length',payload.length);res.end(payload);}});
await new Promise<void>(done=>server.listen(Number(process.env.F28_FEED_PORT)||0,'127.0.0.1',done));const address=server.address();assert.ok(address&&typeof address==='object');const feed='http://127.0.0.1:'+address.port+'/';
const helper=join(dir,'f28-desktop.exe');
const env={...process.env,PATH:[join(process.env.SystemRoot!,'System32'),process.env.SystemRoot!].join(';')};
const guard=async()=>assert.deepEqual(await snapshot(),before,'STOP: production changed');
async function build(version:string,tag:string,name:string){
 difference.push({version,source:tag,name,appId,dataFolder:dataName,profileFolder:profileName,packageName:'agent-world-f28-'+stamp,legacyLogin:version==='0.4.0'?'own app id':appId+'-legacy',feed:version==='0.4.0'?'none':'loopback-only test transport'});
 const saved=resolve('.cache/f28-reuse',stamp+'-'+version+'.exe');if(await stat(saved).then(()=>true,()=>false))return saved;
 const cached=join(dir,'f28-source-'+version,'desktop/release');const setup=(await readdir(cached).catch(()=>[])).find(n=>n.endsWith('-Setup.exe'));if(setup)return join(cached,setup);
 const copy=join(dir,'f28-source-'+version);await mkdir(copy);const archive=join(dir,'f28-'+version+'.tar');await run('git',['archive','--format=tar','--output='+archive,tag],root);await run('tar',['-xf',archive,'-C',copy]);
 // Install exact lockfiles for the old source; reuse already installed current dependencies otherwise.
 if(version==='0.4.0'){await run('cmd.exe',['/c','npm ci'],copy);await run('cmd.exe',['/c','npm ci'],join(copy,'desktop'));}
 else {await cp(join(root,'node_modules'),join(copy,'node_modules'),{recursive:true});await cp(resolve('node_modules'),join(copy,'desktop/node_modules'),{recursive:true});}
 const edit=async(file:string,change:(text:string)=>string)=>{const path=join(copy,file);await writeFile(path,change(await readFile(path,'utf8')));};
 await edit('desktop/package.json',text=>{const pkg=JSON.parse(text);pkg.version=version;pkg.name='agent-world-f28-'+stamp;return JSON.stringify(pkg);});
 await edit('desktop/main.ts',text=>{
  text=text.replaceAll("'agent-world-desktop'",JSON.stringify(profileName)).replaceAll("'agent-world'",JSON.stringify(dataName));
  if(version==='0.4.0')text=text.replace('const locked=',`app.setName(${JSON.stringify(name)});app.setAppUserModelId(${JSON.stringify(appId)});\nconst locked=`);
  return text;
 });
 if(version==='0.4.0')await edit('desktop/package.ts',text=>text.replaceAll("'org.agentworld.desktop'",JSON.stringify(appId)).replaceAll("'Agent World'",JSON.stringify(name)).replace('Agent-World-${version}',name.replaceAll(' ','-')+'-${version}'));
 else{
  await cp(resolve('installer.nsh'),join(copy,'desktop/installer.nsh'));
  await edit('desktop/product.ts',text=>text.replace("'Rakmo'",JSON.stringify(name)).replace("'org.agentworld.desktop'",JSON.stringify(appId)));
  // Explicit test-only feed exception; production source and package remain untouched.
  await edit('desktop/update-feed.ts',()=>`export const RELEASES={provider:'generic' as const,url:${JSON.stringify(feed)}};\n`);
  await edit('desktop/updater.ts',text=>text.replace("new URL(details.url).protocol!=='https:'",`!details.url.startsWith(${JSON.stringify(feed)})`));
  await edit('desktop/installer.nsh',text=>text.replace('!define /ifndef LEGACY_LOGIN_NAME "electron.app.Electron"','!define /ifndef LEGACY_LOGIN_NAME "'+appId+'-legacy"'));
 }
 await run(process.execPath,[join(copy,'node_modules/tsx/dist/cli.mjs'),'package.ts'],join(copy,'desktop'));
 const release=join(copy,'desktop/release');return join(release,(await readdir(release)).find(n=>n.endsWith('-Setup.exe'))!);
}
async function install(setup:string,folder:string){await guard();await run(helper,['/S','/D='+folder],undefined,{...env,F28_EXE:setup});await guard();}
async function launch(folder:string,name:string){await guard();app=await _electron.launch({executablePath:helper,args:['--hidden'],env:{...env,F28_EXE:join(folder,name+'.exe')} as Record<string,string>,timeout:90000});const page=await app.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:/,{timeout:90000});await page.waitForLoadState('domcontentloaded');return page;}
async function close(){if(app){await app.evaluate(({app})=>app.quit());await app.close().catch(()=>{});app=undefined;}await guard();}
async function counts(folder:string,name:string){
 const n=await ps(`@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName -eq '${name}' -or $_.DisplayName -like '${name} *'}).Count`);
 const physical=(await readdir(parent)).filter(n=>n===oldName||n===newName),folders=[];for(const n of physical)if(await stat(join(parent,n,n+'.exe')).then(()=>true,()=>false))folders.push(n);
 const login=await ps(`$v=(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue).'${appId}';if($v -eq '"${join(folder,name+'.exe')}" --hidden'){'correct'}else{'incorrect'}`);
 const links=Number(await ps(`$roots=@([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('Programs'));@($roots | ForEach-Object {Get-ChildItem -LiteralPath $_ -Recurse:($_.EndsWith('\\Programs')) -Filter '*.lnk'} | Where-Object {$_.Name -like '*f28*${stamp}*'}).Count`));
 console.log(JSON.stringify({stage:'counts',uninstallEntries:Number(n),folders:folders.length,login,links}));assert.equal(Number(n),1,'uninstall entries');assert.equal(folders.length,1,'app folders');assert.equal(physical.length,1,'rename leaves no empty old folder');assert.equal(login,'correct','login destination');assert.equal(links,2,'shortcuts');return {uninstallEntries:Number(n),appFolders:folders.length,emptyFolders:physical.length-folders.length,shortcuts:links,login};
}
try{
 await run('C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe',['/nologo','/target:exe','/out:'+helper,resolve('tests/f28-desktop.cs')]);
 const [oldSetup,newSetup]=await Promise.all([build('0.4.0','v0.4.0',oldName),build('0.4.1','HEAD',newName)]);
 results.push({check:'build',status:'가능',differences:difference});
 await mkdir(parent,{recursive:true});await install(oldSetup,oldInstall);let page=await launch(oldInstall,oldName);
 await app!.evaluate(({app})=>app.setLoginItemSettings({openAtLogin:true,path:process.execPath,args:['--hidden']}));
 // Create the project with the real API; credentials remain within the renderer.
 const repo=join(dir,'f28-project');await mkdir(repo);
 const project=await page.evaluate(async repo=>{const origin=location.origin,{token}=await fetch('/api/bootstrap',{headers:{Origin:origin}}).then(r=>r.json());const response=await fetch('/api/projects',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','x-agent-world-token':token},body:JSON.stringify({name:'f28 project',rootCwd:repo})});if(!response.ok)throw Error('project create failed');return response.json();},repo);
 await page.evaluate(()=>{localStorage.setItem('agent-world.lang','en');localStorage.setItem('agent-world.theme','dark');});
 const own=join(data,'projects',createHash('sha256').update(project.id).digest('hex'),'goals');await mkdir(own,{recursive:true});
 const goal={id:'goal:f28-finished',tenant:'tenant:f28',text:'f28 finished record',check:[],base:'f28',order:1,status:'done',round:1,attempts:0,errors:[],replanned:false,answers:[],rows:[],usage:{calls:0,tokens:0,usd:0,partial:false}};
 await writeFile(join(own,'f28-finished.json'),JSON.stringify(goal));
 await close();await install(newSetup,oldInstall);page=await launch(newInstall,newName);
 const preserved=async()=>{const state=await page.evaluate(async id=>{const origin=location.origin,{token}=await fetch('/api/bootstrap',{headers:{Origin:origin}}).then(r=>r.json());const headers={Origin:origin,'x-agent-world-token':token};const projects=await fetch('/api/projects',{headers}).then(r=>r.json()),goals=await fetch('/api/projects/'+encodeURIComponent(id)+'/goals',{headers}).then(r=>r.json());return {projects,goals,lang:localStorage.getItem('agent-world.lang'),theme:localStorage.getItem('agent-world.theme')};},project.id);assert.ok(JSON.stringify(state.projects).includes(project.id));assert.ok(JSON.stringify(state.goals).includes('goal:f28-finished'));return {project:true,finishedRecord:true,settingsKept:state.lang==='en'&&state.theme==='dark',lang:state.lang,theme:state.theme};};
 results.push({check:'closed rename',status:'가능',...await counts(newInstall,newName),...await preserved(),backend:true,finishedRecordSeeded:true});
 await page.evaluate(async()=>{localStorage.setItem('agent-world.lang','en');localStorage.setItem('agent-world.theme','dark');await (window as unknown as {agentWorldDesktop:{setTheme(value:string):Promise<void>}}).agentWorldDesktop.setTheme('dark');});
 await close();page=await launch(newInstall,newName);const restarted=await preserved();assert.equal(restarted.settingsKept,true);results.push({check:'0.4.1 restart preferences',status:'가능',...restarted});
 await close();
 // Reinstall the old baseline after removing only this identity, then repeat while running.
 const uninstall=async()=>{const files=await readdir(newInstall).catch(()=>[]);const exe=files.find(n=>/^Uninstall.*\.exe$/.test(n));if(exe){await run(helper,['/S','_?='+newInstall],undefined,{...env,F28_EXE:join(newInstall,exe)});await rm(join(newInstall,exe),{force:true});}await wait(()=>readdir(newInstall).catch(()=>[]),v=>v.length===0);};
 await uninstall();await rm(newInstall,{recursive:true,force:true});await install(oldSetup,oldInstall);page=await launch(oldInstall,oldName);await install(newSetup,oldInstall);app=undefined;page=await launch(newInstall,newName);results.push({check:'running rename',status:'가능',...await counts(newInstall,newName),...await preserved(),backend:true});
 const nextSetup=await build('0.4.2','HEAD',newName);payload=await readFile(nextSetup);
 const state=await page.evaluate(async()=>{const desktop=(window as unknown as {agentWorldDesktop:{checkUpdate():Promise<unknown>;downloadUpdate():Promise<unknown>}}).agentWorldDesktop;await desktop.checkUpdate();return desktop.downloadUpdate();});
 results.push({check:'update downloaded',state});
 assert.equal((state as {phase:string}).phase,'downloaded','test feed download must complete');
 await page.evaluate(()=>void (window as unknown as {agentWorldDesktop:{installUpdate():Promise<unknown>}}).agentWorldDesktop.installUpdate());app=undefined;
 await wait(async()=>JSON.parse(extractFile(join(newInstall,'resources/app.asar'),'package.json').toString()).version,v=>v==='0.4.2',120000);
 await wait(async()=>{const port=await readFile(join(data,'desktop-port'),'utf8');return fetch('http://127.0.0.1:'+port+'/').then(r=>r.ok);},Boolean,120000);
 results.push({check:'update restart',status:'조건부',...await counts(newInstall,newName),installedVersion:'0.4.2',record:JSON.parse(await readFile(join(own,'f28-finished.json'),'utf8')).status,backend:true});
 await ps(`Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith('${newInstall}\\',[StringComparison]::OrdinalIgnoreCase)} | ForEach-Object {Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue};exit 0`);
 page=await launch(newInstall,newName);const upgraded=await preserved();assert.equal(upgraded.settingsKept,true);assert.equal(await app!.evaluate(({app})=>app.getVersion()),'0.4.2');results.push({check:'updated data and preferences',status:'가능',...upgraded});await close();
 await uninstall();await rm(newInstall,{recursive:true,force:true});await rm(data,{recursive:true,force:true});await rm(profile,{recursive:true,force:true});
 await ps(`Remove-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '${appId}' -ErrorAction SilentlyContinue;exit 0`);
 await install(newSetup,newInstall);page=await launch(newInstall,newName);await close();await uninstall();
 results.push({check:'fresh install/start/uninstall',status:'조건부',installFolderContents:await readdir(newInstall).catch(()=>[]),dataLeft:await stat(data).then(()=>true,()=>false),profileLeft:await stat(profile).then(()=>true,()=>false)});
 await guard();
}catch(error){results.push({check:'stopped',status:'불가',reason:((error as Error).message.startsWith('Command failed:')?'external test command failed':(error as Error).message.replaceAll(dir,'<temporary>').replaceAll(root,'<workspace>'))});process.exitCode=1;}
finally{
 if(app)await close().catch(()=>{});
 // Exact executable paths only; the production app is never selected by a process name.
 const targets=[oldInstall,newInstall].map(p=>p.replaceAll("'","''"));
 await ps(`Get-CimInstance Win32_Process | Where-Object {$p=$_.ExecutablePath;$p -and ($p.StartsWith('${targets[0]}\\',[StringComparison]::OrdinalIgnoreCase) -or $p.StartsWith('${targets[1]}\\',[StringComparison]::OrdinalIgnoreCase))} | ForEach-Object {Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue}`);
 for(const folder of [oldInstall,newInstall]){const exe=(await readdir(folder).catch(()=>[])).find(n=>/^Uninstall.*\.exe$/.test(n));if(exe)await run(helper,['/S','_?='+folder],undefined,{...env,F28_EXE:join(folder,exe)}).catch(()=>{});}
 await ps(`Remove-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '${appId}' -ErrorAction SilentlyContinue;exit 0`);
 for(const folder of [data,profile,join(local,'agent-world-f28-'+stamp+'-updater')])await rm(folder,{recursive:true,force:true,maxRetries:10,retryDelay:200});
 await new Promise<void>(done=>server.close(()=>done()));
 await guard();results.push({check:'production preservation',status:'가능',before,after:await snapshot()});
 await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});console.log(JSON.stringify(results));
}
