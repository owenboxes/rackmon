type Send=(row:unknown)=>void;
/** updates is read when the row is sent: the ids of the CLIs being updated, and the hold this row comes after. */
export async function reportActivity(read:()=>Promise<number>,send:Send,updates?:()=>{updating:string[];held:number}){
 try{const count=await read();if(!Number.isSafeInteger(count)||count<0)throw Error('count');send({type:'status',count,...updates?.()});}
 catch{send({type:'status',unknown:true,...updates?.()});}
}
export async function tryCleanup(cleanup:()=>Promise<void>,send:Send){
 try{await cleanup();send({type:'sandbox-problem',active:false});return true;}
 catch{send({type:'sandbox-problem',active:true});return false;}
}
