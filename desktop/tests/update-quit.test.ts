import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {HoldAnswers,programIds,quitWhenUpdated,UPDATE_WAIT,type Answer} from '../update-stop.js';
import {Background} from '../background.js';
import {reportActivity} from '../service-status.js';

function wait(answers:(Answer|(()=>Answer))[],confirm=false){
 const sent:string[]=[],shown:string[][]=[],world={clock:0,asked:0,left:0};
 const ports={send:(line:string)=>{sent.push(line);},show:(ids:string[])=>{shown.push(ids);},now:()=>world.clock,
  answer:async()=>{const next=answers.shift();assert.ok(next!==undefined,'no more answers');return typeof next==='function'?next():next;},
  confirmUnknown:async()=>{world.asked++;return confirm;}};
 const quit=()=>quitWhenUpdated(ports,()=>{world.left++;});
 return {ports,quit,sent,shown,world};
}
const held=/^hold \d+$/;

test('the app leaves only after a status that answers the hold says nothing is updating',async()=>{
 const f=wait([{updating:['codex']},{updating:['codex']},{updating:[]}]);
 assert.equal(await f.quit(),true);
 assert.deepEqual([f.world.left,f.world.asked,f.sent.length,f.shown],[1,0,1,[['codex'],['codex']]]);
 assert.match(f.sent[0]!,held);
});

test('a status sent before the hold does not answer it',async()=>{
 const answers=new HoldAnswers();
 const next=answers.next(2,500);
 // Rows of the poll, and of an earlier hold, may still be on their way.
 answers.row(undefined,[]);answers.row(0,[]);answers.row(1,[]);
 answers.row(2,['codex','C:/Users/someone/tool.exe','constructor']);
 assert.deepEqual(await next,{updating:['codex']});
 assert.equal(await answers.next(3,5),'silent');
 const dying=answers.next(4,500);answers.gone();
 assert.equal(await dying,'gone');
 assert.equal(await answers.next(5,500),'gone');
});

test('an unknown status is not taken as no update: the user is asked, and may still quit',async()=>{
 for(const answer of ['silent',{updating:undefined}] as const){
  const stay=wait([answer],false);
  assert.equal(await stay.quit(),false);
  assert.deepEqual([stay.world.left,stay.world.asked,stay.sent.at(-1)],[0,1,'release']);
  const go=wait([answer],true);
  assert.equal(await go.quit(),true);
  assert.deepEqual([go.world.left,go.sent.includes('release')],[1,false]);
 }
});

test('a backend that died does not keep the app open',async()=>{
 const f=wait([{updating:['codex']},'gone']);
 assert.equal(await f.quit(),true);
 assert.deepEqual([f.world.left,f.world.asked],[1,0]);
});

test('an update once seen is waited for through silence, but not past its time limit',async()=>{
 const f=wait([{updating:['codex']},'silent',{updating:undefined},()=>{f.world.clock=UPDATE_WAIT+1;return 'silent';}]);
 assert.equal(await f.quit(),true);
 assert.deepEqual([f.world.left,f.world.asked],[1,0]);
 assert.ok(UPDATE_WAIT>15*60000,'longer than an update may take');
});

test('the hold is undone when leaving fails',async()=>{
 const f=wait([{updating:[]}]);
 await assert.rejects(quitWhenUpdated(f.ports,async()=>{throw Error('installer');}));
 assert.equal(f.sent.at(-1),'release');
 const broken=wait([()=>{throw Error('broken pipe');}]);
 await assert.rejects(broken.quit());
 assert.equal(broken.sent.at(-1),'release');
});

test('only ids of the fixed list are read from a status row',()=>{
 assert.deepEqual(programIds(['claude','codex','antigravity','opencode','copilot','toString',7,null]),['claude','codex','antigravity','opencode','copilot']);
 assert.equal(programIds(undefined),undefined);
 assert.equal(programIds('codex'),undefined);
});

test('a running update keeps the PC awake but is not a task to stop',()=>{
 const blockers:string[]=[],b=new Background({start:()=>{blockers.push('start');return 1;},stop:()=>{blockers.push('stop');}});
 b.update(1,['codex']);
 assert.deepEqual([b.others,b.needsConfirmation,blockers],[0,false,['start']]);
 b.update(3,['codex']);
 assert.deepEqual([b.others,b.needsConfirmation],[2,true]);
 // A row that does not say keeps what was last known.
 b.update(1);
 assert.deepEqual(b.updating,['codex']);
 b.unknown();
 assert.equal(b.needsConfirmation,true);
 b.update(0,[]);
 assert.deepEqual([b.updating,blockers],[[],['start','stop']]);
});

test('the status row says what is updating when it is sent, also when the count is unknown',async()=>{
 const rows:unknown[]=[],state={updating:[] as string[],held:0};
 const updates=()=>({updating:[...state.updating],held:state.held});
 await reportActivity(async()=>{state.updating=['codex'];state.held=4;return 1;},row=>rows.push(row),updates);
 await reportActivity(async()=>{throw Error('unreadable');},row=>rows.push(row),updates);
 assert.deepEqual(rows,[{type:'status',count:1,updating:['codex'],held:4},{type:'status',unknown:true,updating:['codex'],held:4}]);
});
