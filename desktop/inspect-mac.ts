// "npm run inspect" on a mac, after "npm run package": what is in the app, whether it may run, and its signature.
import {readdir,readFile,stat,mkdtemp,rm} from 'node:fs/promises';
import {join,relative,resolve} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {execFileSync,spawnSync} from 'node:child_process';
import {listPackage,extractFile} from '@electron/asar';
import {PRODUCT} from './product.js';
import {runtimeDir,buildPlan} from './package-config.js';
import {packages} from './inspect-packages.js';
const {version}=JSON.parse(await readFile('package.json','utf8')) as {version:string};
const plan=buildPlan(process.platform,process.arch,process.argv.slice(2),process.env);
const app=resolve('release',plan.arch==='x64'?'mac':'mac-'+plan.arch,PRODUCT+'.app');
const resources=join(app,'Contents/Resources'),runtime=join(resources,'runtime'),built=resolve(runtimeDir(plan));
const violations:string[]=[],native=`node_modules/node-pty/prebuilds/darwin-${plan.arch}`;

// Our own files only: Electron's, node's and the packages' own builds carry their builders' paths.
const personal=[homedir(),resolve('..')].map(path=>Buffer.from(path));
let count=0;
for(const name of await readdir(runtime,{recursive:true})){
 const file=join(runtime,name);if(!(await stat(file)).isFile())continue;count++;
 if(/(?:^|\/)(?:\.env(?:\..*)?|data|logs?|tests?)(?:\/|$)|\.test\.|\.map$/i.test(name))violations.push(name);
 if(name==='node'||name.startsWith('node_modules/'))continue;
 const bytes=await readFile(file);if(personal.some(path=>bytes.includes(path)))violations.push('personal-path:'+name);
}
const asar=join(resources,'app.asar'),entries=listPackage(asar,{isPack:false});
if(entries.some(n=>/test|README|\.env/i.test(n)))violations.push('asar allowlist');
for(const wanted of ['/build/preload.cjs','/assets/trayTemplate.png','/assets/trayTemplate@2x.png'])if(!entries.includes(wanted))violations.push('not packaged:'+wanted);
if(JSON.parse(extractFile(asar,'package.json').toString()).dependencies)violations.push('unexpected runtime dependencies');
for(const name of packages(extractFile(asar,'build/main.cjs').toString()))if(name!=='electron')violations.push('window process imports unpackaged '+name);
for(const name of packages(extractFile(asar,'build/preload.cjs').toString(),true))if(name!=='electron')violations.push('preload imports '+name);

// Everything the build prepared reached the app, and what has to be run can be.
const present=new Set(await readdir(runtime,{recursive:true}));
for(const name of await readdir(built,{recursive:true}))if(!present.has(name))violations.push('not packaged:'+name);
for(const name of ['node','desktop/job-guard.mjs','desktop/backend.mjs',native+'/pty.node',native+'/spawn-helper'])if(!present.has(name))violations.push('missing:'+name);
for(const name of ['node',native+'/spawn-helper'])if(present.has(name)&&!((await stat(join(runtime,name))).mode&0o111))violations.push('not executable:'+name);
if((await readdir(join(runtime,'node_modules/node-pty/prebuilds'))).join()!==`darwin-${plan.arch}`)violations.push('other platforms\' native files');
if(!await stat(join(resources,'LICENSES.chromium.html')).catch(()=>null))violations.push('missing Chromium notices');

// Loads the packages with the packaged node, which has no other package folder to borrow from.
const imported=new Set<string>();
for(const name of present)if(/\.[cm]?js$/.test(name)&&!/^(?:node_modules|dist)\//.test(name))for(const pkg of packages(await readFile(join(runtime,name),'utf8')))imported.add(pkg);
for(const name of ['ws','node-pty'])if(!imported.has(name))violations.push('import scan missed '+name);
const load="const {createRequire}=require('node:module'),{join,relative}=require('node:path');const [root,name]=process.argv.slice(1),load=createRequire(join(root,'backend','load.mjs'));if(relative(root,load.resolve(name)).startsWith('..'))process.exit(1);load(name);";
for(const name of imported){
 try{execFileSync(join(runtime,'node'),['-e',load,runtime,name],{cwd:runtime,env:{PATH:'/usr/bin:/bin'},stdio:'pipe',timeout:30000});}catch{violations.push('missing runtime package:'+name);continue;}
 if(!(await readdir(join(runtime,'node_modules',name))).some(f=>/^licen[cs]e/i.test(f)))violations.push('missing licence:'+name);
}

const verify=(path:string)=>{if(spawnSync('codesign',['--verify','--deep','--strict',path],{stdio:'inherit'}).status!==0)violations.push('signature does not verify:'+relative(resolve('.'),path));};
verify(app);
const adhoc=/Signature=adhoc/.test(spawnSync('codesign',['--display','--verbose=2',app],{encoding:'utf8'}).stderr);
const sizes:Record<string,number>={};
if(!plan.dirOnly){
 const name=`${PRODUCT.replaceAll(' ','-')}-${version}-mac-${plan.arch}`;
 for(const file of [name+'.dmg',name+'.zip']){const found=await stat(resolve('release',file)).catch(()=>null);if(found)sizes[file]=found.size;else violations.push('missing:'+file);}
 const feed=await readFile(resolve('release/latest-mac.yml'),'utf8').catch(()=>'');
 if(!feed.includes(name+'.zip')||!feed.includes('version: '+version))violations.push('latest-mac.yml does not name this build');
 // The app as a user gets it out of the zip still has its signature.
 const temp=await mkdtemp(join(tmpdir(),'aw-zip-inspect-'));
 try{execFileSync('ditto',['-x','-k',resolve('release',name+'.zip'),temp],{stdio:'pipe'});verify(join(temp,PRODUCT+'.app'));}
 finally{await rm(temp,{recursive:true,force:true});}
}
console.log(JSON.stringify({measurement:'mac package inspection',arch:plan.arch,adhoc,runtimeFileCount:count,asarEntries:entries,runtimePackages:[...imported].sort(),sizes,violations}));
if(violations.length)process.exitCode=1;
