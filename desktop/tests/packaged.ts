import {cp,mkdtemp,realpath,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,relative,isAbsolute} from 'node:path';
import {strict as assert} from 'node:assert';
import {listPackage} from '@electron/asar';
import {PRODUCT} from '../product.js';
export const root=resolve('..');
export const inside=(parent:string,path:string)=>{const rel=relative(parent,path);return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..\\')&&!rel.startsWith('../');};
// The packaged app is tested only as a copy that cannot borrow anything from the repository.
export async function copyApp(){
 const dir=await realpath(await mkdtemp(join(tmpdir(),'aw-app-'))),app=join(dir,'app');
 const remove=()=>rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});
 try{
  assert.equal(inside(await realpath(root),dir),false,'the copy must be outside the repository');
  for(let at=dir;;at=dirname(at)){await assert.rejects(access(join(at,'node_modules')),'no parent folder of the copy may hold packages');if(dirname(at)===at)break;}
  await cp(resolve('release/win-unpacked'),app,{recursive:true});
  assert.ok(listPackage(join(app,'resources/app.asar'),{isPack:false}).some(name=>name.replaceAll('\\','/')==='/build/preload.cjs'),'the packaged app carries the preload');
 }catch(error){await remove();throw error;}
 return {exe:join(app,PRODUCT+'.exe'),runtime:join(app,'resources/runtime'),remove};
}
// Temporary user folders, and a PATH with only Windows itself (and the given folder): no node, no packages.
export function isolatedEnv(dir:string):Record<string,string>{
 const drop=['path','node_path','node_options','electron_run_as_node'],windows=process.env.SystemRoot??'C:\\Windows';
 return {...Object.fromEntries(Object.entries(process.env).filter((row):row is [string,string]=>typeof row[1]==='string'&&!drop.includes(row[0].toLowerCase()))),PATH:[dir,join(windows,'System32'),windows].join(';'),LOCALAPPDATA:dir,APPDATA:dir};
}
