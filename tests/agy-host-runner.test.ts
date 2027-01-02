import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHostRunner,type HostTask} from '../backend/host-runner.js';
function setup(t:import('node:test').TestContext){
 const dir=mkdtempSync(join(tmpdir(),'agy-host-fake-')),folder=join(dir,'work');mkdirSync(folder);
 execFileSync('git',['init'],{cwd:folder,stdio:'ignore'});execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-m','base'],{cwd:folder,stdio:'ignore'});
 const cli=join(dir,'fake.cjs');writeFileSync(cli,`const fs=require('fs'),a=process.argv.slice(2),id='12345678-1234-4234-8234-123456789012';let p='';process.stdin.on('data',s=>p+=s);process.stdin.on('end',()=>{
 if(!a.includes('--no-server')||!a.includes('--dangerously-skip-permissions')||!a.includes('--settings')||a.at(-1)!=='-p=')process.exit(9);
 const m=JSON.parse(p);if(m.event!=='user')process.exit(10);const text=m.message.content;
 const emit=x=>console.log(JSON.stringify(x)),resume=a.includes('--conversation');emit({event:'init',conversation_id:id});
 if(text.includes('WAIT')){const child=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync('child.pid',String(child.pid));setInterval(()=>{},1000);return;}
 if(text.includes('LIMIT')){emit({event:'result',result:{status:'ERROR',conversation_id:id,error:'quota exceeded'}});return;}
 if(text.includes('NORESULT'))return;
 fs.writeFileSync('value.txt','changed');const status=text.includes('REJECT')?'ERROR':'SUCCESS';
 emit({event:'result',result:{status,conversation_id:id,response:'PASS',usage:text.includes('NOMETRICS')?undefined:{input_tokens:resume?10:5,output_tokens:resume?4:2,cache_read_tokens:0}}});
 });`);
 const args:string[][]=[];
 const deps={folder,data:join(dir,'data'),providers:async()=>[{id:'antigravity' as const,name:'AGY',file:process.execPath,args:[]}],spawn:((file:string,a:string[],opts:object)=>{args.push(a);return spawn(file,[cli,...a],opts);}) as typeof spawn};
 const task:HostTask={id:'probe',tenant:'one',team:'one',base:'a'.repeat(40),owns:['value.txt'],check:[],agents:[{role:'writer',cli:'antigravity',kind:'worker',model:'gemini-4-hydrogen-low',prompt:'edit'}]};
 t.after(()=>rmSync(dir,{recursive:true,force:true}));return {dir,folder,deps,args,task};
}
test('AGY host worker and coordinator use stdin, resume by ID, and count cumulative usage only once',async t=>{
 const f=setup(t),runner=createHostRunner(f.deps);f.task.coordinator={...f.task.agents[0]!,role:'lead',kind:'team-coordinator'};
 const result=await runner.run(f.task);assert.equal(result.status,'pass',result.reason??'expected pass');assert.equal(result.usage.tokens,21);
 assert.equal(f.args.length,3);assert.ok(f.args[2]!.includes('--conversation'));assert.ok(f.args.every(a=>!a.some(s=>s.includes('프로젝트 지침'))));
 assert.ok(result.agents.every(a=>a.session==='12345678-1234-4234-8234-123456789012'));
 const records=readFileSync(join(f.deps.data,'runs.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
 assert.deepEqual(records.map(r=>r.input),[5,5,5]);assert.ok(records.every(r=>r.usd!==null));
});
test('AGY host unknown usage and quota failure cannot start another turn',async t=>{
 const f=setup(t),runner=createHostRunner(f.deps);f.task.agents[0]!.prompt='LIMIT';
 assert.equal((await runner.run(f.task)).status,'waiting');
 const f2=setup(t);f2.task.agents[0]!.prompt='NORESULT';assert.equal((await createHostRunner(f2.deps).run(f2.task)).status,'failed');
 const f3=setup(t);f3.task.agents[0]!.prompt='NOMETRICS';f3.task.agents.push({...f3.task.agents[0]!,role:'second',prompt:'edit'});f3.task.limits={tokens:100};
 assert.equal((await createHostRunner(f3.deps).run(f3.task)).status,'stopped');assert.equal(f3.args.length,1);
});
test('AGY host stop owns its command child and time limit prevents further work',async t=>{
 const f=setup(t),runner=createHostRunner(f.deps);f.task.agents[0]!.prompt='WAIT';f.task.limits={callMs:3500};
 const result=await runner.run(f.task);assert.equal(result.status,'stopped');
 const pid=Number(readFileSync(join(f.folder,'child.pid'),'utf8'));assert.throws(()=>process.kill(pid,0));
});
