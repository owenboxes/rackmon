// Run on a mac after "npm run package": the built app opens, its service answers, and nothing it started outlives it.
// Not a *.test.ts file, so the ordinary test run does not pick it up. macos.yml runs it.
import {strict as assert} from 'node:assert';
import {execFileSync,spawn,type ChildProcess} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {_electron} from 'playwright-core';
import {PRODUCT} from '../product.js';
import {PS_ARGS,parsePs} from '../mac-guard.js';

assert.equal(process.platform,'darwin','this check needs a mac');
const dir=await mkdtemp(join(tmpdir(),'aw-mac-smoke-')),app=join(dir,PRODUCT+'.app'),home=join(dir,'home');
const exe=join(app,'Contents/MacOS',PRODUCT),runtime=join(app,'Contents/Resources/runtime');
// A temporary home, and a PATH with only macOS itself.
const env={HOME:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:tmpdir()};
const portFile=join(home,'Library/Application Support/agent-world/desktop-port');
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
const table=()=>parsePs(execFileSync('/bin/ps',PS_ARGS,{encoding:'utf8',env:{LC_ALL:'C'},maxBuffer:8*1024*1024}));
function tree(root:number){
 const rows=table(),found=new Set([root]);
 for(let grew=true;grew;){grew=false;for(const row of rows)if(found.has(row.ppid)&&!found.has(row.pid)){found.add(row.pid);grew=true;}}
 return [...found];
}
async function gone(pids:number[],what:string){
 for(let i=0;i<400&&pids.some(alive);i++)await delay(50);
 assert.deepEqual(pids.filter(alive),[],what);
}
async function until<T>(what:string,get:()=>Promise<T|undefined>){
 for(let i=0;i<900;i++){const value=await get().catch(()=>undefined);if(value!==undefined)return value;await delay(100);}
 throw Error('timed out: '+what);
}
const owned=new Set<number>(),started:ChildProcess[]=[];
const report:Record<string,unknown>={measurement:'mac app smoke',arch:process.arch};
try{
 execFileSync('ditto',[resolve('release',process.arch==='x64'?'mac':'mac-'+process.arch,PRODUCT+'.app'),app]);
 await mkdir(home,{recursive:true});

 // 1. The window: it loads the service, leaves room for the traffic lights, hides on close, and quits cleanly.
 const electron=await _electron.launch({executablePath:exe,env,cwd:dir,timeout:60000});
 const page=await electron.firstWindow();await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//,{timeout:90000});
 assert.equal((await fetch(page.url())).status,200);
 await page.locator('nav.side').waitFor({timeout:30000});
 const bar=await page.evaluate("(()=>{const h=document.querySelector('.aw-title'),s=getComputedStyle(h);return {left:parseFloat(s.paddingLeft),height:h.getBoundingClientRect().height,drag:s.webkitAppRegion};})()") as {left:number;height:number;drag:string};
 report.titleBar=bar;assert.deepEqual([bar.height,bar.drag],[40,'drag']);assert.ok(bar.left>=50,'room for the traffic lights: '+bar.left);
 const roles=await electron.evaluate(({Menu})=>Menu.getApplicationMenu()!.items.map(item=>String(item.role).toLowerCase()));
 assert.deepEqual(roles,['appmenu','filemenu','editmenu','windowmenu']);
 assert.equal(await electron.evaluate(({app,nativeImage})=>nativeImage.createFromPath(app.getAppPath()+'/assets/trayTemplate.png').isEmpty()),false);
 const visible=()=>electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.isVisible());
 await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.close());await delay(500);
 assert.equal(await visible(),false);assert.equal((await fetch(page.url())).status,200,'the service runs with the window closed');
 await electron.evaluate(({app})=>{app.emit('activate');});assert.equal(await visible(),true,'the Dock icon brings the window back');
 const quitting=tree(await electron.evaluate(()=>process.pid));quitting.forEach(pid=>owned.add(pid));
 await electron.evaluate(({app})=>app.quit()).catch(()=>{});
 await gone(quitting,'quit ends the app and everything it started');await electron.close().catch(()=>{});
 report.quit='all gone';

 // 2. The app is killed by force: the guard has to end the service.
 await rm(portFile,{force:true});
 const killed=spawn(exe,[],{env,cwd:dir,stdio:'ignore'});started.push(killed);
 const url=await until('the service of the second start',async()=>{const at=`http://127.0.0.1:${(await readFile(portFile,'utf8')).trim()}/`;return (await fetch(at)).status===200?at:undefined;});
 const pids=tree(killed.pid!);pids.forEach(pid=>owned.add(pid));
 killed.kill('SIGKILL');
 await gone(pids,'a killed app leaves nothing running');await assert.rejects(fetch(url));
 report.forcedQuit='all gone';

 // 2b. The guard alone is killed by force: the app stays, and the service closes itself because its input ends.
 await rm(portFile,{force:true});
 const kept=spawn(exe,[],{env,cwd:dir,stdio:'ignore'});started.push(kept);
 await until('the service of the third start',async()=>{const at=`http://127.0.0.1:${(await readFile(portFile,'utf8')).trim()}/`;return (await fetch(at)).status===200?at:undefined;});
 tree(kept.pid!).forEach(pid=>owned.add(pid));
 const guards=table().filter(row=>row.ppid===kept.pid&&row.pid===row.pgid);assert.equal(guards.length,1,'one guard, leading its own group');
 const backends=table().filter(row=>row.ppid===guards[0]!.pid&&row.pid===row.pgid).map(row=>row.pid);assert.equal(backends.length,1,'one backend under the guard');
 process.kill(guards[0]!.pid,'SIGKILL');
 await gone(backends,'the service closes itself when its guard is gone');assert.equal(alive(kept.pid!),true,'the app stays, with its failure page');
 kept.kill('SIGKILL');
 report.guardKilled='service gone';

 // 3. With the packaged node, node-pty and guard: a terminal and a detached child end with the app too.
 const fixture=join(dir,'fixture.cjs'),parent=join(dir,'parent.cjs'),idle='setInterval(()=>{},1000)';
 await writeFile(fixture,`const {spawn}=require('node:child_process'),{createRequire}=require('node:module');
const pty=createRequire(process.argv[2]+'/package.json')('node-pty');
const terminal=pty.spawn(process.execPath,['-e',${JSON.stringify(idle)}],{cwd:process.cwd(),env:process.env});
const child=spawn(process.execPath,['-e',${JSON.stringify(idle)}],{stdio:'ignore',detached:true});
console.log(JSON.stringify({backend:process.pid,terminal:terminal.pid,child:child.pid}));${idle};`);
 await writeFile(parent,`const {spawn}=require('node:child_process');const [guard,fixture,runtime]=process.argv.slice(2);
const child=spawn(process.execPath,[guard,String(process.pid),process.execPath,fixture,runtime],{stdio:['pipe','pipe','inherit'],detached:true});
child.stdout.pipe(process.stdout);console.log(JSON.stringify({guard:child.pid}));${idle};`);
 const stand=spawn(join(runtime,'node'),[parent,join(runtime,'desktop/job-guard.mjs'),fixture,runtime],{cwd:dir,env,stdio:['ignore','pipe','inherit']});started.push(stand);
 const rows:Record<string,number>={};createInterface({input:stand.stdout!}).on('line',line=>{try{Object.assign(rows,JSON.parse(line));}catch{}});
 await until('the terminal and its neighbour',async()=>rows.terminal&&rows.guard?true:undefined);
 const all=[rows.guard!,rows.backend!,rows.terminal!,rows.child!];all.forEach(pid=>owned.add(pid));
 await delay(2500);assert.deepEqual(all.filter(alive),all);
 stand.kill('SIGKILL');await gone(all,'the terminal and the detached child end with the app');
 report.terminal='all gone';
 console.log(JSON.stringify(report));
}finally{
 for(const child of started)child.kill('SIGKILL');
 for(const pid of owned)try{process.kill(pid,'SIGKILL');}catch{}
 await rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});
}
