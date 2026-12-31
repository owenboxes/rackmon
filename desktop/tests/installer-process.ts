import type {ChildProcess} from 'node:child_process';
export function lockReady(child:ChildProcess,timeout=10000):Promise<void>{
 return new Promise((resolve,reject)=>{
  let text='';const finish=(error?:Error)=>{clearTimeout(timer);child.stdout?.off('data',data);child.off('exit',exit);child.off('error',fail);error?reject(error):resolve();};
  const data=(chunk:Buffer)=>{text+=String(chunk);if(text.includes('locked'))finish();};
  const exit=()=>finish(Error('lock helper exited before ready')),fail=(error:Error)=>finish(error);
  const timer=setTimeout(()=>finish(Error('lock helper readiness timed out')),timeout);
  child.stdout?.on('data',data);child.once('exit',exit);child.once('error',fail);
  if(child.exitCode!==null||child.signalCode!==null)exit();
 });
}
export async function releaseLock(child:ChildProcess,timeout=10000):Promise<void>{
 if(child.exitCode!==null||child.signalCode!==null)return;
 await new Promise<void>((resolve,reject)=>{
  let forced=false;
  const finish=(error?:Error)=>{clearTimeout(timer);child.off('exit',exit);child.off('error',fail);child.stdin?.off('error',ignore);error?reject(error):resolve();};
  const exit=()=>finish(),fail=(error:Error)=>finish(error),ignore=()=>{};
  let timer=setTimeout(function expire(){if(forced){finish(Error('lock helper exit timed out'));return;}forced=true;child.kill();timer=setTimeout(expire,timeout);},timeout);
  child.once('exit',exit);child.once('error',fail);child.stdin?.on('error',ignore);child.stdin?.end('\n');
 });
}
