import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdtemp,mkdir,readdir,rm,stat} from 'node:fs/promises';
import {join,resolve,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {rolldown} from 'rolldown';
import {build,Platform} from 'electron-builder';
import {realSnapshot} from './real-app.js';
const execute=promisify(execFile);
async function entries(name:string){
 const code=`@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName -eq '${name}' -or $_.DisplayName -like '${name} *'}).Count`;
 return Number((await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',code],{windowsHide:true})).stdout.trim());
}
const sleep=()=>new Promise(resolve=>setTimeout(resolve,150));
async function wait<T>(read:()=>Promise<T>,ok:(v:T)=>boolean,timeout=60000){const end=Date.now()+timeout;while(Date.now()<end){try{const value=await read();if(ok(value))return value;}catch{}await sleep();}throw Error('f23 wait timed out');}

test('f23 real NSIS update, transport and corrupt downloads',{skip:process.platform!=='win32',timeout:600000},async()=>{
 const before=await realSnapshot();assert.ok(before.folders>0,'the real installed app must be located before testing');
 const dir=await mkdtemp(join(tmpdir(),'agent-world-f23-')),data=join(dir,'f23-data'),install=join(dir,'f23-install');
 const name='AgentWorldF23'+Date.now(),appId='org.agentworld.f23.'+Date.now();
 let mode='good',payload=Buffer.alloc(0),nonce=0,requests=0;
 const server=createServer((req,res)=>{
  requests++;assert.equal(req.headers['x-user-staging-id'],undefined);assert.equal(req.headers.cookie,undefined);assert.equal(req.headers.authorization,undefined);
  if(req.url?.startsWith('/latest.yml')){res.end(`version: 0.4.2\nfiles:\n  - url: renamed-f23.exe\n    sha512: ${createHash('sha512').update(mode==='hash'?Buffer.from('wrong'):payload).digest('base64')}\n    size: ${payload.length}\npath: renamed-f23.exe\nsha512: ${createHash('sha512').update(payload).digest('base64')}\nreleaseNotes: plain f23 notes\n`);return;}
  res.setHeader('Content-Length',payload.length);if(mode==='drop'){res.write(payload.subarray(0,1024));setTimeout(()=>res.destroy(),50);}else res.end(payload);
 });
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();assert.ok(address&&typeof address==='object');const feed=`http://127.0.0.1:${address.port}/`;
 let processHandle:ReturnType<typeof spawn>|undefined;
 const result=()=>readFile(join(data,'result.json'),'utf8').then(JSON.parse);
 const command=async(action:string)=>{const id=++nonce;await writeFile(join(data,'command.json'),JSON.stringify({action,nonce:id}));return wait(result,v=>v.nonce===id);};
 const launch=async(version?:string)=>{await rm(join(data,'command.json'),{force:true});await rm(join(data,'result.json'),{force:true});processHandle=spawn(join(install,name+'.exe'),[],{windowsHide:true,stdio:'ignore'});return wait(result,v=>!version||v.version===version);};
 const gone=(pid:number)=>wait(async()=>{try{process.kill(pid,0);return false;}catch{return true;}},Boolean);
 let lock:ReturnType<typeof spawn>|undefined;
 try{
  for(const version of ['0.4.1','0.4.2']){
   const project=join(dir,'f23-'+version);await mkdir(project,{recursive:true});
   await writeFile(join(project,'package.json'),JSON.stringify({name:'agent-world-f23',version,main:'main.cjs',description:'f23 test',author:'f23',license:'MIT'}));
   const bundle=await rolldown({input:resolve('tests/update-fixture.ts'),platform:'node',external:['electron'],resolve:{extensionAlias:{'.js':['.ts','.js']}},transform:{define:{F23_CONFIG:JSON.stringify({dataName:basename(dir),feed,name,appId})}}});
   await bundle.write({file:join(project,'main.cjs'),format:'cjs',codeSplitting:false});await bundle.close();
   const backend=await rolldown({input:resolve('tests/update-backend.ts'),platform:'node',external:['node-pty','ws'],resolve:{extensionAlias:{'.js':['.ts','.js']}}});
   await backend.write({dir:join(project,'runtime'),format:'es',preserveModules:true,preserveModulesRoot:resolve('..'),entryFileNames:'[name].mjs'});await backend.close();
   const stdout=process.stdout.write,stderr=process.stderr.write;process.stdout.write=(()=>true) as typeof stdout;process.stderr.write=(()=>true) as typeof stderr;
   try{await build({projectDir:project,targets:Platform.WINDOWS.createTarget('nsis'),publish:'never',config:{compression:'store',appId,productName:name,electronVersion:'45.8.3',electronDist:resolve('node_modules/electron/dist'),directories:{output:join(project,'release')},files:['main.cjs','package.json'],extraResources:[{from:join(project,'runtime'),to:'runtime'},{from:resolve('../config'),to:'runtime/config'},{from:resolve('build/runtime/node_modules'),to:'runtime/node_modules'},{from:process.execPath,to:'runtime/node.exe'}],asar:true,npmRebuild:false,win:{signExecutable:false},nsis:{include:resolve('installer.nsh'),oneClick:false,perMachine:false,allowElevation:false,allowToChangeInstallationDirectory:false,deleteAppDataOnUninstall:false,runAfterFinish:false,artifactName:'f23-Setup.exe'},publish:[{provider:'generic',url:feed}]}});}finally{process.stdout.write=stdout;process.stderr.write=stderr;}
  }
  payload=await readFile(join(dir,'f23-0.4.2/release/f23-Setup.exe'));
  for(const version of ['0.4.1','0.4.2'])for(const file of ['latest.yml','f23-Setup.exe.blockmap'])assert.ok((await stat(join(dir,'f23-'+version,'release',file))).size>0);
  await execute(join(dir,'f23-0.4.1/release/f23-Setup.exe'),['/S','/D='+install],{windowsHide:true,timeout:60000});
  await mkdir(data,{recursive:true});await writeFile(join(data,'marker'),'kept-f23');
  const repo=join(data,'f23-project');await mkdir(join(repo,'src'),{recursive:true});await writeFile(join(repo,'src/f23.txt'),'f23 original\n');
  const git=async(args:string[])=>execute('git',['-c','core.hooksPath=/dev/null','-c','user.name=f23','-c','user.email=f23@invalid',...args],{cwd:repo,windowsHide:true});
  await git(['init','-q','-b','main']);await git(['add','src/f23.txt']);await git(['commit','-qm','f23 initial']);
  processHandle=spawn(join(install,name+'.exe'),[],{windowsHide:true,stdio:'ignore'});assert.equal((await wait(result,v=>v.version==='0.4.1')).name,name);
  assert.equal((await command('login')).login,true);
  for(const failure of ['hash','drop']){
   mode=failure;assert.equal((await command('check')).state.phase,'available');assert.equal((await command('download')).state.phase,'failed');
   // The pending cache must contain no executable after failure.
   const cache=join(process.env.LOCALAPPDATA!,name+'-updater','pending');
   const files=await readdir(cache).catch(()=>[]);assert.equal(files.some(f=>f.endsWith('.exe')),false);
  }
  const goodPayload=payload;
  const helper=join(dir,'f23-helper.exe'),cs=join(dir,'f23-helper.cs');
  await writeFile(cs,'using System;using System.IO;using System.Reflection;class F23{static int Main(string[] a){if(a.Length!=1||!Path.IsPathRooted(a[0])){File.WriteAllText(Path.Combine(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location),"f23-exit.txt"),"7");return 7;}using(var f=new FileStream(a[0],FileMode.Open,FileAccess.Read,FileShare.None)){Console.WriteLine("locked");Console.ReadLine();}return 0;}}');
  await execute('C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe',['/nologo','/target:exe','/out:'+helper,cs],{windowsHide:true});
  await assert.rejects(execute(helper,['--updated','/S','--force-run'],{windowsHide:true}),error=>(error as {code?:number}).code===7);
  mode='good';payload=await readFile(helper);await command('check');assert.equal((await command('download')).state.phase,'downloaded');
  await command('work');const beforeFailure=await wait(async()=>command('state'),v=>v.backend.count===1&&v.backend.pid);
  const executableHash=createHash('sha256').update(await readFile(join(install,name+'.exe'))).digest('hex');
  await writeFile(join(data,'command.json'),JSON.stringify({action:'accept',nonce:++nonce}));await gone(beforeFailure.pid);
  await wait(()=>readFile(join(process.env.LOCALAPPDATA!,name+'-updater/pending/f23-exit.txt'),'utf8'),value=>value==='7');
  await new Promise(done=>setTimeout(done,500));
  assert.equal(createHash('sha256').update(await readFile(join(install,name+'.exe'))).digest('hex'),executableHash,'exit-7 installer leaves the old executable unchanged');
  await launch('0.4.1');const afterFailure=await wait(async()=>command('state'),v=>v.backend.projects===1&&v.backend.goals?.length>0);
  assert.equal(afterFailure.backend.count,0);assert.equal(afterFailure.backend.goals[0].id,beforeFailure.backend.goals[0].id);assert.throws(()=>process.kill(beforeFailure.backend.pid,0));
  console.log(JSON.stringify({case:'installer exits 7',oldVersionStarts:true,recovery:'manually reopen the old app',projectAndWorkRecordKept:true}));payload=goodPayload;
  mode='good';const ready=await command('check');assert.equal(ready.state.phase,'available','fresh check after exit-7: '+JSON.stringify(ready.state));const downloaded=await command('download');assert.equal(downloaded.state.phase,'downloaded','fresh download after exit-7: '+JSON.stringify(downloaded.downloadFailure));
  const startedAt=Date.now();await command('work');
  const working=await wait(async()=>command('state'),v=>v.backend.count===1&&v.backend.pid&&v.backend.tick>=startedAt,30000);
  for(const invalid of ['tamper','missing']){
   await command(invalid);const bad=await command('accept');assert.equal(bad.state.code,'file-invalid');assert.equal(bad.serviceStopped,false);assert.equal(bad.backend.count,1);assert.equal(bad.backend.pid,working.backend.pid);
   assert.equal((await readdir(join(process.env.LOCALAPPDATA!,name+'-updater/pending')).catch(()=>[])).some(file=>file.endsWith('.exe')),false,'invalid file is actually removed from the unique f23 cache');
   const retry=await command('download');assert.equal(retry.state.phase,'downloaded',invalid+' recovery: '+JSON.stringify(retry.downloadFailure));
  }
  const cancelled=await command('cancel');assert.equal(cancelled.state.phase,'downloaded','cancel: '+JSON.stringify(cancelled.state));assert.equal(cancelled.backend.count,1);assert.equal(cancelled.backend.pid,working.backend.pid);assert.equal(cancelled.serviceStopped,false);
  await new Promise(done=>setTimeout(done,350));const continued=await command('state');assert.ok(continued.backend.tick>cancelled.backend.tick,'work heartbeat continues after cancelling');
  assert.deepEqual(cancelled.question.buttons,['계속하기','멈추고 업데이트']);assert.equal(cancelled.question.defaultId,0);
  await writeFile(join(data,'command.json'),JSON.stringify({action:'install',nonce:++nonce}));
  const updated=await wait(result,v=>v.version==='0.4.2',120000);assert.equal(updated.marker,'kept-f23');assert.equal(updated.login,true);assert.ok(requests>=6);
  const restored=await wait(async()=>command('state'),v=>v.backend.projects===1&&v.backend.goals?.length>0);assert.equal(restored.backend.count,0);assert.deepEqual(restored.backend.goals.map((g:{id:string})=>g.id).sort(),working.backend.goals.map((g:{id:string})=>g.id).sort());
  assert.throws(()=>process.kill(working.backend.pid,0),'the real host worker must have stopped');
  assert.equal(await entries(name),1,'one uninstall entry after updating');
  await command('quit');await wait(async()=>{try{process.kill(updated.pid,0);return false;}catch{return true;}},Boolean);
  const uninstall=(await readdir(install)).find(f=>/^Uninstall.*\.exe$/.test(f));assert.ok(uninstall);
  await execute(join(install,uninstall),['/S'],{windowsHide:true,timeout:60000});
  await wait(async()=>stat(join(install,name+'.exe')).then(()=>false,()=>true),Boolean);
  await wait(()=>readdir(install).catch(()=>[]),files=>files.length===0);
  assert.equal(await entries(name),0,'uninstall entry removed');
  // A real NSIS failure after the old app is closed: lock its archive against deletion/replacement.
  await execute(join(dir,'f23-0.4.1/release/f23-Setup.exe'),['/S','/D='+install],{windowsHide:true,timeout:60000});
  await launch('0.4.1');const old=await command('state');await command('quit');await gone(old.pid);
  lock=spawn(helper,[join(install,'resources/app.asar')],{windowsHide:true,stdio:'pipe'});lock.stderr!.resume();assert.match(String((await once(lock.stdout!,'data'))[0]),/locked/);
  let lockedExit:number|null=0,lockedFailure='none';try{await execute(join(dir,'f23-0.4.2/release/f23-Setup.exe'),['/S','--updated','/D='+install],{windowsHide:true,timeout:60000});}catch(error){const e=error as {code?:number;killed?:boolean};lockedExit=typeof e.code==='number'?e.code:null;lockedFailure=e.killed?'timeout':'error';}
  const released=once(lock,'exit');lock.stdin!.end('\n');await released;lock=undefined;
  const oldExecutable=await stat(join(install,name+'.exe')).then(()=>true,()=>false),oldArchive=await stat(join(install,'resources/app.asar')).then(()=>true,()=>false);
  let startsAfterLockedFailure=false,versionAfterLockedFailure:string|null=null;
  if(oldExecutable&&oldArchive){const survivor=await launch();startsAfterLockedFailure=true;versionAfterLockedFailure=survivor.version;await command('quit');await gone(survivor.pid);}
  await execute(join(dir,'f23-0.4.2/release/f23-Setup.exe'),['/S','/D='+install],{windowsHide:true,timeout:60000});
  const recovered=await launch('0.4.2');const preserved=await wait(async()=>command('state'),v=>v.backend.projects===1&&v.backend.goals?.length>0);assert.equal(preserved.marker,'kept-f23');assert.equal(await entries(name),1);
  console.log(JSON.stringify({case:'NSIS locked app.asar',exit:lockedExit,failure:lockedFailure,oldExecutable,oldArchive,startsAfterLockedFailure,versionAfterLockedFailure,recoveryVersion:recovered.version,recovery:'release the file lock and rerun the newer Setup; project and work records are kept',manualInteractiveDialog:'unverified'}));
  await command('quit');await gone(recovered.pid);const remove=(await readdir(install)).find(f=>/^Uninstall.*\.exe$/.test(f))!;await execute(join(install,remove),['/S'],{windowsHide:true,timeout:60000});await wait(()=>readdir(install).catch(()=>[]),files=>files.length===0);assert.equal(await entries(name),0);
 }finally{
  if(lock){lock.stdin!.end('\n');await once(lock,'exit').catch(()=>{});}
  // No process-name kills: only the exact process launched by this test.
  if(processHandle&&processHandle.exitCode===null){await writeFile(join(data,'command.json'),JSON.stringify({action:'quit',nonce:++nonce})).catch(()=>{});}
  const uninstaller=(await readdir(install).catch(()=>[])).find(f=>/^Uninstall.*\.exe$/.test(f));
  if(uninstaller)await execute(join(install,uninstaller),['/S'],{windowsHide:true,timeout:60000}).catch(()=>{});
  await new Promise<void>(done=>server.close(()=>done()));
  const after=await realSnapshot();
  await rm(dir,{recursive:true,force:true,maxRetries:30,retryDelay:200});
  await rm(join(process.env.LOCALAPPDATA!,name+'-updater'),{recursive:true,force:true,maxRetries:10,retryDelay:100});
  assert.deepEqual(after,before,'real Agent World folder and processes must remain unchanged');
 }
});
