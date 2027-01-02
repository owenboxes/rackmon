// Explicit real-install acceptance test. Never included in npm test or a product package.
// In desktop/, from PowerShell (Git Bash's tar cannot read C: paths): node ../node_modules/tsx/dist/cli.mjs tests/f28-install.ts
// Every install has a throwaway app id, names and folders. Old versions are built from their own sources, the new one from
// a copy of this worktree (uncommitted changes included). F28_ONLY=id,id runs some scenarios and builds only the versions
// they use; F28_KEEP=1 keeps the setups, and F28_STAMP with F28_FEED_PORT (printed at the start) uses them again.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,readFile,writeFile,cp,rm,readdir,stat,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,basename,dirname,relative,isAbsolute} from 'node:path';
import {createServer} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {_electron,type ElectronApplication,type Page} from 'playwright-core';
import {snapshot,installerGuid} from './f28-safety.js';
import {extractFile,uncache} from '@electron/asar';
import {PRODUCT} from '../product.js';
const execute=promisify(execFile),root=resolve('..');
const delay=(ms=200)=>new Promise(done=>setTimeout(done,ms));
async function wait<T>(get:()=>Promise<T>,ok:(v:T)=>boolean,ms=60000){const end=Date.now()+ms;while(Date.now()<end){try{const v=await get();if(ok(v))return v;}catch{}await delay();}throw Error('f28 bounded wait expired');}
const run=async(file:string,args:string[],cwd?:string,env?:NodeJS.ProcessEnv)=>execute(file,args,{cwd,env,windowsHide:true,timeout:600000,maxBuffer:16*1024*1024});
const ps=async(code:string)=>(await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',code])).stdout.trim();
const exists=(path:string)=>stat(path).then(()=>true,()=>false);
const before=await snapshot();assert.equal(before.folders,1,'locate production before installing');
const dir=await realpath(await mkdtemp(join(tmpdir(),'f28-accept-'))),stamp=Number(process.env.F28_STAMP)||Date.now(),appId='org.agentworld.f28.'+stamp;
const rel=relative(await realpath(tmpdir()),dir);assert.ok(!isAbsolute(rel)&&!rel.startsWith('..')&&basename(dir).startsWith('f28-accept-'),'only an owned temporary directory may be removed');
type Version='0.4.0'|'0.4.1'|'0.4.2'|'0.5.0'|'0.5.1'|'0.5.2'|'0.5.3';
const NEW_VERSION='0.5.3' as const;
const names:Record<Version,string>={'0.4.0':'Agent World f28 '+stamp,'0.4.1':'Rakmo f28 '+stamp,'0.4.2':PRODUCT+' f28 '+stamp,'0.5.0':PRODUCT+' f28 '+stamp,'0.5.1':PRODUCT+' f28 '+stamp,'0.5.2':PRODUCT+' f28 '+stamp,'0.5.3':PRODUCT+' f28 '+stamp};
assert.equal(new Set(Object.values(names)).size,3,'three different names');
const sources={'0.4.0':'v0.4.0','0.4.1':'feat/app-shell','0.4.2':'v0.4.2','0.5.0':'v0.5.0','0.5.1':'4d38d0e','0.5.2':'v0.5.2','0.5.3':'copy of the worktree'};
// Versions before 0.4.1 set no app id of their own, so their login entry has Electron's name; here a throwaway one.
const legacy=appId+'-legacy';
const dataName='agent-world-f28-'+stamp,profileName=dataName+'-desktop';
const local=process.env.LOCALAPPDATA!,data=join(local,dataName),profile=join(local,profileName),updaterData=join(local,dataName+'-updater');
const parent=join(dir,'f28-programs'),folderOf=(v:Version)=>join(parent,names[v]),exeOf=(v:Version)=>join(folderOf(v),names[v]+'.exe');
const same=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
const results:Record<string,unknown>[]=[];let app:ElectronApplication|undefined,payload=Buffer.alloc(0),changedProduction=false,seeds=0;
const artifact=names[NEW_VERSION].replaceAll(' ','-')+`-${NEW_VERSION}-Setup.exe`;
const server=createServer((req,res)=>{if(req.url?.startsWith('/latest.yml')){const sha=createHash('sha512').update(payload).digest('base64');res.end(`version: ${NEW_VERSION}\nfiles:\n  - url: ${artifact}\n    sha512: ${sha}\n    size: ${payload.length}\npath: ${artifact}\nsha512: ${sha}\n`);}else{res.setHeader('Content-Length',payload.length);res.end(payload);}});
await new Promise<void>(done=>server.listen(Number(process.env.F28_FEED_PORT)||0,'127.0.0.1',done));const address=server.address();assert.ok(address&&typeof address==='object');const feed='http://127.0.0.1:'+address.port+'/';
console.log(JSON.stringify({stamp,feedPort:address.port}));
const helper=join(dir,'f28-desktop.exe');
const gitFolder=await ps('(Get-Command git -ErrorAction SilentlyContinue).Source').then(p=>p?dirname(p):'').catch(()=>'');
const env={...process.env,PATH:[join(process.env.SystemRoot!,'System32'),process.env.SystemRoot!,...(gitFolder?[gitFolder]:[])].join(';')};
const guard=async()=>{const now=await snapshot(),changed=Object.keys(before).filter(key=>JSON.stringify(before[key])!==JSON.stringify(now[key]));if(changed.length){changedProduction=true;assert.fail('STOP: production changed: '+changed.join(', '));}};

// ---- Builds
function swap(text:string,from:string|RegExp,to:string){assert.ok(typeof from==='string'?text.includes(from):from.test(text),'test edit does not apply: '+from);return typeof from==='string'?text.replaceAll(from,()=>to):text.replace(from,()=>to);}
async function copyWorktree(copy:string){
 const files=(await run('git',['ls-files','-z','-co','--exclude-standard'],root)).stdout.split('\0').filter(Boolean);
 for(const file of files){const from=join(root,file);if(!await stat(from).then(s=>s.isFile(),()=>false))continue;await mkdir(dirname(join(copy,file)),{recursive:true});await cp(from,join(copy,file));}
}
async function build(version:Version){
 const name=names[version],saved=resolve('.cache/f28-reuse',stamp+'-'+version+'.exe');if(process.env.F28_STAMP&&await exists(saved))return saved;
 const copy=join(dir,'f28-source-'+version);await mkdir(copy);
 if(version===NEW_VERSION)await copyWorktree(copy);
 else{const archive=join(dir,'f28-'+version+'.tar');await run('git',['archive','--format=tar','--output='+archive,sources[version]],root);await run('tar',['-xf',archive,'-C',copy]);}
 // Install exact lockfiles for the oldest source; reuse already installed current dependencies otherwise.
 if(version==='0.4.0'){await run('cmd.exe',['/c','npm ci'],copy);await run('cmd.exe',['/c','npm ci'],join(copy,'desktop'));}
 else{await cp(join(root,'node_modules'),join(copy,'node_modules'),{recursive:true});await cp(resolve('node_modules'),join(copy,'desktop/node_modules'),{recursive:true});}
 const edit=async(file:string,change:(text:string)=>string)=>{const path=join(copy,file);await writeFile(path,change(await readFile(path,'utf8')));};
 await edit('desktop/package.json',text=>{const pkg=JSON.parse(text);assert.equal(pkg.version,version,'source version');pkg.name=dataName;return JSON.stringify(pkg);});
 // The folder names: in main.ts up to 0.4.2. Since 0.5.0 the window's is in desktop/platform.ts and the
 // service's in backend/platform.ts, which the window and the whole backend read.
 if(version==='0.5.0'||version==='0.5.1'||version==='0.5.2'||version===NEW_VERSION){
  await edit('desktop/platform.ts',text=>swap(text,"'agent-world-desktop'",JSON.stringify(profileName)));
  await edit('backend/platform.ts',text=>swap(text,"'agent-world'",JSON.stringify(dataName)));
 }else await edit('desktop/main.ts',text=>{
  text=swap(swap(text,"'agent-world-desktop'",JSON.stringify(profileName)),"'agent-world'",JSON.stringify(dataName));
  if(version==='0.4.0')text=swap(text,'const locked=',`app.setName(${JSON.stringify(name)});app.setAppUserModelId(${JSON.stringify(legacy)});\nconst locked=`);
  return text;
 });
 if(version==='0.4.0')await edit('desktop/package.ts',text=>swap(swap(swap(text,"'org.agentworld.desktop'",JSON.stringify(appId)),"'Agent World'",JSON.stringify(name)),'Agent-World-${version}',name.replaceAll(' ','-')+'-${version}'));
 else{
  await edit('desktop/product.ts',text=>swap(swap(text,/export const PRODUCT='[^'\n]*';/,`export const PRODUCT=${JSON.stringify(name)};`),/export const APP_ID='org\.agentworld\.desktop';/,`export const APP_ID=${JSON.stringify(appId)};`));
  // Explicit test-only feed exception; production source and package remain untouched.
  await edit('desktop/update-feed.ts',text=>{assert.ok(text.includes('RELEASES'));return `export const RELEASES={provider:'generic' as const,url:${JSON.stringify(feed)}};\n`;});
  await edit('desktop/updater.ts',text=>swap(text,"new URL(details.url).protocol!=='https:'",`!details.url.startsWith(${JSON.stringify(feed)})`));
  await edit('desktop/installer.nsh',text=>swap(text,'!define /ifndef LEGACY_LOGIN_NAME "electron.app.Electron"','!define /ifndef LEGACY_LOGIN_NAME "'+legacy+'"'));
  await edit('desktop/background.ts',text=>swap(text,"OLD_LOGIN_NAME='electron.app.Electron'",'OLD_LOGIN_NAME='+JSON.stringify(legacy)));
 }
 await run(process.execPath,[join(copy,'node_modules/tsx/dist/cli.mjs'),'package.ts'],join(copy,'desktop'));
 const release=join(copy,'desktop/release'),main=extractFile(join(release,'win-unpacked/resources/app.asar'),'build/main.cjs').toString();
 assert.ok(main.includes(profileName)&&!/["']agent-world(-desktop)?["']/.test(main)&&!/["']org\.agentworld\.desktop["']/.test(main),'the built app has only throwaway identities');
 if(version==='0.5.0'||version==='0.5.1'||version==='0.5.2'||version===NEW_VERSION){
  const service=await readFile(join(release,'win-unpacked/resources/runtime/backend/platform.mjs'),'utf8');
  assert.ok(service.includes(dataName)&&!/["'`]agent-world["'`]/.test(service),'the built service has only the throwaway data folder');
 }
 const setup=join(release,(await readdir(release)).find(n=>n.endsWith('-Setup.exe'))!);
 if(process.env.F28_KEEP){await mkdir(dirname(saved),{recursive:true});await cp(setup,saved);}
 return setup;
}
const setups:Partial<Record<Version,string>>={};
const setupOf=(v:Version)=>{const setup=setups[v];assert.ok(setup,'the scenario does not say that it uses '+v);return setup;};

// ---- Installing and running
/** First install, silent, into a chosen folder. */
async function install(setup:string,folder:string){await guard();await run(helper,['/S','/D='+folder],undefined,{...env,F28_EXE:setup});await guard();}
/** The setup run by a person: its wizard, no folder given. Returns what its dialogs said. */
async function byHand(setup:string){
 await guard();let out='';
 try{out=(await run(helper,[],undefined,{...env,F28_EXE:setup,F28_WIZARD:'1'})).stdout;}
 catch(error){const e=error as {code?:unknown;stdout?:string};assert.fail('setup wizard exit '+e.code+': '+(e.stdout??''));}
 await guard();
 return out.split(/\r?\n/).filter(line=>line.startsWith('dialog\t')).map(line=>line.split('\t').slice(1).join(' / ').replaceAll(dir,'<temporary>').slice(0,220));
}
async function launch(folder:string,name:string){await guard();app=await _electron.launch({executablePath:helper,args:['--hidden'],cwd:folder,env:{...env,F28_EXE:join(folder,name+'.exe')} as Record<string,string>,timeout:90000});const page=await app.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:/,{timeout:90000});await page.waitForLoadState('domcontentloaded');return page;}
async function close(){if(app){await app.evaluate(({app})=>app.quit());await app.close().catch(()=>{});app=undefined;}await wait(processes,v=>v.length===0);await guard();}
/** Only processes of the test's own program folder. The command line stays in PowerShell. */
async function processes():Promise<{pid:number;path:string;updated:boolean}[]>{
 return JSON.parse(await ps(`ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith('${parent}\\',[StringComparison]::OrdinalIgnoreCase)} | ForEach-Object {@{pid=$_.ProcessId;path=$_.ExecutablePath;updated=[bool]($_.CommandLine -match '(^| )--updated( |$)')}})`)||'[]');
}
async function stopTest(){
 await ps(`Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith('${parent}\\',[StringComparison]::OrdinalIgnoreCase)} | ForEach-Object {Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue};exit 0`);
 await wait(processes,v=>v.length===0);
}
const title=()=>wait(async()=>{const port=await readFile(join(data,'desktop-port'),'utf8');return (await (await fetch('http://127.0.0.1:'+port+'/')).text()).match(/<title>([^<]*)<\/title>/)![1]!;},Boolean,120000);

// ---- What Windows holds of the test's installs, whatever name they have
interface Found {uninstall:string[];links:{name:string;target:string}[];run:{name:string;value:string}[]}
async function found():Promise<Found>{
 return JSON.parse(await ps(`$u=@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName -like '*f28 ${stamp}*'} | ForEach-Object {[string]$_.DisplayName});$sh=New-Object -ComObject WScript.Shell;$l=@(foreach($r in @([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('Programs'))){Get-ChildItem -LiteralPath $r -Recurse:($r.EndsWith('\\Programs')) -Filter '*.lnk' -File -ErrorAction SilentlyContinue | ForEach-Object {$t=$sh.CreateShortcut($_.FullName).TargetPath;if($_.Name -like '*f28 ${stamp}*' -or ($t -and $t.StartsWith('${parent}\\',[StringComparison]::OrdinalIgnoreCase))){@{name=$_.Name;target=$t}}}});$k=Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue;$v=@($k.PSObject.Properties | Where-Object {$_.Name -like '*f28.${stamp}*' -or ([string]$_.Value).Contains('${parent}\\')} | ForEach-Object {@{name=$_.Name;value=[string]$_.Value}});ConvertTo-Json -Compress -Depth 4 -InputObject @{uninstall=$u;links=$l;run=$v}`));
}
/** The version of the app in a folder. The reader keeps an archive's header, and an update under the same name writes a
 *  new archive to the same path. */
function versionIn(folder:string):string{
 const archive=join(folder,'resources/app.asar');uncache(archive);
 return JSON.parse(extractFile(archive,'package.json').toString()).version;
}
/** One uninstall entry, one app folder, two shortcuts and (login) one login entry, all of this version's name. */
async function counts(version:Version,login:string|null){
 const f=await found(),name=names[version],exe=exeOf(version);
 assert.deepEqual(f.uninstall,[name+' '+version],'uninstall entries');
 assert.deepEqual(await readdir(parent),[name],'one app folder and no empty old folder');
 assert.ok(await exists(exe),'the app is in it');
 assert.deepEqual(f.links.map(l=>[l.name,l.target.toLowerCase()]),[[name+'.lnk',exe.toLowerCase()],[name+'.lnk',exe.toLowerCase()]],'desktop and Start menu shortcuts');
 assert.deepEqual(f.run.map(r=>[r.name,r.value.toLowerCase()]),login?[[login,`"${exe}" --hidden`.toLowerCase()]]:[],'login start entry');
 assert.equal(versionIn(folderOf(version)),version,'installed version');
 return {uninstallEntries:1,appFolders:1,emptyOldFolders:0,shortcutsToNewExe:2,loginEntry:login?(login===appId?'app id, this exe':'old name, this exe'):'none'};
}
async function uninstall(folder:string){
 const exe=(await readdir(folder).catch(()=>[] as string[])).find(n=>/^Uninstall.*\.exe$/.test(n));
 if(exe){await run(helper,['/S','_?='+folder],undefined,{...env,F28_EXE:join(folder,exe)});await rm(join(folder,exe),{force:true});await wait(()=>readdir(folder).catch(()=>[]),v=>v.length===0);}
}
async function clean(){
 if(app){await app.close().catch(()=>{});app=undefined;}
 await stopTest();
 for(const version of Object.keys(names) as Version[])await uninstall(folderOf(version)).catch(()=>{});
 await ps(`foreach($key in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run')){foreach($n in @('${appId}','${legacy}')){Remove-ItemProperty $key -Name $n -ErrorAction SilentlyContinue}};exit 0`);
 for(const folder of [parent,data,profile,updaterData])await rm(folder,{recursive:true,force:true,maxRetries:20,retryDelay:200});
}
async function reset(){await clean();assert.deepEqual(await found(),{uninstall:[],links:[],run:[]},'clean start');await mkdir(parent,{recursive:true});}

// ---- The user's data
/** Default base team preset saved in 0.5.0 (matches frontend/team/logic.ts presetDraft('base')). */
const defaultTeamOrg={
 version:1,
 tenants:[{
  id:'tenant:main',name:'메인',topCoordinator:{id:'role:top',kind:'top',agent:'claude'},
  teams:[{
   id:'team:dev',name:'개발 팀',owns:['src','tests'],
   coordinator:{id:'role:lead',kind:'team-coordinator',agent:'claude'},
   members:[{id:'role:builder',kind:'worker',agent:'codex'},{id:'role:reviewer',kind:'advisor',agent:'antigravity'}],
  }],
 }],
};
async function read(page:Page,id:string,chat?:string,hasOrg=false){
 const state=await page.evaluate(async({id,chat,hasOrg})=>{const origin=location.origin,{token}=await fetch('/api/bootstrap',{headers:{Origin:origin}}).then(r=>r.json());const headers={Origin:origin,'x-agent-world-token':token};const projects=await fetch('/api/projects',{headers}).then(r=>r.json()),goals=await fetch('/api/projects/'+encodeURIComponent(id)+'/goals',{headers}).then(r=>r.json()),chats=chat?{list:await fetch('/api/local-chats',{headers}).then(r=>r.json()),view:await fetch('/api/local-chats/'+chat,{headers}).then(r=>r.json())}:null,org=hasOrg?(await fetch('/api/projects/'+encodeURIComponent(id)+'/org',{headers}).then(r=>r.json())).org:undefined;return {projects:JSON.stringify(projects),goals:JSON.stringify(goals),chats,org,lang:localStorage.getItem('agent-world.lang'),theme:localStorage.getItem('agent-world.theme')};},{id,chat:chat??'',hasOrg});
 const window=await readFile(join(profile,'window.json'),'utf8').then(JSON.parse).catch(()=>({})) as {theme?:string};
 return {project:state.projects.includes(id),finishedRecord:state.goals.includes('goal:f28-finished'),lang:state.lang,theme:state.theme,windowTheme:window.theme??null,...(chat?{chats:state.chats}:{}),...(hasOrg?{org:state.org}:{})};
}
/** A clean install of an old version with a project, a finished record, language, theme and login start; left running. */
async function seed(version:'0.4.0'|'0.4.1'|'0.4.2'|'0.5.0'|'0.5.1'|'0.5.2'){
 await reset();const folder=folderOf(version),name=names[version];
 await install(setupOf(version),folder);let page=await launch(folder,name);
 await app!.evaluate(({app})=>app.setLoginItemSettings({openAtLogin:true,path:process.execPath,args:['--hidden']}));
 // Create the project with the real API; credentials remain within the renderer.
 const repo=join(dir,'f28-project-'+(++seeds));await mkdir(repo);
 const project=await page.evaluate(async repo=>{const origin=location.origin,{token}=await fetch('/api/bootstrap',{headers:{Origin:origin}}).then(r=>r.json());const response=await fetch('/api/projects',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','x-agent-world-token':token},body:JSON.stringify({name:'f28 project',rootCwd:repo})});if(!response.ok)throw Error('project create failed');return response.json();},repo) as {id:string};
 const hasOrg=version==='0.5.0'||version==='0.5.1'||version==='0.5.2';
 if(hasOrg){
  await page.evaluate(async({id,org})=>{
   const origin=location.origin,{token}=await fetch('/api/bootstrap',{headers:{Origin:origin}}).then(r=>r.json());
   const headers={Origin:origin,'Content-Type':'application/json','x-agent-world-token':token};
   const gitRes=await fetch('/api/projects/'+encodeURIComponent(id)+'/git',{method:'POST',headers,body:JSON.stringify({action:'init'})});
   if(!gitRes.ok)throw Error('git init failed: '+gitRes.status);
   const orgRes=await fetch('/api/projects/'+encodeURIComponent(id)+'/org',{method:'PUT',headers,body:JSON.stringify({org,revision:null})});
   if(!orgRes.ok)throw Error('org save failed: '+orgRes.status);
  },{id:project.id,org:defaultTeamOrg});
 }
 const own=join(data,'projects',createHash('sha256').update(project.id).digest('hex'),'goals');await mkdir(own,{recursive:true});
 await writeFile(join(own,'f28-finished.json'),JSON.stringify({id:'goal:f28-finished',tenant:'tenant:f28',text:'f28 finished record',check:[],base:'f28',order:1,status:'done',round:1,attempts:0,errors:[],replanned:false,answers:[],rows:[],usage:{calls:0,tokens:0,usd:0,partial:false}}));
 // A chat with a model on this PC, as the app saves one. Reading it back asks no model.
 const chat=version==='0.4.2'||version==='0.5.0'||version==='0.5.1'||version==='0.5.2'?randomUUID():undefined;
 if(chat){
  await mkdir(join(data,'local-chats'),{recursive:true});
  await writeFile(join(data,'local-chats',chat+'.json'),JSON.stringify({version:1,id:chat,model:'f28-model:latest',customName:'f28 chat',lastUsedAt:'2026-01-01T00:00:00.000Z',from:0,noticeAt:null,key:null,messages:[{role:'user',text:'f28 question'},{role:'assistant',text:'f28 answer',state:'done'}]}));
 }
 await page.evaluate(async()=>{localStorage.setItem('agent-world.lang','en');localStorage.setItem('agent-world.theme','dark');await (window as unknown as {agentWorldDesktop?:{setTheme?(value:string):Promise<void>}}).agentWorldDesktop?.setTheme?.('dark');});
 // A restart, so that the values are on disk before anything ends the app by force.
 await close();page=await launch(folder,name);
 const kept=await read(page,project.id,chat,hasOrg);assert.ok(kept.project&&kept.finishedRecord,'seeded');
 if(chat)assert.ok(JSON.stringify(kept.chats).includes('f28 answer'),'the old app reads the chat');
 if(hasOrg)assert.deepEqual(kept.org,defaultTeamOrg,'default team org saved in 0.5.0');
 // 0.4.0 takes a new port, so a new web origin, at every start: it forgets language and theme by itself.
 assert.deepEqual([kept.lang,kept.theme,kept.windowTheme],version==='0.4.0'?[null,null,null]:['en','dark','dark'],'settings after a restart of the old app');
 return {page,id:project.id,chat,hasOrg,kept,login:version==='0.4.0'?legacy:appId};
}
/** The new app, started by the test: its name, version, screen title and the data of before. */
async function newApp(id:string,kept:unknown,chat?:string,hasOrg=false){
 const page=await launch(folderOf(NEW_VERSION),names[NEW_VERSION]);
 assert.equal(await app!.evaluate(({app})=>app.getName()),names[NEW_VERSION],'new name');
 assert.equal(await app!.evaluate(({app})=>app.getVersion()),NEW_VERSION);
 assert.equal(await page.title(),PRODUCT,'window title');
 const after=await read(page,id,chat,hasOrg);assert.deepEqual(after,kept,'project, record, language, theme, org and any chat kept');
 let newGoal:{status:number;accepted:boolean;stopped?:boolean;code?:string|null;error?:string|null}|undefined;
 if(hasOrg){
  // Check whether the kept 0.5.0 default team org accepts a new goal in 0.5.3 (stopped immediately when accepted).
  newGoal=await page.evaluate(async id=>{
   const origin=location.origin,{token}=await fetch('/api/bootstrap',{headers:{Origin:origin}}).then(r=>r.json());
   const headers={Origin:origin,'Content-Type':'application/json','x-agent-world-token':token};
   const res=await fetch('/api/projects/'+encodeURIComponent(id)+'/goals',{method:'POST',headers,body:JSON.stringify({tenant:'tenant:main',text:'f28 goal check'})});
   const body=await res.json().catch(()=>({})) as {id?:string;code?:string;error?:string};
   if(res.status===202&&body.id){
    const stopRes=await fetch('/api/projects/'+encodeURIComponent(id)+'/goals/'+encodeURIComponent(body.id)+'/stop',{method:'POST',headers,body:'{}'});
    // Wait until the goal is settled as stopped and the desktop 1s status poll observes count 0 so app.quit() does not prompt.
    const end=Date.now()+15000;
    while(Date.now()<end){
     const list=await fetch('/api/projects/'+encodeURIComponent(id)+'/goals',{headers}).then(r=>r.json()) as {goals?:{id:string;status:string}[]};
     const current=list.goals?.find(g=>g.id===body.id);
     if(!current||['stopped','failed','done','unchecked'].includes(current.status))break;
     await new Promise(done=>setTimeout(done,200));
    }
    await new Promise(done=>setTimeout(done,1500));
    return {status:res.status,accepted:true,stopped:stopRes.ok};
   }
   return {status:res.status,accepted:false,code:body.code??null,error:body.error??null};
  },id);
 }
 await close();return {...after,...(newGoal?{newGoal}:{})};
}

// ---- Scenarios
/** What the user does in the old app: look for the update and download it, then let it install. */
async function download(page:Page){
 payload=await readFile(setupOf(NEW_VERSION));
 const state=await page.evaluate(async()=>{const desktop=(window as unknown as {agentWorldDesktop:{checkUpdate():Promise<unknown>;downloadUpdate():Promise<unknown>}}).agentWorldDesktop;await desktop.checkUpdate();return desktop.downloadUpdate();}) as {phase:string};
 assert.equal(state.phase,'downloaded','test feed download must complete');
}
async function installUpdate(page:Page){
 await page.evaluate(()=>void (window as unknown as {agentWorldDesktop:{installUpdate():Promise<unknown>}}).agentWorldDesktop.installUpdate());app=undefined;
}
async function inApp(){
 const old=await seed('0.4.1');const baseline=await counts('0.4.1',old.login);
 await download(old.page);await installUpdate(old.page);
 // The test starts nothing from here: the new app has to appear by itself.
 const running=await wait(processes,v=>v.some(p=>same(p.path,exeOf(NEW_VERSION))),180000);
 assert.equal(await title(),PRODUCT,'the restarted app serves the new name');
 const all=await processes();assert.ok(!all.some(p=>p.path.toLowerCase().startsWith((folderOf('0.4.1')+'\\').toLowerCase())),'nothing of the old app runs');
 const after=await counts(NEW_VERSION,old.login);
 const startedWithUpdatedFlag=[...running,...all].some(p=>p.updated);
 await stopTest();const kept=await newApp(old.id,old.kept);
 return {download:'downloaded',restartedByItself:true,startedWithUpdatedFlag,baseline,after,afterRestart:await counts(NEW_VERSION,old.login),kept};
}
/** A published version with the same name updates itself. Folder, exe and shortcuts must stay the only ones. */
async function inAppSameName(from:'0.4.2'|'0.5.0'|'0.5.2'){
 const old=await seed(from);const baseline=await counts(from,old.login);
 await download(old.page);
 const oldIds=new Set((await processes()).map(p=>p.pid));assert.ok(oldIds.size,'the old app runs');
 await installUpdate(old.page);
 // The test starts nothing from here. The exe has the old one's path, so the restart is a process that was not there
 // before, with none of the old processes left, of an install that says NEW_VERSION. The archive is not opened before
 // that: the installer is still replacing it.
 const restarted=await wait(async()=>{
  const running=await processes(),fresh=running.some(p=>same(p.path,exeOf(NEW_VERSION)))&&running.every(p=>!oldIds.has(p.pid));
  return {running,version:fresh?versionIn(folderOf(NEW_VERSION)):''};
 },v=>v.version===NEW_VERSION,180000);
 assert.equal(await title(),PRODUCT,'the restarted app serves its screen');
 const startedWithUpdatedFlag=[...restarted.running,...await processes()].some(p=>p.updated);
 const after=await counts(NEW_VERSION,old.login);
 await stopTest();const kept=await newApp(old.id,old.kept,old.chat,old.hasOrg);
 return {download:'downloaded',restartedByItself:true,startedWithUpdatedFlag,baseline,after,afterRestart:await counts(NEW_VERSION,old.login),kept};
}
async function hand(version:'0.4.0'|'0.4.1'|'0.5.0'|'0.5.1'|'0.5.2',running:boolean){
 const old=await seed(version);if(!running)await close();
 const baseline=await counts(version,old.login);
 assert.equal((await processes()).some(p=>same(p.path,exeOf(version))),running,'old app '+(running?'runs':'is closed')+' before setup');
 const dialogs=await byHand(setupOf(NEW_VERSION));
 if(running){await app!.close().catch(()=>{});app=undefined;}
 assert.ok(dialogs.some(d=>d.includes('Running works will stop')&&d.includes(names[NEW_VERSION])),'the setup names the new product: '+dialogs.join(' || '));
 // The wizard has no "run the app" box (runAfterFinish: false), so nothing of the app runs when it ends.
 assert.deepEqual(await processes(),[],'nothing of either app runs after the setup');
 const kept=await newApp(old.id,old.kept,old.chat,old.hasOrg);
 // A login entry under the old name moves to the app id when the new app has started once.
 return {dialogs,baseline,after:await counts(NEW_VERSION,appId),kept};
}
async function fresh(){
 await reset();const folder=folderOf(NEW_VERSION),name=names[NEW_VERSION];
 await install(setupOf(NEW_VERSION),folder);const page=await launch(folder,name);assert.equal(await page.title(),PRODUCT);await close();
 const installed=await counts(NEW_VERSION,null);await uninstall(folder);
 const f=await found();assert.deepEqual(f,{uninstall:[],links:[],run:[]},'uninstall leaves no entry or shortcut');
 assert.deepEqual(await readdir(folder).catch(()=>[]),[],'uninstall leaves no file');
 return {installed,uninstalled:f,dataKept:await exists(data)};
}
// uses: the versions a scenario installs; no other is built.
const scenarios:[id:string,check:string,uses:Version[],run:()=>Promise<object>][]=[
 ['inapp','in-app update 0.4.1 to 0.5.3 under the new name',['0.4.1','0.5.3'],inApp],
 ['inapp42','in-app update of the published 0.4.2 to 0.5.3 under the same name',['0.4.2','0.5.3'],()=>inAppSameName('0.4.2')],
 ['inapp50','in-app update of the published 0.5.0 to 0.5.3 under the same name',['0.5.0','0.5.3'],()=>inAppSameName('0.5.0')],
 ['inapp52','in-app update of the published 0.5.2 to 0.5.3 under the same name',['0.5.2','0.5.3'],()=>inAppSameName('0.5.2')],
 ['closed','by hand, 0.4.1, app closed',['0.4.1','0.5.3'],()=>hand('0.4.1',false)],
 ['running','by hand, 0.4.1, app running',['0.4.1','0.5.3'],()=>hand('0.4.1',true)],
 ['running50','by hand, 0.5.0, app running',['0.5.0','0.5.3'],()=>hand('0.5.0',true)],
 ['running51','by hand, 0.5.1, app running',['0.5.1','0.5.3'],()=>hand('0.5.1',true)],
 ['closed40','by hand, 0.4.0, app closed',['0.4.0','0.5.3'],()=>hand('0.4.0',false)],
 ['running40','by hand, 0.4.0, app running',['0.4.0','0.5.3'],()=>hand('0.4.0',true)],
 ['fresh','fresh install, start and uninstall',['0.5.3'],fresh],
];
const reason=(error:unknown)=>{const message=(error as Error).message;return (message.startsWith('Command failed:')?'external test command failed, exit '+(error as {code?:unknown}).code:message).replaceAll(dir,'<temporary>').replaceAll(root,'<workspace>').slice(0,1500);};
const report=(row:Record<string,unknown>)=>{results.push(row);console.log(JSON.stringify(row));};
try{
 const only=process.env.F28_ONLY?.split(','),chosen=scenarios.filter(([id])=>!only||only.includes(id));
 assert.equal(chosen.length,only?new Set(only).size:scenarios.length,'F28_ONLY names a scenario that is not there');
 await run('C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe',['/nologo','/target:exe','/out:'+helper,resolve('tests/f28-desktop.cs')]);
 const versions=[...new Set(chosen.flatMap(([,,uses])=>uses))];
 await Promise.all(versions.map(async version=>{setups[version]=await build(version);}));
 report({check:'build',status:'가능',appId,dataFolder:dataName,versions:versions.map(version=>({version,source:sources[version],name:names[version]}))});
 for(const [,check,,scenario] of chosen){
  try{report({check,status:'가능',...await scenario()});}
  catch(error){if(changedProduction)throw error;report({check,status:'불가',reason:reason(error)});process.exitCode=1;}
 }
}catch(error){report({check:'stopped',status:'불가',reason:reason(error)});process.exitCode=1;}
finally{
 await clean().catch(error=>report({check:'cleanup',status:'불가',reason:reason(error)}));
 await new Promise<void>(done=>server.close(()=>done()));
 const left={...await found(),registryKey:await ps(`Test-Path 'HKCU:\\Software\\${installerGuid(appId)}'`),processes:(await processes()).length};
 report({check:'test installs removed',status:!left.uninstall.length&&!left.links.length&&!left.run.length&&left.registryKey==='False'&&!left.processes?'가능':'불가',...left});
 try{await guard();report({check:'installed app untouched',status:'가능',before,after:await snapshot()});}
 catch(error){report({check:'installed app untouched',status:'불가',reason:reason(error)});process.exitCode=1;}
 await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200}).catch(()=>report({check:'temporary folder',status:'불가',left:dir}));
}
