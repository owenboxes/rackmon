import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {constants} from 'node:fs';
import {access,chmod,copyFile,lstat,mkdtemp,open,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {promisify} from 'node:util';
import {APP_ID,PRODUCT} from './product.js';
import {UpdatePermissionError,type UpdateState} from './updates.js';

const bundle=resolve(process.execPath,'../../..');
const prefix='.desktop-update-';
const run=promisify(execFile);
const exists=(path:string)=>access(path).then(()=>true,()=>false);

export async function manualReason(path=bundle):Promise<UpdateState['manual']>{
 if(path.startsWith('/Volumes/')||path.includes('/AppTranslocation/'))return 'location';
 try{
  for(const target of [dirname(path),path])await access(target,constants.W_OK|constants.X_OK);
 }catch{return 'permission';}
}

// Thin 64-bit Mach-O is little-endian on both supported chips. Universal
// binaries have a big-endian table of fat_arch or fat_arch_64 records.
// Read just the header so end users don't need the Xcode tools for lipo.
export function matchesArchitecture(header:Buffer,arm:boolean){
 if(header.length<8)return false;
 const cpu=arm?0x0100000c:0x01000007;
 if(header.readUInt32LE()===0xfeedfacf)return header.readUInt32LE(4)===cpu;
 const magic=header.readUInt32BE(),count=header.readUInt32BE(4);
 const size=magic===0xcafebabe?20:magic===0xcafebabf?32:0;
 if(!size||8+count*size>header.length)return false;
 for(let i=0;i<count;i++)if(header.readUInt32BE(8+i*size)===cpu)return true;
 return false;
}

async function validate(next:string,version:string,arm:boolean){
 if(!(await lstat(next)).isDirectory())throw Error('missing bundle');
 const plist=async(key:string)=>(await run('/usr/libexec/PlistBuddy',['-c','Print :'+key,join(next,'Contents/Info.plist')])).stdout.trim();
 if(await plist('CFBundleIdentifier')!==APP_ID||await plist('CFBundleShortVersionString')!==version||
    await plist('CFBundleExecutable')!==PRODUCT)throw Error('unexpected bundle');
 const binary=join(next,'Contents/MacOS',PRODUCT);
 const file=await open(binary,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const {buffer,bytesRead}=await file.read(Buffer.alloc(4096));
  if(!matchesArchitecture(buffer.subarray(0,bytesRead),arm))throw Error('unexpected architecture');
 }finally{await file.close();}
 const attributes=await run('/usr/bin/xattr',['-r',next],{maxBuffer:16*1024*1024});
 if(attributes.stdout.includes('com.apple.quarantine'))throw Error('quarantined');
 await run('/usr/bin/codesign',['--verify','--deep','--strict',next]);
}

// A crash when adding the helper PID must not truncate the recovery record.
async function writeReceipt(data:string,record:object){
 const file=receipt(data);
 await writeFile(file+'.new',JSON.stringify(record),{mode:0o600,flush:true});
 await rename(file+'.new',file);
}
const receipt=(data:string)=>join(data,'pending-mac-update.json');
async function sameStage(stage:string,ino:string){
 const info=await lstat(stage,{bigint:true}).catch(()=>undefined);
 return info?.isDirectory()&&String(info.ino)===ino&&
  (process.platform==='win32'||Number(info.uid)===process.getuid!()&&(info.mode&0o077n)===0n);
}
async function clean(stage:string,data:string,ino:string){
 // The helper may have taken time to exit. A replacement at this name is not ours.
 if(!await sameStage(stage,ino))return;
 // Electron's recursive fs can descend into candidate.app/Contents/Resources/app.asar.
 // Use the OS for this one directory without disabling ASAR for the running app.
 if(process.platform==='darwin')await run('/bin/rm',['-rf','--',stage]);
 else await rm(stage,{recursive:true,force:true,maxRetries:3,retryDelay:100});
 await rm(receipt(data),{force:true});
}

// The receipt names only our private sibling, never an arbitrary cleanup path.
// After a power loss the installed bundle is either old or new, never missing.
export async function recoverMac(data:string,current:string,installed=bundle){
 const pending=await readFile(receipt(data),'utf8').catch(()=>'');
 if(!pending)return;
 const record=JSON.parse(pending);
 const {name,target,version,ino,pid}=record;
 if(target!==installed||typeof name!=='string'||!/^\.desktop-update-[a-zA-Z0-9]{6}$/.test(name))return;
 const stage=join(dirname(installed),name);
 if(!await sameStage(stage,ino))return;
 const marker=join(stage,'started');
 const alive=()=>{
  if(!Number.isSafeInteger(pid)||pid<=1)return false;
  try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code!=='ESRCH';}
 };
 if(version===current&&!await exists(join(stage,'failed'))){
  try{await writeFile(marker,'ready',{flag:'wx'});}
  catch{
   // The helper won the timeout race. Leave the lock for the restored app.
   if(alive()&&await readFile(marker,'utf8').catch(()=>'')!=='ready')return 'late';
  }
 }
 const permission=await exists(join(stage,'permission'));
 const failed=version!==current||await exists(join(stage,'failed'));
 // Delivery is independent of removal. A locked folder must not replay a failure.
 const notify=failed&&!record.reported;
 if(notify)await writeReceipt(data,{...record,reported:true});
 // Allow the successful swap to observe the marker. If the helper is still
 // alive, preserve the receipt and retry cleanup on the next launch.
 for(let i=0;i<(failed?10:100)&&alive();i++)await pause(50);
 // If even rollback was denied, candidate.app is the only backup.
 if(!alive()&&!(failed&&version===current)){
  try{await clean(stage,data,ino);}
  catch(error){
   await writeReceipt(data,{...record,reported:failed,cleanupError:(error as NodeJS.ErrnoException).code});
  }
 }
 if(notify)return {phase:'failed' as const,version,code:'install-failed' as const,manual:permission?'permission' as const:undefined};
}

export async function prepareMac(zip:string,version:string,assets:string,data:string,guard:number,arm:boolean){
 let stage:string|undefined,ino:string|undefined;
 try{
  stage=await mkdtemp(join(dirname(bundle),prefix));
  await chmod(stage,0o700);
  ino=String((await lstat(stage,{bigint:true})).ino);
  const record={name:basename(stage),target:bundle,version,ino};
  await writeReceipt(data,record);
  const unpack=join(stage,'unpack');
  await run('/usr/bin/ditto',['-x','-k',zip,unpack]);
  const next=join(unpack,PRODUCT+'.app');
  await validate(next,version,arm);
  await rename(next,join(stage,'candidate.app'));
  const helper=join(stage,'swap');
  await copyFile(join(assets,'mac-swap'),helper);
  await chmod(helper,0o700);
  const proc=spawn(helper,[bundle,String(process.pid),String(guard)],{cwd:stage,detached:true,stdio:['pipe','ignore','ignore']});
  proc.stdin.on('error',()=>{});
  await once(proc,'spawn');
  proc.unref();
  try{await writeReceipt(data,{...record,pid:proc.pid});}catch(error){proc.stdin.destroy();throw error;}
  const dir=stage;
  return {
   arm:()=>new Promise<void>((ok,fail)=>proc.stdin.end('Y',(error?:Error)=>error?fail(error):ok())),
   cancel:async()=>{proc.stdin.destroy();await clean(dir,data,record.ino);}
  };
 }catch(error){
  if(stage&&ino)await clean(stage,data,ino).catch(()=>{});
  if(['EPERM','EACCES','EROFS'].includes((error as NodeJS.ErrnoException).code??''))throw new UpdatePermissionError();
  throw error;
 }
}
