import {app,BrowserWindow,dialog,shell,session,Tray,Menu,nativeImage,Notification,powerSaveBlocker,ipcMain} from 'electron';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {join} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {navigation,readyMessage,PICK_CHANNEL} from './policy.js';
import {folderPicker} from './folder.js';
import {Background,loginSetting} from './background.js';
import {prepareDaemon,DaemonPreparation} from './sandboxes.js';
const local=process.env.LOCALAPPDATA;
if(!local)throw Error('사용자 데이터 폴더를 찾을 수 없어요.');
app.setPath('userData',join(local,'agent-world-desktop'));
const locked=app.requestSingleInstanceLock();
let win:BrowserWindow|undefined,child:ChildProcessWithoutNullStreams|undefined,tray:Tray|undefined,origin='',stopping=false,asking=false,failed=false,ready=false;
let background=new Background(powerSaveBlocker),statusReceived:(()=>void)|undefined,wantShow=false;
let preparation:DaemonPreparation|undefined,retryTimer:ReturnType<typeof setInterval>|undefined,cleanupProblem=false;
const failure='앱을 시작하거나 계속 실행할 수 없어요. 알림 영역에서 종료한 뒤 다시 열어 주세요.\nThe local service could not start or stopped. Quit from the tray and reopen the app.';
const show=()=>{wantShow=true;if(win){if(win.isMinimized())win.restore();win.show();win.focus();}};
async function showFailure(){
 origin='';ready=false;background.fail();menu();
 if(!failed&&win&&!win.isVisible()&&Notification.isSupported())new Notification({title:'작업이 멈췄어요',body:'앱의 실행 서비스가 멈췄어요. 창을 열어 확인해 주세요.'}).show();
 failed=true;menu();
 if(win&&!win.isDestroyed())await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<meta charset="utf-8"><title>실행 오류</title><h1>실행 오류</h1><p style="white-space:pre-line">'+failure+'</p>'));
}
function stop(){if(stopping)return;stopping=true;clearInterval(retryTimer);background.fail();child?.stdin.end('quit\n');const timer=setTimeout(()=>{child?.kill();app.exit(1);},15000);timer.unref();if(!child||child.exitCode!==null)app.exit();}
async function quit(){
 if(stopping||asking)return;asking=true;
 try{
  if(ready)await new Promise<void>(done=>{const timer=setTimeout(()=>{background.unknown();menu();statusReceived=undefined;done();},1500);statusReceived=()=>{clearTimeout(timer);statusReceived=undefined;done();};child?.stdin.write('status\n');});
  if(!failed&&background.needsConfirmation){const result=await dialog.showMessageBox({type:'question',message:background.known?`실행 중인 작업 ${background.count}개를 모두 멈추고 종료할까요?`:'작업 수를 확인할 수 없어요. 실행 중인 작업을 모두 멈추고 종료할까요?',buttons:['계속하기','종료하기'],defaultId:0,cancelId:0,noLink:true});if(result.response!==1)return;}
  stop();
 }finally{asking=false;}
}
function menu(){tray?.setContextMenu(Menu.buildFromTemplate([
 {label:'열기',click:show},{label:failed?'실행 서비스가 멈췄어요':ready?(background.known?`실행 중인 작업 ${background.count}개`:'실행 중인 작업 수를 확인할 수 없어요'):'시작하고 있어요',enabled:false},
 ...(cleanupProblem||preparation?.problem?[{label:cleanupProblem?'샌드박스 정리를 마치지 못했어요. 다음 실행 때 다시 시도해요.':'샌드박스를 준비하지 못했어요. 잠시 뒤 다시 시도해요.',enabled:false}]:preparation&&!preparation.ready?[{label:'샌드박스를 준비하고 있어요.',enabled:false}]:[]),
 {type:'checkbox',label:'Windows를 시작할 때 실행',checked:loginSetting(app,process.execPath),click:item=>{try{loginSetting(app,process.execPath,item.checked);}catch{dialog.showErrorBox('설정 오류','자동 시작 설정을 저장하지 못했어요.');}menu();}},
 {type:'separator'},{label:'종료',click:()=>void quit()}
]));}
if(!locked)app.quit();
else{
 app.on('second-instance',show);
 app.on('before-quit',event=>{if(!stopping){event.preventDefault();void quit();}});
 app.on('window-all-closed',()=>{});
 void app.whenReady().then(async()=>{
  const assets=app.isPackaged?join(process.resourcesPath,'runtime'):join(app.getAppPath(),'build','runtime');
  const data=join(local,'agent-world');await mkdir(data,{recursive:true});
  const notice=join(app.getPath('userData'),'tray-notice');
  background=new Background(powerSaveBlocker,await readFile(notice,'utf8').then(x=>x==='1',()=>false));
  const pixels=Buffer.alloc(16*16*4);for(let y=0;y<16;y++)for(let x=0;x<16;x++){const i=(y*16+x)*4;pixels[i]=40;pixels[i+1]=150;pixels[i+2]=220;pixels[i+3]=x>1&&x<14&&y>1&&y<14?255:0;}
  tray=new Tray(nativeImage.createFromBitmap(pixels,{width:16,height:16}));tray.setToolTip('Agent World');tray.on('click',show);menu();
  const s=session.defaultSession;
  s.setPermissionRequestHandler((_web,_permission,callback)=>callback(false));s.setPermissionCheckHandler(()=>false);
  s.on('will-download',event=>event.preventDefault());
  s.webRequest.onBeforeRequest((details,callback)=>{const u=details.url;const allowed=u.startsWith('data:')&&!origin||origin&&(navigation(u,origin)==='local'||u.startsWith('ws://'+new URL(origin).host+'/'));callback({cancel:!allowed});});
  win=new BrowserWindow({width:1280,height:850,show:false,webPreferences:{preload:join(app.getAppPath(),'build','preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,allowRunningInsecureContent:false,webviewTag:false}});
  win.removeMenu();
  ipcMain.handle(PICK_CHANNEL,folderPicker({contents:()=>win&&!win.isDestroyed()?win.webContents:undefined,origin:()=>origin,show:async start=>{
   const parent=win!;
   try{return await dialog.showOpenDialog(parent,{properties:['openDirectory','createDirectory'],...(start?{defaultPath:start}:{})});}
   finally{if(!parent.isDestroyed())parent.webContents.focus();}
  }}));
  const external=(url:string)=>{if(navigation(url,origin)==='external')void shell.openExternal(url);};
  win.webContents.setWindowOpenHandler(({url})=>{external(url);return{action:'deny'};});
  win.webContents.on('will-navigate',(event,url)=>{if(navigation(url,origin)!=='local'){event.preventDefault();external(url);}});
  win.webContents.on('will-redirect',(event,url)=>{if(navigation(url,origin)!=='local')event.preventDefault();});
  win.webContents.on('will-attach-webview',event=>event.preventDefault());
  win.on('close',event=>{if(stopping)return;event.preventDefault();win?.hide();if(background.hide()){
   tray?.displayBalloon({title:'작업은 계속돼요 / Work continues',content:'창을 닫아도 작업은 계속돼요. 알림 영역에서 다시 열거나 종료할 수 있어요.\nWork continues with the window closed. Open or quit from the tray.'});
   void mkdir(app.getPath('userData'),{recursive:true}).then(()=>writeFile(notice,'1')).catch(()=>{});
  }});
  await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<meta charset="utf-8"><title>시작 중</title><h1>앱을 시작하고 있어요.</h1>'));
  if(wantShow||!process.argv.includes('--hidden'))win.show();
  // Only Electron may prepare the daemon; host startup never waits for sbx.
  preparation=new DaemonPreparation(prepareDaemon,available=>{menu();if(!stopping)child?.stdin.write(available?'sandbox-ready\n':'sandbox-pending\n');});
  void preparation.retry();
  retryTimer=setInterval(()=>{if(!stopping&&!failed&&!preparation?.ready)void preparation?.retry();},60000);retryTimer.unref();
  const readyTimer=setTimeout(()=>{child?.kill();void showFailure();},90000);
  try{
   child=spawn(join(assets,'job-guard.exe'),[String(process.pid),join(assets,'node.exe'),join(assets,'desktop/backend.mjs'),data,assets,preparation.ready?'sandbox-ready':'sandbox-pending'],{cwd:data,windowsHide:true,stdio:'pipe'});
   child.stdin.on('error',()=>{});child.stderr.resume();
   const lines=createInterface({input:child.stdout});
   lines.on('line',line=>{const url=readyMessage(line);if(url){clearTimeout(readyTimer);origin=url;ready=true;menu();void win?.loadURL(url).catch(()=>showFailure());return;}try{const row=JSON.parse(line);if(row.type==='status'){if(Number.isSafeInteger(row.count)&&row.count>=0)background.update(row.count);else background.unknown();menu();statusReceived?.();}if(row.type==='sandbox-problem'&&typeof row.active==='boolean'){cleanupProblem=row.active;menu();}if(row.type==='failed'){clearTimeout(readyTimer);void showFailure();}}catch{}});
   child.once('error',()=>{clearTimeout(readyTimer);void showFailure();});
   child.once('exit',code=>{clearTimeout(readyTimer);if(stopping)app.exit(code??1);else void showFailure();});
  }catch{clearTimeout(readyTimer);await showFailure();}
 }).catch(()=>{dialog.showErrorBox('실행 오류',failure);app.exit(1);});
}
