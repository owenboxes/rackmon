import {app,BrowserWindow,dialog,shell,session,Tray,Menu,nativeImage,nativeTheme,powerSaveBlocker,ipcMain,screen} from 'electron';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {join} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {navigation,readyMessage,PICK_CHANNEL,THEME_CHANNEL} from './policy.js';
import {folderPicker} from './folder.js';
import {Background,keepLoginEntry,loginSetting} from './background.js';
import {prepareDaemon,DaemonPreparation} from './sandboxes.js';
import {overlay,statusPage,themeReceiver} from './theme.js';
import {MINIMUM,placement,readState,writeState,type WindowState} from './window-state.js';
import {APP_ID,PRODUCT} from './product.js';
import {PrivateUpdater} from './updater.js';
import {Updates,updateReceiver} from './updates.js';
import {cleanStop,HoldAnswers,programIds,PROGRAMS,quitWhenUpdated,unknownUpdateQuestion} from './update-stop.js';
import {allowQuit} from './update-question.js';
const local=process.env.LOCALAPPDATA;
if(!local)throw Error('사용자 데이터 폴더를 찾을 수 없어요.');
app.setPath('userData',join(local,'agent-world-desktop'));
// Windows titles message boxes with this name; the data folder above keeps its own.
app.setName(PRODUCT);
// The same id as the installer's shortcuts, so the taskbar shows one app.
app.setAppUserModelId(APP_ID);
const locked=app.requestSingleInstanceLock();
let win:BrowserWindow|undefined,child:ChildProcessWithoutNullStreams|undefined,tray:Tray|undefined,origin='',stopping=false,asking=false,failed=false,ready=false;
let background=new Background(powerSaveBlocker),statusReceived:(()=>void)|undefined,wantShow=false;
let preparation:DaemonPreparation|undefined,retryTimer:ReturnType<typeof setInterval>|undefined,cleanupProblem=false;
const failure='앱을 시작하거나 계속 실행할 수 없어요. 알림 영역에서 종료한 뒤 다시 열어 주세요.\nThe local service could not start or stopped. Quit from the tray and reopen the app.';
// Maximising shows the window, so a hidden start waits for the first time it is shown.
let pendingMaximize=false;
// Set while quitting waits for a CLI update: the line shown in the tray, and in the window.
let waiting='',served=false;
const answers=new HoldAnswers();
const names=(ids:string[])=>ids.map(id=>PROGRAMS[id]).join(', ');
let updater:PrivateUpdater|undefined,updates:Updates|undefined,updating=false;
async function stopForUpdate(){
 if(!ready||failed||!child||child.exitCode!==null)throw Error('service unavailable');
 updating=true;
 try{
  const service=child;
  await cleanStop(service);
  await updater!.verifyDownloaded();saveNow();stopping=true;background.fail();clearInterval(retryTimer);
  updater!.quitAndInstall(true,true);
 }catch(error){updating=false;await showFailure();throw error;}
}
const show=()=>{wantShow=true;if(win){if(pendingMaximize){pendingMaximize=false;win.maximize();}if(win.isMinimized())win.restore();win.show();win.focus();}};
const stateFile=join(local,'agent-world-desktop','window.json');
let state:WindowState={maximized:false,theme:'system'},saveTimer:ReturnType<typeof setTimeout>|undefined;
function saveNow(){clearTimeout(saveTimer);if(!win||win.isDestroyed())return;state.bounds=win.getNormalBounds();try{writeState(stateFile,state);}catch{}}
function saveSoon(){clearTimeout(saveTimer);saveTimer=setTimeout(saveNow,400);}
function paint(){if(!win||win.isDestroyed())return;const colours=overlay(nativeTheme.shouldUseDarkColors);win.setTitleBarOverlay(colours);win.setBackgroundColor(colours.color);}
async function showFailure(){
 origin='';ready=false;background.fail();menu();
 // A tray balloon, not Electron's toast class: that one writes a Start Menu shortcut the first time it is used.
 if(!failed&&win&&!win.isVisible())tray?.displayBalloon({title:'작업이 멈췄어요',content:'앱의 실행 서비스가 멈췄어요. 창을 열어 확인해 주세요.'});
 failed=true;menu();
 if(win&&!win.isDestroyed())await win.loadURL(statusPage('실행 오류',failure));
}
function stop(){if(stopping)return;saveNow();stopping=true;clearInterval(retryTimer);background.fail();child?.stdin.end('quit\n');const timer=setTimeout(()=>{child?.kill();app.exit(1);},15000);timer.unref();if(!child||child.exitCode!==null)app.exit();}
function showWaiting(ids:string[],update:boolean){
 const name=names(ids),line=`${name} 업데이트가 끝나면 ${update?'앱을 업데이트해요':'종료해요'}`;if(line===waiting)return;
 waiting=line;menu();
 if(!win||win.isDestroyed())return;
 void win.loadURL(statusPage(`${name} 업데이트 중`,`업데이트가 끝나면 앱이 자동으로 ${update?'업데이트를 이어서 해요':'종료해요'}. 길어도 15분 남짓이에요. 그때까지 PC를 끄지 마세요.\nThe app ${update?'updates itself':'quits by itself'} when the ${name} update has finished. Keep the PC on until then.`)).catch(()=>{});
 show();
}
function endWaiting(){
 if(!waiting)return;waiting='';menu();
 if(!stopping&&!failed&&win&&!win.isDestroyed())void win.loadURL(origin).catch(()=>showFailure());
}
async function quit(update=false):Promise<boolean>{
 if(stopping||asking)return false;asking=true;
 try{
  if(ready)await new Promise<void>(done=>{const timer=setTimeout(()=>{background.unknown();menu();statusReceived=undefined;done();},1500);statusReceived=()=>{clearTimeout(timer);statusReceived=undefined;done();};child?.stdin.write('status\n');});
  if(!failed&&background.needsConfirmation&&!await allowQuit(question=>dialog.showMessageBox(question),update,background.known?background.others:undefined))return false;
  const leave=async()=>{if(update)await stopForUpdate();else stop();};
  // Nothing updates before the service ever ran or after it ended. Otherwise its answer is waited for.
  if(!served||!child||child.exitCode!==null){await leave();return true;}
  return await quitWhenUpdated({send:line=>{child?.stdin.write(line+'\n');},answer:hold=>answers.next(hold),show:ids=>showWaiting(ids,update),
   confirmUnknown:async()=>(await dialog.showMessageBox(unknownUpdateQuestion(update))).response===1},leave);
 }finally{asking=false;endWaiting();}
}
function menu(){tray?.setContextMenu(Menu.buildFromTemplate([
 {label:'열기',click:show},{label:waiting||(failed?'실행 서비스가 멈췄어요':!ready?'시작하고 있어요':background.updating.length?`${names(background.updating)} 업데이트 중${background.others?` · 실행 중인 작업 ${background.others}개`:''}`:background.known?`실행 중인 작업 ${background.count}개`:'실행 중인 작업 수를 확인할 수 없어요'),enabled:false},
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
  if(app.isPackaged)try{keepLoginEntry(app,process.execPath);}catch{}
  const icon=join(app.getAppPath(),'assets','icon.ico');
  tray=new Tray(nativeImage.createFromPath(icon));tray.setToolTip(PRODUCT);tray.on('click',show);tray.on('balloon-click',show);menu();
  const s=session.defaultSession;
  if(app.isPackaged){
   updater=new PrivateUpdater();
   updater.on('error',()=>{if(updating){stopping=false;updating=false;void showFailure();}});
   const pref=join(app.getPath('userData'),'updates.json');
   const automatic=await readFile(pref,'utf8').then(text=>JSON.parse(text).automatic!==false,()=>true).catch(()=>true);
   updates=new Updates(app.getVersion(),{check:()=>updater!.release(),download:()=>updater!.verifiedDownload(),verify:()=>updater!.verifyDownloaded(),install:()=>quit(true)},async automatic=>{
    await mkdir(app.getPath('userData'),{recursive:true});await writeFile(pref,JSON.stringify({automatic}));
   },automatic);
   updater.on('download-progress',info=>updates?.progress(info.percent));
   const first=setTimeout(()=>void updates?.automatic(),10000);first.unref();
   const daily=setInterval(()=>void updates?.automatic(),86400000);daily.unref();
  }
  for(const action of ['state','check','download','install'] as const)ipcMain.handle('agent-world:update-'+action,updateReceiver(
   ()=>win&&!win.isDestroyed()?win.webContents:undefined,()=>origin,async automatic=>{
    if(!updates)return {current:app.getVersion(),automatic:false,phase:'idle',code:'installed-only'};
    return action==='state'?updates.state(automatic):updates[action]();
   },action==='state'));
  s.setPermissionRequestHandler((_web,_permission,callback)=>callback(false));s.setPermissionCheckHandler(()=>false);
  s.on('will-download',event=>event.preventDefault());
  s.webRequest.onBeforeRequest((details,callback)=>{const u=details.url;const allowed=u.startsWith('data:')&&(!origin||!!waiting)||origin&&(navigation(u,origin)==='local'||u.startsWith('ws://'+new URL(origin).host+'/'));callback({cancel:!allowed});});
  state=readState(stateFile);nativeTheme.themeSource=state.theme;pendingMaximize=state.maximized;
  const primary=screen.getPrimaryDisplay(),areas=[primary,...screen.getAllDisplays().filter(d=>d.id!==primary.id)].map(d=>d.workArea);
  const colours=overlay(nativeTheme.shouldUseDarkColors);
  // Our bar is the title bar; Windows still draws its buttons over it, with its snap layouts.
  win=new BrowserWindow({...placement(state.bounds,areas),minWidth:MINIMUM.width,minHeight:MINIMUM.height,show:false,title:PRODUCT,icon,
   titleBarStyle:'hidden',titleBarOverlay:colours,backgroundColor:colours.color,webPreferences:{preload:join(app.getAppPath(),'build','preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,allowRunningInsecureContent:false,webviewTag:false}});
  win.removeMenu();
  win.on('resize',saveSoon);win.on('move',saveSoon);
  win.on('maximize',()=>{state.maximized=true;saveSoon();});win.on('unmaximize',()=>{state.maximized=false;saveSoon();});
  nativeTheme.on('updated',paint);
  ipcMain.handle(THEME_CHANNEL,themeReceiver({contents:()=>win&&!win.isDestroyed()?win.webContents:undefined,origin:()=>origin,apply:theme=>{
   state.theme=theme;nativeTheme.themeSource=theme;paint();saveSoon();
  }}));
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
  win.on('close',event=>{if(stopping)return;event.preventDefault();saveNow();win?.hide();if(background.hide()){
   tray?.displayBalloon({title:'작업은 계속돼요 / Work continues',content:'창을 닫아도 작업은 계속돼요. 알림 영역에서 다시 열거나 종료할 수 있어요.\nWork continues with the window closed. Open or quit from the tray.'});
   void mkdir(app.getPath('userData'),{recursive:true}).then(()=>writeFile(notice,'1')).catch(()=>{});
  }});
  await win.loadURL(statusPage('앱을 시작하고 있어요.',''));
  if(wantShow||!process.argv.includes('--hidden'))show();
  // Only Electron may prepare the daemon; host startup never waits for sbx.
  preparation=new DaemonPreparation(prepareDaemon,available=>{menu();if(!stopping)child?.stdin.write(available?'sandbox-ready\n':'sandbox-pending\n');});
  void preparation.retry();
  retryTimer=setInterval(()=>{if(!stopping&&!failed&&!preparation?.ready)void preparation?.retry();},60000);retryTimer.unref();
  const readyTimer=setTimeout(()=>{child?.kill();void showFailure();},90000);
  try{
   child=spawn(join(assets,'job-guard.exe'),[String(process.pid),join(assets,'node.exe'),join(assets,'desktop/backend.mjs'),data,assets,preparation.ready?'sandbox-ready':'sandbox-pending'],{cwd:data,windowsHide:true,stdio:'pipe'});
   child.stdin.on('error',()=>{});child.stderr.resume();
   const lines=createInterface({input:child.stdout});
   lines.on('line',line=>{const url=readyMessage(line);if(url){clearTimeout(readyTimer);origin=url;ready=served=true;menu();void win?.loadURL(url).catch(()=>showFailure());return;}try{const row=JSON.parse(line);if(row.type==='status'){if(Number.isSafeInteger(row.count)&&row.count>=0)background.update(row.count,programIds(row.updating));else background.unknown();menu();statusReceived?.();answers.row(row.held,row.updating);}if(row.type==='sandbox-problem'&&typeof row.active==='boolean'){cleanupProblem=row.active;menu();}if(row.type==='failed'){clearTimeout(readyTimer);void showFailure();}}catch{}});
   child.once('error',()=>{clearTimeout(readyTimer);answers.gone();void showFailure();});
   child.once('exit',code=>{clearTimeout(readyTimer);answers.gone();if(updating)return;if(stopping)app.exit(code??1);else void showFailure();});
  }catch{clearTimeout(readyTimer);await showFailure();}
 }).catch(()=>{dialog.showErrorBox('실행 오류',failure);app.exit(1);});
}
