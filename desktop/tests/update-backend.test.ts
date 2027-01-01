import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,cp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn,execFile,type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {rolldown} from 'rolldown';
const execute=promisify(execFile);
test('f23 backend really runs a host work, stops it and preserves the project and goal',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'f23-backend-')),data=join(dir,'data'),repo=join(data,'f23-project'),runtime=join(dir,'runtime');let child:ChildProcess|undefined;
 let row:{count?:number;projects?:number;pid?:number;goals?:{id:string}[];type?:string}={};
 const wait=async(ok:()=>boolean)=>{for(let i=0;i<150;i++){if(ok())return;await new Promise(r=>setTimeout(r,100));}throw Error('f23 backend wait: '+JSON.stringify(row));};
 try{
  await mkdir(join(repo,'src'),{recursive:true});await writeFile(join(repo,'src/f23.txt'),'f23\n');
  // The name and address are written into this repository only: the app refuses a goal without them, and a new computer
  // has none of its own.
  for(const args of [['init','-q','-b','main'],['config','user.name','f23'],['config','user.email','f23@example.invalid'],['add','src/f23.txt'],['commit','-qm','f23']])await execute('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,windowsHide:true});
  const bundle=await rolldown({input:resolve('tests/update-backend.ts'),platform:'node',external:['ws','node-pty'],resolve:{extensionAlias:{'.js':['.ts','.js']}}});await bundle.write({dir:runtime,format:'es',preserveModules:true,preserveModulesRoot:resolve('..'),entryFileNames:'[name].mjs'});await bundle.close();
  await cp(resolve('build/runtime/node_modules'),join(runtime,'node_modules'),{recursive:true});await cp(resolve('../config'),join(runtime,'config'),{recursive:true});
  const launch=()=>{row={};child=spawn(process.execPath,[join(runtime,'desktop/tests/update-backend.mjs'),data],{windowsHide:true,stdio:'pipe'});child.stderr!.resume();createInterface({input:child.stdout!}).on('line',line=>{try{row=JSON.parse(line);}catch{}});};
  launch();await wait(()=>row.projects===1);child!.stdin!.write('start\n');await wait(()=>row.count===1&&!!row.pid);const pid=row.pid!,goal=row.goals![0].id;
  const exited=once(child!,'exit');child!.stdin!.write('quit\n');assert.equal((await exited)[0],0);assert.throws(()=>process.kill(pid,0));
  launch();await wait(()=>row.projects===1);assert.equal(row.count,0);assert.equal(row.goals![0].id,goal);const closed=once(child!,'exit');child!.stdin!.write('quit\n');assert.equal((await closed)[0],0);
 }finally{if(child&&child.exitCode===null)child.kill();await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
});
