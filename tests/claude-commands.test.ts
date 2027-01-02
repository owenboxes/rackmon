import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {commandList,createClaudeCommandsReader} from '../backend/claude-commands.js';

test('initialize commands are filtered, bounded, deduplicated and redacted',()=>{
  const result=commandList([{name:'context',builtin:true,description:'one\ntwo',argumentHint:'a'.repeat(200)},
    {name:'compact',builtin:true},{name:'code-review',builtin:true},{name:'model',builtin:true},{name:'project:skill',source:'project',description:'person@example.invalid'},
    {name:'user-command',source:'user'},{name:'external',source:'plugin'},{name:'bad name',source:'user'},{name:'context',source:'user'},
    {name:'x'.repeat(65),source:'project'},{name:'ignored',builtin:true,source:'user'}]);
  assert.deepEqual(result.map(c=>c.name),['context','compact','code-review','project:skill','user-command']);assert.equal(result[0].about,'one two');assert.equal(result[0].hint.length,100);assert.equal(result[3].about,'***');assert.equal(result[3].kind,'custom');
});
function fixture(script:string,timeoutMs=1000){
  const folder=mkdtempSync(join(tmpdir(),'commands-list-')),path=join(folder,'cli.cjs');writeFileSync(path,script);
  const children=new Set<number>(),helpers=new Map<number,number>(),argsSeen:string[][]=[],inputs:string[]=[];let calls=0;
  const reader=createClaudeCommandsReader({timeoutMs,providers:async()=>[{id:'claude-code',name:'Claude',file:process.execPath,args:[]}],
    spawn:((file:string,args:string[],options:object)=>{calls++;argsSeen.push(args);const child=spawn(file,[path,...args],options);children.add(child.pid!);child.once('close',()=>children.delete(child.pid!));let buffer='';child.stdout!.on('data',(b:Buffer)=>{buffer+=b.toString();let at;while((at=buffer.indexOf('\n'))>=0){try{const e=JSON.parse(buffer.slice(0,at));if(e.type==='helper')helpers.set(e.pid,child.pid!);}catch{}buffer=buffer.slice(at+1);}});const input=child.stdin!,end=input.end.bind(input);input.end=((text:string)=>{inputs.push(text);return end(text);}) as typeof input.end;return child;}) as typeof spawn,
    processList:async()=>[{pid:process.pid,parent:process.ppid,start:'1'},...[...children,...helpers.keys()].filter(pid=>{try{process.kill(pid,0);return true;}catch{return false;}}).map(pid=>({pid,parent:helpers.get(pid)??process.pid,start:helpers.has(pid)?'3':'2'}))]});
  return {folder,reader,argsSeen,inputs,get calls(){return calls;},children,helpers,clean:()=>{for(const pid of helpers.keys())try{process.kill(pid,'SIGKILL');}catch{}rmSync(folder,{recursive:true,force:true});}};
}
const response=`let raw='';process.stdin.on('data',b=>raw+=b);process.stdin.on('end',()=>{const request=JSON.parse(raw);console.log(JSON.stringify({type:'control_response',response:{request_id:request.request_id,subtype:'success',response:{commands:[{name:'context',builtin:true},{name:'model',builtin:true}]}}}));});`;
test('discovery uses initialize without a user turn, disables hooks and shares a folder cache',async()=>{
  const f=fixture(response);try{const [a,b]=await Promise.all([f.reader(f.folder),f.reader(f.folder)]);assert.deepEqual(a,b);assert.deepEqual(a.map(c=>c.name),['context']);assert.equal(f.calls,1);assert.ok(f.argsSeen[0].includes('--dangerously-skip-permissions'));assert.deepEqual(JSON.parse(f.argsSeen[0][f.argsSeen[0].indexOf('--settings')+1]),{disableAllHooks:true});assert.deepEqual(JSON.parse(f.inputs[0]).request,{subtype:'initialize'});assert.equal(JSON.parse(f.inputs[0]).type,'control_request');a[0].name='mutated';assert.equal((await f.reader(f.folder))[0].name,'context');assert.equal(f.calls,1);}finally{f.clean();}
});
test('discovery timeout kills its process and failures are never cached',async()=>{
  const f=fixture('process.stdin.resume();setInterval(()=>{},1000);',100);try{for(let i=0;i<2;i++)await assert.rejects(f.reader(f.folder),/목록/);assert.equal(f.calls,2);for(const pid of f.children)assert.throws(()=>process.kill(pid,0));}finally{f.clean();}
});
test('discovery output has an upper bound',async()=>{
  const f=fixture("process.stdin.resume();process.stdout.write('x'.repeat(2**20+1));setInterval(()=>{},1000);",2000);try{await assert.rejects(f.reader(f.folder),/목록/);for(const pid of f.children)assert.throws(()=>process.kill(pid,0));}finally{f.clean();}
});
test('discovery ends the helper tree even when initialize has already exited',async()=>{
  const f=fixture(response.replace("console.log(JSON.stringify", "const helper=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});helper.unref();console.log(JSON.stringify({type:'helper',pid:helper.pid}));console.log(JSON.stringify"));
  try{assert.equal((await f.reader(f.folder)).length,1);assert.equal(f.helpers.size,1);for(const pid of f.helpers.keys())assert.throws(()=>process.kill(pid,0));}finally{f.clean();}
});
