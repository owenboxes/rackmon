// electron-updater 6.8.11: bundled into main, never loaded from the page or runtime backend.
import {NsisUpdater} from 'electron-updater';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {rm} from 'node:fs/promises';
import {RELEASES} from './update-feed.js';
export class PrivateUpdater extends NsisUpdater{
 constructor(){
  super(RELEASES);this.logger=null;this.autoDownload=false;this.autoInstallOnAppQuit=false;
  this.allowPrerelease=false;this.allowDowngrade=false;this.disableWebInstaller=true;this.disableDifferentialDownload=true;
  // Avoid generating or persisting an identifier. The transport below removes the header altogether.
  Object.defineProperty(this,'stagingUserIdPromise',{value:{value:Promise.resolve('00000000-0000-4000-8000-000000000000')}});
  this.isUserWithinRollout=()=>true;
  this.netSession.webRequest.onBeforeRequest((details,done)=>done({cancel:new URL(details.url).protocol!=='https:'}));
  this.netSession.webRequest.onBeforeSendHeaders((details,done)=>{
   const allowed=new Set(['accept','range','cache-control','pragma']);
   const requestHeaders=Object.fromEntries(Object.entries(details.requestHeaders).filter(([key])=>allowed.has(key.toLowerCase())));
   requestHeaders['User-Agent']='Desktop-Updater';done({requestHeaders});
  });
  this.on('error',()=>{});
 }
 async release(){
  const result=await this.checkForUpdates();if(!result)throw Error('update unavailable');
  const info=result.updateInfo,notes=info.releaseNotes;
  return {version:info.version,notes:typeof notes==='string'?notes:Array.isArray(notes)?notes.map(n=>n.note).join('\n'):''};
 }
 async verifiedDownload(){await this.downloadUpdate();await this.verifyDownloaded();}
 async verifyDownloaded(){
  const helper=this.downloadedUpdateHelper,file=helper?.file,expected=helper?.downloadedFileInfo?.sha512;
  if(!file||!expected)throw Error('update not downloaded');
  try{
   const hash=createHash('sha512');for await(const bytes of createReadStream(file))hash.update(bytes);
   if(hash.digest('base64')!==expected)throw Error('update checksum mismatch');
  }catch(error){await helper.clear();await rm(file,{force:true});throw error;}
 }
}
