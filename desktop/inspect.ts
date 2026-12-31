import {readdir,readFile,stat,mkdtemp,rm} from 'node:fs/promises';
import {join,resolve,relative} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {isBuiltin} from 'node:module';
import {parseAst} from 'rolldown/parseAst';
import {listPackage,extractFile} from '@electron/asar';
import {PRODUCT} from './product.js';
const {version}=JSON.parse(await readFile('package.json','utf8')) as {version:string};
const dir=resolve('release/win-unpacked'),installer=resolve(`release/${PRODUCT.replaceAll(' ','-')}-${version}-Setup.exe`),built=resolve('build/runtime');
const seven=resolve('node_modules/electron-winstaller/vendor/7z-x64.exe');
const names=await readdir(dir,{recursive:true});let total=0,count=0;const violations:string[]=[];
const personal=[homedir(),homedir().replaceAll('\\','/'),resolve('..'),resolve('..').replaceAll('\\','/')].flatMap(s=>[Buffer.from(s),Buffer.from(s,'utf16le')]);
for(const name of names){const file=join(dir,name);if(!(await stat(file)).isFile())continue;count++;const bytes=await readFile(file);total+=bytes.length;if(/(?:^|[\\/])(?:\.env(?:\..*)?|data|logs?|tests?)(?:[\\/]|$)|\.test\.|\.pdb$|\.map$/i.test(name))violations.push(name);if(personal.some(s=>bytes.includes(s)))violations.push('personal-path:'+name);}
const asar=join(dir,'resources/app.asar'),entries=listPackage(asar,{isPack:false});
if(entries.some(n=>/test|README|\.env/i.test(n)))violations.push('asar allowlist');
const metadata=JSON.parse(extractFile(asar,'package.json').toString());if(metadata.dependencies)violations.push('unexpected runtime dependencies');
// Package names (not relative paths or Node's own modules, unless asked for) that a bundled file imports, requires or loads later.
function packages(code:string,builtins=false){
 const found:string[]=[];
 const visit=(node:unknown)=>{
  if(!node||typeof node!=='object')return;
  const n=node as {type?:string;source?:{value?:unknown};callee?:{name?:string};arguments?:{value?:unknown}[]};
  const spec=/^(?:Import|Export)/.test(n.type??'')?n.source?.value:n.type==='CallExpression'&&n.callee?.name==='require'?n.arguments?.[0]?.value:undefined;
  if(typeof spec==='string'&&(builtins||!spec.startsWith('.')&&!isBuiltin(spec)))found.push(spec.split('/').slice(0,spec.startsWith('@')?2:1).join('/'));
  for(const child of Object.values(node))visit(child);
 };
 visit(parseAst(code));return found;
}
for(const name of packages(extractFile(asar,'build\\main.cjs').toString()))if(name!=='electron')violations.push('window process imports unpackaged '+name);
// The window is sandboxed: its preload can load electron and no file or Node module beside it.
if(!entries.some(n=>n.replaceAll('\\','/')==='/build/preload.cjs'))violations.push('preload not packaged');
else for(const name of packages(extractFile(asar,'build\\preload.cjs').toString(),true))if(name!=='electron')violations.push('preload imports '+name);
// Loads them with the packaged node, from the extracted installer, which has no other package folder to borrow from.
async function inspectRuntime(runtime:string){
 const imported=new Set<string>();
 for(const name of await readdir(runtime,{recursive:true}))if(/\.[cm]?js$/.test(name)&&!/^(?:node_modules|dist)[\\/]/.test(name))for(const pkg of packages(await readFile(join(runtime,name),'utf8')))imported.add(pkg);
 // Guards the scan itself: an empty result must not pass.
 for(const name of ['ws','node-pty'])if(!imported.has(name))violations.push('import scan missed '+name);
 const load="const {createRequire}=require('node:module'),{join,relative}=require('node:path');const [root,name]=process.argv.slice(1),load=createRequire(join(root,'backend','load.mjs'));if(relative(root,load.resolve(name)).startsWith('..'))process.exit(1);load(name);";
 for(const name of imported){
  try{execFileSync(join(runtime,'node.exe'),['-e',load,runtime,name],{cwd:runtime,env:{SystemRoot:process.env.SystemRoot},stdio:'pipe',timeout:30000});}catch{violations.push('missing runtime package:'+name);continue;}
  if(!(await readdir(join(runtime,'node_modules',name))).some(f=>/^licen[cs]e/i.test(f)))violations.push('missing licence:'+name);
 }
 // Everything the build prepared, native files included, must have reached the installer.
 const present=new Set(await readdir(runtime,{recursive:true}));
 for(const name of await readdir(built,{recursive:true}))if(!present.has(name))violations.push('not packaged:'+name.replaceAll('\\','/'));
 for(const file of ['conpty.node','pty.node'])if(!present.has(join('node_modules/node-pty/prebuilds/win32-x64',file)))violations.push('missing native file:'+file);
 return [...imported].sort();
}
const temp=await mkdtemp(join(tmpdir(),'aw-installer-inspect-'));
try{
 execFileSync(seven,['x',installer,'-o'+temp,'-y'],{stdio:'pipe'});
 const nested=(await readdir(temp,{recursive:true})).find(n=>n.endsWith('app-64.7z'));if(!nested)throw Error('Missing installer payload');
 const payload=join(temp,'payload');execFileSync(seven,['x',join(temp,nested),'-o'+payload,'-y'],{stdio:'pipe'});
 const packed=await readdir(payload,{recursive:true});let compared=0;
 for(const name of packed){const path=join(payload,name);if(!(await stat(path)).isFile())continue;const a=createHash('sha256').update(await readFile(path)).digest('hex'),b=createHash('sha256').update(await readFile(join(dir,name))).digest('hex');if(a!==b)violations.push('installer-mismatch:'+name);compared++;}
 const runtimePackages=await inspectRuntime(join(payload,'resources/runtime'));
 console.log(JSON.stringify({measurement:'package inspection',fileCount:count,unpackedBytes:total,installerBytes:(await stat(installer)).size,asarEntries:entries.map(n=>n.replaceAll('\\','/')),installerPayloadFilesCompared:compared,runtimePackages,violations}));
 if(violations.length)process.exitCode=1;
}finally{await rm(temp,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
