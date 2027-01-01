import { startWorld } from './lifecycle.js';
import { resolve } from 'node:path';
import {PRODUCT} from '../shared/product.js';
const port=Number(process.env.AGENT_WORLD_PORT||4310);
if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid AGENT_WORLD_PORT');
try{
  const world=await startWorld({port,projectRoot:resolve('.'),supervisorDir:resolve('supervisor-poc'),supervisorDispatchFile:resolve('supervisor-poc/dispatch.mjs'),supervisorNodePath:process.execPath,dashboardActionsFile:resolve('data/dashboard-actions.jsonl'),supervisorRequestsFile:resolve('data/supervisor-requests.json'),layoutFile:resolve('data/workplace.json'),layoutStore:'project'});
  console.log(PRODUCT+': '+world.url);
  const close=async()=>{await world.close();setTimeout(()=>process.exit(0),1000).unref();};
  // SIGHUP: the terminal window was closed. On macOS the chat CLIs lead groups of their own and do not get it themselves.
  process.on('SIGINT',()=>void close());process.on('SIGTERM',()=>void close());process.on('SIGHUP',()=>void close());
}catch{console.error(PRODUCT+' local port unavailable.');process.exitCode=1;}
