// The folder dialog behind the preload's one function. No electron import, so the checks are tested as plain functions.
import {stat} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {navigation} from './policy.js';
type Frame={url:string};
type Caller={sender:unknown;senderFrame:Frame|null};
type Contents={mainFrame:Frame};
type Picked={canceled:boolean;filePaths:string[]};

// The main frame of our own window, showing the local service that runs now. origin is '' while there is none.
export function trustedCaller({sender,senderFrame}:Caller,contents:Contents|undefined,origin:string):boolean{
 return !!contents&&!!origin&&sender===contents&&!!senderFrame&&senderFrame===contents.mainFrame&&navigation(senderFrame.url,origin)==='local';
}
export function startArgument(value:unknown):string|undefined{
 if(value===undefined)return;
 if(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>key==='start')){
  const {start}=value as {start?:unknown};
  if(start===undefined)return;
  if(typeof start==='string'&&start.length<=32767&&!start.includes('\0'))return start;
 }
 throw Error('folder picker: argument refused');
}
// Windows also calls \folder absolute, though it depends on the current drive.
export async function firstFolder(start:string|undefined):Promise<string|undefined>{
 if(!start||!(process.platform==='win32'?/^(?:[a-z]:|[\\/]{2}[^\\/]+)[\\/]/i.test(start):isAbsolute(start)))return;
 try{return (await stat(start)).isDirectory()?resolve(start):undefined;}catch{return;}
}
export function folderPicker({contents,origin,show}:{contents:()=>Contents|undefined;origin:()=>string;show:(start:string|undefined)=>Promise<Picked>}){
 let open=false;
 return async(event:Caller,argument?:unknown):Promise<string|null>=>{
  if(!trustedCaller(event,contents(),origin()))throw Error('folder picker: caller refused');
  const start=startArgument(argument);
  if(open)throw Error('folder picker: already open');
  open=true;
  try{const result=await show(await firstFolder(start));return result.canceled?null:result.filePaths[0]??null;}
  finally{open=false;}
 };
}
