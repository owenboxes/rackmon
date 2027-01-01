// The mac guard's reading of ps and its choice of what to stop, on a made-up process table. Runs on any OS;
// that real mac processes end is checked by mac-guard-real.test.ts on a mac or Linux only.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {Family,PS_ARGS,parsePs,sweep,type Row} from '../mac-guard.js';

const when='Wed Dec 30 14:14:42 2026';
const row=(pid:number,ppid:number,pgid:number,extra:Partial<Row>={}):Row=>({pid,ppid,pgid,stat:'S',start:when,...extra});
const pids=(rows:Row[])=>rows.map(r=>r.pid).sort((a,b)=>a-b);
// app 100 (its own group), guard 200 (detached from the app), backend 300 (detached from the guard).
const base=[row(1,0,1),row(100,1,100),row(101,100,100),row(200,100,200),row(201,200,200),row(300,200,300),row(900,1,900)];
const family=()=>new Family(300,[200,100]);

test('ps is asked for numbers, state and start time only: no command line is ever read',()=>{
 assert.deepEqual(PS_ARGS,['-A','-o','pid=','-o','ppid=','-o','pgid=','-o','stat=','-o','lstart=']);
});
test('ps rows are read with their padding; anything else is dropped',()=>{
 // Columns as "ps -A -o pid= -o ppid= -o pgid= -o stat= -o lstart=" printed them.
 const text='      1       0       1 Ss   Wed Dec 30 14:14:42 2026\n     44       1      44 S<s  Wed Dec  9 04:01:03 2026\nps: warning\n\n  12 1\n';
 assert.deepEqual(parsePs(text),[
  {pid:1,ppid:0,pgid:1,stat:'Ss',start:when},
  {pid:44,ppid:1,pgid:44,stat:'S<s',start:'Wed Dec  9 04:01:03 2026'},
 ]);
});
test('the tree of the backend is chosen, new process groups included; app, guard and strangers never',()=>{
 const rows=[...base,row(301,300,300),row(302,300,302),row(303,302,302),row(304,303,304)];
 assert.deepEqual(pids(family().update(rows)),[300,301,302,303,304]);
});
test('a child whose parent ended stays known, and so does its group',()=>{
 const f=family();
 f.update([...base,row(302,300,302),row(303,302,302)]);
 // 302 ended: 303 now belongs to pid 1, and later starts 305 in the same group before anything saw them together.
 assert.deepEqual(pids(f.update([...base,row(303,1,302),row(305,1,302)])),[300,303,305]);
 // Even with the backend gone.
 assert.deepEqual(pids(f.update([row(1,0,1),row(100,1,100),row(303,1,302)])),[303]);
});
test('a number used again by another program is not ours',()=>{
 const f=family();
 f.update([...base,row(301,300,300)]);
 assert.deepEqual(pids(f.update([row(1,0,1),row(100,1,100),row(301,1,301,{start:'Wed Dec 30 15:00:00 2026'})])),[]);
 // The emptied group is forgotten too, so a later group with its number is left alone.
 assert.deepEqual(pids(f.update([row(1,0,1),row(999,1,300)])),[]);
});
test('the groups of the app, the guard and pid 1 are never taken, whatever a row says',()=>{
 // A child that has not left the guard's group yet, and one that reports the app's group.
 const rows=[...base,row(301,300,200),row(302,300,100),row(303,300,1)];
 const f=family();
 assert.deepEqual(pids(f.update(rows)),[300,301,302,303]);
 // Their groups must not drag in the app's own processes (101), ps (201) or init.
 assert.deepEqual(pids(f.update([...rows,row(777,1,100),row(778,1,200),row(779,0,1)])),[300,301,302,303]);
 assert.deepEqual(f.remembered().groups,[300]);
});
test('zombies are not counted: they cannot be stopped and have no children',()=>{
 assert.deepEqual(pids(family().update([...base,row(301,300,300,{stat:'Z+'})])),[300]);
});

type Fake={rows:Row[];signals:string[];waits:number};
function fake(rows:Row[],change:(state:Fake,pid:number,signal:string)=>void=()=>{}){
 const state:Fake={rows,signals:[],waits:0};
 return {state,io:{
  list:async()=>state.rows.map(r=>({...r})),
  signal:(pid:number,signal:string)=>{state.signals.push(signal+' '+pid);change(state,pid,signal);if(signal==='SIGKILL')state.rows=state.rows.filter(r=>r.pid!==pid);},
  wait:async()=>{state.waits++;},
 }};
}
test('stopping freezes everything first, catches what was started meanwhile, then kills and checks',async()=>{
 let forked=false;
 const f=fake([...base,row(301,300,301)],(state,pid,signal)=>{
  // 301 starts one more just before it is frozen.
  if(!forked&&signal==='SIGSTOP'&&pid===301){forked=true;state.rows.push(row(309,301,309));}
 });
 assert.equal(await sweep(family(),f.io),true);
 const first=f.state.signals.findIndex(s=>s.startsWith('SIGKILL'));
 assert.deepEqual(f.state.signals.slice(0,first).sort(),['SIGSTOP 300','SIGSTOP 301','SIGSTOP 309']);
 assert.deepEqual(f.state.signals.slice(first).sort(),['SIGKILL 300','SIGKILL 301','SIGKILL 309']);
 assert.deepEqual(pids(f.state.rows),[1,100,101,200,201,900]);
});
test('a process that does not end is reported, not taken as done',async()=>{
 const f=fake([...base]);
 f.io.signal=(pid,signal)=>{f.state.signals.push(signal+' '+pid);};
 assert.equal(await sweep(family(),f.io),false);
 assert.ok(f.state.signals.includes('SIGKILL 300'));
});
test('when the list cannot be read, what was known is killed and it is not called done',async()=>{
 const f=family();f.update([...base,row(302,300,302)]);
 const signals:string[]=[];
 const done=await sweep(f,{list:async()=>{throw Error('ps');},signal:(pid,signal)=>{signals.push(signal+' '+pid);},wait:async()=>{}});
 assert.equal(done,false);
 for(const expected of ['SIGKILL 300','SIGKILL 302','SIGKILL -300','SIGKILL -302'])assert.ok(signals.includes(expected),expected);
 for(const never of [0,1,100,200,-1,-100,-200,-0])assert.ok(!signals.some(s=>s.endsWith(' '+never)),String(never));
});
