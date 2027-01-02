import {trustedCaller} from './folder.js';
export type UpdateCode='no-update'|'check-failed'|'download-failed'|'file-invalid'|'install-failed'|'installed-only';
export type UpdateState={current:string;automatic:boolean;phase:'idle'|'checking'|'current'|'available'|'downloading'|'downloaded'|'installing'|'failed';version?:string;notes?:string;progress?:number;manual?:'location'|'permission';code?:UpdateCode};
type Release={version:string;notes:string};
export function newerStable(next:string,current:string){
 const parse=(v:string)=>/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v)?v.split('.').map(BigInt):undefined;
 const a=parse(next),b=parse(current);if(!a||!b)return false;
 for(let i=0;i<3;i++){if(a[i]!==b[i])return a[i]!>b[i]!;}return false;
}
export class UpdatePermissionError extends Error{}
export class Updates{
 value:UpdateState;
 private retry?:ReturnType<typeof setTimeout>;
 constructor(current:string,private driver:{
  check:()=>Promise<Release|null>;download:()=>Promise<void>;verify:()=>Promise<void>;install:()=>Promise<boolean>;
  manual?:()=>Promise<UpdateState['manual']>;open?:()=>Promise<void>;
 },private save:(automatic:boolean)=>Promise<void>,automatic=true){this.value={current,automatic,phase:'idle'};}
 async state(automatic?:boolean){
  if(automatic!==undefined){
   await this.save(automatic);
   const enable=automatic&&!this.value.automatic;
   this.value={...this.value,automatic};
   if(!automatic)clearTimeout(this.retry);
   if(enable)void this.automatic();
  }
  return this.value;
 }
 async automatic(){if(this.value.automatic)await this.check(false);}
 async check(manual=true,autoDownload=true){
  if(['checking','downloading','installing'].includes(this.value.phase))return this.value;
  const previous=this.value;
  this.value={current:previous.current,automatic:previous.automatic,phase:'checking'};
  try{
   const release=await this.driver.check();
   if(previous.phase==='downloaded'&&(!release||!newerStable(release.version,previous.version!))){
    return this.value={...previous,automatic:this.value.automatic};
   }
   if(!release||!newerStable(release.version,this.value.current))return this.value={...this.value,phase:'current',code:manual?'no-update':undefined};
   const reason=previous.manual??await this.driver.manual?.();
   this.value={...this.value,...release,phase:'available',manual:reason};
   if(autoDownload&&this.value.automatic&&!reason)return this.download(false);
  }catch{
   this.value={...previous,automatic:this.value.automatic};
   if(manual&&previous.phase!=='downloaded')this.value={...this.value,phase:'failed',code:'check-failed'};
  }
  return this.value;
 }
 async download(clicked=true){
  if(!['available','failed'].includes(this.value.phase)||!this.value.version)return this.value;
  clearTimeout(this.retry);
  if(this.value.manual){if(clicked)await this.driver.open?.();return this.value;}
  if(this.value.code==='install-failed'){
   await this.check(true,false);
   if(this.value.phase!=='available'||this.value.manual)return this.value;
  }
  this.value={...this.value,phase:'downloading',progress:0,code:undefined};
  try{
   const reason=await this.driver.manual?.();
   if(reason)return this.value={...this.value,phase:'available',progress:undefined,manual:reason};
   await this.driver.download();
   this.value={...this.value,phase:'downloaded',progress:100};
  }catch{
   this.value={...this.value,phase:clicked?'failed':'available',progress:undefined,code:clicked?'download-failed':undefined};
   if(!clicked&&this.value.automatic){
    this.retry=setTimeout(()=>void this.automatic(),3600000);
    this.retry.unref();
   }
  }
  return this.value;
 }
 progress(percent:number){if(this.value.phase==='downloading'&&Number.isFinite(percent))this.value={...this.value,progress:Math.max(0,Math.min(100,percent))};}
 async install(){
  if(this.value.phase!=='downloaded')return this.value;
  this.value={...this.value,phase:'installing'};
  try{await this.driver.verify();}catch{this.value={...this.value,phase:'failed',code:'file-invalid'};return this.value;}
  try{if(!await this.driver.install())this.value={...this.value,phase:'downloaded'};}catch(error){this.value={...this.value,phase:'failed',code:'install-failed',manual:error instanceof UpdatePermissionError?'permission':undefined};}return this.value;
 }
}
type Caller=Parameters<typeof trustedCaller>[0];type Contents=Parameters<typeof trustedCaller>[1];
export function updateReceiver(contents:()=>Contents,origin:()=>string,run:(arg?:boolean)=>Promise<unknown>,setting=false){
 return async(event:Caller,argument:unknown)=>{
  if(!trustedCaller(event,contents(),origin()))throw Error('update: caller refused');
  if(argument!==undefined&&(!setting||typeof argument!=='boolean'))throw Error('update: argument refused');
  return run(argument as boolean|undefined);
 };
}
