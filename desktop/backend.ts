import {startWorld} from '../backend/lifecycle.js';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {createHash} from 'node:crypto';
import {cleanupSandboxes,guardSandboxLaunch,sbx} from './sandboxes.js';
import {Sandbox} from '../backend/sandbox.js';
import {reportActivity,tryCleanup} from './service-status.js';
import {readFile,writeFile} from 'node:fs/promises';
import {reusablePort} from './port.js';
import {realSystem} from '../backend/setup.js';
import {keptClient} from './kept.js';
// stdout is an allowlisted lifecycle protocol. Backend output is never forwarded.
const send=(row:unknown)=>process.stdout.write(JSON.stringify(row)+'\n');
const data=resolve(process.argv[2]),assets=resolve(process.argv[3]);
let sandboxReady=process.argv[4]==='sandbox-ready',inputClosed=false,command:(line:string)=>void=()=>{};
guardSandboxLaunch(Sandbox.prototype,()=>sandboxReady);
// Installers and what they leave running are started by the window process: the guard would end them (kept.ts).
const kept=keptClient(send);
const input=createInterface({input:process.stdin});
input.on('line',line=>{if(line==='sandbox-ready')sandboxReady=true;else if(line==='sandbox-pending')sandboxReady=false;else if(!kept.answer(line))command(line);});
input.on('close',()=>{inputClosed=true;kept.gone();});
try{
 const portFile=join(data,'desktop-port');
 const port=await reusablePort(await readFile(portFile,'utf8').catch(()=>''));
 const world=await startWorld({port,appData:data,setupSystem:realSystem(kept.keep),staticRoot:join(assets,'dist'),hookScript:join(assets,'hooks','claude-approval.cjs'),approvalDataRoot:join(data,'approvals'),approvalEndpointRoot:join(data,'endpoint'),dashboardActionsFile:join(data,'dashboard-actions.jsonl'),supervisorRequestsFile:join(data,'supervisor-requests.json')});
 await writeFile(portFile,new URL(world.url).port).catch(()=>{});
 let closing=false;
 const roots=()=>[data,...world.runtime.projectList().map(p=>join(data,'projects',createHash('sha256').update(p.id).digest('hex')))];
 const cleanup=()=>tryCleanup(()=>cleanupSandboxes(roots(),args=>{if(!sandboxReady)return Promise.reject(Error('샌드박스 준비 중'));return sbx(args);}),send);
 await cleanup();
 const close=async()=>{if(closing)return;closing=true;clearInterval(poll);try{try{await world.close();}finally{await cleanup();}process.exit(0);}catch{process.exit(1);}};
 let reading=false,held=0;
 const report=()=>reportActivity(()=>world.activityCount(),send,()=>({updating:world.agentUpdates?.running()??[],held}));
 const status=async()=>{if(reading||closing)return;reading=true;try{await report();}finally{reading=false;}};
 const poll=setInterval(()=>void status(),1000);poll.unref();
 world.runtime.events.on('change',status);
 // Before it quits the app holds CLI updates, and releases them should it stay after all.
 command=line=>{
  if(line==='quit')void close();if(line==='status')void status();
  const hold=/^hold (\d+)$/.exec(line);
  if(hold){held=Number(hold[1]);world.agentUpdates?.hold(true);void report();}
  if(line==='release'){held=0;world.agentUpdates?.hold(false);}
 };
 input.on('close',()=>void close());
 process.on('SIGTERM',()=>void close());process.on('SIGINT',()=>void close());
 if(inputClosed)await close();else{send({type:'ready',url:world.url});void status();}
}catch{send({type:'failed'});process.exit(1);}
