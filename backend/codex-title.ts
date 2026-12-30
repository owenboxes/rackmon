import {constants} from 'node:fs';
import {open,opendir} from 'node:fs/promises';
import {join,isAbsolute,relative} from 'node:path';
import {checkedPath,isSessionRecordId,sameFile} from './pty-token-records.js';

// OSC can span reads. Keep only the current bounded title, never the transcript.
export class CodexTitle {
 private part='';
 read(data:string,report:(prefix:string|undefined,state:'idle'|'busy'|'unknown')=>void){
  for(const c of data){
   if(c==='\x1b'&&!this.part.startsWith('\x1b]')){this.part=c;continue;}
   if(!this.part)continue;
   if(this.part==='\x1b'&&c!==']'){this.part='';continue;}
   if(c==='\x07'||c==='\\'&&this.part.endsWith('\x1b')){
    const title=this.part.replace(/\x1b$/,'');this.part='';
    if(!/^\x1b\][02];/.test(title))continue;
    const match=/^\x1b\][02];([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{5})\.\.\. \| ([A-Za-z ]{1,40})$/i.exec(title);
    report(match?.[1].toLowerCase(),match?.[2]==='Ready'?'idle':['Starting','Working'].includes(match?.[2]??'')?'busy':'unknown');
   }else if(this.part.length<128)this.part+=c;
   else{if(/^\x1b\][02];/.test(this.part))report(undefined,'unknown');this.part='';}
  }
 }
}

async function matches(root:string,path:string,id:string,cwd:string){
 const before=await checkedPath(root,path);
 const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 try{
  const stat=await handle.stat({bigint:true});
  if(!stat.isFile()||!sameFile(before,stat)||!sameFile(stat,await checkedPath(root,path))||stat.nlink!==1n)throw Error();
  const buffer=Buffer.alloc(1024*1024);
  let offset=0;
  while(offset<buffer.length){
   const {bytesRead}=await handle.read(buffer,offset,Math.min(16384,buffer.length-offset),offset);
   if(!bytesRead)break;
   const end=buffer.subarray(offset,offset+bytesRead).indexOf(10);
   if(end>=0){
    const row=JSON.parse(buffer.toString('utf8',0,offset+end));
    if(row?.type!=='session_meta'||row.payload?.id!==id||typeof row.payload.cwd!=='string'||!isAbsolute(row.payload.cwd))throw Error();
    if(relative(cwd,row.payload.cwd)!=='')return false;
    // A forged Ready must not close a terminal with an unfinished turn.
    const size=Number(stat.size),start=Math.max(0,size-buffer.length);
    if(!Number.isSafeInteger(size))throw Error();
    const tail=await handle.read(buffer,0,size-start,start);
    if(tail.bytesRead!==size-start||buffer[tail.bytesRead-1]!==10)throw Error();
    const lines=buffer.toString('utf8',0,tail.bytesRead).split(/\r?\n/);
    for(let i=lines.length-2;i>0;i--){
     if(!lines[i])continue;
     const event=JSON.parse(lines[i]);
     if(event.type!=='event_msg')continue;
     if(event.payload?.type==='task_started')throw Error();
     if(event.payload?.type==='task_complete'){
      const after=await checkedPath(root,path);
      if(!sameFile(stat,after)||after.size!==stat.size||after.mtimeNs!==stat.mtimeNs)throw Error();
      return true;
     }
    }
    throw Error();
   }
   offset+=bytesRead;
  }
  throw Error();
 }finally{await handle.close();}
}

export async function codexSession(root:string|undefined,prefix:string,cwd:string){
 if(!root||prefix.length!==29||!isSessionRecordId(prefix+'0000000'))return;
 const sessions=join(root,'sessions');
 let remaining=10000,result:string|undefined;
 async function visit(dir:string,depth:number){
  await checkedPath(dir);
  for await(const item of await opendir(dir)){
   if(--remaining<0)throw Error();
   const path=join(dir,item.name);
   if(depth<3){
    if((depth===0?/^\d{4}$/:/^\d{2}$/).test(item.name)&&item.isDirectory())await visit(path,depth+1);
    continue;
   }
   const id=item.name.slice(-42,-6);
   if(!item.name.startsWith('rollout-')||!item.name.endsWith('-'+id+'.jsonl')||!id.startsWith(prefix)||!isSessionRecordId(id))continue;
   if(!item.isFile())throw Error();
   if(await matches(sessions,path,id,cwd)){
    if(result)throw Error();
    result=id;
   }
  }
 }
 try{await visit(sessions,0);return result;}catch{return;}
}
