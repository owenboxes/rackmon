import {trustedCaller} from './folder.js';
export type UpdateCode='no-update'|'check-failed'|'download-failed'|'file-invalid'|'install-failed'|'installed-only';
export type UpdateState={current:string;automatic:boolean;phase:'idle'|'checking'|'current'|'available'|'downloading'|'downloaded'|'installing'|'failed';version?:string;notes?:string;progress?:number;code?:UpdateCode};
type Release={version:string;notes:string};
export function newerStable(next:string,current:string){
 const parse=(v:string)=>/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v)?v.split('.').map(BigInt):undefined;
 const a=parse(next),b=parse(current);if(!a||!b)return false;
 for(let i=0;i<3;i++){if(a[i]!==b[i])return a[i]!>b[i]!;}return false;
}
export class Updates{
 value:UpdateState;
 constructor(current:string,private driver:{check:()=>Promise<Release|null>;download:()=>Promise<void|'elsewhere'>;verify:()=>Promise<void>;install:()=>Promise<boolean>},private save:(automatic:boolean)=>Promise<void>,automatic=true){this.value={current,automatic,phase:'idle'};}
 async state(automatic?:boolean){if(automatic!==undefined){await this.save(automatic);this.value={...this.value,automatic};}return this.value;}
 async automatic(){if(this.value.automatic)await this.check(false);}
 async check(manual=true){
  if(['checking','downloading','downloaded','installing'].includes(this.value.phase))return this.value;
  const previous=this.value;this.value={current:previous.current,automatic:previous.automatic,phase:'checking'};
  try{const release=await this.driver.check();this.value={...this.value,phase:release&&newerStable(release.version,this.value.current)?'available':'current',...(release?{version:release.version,notes:release.notes}:{}),code:manual?'no-update':undefined};if(this.value.phase==='available')this.value.code=undefined;}
  catch{this.value={...previous,phase:manual?'failed':previous.phase,code:manual?'check-failed':previous.code};}
  return this.value;
 }
 async download(){
  if(!['available','failed'].includes(this.value.phase)||!this.value.version)return this.value;
  this.value={...this.value,phase:'downloading',progress:0,code:undefined};
  try{
   // 'elsewhere': the user was sent to get it themselves (a mac), so there is nothing here to install.
   if(await this.driver.download()==='elsewhere')this.value={...this.value,phase:'available',progress:undefined};
   else this.value={...this.value,phase:'downloaded',progress:100};
  }catch{this.value={...this.value,phase:'failed',code:'download-failed'};}return this.value;
 }
 progress(percent:number){if(this.value.phase==='downloading'&&Number.isFinite(percent))this.value={...this.value,progress:Math.max(0,Math.min(100,percent))};}
 async install(){
  if(this.value.phase!=='downloaded')return this.value;
  this.value={...this.value,phase:'installing'};
  try{await this.driver.verify();}catch{this.value={...this.value,phase:'failed',code:'file-invalid'};return this.value;}
  try{if(!await this.driver.install())this.value={...this.value,phase:'downloaded'};}catch{this.value={...this.value,phase:'failed',code:'install-failed'};}return this.value;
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
