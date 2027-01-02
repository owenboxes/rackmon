import {app,BrowserWindow,dialog,shell,session,Tray,Menu,nativeImage,nativeTheme,powerSaveBlocker,ipcMain,screen} from 'electron';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {navigation,readyMessage,PICK_CHANNEL,THEME_CHANNEL} from './policy.js';
import {folderPicker} from './folder.js';
import {Background,keepLoginEntry,loginSetting,macLoginSetting} from './background.js';
import {dataFolders,guardCommand,runtimeDir,startPath,startsHidden,words} from './platform.js';
import {keptServer,realKeeper,watchSandboxes} from './kept.js';
import {RELEASE_PAGE} from './release-page.js';
import {prepareDaemon,DaemonPreparation} from './sandboxes.js';
import {overlay,statusPage,themeReceiver} from './theme.js';
import {MINIMUM,placement,readState,writeState,type WindowState} from './window-state.js';
import {APP_ID,PRODUCT} from './product.js';
import {MacDownload,PrivateUpdater} from './updater.js';
import {manualReason,prepareMac,recoverMac} from './mac-install.js';
import {Updates,updateReceiver} from './updates.js';
import {cleanStop,HoldAnswers,programIds,PROGRAMS,quitWhenUpdated,unknownUpdateQuestion} from './update-stop.js';
import {allowQuit} from './update-question.js';
const mac=process.platform==='darwin',word=words(process.platform);
const folders=dataFolders(process.platform,process.env,homedir());
app.setPath('userData',folders.userData);
// Before anything is started: the backend, sbx and the installers take this PATH.
process.env.PATH=startPath(process.platform,process.env.PATH,process.env,homedir());
// Windows titles message boxes with this name; the data folder above keeps its own.
app.setName(PRODUCT);
// The same id as the installer's shortcuts, so the taskbar shows one app.
if(!mac)app.setAppUserModelId(APP_ID);
const locked=app.requestSingleInstanceLock();
let win:BrowserWindow|undefined,child:ChildProcessWithoutNullStreams|undefined,tray:Tray|undefined,origin='',stopping=false,asking=false,failed=false,ready=false;
let background=new Background(powerSaveBlocker),statusReceived:(()=>void)|undefined,wantShow=false;
let preparation:DaemonPreparation|undefined,retryTimer:ReturnType<typeof setInterval>|undefined,cleanupProblem=false;
const failure=word.failure;
// Maximising shows the window, so a hidden start waits for the first time it is shown.
let pendingMaximize=false;
// Set while quitting waits for a CLI update: the line shown in the tray, and in the window.
let waiting='',served=false;
const answers=new HoldAnswers();
const names=(ids:string[])=>ids.map(id=>PROGRAMS[id]).join(', ');
let updater:PrivateUpdater|undefined,macDownload:MacDownload|undefined,updates:Updates|undefined,updating=false;
let prepared:Awaited<ReturnType<typeof prepareMac>>|undefined;
async function stopForUpdate(){
 if(!ready||failed||!child||child.exitCode!==null)throw Error('service unavailable');
 updating=true;
 try{
  const service=child;
  await cleanStop(service);
  if(prepared)await prepared.arm();
  else await updater!.verifyDownloaded();
  saveNow();stopping=true;background.fail();clearInterval(retryTimer);
  if(prepared){app.exit();return;}
  updater!.quitAndInstall(true,true);
 }catch(error){updating=false;await showFailure();throw error;}
}
const show=()=>{wantShow=true;if(win){if(pendingMaximize){pendingMaximize=false;win.maximize();}if(win.isMinimized())win.restore();win.show();win.focus();if(mac)app.focus({steal:true});}};
const stateFile=join(folders.userData,'window.json');
let state:WindowState={maximized:false,theme:'system'},saveTimer:ReturnType<typeof setTimeout>|undefined;
function saveNow(){clearTimeout(saveTimer);if(!win||win.isDestroyed())return;state.bounds=win.getNormalBounds();try{writeState(stateFile,state);}catch{}}
function saveSoon(){clearTimeout(saveTimer);saveTimer=setTimeout(saveNow,400);}
function paint(){if(!win||win.isDestroyed())return;const colours=overlay(nativeTheme.shouldUseDarkColors);if(!mac)win.setTitleBarOverlay(colours);win.setBackgroundColor(colours.color);}
async function showFailure(){
 origin='';ready=false;background.fail();menu();
 // A tray balloon, not Electron's toast class: that one writes a Start Menu shortcut the first time it is used.
 // A mac has no balloon: its Dock icon jumps until the app is opened.
 if(!failed&&win&&!win.isVisible()){if(mac)app.dock?.bounce('critical');else tray?.displayBalloon({title:'작업이 멈췄어요',content:'앱의 실행 서비스가 멈췄어요. 창을 열어 확인해 주세요.'});}
 failed=true;menu();
 if(win&&!win.isDestroyed())await win.loadURL(statusPage('실행 오류',failure));
}
function stop(){if(stopping)return;saveNow();stopping=true;clearInterval(retryTimer);background.fail();child?.stdin.end('quit\n');const timer=setTimeout(()=>{child?.kill();app.exit(1);},15000);timer.unref();if(!child||child.exitCode!==null)app.exit();}
function showWaiting(ids:string[],update:boolean){
 const name=names(ids),line=`${name} 업데이트가 끝나면 ${update?'앱을 업데이트해요':'종료해요'}`;if(line===waiting)return;
 waiting=line;menu();
 if(!win||win.isDestroyed())return;
 void win.loadURL(statusPage(`${name} 업데이트 중`,`업데이트가 끝나면 앱이 자동으로 ${update?'업데이트를 이어서 해요':'종료해요'}. 길어도 15분 남짓이에요. 그때까지 컴퓨터를 끄지 마세요.\nThe app ${update?'updates itself':'quits by itself'} when the ${name} update has finished. Keep the computer on until then.`)).catch(()=>{});
 show();
}
function endWaiting(){
 if(!waiting)return;waiting='';menu();
 if(!stopping&&!failed&&win&&!win.isDestroyed())void win.loadURL(origin).catch(()=>showFailure());
}
// On a mac a question can be asked from the menu bar while another app is in front.
const ask=(question:Electron.MessageBoxOptions)=>{if(mac)app.focus({steal:true});return dialog.showMessageBox(question);};
async function quit(update=false):Promise<boolean>{
 if(stopping||asking)return false;asking=true;
 try{
  if(ready)await new Promise<void>(done=>{const timer=setTimeout(()=>{background.unknown();menu();statusReceived=undefined;done();},1500);statusReceived=()=>{clearTimeout(timer);statusReceived=undefined;done();};child?.stdin.write('status\n');});
  if(!failed&&background.needsConfirmation&&!await allowQuit(ask,update,background.known?background.others:undefined))return false;
  const leave=async()=>{if(update)await stopForUpdate();else stop();};
  // Nothing updates before the service ever ran or after it ended. Otherwise its answer is waited for.
  if(!served||!child||child.exitCode!==null){await leave();return true;}
  return await quitWhenUpdated({send:line=>{child?.stdin.write(line+'\n');},answer:hold=>answers.next(hold),show:ids=>showWaiting(ids,update),
   confirmUnknown:async()=>(await ask(unknownUpdateQuestion(update))).response===1},leave);
 }finally{asking=false;endWaiting();}
}
// On a mac the menu is set only when what it shows changes: the status comes every second, and the menu bar menu may be
// open. macOS is asked about the login item at the start and after a click, not with every status.
let shownMenu='',loginOn:boolean|undefined;
function loginItem():Electron.MenuItemConstructorOptions{
 const checked=mac?loginOn??=macLoginSetting(app).on:loginSetting(app,process.execPath);
 return {type:'checkbox',label:word.loginAtStart,checked,click:item=>{try{
  if(!mac)loginSetting(app,process.execPath,item.checked);
  else if(macLoginSetting(app,item.checked).problem)dialog.showErrorBox('설정 오류','macOS가 자동 시작을 켜지 않았어요. 시스템 설정 > 일반 > 로그인 항목에서 확인해 주세요. 서명하지 않은 앱은 켜지지 않을 수 있어요.');
 }catch{dialog.showErrorBox('설정 오류','자동 시작 설정을 저장하지 못했어요.');}loginOn=undefined;shownMenu='';menu();}};
}
function menu(){
 const items:Electron.MenuItemConstructorOptions[]=[
 {label:'열기',click:show},{label:waiting||(failed?'실행 서비스가 멈췄어요':!ready?'시작하고 있어요':background.updating.length?`${names(background.updating)} 업데이트 중${background.others?` · 실행 중인 작업 ${background.others}개`:''}`:background.known?`실행 중인 작업 ${background.count}개`:'실행 중인 작업 수를 확인할 수 없어요'),enabled:false},
 ...(cleanupProblem||preparation?.problem?[{label:cleanupProblem?'샌드박스 정리를 마치지 못했어요. 다음 실행 때 다시 시도해요.':'샌드박스를 준비하지 못했어요. 잠시 뒤 다시 시도해요.',enabled:false}]:preparation&&!preparation.ready?[{label:'샌드박스를 준비하고 있어요.',enabled:false}]:[]),
 loginItem(),
 {type:'separator'},{label:'종료',click:()=>void quit()}
 ];
 if(mac){const now=JSON.stringify(items.map(item=>[item.label,item.checked,item.enabled]));if(!tray||now===shownMenu)return;shownMenu=now;}
 tray?.setContextMenu(Menu.buildFromTemplate(items));
}
if(!locked)app.quit();
else{
 app.on('second-instance',show);
 app.on('before-quit',event=>{if(!stopping){event.preventDefault();void quit();}});
 app.on('window-all-closed',()=>{});
 void app.whenReady().then(async()=>{
  const assets=app.isPackaged?join(process.resourcesPath,'runtime'):join(app.getAppPath(),runtimeDir(process));
  const data=folders.data;await mkdir(data,{recursive:true});
  const notice=join(app.getPath('userData'),'tray-notice');
  background=new Background(powerSaveBlocker,await readFile(notice,'utf8').then(x=>x==='1',()=>false));
  if(app.isPackaged&&!mac)try{keepLoginEntry(app,process.execPath);}catch{}
  // The mac menu bar takes a template picture (drawn by its shape, with its @2x beside it) and opens the menu on a click.
  const icon=join(app.getAppPath(),'assets',mac?'trayTemplate.png':'icon.ico');
  tray=new Tray(nativeImage.createFromPath(icon));tray.setToolTip(PRODUCT);if(!mac){tray.on('click',show);tray.on('balloon-click',show);}menu();
  // Without a menu a mac has no copy, paste, close or quit keys (the File menu has Close).
  if(mac)Menu.setApplicationMenu(Menu.buildFromTemplate([{role:'appMenu'},{role:'fileMenu'},{role:'editMenu'},{role:'windowMenu'}]));
  const s=session.defaultSession;
  if(app.isPackaged){
   if(mac)macDownload=new MacDownload();
   else{updater=new PrivateUpdater();
    updater.on('error',()=>{if(updating){stopping=false;updating=false;void showFailure();}});
   }
   const pref=join(app.getPath('userData'),'updates.json');
   const automatic=await readFile(pref,'utf8').then(text=>JSON.parse(text).automatic!==false,()=>true).catch(()=>true);
   const transport=macDownload??updater!;
   transport.on('download-progress',info=>updates?.progress(info.percent));
   updates=new Updates(app.getVersion(),{
    check:()=>transport.release(),download:()=>transport.verifiedDownload(),
    manual:mac?()=>manualReason():undefined,open:()=>shell.openExternal(RELEASE_PAGE),
    verify:async()=>{await transport.verifyDownloaded();},
    install:async()=>{
     if(!macDownload)return quit(true);
     if(!child?.pid||!ready||failed)throw Error('service unavailable');
     prepared=await prepareMac(await macDownload.verifyDownloaded(),updates!.value.version!,assets,folders.userData,child.pid,process.arch==='arm64'||app.runningUnderARM64Translation);
     try{return await quit(true);}
     finally{if(!stopping)await prepared.cancel();prepared=undefined;}
    }
   },async automatic=>{
    await mkdir(app.getPath('userData'),{recursive:true});await writeFile(pref,JSON.stringify({automatic}));
   },automatic);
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
  // Our bar is the title bar; Windows still draws its buttons over it, with its snap layouts. A mac draws its three
  // buttons on the left, in the middle of our 40px; titleBarOverlay tells the page how much room they take.
  const frame=mac?{titleBarOverlay:true,trafficLightPosition:{x:14,y:14}}:{titleBarOverlay:colours,icon};
  win=new BrowserWindow({...placement(state.bounds,areas),minWidth:MINIMUM.width,minHeight:MINIMUM.height,show:false,title:PRODUCT,
   titleBarStyle:'hidden',...frame,backgroundColor:colours.color,webPreferences:{preload:join(app.getAppPath(),'build','preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,allowRunningInsecureContent:false,webviewTag:false}});
  if(!mac)win.removeMenu();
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
  // A mac window closed in full screen leaves its empty screen behind, so it leaves full screen first. The app stays
  // in the Dock, which says by itself that it is still running.
  win.on('close',event=>{if(stopping)return;event.preventDefault();saveNow();
   if(mac){if(win!.isFullScreen()){win!.once('leave-full-screen',()=>win?.hide());win!.setFullScreen(false);}else win!.hide();return;}
   win?.hide();if(background.hide()){
   tray?.displayBalloon({title:'작업은 계속돼요 / Work continues',content:'창을 닫아도 작업은 계속돼요. 알림 영역에서 다시 열거나 종료할 수 있어요.\nWork continues with the window closed. Open or quit from the tray.'});
   void mkdir(app.getPath('userData'),{recursive:true}).then(()=>writeFile(notice,'1')).catch(()=>{});
  }});
  await win.loadURL(statusPage('앱을 시작하고 있어요.',''));
  // A new bundle is acknowledged only after Electron has loaded its first window.
  if(updates){
   const recovered=mac?await recoverMac(folders.userData,app.getVersion()).catch(()=>undefined):undefined;
   if(recovered==='late'){app.exit();return;}
   if(recovered)updates.value={...updates.value,...recovered};
   const first=setTimeout(()=>void updates?.automatic(),recovered?3600000:10000);first.unref();
   const daily=setInterval(()=>void updates?.automatic(),86400000);daily.unref();
  }
  if(wantShow||!startsHidden(process.platform,process.argv,()=>app.getLoginItemSettings()))show();
  // A click on the Dock icon. Listened for only now: the start itself activates the app too, and must not end a hidden start.
  if(mac)app.on('activate',show);
  // Only Electron may prepare the daemon; host startup never waits for sbx.
  preparation=new DaemonPreparation(prepareDaemon,available=>{menu();if(!stopping)child?.stdin.write(available?'sandbox-ready\n':'sandbox-pending\n');});
  void preparation.retry();
  // What must outlive the app runs here, outside the guard (kept.ts). The timer waits while set up is at sbx.
  const setup=watchSandboxes(realKeeper(data));
  retryTimer=setInterval(()=>{if(!stopping&&!failed&&!preparation?.ready&&!setup.underWay())void preparation?.retry();},60000);retryTimer.unref();
  const readyTimer=setTimeout(()=>{child?.kill();void showFailure();},90000);
  try{
   const guard=guardCommand(process.platform,assets,process.pid,[data,assets,preparation.ready?'sandbox-ready':'sandbox-pending']);
   child=spawn(guard.file,guard.args,{cwd:data,windowsHide:true,stdio:'pipe',detached:guard.detached});
   child.stdin.on('error',()=>{});child.stderr.resume();
   const lines=createInterface({input:child.stdout});
   // Once set up has started the daemon, sbx is prepared at once. Not after an installation: set up starts the daemon
   // itself, and two starts would meet.
   const kept=keptServer(setup.keep,line=>{if(child?.stdin.writable)child.stdin.write(line+'\n');},
    (name,result)=>{if(name==='start-sbx'&&'code' in result&&result.code===0)void preparation?.retry();});
   lines.on('line',line=>{const url=readyMessage(line);if(url){clearTimeout(readyTimer);origin=url;ready=served=true;menu();void win?.loadURL(url).catch(()=>showFailure());return;}try{const row=JSON.parse(line);if(row.type==='run')void kept(row);if(row.type==='status'){if(Number.isSafeInteger(row.count)&&row.count>=0)background.update(row.count,programIds(row.updating));else background.unknown();menu();statusReceived?.();answers.row(row.held,row.updating);}if(row.type==='sandbox-problem'&&typeof row.active==='boolean'){cleanupProblem=row.active;menu();}if(row.type==='failed'){clearTimeout(readyTimer);void showFailure();}}catch{}});
   child.once('error',()=>{clearTimeout(readyTimer);answers.gone();void showFailure();});
   child.once('exit',code=>{clearTimeout(readyTimer);answers.gone();if(updating)return;if(stopping)app.exit(code??1);else void showFailure();});
  }catch{clearTimeout(readyTimer);await showFailure();}
 }).catch(()=>{dialog.showErrorBox('실행 오류',failure);app.exit(1);});
}
