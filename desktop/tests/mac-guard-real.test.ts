// The guard with real processes: they must all be gone however the app ends. That needs ps and process groups, so it
// runs on a mac (or Linux) only; on Windows job-guard.exe has that work (lifecycle.test.ts). What the bundled guard
// refuses is checked everywhere.
import {test,before,after} from 'node:test';
import {strict as assert} from 'node:assert';
import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {rolldown} from 'rolldown';

const skip=process.platform==='win32';
let dir='';
const idle='setInterval(()=>{},1000)';
// The backend: one plain child, and a detached one (its own session) that starts another and may then leave it behind.
const backend=`const {spawn}=require('node:child_process');
const idle=${JSON.stringify(idle)};
const plain=spawn(process.execPath,['-e',idle],{stdio:'ignore'});
const middle=spawn(process.execPath,['-e',"const c=require('node:child_process').spawn(process.execPath,['-e',"+JSON.stringify(idle)+"],{stdio:'ignore',detached:true});process.send(c.pid);process.on('message',()=>process.exit(0));setInterval(()=>{},1000)"],{stdio:['ignore','ignore','ignore','ipc'],detached:true});
middle.once('message',deep=>console.log(JSON.stringify({backend:process.pid,plain:plain.pid,middle:middle.pid,deep})));
process.stdin.on('data',text=>{if(String(text).includes('orphan'))middle.send('go');if(String(text).includes('quit'))process.exit(7);});`;
// Stands for the app: the guard's parent, which is what the guard watches.
const app=`const {spawn}=require('node:child_process');
const [guard,backend]=process.argv.slice(2);
const child=spawn(process.execPath,[guard,String(process.pid),process.execPath,backend],{stdio:'pipe',detached:true});
process.stdin.on('data',text=>{if(String(text).includes('term'))child.kill();else child.stdin.write(text);});
child.stdout.pipe(process.stdout);child.stderr.resume();
child.on('exit',code=>{console.log(JSON.stringify({guardExit:code}));});
setInterval(()=>{},1000);
console.log(JSON.stringify({guard:child.pid}));`;

before(async()=>{
 dir=await mkdtemp(join(tmpdir(),'aw-mac-guard-'));
 const bundle=await rolldown({input:resolve('job-guard.ts'),platform:'node',resolve:{extensionAlias:{'.js':['.ts','.js']}}});
 try{await bundle.write({file:join(dir,'job-guard.mjs'),format:'es',codeSplitting:false});}finally{await bundle.close();}
 await writeFile(join(dir,'backend.cjs'),backend);await writeFile(join(dir,'app.cjs'),app);
});
after(async()=>{if(dir)await rm(dir,{recursive:true,force:true});});

const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
async function gone(pids:number[]){for(let i=0;i<200&&pids.some(alive);i++)await delay(50);assert.deepEqual(pids.filter(alive),[],'every process of the tree must end');}

async function start(){
 const parent=spawn(process.execPath,[join(dir,'app.cjs'),join(dir,'job-guard.mjs'),join(dir,'backend.cjs')],{cwd:dir,stdio:'pipe'});
 let errors='';parent.stderr.on('data',chunk=>errors+=chunk);
 const rows:Record<string,number>[]=[];createInterface({input:parent.stdout}).on('line',line=>{try{rows.push(JSON.parse(line));}catch{}});
 const row=async(key:string)=>{for(let i=0;i<200;i++){const found=rows.find(r=>key in r);if(found)return found;await delay(50);}throw Error('no '+key+' row: '+errors);};
 const {guard}=await row('guard'),tree=await row('deep');
 const pids=[guard!,tree.backend!,tree.plain!,tree.middle!,tree.deep!];
 assert.deepEqual(pids.filter(alive),pids);
 // A stranger started next to them must survive.
 const stranger=spawn(process.execPath,['-e',idle],{stdio:'ignore',detached:true});
 // Longer than one look of the guard, so that it has seen the whole tree.
 await delay(2500);
 const end=()=>{for(const pid of [...pids,parent.pid!,stranger.pid!])try{process.kill(pid,'SIGKILL');}catch{}};
 return {parent,row,tree,pids,stranger,end};
}

test('the app is killed: the whole tree ends, detached children too, and nothing else',{skip,timeout:60000},async()=>{
 const run=await start();
 try{run.parent.kill('SIGKILL');await gone(run.pids);assert.equal(alive(run.stranger.pid!),true);}finally{run.end();}
});
test('a child left behind by its parent is still stopped when the app is killed',{skip,timeout:60000},async()=>{
 const run=await start();
 try{run.parent.stdin.write('orphan\n');await gone([run.tree.middle!]);assert.equal(alive(run.tree.deep!),true);
  run.parent.kill('SIGKILL');await gone(run.pids);}finally{run.end();}
});
test('the backend ends: its code is returned and what it left is stopped',{skip,timeout:60000},async()=>{
 const run=await start();
 try{run.parent.stdin.write('quit\n');assert.equal((await run.row('guardExit')).guardExit,7);await gone(run.pids);}finally{run.end();}
});
test('the guard is told to stop (child.kill): it ends the tree first',{skip,timeout:60000},async()=>{
 const run=await start();
 try{run.parent.stdin.write('term\n');await gone(run.pids);}finally{run.end();}
});
const exitOf=async(...args:string[])=>(await once(spawn(process.execPath,[join(dir,'job-guard.mjs'),...args],{stdio:'ignore'}),'exit'))[0];
test('the bundled guard refuses to start without a program, or for a pid that is not its parent',{timeout:20000},async()=>{
 assert.equal(await exitOf(),2);
 assert.equal(await exitOf(String(process.pid)),2);
 assert.equal(await exitOf('999999',process.execPath,'-e',idle),3);
});
test('where processes cannot be listed (here: no ps) it starts nothing',{skip:process.platform!=='win32',timeout:20000},async()=>{
 assert.equal(await exitOf(String(process.pid),process.execPath,'-e',idle),4);
});
