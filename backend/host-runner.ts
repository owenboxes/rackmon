import {AcpClient,type AcpEvent} from './acp-agent.js';
import {findAgent,agentEnvironment,type AcpProgram} from './agents.js';
import {spawn,execFile,execFileSync,type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,readdir} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,writeFileSync} from 'node:fs';
import {isAbsolute,join,relative,resolve} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import type {Task} from './agent-runner.js';
import {identifier} from './agent-runner-cli.js';
import {childEnvironment,discoverProviders,redactTerminal,type Provider} from './runtime.js';
import {createAsk,type Ask} from './top-agent.js';
import {cliGate,waitingText} from './agent-updates.js';
import {toArgs,validateModelId,type Effort} from '../shared/model-settings.mjs';
import {parsePsProcesses} from './platform.js';
import {setTimeout as delay} from 'node:timers/promises';
import {appendRun,emptyUsage,normalizeUsage,priceUsage,row,totalTokens,type RunRecord,type Usage} from '../shared/run-usage.mjs';
import type {CliCommand,CliCommandInfo,OrderView} from '../shared/app-api.js';
import {commandName,createClaudeCommandsReader} from './claude-commands.js';

export type HostAgent={role:string;cli:'claude'|'codex'|'antigravity'|'opencode'|'copilot';model:string;effort?:Effort;prompt:string;kind?:'worker'|'advisor'|'team-coordinator'};
export type HostTask=Omit<Task,'agents'> & {agents:HostAgent[];coordinator?:HostAgent;instructions?:string;folder?:string;requiresChanges?:boolean};
type Member={role:string;cli:HostAgent['cli'];model:string;session?:string;pid?:number;start?:string;active?:boolean;doing?:string;agyUsage?:Record<string,number>;
  claudeUsage?:{usd?:number;models:Usage};codexUsage?:Record<string,number>};
export type HostState={status:'running'|'waiting'|'failed'|'stopped'|'pass';host:true;reason?:string;sessionContinued?:boolean;
  owner?:{pid:number;start:string};
  changed?:boolean;
  agents:Member[];cursor:number;phase:'assign'|'members'|'review'|'rework'|'done';retryRole?:string;
  elapsedMs?:number;
  usage:{tokens:number|null;usd:number|null;knownUsd:number;partial?:boolean};};
export type Deps={data:string;folder:string|((task:HostTask)=>string|Promise<string>);instructions?:string|((task:HostTask)=>string|Promise<string>);
  prepareLocal?:(model:string)=>Promise<{name:string;context:number}>;acpProgram?:(id:'opencode'|'copilot')=>AcpProgram|null;acpEvent?:(event:AcpEvent)=>void;
  providers?:()=>Promise<Provider[]>;spawn?:typeof spawn;ask?:Ask;processList?:typeof processList;};
/** sent is called once a turn that carried the order has ended well. */
type Queued={text:string;sent?:()=>void};
type CommandQueued={role:string;command:CliCommand;update:(value:Pick<OrderView,'delivered'|'reason'|'result'>)=>void};
const notRun={delivered:false,reason:null,result:{ok:false,text:'작업이 멈춰 실행하지 않았습니다.'}};
/** No process was started, so a command can fail without changing the task's outcome. */
class CommandStartError extends Error {}
type Job={state:HostState;coordinator?:string;stopped:boolean;abort:AbortController;child?:ChildProcess;done:Promise<HostState>;context:string[];
  commands:CommandQueued[];orders:Map<string,Queued[]>;coordinatorOrders:string[];stop?:Promise<void>;ending?:ProcessIdentity[];ownership?:Promise<void>;askAbort?:AbortController;reason?:string;};
const clean=(text:string)=>redactTerminal(text).replace(/[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/g,'***').slice(0,32768);
const safeRef=(id:string)=>identifier(id.replace(/^(task|role):/,''));
const ref=(kind:string,id:string)=>id.startsWith(kind+':')?id:kind+':'+id;
const ps=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const execute=promisify(execFile);

/** Compare with the task base, never the agent-controlled index or HEAD. No filters or hooks run. */
export function hostChanges(folder:string,base:string,commit?:string){
  const git=(args:string[])=>execFileSync('git',['--no-replace-objects','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',...args],
    {cwd:folder,windowsHide:true,maxBuffer:64*2**20,env:{...childEnvironment(),GIT_OPTIONAL_LOCKS:'0'},stdio:['ignore','pipe','ignore']});
  const files=[...new Set([...git(['diff','--no-renames','--name-only','-z',base,...commit?[commit]:[],'--']).toString('utf8').split('\0'),
    ...commit?[]:git(['ls-files','--others','--exclude-standard','-z']).toString('utf8').split('\0')].filter(Boolean))].sort();
  const hash=createHash('sha256');
  for(const path of files){
    hash.update(JSON.stringify(path));
    if(commit){const entry=git(['ls-tree',commit,'--',path]).toString('utf8');if(!entry){hash.update('deleted');continue;}
      const mode=entry.split(' ')[0];if(!['100644','100755'].includes(mode))throw Error('링크나 하위 저장소는 반영할 수 없습니다.');hash.update(mode);hash.update(createHash('sha256').update(git(['show',commit+':'+path])).digest());
    }else{let at=folder;for(const part of path.split('/').slice(0,-1)){at=join(at,part);if(existsSync(at)&&lstatSync(at).isSymbolicLink())throw Error('링크나 하위 저장소는 반영할 수 없습니다.');}const full=join(folder,path);let info;try{info=lstatSync(full);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;hash.update('deleted');continue;}
      if(!info.isFile()||info.isSymbolicLink())throw Error('링크나 하위 저장소는 반영할 수 없습니다.');
      // Windows does not expose executable mode; take the tracked mode there.
      const mode=process.platform==='win32'?(git(['ls-tree',base,'--',path]).toString('utf8').split(' ')[0]||'100644'):(info.mode&0o111?'100755':'100644');
      hash.update(mode);hash.update(createHash('sha256').update(readFileSync(full)).digest());}
  }
  let diff=git(['diff','--no-ext-diff','--no-textconv','--no-color','--no-renames',base,...commit?[commit]:[],'--']).toString('utf8');
  if(!commit)for(const path of files)if(!git(['ls-tree',base,'--',path]).length){const content=readFileSync(join(folder,path));diff+='\n'+(content.includes(0)?'Binary files '+JSON.stringify(path):'New file '+JSON.stringify(path)+'\n'+content.toString('utf8'));}
  return {hash:hash.digest('hex'),files,diff};
}
type ProcessIdentity={pid:number;parent:number;start:string;group?:number};
type Run=(file:string,args:string[],options:{encoding:'utf8';timeout:number;maxBuffer:number;env:Record<string,string>})=>Promise<{stdout:string}>;
// A busy PC can take far more than 10 seconds to answer, or to end a process tree.
const processLimit=30000;
const unreadable='컴퓨터가 바빠 실행 중인 프로그램 목록을 읽지 못했습니다. 잠시 뒤 다시 시도하세요.';
// One asynchronous query reads identities and parentage together, with no command lines.
export async function processList(limit:number,platform:NodeJS.Platform=process.platform,run:Run=execute):Promise<ProcessIdentity[]>{
  if(platform==='win32'){
    const script='$ErrorActionPreference=\'Stop\'; $starts=@{}; Get-Process | ForEach-Object {try {$starts[$_.Id]=$_.StartTime.ToUniversalTime().Ticks.ToString()} catch {}}; @(Get-CimInstance Win32_Process | ForEach-Object {if($starts.ContainsKey([int]$_.ProcessId)){[pscustomobject]@{pid=[int]$_.ProcessId;parent=[int]$_.ParentProcessId;start=$starts[[int]$_.ProcessId]}}}) | ConvertTo-Json -Compress';
    const {stdout}=await execute(ps,['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',windowsHide:true,timeout:limit,maxBuffer:4*2**20});
    const parsed:unknown=JSON.parse(stdout||'[]'),rows=(Array.isArray(parsed)?parsed:[parsed]) as ProcessIdentity[];
    return rows.filter(p=>Number.isSafeInteger(p.pid)&&Number.isSafeInteger(p.parent)&&typeof p.start==='string'&&/^\d+$/.test(p.start));
  }
  if(platform==='darwin'){
    // UTC and the C locale, so that a stored start time still matches after the PC's settings change.
    const {stdout}=await run('/bin/ps',['-A','-ww','-o','pid=,ppid=,pgid=,state=,lstart='],{encoding:'utf8',timeout:limit,maxBuffer:4*2**20,env:{LC_ALL:'C',TZ:'UTC'}});
    return parsePsProcesses(stdout);
  }
  const rows=await Promise.all((await readdir('/proc')).filter(pid=>/^\d+$/.test(pid)).map(async pid=>{try{const fields=(await readFile(`/proc/${pid}/stat`,'utf8')).split(') ').at(-1)!.split(' ');return {pid:Number(pid),parent:Number(fields[1]),start:fields[19]};}catch{return;}}));
  return rows.filter((p):p is ProcessIdentity=>!!p);
}
/** A list without this process is not complete, so it is never read as "nothing is running". */
async function processes(list:typeof processList){
  try{const found=new Map((await list(processLimit)).map(p=>[p.pid,p]));if(!found.has(process.pid))throw Error();return found;}
  catch{throw Error(unreadable);}
}
/** ended keeps what an earlier try killed, so another try still confirms it after the members forgot their pid. */
type Ending={platform?:NodeJS.Platform;live?:boolean;kill?:(pid:number,signal:'SIGKILL')=>void;wait?:(ms:number)=>Promise<unknown>};
/** live: this run started the members and has not let them go, so what an exited one left in its group is its own. */
export async function endTrees(list:typeof processList,members:Pick<Member,'pid'|'start'>[],before?:Map<number,ProcessIdentity>,ended:ProcessIdentity[]=[],
  {platform=process.platform,live=false,kill=(pid,signal)=>{process.kill(pid,signal);},wait=delay}:Ending={}){
  const targets=members.filter(m=>m.pid&&m.start);if(!targets.length&&!ended.length)return;
  if(targets.length)before??=await processes(list);
  const signal=(pid:number)=>{if(Math.abs(pid)>1&&pid!==process.pid)try{kill(pid,'SIGKILL');}catch{}};
  // The groups signalled here, each with the start of the CLI that led it.
  const groups=new Map<number,number>();
  for(const member of targets){
    const root=before!.get(member.pid!);if(root&&root.start!==member.start)continue;
    const mine=(p:ProcessIdentity)=>p.group===member.pid&&p.pid!==process.pid&&Number(p.start)>=Number(member.start);
    // A number kept on disk may lead someone else's group by now, so an exited CLI is followed only while live.
    if(!root&&!(platform!=='win32'&&live))continue;
    const family=new Set([...root?[root.pid]:[],...[...before!.values()].filter(mine).map(p=>p.pid)]);if(!family.size)continue;
    // Windows keeps a parent's number after it has gone, so a process older than its holder is not a child of it.
    let found=true;while(found){found=false;for(const p of before!.values())if(family.has(p.parent)&&!family.has(p.pid)&&
      (platform!=='win32'||Number(p.start)>=Number(before!.get(p.parent)!.start))){family.add(p.pid);found=true;}}
    ended.push(...[...family].map(pid=>before!.get(pid)!));
    if(platform==='win32'&&root)await execute(join(process.env.SystemRoot??'C:\\Windows','System32','taskkill.exe'),['/PID',String(root.pid),'/T','/F'],{windowsHide:true,timeout:processLimit}).catch(async()=>{if((await processes(list)).get(root.pid)?.start===root.start)throw Error('프로세스 종료를 확인하지 못했습니다.');});
    // Off Windows: the group, and each descendant, since a tool may have started a group of its own.
    else{groups.set(member.pid!,Number(member.start));signal(-member.pid!);for(const pid of family)signal(pid);}
  }
  if(!ended.length)return;
  // Off Windows a signalled process is listed a little longer, so the list is read again for up to about five seconds.
  for(let tries=0;;tries++){
    const after=await processes(list),alive=ended.filter(p=>after.get(p.pid)?.start===p.start);
    // Started between the list and the signal.
    const late=platform==='win32'?[]:[...after.values()].filter(p=>p.pid!==process.pid&&!ended.some(e=>e.pid===p.pid&&e.start===p.start)&&
      (alive.some(a=>a.pid===p.parent)||Number(p.start)>=(groups.get(p.group!)??Infinity)));
    if(!alive.length&&!late.length)return;
    if(platform==='win32'||tries===50)throw Error('하위 프로세스 종료를 확인하지 못했습니다.');
    ended.push(...late);for(const p of [...alive,...late])signal(p.pid);
    await wait(100);
  }
}
/** A terminal off Windows: it is hung up as before, and after a moment whatever it had started is ended too. */
export async function endTerminal(pty:{pid?:number;kill():void},{list=processList,...ending}:Ending&{list?:typeof processList}={}){
  // Read before the hang-up: afterwards what it started no longer shows who started it.
  const before=await processes(list).catch(()=>undefined);
  pty.kill();
  await (ending.wait??delay)(1000);
  const root=before?.get(pty.pid!);
  if(root)await endTrees(list,[{pid:root.pid,start:root.start}],before,[],{...ending,live:true});
  else if(!before&&pty.pid!==undefined&&pty.pid>1)try{(ending.kill??((pid,signal)=>{process.kill(pid,signal);}))(-pty.pid,'SIGKILL');}catch{}
}
function unlessStopped<T>(j:Job,value:Promise<T>|T):Promise<T>{
  if(j.stopped)return Promise.reject(Error('사용자가 정지했습니다.'));
  return new Promise((resolve,reject)=>{const abort=()=>reject(Error('사용자가 정지했습니다.'));j.abort.signal.addEventListener('abort',abort,{once:true});Promise.resolve(value).then(resolve,reject).finally(()=>j.abort.signal.removeEventListener('abort',abort));});
}

let localBusy=false;
const localWaiters=new Set<()=>void>();
export async function acquireLocalTurn(signal:AbortSignal){
 while(localBusy){await new Promise<void>((resolve,reject)=>{const wake=()=>{signal.removeEventListener('abort',abort);localWaiters.delete(wake);resolve();};const abort=()=>{localWaiters.delete(wake);reject(Error('사용자가 정지했습니다.'));};localWaiters.add(wake);signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();});}
 if(signal.aborted)throw Error('사용자가 정지했습니다.');localBusy=true;return ()=>{localBusy=false;for(const wake of localWaiters)wake();};
}
/** Small adapter: a missing X2 implementation fails closed. */
async function prepareLocalDefault(_model:string):Promise<{name:string;context:number}>{throw Error('로컬 모델 준비 기능이 연결되지 않았습니다.');}
export function createHostRunner(deps:Deps){
  const dir=join(deps.data,'host-runs'),jobs=new Map<string,Job>(),folders=new Map<string,string>();
  const readCommands=createClaudeCommandsReader(deps);
  const pending=new Map<string,{orders:Map<string,Queued[]>;coordinatorOrders:string[];context:string[]}>();
  const file=(id:string)=>{if(!safeRef(id))throw Error('과제 번호를 확인하세요.');return join(dir,id.replace(':','_')+'.json');};
  const save=(id:string,state:HostState)=>{mkdirSync(dir,{recursive:true,mode:0o700});const dest=file(id),temp=dest+'.tmp';writeFileSync(temp,JSON.stringify(state),{mode:0o600,flush:true});renameSync(temp,dest);};
  const load=(id:string):HostState=>JSON.parse(readFileSync(file(id),'utf8'));
  const list=deps.processList??processList;
  // A stop that failed is tried again by the next one; one under way or done is shared.
  const end=(j:Job)=>{const attempt=async()=>{await j.ownership;await endTrees(list,j.state.agents,undefined,j.ending??=[],{live:true});};return j.stop=j.stop?j.stop.catch(attempt):attempt();};
  async function waitLocal(id:string,agent:HostAgent,j:Job){
    if(!localBusy)return acquireLocalTurn(j.abort.signal);
    const member=j.state.agents.find(m=>m.role===agent.role)!;
    j.state.reason=member.doing='다른 로컬 모델 작업이 끝나기를 기다립니다.';member.active=true;save(id,j.state);
    try{return await acquireLocalTurn(j.abort.signal);}
    finally{delete member.active;delete member.doing;delete j.state.reason;save(id,j.state);}
  }
  const status=(id:string):HostState=>{const live=jobs.get(id);const s=live?.state??load(id);return structuredClone(!live&&s.status==='running'?{...s,status:'stopped',reason:'앱이 종료되어 멈췄습니다. 재개하세요.'}:s);};
  // Off Windows a child leads its own group, so what it started ends with it. A test's own child is left as it is.
  const killChild=(child:ChildProcess)=>{if(process.platform!=='win32'&&!deps.spawn&&child.pid!==undefined&&child.pid>1)try{process.kill(-child.pid,'SIGKILL');return;}catch{}child.kill('SIGKILL');};
  function own(child:ChildProcess,member:Member,j:Job,id:string){
    j.child=child;member.pid=child.pid;child.once('error',()=>{});
    j.ownership=(async()=>{try{const snapshot=await processes(list);member.start=member.pid?snapshot.get(member.pid)?.start:undefined;if(!member.start)throw Error();save(id,j.state);if(j.stopped)await endTrees(list,[member],snapshot);}catch(error){killChild(child);throw Error((error as Error).message===unreadable?unreadable:'프로세스 소유권을 확인하지 못해 시작을 중단했습니다.');}})();
    return j.ownership;
  }
  function git(folder:string,args:string[]){return execFileSync('git',['--no-replace-objects','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',...args],{cwd:folder,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','ignore'],maxBuffer:16*2**20,env:{...childEnvironment(),GIT_OPTIONAL_LOCKS:'0'}});}
  function diff(folder:string){
    try{
      const files=[...new Set([...git(folder,['diff','--name-only','-z','HEAD']).split('\0'),...git(folder,['ls-files','--others','--exclude-standard','-z']).split('\0')].filter(Boolean))];
      return {files:files.map(clean),diff:clean(git(folder,['diff','--no-ext-diff','--no-textconv','HEAD']))};
    }catch{return {files:[],diff:'',unavailable:true};}
  }
  function fingerprint(folder:string,owns:string[]){const changes=diff(folder);const hash=createHash('sha256');
    if(!changes.unavailable)return hash.update(changes.diff).update(changes.files.map(path=>{try{return createHash('sha256').update(readFileSync(join(folder,path))).digest('hex');}catch{return path;}}).join('\n')).digest('hex');
    const scan=(path:string)=>{if(!existsSync(path)){hash.update('missing');return;}const stat=lstatSync(path);if(stat.isSymbolicLink())return;hash.update(relative(folder,path));if(stat.isDirectory()){for(const name of readdirSync(path).sort())if(!['.git','node_modules'].includes(name))scan(join(path,name));}else if(stat.isFile())hash.update(readFileSync(path));};
    for(const own of owns){const path=resolve(folder,own),rel=relative(folder,path);if(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+(process.platform==='win32'?'\\':'/')))throw Error('담당 경로를 확인하세요.');scan(path);}return hash.digest('hex');}
  async function session(task:HostTask,agent:HostAgent,prompt:string,j:Job,folder:string,command?:CliCommand,started?:()=>void){
    const member=j.state.agents.find(a=>a.role===agent.role)!;
    const resumed=!!member.session;let legacyUnknown=false;
    const startedAt=new Date().toISOString();let usage:Usage=emptyUsage(),usd:number|undefined,answer='',ok=false,reason='AI 세션이 정상적으로 끝나지 않았습니다.',limited=false,budgetExceeded=false,fatal=false,compact:string|undefined;
    const modelArgs=agent.cli==='opencode'||agent.cli==='copilot'?[]:toArgs(agent.cli,{modelArg:agent.model,effortArg:agent.effort??null});
    const queued=command?[]:j.orders.get(agent.role)??[];if(!command)j.orders.delete(agent.role);let cleanup:Promise<void>|undefined;
    const text=command?'/'+command.name+(command.args?' '+command.args:''):[prompt,...queued.map(q=>'\n[사용자 직접 지시]\n'+q.text)].join('\n');
    if(j.stopped)return {ok:false,answer:''};
    if(agent.cli==='opencode'||agent.cli==='copilot'){
      let client:AcpClient|undefined;
      try{
        let prepared:{name:string;context:number}|undefined;
        if(agent.cli==='opencode'){
          prepared=await unlessStopped(j,(deps.prepareLocal??prepareLocalDefault)(agent.model));
          if(!validateModelId('opencode',prepared.name).ok||prepared.context<32768)throw Error('로컬 모델의 읽는 길이를 확인하지 못했습니다.');
        }
        const program=(deps.acpProgram??findAgent)(agent.cli);if(!program)throw Error('설치된 AI 프로그램을 찾을 수 없습니다.');
        const child=(deps.spawn??spawn)(program.file,program.args,{cwd:folder,env:agentEnvironment(agent.cli,deps.data,prepared),windowsHide:true,shell:false,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']});
        const owned=own(child,member,j,task.id);await owned;
        client=new AcpClient(child,{folder,owns:task.owns,signal:j.abort.signal,timeout:task.limits?.callMs??600000,event:deps.acpEvent});
        await client.initialize();member.session=await client.session(member.session);save(task.id,j.state);
        if(prepared){await client.localModel(prepared.name);usd=0;}
        if(j.stopped)throw Error('사용자가 정지했습니다.');
        const result=await client.prompt('명령을 실행할 수 없습니다. 명령 실행을 요청하지 마세요. 파일을 수정하고 무엇을 검사해야 하는지 알려 주세요.\n'+text);answer=result.answer;usage=result.usage;usd=agent.cli==='opencode'?0:undefined;ok=true;
      }catch(error){const issue=row(error),modelError=typeof issue.code==='string'&&typeof issue.status==='number'&&typeof issue.message==='string';reason=modelError?clean(issue.message as string):error instanceof Error&&/^[가-힣 .]+$/.test(error.message)?error.message:'에이전트 작업을 완료하지 못했습니다.';}
      finally{client?.dispose();await j.ownership;await endTrees(list,[member],undefined,[],{live:true});j.child=undefined;delete member.pid;delete member.start;save(task.id,j.state);}
    }else if(agent.cli==='antigravity'&&agent.kind!=='worker'&&agent.kind!=='team-coordinator'){
      // top-agent owns strict text-only mode and validates that tools were unavailable.
      j.askAbort=new AbortController();
      const ask=deps.ask??createAsk({signal:j.askAbort.signal,executable:async cli=>(await unlessStopped(j,(deps.providers??discoverProviders)())).find(p=>p.id===(cli==='claude'?'claude-code':'antigravity'))?.file??null,spawn:(file,args,options)=>{
        // Its legacy print adapter puts the prompt last. Text print also accepts stdin.
        if(j.stopped)throw Error('사용자가 정지했습니다.');
        const stdinPrompt=args.at(-1)!;const child=(deps.spawn??spawn)(file,args.slice(0,-1),options);
        const ownership=own(child,member,j,task.id);
        const input=child.stdin!;const end=input.end.bind(input);input.end=(()=>{void ownership.then(()=>{if(!j.stopped)end(stdinPrompt);},()=>{killChild(child);});return input;}) as typeof input.end;return child;
      }});
      if(j.stopped)return {ok:false,answer:''};
      const result=await ask({role:agent.role,cli:'antigravity',model:agent.model},text,{type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false});
      ok=result.ok;if(result.ok){answer=String(row(result.value).answer??'');usage={...usage,...row(result.usage)} as Usage;}else reason=result.reason;
      j.child=undefined;delete member.pid;delete member.start;
    }else{
      let provider:Provider|undefined;
      try{provider=(await unlessStopped(j,(deps.providers??discoverProviders)())).find(p=>p.id===(agent.cli==='claude'?'claude-code':agent.cli==='antigravity'?'antigravity':'codex'));}
      catch(error){if(command&&!j.stopped)throw new CommandStartError();throw error;}
      if(!provider?.file)throw new (command?CommandStartError:Error)('설치된 AI CLI를 찾을 수 없습니다.');
      const claude=agent.cli==='claude',agy=agent.cli==='antigravity',initial=member.session??randomUUID();
      // Same exec/resume shape as desk-turn; resume does not accept --cwd.
      const args=claude?[...provider.args,'-p','--verbose','--input-format','stream-json','--output-format','stream-json',...modelArgs,...(task.limits?.usd!=null?['--max-budget-usd',String(Math.max(0,task.limits.usd-(j.state.usage.usd??0)))]:[]),member.session?'--resume':'--session-id',initial]
        :agy?[...provider.args,'--no-server','--disable-slash-commands','--mode','auto','--dangerously-skip-permissions',
          '--settings',JSON.stringify({permissions:{allow:[],deny:['mcp(*)']}}),'--log-file',process.platform==='win32'?'NUL':'/dev/null',
          '--input-format','stream-json','--output-format','stream-json',...modelArgs,...(member.session?['--conversation',member.session]:[]),'-p=']
        :['exec',...(member.session?['resume']:[]),'--json',...provider.args,...modelArgs,...(member.session?[member.session]:[]),'-'];
      if(j.stopped)return {ok:false,answer:''};
      let child:ChildProcess;
      try{child=(deps.spawn??spawn)(provider.file,args,{cwd:folder,env:childEnvironment(),windowsHide:true,shell:false,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']});}
      catch(error){if(command)throw new CommandStartError();throw error;}
      const ownership=own(child,member,j,task.id);
      ok=await new Promise<boolean>(resolve=>{
        let buffer='',valid=false,completed=false,failed=false,finalFailed=false,stderr='';const decoder=new StringDecoder('utf8');
        type Hint={reason:string;limited:boolean;budget?:boolean};let hint:Hint|undefined,stderrHint:Hint|undefined;
        const classify=(value:unknown):Hint|undefined=>{const t=JSON.stringify(value);
          if(/max_budget|budget_exceeded/i.test(t))return {budget:true,limited:false,reason:'비용 한도에 도달했습니다. 한도를 높인 뒤 재개하세요.'};
          if(/rate_limit|usage.?limit|quota.?exceeded|usageLimitExceeded|limit_reached/i.test(t))return {limited:true,reason:'AI 사용 한도에 도달했습니다. 나중에 재개하세요.'};
          if(/authentication|unauthorized|not.?logged.?in|login.?required|invalid.?api.?key/i.test(t))return {limited:false,reason:'AI 로그인 상태를 확인한 뒤 재개하세요.'};
        };
        function receive(value:unknown){const e=row(value);
          if(agy){
            if(e.event==='init'){
              const id=e.conversation_id;
              if(typeof id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)||(member.session&&id!==member.session)){failed=true;return;}
              member.session=id;valid=true;save(task.id,j.state);
            }
            if(e.event==='result'){
              const result=row(e.result);completed=true;finalFailed=result.status!=='SUCCESS'||result.conversation_id!==member.session;
              if(finalFailed)hint=classify(result)??hint;
              if(typeof result.response==='string')answer=result.response.slice(-32768);
              const current=row(result.usage);
              usage=normalizeUsage('antigravity',[current],member.agyUsage);
              if(!finalFailed&&valid)member.agyUsage=Object.fromEntries(['input_tokens','output_tokens','cache_read_tokens'].filter(k=>typeof current[k]==='number'&&Number.isSafeInteger(current[k])&&(current[k] as number)>=0).map(k=>[k,current[k] as number]));
            }
            return;
          }
          if(e.type==='error'||e.type==='turn.failed'||e.error||(e.type==='result'&&e.is_error===true))hint=classify(e)??hint;
          if(e.type==='rate_limit_event'&&row(e.rate_limit_info).status==='rejected')hint={limited:true,reason:'AI 사용 한도에 도달했습니다. 나중에 재개하세요.'};
          const id=claude?e.session_id:e.thread_id;
          if((claude&&e.type==='system'&&e.subtype==='init')||(!claude&&e.type==='thread.started')){
            if(!identifier(id)||(member.session&&id!==member.session)||(claude&&id!==initial)){failed=true;return;}
            member.session=id;valid=true;save(task.id,j.state);
          }
          if(claude&&e.type==='assistant')for(const part of Array.isArray(row(e.message).content)?row(e.message).content as unknown[]:[]){const p=row(part);if(p.type==='text'&&typeof p.text==='string')answer=(answer+p.text).slice(-32768);}
          if(command?.name==='compact'&&e.type==='system'&&e.subtype==='compact_boundary'&&e.session_id===member.session){const metadata=row(e.compact_metadata);if([metadata.pre_tokens,metadata.post_tokens].every(n=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0))compact=`토큰 ${(metadata.pre_tokens as number).toLocaleString('en-US')} → ${(metadata.post_tokens as number).toLocaleString('en-US')}`;}
          if(!claude&&e.type==='item.completed'&&row(e.item).type==='agent_message')answer=(answer+String(row(e.item).text??'')).slice(-32768);
          if((claude&&e.type==='result')||(!claude&&e.type==='turn.completed')){
            completed=true;finalFailed=claude&&(e.is_error!==false||e.subtype!=='success'||e.session_id!==member.session);
            if(finalFailed)hint=classify(e)??hint;
            if(claude&&!answer&&typeof e.result==='string')answer=e.result.slice(-32768);
            if(claude){
              usage=normalizeUsage('claude',[{id:'result',usage:e.usage}]);
              const models:Usage={input:0,cached:0,cacheWrite:0,cacheWrite1h:0,output:0};
              const fields={input:'inputTokens',cached:'cacheReadInputTokens',cacheWrite:'cacheCreationInputTokens',output:'outputTokens'} as const;
              const entries=Object.values(row(e.modelUsage));
              for(const [key,field] of Object.entries(fields) as [keyof typeof fields,string][]){const values=entries.map(v=>row(v)[field]);models[key]=values.length&&values.every(v=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0)?values.reduce<number>((a,b)=>a+(b as number),0):null;}
              // Zero-usage slash commands can still make model calls. Use only the increase, never session history.
              if(totalTokens(usage)===0&&member.claudeUsage){const delta={...models};for(const key of Object.keys(delta) as (keyof Usage)[]){const end=models[key],start=member.claudeUsage.models[key];delta[key]=end!==null&&start!==null&&end>=start?end-start:null;}if((totalTokens(delta)??0)>0)usage=delta;}
              const current=e.total_cost_usd,previous=member.claudeUsage?.usd;
              if(typeof current==='number'&&Number.isFinite(current)&&current>=0){if(!resumed||previous!==undefined&&current>=previous)usd=current-(previous??0);}
              // Keep baselines even on failed/limited turns: the provider has already spent that usage.
              if(valid&&!failed)member.claudeUsage={models,...(typeof current==='number'&&Number.isFinite(current)&&current>=0?{usd:current}:{})};
            }else{
              const current={...row(e.usage),cache_write_input_tokens:0};
              legacyUnknown=resumed&&!member.codexUsage;
              usage=legacyUnknown?emptyUsage():normalizeUsage('codex',[current],member.codexUsage);
              if(valid&&!failed)member.codexUsage=Object.fromEntries(Object.entries(current).filter((entry):entry is [string,number]=>typeof entry[1]==='number'&&Number.isSafeInteger(entry[1])&&entry[1]>=0));
            }
          }
          if(e.type==='turn.failed'){completed=true;finalFailed=true;}
        }
        function read(text:string){buffer+=text;if(buffer.length>2**20){failed=true;buffer='';cleanup??=ownership.then(()=>endTrees(list,[member],undefined,[],{live:true}));void cleanup.catch(()=>{reason='프로세스 종료를 확인하지 못했습니다.';});return;}let end:number;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(line.trim())try{receive(JSON.parse(line));}catch{failed=true;}}}
        child.stdout!.on('data',(b:Buffer)=>read(decoder.write(b)));
        child.stderr!.on('data',(b:Buffer)=>{stderr=(stderr+b.toString()).slice(-4096);stderrHint=classify(stderr)??stderrHint;});
        child.once('error',()=>resolve(false));
        child.once('close',code=>{read(decoder.end()+'\n');const pass=code===0&&valid&&completed&&!finalFailed&&!failed&&!j.stopped;
          if(!completed||failed){if(claude)delete member.claudeUsage;else if(!agy)delete member.codexUsage;}
          if(!pass){const selected=hint??stderrHint;if(selected){reason=selected.reason;limited=selected.limited;budgetExceeded=selected.budget===true;fatal=true;}}stderr='';resolve(pass);});
        child.stdin!.on('error',()=>{failed=true;});
        void ownership.then(()=>{if(!j.stopped){started?.();child.stdin!.end(agy?JSON.stringify({event:'user',message:{content:text}})+'\n':claude?JSON.stringify({type:'user',message:{role:'user',content:text}})+'\n':text);}},()=>{failed=true;killChild(child);});
      });
      try{await ownership;}catch(error){if(command&&child.pid===undefined)throw new CommandStartError();throw error;}
      await cleanup;
      if(agy)await endTrees(list,[member],undefined,[],{live:true});
      j.child=undefined;delete member.pid;delete member.start;save(task.id,j.state);
    }
    if(command&&ok){if(command.name==='compact'){ok=!!compact;answer=compact??'압축 완료를 확인하지 못했습니다.';}else if(!clean(answer).trim()){ok=false;answer='답이 비어 있습니다.';}}
    const cost=agent.cli==='copilot'?{usd:null,usdSource:'unknown' as const}:agent.cli==='opencode'&&usd===0?{usd:0,usdSource:'local' as const}:usd===undefined?priceUsage(agent.model,usage,startedAt):{usd,usdSource:'cli' as const};
    const record:RunRecord={...usage,...cost,id:'run:'+randomUUID(),task:ref('task',task.id),tenant:ref('tenant',task.tenant),team:ref('team',task.team),performedBy:ref('role',agent.role),agent:agent.cli,model:agent.model,effort:agent.effort??null,
      step:task.coordinator?.role===agent.role?'review':'implementation',startedAt,seconds:(Date.now()-Date.parse(startedAt))/1000,toolCalls:null,result:j.stopped?'stopped':ok?'pass':'fail',
      firstPass:null,rework:task.rework??0,tag:null,quality:'partial',lessons:task.lessons??null};
    await appendRun(join(deps.data,'runs.jsonl'),record);
    // An order that did not get through waits for the next turn of this agent.
    if(ok)for(const q of queued)q.sent?.();else if(queued.length)j.orders.set(agent.role,[...queued,...j.orders.get(agent.role)??[]]);
    const tokens=totalTokens(usage);
    // A 0.5.1 Codex session has no recoverable turn delta. Its run stays unknown; preserve the known
    // task subtotal and mark it partial so upgrading alone does not trip an existing token cap.
    if(legacyUnknown)j.state.usage.partial=true;
    else j.state.usage.tokens=j.state.usage.tokens===null||tokens===null?null:j.state.usage.tokens+tokens;
    if(!legacyUnknown)j.state.usage.usd=j.state.usage.usd===null||cost.usd===null?null:j.state.usage.usd+cost.usd;
    j.state.usage.knownUsd+=cost.usd??0;
    if(!ok&&!j.stopped&&(!command||fatal)){j.state.status=budgetExceeded?'stopped':limited||command&&fatal?'waiting':'failed';j.state.reason=reason;}
    save(task.id,j.state);return {ok,answer:clean(answer).slice(0,command?8000:32768),...(!ok?{reason}:{}),fatal,budgetExceeded};
  }
  function run(task:HostTask,resume=false):Promise<HostState>{
    file(task.id);if(jobs.has(task.id))return jobs.get(task.id)!.done;
    if(!task.agents.length||(task.coordinator&&(['opencode','copilot'].includes(task.coordinator.cli)||task.coordinator.cli==='antigravity'&&task.coordinator.kind!=='team-coordinator'))||new Set([...task.agents,...task.coordinator?[task.coordinator]:[]].map(a=>a.role)).size!==task.agents.length+(task.coordinator?1:0)||
      [...task.agents,...task.coordinator?[task.coordinator]:[]].some(a=>!safeRef(a.role)||!validateModelId(a.cli,a.model).ok))throw Error('에이전트 구성을 확인하세요.');
    const previous=resume&&existsSync(file(task.id))?load(task.id):undefined;
    if(!resume&&existsSync(file(task.id)))throw Error('저장된 과제는 재개로 실행하세요.');
    const all=[...task.agents,...task.coordinator?[task.coordinator]:[]];
    if(previous&&(previous.agents.length!==all.length||previous.agents.some((m,i)=>m.role!==all[i].role||m.cli!==all[i].cli||m.model!==all[i].model)))throw Error('저장된 세션의 에이전트 구성이 다릅니다.');
    const state:HostState=previous??{host:true,status:'running',agents:all.map(({role,cli,model})=>({role,cli,model})),cursor:0,phase:task.coordinator?'assign':'members',usage:{tokens:0,usd:0,knownUsd:0}};
    // Running a passed task again redoes it. Rewind now: every save below, including a wait or a limit stop, must keep the turns to do.
    if(previous?.status==='pass'&&state.phase==='done'){state.phase=task.coordinator?'assign':'members';state.cursor=0;}
    const memory=pending.get(task.id)??{context:[],orders:new Map<string,Queued[]>(),coordinatorOrders:[]};pending.set(task.id,memory);
    const j:Job={state,coordinator:task.coordinator?.role,stopped:false,abort:new AbortController(),done:undefined!,commands:[],...memory};jobs.set(task.id,j);
    let started=Date.now(),release:(()=>void)|undefined;let timer:ReturnType<typeof setTimeout>|undefined,deadline=Infinity;
    // No one presses stop for a time limit, so an ending that failed is tried again while the task is still running.
    const keepEnding=():Promise<void>=>end(j).catch(()=>{setTimeout(()=>{if(jobs.get(task.id)===j)void keepEnding();},5000);});
    const expire=(reason:string)=>{if(j.stopped)return;j.reason=reason;j.stopped=true;j.abort.abort();void keepEnding().finally(()=>j.askAbort?.abort());};
    const budget=()=>{for(const [key,label] of [['tokens','토큰'],['usd','비용']] as const){const cap=task.limits?.[key],used=state.usage[key];if(cap!=null&&(used===null||used>=cap)){state.status='stopped';state.reason=used===null?`${label} 사용량을 알 수 없어 다음 차례를 시작하지 않습니다. 한도를 확인하세요.`:`${label} 한도에 도달했습니다. 한도를 높인 뒤 재개하세요.`;save(task.id,state);return false;}}return true;};
    j.done=(async()=>{let writable=true;
      try{
        await unlessStopped(j,recovery);
        if(!budget())return state;
        // Each explicit resume gets fresh task time; token and cost usage above stays cumulative.
        if(j.stopped)return state;
        // Nothing has started yet, so a stop need not wait for a slow list.
        const snapshot=await unlessStopped(j,processes(list)).catch(error=>{
          // Unread, another runner may still own a task saved as running: leave its file as it is.
          if(!j.stopped&&previous?.status==='running'&&previous.agents.some(m=>m.pid&&m.start))writable=false;
          throw error;});
        if(j.stopped)return state;
        if(previous?.status==='running'&&previous.owner&&snapshot.get(previous.owner.pid)?.start===previous.owner.start&&previous.agents.some(m=>m.pid&&m.start&&snapshot.get(m.pid)?.start===m.start)){writable=false;throw Error('이 과제는 다른 실행기에서 아직 작업 중입니다.');}
        await endTrees(list,state.agents,snapshot);for(const m of state.agents){delete m.pid;delete m.start;delete m.active;delete m.doing;}
        if(j.stopped)return state;
        // A new task waits as a whole while one of its CLIs is due for an update; its turns then run without waiting.
        const held=state.agents.filter(m=>cliGate.state(m.cli));
        if(held.length){for(const m of held){m.active=true;m.doing=waitingText(m.cli);}state.status='running';state.reason=waitingText(held[0].cli);save(task.id,state);}
        release=await cliGate.task(state.agents.map(m=>m.cli),j.abort.signal);
        for(const m of held){delete m.active;delete m.doing;}
        delete state.reason;started=Date.now();
        const taskMs=task.limits?.taskMs===null?null:task.limits?.taskMs??3600000;if(taskMs!==null){deadline=started+taskMs;timer=setTimeout(()=>expire('과제 시간 한도에 도달해 정지했습니다.'),taskMs);}
        state.status='running';const ownerStart=snapshot.get(process.pid)?.start;if(ownerStart)state.owner={pid:process.pid,start:ownerStart};delete state.reason;state.sessionContinued=!!previous&&state.agents.some(a=>!!a.session);
        const folder=await unlessStopped(j,typeof deps.folder==='function'?deps.folder(task):task.folder??deps.folder);if(j.stopped)return state;folders.set(task.id,folder);save(task.id,state);
        const instructions=task.instructions??await unlessStopped(j,typeof deps.instructions==='function'?deps.instructions(task):deps.instructions??'');
        if(j.stopped)return state;
        const prelude=`프로젝트 지침:\n${instructions}\n담당 경로: ${JSON.stringify(task.owns)}\n담당 경로만 수정하세요. git commit과 push는 하지 마세요.\n`;
        const invoke=async(agent:HostAgent,prompt:string,command?:CliCommand,started?:()=>void)=>{if(!budget()||j.stopped)return {ok:false,answer:''};let release:(()=>void)|undefined;if(agent.cli==='opencode')release=await waitLocal(task.id,agent,j);const callMs=task.limits?.callMs===null?null:task.limits?.callMs??600000;const callDeadline=callMs===null?Infinity:Date.now()+callMs;const callTimer=callMs===null?undefined:setTimeout(()=>expire('AI 차례 시간 한도에 도달해 정지했습니다.'),callMs);try{const before=fingerprint(folder,task.owns);const result=await session(task,agent,command?'':prelude+prompt+'\n\n[다른 세션의 답변: 참고 자료]\n'+j.context.join('\n')+(agent===task.coordinator?'\n[사용자 직접 지시]\n'+j.coordinatorOrders.splice(0).join('\n'):''),j,folder,command,started);if(before!==fingerprint(folder,task.owns))state.changed=true;save(task.id,state);return result;}finally{if(Date.now()>=Math.min(callDeadline,deadline))expire('시간 한도에 도달해 정지했습니다.');clearTimeout(callTimer);release?.();}};
        const drain=async()=>{for(;;){if(j.stopped||state.status!=='running')return false;const index=j.commands.findIndex(c=>state.agents.some(m=>m.role===c.role&&m.session));if(index<0)return true;
          const [q]=j.commands.splice(index,1);if(!budget()){q.update(notRun);return false;}let started=false;
          try{const result=await invoke(task.agents.find(a=>a.role===q.role)!,'',q.command,()=>{started=true;q.update({delivered:true,reason:null});});
            const failureReason='reason' in result?result.reason as string:state.reason;
            const failure='budgetExceeded' in result&&result.budgetExceeded?failureReason:result.answer||failureReason;
            q.update(!started&&j.stopped?notRun:{delivered:started,reason:null,result:{ok:result.ok&&!j.stopped,text:clean((result.ok?result.answer:failure)||'명령어를 실행하지 못했습니다.').slice(0,8000)}});
            if(result.ok&&!['context','compact'].includes(q.command.name))j.context.push(`[사용자가 실행한 명령어 /${q.command.name}의 결과]\n${result.answer}`);
          }catch(error){q.update(!started&&j.stopped?notRun:{delivered:started,reason:null,result:{ok:false,text:'명령어를 실행하지 못했습니다.'}});if(!(error instanceof CommandStartError))throw error;}
        }};
        if(state.phase==='assign'&&task.coordinator){const a=await invoke(task.coordinator,'팀원별 짧은 작업 지시를 작성하세요.\n'+JSON.stringify(task.agents.map(({role,prompt})=>({role,prompt}))));if(!a.ok)return state;j.context.push(a.answer);state.phase='members';save(task.id,state);}
        while(state.phase==='members'&&state.cursor<task.agents.length&&!j.stopped){const a=await invoke(task.agents[state.cursor],task.followUp??task.agents[state.cursor].prompt);if(!a.ok)return state;j.context.push(a.answer);state.cursor++;save(task.id,state);if(!await drain())return state;}
        // A print CLI closes stdin while working. Give queued orders a real next turn.
        for(;;){for(const agent of task.agents)while(j.orders.get(agent.role)?.length&&!j.stopped){const a=await invoke(agent,'추가 사용자 지시를 처리하세요.');if(!a.ok)return state;j.context.push(a.answer);if(!await drain())return state;}
          if(!await drain())return state;
          // No await between the last queue check and the review transition.
          // Only member orders are drained here. The lead's queue belongs to its review turn.
          if(task.agents.some(a=>j.orders.get(a.role)?.length)||j.commands.some(c=>state.agents.some(m=>m.role===c.role&&m.session)))continue;
          for(const q of j.commands.splice(0))q.update(notRun);
          if(state.phase==='members'){state.phase=task.coordinator?'review':'done';save(task.id,state);}break;}
        if(j.stopped)return state;
        if(state.phase==='review'&&task.coordinator){const a=await invoke(task.coordinator,'결과를 확인하세요. 수정이 필요하면 첫 줄에 REWORK와 아래 작업자 ID 하나를 그대로 쓰고 그 한 명에게만 수정 지시를 주세요. 그 외에는 PASS라고 답하세요.\n작업자 ID: '+task.agents.map(a=>a.role).join(', '));if(!a.ok)return state;
          const role=/^REWORK ([a-zA-Z0-9_:-]+)\b/.exec(a.answer)?.[1];
          if(role){if(!task.agents.some(m=>m.role===role))throw Error('수정 담당자를 확인할 수 없습니다.');state.retryRole=role;state.phase='rework';j.context.push(a.answer);}else if(!/^PASS\b/.test(a.answer))throw Error('코디네이터의 확인 결과가 분명하지 않습니다.');else state.phase='done';save(task.id,state);}
        if(state.phase==='rework'){const a=await invoke(task.agents.find(a=>a.role===state.retryRole)!,'코디네이터의 수정 지시를 반영하세요.');if(!a.ok)return state;
          j.context.push(a.answer);const reviewed=await invoke(task.coordinator!,'수정 결과를 확인하고 통과하면 PASS라고 답하세요.');if(!reviewed.ok)return state;if(!/^PASS\b/.test(reviewed.answer))throw Error('수정 후 확인을 통과하지 못했습니다.');state.phase='done';}
        if(task.requiresChanges!==false&&task.owns.length&&!state.changed)throw Error('수정해야 할 파일에 변경이 없어 완료하지 못했습니다.');
        if(Date.now()>=deadline)expire('과제 시간 한도에 도달해 정지했습니다.');if(j.stopped||!budget())return state;state.status='pass';return state;
      }catch(error){if(!writable)throw error;if(!j.stopped){state.status='failed';state.reason=error instanceof Error&&/^[가-힣 ][가-힣 .]*$/.test(error.message)?error.message:'호스트 작업을 완료하지 못했습니다. CLI와 작업 폴더를 확인하세요.';}return state;}
      finally{try{for(const q of j.commands.splice(0))q.update(notRun);for(const m of state.agents){delete m.active;delete m.doing;}clearTimeout(timer);state.elapsedMs=(state.elapsedMs??0)+Date.now()-started;let confirmed=true;try{if(j.stop)await j.stop;}catch{confirmed=false;state.status='failed';state.reason='프로세스 종료를 확인하지 못했습니다.';}if(j.stopped&&confirmed){state.status='stopped';state.reason=j.reason??'사용자가 정지했습니다.';}if(writable)save(task.id,state);jobs.delete(task.id);if(state.status==='pass')pending.delete(task.id);
      // Last: the CLI counts as in use until a stopped task's processes are confirmed gone.
      }finally{release?.();}}
    })();return j.done.then(()=>status(task.id));
  }
  async function stop(id:string){const j=jobs.get(id);if(!j){const s=load(id);if(s.status!=='running'&&s.status!=='waiting')return;await endTrees(list,s.agents);s.status='stopped';s.reason='사용자가 정지했습니다.';save(id,s);return;}
    j.stopped=true;const ended=end(j).then(()=>j.askAbort?.abort());j.abort.abort();await ended;await j.done;
  }
  async function order(id:string,role:string,text:string,sent?:()=>void){
    const j=jobs.get(id);if(!j||j.stopped||!j.state.agents.some(a=>a.role===role)||!text.trim())return {delivered:false};
    // exec and a closed stream-json stdin cannot acknowledge input mid-turn. Queue it honestly.
    const orders=j.orders.get(role)??[];orders.push({text,sent});j.orders.set(role,orders);if(j.coordinator&&role!==j.coordinator)j.coordinatorOrders.push(text);return {delivered:false};
  }
  let recovery:Promise<void>=Promise.resolve();
  function recover(){recovery=recovery.then(async()=>{
    if(!existsSync(dir))return;const states:HostState[]=[];
    for(const entry of await readdir(dir)){if(!/^[a-zA-Z0-9_-]+\.json$/.test(entry))continue;try{const s:HostState=JSON.parse(await readFile(join(dir,entry),'utf8'));if(s.host&&s.status==='running'&&Array.isArray(s.agents)&&s.agents.some(m=>Number.isSafeInteger(m.pid)&&typeof m.start==='string'))states.push(s);}catch{}}
    if(!states.length)return;const snapshot=await processes(list);
    await endTrees(list,states.filter(s=>!s.owner||snapshot.get(s.owner.pid)?.start!==s.owner.start).flatMap(s=>s.agents),snapshot);
  }).catch(()=>{/* Recovery cannot make startup fail; run/stop recheck ownership before acting. */});}
  recover();
  function command(id:string,role:string,value:CliCommand,update:CommandQueued['update']){
    const j=jobs.get(id),member=j?.state.agents.find(m=>m.role===role);
    if(!j||j.stopped||j.state.status!=='running'||!['assign','members'].includes(j.state.phase)||role===j.coordinator||member?.cli!=='claude')return {delivered:false as const,reason:'지금 이 팀원에게 명령어를 실행할 수 없습니다.'};
    if(!value||!commandName.test(value.name)||typeof value.args!=='string'||value.args.length>1000||/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value.args))return {delivered:false as const,reason:'명령어 이름과 한 줄 인자를 확인하세요.'};
    j.commands.push({role,command:{...value},update});return {delivered:false as const,reason:'다음 차례에 전달합니다.'};
  }
  return {run,status,stop,order,command,commands:async(id:string,folder?:string):Promise<CliCommandInfo[]>=>{const cwd=folder??folders.get(id);if(!cwd)throw Error('작업 폴더를 연결한 뒤 명령어를 확인하세요.');return readCommands(cwd);},recover,async changes(id:string){const folder=folders.get(id)??(typeof deps.folder==='string'?deps.folder:undefined);if(!folder)throw Error('작업 폴더를 연결한 뒤 변경을 확인하세요.');return diff(folder);}};
}
