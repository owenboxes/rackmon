import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {lockReady,releaseLock} from './installer-process.js';
test('lock readiness rejects early exit and bounds a silent helper',async()=>{
 for(const code of ['process.exit(7)','setInterval(()=>{},1000)']){
  const child=spawn(process.execPath,['-e',code],{windowsHide:true,stdio:'pipe'});
  try{await assert.rejects(lockReady(child,150));}finally{await releaseLock(child,150);}
 }
});
test('lock readiness collects split output and release handles an already exited helper',async()=>{
 const child=spawn(process.execPath,['-e',"process.stdout.write('loc');setTimeout(()=>process.stdout.write('ked\\n'),20);process.stdin.once('data',()=>process.exit())"],{windowsHide:true,stdio:'pipe'});
 await lockReady(child,3000);await releaseLock(child,3000);await releaseLock(child,150);
});
