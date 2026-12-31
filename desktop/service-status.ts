type Send=(row:unknown)=>void;
export async function reportActivity(read:()=>Promise<number>,send:Send){
 try{const count=await read();if(!Number.isSafeInteger(count)||count<0)throw Error('count');send({type:'status',count});}
 catch{send({type:'status',unknown:true});}
}
export async function tryCleanup(cleanup:()=>Promise<void>,send:Send){
 try{await cleanup();send({type:'sandbox-problem',active:false});return true;}
 catch{send({type:'sandbox-problem',active:true});return false;}
}
