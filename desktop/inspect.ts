import {readdir,readFile,stat,mkdtemp,rm} from 'node:fs/promises';
import {join,resolve,relative} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {listPackage,extractFile} from '@electron/asar';
const dir=resolve('release/win-unpacked'),installer=resolve('release/Agent-World-0.4.0-Setup.exe');
const seven=resolve('node_modules/electron-winstaller/vendor/7z-x64.exe');
const names=await readdir(dir,{recursive:true});let total=0,count=0;const violations:string[]=[];
const personal=[homedir(),homedir().replaceAll('\\','/'),resolve('..'),resolve('..').replaceAll('\\','/')].flatMap(s=>[Buffer.from(s),Buffer.from(s,'utf16le')]);
for(const name of names){const file=join(dir,name);if(!(await stat(file)).isFile())continue;count++;const bytes=await readFile(file);total+=bytes.length;if(/(?:^|[\\/])(?:\.env(?:\..*)?|data|logs?|tests?)(?:[\\/]|$)|\.test\.|\.pdb$|\.map$/i.test(name))violations.push(name);if(personal.some(s=>bytes.includes(s)))violations.push('personal-path:'+name);}
const asar=join(dir,'resources/app.asar'),entries=listPackage(asar,{isPack:false});
if(entries.some(n=>/test|README|\.env/i.test(n)))violations.push('asar allowlist');
const metadata=JSON.parse(extractFile(asar,'package.json').toString());if(metadata.dependencies)violations.push('unexpected runtime dependencies');
const temp=await mkdtemp(join(tmpdir(),'aw-installer-inspect-'));
try{
 execFileSync(seven,['x',installer,'-o'+temp,'-y'],{stdio:'pipe'});
 const nested=(await readdir(temp,{recursive:true})).find(n=>n.endsWith('app-64.7z'));if(!nested)throw Error('Missing installer payload');
 const payload=join(temp,'payload');execFileSync(seven,['x',join(temp,nested),'-o'+payload,'-y'],{stdio:'pipe'});
 const packed=await readdir(payload,{recursive:true});let compared=0;
 for(const name of packed){const path=join(payload,name);if(!(await stat(path)).isFile())continue;const a=createHash('sha256').update(await readFile(path)).digest('hex'),b=createHash('sha256').update(await readFile(join(dir,name))).digest('hex');if(a!==b)violations.push('installer-mismatch:'+name);compared++;}
 console.log(JSON.stringify({measurement:'package inspection',fileCount:count,unpackedBytes:total,installerBytes:(await stat(installer)).size,asarEntries:entries.map(n=>n.replaceAll('\\','/')),installerPayloadFilesCompared:compared,violations}));
 if(violations.length)process.exitCode=1;
}finally{await rm(temp,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
