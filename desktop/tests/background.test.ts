import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Background,loginSetting} from '../background.js';
import {prepareDaemon,cleanupSandboxes,DaemonPreparation,guardSandboxLaunch} from '../sandboxes.js';
import {reportActivity,tryCleanup} from '../service-status.js';
import {Sandbox} from '../../backend/sandbox.js';
import {countActivity} from '../../backend/lifecycle.js';
test('live ProjectApi count includes concurrent team work without terminals',async()=>{
 let count=3;const projects={activityCount:()=>count};const fallback=async()=>{throw Error('must use live source');};
 assert.equal(await countActivity([],projects,fallback),3);
 assert.equal(await countActivity([{state:'running'},{state:'exited'}],projects,fallback),4);
 count=0;assert.equal(await countActivity([],projects,fallback),0);
 assert.equal(await countActivity([],{},async()=>2),2);
});
test('power blocker follows work count; failure releases it; close notice once',()=>{
 const calls:string[]=[];const b=new Background({start:type=>{calls.push(type);return 7;},stop:id=>calls.push(String(id))});
 b.update(2);b.update(1);assert.deepEqual(calls,['prevent-app-suspension']);
 assert.equal(b.hide(),true);assert.equal(b.hide(),false);b.update(0);b.update(0);assert.deepEqual(calls,['prevent-app-suspension','7']);
 b.update(1);b.fail();assert.equal(b.count,0);assert.equal(calls.at(-1),'7');
});
test('a failed activity read keeps the last count and blocker, marks unknown and asks on quit',async()=>{
 const calls:number[]=[];const b=new Background({start:()=>9,stop:id=>calls.push(id)});b.update(2);
 const rows:unknown[]=[];await reportActivity(async()=>{throw Error('temporary');},row=>rows.push(row));
 assert.deepEqual(rows,[{type:'status',unknown:true}]);b.unknown();
 assert.equal(b.count,2);assert.equal(b.known,false);assert.equal(b.needsConfirmation,true);assert.deepEqual(calls,[]);
 b.update(0);assert.equal(b.known,true);assert.equal(b.needsConfirmation,false);assert.deepEqual(calls,[9]);
 b.unknown();assert.equal(b.needsConfirmation,true);
});
test('failed daemon prewarm and cleanup allow host startup; retry opens sandbox gate only on success',async()=>{
 let attempts=0,continued=false;const states:boolean[]=[];
 const preparation=new DaemonPreparation(async()=>{if(++attempts===1)throw Error('unavailable');},ready=>states.push(ready));
 await preparation.retry();assert.equal(preparation.ready,false);assert.equal(preparation.problem,true);
 const dir=await mkdtemp(join(tmpdir(),'aw-cleanup-retry-'));const name='aw-'+'d'.repeat(32),rows:unknown[]=[];
 try{await mkdir(join(dir,'sandboxes'));const marker=join(dir,'sandboxes',name);await writeFile(marker,name);
  await tryCleanup(()=>cleanupSandboxes([dir],async()=>{throw Error('offline');}),row=>rows.push(row));continued=true;
  assert.equal(continued,true);assert.deepEqual(rows,[{type:'sandbox-problem',active:true}]);assert.equal(await readFile(marker,'utf8'),name);
  let launches=0;const box=new Sandbox(dir,'sbx',()=>{launches++;throw Error('fake launch');});
  const restore=guardSandboxLaunch(Sandbox.prototype,()=>preparation.ready);
  try{await assert.rejects(box.list(),/준비/);assert.throws(()=>box.exec(name,['true']),/준비/);assert.equal(launches,0);
   await preparation.retry();assert.equal(preparation.ready,true);assert.equal(preparation.problem,false);assert.deepEqual(states,[false,true]);
   await assert.rejects(box.list(),/fake launch/);assert.equal(launches,1);
  }finally{restore();}
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('login is explicit, per user, starts hidden, and uses fake only',()=>{
 const writes:unknown[]=[];const fake={getLoginItemSettings:()=>({openAtLogin:false}),setLoginItemSettings:(value:unknown)=>writes.push(value)};
 assert.equal(loginSetting(fake,'app.exe'),false);assert.equal(writes.length,0);
 loginSetting(fake,'app.exe',true);assert.deepEqual(writes,[{openAtLogin:true,path:'app.exe',args:['--hidden']}]);
});
test('shared daemon is prepared by the caller outside the backend job; never restarted',async()=>{
 const calls:string[][]=[];const run=async(args:string[])=>{calls.push(args);return JSON.stringify({status:calls.length===1?'stopped':'running'});};
 await prepareDaemon(run);assert.deepEqual(calls,[['daemon','status','--format','json'],['daemon','start','--detach'],['daemon','status','--format','json']]);
 calls.length=0;await prepareDaemon(async args=>{calls.push(args);return '{"status":"running"}';});assert.equal(calls.length,1);
 await assert.rejects(prepareDaemon(async()=>'{"status":"broken"}'));
});
test('crash recovery stops only exact owned markers including interrupted creation',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-owned-'));const a='aw-'+'a'.repeat(32),b='aw-'+'b'.repeat(32);const calls:string[][]=[];
 try{const boxes=join(dir,'sandboxes');await mkdir(boxes);await writeFile(join(boxes,a),a);await writeFile(join(boxes,b+'.creating'),b);await writeFile(join(boxes,'other'),'other');await writeFile(join(boxes,'aw-'+'c'.repeat(32)),'mismatch');
 await cleanupSandboxes([dir],async args=>{calls.push(args);return args[0]==='ls'?JSON.stringify([{name:a,status:'running'},{name:b,status:'running'},{name:'unrelated',status:'running'}]):'';});
 assert.deepEqual(calls.filter(c=>c[0]==='stop'),[['stop',a],['stop',b]]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
