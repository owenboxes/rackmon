// What build.ts and package.ts make, worked out from the platform and arguments alone, so it can be tested anywhere.
import {join} from 'node:path';
import type {Configuration} from 'electron-builder';
import {APP_ID,PRODUCT} from './product.js';
import {RELEASES} from './update-feed.js';
import {runtimeDir} from './platform.js';
export {runtimeDir};

export type Plan={platform:'win32'|'darwin';arch:'x64'|'arm64';dirOnly:boolean;signed:boolean};
export function buildPlan(host:string,hostArch:string,args:string[],env:Record<string,string|undefined>):Plan{
 const platform=args.includes('--mac')?'darwin':args.includes('--win')?'win32':host,dirOnly=args.includes('--dir');
 if(platform==='darwin'){
  if(host!=='darwin')throw Error('맥 앱은 맥에서만 만들 수 있어요. 서명(codesign)과 dmg(hdiutil) 도구가 macOS에만 있어요.');
  if(hostArch!=='arm64'&&hostArch!=='x64')throw Error('지원하지 않는 칩이에요: '+hostArch);
  // The node and node-pty files that are put in are this computer's own.
  const wanted=args.find(a=>a.startsWith('--arch='))?.slice(7)??hostArch;
  if(wanted!==hostArch)throw Error(`이 컴퓨터(${hostArch})에서는 ${wanted}용은 만들 수 없어요. 그 칩의 맥에서 만드세요.`);
  return {platform,arch:hostArch,dirOnly,signed:!!(env.CSC_LINK||env.CSC_NAME)};
 }
 if(platform!=='win32'||host!=='win32'||hostArch!=='x64')throw Error('Windows x64 build required');
 return {platform,arch:'x64',dirOnly,signed:false};
}

export function builderConfig(plan:Plan,dir:string):{target:string[];config:Configuration}{
 const runtime=runtimeDir(plan),name=PRODUCT.replaceAll(' ','-');
 const shared={publish:[RELEASES],appId:APP_ID,productName:PRODUCT,extraMetadata:{description:PRODUCT,author:{name:PRODUCT}},electronVersion:'45.8.3',directories:{output:'release'},
  extraResources:[{from:runtime,to:'runtime'},{from:runtime+'/node_modules',to:'runtime/node_modules'}],asar:true,npmRebuild:false};
 const files=(pictures:string[])=>['build/main.cjs','build/preload.cjs',...pictures,'package.json'];
 if(plan.platform==='win32')return {target:[plan.dirOnly?'dir':'nsis'],config:{...shared,files:files(['assets/icon.ico']),
  win:{target:'nsis',signExecutable:false,icon:'assets/icon.ico'},nsis:{include:join(dir,'installer.nsh'),installerIcon:'assets/icon.ico',uninstallerIcon:'assets/icon.ico',oneClick:false,perMachine:false,allowElevation:false,allowToChangeInstallationDirectory:false,deleteAppDataOnUninstall:false,runAfterFinish:false,artifactName:name+'-${version}-Setup.${ext}'}}};
 return {target:plan.dirOnly?['dir']:['dmg','zip'],config:{...shared,files:files(['assets/trayTemplate.png','assets/trayTemplate@2x.png']),
  mac:{icon:'assets/icon-mac.png',category:'public.app-category.developer-tools',artifactName:name+'-${version}-mac-${arch}.${ext}',
   // Without an identity the app is signed ad-hoc. The hardened runtime is off then: with it, macOS would refuse to
   // load the app's own libraries, which an ad-hoc signature cannot vouch for (electron-builder warns of this).
   ...(plan.signed?{}:{identity:'-',hardenedRuntime:false})}}};
}
/** Libraries in "otool -L <node>" output that a mac without this node's installer would not have. */
export function foreignLibraries(output:string):string[]{
 return output.split('\n').filter(line=>/^\s/.test(line)).map(line=>line.trim().split(' (')[0]!)
  .filter(path=>path&&!path.startsWith('/usr/lib/')&&!path.startsWith('/System/Library/'));
}
