import {startWorld} from '../backend/lifecycle.js';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
// stdout is an allowlisted lifecycle protocol. Backend output is never forwarded.
const send=(row:unknown)=>process.stdout.write(JSON.stringify(row)+'\n');
const data=resolve(process.argv[2]),assets=resolve(process.argv[3]);
try{
 const world=await startWorld({port:0,appData:data,staticRoot:join(assets,'dist'),hookScript:join(assets,'hooks','claude-approval.cjs'),approvalDataRoot:join(data,'approvals'),approvalEndpointRoot:join(data,'endpoint'),dashboardActionsFile:join(data,'dashboard-actions.jsonl'),supervisorRequestsFile:join(data,'supervisor-requests.json')});
 let closing=false;
 const close=async()=>{if(closing)return;closing=true;try{await world.close();}finally{process.exit(0);}};
 const status=()=>send({type:'status',busy:world.runtime.snapshot().terminals.some(t=>t.state==='running')});
 world.runtime.events.on('change',status);
 const input=createInterface({input:process.stdin});
 input.on('line',line=>{if(line==='quit')void close();if(line==='status')status();});
 input.on('close',()=>void close());
 process.on('SIGTERM',()=>void close());process.on('SIGINT',()=>void close());
 send({type:'ready',url:world.url});status();
}catch{send({type:'failed'});process.exitCode=1;}
