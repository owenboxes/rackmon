// Only the disposable mac-test checkout is edited. Neither feed overrides nor
// test commands are available in release builds.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {chmod,mkdir,mkdtemp,readFile,readdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';

assert.equal(process.platform,'darwin');
assert.equal(process.env.GITHUB_ACTIONS,'true');
const work=await mkdtemp(join(tmpdir(),'u53-'));
const name='Swap Fixture',id='org.agentworld.u53fixture';
const old='1.0.0',next='2.0.0',zipName='fixture-'+process.arch+'.zip';
const output=resolve('release',process.arch==='arm64'?'mac-arm64':'mac',name+'.app');
const data=join(work,'projects'),settings=join(work,'settings'),result=join(work,'result');
await mkdir(data);await mkdir(settings);
await writeFile(join(data,'project.txt'),'original');
await writeFile(join(settings,'updates.json'),'{"automatic":true}');
let payload,downloads=0;
const server=createServer((req,res)=>{
 const path=new URL(req.url,'http://localhost').pathname;
 const sha512=createHash('sha512').update(payload).digest('base64');
 if(path==='/latest-mac.yml')res.end(JSON.stringify({version:next,files:[{url:zipName,sha512,size:payload.length}],path:zipName,sha512,releaseDate:new Date().toISOString()}));
 else if(path==='/'+zipName){downloads++;res.setHeader('Content-Length',payload.length);res.end(payload);}
 else{res.writeHead(404);res.end();}
});
await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
const feed='http://127.0.0.1:'+server.address().port+'/';
const originals=new Map();
async function edit(file,from,to){
 const input=await readFile(file,'utf8');
 if(!originals.has(file))originals.set(file,input);
 assert.ok(input.includes(from),file);
 await writeFile(file,input.replace(from,()=>to));
}
function run(file,...args){
 try{return execFileSync(file,args,{stdio:'pipe',maxBuffer:8*1024*1024});}
 catch(error){throw Error(file+' failed with status '+error.status);}
}
async function build(version){
 const pkg=JSON.parse(await readFile('package.json','utf8'));
 await edit('package.json',JSON.stringify(pkg.version),JSON.stringify(version));
 run('npm','run','package');
 run('/usr/bin/ditto',output,join(work,version+'.app'));
}
async function waitResult(){
 for(let i=0;i<1500;i++){
  const row=await readFile(result,'utf8').then(JSON.parse).catch(()=>null);
  if(row){
   try{process.kill(row.pid,0);}catch{return row;}
  }
  await pause(100);
 }
 throw Error('fixture timeout');
}
try{
 // A dir-only build omits app-update.yml. Use the shipping zip target and cache configuration.
 await edit('package-config.ts',"['dmg','zip']","['zip']");
 await edit('product.ts',"'RackMon'",JSON.stringify(name));
 await edit('product.ts',"'org.agentworld.desktop'",JSON.stringify(id));
 await edit('package.json','"agent-world-desktop"','"u53-fixture"');
 await edit('update-feed.ts',"{provider:'github' as const,owner:'owenboxes',repo:'rackmon',private:false}","{provider:'generic' as const,url:"+JSON.stringify(feed)+"}");
 await edit('updater.ts',"new URL(details.url).protocol!=='https:'","!details.url.startsWith("+JSON.stringify(feed)+")");
 await edit('main.ts','dataFolders(process.platform,process.env,homedir())',JSON.stringify({data,userData:settings}));
 // Fail after the atomic exchange. The real helper must restore and reopen the old app.
 await edit('mac-swap.c','if (launch(app, 1) == 0)', 'if (rename('+JSON.stringify(join(work,'rollback'))+', '+JSON.stringify(join(work,'exchanged'))+') != 0 && launch(app, 1) == 0)');
 // Start the check at service readiness, without a second timer racing the fixture.
 await edit('main.ts','recovered?3600000:10000','3600000');
 await edit('main.ts','ready=served=true;',`ready=served=true;
  void (async()=>{
   if(!updates!.value.code&&app.getVersion()==='1.0.0'){
    await updates!.automatic();
    if(updates!.value.phase==='downloaded'&&!process.execPath.includes('ordinary-quit'))await updates!.install();
   }
   if(updates!.value.phase==='installing')return;
   await writeFile(${JSON.stringify(result)},JSON.stringify({...updates!.value,pid:process.pid}));
   await quit();
  })();`);
 await build(old);await build(next);
 const valid=await readFile(join('release','Swap-Fixture-'+next+'-mac-'+process.arch+'.zip'));
 for(const scenario of ['permission','ordinary-quit','corrupt','rollback','success']){
  const dir=join(work,"한글 ' \" "+scenario),app=join(dir,name+'.app');
  await mkdir(dir);run('/usr/bin/ditto',join(work,old+'.app'),app);
  await writeFile(result,'');downloads=0;
  payload=scenario==='corrupt'?Buffer.from('invalid zip with matching transport hash'):valid;
  if(scenario==='permission')await chmod(dir,0o555);
  if(scenario==='rollback')await writeFile(join(work,'rollback'),'1');
  run('/usr/bin/open',app);
  const row=await waitResult();
  assert.equal(row.current,scenario==='success'?next:old);
  if(scenario==='permission'){assert.equal(row.manual,'permission');assert.equal(downloads,0);await chmod(dir,0o755);}
  if(scenario==='ordinary-quit')assert.equal(row.phase,'downloaded');
  if(scenario==='corrupt'||scenario==='rollback'){assert.equal(row.code,'install-failed');assert.ok(downloads>0);}
  if(scenario==='rollback')assert.equal(await readFile(join(work,'exchanged'),'utf8'),'1');
  if(scenario==='success')assert.equal(row.phase,'idle');
  assert.equal(await readFile(join(data,'project.txt'),'utf8'),'original');
  assert.equal(await readFile(join(settings,'updates.json'),'utf8'),'{"automatic":true}');
  const entries=await readdir(dir);
  for(const entry of entries.filter(n=>n.startsWith('.desktop-update-'))){
   const pending=await readFile(join(settings,'pending-mac-update.json'),'utf8').then(JSON.parse).catch(()=>null);
   let helper='unknown';
   if(pending?.name===entry&&pending.pid>1){
    try{process.kill(pending.pid,0);helper='alive';}catch(error){helper=error.code==='ESRCH'?'gone':'unknown';}
   }
   const files=await readdir(join(dir,entry)).catch(error=>[error.code]);
   console.log('stage remaining',scenario,{files,helper,cleanupError:pending?.cleanupError});
  }
  assert.deepEqual(entries,[name+'.app']);
  assert.equal(run('/usr/libexec/PlistBuddy','-c','Print :CFBundleShortVersionString',join(app,'Contents/Info.plist')).toString().trim(),row.current);
  run('/usr/bin/codesign','--verify','--deep','--strict',app);
  console.log(scenario,row.current,row.phase,downloads);
 }
}finally{
 server.close();
 for(const [file,source] of originals)await writeFile(file,source);
}
