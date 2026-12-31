import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Admission,shareAdmission} from '../backend/admission.js';
const GB=2**30;
if(process.argv[2]==='project-child'){
 const admission=new Admission(process.argv[3],async()=>'running',()=>({freeBytes:12*GB,cpus:16}),5000,process.argv[4]);
 process.on('message',async()=>{const result=await admission.reserve({tenant:'same',teamsRunning:1});process.send!(result);});process.send!('ready');
}else{
 test('all projects share memory but same tenant ids keep independent team limits',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'aw-project-admission-'));
  try{
   const capacity=()=>({freeBytes:32*GB,cpus:32});shareAdmission(join(dir,'a'),dir);shareAdmission(join(dir,'b'),dir);
   const a=new Admission(join(dir,'a'),async()=>'running',capacity),b=new Admission(join(dir,'b'),async()=>'running',capacity);
   assert.equal((await a.reserve({tenant:'same',teamsRunning:1})).ok,true);
   assert.equal((await b.reserve({tenant:'same',teamsRunning:1})).ok,true);
   assert.equal((await a.reserve({tenant:'same',teamsRunning:1})).ok,false);
   const c=new Admission(dir,async()=>'running',()=>({freeBytes:12*GB,cpus:32}),5000,'c');
   assert.equal((await c.reserve({tenant:'same',teamsRunning:1})).ok,false);
  }finally{await rm(dir,{recursive:true,force:true});}
 });
 test('two processes in separate projects cannot oversubscribe the shared reservation file',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'aw-project-process-'));const children:ReturnType<typeof fork>[]=[];
  try{
   for(const project of ['a','b']){const child=fork(new URL(import.meta.url),['project-child',dir,project],{execArgv:['--import','tsx'],silent:true});children.push(child);await once(child,'message');}
   const results=children.map(child=>{const result=once(child,'message');child.send('reserve');return result;});
   assert.equal((await Promise.all(results)).filter(([row])=>row.ok).length,1);
  }finally{await Promise.all(children.map(async child=>{const ended=once(child,'exit');child.kill();await ended;}));await rm(dir,{recursive:true,force:true});}
 });
}
