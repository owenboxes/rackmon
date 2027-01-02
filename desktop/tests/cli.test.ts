import {test,before,after} from 'node:test';
import {strict as assert} from 'node:assert';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {copyApp} from './packaged.js';
let runtime='',removeApp=async()=>{};
before(async()=>{({runtime,remove:removeApp}=await copyApp());},{timeout:180000});
after(()=>removeApp());
test('bundled stock Node loads native node-pty and starts installed child CLIs without a turn',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-cli-'));
 // The installed CLIs are found on the user's PATH; only the user folders are temporary.
 // GitHub's Windows server has Docker without Docker Sandboxes, so that one is tried on a PC only.
 const env={...process.env,LOCALAPPDATA:dir,APPDATA:dir,NODE_PATH:'',NODE_OPTIONS:''};
 const script=join(dir,'cli.mjs');
 await writeFile(script,`import {createRequire} from 'node:module';import {pathToFileURL} from 'node:url';import {join} from 'node:path';
const assets=process.argv[2],require=createRequire(pathToFileURL(join(assets,'package.json'))),pty=require('node-pty');
const {discoverProviders}=await import(pathToFileURL(join(assets,'backend/runtime.mjs')));
const providers=await discoverProviders();const rows=[];
for(const item of [...providers.map(p=>({name:p.id,file:p.file,args:['--version']})),{name:'git',file:'git.exe',args:['--version']},...(process.env.GITHUB_ACTIONS?[]:[{name:'docker sandbox',file:'docker.exe',args:['sandbox','--help']}])]){
if(!item.file){rows.push({name:item.name,available:false});continue;}
rows.push(await new Promise(accept=>{let terminal,output=false,done=false;const finish=code=>{if(done)return;done=true;clearTimeout(timer);accept({name:item.name,started:!!terminal,output,exitCode:code});};const timer=setTimeout(()=>{try{terminal?.kill();}catch{}finish('timeout');},10000);try{terminal=pty.spawn(item.file,item.args,{cwd:process.cwd(),env:process.env,cols:80,rows:24,useConpty:true});terminal.onData(()=>output=true);terminal.onExit(e=>finish(e.exitCode));}catch{finish('unavailable');}}));
}console.log(JSON.stringify({measurement:'bundled Node native CLI smoke',rows}));process.exit(0);`);
 const guard=spawn(join(runtime,'job-guard.exe'),[String(process.pid),join(runtime,'node.exe'),script,runtime],{cwd:dir,env,stdio:'pipe'});
 try{let output='';guard.stdout.on('data',chunk=>output+=chunk);guard.stderr.resume();await once(guard,'exit');const row=JSON.parse(output.trim());const baseline=spawnSync('docker.exe',['sandbox','--help'],{env,stdio:'pipe',timeout:10000});row.dockerHostExit=baseline.status;row.dockerSandboxVerified=baseline.status===0;console.log(JSON.stringify(row));for(const item of row.rows)if(item.available!==false&&item.exitCode!=='unavailable'){assert.equal(item.started,true);assert.equal(item.exitCode,item.name==='docker sandbox'?baseline.status:0,item.name);}}
 finally{guard.kill();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
