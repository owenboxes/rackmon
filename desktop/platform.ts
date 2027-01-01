// What differs between Windows and a mac in the window process, as plain functions of the platform. No electron import.
import {posix,win32} from 'node:path';
import {dataFolder,setupFolders,withFolder,withToolPath} from '../backend/platform.js';

/** userData keeps the window's own files; data is the service's. The names are the same on both systems. */
export function dataFolders(platform:string,env:Record<string,string|undefined>,home:string){
 if(platform==='win32'){
  if(!env.LOCALAPPDATA)throw Error('사용자 데이터 폴더를 찾을 수 없어요.');
 }else if(platform!=='darwin')throw Error('이 운영체제는 지원하지 않아요.');
 // The service's folder is the one the backend uses by itself; the window's is beside it.
 const data=dataFolder(platform,env,home),path=platform==='win32'?win32:posix;
 return {userData:path.join(path.dirname(data),'agent-world-desktop'),data};
}
/** The backend's list of install folders for a mac app opened by its icon, and Homebrew's sbin after it. */
export function toolPath(current:string|undefined,home:string):string{
 return [...new Set([...withToolPath(current,'darwin',home).split(':'),'/opt/homebrew/sbin'])].join(':');
}
/** The PATH of the window process and of all it starts: on a mac the folders above, and on both systems the folders
 * that Docker Sandboxes and Ollama are installed in, there yet or not. So a program set up while the app runs is found
 * without opening the app again. */
export function startPath(platform:NodeJS.Platform,current:string|undefined,env:Record<string,string|undefined>,home:string):string{
 const folders=setupFolders(platform,env,home);
 return [...folders.sandboxes,...folders.ollama].reduce((path,folder)=>withFolder(path,folder,platform),platform==='darwin'?toolPath(current,home):current??'');
}
/** The backend always runs under a guard that ends its whole tree when the app is gone. rest: backend arguments. */
export function guardCommand(platform:string,assets:string,app:number,rest:string[]){
 if(platform==='win32'){
  const at=(name:string)=>win32.join(assets,name);
  return {file:at('job-guard.exe'),args:[String(app),at('node.exe'),at('desktop/backend.mjs'),...rest],detached:false};
 }
 const at=(name:string)=>posix.join(assets,name);
 // Detached: whatever is sent to the app's process group does not take the guard with it.
 return {file:at('node'),args:[at('desktop/job-guard.mjs'),String(app),at('node'),at('desktop/backend.mjs'),...rest],detached:true};
}
/** Windows passes --hidden to a login start; a mac login item takes no arguments, and says so itself. */
export function startsHidden(platform:string,argv:string[],login:()=>{wasOpenedAtLogin?:boolean}):boolean{
 return argv.includes('--hidden')||platform==='darwin'&&login().wasOpenedAtLogin===true;
}
/** Where build.ts puts the runtime, relative to desktop/. The Windows folder is where it always was. */
export const runtimeDir=({platform,arch}:{platform:string;arch:string})=>platform==='darwin'?`build/mac-${arch}/runtime`:'build/runtime';
export function words(platform:string){
 const mac=platform==='darwin';
 return {
  loginAtStart:mac?'로그인할 때 시작':'Windows를 시작할 때 실행',
  failure:`앱을 시작하거나 계속 실행할 수 없어요. ${mac?'메뉴 막대':'알림 영역'}에서 종료한 뒤 다시 열어 주세요.\nThe local service could not start or stopped. Quit from the ${mac?'menu bar':'tray'} and reopen the app.`,
 };
}
