import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {rm} from 'node:fs/promises';
export async function verifyDownload(file:string|null|undefined,expected:string|undefined,clear:()=>Promise<void>){
 try{
  if(!file||!expected)throw Error('update not downloaded');
  const hash=createHash('sha512');for await(const bytes of createReadStream(file))hash.update(bytes);
  if(hash.digest('base64')!==expected)throw Error('update checksum mismatch');
 }catch(error){try{await clear();}finally{if(file)await rm(file,{force:true});}throw error;}
}
