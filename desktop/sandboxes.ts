import {execFile} from 'node:child_process';
import {readdir,readFile,lstat} from 'node:fs/promises';
import {join} from 'node:path';
export type Run=(args:string[])=>Promise<string>;
export const sbx:Run=args=>new Promise((accept,reject)=>execFile('sbx',args,{windowsHide:true,timeout:60000,maxBuffer:1024*1024},(error,out)=>error?reject(Error('샌드박스를 확인하지 못했어요.')):accept(out)));
// Called from Electron, before spawning the job guard. Never restart a shared daemon.
export async function prepareDaemon(run:Run=sbx){
 const status=async()=>JSON.parse(await run(['daemon','status','--format','json'])).status;
 const before=await status();if(before==='running')return;
 if(before!=='stopped')throw Error('샌드박스 관리 프로그램의 상태를 확인하세요.');
 await run(['daemon','start','--detach']);
 if(await status()!=='running')throw Error('샌드박스 관리 프로그램을 시작하지 못했어요.');
}
export class DaemonPreparation {
 ready=false;problem=false;private pending:Promise<void>|undefined;
 constructor(private prepare:()=>Promise<void>,private changed:(ready:boolean)=>void){}
 retry(){return this.pending??=(async()=>{
  try{await this.prepare();this.ready=true;this.problem=false;}catch{this.ready=false;this.problem=true;}
  this.changed(this.ready);
 })().finally(()=>{this.pending=undefined;});}
}
// Desktop-only adapter at Sandbox's two launch boundaries; no backend code is changed.
// Both methods must stay guarded if Sandbox's internals change (covered with a real Sandbox and a fake launcher).
export function guardSandboxLaunch(prototype:object,ready:()=>boolean){
 type Method=(this:unknown,...args:unknown[])=>unknown;
 const target=prototype as {run:Method;execute:Method},run=target.run,execute=target.execute;
 const check=()=>{if(!ready())throw Error('샌드박스를 준비하지 못했어요. 잠시 뒤 다시 시도해 주세요.');};
 target.run=async function(...args){check();return run.apply(this,args);};
 target.execute=function(...args){check();return execute.apply(this,args);};
 return ()=>{target.run=run;target.execute=execute;};
}
export async function cleanupSandboxes(roots:string[],run:Run=sbx){
 const owned=new Set<string>();
 for(const root of new Set(roots)){
  const dir=join(root,'sandboxes');let entries;
  try{if((await lstat(dir)).isSymbolicLink())continue;entries=await readdir(dir,{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
  for(const entry of entries){const name=/^(aw-[a-f0-9]{32})(?:\.creating)?$/.exec(entry.name)?.[1];
   if(name&&entry.isFile()&&await readFile(join(dir,entry.name),'utf8')===name)owned.add(name);
  }
 }
 if(!owned.size)return;
 const rows:unknown=JSON.parse(await run(['ls','--format','json']));
 if(!Array.isArray(rows)||!rows.every(r=>typeof r.name==='string'&&['running','stopped'].includes(r.status)))throw Error('샌드박스 상태를 확인하지 못했어요.');
 for(const name of [...owned].sort())if(rows.some(r=>r.name===name&&r.status==='running'))await run(['stop',name]);
}
