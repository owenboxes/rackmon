type Service={exitCode:number|null;stdin:{end:(text:string)=>unknown};once:(event:'exit',listener:(code:number|null)=>void)=>unknown;removeListener:(event:'exit',listener:(code:number|null)=>void)=>unknown};
// A timeout is a failure, never permission to run an installer that kills a live service.
export async function cleanStop(service:Service,timeout=15000){
 if(service.exitCode!==null)throw Error('service already stopped');
 await new Promise<void>((resolve,reject)=>{
  const finish=(code:number|null)=>{clearTimeout(timer);if(code===0)resolve();else reject(Error('service stop failed'));};
  const timer=setTimeout(()=>{service.removeListener('exit',finish);reject(Error('service stop timed out'));},timeout);
  service.once('exit',finish);
  try{service.stdin.end('quit\n');}catch{clearTimeout(timer);service.removeListener('exit',finish);reject(Error('service stop failed'));}
 });
}

// ---- Quitting while a CLI is updated. The app's job ends every child with it, the updater too, so the app holds new
// updates and waits for a running one before it quits. There is no "quit anyway".
export const PROGRAMS:Readonly<Record<string,string>>={claude:'Claude Code',codex:'Codex',antigravity:'Antigravity',opencode:'OpenCode',copilot:'Copilot'};
/** The program ids of a status row; anything else is dropped. undefined: the row does not say. */
export const programIds=(value:unknown)=>Array.isArray(value)?value.filter((id):id is string=>typeof id==='string'&&Object.hasOwn(PROGRAMS,id)):undefined;
export type Answer={updating:string[]|undefined}|'gone'|'silent';
/** An update may take 15 minutes, and is checked after that. */
export const UPDATE_WAIT=17*60000;

/** The status rows that answer one hold. A row sent before it says nothing about what may have started since. */
export class HoldAnswers{
 private wanted=0;private take:((answer:Answer)=>void)|undefined;private dead=false;
 next(hold:number,timeout=3000){
  return new Promise<Answer>(done=>{
   if(this.dead)return done('gone');
   this.wanted=hold;
   const timer=setTimeout(()=>{this.take=undefined;done('silent');},timeout);
   this.take=answer=>{clearTimeout(timer);this.take=undefined;done(answer);};
  });
 }
 row(held:unknown,updating:unknown){if(held===this.wanted)this.take?.({updating:programIds(updating)});}
 gone(){this.dead=true;this.take?.('gone');}
}

export interface UpdateWait{
 /** A line to the backend: "hold <n>" or "release". */
 send(line:string):void;
 answer(hold:number):Promise<Answer>;
 show(ids:string[]):void;
 /** Asked when it cannot be told whether an update runs. */
 confirmUnknown():Promise<boolean>;
 now?:()=>number;
}
let holds=0;
/** Leaves once nothing is being updated. false: the user stayed. Whenever the app stays, updates are released again. */
export async function quitWhenUpdated(wait:UpdateWait,leave:()=>unknown):Promise<boolean>{
 const now=wait.now??Date.now,hold=++holds,until=now()+UPDATE_WAIT;
 let left=false,seen=false;
 try{
  wait.send('hold '+hold);
  for(;;){
   const answer=await wait.answer(hold);
   if(answer==='gone')break;
   const updating=answer==='silent'?undefined:answer.updating;
   if(updating?.length===0)break;
   if(updating){seen=true;wait.show(updating);}
   // Not knowing is not "nothing is updating". Once one was seen, silence only means: go on waiting.
   else if(!seen){if(await wait.confirmUnknown())break;return false;}
   if(now()>until)break;
  }
  await leave();
  return left=true;
 }finally{if(!left)wait.send('release');}
}
export function unknownUpdateQuestion(update:boolean){
 return {type:'question' as const,message:`에이전트 프로그램을 업데이트하는 중인지 확인할 수 없어요. 업데이트 중에 끝내면 그 프로그램이 망가질 수 있어요. 그래도 ${update?'업데이트':'종료'}할까요?`,
  buttons:['계속하기',update?'업데이트하기':'종료하기'],defaultId:0,cancelId:0,noLink:true};
}
