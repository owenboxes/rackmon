import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Updates,updateReceiver,newerStable} from '../desktop/updates.js';
import {cleanStop} from '../desktop/update-stop.js';
import {EventEmitter} from 'node:events';
test('updates never download on check; failure is never up to date',async()=>{
 let downloads=0,fail=false;
 const updates=new Updates('1.0.0',{check:async()=>{if(fail)throw Error();return {version:'1.1.0',notes:'<b>notes</b>'};},download:async()=>{downloads++;},install:async()=>false},async()=>{});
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
 const updates=new Updates('1.0.0',{check:async()=>({version:'1.1.0',notes:''}),download:async()=>{throw Error();},install:async()=>{installs++;return true;}},async value=>{saved=value;});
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
