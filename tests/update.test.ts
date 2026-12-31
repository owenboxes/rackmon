import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Updates,updateReceiver,newerStable} from '../desktop/updates.js';
import {cleanStop} from '../desktop/update-stop.js';
import {EventEmitter} from 'node:events';
import {plainNotes} from '../desktop/update-notes.js';
import {verifyDownload} from '../desktop/update-file.js';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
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
test('updates never download on check; failure is never up to date',async()=>{
 let downloads=0,fail=false;
 const updates=new Updates('1.0.0',{check:async()=>{if(fail)throw Error();return {version:'1.1.0',notes:'<b>notes</b>'};},download:async()=>{downloads++;},verify:async()=>{},install:async()=>false},async()=>{});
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
