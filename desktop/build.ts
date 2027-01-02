import {rolldown} from 'rolldown';
import {buildUi} from '../frontend/build.js';
import {mkdir,copyFile,cp,readFile,writeFile,readdir,rm,chmod} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {PRODUCT} from './product.js';
import {buildPlan,foreignLibraries,runtimeDir,type Plan} from './package-config.js';
const dir=fileURLToPath(new URL('.',import.meta.url)),root=resolve(dir,'..');
export async function build(plan:Plan=buildPlan(process.platform,process.arch,[],process.env)){
 const mac=plan.platform==='darwin',runtime=join(dir,runtimeDir(plan));
 // The node that runs this build goes into the app. One that needs other installed libraries (Homebrew) would not
 // start on another mac, so it is refused before anything is made.
 if(mac){const libraries=foreignLibraries(execFileSync('otool',['-L',process.execPath],{encoding:'utf8'}));
  if(libraries.length)throw Error('이 node는 다른 라이브러리가 필요해요. nodejs.org에서 받은 node로 만드세요: '+libraries.join(', '));}
 await rm(runtime,{recursive:true,force:true});
 await mkdir(runtime,{recursive:true});
 for(const [input,file,format] of [['main.ts','main.cjs','cjs'],['preload.ts','preload.cjs','cjs'],['backend.ts','runtime/backend.mjs','es']] as const){
  const bundle=await rolldown({input:join(dir,input),platform:'node',external:['electron','node-pty','ws'],resolve:{extensionAlias:{'.js':['.ts','.js']}}});
  try{await bundle.write(input==='backend.ts'?{dir:runtime,format,sourcemap:false,preserveModules:true,preserveModulesRoot:root,entryFileNames:'[name].mjs'}:{file:join(dir,'build',file),format,sourcemap:false,codeSplitting:false});}finally{await bundle.close();}
 }
 await buildUi(join(runtime,'dist'));
 if(mac){
  execFileSync('/usr/bin/clang',['-Wall','-Werror',join(dir,'mac-swap.c'),'-o',join(runtime,'mac-swap')]);
  // The guard is one script, run by the packaged node (mac-guard.ts).
  const bundle=await rolldown({input:join(dir,'job-guard.ts'),platform:'node',resolve:{extensionAlias:{'.js':['.ts','.js']}}});
  try{await bundle.write({file:join(runtime,'desktop/job-guard.mjs'),format:'es',sourcemap:false,codeSplitting:false});}finally{await bundle.close();}
  await copyFile(process.execPath,join(runtime,'node'));await chmod(join(runtime,'node'),0o755);
 }else{
  execFileSync('C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe',['/nologo','/target:exe','/optimize+','/out:'+join(runtime,'job-guard.exe'),join(dir,'job-guard.cs')],{stdio:'pipe'});
  await copyFile(process.execPath,join(runtime,'node.exe'));
 }
 await mkdir(join(runtime,'config'),{recursive:true});await copyFile(join(root,'config/prices.json'),join(runtime,'config/prices.json'));
 await mkdir(join(runtime,'hooks'),{recursive:true});
 for(const name of(await readdir(join(root,'hooks'))).filter(n=>n.endsWith('.cjs')))await copyFile(join(root,'hooks',name),join(runtime,'hooks',name));
 // The Linux tools for a project without packages of its own are installed from the app's package files (agent-runner.ts).
 const {author:_author,...manifest}=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
 await writeFile(join(runtime,'package.json'),JSON.stringify(manifest,null,2));await copyFile(join(root,'package-lock.json'),join(runtime,'package-lock.json'));
 let licenses=PRODUCT+' — MIT\n\n'+await readFile(join(root,'LICENSE'),'utf8');
 for(const name of ['ws','node-pty']){
  const source=join(root,'node_modules',name),target=join(runtime,'node_modules',name);await mkdir(target,{recursive:true});
  const pkg=JSON.parse(await readFile(join(source,'package.json'),'utf8'));
  const native='prebuilds/'+plan.platform+'-'+plan.arch;
  const files=name==='ws'?['package.json','index.js','wrapper.mjs','lib','LICENSE']:['package.json','lib',native,'LICENSE'];
  for(const file of files)await cp(join(source,file),join(target,file),{recursive:true,filter:path=>!path.endsWith('.pdb')&&!path.endsWith('.map')&&!path.includes('.test.')});
  // node-pty starts terminals on a mac through this program, and its package does not mark it as one.
  if(mac&&name==='node-pty')await chmod(join(target,native,'spawn-helper'),0o755);
  licenses+='\n\n'+name+' '+pkg.version+' — '+pkg.license+'\n'+await readFile(join(source,'LICENSE'),'utf8');
 }
 for(const name of ['react','react-dom','scheduler'])licenses+='\n\n'+name+' — MIT\n'+await readFile(join(root,'node_modules',name,'LICENSE'),'utf8');
 licenses+='\n\nPretendard — SIL Open Font License 1.1\n'+await readFile(join(root,'frontend/ui/fonts/PretendardVariable-LICENSE.txt'),'utf8');
 if(!mac)licenses+='\n\nwinpty — MIT\n'+await readFile(join(root,'node_modules/node-pty/deps/winpty/LICENSE'),'utf8');
 const version=process.versions.node;
 const response=await fetch('https://raw.githubusercontent.com/nodejs/node/v'+version+'/LICENSE');if(!response.ok)throw Error('Node license download failed');
 licenses+='\n\nNode '+version+'\n'+await response.text();
 licenses+='\n\nElectron 45.8.3 — MIT; Chromium third-party notices are LICENSES.chromium.html '+(mac?'in the Resources folder of the app':'next to the executable')+'.\n'+await readFile(join(dir,'node_modules/electron/LICENSE'),'utf8');
 await writeFile(join(runtime,'THIRD-PARTY-LICENSES.txt'),licenses);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await build();
