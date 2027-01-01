import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,mkdirSync,readdirSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,posix,win32} from 'node:path';
import {searchFolders} from './platform.js';
import {childEnvironment} from './runtime.js';
import type {AgentInfo} from '../shared/app-api.js';
const execute=promisify(execFile);
export type AcpProgram={file:string;args:string[]};
export const ACP_AGENTS={opencode:{name:'OpenCode',version:'2.7.0',args:['acp'],verdict:'ok',models:'local'},
 copilot:{name:'Copilot',version:'1.0.126',args:['--acp','--no-auto-update','--log-level','none','--excluded-tools','shell','bash','powershell','--deny-tool','shell'],verdict:'partial',models:'own'}} as const;
/** Only native binaries or a known package entry run under our Node; never PATH shell shims. */
export function findAgent(id:keyof typeof ACP_AGENTS,platform:NodeJS.Platform=process.platform,env:NodeJS.ProcessEnv=process.env,home=homedir(),
 files:{exists:(file:string)=>boolean;real:(file:string)=>string}={exists:existsSync,real:realpathSync}):AcpProgram|null{
 const info=ACP_AGENTS[id];
 if(id==='copilot'){
  const entry=join(env.APPDATA??'', 'npm','node_modules','@github','copilot','npm-loader.js');
  if(env.APPDATA&&files.exists(entry))return {file:process.execPath,args:[entry,...info.args]};
  // macOS: the installer and Homebrew give a native program, npm a link to a script.
  if(platform==='darwin')for(const folder of searchFolders(env,platform,home)){
   const file=posix.join(folder,'copilot');if(!files.exists(file))continue;
   const real=files.real(file);return real.endsWith('.js')?{file:process.execPath,args:[real,...info.args]}:{file,args:[...info.args]};
  }
  return null;
 }
 const packages=join(env.LOCALAPPDATA??'','Microsoft','WinGet','Packages');
 if(platform==='win32'&&env.LOCALAPPDATA&&existsSync(packages))for(const pkg of readdirSync(packages).filter(p=>/^(SST|Anomaly)\.OpenCode_/i.test(p))){
  for(const suffix of ['opencode.exe','opencode-windows-x64/opencode.exe','bin/opencode.exe']){const file=join(packages,pkg,suffix);if(existsSync(file))return {file,args:[...info.args]};}
 }
 for(const folder of searchFolders(env,platform,home)){const file=(platform==='win32'?win32:posix).join(folder,platform==='win32'?'opencode.exe':'opencode');if(files.exists(file))return {file,args:[...info.args]};}return null;
}
export async function listAgents(find=findAgent,run:(file:string,args:string[],options:{shell:false;windowsHide:true;timeout:number;maxBuffer:number;env:NodeJS.ProcessEnv})=>Promise<{stdout:string}>=execute):Promise<{agents:AgentInfo[]}>{return {agents:await Promise.all((Object.keys(ACP_AGENTS) as (keyof typeof ACP_AGENTS)[]).map(async id=>{
 const info=ACP_AGENTS[id],program=find(id);let version:string|null=null;
 if(program)try{const args=id==='copilot'&&!program.args[0]?.startsWith('-')?program.args.slice(0,1):[];const r=await run(program.file,[...args,'--version'],{shell:false,windowsHide:true,timeout:10000,maxBuffer:4096,env:id==='copilot'?agentEnvironment(id,''):childEnvironment()});version=r.stdout.match(/\d+\.\d+\.\d+/)?.[0]??null;}catch{}
 return {id,name:info.name,installed:!!program,version,verdict:version===info.version?info.verdict:'partial',models:info.models,
  note:{ko:id==='copilot'?'직접 파일을 쓰므로 합치기 전 확인이 필요합니다. 비용은 알 수 없습니다.':'로컬 모델 전환을 확인한 뒤 실행합니다.',en:id==='copilot'?'Writes directly; changes require review before merging. Cost is unknown.':'Runs only after the local model selection is confirmed.'}};
 }))};}
export function agentEnvironment(id:keyof typeof ACP_AGENTS,data:string,model?:{name:string;context:number}):NodeJS.ProcessEnv{
 const env=childEnvironment();if(id==='copilot')return {...env,COPILOT_AUTO_UPDATE:'false'};
 for(const key of Object.keys(env))if(key.startsWith('OPENCODE_'))delete env[key];
 const root=join(data,'acp','opencode');for(const part of ['config','data','state','cache'])mkdirSync(join(root,part),{recursive:true,mode:0o700});
 // Native grep may return text from in-folder .env files to the local model; direct reads remain gated.
 // Tools the app always refuses are not offered at all: a call to one would fail the turn. 'execute' stays: without it
 // OpenCode offers the worktree tools it wraps as tools of their own, and they share the 'edit' permission.
 const config={autoupdate:false,enabled_providers:['ollama'],permission:{'*':'ask',read:'ask',edit:'ask',bash:'deny',glob:'ask',grep:'ask',list:'ask',external_directory:'ask',webfetch:'deny',websearch:'deny',
   skill:'deny',subagent:'deny',question:'deny','opencode_*':'deny','automation_*':'deny'},
  provider:{ollama:{npm:'@ai-sdk/openai-compatible',name:'Ollama',options:{baseURL:'http://127.0.0.1:11434/v1'},models:model?{[model.name]:{name:model.name,limit:{context:model.context,output:8192}}}:{}}}};
 return {...env,XDG_CONFIG_HOME:join(root,'config'),XDG_DATA_HOME:join(root,'data'),XDG_STATE_HOME:join(root,'state'),XDG_CACHE_HOME:join(root,'cache'),OPENCODE_DB:join(root,'data','opencode.db'),
  OPENCODE_CONFIG_CONTENT:JSON.stringify(config),OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_PROJECT_CONFIG:'true',OPENCODE_DISABLE_CLAUDE_CODE:'true',OPENCODE_DISABLE_MODELS_FETCH:'true',OPENCODE_DISABLE_DEFAULT_PLUGINS:'true'};
}
