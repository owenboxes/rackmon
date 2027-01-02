// electron-updater 6.8.11: bundled into main, never loaded from the page or runtime backend.
import {MacUpdater,NsisUpdater,type AppUpdater} from 'electron-updater';
import type {DownloadExecutorTask} from 'electron-updater/out/AppUpdater.js';
import {RELEASES} from './update-feed.js';
import {verifyDownload} from './update-file.js';
import {plainNotes} from './update-notes.js';
function keepPrivate(updater:AppUpdater){
 updater.logger=null;updater.autoDownload=false;updater.autoInstallOnAppQuit=false;
 updater.allowPrerelease=false;updater.allowDowngrade=false;updater.disableDifferentialDownload=true;
 // Avoid generating or persisting an identifier. The transport below removes the header altogether.
 Object.defineProperty(updater,'stagingUserIdPromise',{value:{value:Promise.resolve('00000000-0000-4000-8000-000000000000')}});
 updater.isUserWithinRollout=()=>true;
 updater.netSession.webRequest.onBeforeRequest((details,done)=>done({cancel:new URL(details.url).protocol!=='https:'}));
 updater.netSession.webRequest.onBeforeSendHeaders((details,done)=>{
  const allowed=new Set(['accept','range','cache-control','pragma']);
  const requestHeaders=Object.fromEntries(Object.entries(details.requestHeaders).filter(([key])=>allowed.has(key.toLowerCase())));
  requestHeaders['User-Agent']='Desktop-Updater';done({requestHeaders});
 });
 updater.on('error',()=>{});
}
// Each updater asks for its own platform's file (latest.yml here, latest-mac.yml on a mac) and no other.
async function release(updater:AppUpdater){
 const result=await updater.checkForUpdates();if(!result)throw Error('update unavailable');
 const info=result.updateInfo,notes=info.releaseNotes;
 return {version:info.version,notes:plainNotes(typeof notes==='string'?notes:Array.isArray(notes)?notes.map(n=>n.note).join('\n'):'')};
}
export class MacDownload extends MacUpdater{
 constructor(){super(RELEASES);keepPrivate(this);}
 release(){return release(this);}
 // Keep MacUpdater's architecture selection, HTTP task and cache. Its done callback
 // starts the Squirrel proxy even with autoInstallOnAppQuit disabled.
 protected override executeDownload(task:DownloadExecutorTask){
  if(!task.fileInfo.url.pathname.endsWith('.zip')||!task.fileInfo.info.sha512)throw Error('expected zip with checksum');
  return super.executeDownload({...task,done:async()=>{}});
 }
 async verifiedDownload(){await this.downloadUpdate();await this.verifyDownloaded();}
 async verifyDownloaded(){
  const helper=this.downloadedUpdateHelper,file=helper?.file;
  await verifyDownload(file,helper?.downloadedFileInfo?.sha512,async()=>{await helper?.clear();});
  return file!;
 }
}
export class PrivateUpdater extends NsisUpdater{
 constructor(){super(RELEASES);keepPrivate(this);this.disableWebInstaller=true;}
 release(){return release(this);}
 async verifiedDownload(){await this.downloadUpdate();await this.verifyDownloaded();}
 async verifyDownloaded(){
  const helper=this.downloadedUpdateHelper,file=helper?.file,expected=helper?.downloadedFileInfo?.sha512;
  await verifyDownload(file,expected,async()=>{await helper?.clear();});
 }
}
