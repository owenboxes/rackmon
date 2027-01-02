import type {AppUpdateState} from '../core/desktop.js';
export function createUpdateReader(read:()=>Promise<AppUpdateState|undefined>,later:(run:()=>void,ms:number)=>unknown=(run,ms)=>setTimeout(run,ms),cancel:(id:unknown)=>void=id=>clearTimeout(id as ReturnType<typeof setTimeout>)){
 let value:AppUpdateState|undefined,timer:unknown,pending:Promise<void>|undefined,turn=0;
 const listeners=new Set<()=>void>();
 const schedule=()=>{cancel(timer);if(listeners.size)timer=later(()=>{void refresh();},value&&['checking','downloading','installing'].includes(value.phase)?1000:30000);};
 const publish=(next:AppUpdateState|undefined)=>{value=next;for(const listener of listeners)listener();schedule();};
 const refresh=():Promise<void>=>{
  if(pending)return pending;const at=turn;
  pending=read().then(next=>{if(at===turn)publish(next);},()=>{schedule();}).finally(()=>{pending=undefined;});return pending;
 };
 return {snapshot:()=>value,refresh,subscribe:(listener:()=>void)=>{
  listeners.add(listener);if(listeners.size===1){if(value)schedule();else void refresh();}
  return()=>{listeners.delete(listener);if(!listeners.size)cancel(timer);};
 },run:async(action:()=>Promise<AppUpdateState|undefined>,phase?:AppUpdateState['phase'])=>{
  ++turn;if(value&&phase)publish({...value,phase});
  try{publish(await action());}finally{schedule();}
 }};
}
