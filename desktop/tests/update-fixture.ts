// Built only by update-install.ts into a separately named f23 application.
import {app} from 'electron';
import {join} from 'node:path';
import {mkdir,readFile,writeFile,appendFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {PrivateUpdater} from '../updater.js';
import {Updates} from '../updates.js';
import {cleanStop} from '../update-stop.js';
import {quitQuestion,allowQuit} from '../update-question.js';
declare const F23_CONFIG:{dataName:string;feed:string;name:string;appId:string};
void(async()=>{
const data=join(app.getPath('temp'),F23_CONFIG.dataName,'f23-data');
app.setName(F23_CONFIG.name);app.setPath('userData',data);app.setAppUserModelId(F23_CONFIG.appId);
await app.whenReady();await mkdir(data,{recursive:true});
const service=spawn(join(process.resourcesPath,'runtime/node.exe'),[join(process.resourcesPath,'runtime/desktop/tests/update-backend.mjs'),data],{windowsHide:true,stdio:'pipe'});service.stderr.resume();
let backend:Record<string,unknown>={},choice=0,question:ReturnType<typeof quitQuestion>|undefined,serviceStopped=false,downloadFailure:unknown;
service.once('exit',code=>{backend={...backend,exited:code};});
createInterface({input:service.stdout}).on('line',line=>{try{const row=JSON.parse(line);if(row.type==='status')backend=row;}catch{}});
class FixtureUpdater extends PrivateUpdater{get testInstaller(){return this.installerPath;}}
const updater=new FixtureUpdater();
updater.updateConfigPath=join(data,'update.yml');
await writeFile(join(data,'update.yml'),'updaterCacheDirName: '+app.getName()+'-updater\n');
// Loopback is allowed here only. This source is never part of main.cjs.
updater.netSession.webRequest.onBeforeRequest((details,done)=>done({cancel:!details.url.startsWith(F23_CONFIG.feed)}));
updater.setFeedURL({provider:'generic',url:F23_CONFIG.feed});
const updates=new Updates(app.getVersion(),{check:()=>updater.release(),download:async()=>{try{await updater.verifiedDownload();}catch(error){const e=error as {code?:string;message?:string};downloadFailure={code:e.code,verification:e.message==='update not downloaded'?'missing':e.message==='update checksum mismatch'?'checksum':undefined};throw error;}},verify:()=>updater.verifyDownloaded(),install:async()=>{
 if(Number(backend.count)>0&&!await allowQuit(async options=>{question=options;return {response:choice};},true,Number(backend.count)))return false;
 await cleanStop(service);serviceStopped=true;await updater.verifyDownloaded();updater.quitAndInstall(true,true);return true;
}},async()=>{},false);
const result=join(data,'result.json');
async function record(nonce:number){await writeFile(result,JSON.stringify({nonce,name:app.getName(),version:app.getVersion(),state:updates.value,login:app.getLoginItemSettings().openAtLogin,marker:await readFile(join(data,'marker'),'utf8').catch(()=>''),pid:process.pid,backend,question,serviceStopped,downloadFailure}));}
await record(0);let busy=false,last=0;
setInterval(()=>{void(async()=>{
 if(busy)return;busy=true;
 try{
  const command=JSON.parse(await readFile(join(data,'command.json'),'utf8'));
  if(command.nonce===last)return;last=command.nonce;
  if(command.action==='check')await updates.check();
  if(command.action==='download')await updates.download();
  if(command.action==='work')service.stdin.write('start\n');
  if(command.action==='tamper'&&updater.testInstaller)await appendFile(updater.testInstaller,'f23 corruption');
  if(command.action==='missing'&&updater.testInstaller)await rm(updater.testInstaller,{force:true});
  if(command.action==='install'||command.action==='accept'){choice=1;await updates.install();}
  if(command.action==='cancel'){choice=0;await updates.install();}
  if(command.action==='login')app.setLoginItemSettings({openAtLogin:true});
  if(command.action==='quit'){app.setLoginItemSettings({openAtLogin:false});if(!serviceStopped)await cleanStop(service);serviceStopped=true;await record(last);app.quit();return;}
  await record(last);
 }catch{}finally{busy=false;}
 })();},100);

})();
