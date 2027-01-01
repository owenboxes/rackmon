// Explicit test, not part of npm test. Does the updater of an installed 0.4.1, which still asks owenboxes/agent-world,
// follow the redirects of the renamed repository? Its own source runs in Electron with its own feed setting; every host
// name leads to a loopback HTTPS server, so nothing leaves the PC. Needs `npm run package` first (desktop/release), and
// the openssl of Git for Windows. In desktop/: node ../node_modules/tsx/dist/cli.mjs tests/f28-redirect.ts
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {cp,mkdir,mkdtemp,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {rolldown} from 'rolldown';
const execute=promisify(execFile),OLD='feat/app-shell';
// The release the fake GitHub calls the latest is the one built here, of this version.
const VERSION=(JSON.parse(await readFile(resolve('package.json'),'utf8')) as {version:string}).version,TAG='v'+VERSION;
const dir=await mkdtemp(join(tmpdir(),'f28-redirect-')),source=resolve('.cache/f28-redirect-'+process.pid);
const release=resolve('release'),yml=await readFile(join(release,'latest.yml'));
assert.equal(/^version: (\S+)/m.exec(yml.toString())?.[1],VERSION,'desktop/release is of another version: run npm run package again');
const artifact=(await readdir(release)).find(n=>n.endsWith('-Setup.exe'))!,setup=await readFile(join(release,artifact));
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
let downgrade=false,log:{url:string;status:number;headers:string}[]=[];
await execute('C:/Program Files/Git/usr/bin/openssl.exe',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=github.com','-keyout',join(dir,'key.pem'),'-out',join(dir,'cert.pem')],{windowsHide:true});
const server=createServer({key:await readFile(join(dir,'key.pem')),cert:await readFile(join(dir,'cert.pem'))},(req,res)=>{
 const host=req.headers.host!.split(':')[0]!,url=new URL(req.url!,'https://'+host),path=url.pathname;
 const extra=[req.headers.cookie&&'cookie',req.headers.authorization&&'authorization',req.headers['user-agent']!=='Desktop-Updater'&&'user-agent',/\/releases\/(latest|tag\/[^/]+)$/.test(path)&&!String(req.headers.accept).includes('application/json')&&'accept lost'].filter(Boolean).join();
 // Chromium's own requests (a spell-checker dictionary) reach the server too; only the updater's two hosts count.
 const answer=(status:number,head:Record<string,string|number>={},body?:string|Buffer)=>{if(host==='github.com'||host==='release-assets.githubusercontent.com')log.push({url:host+path,status,headers:extra});res.writeHead(status,head);res.end(body);};
 const move=(status:number,to:string)=>answer(status,{Location:to});
 if(host==='github.com'&&path.startsWith('/owenboxes/agent-world/'))return move(301,(downgrade?'http':'https')+'://github.com'+path.replace('/agent-world/','/rackmon/')+url.search);
 if(host==='github.com'&&path==='/owenboxes/rackmon/releases.atom')return answer(200,{'Content-Type':'application/atom+xml'},'<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><link rel="alternate" type="text/html" href="https://github.com/owenboxes/rackmon/releases/tag/'+TAG+'"/><title>'+TAG+'</title><content type="html">f28 notes</content></entry></feed>');
 // As GitHub does for a published release: latest leads to the tag's page, which answers JSON when asked for it.
 if(host==='github.com'&&path==='/owenboxes/rackmon/releases/latest')return move(302,'https://github.com/owenboxes/rackmon/releases/tag/'+TAG);
 if(host==='github.com'&&path==='/owenboxes/rackmon/releases/tag/'+TAG)return answer(200,{'Content-Type':'application/json'},JSON.stringify({tag_name:TAG}));
 // A release file of GitHub is served by another host.
 if(host==='github.com'&&path.startsWith('/owenboxes/rackmon/releases/download/'+TAG+'/'))return move(302,'https://release-assets.githubusercontent.com/f28/'+path.split('/').at(-1)+'?sig=f28');
 if(host==='release-assets.githubusercontent.com'){const body=path==='/f28/latest.yml'?yml:path==='/f28/'+artifact?setup:undefined;if(body)return answer(200,{'Content-Type':'application/octet-stream','Content-Length':body.length},body);}
 answer(404);
});
// Runs inside Electron: the updater exactly as the old app builds it; only the certificate check is the test's.
const fixture=`import {app} from 'electron';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {PrivateUpdater} from './updater.js';
const data=process.env.F28_DATA!;
app.setPath('userData',join(data,'user'));
app.commandLine.appendSwitch('host-resolver-rules','MAP * 127.0.0.1:'+process.env.F28_PORT);
app.commandLine.appendSwitch('no-proxy-server');
void app.whenReady().then(async()=>{
 const result:Record<string,unknown>={version:app.getVersion()};
 try{
  const updater=new PrivateUpdater();
  updater.netSession.setCertificateVerifyProc((_request,done)=>done(0));
  result.release=await updater.release();
  await updater.verifiedDownload();
  const file=(updater as any).downloadedUpdateHelper.file as string;
  result.inTestFolder=file.toLowerCase().startsWith(data.toLowerCase());
  result.sha256=createHash('sha256').update(await readFile(file)).digest('hex');
 }catch(error){const e=error as {code?:string;message?:string};result.error=String(e.code??'')+' '+String(e.message).split('\\\\n')[0].slice(0,200);}
 await writeFile(join(data,'result.json'),JSON.stringify(result));app.exit();
});
`;
try{
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();assert.ok(address&&typeof address==='object');
 await mkdir(source,{recursive:true});
 for(const file of ['updater.ts','update-feed.ts','update-file.ts','update-notes.ts'])await writeFile(join(source,file),(await execute('git',['show',OLD+':desktop/'+file],{cwd:resolve('..')})).stdout);
 assert.match(await readFile(join(source,'update-feed.ts'),'utf8'),/repo:'agent-world'/,'the old app asks the old address');
 await writeFile(join(source,'main.ts'),fixture);
 const app=join(dir,'app');await cp(join(release,'win-unpacked'),app,{recursive:true});
 const exe=join(app,'f28-redirect.exe');await rename(join(app,(await readdir(app)).find(n=>n===artifact.split('-')[0]+'.exe')!),exe);
 await rm(join(app,'resources/app.asar'));await mkdir(join(app,'resources/app'));
 await writeFile(join(app,'resources/app/package.json'),JSON.stringify({name:'f28-redirect',version:'0.4.1',main:'main.cjs'}));
 const bundle=await rolldown({input:join(source,'main.ts'),platform:'node',external:['electron'],resolve:{extensionAlias:{'.js':['.ts','.js']}}});
 await bundle.write({file:join(app,'resources/app/main.cjs'),format:'cjs',codeSplitting:false});await bundle.close();
 const check=async(name:string)=>{
  const data=join(dir,name);await mkdir(data);log=[];
  await execute(exe,[],{env:{...process.env,LOCALAPPDATA:data,APPDATA:data,F28_DATA:data,F28_PORT:String(address.port)},windowsHide:true,timeout:120000});
  return {...JSON.parse(await readFile(join(data,'result.json'),'utf8')) as {version:string;release?:{version:string};sha256?:string;error?:string;inTestFolder?:boolean},requests:log};
 };
 const followed=await check('followed');
 console.log(JSON.stringify({case:'301 to the new address',...followed}));
 assert.equal(followed.error,undefined);assert.equal(followed.inTestFolder,true,'downloaded into the temporary folder, not the installed app\'s cache');assert.equal(followed.release?.version,VERSION);assert.equal(followed.sha256,sha(setup),'the whole installer arrived and passed the checksum');
 assert.deepEqual(followed.requests.filter(r=>r.headers),[],'no cookie or authorization; only the allowed headers, which survive a redirect');
 for(const file of ['releases.atom','releases/latest','releases/download/'+TAG+'/latest.yml','releases/download/'+TAG+'/'+artifact])
  assert.deepEqual(followed.requests.filter(r=>r.url.startsWith('github.com/')&&r.url.endsWith('/'+file)).map(r=>r.status).slice(0,2),[301,file==='releases.atom'?200:302],file);
 assert.equal(followed.requests.find(r=>r.url.endsWith('/rackmon/releases/tag/'+TAG))?.status,200,'the tag answers the latest-release request');
 assert.ok(!followed.requests.some(r=>r.url.endsWith('.blockmap')),'differential download is off: the blockmap is never asked for');
 // The other way round: our own https check must also judge where a redirect leads.
 downgrade=true;const refused=await check('downgrade');
 console.log(JSON.stringify({case:'301 to http',...refused}));
 assert.ok(refused.error&&!refused.sha256&&refused.requests.length===1,'a redirect to http is not followed');
 console.log(JSON.stringify({check:'old updater follows the renamed repository',status:'가능'}));
}finally{
 await new Promise<void>(done=>server.close(()=>done()));
 for(const folder of [source,dir])await rm(folder,{recursive:true,force:true,maxRetries:20,retryDelay:200});
}
