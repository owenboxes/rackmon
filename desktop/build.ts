import {rolldown} from 'rolldown';
import {buildUi} from '../frontend/build.js';
import {mkdir,copyFile,cp,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {PRODUCT} from './product.js';
const dir=fileURLToPath(new URL('.',import.meta.url)),root=resolve(dir,'..');
export const runtime=join(dir,'build/runtime');
export async function build(){
 if(process.platform!=='win32'||process.arch!=='x64')throw Error('Windows x64 build required');
 await rm(runtime,{recursive:true,force:true});
 await mkdir(runtime,{recursive:true});
 for(const [input,file,format] of [['main.ts','main.cjs','cjs'],['preload.ts','preload.cjs','cjs'],['backend.ts','runtime/backend.mjs','es']] as const){
  const bundle=await rolldown({input:join(dir,input),platform:'node',external:['electron','node-pty','ws'],resolve:{extensionAlias:{'.js':['.ts','.js']}}});
  try{await bundle.write(input==='backend.ts'?{dir:runtime,format,sourcemap:false,preserveModules:true,preserveModulesRoot:root,entryFileNames:'[name].mjs'}:{file:join(dir,'build',file),format,sourcemap:false,codeSplitting:false});}finally{await bundle.close();}
 }
 await buildUi(join(runtime,'dist'));
 execFileSync('C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe',['/nologo','/target:exe','/optimize+','/out:'+join(runtime,'job-guard.exe'),join(dir,'job-guard.cs')],{stdio:'pipe'});
 await copyFile(process.execPath,join(runtime,'node.exe'));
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
  const files=name==='ws'?['package.json','index.js','wrapper.mjs','lib','LICENSE']:['package.json','lib','prebuilds/win32-x64','LICENSE'];
  for(const file of files)await cp(join(source,file),join(target,file),{recursive:true,filter:path=>!path.endsWith('.pdb')&&!path.endsWith('.map')&&!path.includes('.test.')});
  licenses+='\n\n'+name+' '+pkg.version+' — '+pkg.license+'\n'+await readFile(join(source,'LICENSE'),'utf8');
 }
 for(const name of ['react','react-dom','scheduler'])licenses+='\n\n'+name+' — MIT\n'+await readFile(join(root,'node_modules',name,'LICENSE'),'utf8');
 licenses+='\n\nPretendard — SIL Open Font License 1.1\n'+await readFile(join(root,'frontend/ui/fonts/PretendardVariable-LICENSE.txt'),'utf8');
 licenses+='\n\nwinpty — MIT\n'+await readFile(join(root,'node_modules/node-pty/deps/winpty/LICENSE'),'utf8');
 const version=process.versions.node;
 const response=await fetch('https://raw.githubusercontent.com/nodejs/node/v'+version+'/LICENSE');if(!response.ok)throw Error('Node license download failed');
 licenses+='\n\nNode '+version+'\n'+await response.text();
 licenses+='\n\nElectron 45.8.3 — MIT; Chromium third-party notices are LICENSES.chromium.html next to the executable.\n'+await readFile(join(dir,'node_modules/electron/LICENSE'),'utf8');
 await writeFile(join(runtime,'THIRD-PARTY-LICENSES.txt'),licenses);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await build();
