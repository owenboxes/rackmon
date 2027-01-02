// The parts of the mac app that are plain functions: the platform is an argument, so they run on Windows too.
// Passing here is not a pass on a mac.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFile} from 'node:fs/promises';
import {dataFolders,guardCommand,startsHidden,toolPath,words} from '../platform.js';
import {builderConfig,buildPlan,foreignLibraries,runtimeDir} from '../package-config.js';
import {macLoginSetting} from '../background.js';
import {Updates} from '../updates.js';
import {statusPage} from '../theme.js';
import {RELEASE_PAGE} from '../release-page.js';
import {macIconSvg,trayTemplateSvg} from '../icon.js';
import {isApple,keys} from '../../frontend/core/shortcut.js';

test('data folders: Windows keeps LOCALAPPDATA, a mac uses Application Support',()=>{
 assert.deepEqual(dataFolders('win32',{LOCALAPPDATA:'C:\\Users\\a\\AppData\\Local'},'C:\\Users\\a'),
  {userData:'C:\\Users\\a\\AppData\\Local\\agent-world-desktop',data:'C:\\Users\\a\\AppData\\Local\\agent-world'});
 assert.deepEqual(dataFolders('darwin',{LOCALAPPDATA:'ignored'},'/Users/a'),
  {userData:'/Users/a/Library/Application Support/agent-world-desktop',data:'/Users/a/Library/Application Support/agent-world'});
 assert.throws(()=>dataFolders('win32',{},'C:\\Users\\a'),/데이터 폴더/);
 assert.throws(()=>dataFolders('linux',{},'/home/a'),/지원하지/);
});
test('a mac app opened by its icon also looks in the usual install folders, after its own PATH',()=>{
 assert.equal(toolPath('/usr/bin:/bin:/opt/homebrew/bin','/Users/a'),
  '/usr/bin:/bin:/opt/homebrew/bin:/Users/a/.local/bin:/usr/local/bin:/Users/a/.opencode/bin:/Users/a/.docker/bin:/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/sbin');
 // Without a PATH the system folders come first, as in the backend.
 assert.equal(toolPath(undefined,'/Users/a').split(':')[0],'/usr/bin');
 assert.ok(toolPath(undefined,'/Users/a').split(':').includes('/opt/homebrew/bin'));
});
test('the backend is started through the guard of the platform; the Windows command is unchanged',()=>{
 assert.deepEqual(guardCommand('win32','C:\\app\\runtime',42,['C:\\data','C:\\app\\runtime','sandbox-ready']),{
  file:'C:\\app\\runtime\\job-guard.exe',detached:false,
  args:['42','C:\\app\\runtime\\node.exe','C:\\app\\runtime\\desktop\\backend.mjs','C:\\data','C:\\app\\runtime','sandbox-ready']});
 assert.deepEqual(guardCommand('darwin','/A.app/Contents/Resources/runtime',42,['/data','/A.app/Contents/Resources/runtime','sandbox-pending']),{
  file:'/A.app/Contents/Resources/runtime/node',detached:true,
  args:['/A.app/Contents/Resources/runtime/desktop/job-guard.mjs','42','/A.app/Contents/Resources/runtime/node',
   '/A.app/Contents/Resources/runtime/desktop/backend.mjs','/data','/A.app/Contents/Resources/runtime','sandbox-pending']});
});
test('a start at login is hidden: by its argument on Windows, by what macOS says on a mac',()=>{
 const login=(wasOpenedAtLogin:boolean)=>()=>({wasOpenedAtLogin});
 assert.equal(startsHidden('win32',['x','--hidden'],login(false)),true);
 assert.equal(startsHidden('win32',['x'],()=>{throw Error('not asked on Windows');}),false);
 assert.equal(startsHidden('darwin',['x'],login(true)),true);
 assert.equal(startsHidden('darwin',['x'],login(false)),false);
 assert.equal(startsHidden('darwin',['x','--hidden'],login(false)),true);
});
test('the mac login setting is read back: macOS can refuse it without an error',()=>{
 const app=(after:{openAtLogin:boolean;status?:string})=>{const writes:unknown[]=[];return {writes,getLoginItemSettings:()=>after,setLoginItemSettings:(value:unknown)=>writes.push(value)};};
 const on=app({openAtLogin:true,status:'enabled'});
 assert.deepEqual(macLoginSetting(on),{on:true,problem:false});assert.equal(on.writes.length,0);
 assert.deepEqual(macLoginSetting(on,true),{on:true,problem:false});assert.deepEqual(on.writes,[{openAtLogin:true}]);
 assert.deepEqual(macLoginSetting(app({openAtLogin:false,status:'requires-approval'}),true),{on:false,problem:true});
 assert.deepEqual(macLoginSetting(app({openAtLogin:false}),true),{on:false,problem:true});
 assert.deepEqual(macLoginSetting(app({openAtLogin:false}),false),{on:false,problem:false});
});
test('the words name the right places; Windows words are as they were',()=>{
 assert.equal(words('win32').loginAtStart,'Windows를 시작할 때 실행');
 assert.match(words('win32').failure,/알림 영역에서 종료.*\n.*Quit from the tray/);
 assert.equal(words('darwin').loginAtStart,'로그인할 때 시작');
 assert.match(words('darwin').failure,/메뉴 막대에서 종료.*\n.*menu bar/);
 assert.doesNotMatch(words('darwin').failure,/알림 영역|tray/);
});
test('Windows builds as before; a mac build is asked for on a mac only, for its own chip',()=>{
 assert.deepEqual(buildPlan('win32','x64',[],{}),{platform:'win32',arch:'x64',dirOnly:false,signed:false});
 assert.equal(buildPlan('win32','x64',['--dir'],{}).dirOnly,true);
 assert.throws(()=>buildPlan('win32','arm64',[],{}),/Windows x64 build required/);
 for(const host of ['win32','linux'])assert.throws(()=>buildPlan(host,'x64',['--mac'],{}),/맥에서만/);
 assert.throws(()=>buildPlan('linux','x64',[],{}),/Windows x64 build required/);
 assert.deepEqual(buildPlan('darwin','arm64',[],{}),{platform:'darwin',arch:'arm64',dirOnly:false,signed:false});
 assert.equal(buildPlan('darwin','x64',['--mac','--arch=x64'],{}).arch,'x64');
 assert.throws(()=>buildPlan('darwin','arm64',['--arch=x64'],{}),/x64용은/);
 assert.throws(()=>buildPlan('darwin','arm64',['--win'],{}),/Windows x64 build required/);
 assert.equal(buildPlan('darwin','arm64',[],{CSC_LINK:'x'}).signed,true);
 assert.equal(buildPlan('darwin','arm64',[],{CSC_NAME:'x'}).signed,true);
});
test('each build has its own runtime folder; the Windows one is where it was',()=>{
 assert.equal(runtimeDir({platform:'win32',arch:'x64'}),'build/runtime');
 assert.equal(runtimeDir({platform:'darwin',arch:'arm64'}),'build/mac-arm64/runtime');
 assert.equal(runtimeDir({platform:'darwin',arch:'x64'}),'build/mac-x64/runtime');
});
test('package settings: NSIS for Windows as before; dmg and zip for a mac, ad-hoc signed without an identity',()=>{
 const windows=builderConfig(buildPlan('win32','x64',[],{}),'D');
 assert.deepEqual(windows.target,['nsis']);
 assert.deepEqual(windows.config.files,['build/main.cjs','build/preload.cjs','assets/icon.ico','package.json']);
 assert.deepEqual(windows.config.extraResources,[{from:'build/runtime',to:'runtime'},{from:'build/runtime/node_modules',to:'runtime/node_modules'}]);
 assert.equal(windows.config.win!.signExecutable,false);assert.equal(windows.config.mac,undefined);
 assert.deepEqual(builderConfig(buildPlan('win32','x64',['--dir'],{}),'D').target,['dir']);

 const mac=builderConfig(buildPlan('darwin','arm64',[],{}),'D');
 assert.deepEqual(mac.target,['dmg','zip']);
 assert.deepEqual(mac.config.extraResources,[{from:'build/mac-arm64/runtime',to:'runtime'},{from:'build/mac-arm64/runtime/node_modules',to:'runtime/node_modules'}]);
 assert.deepEqual(mac.config.files,['build/main.cjs','build/preload.cjs','assets/trayTemplate.png','assets/trayTemplate@2x.png','package.json']);
 assert.equal(mac.config.mac!.icon,'assets/icon-mac.png');
 assert.deepEqual([mac.config.mac!.identity,mac.config.mac!.hardenedRuntime],['-',false]);
 assert.match(String(mac.config.mac!.artifactName),/-\$\{version\}-mac-\$\{arch\}\.\$\{ext\}$/);
 const signed=builderConfig(buildPlan('darwin','arm64',[],{CSC_LINK:'x'}),'D');
 assert.equal('identity' in signed.config.mac!,false);assert.equal('hardenedRuntime' in signed.config.mac!,false);
});
test('a node that needs libraries outside macOS (Homebrew) is not put into the app',()=>{
 const official='/usr/local/bin/node:\n\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0)\n\t/usr/lib/libc++.1.dylib (compatibility version 1.0.0)\n';
 assert.deepEqual(foreignLibraries(official),[]);
 assert.deepEqual(foreignLibraries(official+'\t/opt/homebrew/opt/libuv/lib/libuv.1.dylib (compatibility version 2.0.0)\n\t@rpath/libnode.141.dylib (compatibility version 0.0.0)\n'),
  ['/opt/homebrew/opt/libuv/lib/libuv.1.dylib','@rpath/libnode.141.dylib']);
});
test('a translocated mac is told about a new version and sent to the releases page; nothing is downloaded or installed',async()=>{
 let opened=0;
 const updates=new Updates('0.5.0',{check:async()=>({version:'0.5.1',notes:'n'}),manual:async()=>'location' as const,open:async()=>{opened++;},download:async()=>{assert.fail();},
  verify:async()=>{throw Error('never');},install:async()=>{throw Error('never');}},async()=>{});
 await updates.check();assert.equal(updates.value.phase,'available');assert.equal(updates.value.manual,'location');assert.equal(opened,0);
 for(let i=0;i<2;i++){await updates.download();assert.deepEqual([updates.value.phase,updates.value.version,updates.value.progress],['available','0.5.1',undefined]);}
 assert.equal(opened,2);await updates.install();assert.equal(updates.value.phase,'available');
 assert.equal(RELEASE_PAGE,'https://github.com/owenboxes/rackmon/releases/latest');
});
test('the start page leaves room for window buttons on the left, which is zero on Windows',()=>{
 const html=decodeURIComponent(statusPage('a','b'));
 assert.match(html,/header\{[^}]*padding-left:calc\(env\(titlebar-area-x,0px\) \+ 14px\)/);
});
test('the title bar leaves the same room and keeps the list column its width',async()=>{
 const css=await readFile('../frontend/base.css','utf8');
 assert.match(css,/\.aw-title\{[^}]*padding-left:env\(titlebar-area-x,0px\)/);
 assert.match(css,/\.aw-brand\{width:calc\(248px - env\(titlebar-area-x,0px\)\)/);
});
test('shortcuts are shown as the keyboard has them; Windows text is unchanged',()=>{
 for(const platform of ['MacIntel','iPhone','iPad'])assert.equal(isApple(platform),true,platform);
 for(const platform of ['Win32','Linux x86_64',''])assert.equal(isApple(platform),false,platform);
 assert.deepEqual([keys('B',false),keys('Enter',false),keys('B',true),keys('Enter',true)],['Ctrl+B','Ctrl+Enter','⌘B','⌘Enter']);});
test('the mac pictures come from the icon: a margin for the Dock, one colour and no background for the menu bar',async()=>{
 const [full,small]=await Promise.all(['assets/icon.svg','assets/icon-small.svg'].map(file=>readFile(file,'utf8')));
 const dock=macIconSvg(full!);
 assert.match(dock,/^<svg[^>]*width="1024"[^>]*height="1024"/);assert.match(dock,/x="100" y="100" width="824" height="824"/);
 const tray=trayTemplateSvg(small!,16);
 assert.match(tray,/width="16" height="16"/);assert.doesNotMatch(tray,/<rect|#19d3ee|#eceff4|#171a21/);
 assert.equal(tray.match(/<path /g)!.length,small!.match(/<path /g)!.length);
 for(const [file,size] of [['icon-mac.png',1024],['trayTemplate.png',16],['trayTemplate@2x.png',32]] as const){
  const png=await readFile('assets/'+file);
  assert.deepEqual([png.subarray(1,4).toString(),png.readUInt32BE(16),png.readUInt32BE(20)],['PNG',size,size],file);
 }
});
test('the mac workflow runs by hand or for the mac-test branch only, and can only read',async()=>{
 const yml=await readFile('../.github/workflows/macos.yml','utf8');
 assert.match(yml,/^on:\r?\n  workflow_dispatch:\r?\n  push:\r?\n    branches: \[mac-test\]\r?\n\r?\npermissions:\r?\n  contents: read\r?\n/m);
 assert.doesNotMatch(yml,/secrets\.|pull_request|schedule:|contents: write/);
});
