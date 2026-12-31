// Built only by update-install.ts into a separately named f23 application.
import {app} from 'electron';
import {join} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {PrivateUpdater} from '../updater.js';
import {Updates} from '../updates.js';
declare const F23_CONFIG:{dataName:string;feed:string};
void(async()=>{
const data=join(app.getPath('temp'),F23_CONFIG.dataName,'f23-data');
app.setPath('userData',data);app.setAppUserModelId(app.getName());
await app.whenReady();await mkdir(data,{recursive:true});
const updater=new PrivateUpdater();
updater.updateConfigPath=join(data,'update.yml');
await writeFile(join(data,'update.yml'),'updaterCacheDirName: '+app.getName()+'-updater\n');
// Loopback is allowed here only. This source is never part of main.cjs.
updater.netSession.webRequest.onBeforeRequest((details,done)=>done({cancel:!details.url.startsWith(F23_CONFIG.feed)}));
updater.setFeedURL({provider:'generic',url:F23_CONFIG.feed});
const updates=new Updates(app.getVersion(),{check:()=>updater.release(),download:()=>updater.verifiedDownload(),install:async()=>{
 await updater.verifyDownloaded();updater.quitAndInstall(true,true);return true;
}},async()=>{});
const result=join(data,'result.json');
async function record(nonce:number){await writeFile(result,JSON.stringify({nonce,version:app.getVersion(),state:updates.value,login:app.getLoginItemSettings().openAtLogin,marker:await readFile(join(data,'marker'),'utf8').catch(()=>''),pid:process.pid}));}
await record(0);let busy=false,last=0;
setInterval(()=>{void(async()=>{
 if(busy)return;busy=true;
 try{
  const command=JSON.parse(await readFile(join(data,'command.json'),'utf8'));
  if(command.nonce===last)return;last=command.nonce;
  if(command.action==='check')await updates.check();
  if(command.action==='download')await updates.download();
  if(command.action==='install')await updates.install();
  if(command.action==='login')app.setLoginItemSettings({openAtLogin:true});
  if(command.action==='quit'){app.setLoginItemSettings({openAtLogin:false});await record(last);app.quit();return;}
  await record(last);
 }catch{}finally{busy=false;}
 })();},100);

})();
