import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Updates,updateReceiver,newerStable,UpdatePermissionError} from '../desktop/updates.js';
import {manualReason,matchesArchitecture,recoverMac} from '../desktop/mac-install.js';
import {cleanStop} from '../desktop/update-stop.js';
import {EventEmitter} from 'node:events';
import {plainNotes} from '../desktop/update-notes.js';
import {verifyDownload} from '../desktop/update-file.js';
import {mkdir,lstat,rename,mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createUpdateReader} from '../frontend/settings/update-reader.js';
import {quitQuestion} from '../desktop/update-question.js';
import {updateWords} from '../frontend/settings/update-words.js';
test('update question keeps work by default and translations cover page codes',()=>{
 const question=quitQuestion(true,1);assert.match(question.message,/업데이트/);assert.deepEqual(question.buttons,['계속하기','멈추고 업데이트']);assert.equal(question.defaultId,0);assert.equal(question.cancelId,0);
 for(const key of ['no-update','check-failed','download-failed','file-invalid','install-failed','installed-only'] as const)assert.notEqual(updateWords.ko[key],updateWords.en[key]);
});
test('invalid or missing installer is deleted before asking or stopping any work',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'f23-verify-'));let stopped=0,cleared=0;
 try{const file=join(dir,'f23.exe');
  for(const contents of ['corrupt',null]){
   if(contents)await writeFile(file,contents);
   const updates=new Updates('1.0.0',{check:async()=>({version:'1.1.0',notes:''}),download:async()=>{},verify:()=>verifyDownload(file,'invalid',async()=>{cleared++;}),install:async()=>{stopped++;return true;}},async()=>{});
   await updates.check();await updates.download();const state=await updates.install();
   assert.equal(state.phase,'failed');assert.equal(state.code,'file-invalid');assert.equal(stopped,0);assert.equal(state.version,'1.1.0');await assert.rejects(readFile(file));
  }
  await writeFile(file,'valid');await verifyDownload(file,createHash('sha512').update('valid').digest('base64'),async()=>{throw Error('unexpected clear');});assert.equal(cleared,2);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('Atom HTML becomes readable text without executing markup',()=>{
 assert.equal(plainNotes('<h2>Fixed &amp; improved</h2><ul><li>One&nbsp;item</li><li><a href="https://example.com">Two</a> &#x1f600;</li></ul><script>bad()</script><p>A<br>B &lt;code&gt;</p>'),'Fixed & improved\n\n• One item\n• Two 😀\n\nA\nB <code>');
});
test('one shared reader slows idle polling, speeds busy polling and refreshes after actions',async()=>{
 let reads=0;const timers=new Map<number,{run:()=>void;ms:number}>();let id=0;
 let state={current:'1.0.0',automatic:true,phase:'idle' as 'idle'|'downloading'};
 const reader=createUpdateReader(async()=>{reads++;return state;},(run,ms)=>{timers.set(++id,{run,ms});return id;},key=>{timers.delete(key as number);});
 const a=reader.subscribe(()=>{}),b=reader.subscribe(()=>{});await reader.refresh();assert.equal(reads,1);assert.equal([...timers.values()][0]?.ms,30000);
 state={...state,phase:'downloading'};await reader.refresh();assert.equal([...timers.values()][0]?.ms,1000);
 await reader.run(async()=>({...state,phase:'idle'}));assert.equal(reader.snapshot()?.phase,'idle');assert.equal([...timers.values()][0]?.ms,30000);
 a();assert.equal(timers.size,1);b();assert.equal(timers.size,0);
});
test('manual mode waits for download; failure is never up to date',async()=>{
 let downloads=0,fail=false;
 const updates=new Updates('1.0.0',{check:async()=>{if(fail)throw Error();return {version:'1.1.0',notes:'<b>notes</b>'};},download:async()=>{downloads++;},verify:async()=>{},install:async()=>false},async()=>{},false);
 assert.equal((await updates.check()).phase,'available');assert.equal(downloads,0);
 fail=true;assert.equal((await updates.check()).phase,'failed');fail=false;await updates.check();
 assert.equal((await updates.download()).phase,'downloaded');assert.equal(downloads,1);
 assert.equal((await updates.install()).phase,'downloaded');

});
test('stable upgrades only',()=>{
 for(const version of ['1.0.0','0.9.9','1.1.0-beta.1','garbage'])assert.equal(newerStable(version,'1.0.0'),false);
 assert.equal(newerStable('1.1.0','1.0.0'),true);
});
test('bridge rejects frames and address/path arguments',async()=>{
 const contents={mainFrame:{url:'http://127.0.0.1:1234/'}};
 const receive=updateReceiver(()=>contents,()=>new URL(contents.mainFrame.url).origin,async()=>({}));
 await assert.rejects(receive({sender:contents,senderFrame:{...contents.mainFrame}},undefined));
 await assert.rejects(receive({sender:contents,senderFrame:contents.mainFrame},{url:'https://example.com'}));
 assert.deepEqual(await receive({sender:contents,senderFrame:contents.mainFrame},undefined),{});
});
test('automatic checks can be disabled; failed downloads cannot install',async()=>{
 let installs=0,saved=false;
 const updates=new Updates('1.0.0',{check:async()=>({version:'1.1.0',notes:''}),download:async()=>{throw Error();},verify:async()=>{},install:async()=>{installs++;return true;}},async value=>{saved=value;});
 await updates.state(false);assert.equal(saved,false);await updates.automatic();assert.equal(updates.value.phase,'idle');
 await updates.check();assert.equal((await updates.download()).phase,'failed');await updates.install();assert.equal(installs,0);
});
test('only a clean backend exit permits installer continuation',async()=>{
 for(const code of [0,1,null]){
  const service=Object.assign(new EventEmitter(),{exitCode:null as number|null,stdin:{end:(value:string)=>{assert.equal(value,'quit\n');queueMicrotask(()=>service.emit('exit',code));}}});
  if(code===0)await cleanStop(service);else await assert.rejects(cleanStop(service));
 }
 const hung=Object.assign(new EventEmitter(),{exitCode:null,stdin:{end:()=>{}}});
 await assert.rejects(cleanStop(hung,5));assert.equal(hung.listenerCount('exit'),0);
});

test('automatic downloads replace only older versions and never install on exit',async()=>{
 let version='1.2.0',downloads=0,installs=0;
 const u=new Updates('1.0.0',{check:async()=>({version,notes:''}),download:async()=>{downloads++;},verify:async()=>{},install:async()=>{installs++;return installs>1;}},async()=>{});
 await u.automatic();await u.automatic();assert.equal(downloads,1);assert.equal(installs,0);
 version='1.3.0';await u.automatic();assert.equal(downloads,2);assert.equal(u.value.version,version);
 assert.equal((await u.install()).phase,'downloaded');assert.equal((await u.install()).phase,'installing');
 version='1.4.0';await u.automatic();assert.equal(downloads,2);
});
test('enabling returns before download finishes and disabled schedules do nothing',async()=>{
 let finish!:()=>void,checks=0;
 const u=new Updates('1.0.0',{check:async()=>{checks++;return {version:'2.0.0',notes:''};},download:()=>new Promise<void>(ok=>{finish=ok;}),verify:async()=>{},install:async()=>false},async()=>{},false);
 await u.automatic();assert.equal(checks,0);await u.state(true);await new Promise(ok=>setImmediate(ok));
 assert.equal(u.value.phase,'downloading');finish();await new Promise(ok=>setImmediate(ok));assert.equal(u.value.phase,'downloaded');
});
test('background failure retries quietly after an hour, button failure is visible',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let calls=0;
 const u=new Updates('1.0.0',{check:async()=>({version:'2.0.0',notes:''}),download:async()=>{if(++calls===1)throw Error();},verify:async()=>{},install:async()=>false},async()=>{});
 await u.automatic();assert.equal(calls,1);assert.equal(u.value.phase,'available');assert.equal(u.value.code,undefined);
 t.mock.timers.tick(3599999);assert.equal(calls,1);t.mock.timers.tick(1);await new Promise(ok=>setImmediate(ok));assert.equal(u.value.phase,'downloaded');
});

test('Mac location and denied swaps offer a link only on request',async()=>{
 for(const path of ['/Volumes/Installer/Example.app','/private/tmp/AppTranslocation/a/Example.app'])assert.equal(await manualReason(path),'location');
 let opens=0;
 const u=new Updates('1.0.0',{check:async()=>({version:'2.0.0',notes:''}),download:async()=>{},verify:async()=>{},install:async()=>{throw new UpdatePermissionError();},open:async()=>{opens++;}},async()=>{});
 await u.automatic();await u.install();assert.equal(u.value.code,'install-failed');assert.equal(u.value.manual,'permission');
 await u.automatic();assert.equal(opens,0);await u.download();assert.equal(opens,1);
});
test('disabling cancels a scheduled retry without losing the manual download error',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let calls=0;
 const u=new Updates('1.0.0',{check:async()=>({version:'2.0.0',notes:''}),download:async()=>{calls++;throw Error();},verify:async()=>{},install:async()=>false},async()=>{});
 await u.automatic();await u.state(false);t.mock.timers.tick(3600000);await new Promise(ok=>setImmediate(ok));assert.equal(calls,1);
 assert.equal((await u.download()).code,'download-failed');
});

test('Mach-O verification rejects a wrong chip and truncated universal headers',()=>{
 const intel=Buffer.from('cffaedfe07000001','hex'),arm=Buffer.from('cffaedfe0c000001','hex');
 assert.ok(matchesArchitecture(intel,false));assert.ok(matchesArchitecture(arm,true));
 assert.equal(matchesArchitecture(intel,true),false);assert.equal(matchesArchitecture(arm,false),false);
 const fat=Buffer.alloc(48);fat.writeUInt32BE(0xcafebabe);fat.writeUInt32BE(2,4);
 fat.writeUInt32BE(0x01000007,8);fat.writeUInt32BE(0x0100000c,28);
 assert.ok(matchesArchitecture(fat,true));assert.ok(matchesArchitecture(fat,false));
 assert.equal(matchesArchitecture(fat.subarray(0,32),true),false);
 assert.equal(matchesArchitecture(Buffer.alloc(0),false),false);
});

test('rollback reports once while the helper is live, then removes its stage on a later start',async()=>{
 const data=await mkdtemp(join(tmpdir(),'rollback-'));
 try{
  const name='.desktop-update-123abc',stage=join(data,name),target=join(data,'Example.app');
  await mkdir(stage,{mode:0o700});
  const info=await lstat(stage,{bigint:true}),file=join(data,'pending-mac-update.json');
  const record={name,target,version:'2.0.0',ino:String(info.ino),pid:process.pid};
  await writeFile(file,JSON.stringify(record));
  await writeFile(join(stage,'failed'),'');
  const start=()=>recoverMac(data,'1.0.0',target);
  assert.deepEqual(await start(),{phase:'failed',code:'install-failed',version:'2.0.0',manual:undefined});
  assert.equal(await start(),undefined);
  await lstat(stage);
  const pending=JSON.parse(await readFile(file,'utf8'));
  assert.equal(pending.reported,true);
  await writeFile(file,JSON.stringify({...pending,pid:0}));
  assert.equal(await start(),undefined);
  await assert.rejects(lstat(stage));await assert.rejects(lstat(file));
 }finally{await rm(data,{recursive:true,force:true});}
});

test('cleanup rechecks the receipt inode after waiting and removes only the original staged bundle',async t=>{
 const data=await mkdtemp(join(tmpdir(),"swap 한글 ' "));
 try{
  const name='.desktop-update-ABC123',stage=join(data,name),target=join(data,'Example.app');
  const resources=join(stage,'candidate.app','Contents','Resources');
  await mkdir(resources,{recursive:true,mode:0o700});
  await writeFile(join(resources,'app.asar'),'archive');
  const file=join(data,'pending-mac-update.json'),ino=String((await lstat(stage,{bigint:true})).ino);
  await writeFile(file,JSON.stringify({name,target,version:'2.0.0',ino,pid:process.pid}));
  const saved=join(data,'saved');
  let live=true;
  const probe=t.mock.method(process,'kill',()=>{
   if(!live)throw Object.assign(Error(),{code:'ESRCH'});
   return true;
  });
  const recovery=recoverMac(data,'2.0.0',target);
  for(let i=0;i<100&&!probe.mock.callCount();i++)await new Promise(done=>setTimeout(done,5));
  assert.ok(probe.mock.callCount());
  await rename(stage,saved);
  await mkdir(stage,{mode:0o700});
  await writeFile(join(stage,'keep'),'unrelated');
  live=false;
  await recovery;
  assert.equal(await readFile(join(stage,'keep'),'utf8'),'unrelated');
  await rename(stage,join(data,'other'));
  await rename(saved,stage);
  await recoverMac(data,'2.0.0',target);
  await assert.rejects(lstat(stage));await assert.rejects(lstat(file));
  assert.equal(await readFile(join(data,'other','keep'),'utf8'),'unrelated');
 }finally{await rm(data,{recursive:true,force:true});}
});
