import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdtemp,mkdir,readdir,rm,stat} from 'node:fs/promises';
import {join,resolve,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {rolldown} from 'rolldown';
import {build,Platform} from 'electron-builder';
const execute=promisify(execFile);
async function entries(name:string){
 const code=`@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName -eq '${name}' -or $_.DisplayName -like '${name} *'}).Count`;
 return Number((await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',code],{windowsHide:true})).stdout.trim());
}
const sleep=()=>new Promise(resolve=>setTimeout(resolve,150));
async function wait<T>(read:()=>Promise<T>,ok:(v:T)=>boolean,timeout=60000){const end=Date.now()+timeout;while(Date.now()<end){try{const value=await read();if(ok(value))return value;}catch{}await sleep();}throw Error('f23 wait timed out');}
async function realSnapshot(){
 // Only digests/counts leave PowerShell, never user paths or process commands.
 const code=`$ErrorActionPreference='Stop';$roots=@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName -eq 'Agent World' -or $_.DisplayName -like 'Agent World *'} | ForEach-Object {$_.InstallLocation} | Where-Object {$_});$candidates=@(Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -and $_.Name -in @('Agent World.exe','Rakmo.exe')} | ForEach-Object {Split-Path -Parent $_.ExecutablePath});$roots=@(($roots+$candidates) | Select-Object -Unique | Where-Object {$a=Join-Path $_ 'resources/app.asar';(Test-Path -LiteralPath $a) -and [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($a)).Contains('agent-world-desktop')});$files=@($roots | ForEach-Object {Get-ChildItem -LiteralPath $_ -File -Recurse | ForEach-Object {($_.FullName)+':'+(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash}});$pids=@(Get-CimInstance Win32_Process | Where-Object {$p=$_.ExecutablePath;$p -and @($roots | Where-Object {$p.StartsWith($_,[StringComparison]::OrdinalIgnoreCase)}).Count} | ForEach-Object {$_.ProcessId} | Sort-Object);$bytes=[Text.Encoding]::UTF8.GetBytes(($files -join '\n'));$sha=[Security.Cryptography.SHA256]::Create();@{folders=$roots.Count;files=$files.Count;digest=[Convert]::ToHexString($sha.ComputeHash($bytes));pids=$pids}|ConvertTo-Json -Compress`;
 // Windows PowerShell lacks Convert.ToHexString.
 const fixed=code.replace('[Convert]::ToHexString($sha.ComputeHash($bytes))',"([BitConverter]::ToString($sha.ComputeHash($bytes)))");
 return JSON.parse((await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',fixed],{windowsHide:true})).stdout);
}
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
 try{
  for(const version of ['0.4.1','0.4.2']){
   const project=join(dir,'f23-'+version);await mkdir(project,{recursive:true});
   await writeFile(join(project,'package.json'),JSON.stringify({name:'agent-world-f23',version,main:'main.cjs',description:'f23 test',author:'f23',license:'MIT'}));
   const bundle=await rolldown({input:resolve('tests/update-fixture.ts'),platform:'node',external:['electron'],resolve:{extensionAlias:{'.js':['.ts','.js']}},transform:{define:{F23_CONFIG:JSON.stringify({dataName:basename(dir),feed})}}});
   await bundle.write({file:join(project,'main.cjs'),format:'cjs',codeSplitting:false});await bundle.close();
   const stdout=process.stdout.write,stderr=process.stderr.write;process.stdout.write=(()=>true) as typeof stdout;process.stderr.write=(()=>true) as typeof stderr;
   try{await build({projectDir:project,targets:Platform.WINDOWS.createTarget('nsis'),publish:'never',config:{appId,productName:name,electronVersion:'45.8.3',electronDist:resolve('node_modules/electron/dist'),directories:{output:join(project,'release')},files:['main.cjs','package.json'],asar:true,npmRebuild:false,win:{signExecutable:false},nsis:{include:resolve('installer.nsh'),oneClick:false,perMachine:false,allowElevation:false,allowToChangeInstallationDirectory:false,deleteAppDataOnUninstall:false,runAfterFinish:false,artifactName:'f23-Setup.exe'},publish:[{provider:'generic',url:feed}]}});}finally{process.stdout.write=stdout;process.stderr.write=stderr;}
  }
  payload=await readFile(join(dir,'f23-0.4.2/release/f23-Setup.exe'));
  for(const version of ['0.4.1','0.4.2'])for(const file of ['latest.yml','f23-Setup.exe.blockmap'])assert.ok((await stat(join(dir,'f23-'+version,'release',file))).size>0);
  await execute(join(dir,'f23-0.4.1/release/f23-Setup.exe'),['/S','/D='+install],{windowsHide:true,timeout:60000});
  await mkdir(data,{recursive:true});await writeFile(join(data,'marker'),'kept-f23');
  processHandle=spawn(join(install,name+'.exe'),[],{windowsHide:true,stdio:'ignore'});await wait(result,v=>v.version==='0.4.1');
  assert.equal((await command('login')).login,true);
  for(const failure of ['hash','drop']){
   mode=failure;assert.equal((await command('check')).state.phase,'available');assert.equal((await command('download')).state.phase,'failed');
   // The pending cache must contain no executable after failure.
   const cache=join(process.env.LOCALAPPDATA!,name+'-updater','pending');
   const files=await readdir(cache).catch(()=>[]);assert.equal(files.some(f=>f.endsWith('.exe')),false);
  }
  mode='good';await command('check');assert.equal((await command('download')).state.phase,'downloaded');
  await writeFile(join(data,'command.json'),JSON.stringify({action:'install',nonce:++nonce}));
  const updated=await wait(result,v=>v.version==='0.4.2',120000);assert.equal(updated.marker,'kept-f23');assert.equal(updated.login,true);assert.ok(requests>=6);
  assert.equal(await entries(name),1,'one uninstall entry after updating');
  await command('quit');await wait(async()=>{try{process.kill(updated.pid,0);return false;}catch{return true;}},Boolean);
  const uninstall=(await readdir(install)).find(f=>/^Uninstall.*\.exe$/.test(f));assert.ok(uninstall);
  await execute(join(install,uninstall),['/S'],{windowsHide:true,timeout:60000});
  await wait(async()=>stat(join(install,name+'.exe')).then(()=>false,()=>true),Boolean);
  await wait(()=>readdir(install).catch(()=>[]),files=>files.length===0);
  assert.equal(await entries(name),0,'uninstall entry removed');
 }finally{
  // No process-name kills: only the exact process launched by this test.
  if(processHandle&&processHandle.exitCode===null){await writeFile(join(data,'command.json'),JSON.stringify({action:'quit',nonce:++nonce})).catch(()=>{});}
  const uninstaller=(await readdir(install).catch(()=>[])).find(f=>/^Uninstall.*\.exe$/.test(f));
  if(uninstaller)await execute(join(install,uninstaller),['/S'],{windowsHide:true,timeout:60000}).catch(()=>{});
  await new Promise<void>(done=>server.close(()=>done()));
  assert.deepEqual(await realSnapshot(),before,'real Agent World folder and processes must remain unchanged');
  await rm(dir,{recursive:true,force:true,maxRetries:30,retryDelay:200});
  await rm(join(process.env.LOCALAPPDATA!,name+'-updater'),{recursive:true,force:true,maxRetries:10,retryDelay:100});
 }
});
