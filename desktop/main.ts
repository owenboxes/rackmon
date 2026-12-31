import {app,BrowserWindow,dialog,shell,session} from 'electron';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {join} from 'node:path';
import {mkdir} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {navigation,readyMessage} from './policy.js';
const local=process.env.LOCALAPPDATA;
if(!local)throw Error('사용자 데이터 폴더를 찾을 수 없어요.');
app.setPath('userData',join(local,'agent-world-desktop'));
const locked=app.requestSingleInstanceLock();
let win:BrowserWindow|undefined,child:ChildProcessWithoutNullStreams|undefined,origin='',stopping=false,busy=true,asking=false;
const failure='앱을 시작하거나 계속 실행할 수 없어요. 앱을 닫고 다시 열어 주세요.\nThe local service could not start or stopped. Close and reopen the app.';
async function showFailure(){origin='';if(win&&!win.isDestroyed())await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<meta charset="utf-8"><title>실행 오류</title><h1>실행 오류</h1><p style="white-space:pre-line">'+failure+'</p>'));}
function stop(){if(stopping)return;stopping=true;child?.stdin.end('quit\n');const timer=setTimeout(()=>{child?.kill();app.exit();},8000);timer.unref();if(!child||child.exitCode!==null)app.exit();}
if(!locked)app.quit();
else{
 app.on('second-instance',()=>{if(win){if(win.isMinimized())win.restore();win.show();win.focus();}});
 app.on('before-quit',event=>{if(!stopping){event.preventDefault();win?.close();}});
 app.on('window-all-closed',stop);
 void app.whenReady().then(async()=>{
  const assets=app.isPackaged?join(process.resourcesPath,'runtime'):join(app.getAppPath(),'build','runtime');
  const data=join(local,'agent-world');await mkdir(data,{recursive:true});
  const s=session.defaultSession;
  s.setPermissionRequestHandler((_web,_permission,callback)=>callback(false));s.setPermissionCheckHandler(()=>false);
  s.on('will-download',event=>event.preventDefault());
  s.webRequest.onBeforeRequest((details,callback)=>{const u=details.url;const allowed=u.startsWith('data:')&&!origin||origin&&(navigation(u,origin)==='local'||u.startsWith('ws://'+new URL(origin).host+'/'));callback({cancel:!allowed});});
  win=new BrowserWindow({width:1280,height:850,show:false,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,allowRunningInsecureContent:false,webviewTag:false}});
  win.removeMenu();
  const external=(url:string)=>{if(navigation(url,origin)==='external')void shell.openExternal(url);};
  win.webContents.setWindowOpenHandler(({url})=>{external(url);return{action:'deny'};});
  win.webContents.on('will-navigate',(event,url)=>{if(navigation(url,origin)!=='local'){event.preventDefault();external(url);}});
  win.webContents.on('will-redirect',(event,url)=>{if(navigation(url,origin)!=='local')event.preventDefault();});
  win.webContents.on('will-attach-webview',event=>event.preventDefault());
  win.on('close',event=>{if(stopping)return;event.preventDefault();if(asking)return;asking=true;void(async()=>{
   // Team tasks can outlive an interactive terminal; confirm conservatively.
   {const result=await dialog.showMessageBox(win!,{type:'question',message:busy?'실행 중인 작업이 있을 수 있어요. 모두 멈추고 종료할까요?':'앱을 종료할까요? 진행 중인 작업도 함께 멈춰요.',buttons:['계속하기','종료하기'],defaultId:0,cancelId:0,noLink:true});if(result.response!==1){asking=false;return;}}
   stop();
  })();});
  await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<meta charset="utf-8"><title>시작 중</title><h1>앱을 시작하고 있어요.</h1>'));
  win.show();
  const readyTimer=setTimeout(()=>{child?.kill();void showFailure();},30000);
  try{
   child=spawn(join(assets,'job-guard.exe'),[String(process.pid),join(assets,'node.exe'),join(assets,'desktop/backend.mjs'),data,assets],{cwd:data,windowsHide:true,stdio:'pipe'});
   child.stdin.on('error',()=>{});child.stderr.resume();
   const lines=createInterface({input:child.stdout});
   lines.on('line',line=>{const url=readyMessage(line);if(url){clearTimeout(readyTimer);origin=url;void win?.loadURL(url).catch(()=>showFailure());return;}try{const row=JSON.parse(line);if(row.type==='status'&&typeof row.busy==='boolean')busy=row.busy;if(row.type==='failed'){clearTimeout(readyTimer);void showFailure();}}catch{}});
   child.once('error',()=>{clearTimeout(readyTimer);void showFailure();});
   child.once('exit',()=>{clearTimeout(readyTimer);if(stopping)app.exit();else void showFailure();});
  }catch{clearTimeout(readyTimer);await showFailure();}
 }).catch(()=>{void dialog.showErrorBox('실행 오류',failure);app.exit(1);});
}
