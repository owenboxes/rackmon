import {spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import type {processList} from './host-runner.js';
import {storedProject,projectFields,ProjectError,type StoredProject} from './project-store.js';
import type {ProjectPatch} from '../shared/app-api.js';
import {watchFile,unwatchFile,openSync,readSync,closeSync,fstatSync,constants} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {access,realpath,stat,readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {join,isAbsolute,dirname,resolve,basename,posix,win32} from 'node:path';
import {searchFolders,withToolPath} from './platform.js';
import {homedir,tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {defaultDesks,defaultDeskPosition,isPersonalDesk,validateDesks,recoverWorkplace,normalizeProjectRoot,planProjectMigration,type Project,type Desk,type ProviderId,type RuntimeSnapshot as WorkplaceSnapshot,type ManagedTerminal as WorkplaceTerminal,type LaunchSettings} from '../shared/workplace.js';
import type {DeskChatPrepareInput,DeskChatPrepareExpected,DeskChatPrepareResponse} from '../shared/workplace.js';
import {loadPolicy,resolve as resolveModelSettings,toArgs,validatePolicy,WORK_TYPES,type ModelPolicy} from '../shared/model-settings.mjs';
import {ApprovalBroker} from './approval.js';
import {createApprovalSettings,existingClaudeStatusLine} from './approval-settings.js';
import {ActivityChannel,type AgyQuotaWindow,type ClaudeLimitsEvent} from './activity.js';
import {existingNotify,createNotifyProgram} from './notify-settings.js';
import {existingAgyStatusLine,createAgyStatusLine} from './agy-statusline-settings.js';
import {partyLayout,type CreationInput} from './creation.js';
import {HeaderChat,type ChatSpawn} from './header-chat.js';
import {HeaderConversations} from './header-conversations.js';
import {ConversationStoreError,type RenameOptions,type ConversationEdit,type ConversationCheck} from './conversation-store.js';
import {isConversationUUID,conversationLinked,type Conversation} from '../shared/conversations.js';
import {AgyDeskTurn,CodexDeskTurn} from './desk-turn.js';
import {CHAT_ARGS,CHAT_RULE} from './top-agent.js';
import {HeaderRotation} from './header-rotation.js';
import {UsageLimits,type UsageLimitsSpawn} from './usage-limits.js';
import {findAgent,type AcpProgram} from './agents.js';
import {Onboarding,type AuthSpawn} from './onboarding.js';
import {TokenTotals} from './token-totals.js';
import {errorClass,type ErrorLog} from './crash-log.js';
import {ClaudeTokenRecords,CodexTokenRecords,claudeTokenRoot,codexTokenRoot,isSessionRecordId} from './pty-token-records.js';
import {CodexTitle,codexSession} from './codex-title.js';

export interface PtyHandle {pid?:number;write(data:string):void;resize(cols:number,rows:number):void;kill():void;onData(fn:(data:string)=>void):{dispose():void};onExit(fn:(event:{exitCode:number})=>void):{dispose():void} }
export interface Provider {id:ProviderId;name:string;file:string|null;args:string[]}
// Pending requests retain their identity; only the oldest settled keys expire.
class RecentRequests<T extends {result:Promise<unknown>}> extends Map<string,T>{
  private settled=new WeakSet<Promise<unknown>>();
  private prune(){let recent=0;for(const [key,value] of [...this].reverse())if(this.settled.has(value.result)&&++recent>100)this.delete(key);}
  override set(key:string,value:T){super.set(key,value);void value.result.then(()=>{this.settled.add(value.result);this.prune();},()=>{this.settled.add(value.result);this.prune();});this.prune();return this;}
}
export function idleChatSeat(rows:readonly {id:string;deskId:number;kind?:string;state:string;activity?:string;activityAt?:string;createdAt:string}[],excluded:readonly number[]=[]){
  return rows.filter(row=>row.kind==='chat'&&row.state==='running'&&row.activity==='idle'&&!excluded.includes(row.deskId)).sort((a,b)=>Date.parse(a.activityAt??a.createdAt)-Date.parse(b.activityAt??b.createdAt))[0]?.id;
}
export function hasFullAccess(args:readonly string[]):boolean{return args.includes('--dangerously-bypass-approvals-and-sandbox')||args.includes('--dangerously-skip-permissions');}
/** A CLI or terminal this app started, as far as ending it goes. unheld: Node holds nothing on its process (a pseudo
 *  terminal), so its number may have passed to another program and is checked against the process list. */
export type Started={pid?:number;exitCode?:number|null;signalCode?:NodeJS.Signals|null;unheld?:boolean;kill():unknown};
// A stop does not wait long on a busy PC, and the desktop app gives up on quitting after 15 seconds.
const stopLimit=5000;
/** The command endTrees runs on Windows. It follows the children of a running process, and passes over an older
 *  process left with the same parent number. */
function taskkillTree(pid:number){
  const done=spawnSync(join(process.env.SystemRoot??'C:\\Windows','System32','taskkill.exe'),['/PID',String(pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:stopLimit});
  if(done.status!==0)throw Error('프로세스 트리를 끄지 못했습니다.');
}
/** A pseudo terminal on Windows. Its console closes only while its first process still runs, and that one may leave as
 *  soon as a child of it is ended. So everything it started is noted, it is killed as before, and then the rest is
 *  ended. */
async function endUnheld(child:Started,list?:typeof processList){
  const host=await import('./host-runner.js'),read=list??host.processList,capped=()=>read(stopLimit);
  let rows:Awaited<ReturnType<typeof capped>>;
  try{rows=await capped();}catch{child.kill();throw Error('프로세스 목록을 읽지 못해 첫 프로세스만 껐습니다.');}
  if(child.exitCode!=null)throw Error('목록을 읽는 사이에 먼저 끝나, 남긴 프로세스를 찾지 못했습니다.');
  const root=rows.find(p=>p.pid===child.pid);
  if(root?.parent!==process.pid)throw Error('이 앱이 띄운 프로세스가 아니어서 끄지 않았습니다.');
  // All of them now: once the middle ones are gone a grandchild no longer shows who started it.
  const started=new Map([[root.pid,root]]);
  for(let found=true;found;){found=false;for(const p of rows)if(!started.has(p.pid)&&Number(p.start)>=Number(started.get(p.parent)?.start??Infinity)){started.set(p.pid,p);found=true;}}
  started.delete(root.pid);
  child.kill();
  // endTrees reads the list again, so one that the closing console took is left alone with whatever has its number now.
  await host.endTrees(capped,[...started.values()],undefined,[],{platform:'win32'});
}
type Ways={platform?:NodeJS.Platform;end?:(pty:{pid?:number;kill():void})=>Promise<void>;tree?:(pid:number)=>void;list?:typeof processList};
/** A kill reaches only the first process, so its tree is ended with it. One that never started, or has gone and may
 *  have left its number to another program, is only killed. */
export async function endStarted(child:Started,{platform=process.platform,end,tree=taskkillTree,list}:Ways={}):Promise<void>{
  const kill=()=>{child.kill();};
  if(child.pid===undefined||child.exitCode!=null||child.signalCode!=null){kill();return;}
  if(platform==='win32'){
    if(child.unheld)return endUnheld(child,list);
    // Synchronous: no exit is handled meanwhile, so Node still holds the process and its number is still ours.
    try{tree(child.pid);}finally{kill();}
    return;
  }
  try{await (end??(await import('./host-runner.js')).endTerminal)({pid:child.pid,kill});}
  catch(error){kill();throw error;}
}
export interface RuntimeOptions {rotationFile?:string;defaultCwd?:string;layoutFile?:string;layoutStore?:'app-data'|'project';modelSettingsFile?:string;providers?:Provider[];hookScript?:string;agySettingsFile?:string;claudeSettingsFile?:string;spawn?:(file:string,args:string[],options:any)=>PtyHandle;chatSpawn?:ChatSpawn;
  usageLimits?:{spawn?:UsageLimitsSpawn;now?:()=>number;copilot?:AcpProgram|null};
  onboarding?:{gate?:boolean;spawn?:AuthSpawn;connectTimeoutMs?:number;maxLifetimeMs?:number};
  errorLog?:ErrorLog;
  /** Ends what a chat or a sign-in started, in place of the choice by platform. */
  endTree?:(child:Started)=>Promise<void>;
}
const ownIdentityKeys=/^(?:CODEX_THREAD_ID|CODEX_SESSION_ID|CLAUDECODE|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_ENTRYPOINT|CLAUDE_PID|CLAUDE_CODE_PARENT_SESSION_ID|CLAUDE_CODE_CHILD_SESSION|GEMINI_SESSION_ID|GEMINI_CLI|REASON_NETWORK_AGENT|REASON_NETWORK_SESSION|REASON_AGENT|REASON_SESSION|COPILOT_AGENT_SESSION_ID|CURSOR_AGENT)$/i;
export function childEnvironment(parent:NodeJS.ProcessEnv=process.env,platform:NodeJS.Platform=process.platform):Record<string,string>{
  const env=Object.fromEntries(Object.entries(parent).filter(([key,value])=>typeof value==='string'&&!ownIdentityKeys.test(key)&&!key.startsWith('AGENT_WORLD_HOOK_')&&!key.startsWith('AGENT_WORLD_EVENT_'))) as Record<string,string>;
  // A CLI that is a Node script finds node, and an agent finds git, in the install folders of macOS.
  if(platform==='darwin'&&env.PATH!==undefined)env.PATH=withToolPath(env.PATH,platform,env.HOME??homedir());
  return env;
}
async function exists(file:string){try{return(await stat(file)).isFile();}catch{return false;}}
async function projectRootKey(cwd:string|undefined){
  if(!cwd)return null;
  try{return normalizeProjectRoot(await realpath(cwd));}catch{return normalizeProjectRoot(cwd);}
}
/** macOS takes a name in any case, composed or decomposed, for one folder, which only its number on the disk tells.
 *  Elsewhere the comparison of the names stays as it was. */
export async function sameFolder(first:string,second:string,platform:NodeJS.Platform=process.platform,
  info:(path:string)=>Promise<{dev:bigint;ino:bigint}>=path=>stat(path,{bigint:true})){
  if(platform!=='darwin')return false;
  try{const [a,b]=await Promise.all([info(first),info(second)]);return a.dev===b.dev&&a.ino===b.ino;}catch{return false;}
}
/** Where each CLI may be, the first one first. */
export function providerCandidates(platform:NodeJS.Platform,env:NodeJS.ProcessEnv,home:string,arch:string):Record<ProviderId,string[]>{
  const win=platform==='win32',{join}=win?win32:posix;
  const codexCandidates:string[]=[];
  if(win){
    const root=join(home,'AppData','Roaming','npm','node_modules','@openai','codex');
    codexCandidates.push(join(root,'node_modules','@openai',`codex-win32-${arch==='arm64'?'arm64':'x64'}`,'vendor',`${arch==='arm64'?'aarch64':'x86_64'}-pc-windows-msvc`,'bin','codex.exe'));
  }
  const candidates:Record<ProviderId,string[]>={codex:codexCandidates,'claude-code':[join(home,'.local','bin',win?'claude.exe':'claude')],antigravity:platform==='darwin'?[]:[join(home,'AppData','Local','agy','bin','agy.exe')]};
  for(const folder of searchFolders(env,platform,home))for(const [id,name] of [['codex','codex'],['claude-code','claude'],['antigravity','agy']] as const)candidates[id].push(join(folder,win?name+'.exe':name));
  return candidates;
}
export async function discoverProviders():Promise<Provider[]>{
  const require=createRequire(import.meta.url);
  const candidates=providerCandidates(process.platform,process.env,homedir(),process.arch);
  const providers:Provider[]=[];
  for(const [id,name] of [['codex','Codex'],['claude-code','Claude Code'],['antigravity','Antigravity']] as const){let file:string|null=null;for(const candidate of candidates[id])if(await exists(candidate)){file=await realpath(candidate);break;}providers.push({id,name,file,args:[id==='codex'?'--dangerously-bypass-approvals-and-sandbox':'--dangerously-skip-permissions']});}
  return providers;
}
type ManagedTerminal=WorkplaceTerminal&{limitsSupported?:boolean;limitsNote?:string};
type RuntimeSnapshot=Omit<WorkplaceSnapshot,'terminals'>&{terminals:ManagedTerminal[]};
type ClaudeLimits=Pick<ClaudeLimitsEvent,'fiveHour'|'weekly'>&{readAt:string;terminalId:string};
function claudeUsageWindow(window:ClaudeLimitsEvent['fiveHour']){
  if(!window)return null;
  const reset=new Date(window.resetsAt*1000);
  return Number.isFinite(reset.getTime())?{usedPercent:window.usedPercent,resetsAt:reset.toISOString()}:null;
}
function agyUsageWindow(window:AgyQuotaWindow|null,now:number){
  if(!window)return null;
  // An unused bucket has no reset yet. Expire the observation with the usage cache.
  const expires=window.remaining===1&&window.resetsAt===0?now+600000:window.resetsAt*1000;
  return {usedPercent:Math.round(10000-window.remaining*10000)/100,resetsAt:new Date(expires).toISOString()};
}
// AGY took 212–406 ms from Enter to busy on an idle PC, before HTTP delivery. Allow for load and transport.
const queuedTurnWaitMs=3000;
class TerminalSession {
 identity?:string;
 completed=false;
 draft=false;
 queued=0;
 revision=0;
 idleTimer?:NodeJS.Timeout;
 constructor(public expected?:string){}
 cancelWait(){clearTimeout(this.idleTimer);this.idleTimer=undefined;}
 input(data:string){
  // Only consume complete terminal replies. Never keep the user's text.
  const text=data.replace(/\x1b(?:\[(?:[IO]|\??\d+;\d+R|[?>][\d;]+c|0n|\?\d+u)|\](?:10|11|12);rgb:[\da-fA-F/]+(?:\x07|\x1b\\))/g,'');
  if(!text)return false;
  this.revision++;
  this.queued+=text.match(/\r/g)?.length??0;
  this.draft=!/\r\n?$/.test(text);
  return true;
 }
}
interface Entry {session?:TerminalSession;info:ManagedTerminal;pty:PtyHandle;output:string;events:EventEmitter;claudeSessionId?:string;codexTokenRoot?:string;deskChat?:HeaderChat|CodexDeskTurn|AgyDeskTurn;stoppingPty?:boolean;personalSessionId?:string;conversationId?:string;persistPersonal?:boolean;touchNeeded?:boolean}
export class ConversationTargetError extends Error {
  constructor(public readonly code:'TARGET_CHANGED'|'SESSION_RUNNING'){
    super(code==='TARGET_CHANGED'?'대화 대상이 바뀌었어요. 대화 목록을 다시 확인해 주세요.':'이 대화가 다른 곳에서 실행 중이에요.');this.name='ConversationTargetError';
  }
}

const prepareExpectedKeys=['provider','cwd','projectId','terminalId','runId'] as const;
export function parseDeskChatPrepareInput(value:unknown):DeskChatPrepareInput{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('책상 설정을 확인해 주세요.');
  const input=value as Record<string,unknown>,expected=input.expected;
  if(Object.keys(input).some(key=>!['deskId','provider','cwd','displayName','key','expected'].includes(key))||!Number.isInteger(input.deskId)||!['codex','claude-code','antigravity'].includes(input.provider as string)||typeof input.cwd!=='string'||!isAbsolute(input.cwd)||input.cwd.length>1024||input.cwd.includes('\0')||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$(?![\s\S])/.test(input.key)||Object.hasOwn(input,'displayName')&&(typeof input.displayName!=='string'||!input.displayName.trim()||input.displayName.trim().length>80))throw Error('책상 설정을 확인해 주세요.');
  if(!expected||typeof expected!=='object'||Array.isArray(expected)||Object.keys(expected).length!==5||prepareExpectedKeys.some(key=>!Object.hasOwn(expected,key)||((expected as Record<string,unknown>)[key]!==null&&typeof(expected as Record<string,unknown>)[key]!=='string')))throw Error('이전 책상 설정을 확인해 주세요.');
  return {...input,expected:{...expected}} as DeskChatPrepareInput;
}
export function deskChatPrepareTargetMatches(desk:Desk|undefined,runId:string|undefined,expected:DeskChatPrepareExpected):boolean{
  return !!desk&&(desk.provider??null)===expected.provider&&(desk.projectCwd??null)===expected.cwd&&(desk.projectId??null)===expected.projectId&&(desk.terminalId??null)===expected.terminalId&&(runId??null)===expected.runId;
}
export function deskChatPrepareBlockReason(state:{closed:boolean;creationBusy:boolean;layoutReadOnly:boolean;pending:boolean;occupied:boolean;header:boolean;projectId:boolean;projectRoot:boolean}):string|null{
  if(state.closed||state.creationBusy)return '종료 또는 생성 중이에요.';
  if(state.layoutReadOnly)return '책상 설정을 저장할 수 없어요.';
  if(state.header||state.projectId||state.projectRoot)return '개인 책상과 폴더를 선택해 주세요.';
  if(state.pending||state.occupied)return '이 책상은 사용 중이에요.';
  return null;
}
type Target={kind:'header';projectId:string|null;runId:string|null}|{kind:'desk';projectId:string|null};
type ConversationInput={target?:unknown;conversationId?:unknown;newConversation?:unknown};
const supplied=(input:object,key:string)=>Object.hasOwn(input,key)&&(input as Record<string,unknown>)[key]!==undefined;
function conversationTarget(value:unknown,kind:Target['kind'],start=false):Target{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('대화 대상을 확인해 주세요.');
  const row=value as Record<string,unknown>,keys=kind==='header'?['kind','projectId','runId']:['kind','projectId'];
  const id=(value:unknown,max:number,nullable:boolean)=>nullable&&value===null||typeof value==='string'&&value.length>=1&&value.length<=max;
  if(Object.keys(row).length!==keys.length||keys.some(key=>!Object.hasOwn(row,key))||row.kind!==kind||!id(row.projectId,200,true)||kind==='header'&&!id(row.runId,100,start))throw Error('대화 대상을 확인해 주세요.');
  return kind==='header'?{kind,projectId:row.projectId as string|null,runId:row.runId as string|null}:{kind,projectId:row.projectId as string|null};
}
function startIntent(input:ConversationInput&{resume?:boolean},kind:Target['kind']){
  const targeted=supplied(input,'target'),saved=supplied(input,'conversationId'),fresh=supplied(input,'newConversation');
  if(fresh&&input.newConversation!==true||!targeted&&(fresh||kind==='header'&&saved)||saved&&(kind==='header'||targeted)&&!isConversationUUID(input.conversationId))throw Error('대화 시작 요청을 확인해 주세요.');
  if(targeted){conversationTarget(input.target,kind,true);if(Number(saved)+Number(fresh)+Number(kind==='header'&&input.resume===true)!==1)throw Error('이어갈 대화 또는 새 대화를 하나만 선택해 주세요.');}
}
function launchFields(input:ConversationInput,kind:Target['kind']):unknown[]{
  if(!supplied(input,'target')&&!supplied(input,'newConversation')&&!(kind==='header'&&supplied(input,'conversationId')))return [];
  const target=supplied(input,'target')?conversationTarget(input.target,kind,true):undefined;
  return [[target?target.kind==='header'?[target.kind,target.projectId,target.runId]:[target.kind,target.projectId]:null,
    supplied(input,'conversationId')?(input.conversationId as string).toLowerCase():null,supplied(input,'newConversation')?true:null]];
}
function sameConversation(a:Conversation,b:Conversation){
  return a.id===b.id&&a.kind===b.kind&&a.projectId===b.projectId&&a.deskId===b.deskId&&a.provider===b.provider&&a.cwd===b.cwd&&a.sessions.at(-1)?.provider===b.sessions.at(-1)?.provider&&a.sessions.at(-1)?.id===b.sessions.at(-1)?.id;
}
// Authentication output has no entry, desk, usage, hook or persistent log path.
class AuthTerminal {
  private output=Buffer.alloc(0);
  private attached=false;
  private ended=false;
  private stopping=false;
  private receive?: (data:string)=>void;
  private exited?: ()=>void;
  private readonly connectTimer:ReturnType<typeof setTimeout>;
  private readonly lifetimeTimer:ReturnType<typeof setTimeout>;
  private readonly subscriptions:{dispose():void}[]=[];
  constructor(private pty:PtyHandle,private onEnd:()=>void,connectTimeoutMs=30000,maxLifetimeMs=600000,private end?:(child:Started)=>void){
    this.connectTimer=setTimeout(()=>this.stop(),connectTimeoutMs);
    this.lifetimeTimer=setTimeout(()=>this.stop(),maxLifetimeMs);
    this.subscriptions.push(pty.onData(data=>{
      if(this.ended||this.stopping)return;
      const safe=redactTerminal(data);
      if(this.attached)this.receive?.(safe);
      else{
        let output=Buffer.concat([this.output,Buffer.from(safe)]).subarray(-65536);
        while(output.length&&(output[0]&0xc0)===0x80)output=output.subarray(1);
        this.output=Buffer.from(output);
      }
    }),pty.onExit(()=>this.finish()));
  }
  private finish(){
    if(this.ended)return;
    this.ended=true;this.output=Buffer.alloc(0);clearTimeout(this.connectTimer);clearTimeout(this.lifetimeTimer);
    for(const subscription of this.subscriptions)subscription.dispose();
    this.onEnd();const exited=this.exited;this.receive=undefined;this.exited=undefined;exited?.();
  }
  stop(){
    if(this.ended||this.stopping)return;
    this.stopping=true;this.output=Buffer.alloc(0);clearTimeout(this.connectTimer);clearTimeout(this.lifetimeTimer);
    try{
      // A pseudo terminal tells of its end late, and Node holds nothing on its process.
      if(this.end){const terminal=this;this.end({pid:this.pty.pid,unheld:true,get exitCode(){return terminal.ended?0:null;},kill:()=>terminal.pty.kill()});}
      else this.pty.kill();
    }catch{/* Keep ownership until the process exits. */}
  }
  claim(){
    if(this.attached||this.ended||this.stopping)return null;
    this.attached=true;
    return{
      open:(receive:(data:string)=>void,exited:()=>void)=>{
        if(this.ended){exited();return;}
        clearTimeout(this.connectTimer);
        this.receive=receive;this.exited=exited;
        const output=this.output;this.output=Buffer.alloc(0);
        if(output.length)receive(output.toString('utf8'));
      },
      input:(data:string)=>{
        if(this.ended||this.stopping||typeof data!=='string'||Buffer.byteLength(data)>8192)throw Error('터미널 요청을 처리할 수 없어요.');
        this.pty.write(data);
      },
      resize:(cols:number,rows:number)=>{
        if(this.ended||this.stopping||!Number.isInteger(cols)||!Number.isInteger(rows)||cols<20||cols>300||rows<5||rows>150)throw Error('터미널 요청을 처리할 수 없어요.');
        this.pty.resize(cols,rows);
      },
      close:()=>this.stop(),
    };
  }
}
export class RuntimeManager {
  readonly events=new EventEmitter();
  readonly approvals=new ApprovalBroker(()=>this.changed());
  private limits!:UsageLimits;
  private readonly tokens=new TokenTotals();
  private readonly isRunning=(id:string)=>!this.closed&&this.entries.get(id)?.info.state==='running';
  private readonly codexTokens=new CodexTokenRecords(this.tokens,this.isRunning);
  private readonly codexThreads=new Map<string,Set<string>>();
  private readonly claudeTokens=new ClaudeTokenRecords(this.tokens,this.isRunning);
  private ptyTokensRead?:Promise<void>;
  private latestClaudeLimits:ClaudeLimits|null=null;
  claudeLimits(){return structuredClone(this.latestClaudeLimits);}
  async usageLimits(refresh:boolean){
    if(refresh)await this.limits.refresh();
    return this.limits.snapshot();
  }
  tokenTotals(){return this.tokens.snapshot();}
  refreshPtyTokens(){
    return this.ptyTokensRead??=Promise.all([this.codexTokens.refresh(),this.claudeTokens.refresh()])
      .then(()=>{}).finally(()=>{this.ptyTokensRead=undefined;});
  }
  ptyCodexTokensUnavailable(){return this.codexTokens.unavailable;}
  ptyClaudeTokensUnavailable(){return this.claudeTokens.unavailable;}
  readonly activity=new ActivityChannel((id,event)=>{
    const entry=this.entries.get(id);
    if(event.type==='claude-limits'){
      if(!entry||entry.info.state!=='running'||entry.info.provider!=='claude-code'||entry.info.kind==='chat'||!entry.info.limitsSupported)throw Error('Claude 세션을 확인할 수 없어요.');
      if(event.sessionId!==entry.claudeSessionId){
        this.claudeTokens.markUnavailable(id);
        throw Error('Claude 세션을 확인할 수 없어요.');
      }
      const now=this.options.usageLimits?.now?.()??Date.now();
      this.latestClaudeLimits=structuredClone({fiveHour:event.fiveHour,weekly:event.weekly,readAt:new Date(now).toISOString(),terminalId:id});
      this.limits.record('claude',{fivehour:claudeUsageWindow(event.fiveHour),weekly:claudeUsageWindow(event.weekly)},now);
      return;
    }
    if(!entry||entry.info.state!=='running'||entry.info.kind==='chat')return;
    if(event.type==='agy-state'&&event.quota&&entry.info.provider==='antigravity'&&entry.info.statusSupported){
      const {gemini5h,geminiWeekly,thirdParty5h,thirdPartyWeekly}=event.quota;
      const now=this.options.usageLimits?.now?.()??Date.now();
      this.limits.record('agy-gemini',{fivehour:agyUsageWindow(gemini5h,now),weekly:agyUsageWindow(geminiWeekly,now)},now);
      this.limits.record('agy-3p',{fivehour:agyUsageWindow(thirdParty5h,now),weekly:agyUsageWindow(thirdPartyWeekly,now)},now);
    }
    if(event.type==='agent-turn-complete'){
      entry.info.turnCompletedAt=new Date().toISOString();
      if(entry.info.provider==='codex'&&entry.info.notifySupported){
        this.codexTokens.register(id,entry.codexTokenRoot,event.threadId);
        if(this.isRunning(id)&&typeof event.threadId==='string'&&isSessionRecordId(event.threadId)){
          const threads=this.codexThreads.get(id)??new Set<string>();
          threads.delete(event.threadId);
          threads.add(event.threadId);
          if(threads.size>32)threads.delete(threads.values().next().value!);
          this.codexThreads.set(id,threads);
        }
      }
    }else{
      if((event.type==='Stop'||event.type==='UserPromptSubmit')&&entry.info.provider!=='claude-code')return;
      if(event.type==='agy-state'&&entry.info.provider!=='antigravity')return;
      const state=event.type==='agy-state'?event.state:event.type==='UserPromptSubmit'?'busy':'idle';
      if(event.type==='agy-state'){
        if(entry.info.statusSupported)this.sessionState(entry,event.conversationId?.toLowerCase(),event.state);
        return;
      }
      entry.info.activity=state;entry.info.activityAt=new Date().toISOString();
      if(event.type==='Stop'&&this.pendingModels.delete(id)){
        const policy=this.currentPolicy();
        if(policy)this.terminalModel(entry,policy);
      }
    }
    this.changed();
  });
  private hookUrl='';private hookCleanup=new Map<string,()=>Promise<void>>();private cleanups:Promise<void>[]=[];
  configureHookUrl(url:string){const parsed=new URL(url);if(parsed.protocol!=='http:'||parsed.hostname!=='127.0.0.1')throw Error('Invalid hook origin');this.hookUrl=new URL('/api/hooks/claude',url).href;}
  async cleanup(){if(this.closed)await Promise.allSettled([...this.launches.values(),...this.creations.values(),...this.preparations.values()].map(v=>v.result));await Promise.allSettled(this.cleanups);await this.headerConversations?.cleanup();}
  private projects:(Project&Partial<StoredProject>)[]=[];
  private desks:Desk[]=defaultDesks();private entries=new Map<string,Entry>();private providers:Provider[]=[];
  private launches=new RecentRequests<{hash:string;result:Promise<ManagedTerminal>}>();private pendingDesks=new Set<number>();
  private preparations=new RecentRequests<{hash:string;result:Promise<DeskChatPrepareResponse>}>();
  private pendingSessions=new Set<string>();
  private chats=new Map<string,HeaderChat>();
  private deskChatRunIds=new Map<number,string>();
  private pendingDecisions?:(projectId:string|null)=>Promise<boolean>;
  setPendingDecisions(fn:(projectId:string|null)=>Promise<boolean>){this.pendingDecisions=fn;}
  readonly rotation:HeaderRotation;
  private rotations=new Map<string,HeaderRotation>();
  private rotationFile:string|undefined;
  rotationFor(projectId?:string|null):HeaderRotation{
    if(projectId==null)return this.rotation;
    if(typeof projectId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$(?![\s\S])/i.test(projectId)||!this.projects.some(p=>p.id===projectId))throw Error('프로젝트를 확인해 주세요.');
    let rotation=this.rotations.get(projectId);
    if(!rotation){rotation=new HeaderRotation({file:this.rotationFile?join(dirname(this.rotationFile),'projects',projectId,'header-rotation.json'):undefined});this.rotations.set(projectId,rotation);}
    return rotation;
  }
  chat(deskId:number){const desk=this.desks.find(d=>d.id===deskId);const chat=desk?.terminalId?this.chats.get(desk.terminalId):undefined;if(!chat)throw Error('책상의 대화를 찾을 수 없어요.');return chat;}
  notifyHeaderChat(text:string,projectId?:string|null){
    const desk=this.desks.find(d=>d.header&&d.provider==='claude-code'&&(projectId===undefined||(d.projectId??null)===projectId));
    if(desk?.terminalId)this.chats.get(desk.terminalId)?.notice(text);
  }
  private checkTarget(deskId:number,value:unknown,kind:Target['kind'],start=false,runId?:unknown){
    if(value===undefined)return;
    const target=conversationTarget(value,kind,start),desk=this.desks.find(d=>d.id===deskId);
    if(kind==='desk'&&(typeof runId!=='string'||runId.length<1||runId.length>100))throw Error('대화 대상을 확인해 주세요.');
    if(!desk||(desk.projectId??null)!==target.projectId||(target.kind==='header'?
      !desk.header||desk.provider!=='claude-code'||(desk.terminalId??null)!==target.runId:
      !!desk.header||this.deskChatRunIds.get(deskId)!==runId))throw new ConversationTargetError('TARGET_CHANGED');
  }
  private touchSession(provider:ProviderId,sessionId:string){try{this.headerConversations?.touch(provider,sessionId);}catch{}}
  sendChat(input:{deskId:number;text:string;key:string;target?:unknown}){
    if(input&&supplied(input,'target'))this.checkTarget(input.deskId,input.target,'header');
    const chat=this.chat(input?.deskId);
    const sessionId=this.desks.find(d=>d.id===input.deskId)?.claudeSessionId;
    this.refreshChatModel(chat);chat.send(input.text,input.key);
    if(sessionId)this.touchSession('claude-code',sessionId);return{ok:true};
  }
  stopChat(deskId:number,target?:unknown){this.checkTarget(deskId,target,'header');const chat=this.chat(deskId);chat.stop();return{ok:true};}
  startChat(input:{deskId:number;resume?:boolean;key:string;workType?:unknown;taskKey?:unknown}&ConversationInput):Promise<ManagedTerminal>{
    if(this.closed||this.creationBusy)return Promise.reject(Error('앱이 종료 또는 생성 중이에요.'));
    if(!input||!Number.isInteger(input.deskId)||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key)||input.resume!==undefined&&typeof input.resume!=='boolean')return Promise.reject(Error('책상과 중복 방지 키를 확인해 주세요.'));
    try{startIntent(input,'header');}catch(error){return Promise.reject(error);}
    const workType=WORK_TYPES.find(type=>type===input.workType)??'unknown';
    const taskKey=typeof input.taskKey==='string'&&/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$(?![\s\S])/.test(input.taskKey)?input.taskKey:undefined;
    const context=this.modelSettings?[workType,taskKey]:[];
    const hash=createHash('sha256').update(JSON.stringify(['chat',input.deskId,input.resume===true,...context,...launchFields(input,'header')])).digest('hex'),previous=this.launches.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('이미 사용한 실행 키예요.'));
    try{this.checkTarget(input.deskId,input.target,'header',true);}catch(error){return Promise.reject(error);}
    const desk=this.desks.find(d=>d.id===input.deskId);
    if(!desk?.header||desk.provider!=='claude-code')return Promise.reject(Error('헤더 Claude 책상만 대화할 수 있어요.'));
    if(!desk.projectCwd)return Promise.reject(Error(supplied(input,'conversationId')?'이 대화의 작업 폴더가 달라졌어요.':'헤더 Claude 책상만 대화할 수 있어요.'));
    if(input.resume&&(!desk.claudeSessionId||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(desk.claudeSessionId)))return Promise.reject(Error('올바른 이전 대화 ID가 필요해요.'));
    let conversation:Conversation|undefined;
    try{
      if(supplied(input,'conversationId'))conversation=this.savedHeaderConversation((input.conversationId as string).toLowerCase(),desk);
      const sessionId=conversation?.sessions.at(-1)?.id??(input.resume?desk.claudeSessionId:undefined);
      if(sessionId)this.assertSessionAvailable('claude-code',sessionId);
    }catch(error){return Promise.reject(error);}
    if([...this.entries.values()].some(e=>e.info.deskId===desk.id&&e.info.state==='running'&&e.info.kind!=='chat'))return Promise.reject(Error('헤더의 기존 CLI를 먼저 종료한 뒤 대화를 열어 주세요.'));
    if(this.pendingDesks.has(desk.id)||[...this.entries.values()].some(e=>e.info.deskId===desk.id&&e.info.state==='running')||[...this.entries.values()].filter(e=>e.info.state==='running').length+this.pendingDesks.size>=12)return Promise.reject(Error('이 책상은 이미 실행 중이거나 동시에 실행할 수 있는 12개를 넘었어요.'));
    this.pendingDesks.add(desk.id);
    const result=this.start({provider:'claude-code',cwd:desk.projectCwd,deskId:desk.id,displayName:desk.displayName,resumeSessionId:conversation?.sessions.at(-1)?.id??(input.resume?desk.claudeSessionId:undefined),conversation,target:supplied(input,'target')?{...desk}:undefined,chat:'header',workType,taskKey}).finally(()=>this.pendingDesks.delete(desk.id));
    this.launches.set(input.key,{hash,result});return result;
  }
  private deskChatTarget(deskId:number,runId:unknown){
    if(this.closed)throw Error('앱이 종료 중이에요.');
    const desk=this.desks.find(d=>d.id===deskId);
    if(!desk?.provider||!desk.projectCwd||desk.header)throw Error('개인 책상을 확인해 주세요.');
    if(desk.provider!=='claude-code'&&desk.provider!=='codex'&&desk.provider!=='antigravity')throw Error('이 CLI의 개인 책상 대화는 아직 지원하지 않아요.');
    if(typeof runId!=='string'||this.deskChatRunIds.get(deskId)!==runId)throw Error('책상의 현재 실행 ID를 확인해 주세요.');
    return {...desk,provider:desk.provider,projectCwd:desk.projectCwd};
  }
  private activeDeskChat(deskId:number,runId:unknown){
    const desk=this.deskChatTarget(deskId,runId);
    const entry=desk.terminalId?this.entries.get(desk.terminalId):undefined;
    if(!entry?.deskChat||entry.info.state!=='running'||entry.deskChat.exitedState)throw Error('실행 중인 개인 대화가 없어요.');
    return entry.deskChat;
  }
  sendDeskChat(input:{deskId:number;runId:unknown;text:string;key:string;target?:unknown}){
    if(input&&supplied(input,'target'))this.checkTarget(input.deskId,input.target,'desk',false,input.runId);
    const chat=this.activeDeskChat(input.deskId,input.runId),desk=this.desks.find(d=>d.id===input.deskId),entry=desk?.terminalId?this.entries.get(desk.terminalId):undefined;
    this.refreshChatModel(chat);chat.send(input.text,input.key);
    if(entry?.persistPersonal){if(entry.personalSessionId)this.touchSession(entry.info.provider,entry.personalSessionId);else entry.touchNeeded=true;}
    return{ok:true};
  }
  stopDeskChat(deskId:number,runId:unknown,target?:unknown){this.checkTarget(deskId,target,'desk',false,runId);this.activeDeskChat(deskId,runId).stop();return{ok:true};}
  async startDeskChat(input:{deskId:number;runId:string;key:string}&ConversationInput):Promise<ManagedTerminal>{
    if(this.creationBusy)throw Error('앱이 생성 중이에요.');
    const targeted=supplied(input,'target');
    let desk=targeted?undefined:this.deskChatTarget(input.deskId,input.runId);
    startIntent(input,'desk');
    if(targeted&&(typeof input.runId!=='string'||input.runId.length<1||input.runId.length>100))throw Error('대화 대상을 확인해 주세요.');
    if(typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key))throw Error('중복 방지 키를 확인해 주세요.');
    if(input.conversationId!==undefined&&!isConversationUUID(input.conversationId))throw Error('올바른 저장된 대화 ID가 필요해요.');
    const conversationId=(input.conversationId as string|undefined)?.toLowerCase();
    const hash=createHash('sha256').update(JSON.stringify(['desk-chat',input.deskId,input.runId,...(conversationId?[conversationId]:[]),...launchFields(input,'desk')])).digest('hex');
    const previous=this.launches.get(input.key);
    if(previous){if(previous.hash!==hash)throw Error('이미 사용한 실행 키예요.');return previous.result;}
    if(targeted){this.checkTarget(input.deskId,input.target,'desk',true,input.runId);desk=this.deskChatTarget(input.deskId,input.runId);}
    if(!desk)throw Error('개인 책상을 확인해 주세요.');
    let conversation:Conversation|undefined,conversationError:unknown;
    try{if(conversationId)conversation=this.savedPersonalConversation(conversationId,desk);}catch(error){conversationError=error;}
    const sessionId=conversation?.sessions.at(-1)?.id;if(sessionId)this.assertSessionAvailable(desk.provider,sessionId);
    const entries=[...this.entries.values()],running=entries.filter(e=>e.info.state==='running');
    if(entries.some(e=>e.info.deskId===desk.id&&e.info.kind!=='chat'&&(e.info.state==='running'||e.stoppingPty)))throw Error('책상의 기존 CLI를 먼저 종료한 뒤 대화를 열어 주세요.');
    if(this.pendingDesks.has(desk.id)||running.some(e=>e.info.deskId===desk.id)||running.length+this.pendingDesks.size>=12)throw Error('이 책상은 이미 실행 중이거나 동시에 실행할 수 있는 12개를 넘었어요.');
    if(conversationError)throw conversationError;
    this.pendingDesks.add(desk.id);
    const result=this.start({provider:desk.provider,cwd:desk.projectCwd,deskId:desk.id,displayName:desk.displayName,chat:'desk',runId:input.runId,personalTarget:desk,target:targeted?desk:undefined,persistPersonal:isPersonalDesk(desk,this.projects),conversation,resumeSessionId:conversation?.sessions.at(-1)?.id}).finally(()=>this.pendingDesks.delete(desk.id));
    this.launches.set(input.key,{hash,result});return result;
  }
  private savedPersonalConversation(id:string,desk:Desk):Conversation{
    const row=this.headerConversations?.personal(id);
    if(!row||row.kind!=='personal'||row.deskId!==desk.id||row.provider!==desk.provider||desk.header||!isPersonalDesk(desk,this.projects)||!row.sessions.at(-1)?.id)throw Error('저장된 대화를 확인할 수 없어요.');
    return row;
  }
  savedConversations(){return this.headerConversations?.saved()??{revision:0,readOnly:true,conversations:[]};}
  private savedHeaderConversation(id:string,desk:Desk):Conversation{
    const row=this.headerConversations?.personal(id);
    if(!row||row.kind!=='header'||row.sessions.at(-1)?.provider!=='claude-code')throw Error('저장된 대화를 확인할 수 없어요.');
    const cwd=normalizeProjectRoot(row.cwd),folder=normalizeProjectRoot(desk.projectCwd);
    if(cwd===null||folder===null)throw Error('이 대화의 작업 폴더가 달라졌어요.');
    if(this.headerConversations?.headerId(desk)!==row.id)throw Error('저장된 대화를 확인할 수 없어요.');
    if(cwd!==folder)throw Error('이 대화의 작업 폴더가 달라졌어요.');
    return row;
  }
  renameConversation(id:string,customName:string|null,options:RenameOptions){
    return this.headerConversations?.rename(id,customName,options)??Promise.reject(new ConversationStoreError('READ_ONLY'));
  }
  async editConversation(id:string,edit:ConversationEdit,check:ConversationCheck):Promise<Conversation|undefined>{
    const writer=this.headerConversations;
    if(this.closed||!writer||writer.readOnly)throw new ConversationStoreError('READ_ONLY');
    const original=writer.conversation(id);
    if(!original)throw new ConversationStoreError('NOT_FOUND');
    const reserved=new Set<string>();
    const sessions=(row:Conversation)=>JSON.stringify(row.sessions.map(s=>[s.provider,s.id]));
    const validate:ConversationCheck=row=>{
      if(this.closed||writer.readOnly)throw new ConversationStoreError('READ_ONLY');
      if(edit.action==='rebind'&&(row.kind==='personal'?edit.deskId===undefined:edit.projectId===undefined))throw new ConversationStoreError('INVALID');
      check(row);
      if(sessions(row)!==sessions(original))throw new ConversationStoreError('CONVERSATION_CHANGED');
      if(edit.action==='rebind'){
        if(row.kind==='personal'){
          const desk=this.desks.find(d=>d.id===edit.deskId),cwd=normalizeProjectRoot(row.cwd);
          if(!desk||desk.header||!isPersonalDesk(desk,this.projects)||desk.provider!==row.provider||cwd===null||normalizeProjectRoot(desk.projectCwd)!==cwd||!row.sessions.length)throw new ConversationStoreError('NOT_LINKABLE');
        }else{
          if(!this.projects.some(p=>p.id===edit.projectId)||row.projectId!==null&&this.projects.some(p=>p.id===row.projectId)||!row.sessions.length||conversationLinked(row,this.desks,this.projects))throw new ConversationStoreError('NOT_LINKABLE');
          if(writer.projectHeaderId(edit.projectId!)!==undefined)throw new ConversationStoreError('HEADER_EXISTS');
        }
      }else if(edit.action==='session'){
        const index=row.sessions.findIndex(s=>s.provider===edit.session.provider&&s.id===edit.session.id);
        if(index===-1)throw new ConversationStoreError('CONVERSATION_CHANGED');
        if(index===row.sessions.length-1)throw new ConversationStoreError('CURRENT_SESSION');
      }
      if(this.creationBusy)throw new ConversationStoreError('CONVERSATION_BUSY');
      const targets=edit.action==='session'?[edit.session]:row.sessions;
      try{for(const s of targets)this.assertSessionAvailable(s.provider,s.id,reserved,true);}
      catch(error){if(error instanceof ConversationTargetError)throw new ConversationStoreError('CONVERSATION_BUSY');throw error;}
      if(edit.action!=='session'){
        const active=(entry:Entry)=>entry.info.state==='running'||entry.stoppingPty||entry.deskChat?.exitedState===false||this.chats.get(entry.info.id)?.exitedState===false;
        if([...this.entries.values()].some(e=>e.conversationId===row.id&&active(e)))throw new ConversationStoreError('CONVERSATION_BUSY');
        if(row.kind==='header')for(const desk of this.desks){
          if(!desk.header||(writer.headerId(desk)!==row.id&&!(edit.action==='rebind'&&desk.projectId===edit.projectId)))continue;
          if(this.pendingDesks.has(desk.id)||[...this.entries.values()].some(e=>e.info.deskId===desk.id&&active(e)))throw new ConversationStoreError('CONVERSATION_BUSY');
        }
      }
    };
    validate(original);
    // Reserve the entire checked set synchronously; never consume a desk/launch slot.
    for(const session of edit.action==='session'?[edit.session]:original.sessions){
      const key=session.provider+':'+session.id.toLowerCase();this.pendingSessions.add(key);reserved.add(key);
    }
    try{return await writer.edit(id,edit,validate);}
    finally{for(const key of reserved)this.pendingSessions.delete(key);}
  }
  private creations=new Map<string,{hash:string;result:Promise<{terminals:ManagedTerminal[]}>}>();
  private creationBusy=false;
  create(input:CreationInput){
    if(this.closed||!input||!['individual','project'].includes(input.kind)||typeof input.cwd!=='string'||!Array.isArray(input.members)||input.members.length<(input.kind==='project'?2:1)||input.members.length>(input.kind==='project'?4:1)||input.members.some(m=>!m||!['codex','claude-code','antigravity'].includes(m.provider)||m.displayName!==undefined&&(typeof m.displayName!=='string'||m.displayName.length>80))||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key))return Promise.reject(Error('생성할 에이전트와 폴더를 확인해 주세요.'));
    input={...input,cwd:input.cwd||this.defaultCwd};
    const hash=createHash('sha256').update(JSON.stringify([input.kind,input.cwd,input.members,input.deskId])).digest('hex'),previous=this.creations.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('같은 생성 키로 다른 에이전트를 만들 수 없어요.'));
    if(this.creationBusy||this.creations.size>=100||this.entries.size+input.members.length>100)return Promise.reject(Error('생성 요청을 처리 중이거나 기록 한도에 도달했어요.'));
    const vacant=(d:Desk)=>!this.pendingDesks.has(d.id)&&![...this.entries.values()].some(e=>e.info.deskId===d.id&&e.info.state==='running');
    const project=this.projects.find(p=>normalizeProjectRoot(input.cwd)===normalizeProjectRoot(p.rootCwd));
    const ordered=[...this.desks].sort((a,b)=>a.id-b.id);
    const candidates=project?[...ordered.filter(d=>d.projectId===project.id),...ordered.filter(d=>!d.projectId&&!d.projectCwd)]:ordered.filter(d=>!d.projectId);
    let seats=candidates.filter(vacant).slice(0,input.members.length);
    let replacement:Entry|undefined;
    if(input.kind==='individual'&&input.deskId===undefined&&seats.length===0){
      const excluded=this.desks.filter(d=>d.header||d.projectId||this.pendingDesks.has(d.id)).map(d=>d.id);
      const id=idleChatSeat([...this.entries.values()].filter(e=>e.deskChat&&e.deskChat.snapshot().state==='idle').map(e=>e.info),excluded);
      if(!id)return Promise.reject(new ProjectError('BUSY','모든 책상이 사용 중입니다. 대화가 끝난 뒤 다시 시도하세요.',409));
      replacement=this.entries.get(id)!;seats=[this.desks[replacement.info.deskId]];
    }
    if(input.kind==='individual'&&input.deskId!==undefined){const desk=this.desks.find(d=>d.id===input.deskId);if(!desk||!vacant(desk)||desk.projectId&&desk.projectId!==project?.id)return Promise.reject(Error('빈 책상을 선택해 주세요.'));seats=[desk];}
    if(seats.length!==input.members.length||[...this.entries.values()].filter(e=>e.info.state==='running').length-(replacement?1:0)+this.pendingDesks.size+seats.length>12)return Promise.reject(Error('빈 책상이 부족하거나 동시 실행12개를 넘어요.'));
    const before=structuredClone(this.desks);let layout=structuredClone(this.desks);
    if(project)for(const desk of layout)if(seats.some(seat=>seat.id===desk.id))Object.assign(desk,{projectId:project.id,projectCwd:project.rootCwd});
    try{if(input.kind==='project')layout=partyLayout(layout,seats.map(d=>d.id));}catch(error){return Promise.reject(error);}
    this.creationBusy=true;seats.forEach(d=>this.pendingDesks.add(d.id));
    const result=(async()=>{const created:ManagedTerminal[]=[];try{
      if(replacement)await this.stopIdleChat(replacement);
      this.desks=layout;await this.persist();for(let i=0;i<seats.length;i++)created.push(await this.start({provider:input.members[i].provider,cwd:project?.rootCwd??input.cwd,deskId:seats[i].id,displayName:input.members[i].displayName}));
      return{terminals:created};
    }catch(error){for(const t of created)this.stop(t.id);this.desks=before;await this.persist();throw error;}finally{this.creationBusy=false;seats.forEach(d=>this.pendingDesks.delete(d.id));this.changed();}})();
    this.creations.set(input.key,{hash,result});return result;
  }
  private persistQueue:Promise<void>=Promise.resolve();
  private layoutLoad:Promise<void>=Promise.resolve();
  private layoutReadOnly=false;
  private headerConversations?:HeaderConversations;
  private legacyHeaders:Desk[]=[];
  private initialization?:Promise<void>;
  private v1Original?:Buffer;
  private layoutNotice:RuntimeSnapshot['layoutNotice'];
  private closed=false;
  readonly defaultCwd:string;
  readonly modelSettings?:Readonly<{file:string;store:'app-data'|'project'}>;
  // A save can race the file watcher. Keep send synchronous and read only a bounded policy.
  private currentPolicy():ModelPolicy|undefined{
    if(!this.modelSettings)return;
    try{
      const file=openSync(this.modelSettings.file,constants.O_RDONLY|constants.O_NONBLOCK);
      try{
        const stat=fstatSync(file);
        if(!stat.isFile()||stat.size>16384)return;
        const data=Buffer.alloc(stat.size);
        if(readSync(file,data)!==data.length)return;
        const policy=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));
        if(validatePolicy(policy).ok)return policy;
      }finally{closeSync(file);}
    }catch{/* Keep the last validated selection on a missing or incomplete save. */}
  }
  private refreshChatModel(chat:HeaderChat|CodexDeskTurn|AgyDeskTurn){
    const policy=this.currentPolicy();
    if(policy)chat.updatePolicy(policy);
  }
  private readonly modelChanged=()=>{
    if(this.closed)return;
    const policy=this.currentPolicy();if(!policy)return;
    for(const entry of this.entries.values()){
      const {info}=entry;
      if(info.state!=='running')continue;
      const chat=entry.deskChat??this.chats.get(info.id);
      if(chat)chat.updatePolicy(policy);
      else this.terminalModel(entry,policy);
    }
  };
  private terminalNote(entry:Entry,message:string){
    const line='\r\n'+message+'\r\n';
    entry.output=(entry.output+line).slice(-65536);entry.events.emit('data',line);
  }
  private terminalModel(entry:Entry,policy:ModelPolicy){
    const {info}=entry;
    if(this.closed||info.state!=='running'||!info.launchSettings)return;
    const agent=info.provider==='claude-code'?'claude':info.provider;
    const next=resolveModelSettings({agent,policy});
    if(next.modelArg===info.launchSettings.modelArg&&next.effortArg===info.launchSettings.effortArg){entry.session?.cancelWait();this.pendingModels.delete(info.id);return;}
    if(entry.session){void this.switchSession(entry,entry.session);return;}
    const trusted=agent==='claude'&&entry.claudeSessionId&&info.approvalSupported;
    if(trusted&&info.activity==='idle'){this.resumeTerminal(entry);return;}
    const message=trusted&&info.activity==='busy'?'모델 변경 대기 중이에요. 응답이 끝난 뒤 같은 세션으로 다시 열어요.':
      agent==='claude'?'모델 설정이 바뀌었어요. 현재 대화를 종료한 뒤 이전 세션을 이어 열어 주세요.':
      '모델 설정이 바뀌었어요. 같은 세션으로 다시 열 수 있는지 확인할 수 없어 현재 터미널을 유지해요.';
    this.terminalNote(entry,message);
    if(trusted&&info.activity==='busy')this.pendingModels.add(info.id);
  }
  private pendingModels=new Set<string>();
  private waitForQueuedTurn(entry:Entry,session:TerminalSession){
    session.cancelWait();
    if(!session.queued||session.draft||entry.info.activity!=='idle'||!this.pendingModels.has(entry.info.id))return;
    // A slash command, empty line or paste can submit Enter without starting a turn.
    session.idleTimer=setTimeout(()=>{
      session.idleTimer=undefined;
      if(this.closed||entry.info.state!=='running'||!this.pendingModels.has(entry.info.id))return;
      session.queued=0;
      const policy=this.currentPolicy();if(policy)this.terminalModel(entry,policy);
    },queuedTurnWaitMs);
    session.idleTimer.unref?.();
  }
  private sessionState(entry:Entry,identity:string|undefined,state:'idle'|'busy'|'unknown'){
    const {session,info}=entry;
    if(!session||this.closed||entry.stoppingPty||info.state!=='running')return;
    if(session.identity===identity&&info.activity===state)return;
    session.cancelWait();
    session.revision++;
    if(session.identity!==identity){
      // /new changes the identity without starting a model turn.
      if(session.identity&&identity&&state==='idle'&&session.queued)session.queued--;
      session.identity=identity;session.completed=false;
      if(identity&&session.expected){
        session.completed=session.expected.startsWith(identity);
        if(!session.completed)this.terminalNote(entry,'다시 연 세션 번호가 달라요. 대화를 확인해 주세요.');
        session.expected=undefined;
      }
    }else if(identity&&state==='idle'&&info.activity==='busy')session.completed=true;
    if(state==='busy'&&info.activity!=='busy'&&session.queued)session.queued--;
    info.activity=state;info.activityAt=new Date().toISOString();
    if(state==='idle'&&this.pendingModels.has(info.id)){
      const policy=this.currentPolicy();if(policy)this.terminalModel(entry,policy);
    }
    this.changed();
  }
  private async switchSession(entry:Entry,session:TerminalSession){
    const {info}=entry,desk=this.desks[info.deskId],identity=session.identity;
    if(entry.stoppingPty)return;
    this.pendingModels.add(info.id);
    if(info.activity==='busy'||session.draft||session.queued){
      if(!session.idleTimer)this.waitForQueuedTurn(entry,session);
      this.terminalNote(entry,'모델 변경 대기 중이에요. 입력한 글과 대기 중인 메시지의 응답이 끝나면 다시 열어요.');return;
    }
    const uncertain=()=>this.terminalNote(entry,'세션 번호나 상태를 확인할 수 없어 현재 터미널을 유지해요.');
    if(info.activity!=='idle'||!identity){uncertain();return;}
    if(!session.completed){this.terminalNote(entry,'아직 완료된 대화 기록이 없어 현재 터미널을 유지해요. 첫 응답 뒤에 다시 확인해요.');return;}
    const revision=++session.revision;
    const id=info.provider==='codex'?await codexSession(entry.codexTokenRoot,identity,info.cwd):identity;
    if(this.closed||info.state!=='running'||entry.stoppingPty||!this.pendingModels.has(info.id))return;
    if(revision!==session.revision){
      if(session.draft||session.queued)this.terminalNote(entry,'입력이 있어 모델 변경 대기 중이에요.');
      return;
    }
    if(!id||this.creationBusy||desk?.terminalId!==info.id||this.pendingDesks.has(desk.id)){uncertain();return;}
    // The file may have changed again while walking the session records.
    const policy=this.currentPolicy();
    const next=policy&&resolveModelSettings({agent:info.provider==='codex'?'codex':'antigravity',policy});
    if(!next||next.modelArg===info.launchSettings?.modelArg&&next.effortArg===info.launchSettings?.effortArg){
      this.pendingModels.delete(info.id);return;
    }
    try{this.assertSessionAvailable(info.provider,id,undefined,false,entry);}
    catch{this.terminalNote(entry,'다른 곳에서 사용 중인 세션이라 현재 터미널을 유지해요.');return;}
    const resume=()=>{
      if(this.closed||desk.terminalId!==info.id||!this.pendingDesks.has(desk.id)){this.pendingDesks.delete(desk.id);return;}
      const result=this.start({provider:info.provider,cwd:info.cwd,deskId:desk.id,displayName:info.displayName,resumeSessionId:id,target:{...desk}})
        .finally(()=>this.pendingDesks.delete(desk.id));
      const key=randomUUID();
      this.launches.set(key,{hash:key,result});
      void result.catch(()=>{this.terminalNote(entry,'같은 세션을 다시 열지 못했어요. 세션을 확인해 주세요.');this.changed();})
        .finally(()=>this.launches.delete(key));
    };
    this.pendingDesks.add(desk.id);entry.stoppingPty=true;entry.events.once('exit',resume);
    this.terminalNote(entry,'새 모델로 같은 세션을 다시 열어요.');
    try{entry.pty.kill();}catch{
      entry.stoppingPty=false;entry.events.off('exit',resume);this.pendingDesks.delete(desk.id);
      this.terminalNote(entry,'모델 변경을 중단했어요. 터미널을 확인해 주세요.');
    }
  }
  private resumeTerminal(entry:Entry){
    const {info,claudeSessionId}=entry,desk=this.desks[info.deskId];
    if(this.closed||this.creationBusy||info.state!=='running'||info.activity!=='idle'||!claudeSessionId||entry.stoppingPty||
      desk?.terminalId!==info.id||desk.claudeSessionId!==claudeSessionId||this.pendingDesks.has(desk.id))return;
    const resume=()=>{
      if(this.closed||desk.terminalId!==info.id||desk.claudeSessionId!==claudeSessionId)return;
      void this.reopen({deskId:desk.id,key:randomUUID(),resume:true}).catch(()=>{
        this.terminalNote(entry,'모델 변경 후 이전 세션을 다시 열지 못했어요. 세션을 확인해 주세요.');this.changed();
      });
    };
    this.terminalNote(entry,'새 모델로 같은 세션을 다시 열어요.');
    entry.stoppingPty=true;entry.events.once('exit',resume);
    try{entry.pty.kill();}catch{entry.stoppingPty=false;entry.events.off('exit',resume);this.terminalNote(entry,'모델 변경을 중단했어요. 터미널을 확인해 주세요.');}
  }
  readonly onboarding:Onboarding;
  private authenticationTerminal?:AuthTerminal;
  claimAuthTerminal(){return this.authenticationTerminal?.claim()??null;}
  private async startAuthTerminal(){
    const provider=this.providers.find(provider=>provider.id==='antigravity');
    if(this.closed||this.authenticationTerminal||!provider?.file)throw Error('인증 터미널을 시작할 수 없어요.');
    try{
      const spawn=this.options.spawn??(await import('node-pty')).spawn;
      if(this.closed)throw Error();
      const pty=spawn(provider.file,[],{name:'xterm-256color',cols:100,rows:28,cwd:this.defaultCwd,env:childEnvironment(),useConpty:true});
      this.authenticationTerminal=new AuthTerminal(pty,()=>{this.authenticationTerminal=undefined;},this.options.onboarding?.connectTimeoutMs,this.options.onboarding?.maxLifetimeMs,this.childEnd(!!this.options.spawn));
    }catch{throw Error('인증 터미널을 시작할 수 없어요.');}
  }
  /** Kept in cleanups, so that shutting down waits until the tree is gone. */
  private childEnd(injected:boolean){
    // With a test's own spawner the plain kill stays.
    const end=this.options.endTree??(injected?undefined:endStarted);
    return end&&((child:Started)=>{this.cleanups.push(end(child).catch(error=>{this.options.errorLog?.('runtime.stop-tree',errorClass(error));}));});
  }
  constructor(private options:RuntimeOptions){
    this.defaultCwd=options.defaultCwd||process.cwd();
    if(options.layoutFile)this.headerConversations=new HeaderConversations(join(dirname(options.layoutFile),'conversations.json'),{readOnly:()=>this.layoutReadOnly,errorLog:options.errorLog,onChange:()=>this.changed()});
    this.onboarding=new Onboarding({layoutFile:options.layoutFile,provider:id=>this.providers.find(provider=>provider.id===id),environment:()=>childEnvironment(),spawn:options.onboarding?.spawn,end:this.childEnd(!!options.onboarding?.spawn),gate:options.onboarding?.gate??options.providers===undefined,
      terminalLogin:()=>this.startAuthTerminal(),terminalBusy:()=>!!this.authenticationTerminal||[...this.entries.values()].some(entry=>entry.info.provider==='antigravity'&&entry.info.state==='running'&&(entry.info.activity==='busy'||entry.deskChat?.snapshot().state==='busy'))});
    this.events.setMaxListeners(40);
    this.rotationFile=options.rotationFile||(options.layoutFile?join(dirname(options.layoutFile),'header-rotation.json'):undefined);
    this.rotation=new HeaderRotation({file:this.rotationFile});
    const store=options.layoutStore??'project';
    const file=options.modelSettingsFile??(options.layoutFile
      ?join(dirname(options.layoutFile),store==='app-data'?'model-settings.local.json':'model-settings.json')
      :undefined);
    if(file){
      this.modelSettings={file,store};
      watchFile(file,{persistent:false,interval:300},this.modelChanged);
      this.events.once('shutdown',()=>unwatchFile(file,this.modelChanged));
    }
  }
  initialize():Promise<void>{return this.initialization??=this.initializeOnce();}
  private async initializeOnce(){
    await this.rotation.initialize();
    this.layoutLoad=this.loadLayout();await this.layoutLoad;
    await this.headerConversations?.open(this.legacyHeaders,this.projects);
    await Promise.all(this.projects.map(project=>this.rotationFor(project.id).initialize()));
    this.providers=this.options.providers||await discoverProviders();
    if(this.closed||this.limits)return;
    const executable=this.providers.find(provider=>provider.id==='codex')?.file??null;
    const copilot=this.options.usageLimits?.copilot!==undefined?this.options.usageLimits.copilot:this.options.providers?null:findAgent('copilot');
    const cwd=this.options.layoutFile?dirname(this.options.layoutFile):tmpdir();
    if((executable||copilot)&&this.options.layoutFile){
      await mkdir(cwd,{recursive:true}).catch(()=>{});
      if(this.closed||this.limits)return;
    }
    this.limits=new UsageLimits({...this.options.usageLimits,executable,copilot,cwd});
    for(const source of ['claude','agy-gemini','agy-3p'])this.limits.record(source,{fivehour:null,weekly:null});
    void this.limits.refresh().catch(()=>{});
  }
  private async loadLayout(){
    const file=this.options.layoutFile;if(!file)return;
    try{
    let original:Buffer;
    try{original=await readFile(file);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    let recovered:ReturnType<typeof recoverWorkplace>={version:1,projects:[],desks:defaultDesks(),moved:[],dropped:0,droppedProjects:0,orphaned:[]},reset=false;
    try{
      const parsed=JSON.parse(original.toString('utf8'));recovered=recoverWorkplace(parsed);
      this.legacyHeaders=recovered.desks.map(desk=>{
        const raw=parsed.desks.find((row:Desk)=>row?.id===desk.id);
        if(!raw||raw.header!==true||raw.provider!=='claude-code'||normalizeProjectRoot(raw.projectCwd)!==null)return desk;
        return{...desk,header:true,provider:'claude-code',projectId:recovered.projects.find(p=>p.id===raw.projectId)?.id,
          projectCwd:raw.projectCwd,claudeSessionId:typeof raw.claudeSessionId==='string'?raw.claudeSessionId:undefined,
          previousClaudeSessionIds:Array.isArray(raw.previousClaudeSessionIds)?raw.previousClaudeSessionIds.filter((id:unknown)=>typeof id==='string').slice(-10):[]};
      });
    }catch{reset=true;this.legacyHeaders=[];}
    if(!reset&&recovered.version===1)this.v1Original=original;
    const needsRecovery=reset||recovered.moved.length>0||recovered.dropped>0||recovered.droppedProjects>0||recovered.orphaned.length>0;
    if(needsRecovery){
      const backup=await this.backupLayout(file,original);
      this.v1Original=undefined;
      this.layoutNotice={moved:recovered.moved,dropped:recovered.dropped,reset,backup:basename(backup)};
    }
    // PTY ownership does not survive a restart.
    this.projects=recovered.projects.map(project=>storedProject(project,JSON.parse(original.toString('utf8')).projects?.find((row:Project)=>row.id===project.id)));
    this.desks=recovered.desks.map(({terminalId,...desk})=>desk);
    if(needsRecovery){
      try{await this.writeLayout();}
      catch{
        this.layoutReadOnly=true;
        this.layoutNotice={...this.layoutNotice!,readOnly:true,saveFailed:true};
      }
    }
    }catch{
      this.layoutReadOnly=true;this.desks=defaultDesks();
      this.layoutNotice={moved:[],dropped:0,reset:true,backup:'',readOnly:true};
    }
  }
  dismissLayoutNotice(){this.layoutNotice=undefined;this.changed();return this.snapshot();}
  deskCodexThreads(deskId:number):readonly string[]{
    const id=this.desks.find(desk=>desk.id===deskId)?.terminalId;
    if(!id||!this.isRunning(id)||this.entries.get(id)?.info.provider!=='codex')return [];
    return [...(this.codexThreads.get(id)??[])];
  }
  snapshot():RuntimeSnapshot{
    const terminals=[...this.entries.values()].map(({info,deskChat})=>{
      const launchSettings=deskChat?.launchSettings??this.chats.get(info.id)?.launchSettings??info.launchSettings;
      return {...info,...(launchSettings?{launchSettings:structuredClone(launchSettings)}:{})};
    });
    const desks=structuredClone(this.desks);
    for(const desk of desks){
      if(desk.header&&desk.provider==='claude-code'){
        const conversationId=this.headerConversations?.headerId(desk);if(conversationId)desk.conversationId=conversationId;
      }
      if(desk.header||!desk.projectCwd||(desk.provider!=='claude-code'&&desk.provider!=='codex'&&desk.provider!=='antigravity'))continue;
      let runId=this.deskChatRunIds.get(desk.id);
      if(!runId){runId=randomUUID();this.deskChatRunIds.set(desk.id,runId);}
      const entry=desk.terminalId?this.entries.get(desk.terminalId):undefined,chat=entry?.deskChat?.snapshot(),turns=entry?.deskChat;
      desk.chat={runId,state:!chat?'idle':chat.state==='exited'?'stopped':'running',busy:chat?.state==='busy'||!!turns&&'closing' in turns&&turns.closing,items:chat?.items??[],reason:chat?.reason??'',...(chat?.failure?{failure:chat.failure}:{})};
      if(chat&&entry?.persistPersonal&&isPersonalDesk(desk,this.projects)){
        const conversationId=entry.conversationId??(entry.personalSessionId?this.headerConversations?.personalId(entry.info.provider,entry.personalSessionId):undefined);
        if(conversationId&&this.headerConversations?.personalDeskId(conversationId)===desk.id)desk.conversationId=conversationId;
      }
    }
    return{projects:this.projects.map(({id,name,rootCwd})=>({id,name,rootCwd})),desks,terminals,providers:this.providers.map(({id,name,file,args})=>({id,name,available:!!file,fullAccess:hasFullAccess(args)})),defaultCwd:this.defaultCwd,approvals:this.approvals.snapshot(),approvalNotices:{...this.approvals.notices},...(this.options.layoutStore!==undefined?{layoutStore:this.options.layoutStore}:{}),...(this.layoutNotice?{layoutNotice:structuredClone(this.layoutNotice)}:{})};
  }
  private changed(){this.events.emit('change');}
  private async returnPersonalDesk(deskId:number,terminalId:string){
    const desk=this.desks[deskId];
    if(this.closed||this.creationBusy||!desk||desk.terminalId!==terminalId||desk.header||!isPersonalDesk(desk,this.projects))return;
    const [x,z]=defaultDeskPosition(desk.id);
    if(desk.x===x&&desk.z===z||this.desks.some(other=>other.id!==desk.id&&Math.hypot(other.x-x,other.z-z)<2.75))return;
    Object.assign(desk,{x,z});
    try{await this.persist();}
    catch{this.layoutNotice={moved:[],dropped:0,reset:false,backup:'',...this.layoutNotice,saveFailed:true};}
    this.changed();
  }
  private async persist(){await this.layoutLoad;if(this.layoutReadOnly)return;await this.writeLayout();}
  private async backupLayout(file:string,original:Buffer,v1=false){
    const timestamp=new Date().toISOString().replace(/[-:]/g,'').replace('T','-').slice(0,15);
    const base=file+(v1?'.backup-v1-':'.backup-')+timestamp;let backup=base;
    for(let suffix=1;;suffix++){
      try{await writeFile(backup,original,{flag:'wx',mode:0o600});return backup;}
      catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;backup=base+'-'+suffix;}
    }
  }
  private async writeLayout(){
    if(!this.options.layoutFile)return;
    const data=JSON.stringify({version:2,projects:this.projects,desks:this.desks.map(({terminalId,...d})=>d)},null,2),file=this.options.layoutFile;
    const run=this.persistQueue.catch(()=>{}).then(async()=>{
      if(this.layoutReadOnly)return;
      await mkdir(dirname(file),{recursive:true});
      if(this.v1Original){
        try{await this.backupLayout(file,this.v1Original,true);this.v1Original=undefined;}
        catch(error){
          this.layoutReadOnly=true;
          this.layoutNotice={moved:[],dropped:0,reset:false,backup:'',...this.layoutNotice,readOnly:true,saveFailed:true};
          throw error;
        }
      }
      await writeFile(file+'.tmp',data,{encoding:'utf8',mode:0o600});await rename(file+'.tmp',file);
    });
    this.persistQueue=run;await run;
  }
  private clearMismatchedProject(desk:Desk){
    if(!desk.projectId)return;
    const project=this.projects.find(p=>p.id===desk.projectId);
    if(!project||normalizeProjectRoot(desk.projectCwd)!==normalizeProjectRoot(project.rootCwd)){
      delete desk.projectId;
      if(desk.header&&this.desks.some(d=>d.id!==desk.id&&d.header&&d.projectId==null))delete desk.header;
    }
  }
  projectList(){return this.projects.map(p=>storedProject(p,p));}
  async patchProject(id:string,patch:ProjectPatch){
    projectFields(patch);await this.layoutLoad;
    const project=this.projects.find(p=>p.id===id);if(!project)throw new ProjectError('NOT_FOUND','프로젝트를 찾을 수 없습니다.',404);
    if(this.layoutReadOnly)throw new ProjectError('READ_ONLY','설정을 저장할 수 없습니다.',409);
    if(patch.rootCwd!==undefined){
      if(this.desks.some(d=>d.projectId===id&&(this.pendingDesks.has(d.id)||[...this.entries.values()].some(e=>e.info.deskId===d.id&&e.info.state==='running'))))throw new ProjectError('BUSY','실행 중에는 폴더를 바꿀 수 없습니다.',409);
      if(!isAbsolute(patch.rootCwd))throw new ProjectError('INVALID','절대 경로를 선택하세요.');
      const root=await realpath(patch.rootCwd);if(!(await stat(root)).isDirectory())throw new ProjectError('INVALID','폴더를 선택하세요.');
      const twins=await Promise.all(this.projects.map(p=>p.id!==id&&sameFolder(p.rootCwd,root)));
      if(twins.some(Boolean)||this.projects.some(p=>p.id!==id&&normalizeProjectRoot(p.rootCwd)===normalizeProjectRoot(root)))throw new ProjectError('DUPLICATE','이미 등록한 폴더입니다.',409);
      patch={...patch,rootCwd:root};
    }
    if(patch.rootCwd!==undefined&&this.desks.some(d=>d.projectId===id&&(this.pendingDesks.has(d.id)||[...this.entries.values()].some(e=>e.info.deskId===d.id&&e.info.state==='running'))))throw new ProjectError('BUSY','실행 중에는 폴더를 바꿀 수 없습니다.',409);
    const before={...project},desks=structuredClone(this.desks);Object.assign(project,patch);
    if(patch.rootCwd)for(const desk of this.desks)if(desk.projectId===id)desk.projectCwd=patch.rootCwd;
    try{await this.persist();}catch(error){Object.assign(project,before);this.desks=desks;throw error;}
    this.changed();return storedProject(project,project);
  }
  async addProject(input:{name:string;rootCwd:string}){
    projectFields(input);await this.applyProjectMigration({...input,deskIds:[]});return this.projectList().at(-1)!;
  }
  async planProjects(){
    const plan=planProjectMigration(this.desks,this.defaultCwd),root=await projectRootKey(plan.rootCwd??undefined);
    const registeredRoots=await Promise.all(this.projects.map(p=>projectRootKey(p.rootCwd)));
    return{...plan,rootCwd:root!==null&&(registeredRoots.includes(root)||this.projects.some(p=>normalizeProjectRoot(p.rootCwd)===root))?null:plan.rootCwd,projectCount:this.projects.length};
  }
  async applyProjectMigration(input:{name:string;rootCwd:string;deskIds:number[]}){
    if(this.closed||this.creationBusy)throw Error('종료 또는 생성 중에는 프로젝트를 이전할 수 없어요.');
    if(typeof input?.rootCwd!=='string'||!isAbsolute(input.rootCwd)||input.rootCwd.length>1024||input.rootCwd.includes('\0'))throw Error('존재하는 프로젝트 폴더의 절대 경로를 입력해 주세요.');
    if(typeof input.name!=='string'||!input.name.trim()||input.name.trim().length>80||!Array.isArray(input.deskIds)||input.deskIds.some(id=>!Number.isInteger(id)||id<0||id>11))throw Error('프로젝트 이름과 폴더, 책상을 확인해 주세요.');
    let rootCwd:string;try{rootCwd=await realpath(input.rootCwd);if(rootCwd.length>1024||!(await stat(rootCwd)).isDirectory())throw Error();}catch{throw Error('존재하는 프로젝트 폴더의 절대 경로를 입력해 주세요.');}
    const root=normalizeProjectRoot(rootCwd),paths=[...this.projects.map(p=>p.rootCwd),...this.desks.map(d=>d.projectCwd)];
    const roots=new Map(await Promise.all(paths.map(async cwd=>[cwd,await projectRootKey(cwd)] as const)));
    const twins=await Promise.all(this.projects.map(p=>sameFolder(p.rootCwd,rootCwd)));
    if(this.closed||this.creationBusy)throw Error('종료 또는 생성 중에는 프로젝트를 이전할 수 없어요.');
    if(this.projects.length>=32||twins.some(Boolean)||this.projects.some(p=>(roots.get(p.rootCwd)??normalizeProjectRoot(p.rootCwd))===root))throw Error('이미 등록된 프로젝트 폴더이거나 프로젝트 한도에 도달했어요.');
    const selected=new Set(input.deskIds),desks=this.desks.filter(d=>selected.has(d.id)&&(roots.get(d.projectCwd)??normalizeProjectRoot(d.projectCwd))===root);
    if(desks.filter(d=>d.header).length>1)throw Error('한 프로젝트에는 헤더를 하나만 지정할 수 있어요.');
    const project:Project={id:randomUUID(),name:input.name.trim(),rootCwd};
    const ignoredDeskIds=[...selected].filter(id=>!desks.some(d=>d.id===id));
    const previous=desks.map(desk=>({desk,projectId:desk.projectId,projectCwd:desk.projectCwd}));
    this.projects.push(storedProject(project));for(const desk of desks){desk.projectId=project.id;desk.projectCwd=rootCwd;}
    try{await this.persist();}catch(error){
      this.projects=this.projects.filter(p=>p.id!==project.id);
      for(const {desk,projectId,projectCwd} of previous){if(projectId===undefined)delete desk.projectId;else desk.projectId=projectId;desk.projectCwd=projectCwd;}
      throw error;
    }
    this.changed();return{...this.snapshot(),ignoredDeskIds};
  }
  async setHeader(deskId:number|null,projectId?:string|null){
    if(this.closed||this.creationBusy)throw Error('종료 또는 생성 중에는 헤더를 바꿀 수 없어요.');
    if(projectId!=null)this.rotationFor(projectId);
    let scope=projectId??null;
    if(deskId!==null){
      const desk=this.desks.find(d=>d.id===deskId);
      if(!desk||desk.provider!=='claude-code')throw Error('Claude Code 책상만 헤더로 지정할 수 있어요.');
      scope=desk.projectId??null;
      const entry=desk.terminalId?this.entries.get(desk.terminalId):undefined;
      if(entry?.deskChat&&entry.info.state==='running')throw Error('개인 대화를 먼저 종료한 뒤 헤더로 지정해 주세요.');
    }
    for(const desk of this.desks){
      if((desk.projectId??null)!==scope)continue;
      if(!!desk.header!==(desk.id===deskId))this.deskChatRunIds.delete(desk.id);
      if(desk.id===deskId)desk.header=true;else delete desk.header;
    }
    await this.persist();this.changed();return this.snapshot();
  }
  async updateLayout(value:unknown){if(this.creationBusy)throw Error("생성 중에는 배치를 바꿀 수 없어요.");const changed=validateDesks(value);this.desks=this.desks.map(d=>{const next=changed.find(c=>c.id===d.id);return next?{...d,x:next.x,z:next.z}:d;});await this.persist();this.changed();return this.snapshot();}
  launch(input:{provider:ProviderId;cwd:string;deskId:number;key:string;displayName?:string;
  }):Promise<ManagedTerminal>{
    if(this.closed||this.creationBusy)return Promise.reject(Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.'));
    if(!input||input.displayName!==undefined&&(typeof input.displayName!=='string'||input.displayName.length>80)||!['codex','claude-code','antigravity'].includes(input.provider)||!Number.isInteger(input.deskId)||input.deskId<0||input.deskId>11||typeof input.cwd!=='string'||!isAbsolute(input.cwd)||input.cwd.includes('\0')||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key))return Promise.reject(Error('에이전트, 책상, 작업 폴더를 확인해 주세요.'));
    const hash=createHash('sha256').update(JSON.stringify([input.provider,input.cwd,input.deskId,input.displayName||''])).digest('hex');const previous=this.launches.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('같은 실행 키로 다른 세션을 만들 수 없어요.'));
    if(this.pendingDesks.has(input.deskId)||[...this.entries.values()].some(e=>e.info.deskId===input.deskId&&e.info.state==='running')||[...this.entries.values()].filter(e=>e.info.state==='running').length+this.pendingDesks.size>=12)return Promise.reject(Error('이 책상은 이미 실행 중이거나 동시에 실행할 수 있는 12개를 넘었어요.'));
    this.pendingDesks.add(input.deskId);
    const result=this.start({...input,resumeSessionId:undefined}).finally(()=>this.pendingDesks.delete(input.deskId));this.launches.set(input.key,{hash,result});return result;
  }
  reopen(input:{deskId:number;key:string;resume?:boolean}):Promise<ManagedTerminal>{
    if(this.closed||this.creationBusy)return Promise.reject(Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.'));
    if(!input||!Number.isInteger(input.deskId)||input.deskId<0||input.deskId>11||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key))return Promise.reject(Error('에이전트, 책상, 작업 폴더를 확인해 주세요.'));
    const hash=createHash('sha256').update(JSON.stringify(['reopen',input.deskId,input.resume===true])).digest('hex'),previous=this.launches.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('같은 실행 키로 다른 세션을 만들 수 없어요.'));
    const desk=this.desks.find(d=>d.id===input.deskId);
    if(input.resume===true&&desk?.provider==='claude-code'&&isConversationUUID(desk.claudeSessionId))try{this.assertSessionAvailable('claude-code',desk.claudeSessionId);}catch(error){return Promise.reject(error);}
    if(this.pendingDesks.has(input.deskId)||[...this.entries.values()].some(e=>e.info.deskId===input.deskId&&e.info.state==='running')||[...this.entries.values()].filter(e=>e.info.state==='running').length+this.pendingDesks.size>=12)return Promise.reject(Error('이 책상은 이미 실행 중이거나 동시에 실행할 수 있는 12개를 넘었어요.'));
    if(input.resume===true&&(!desk||desk.provider!=='claude-code'||!desk.claudeSessionId||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(desk.claudeSessionId)))return Promise.reject(Error('이전 대화를 이어 열 수 없어요. Claude Code 책상과 올바른 세션 ID가 필요해요.'));
    if(!desk?.projectCwd||!desk.provider)return Promise.reject(Error('저장된 폴더가 없어요.'));
    const saved={provider:desk.provider,cwd:desk.projectCwd,deskId:desk.id,displayName:desk.displayName,resumeSessionId:input.resume===true?desk.claudeSessionId:undefined};
    this.pendingDesks.add(desk.id);
    const result=(async()=>{
      try{saved.cwd=await realpath(saved.cwd);if(!(await stat(saved.cwd)).isDirectory())throw Error();}catch{throw Error('저장된 폴더를 찾을 수 없어요. 폴더 변경으로 다시 선택해 주세요.');}
      return this.start(saved);
    })().finally(()=>this.pendingDesks.delete(desk.id));
    this.launches.set(input.key,{hash,result});return result;
  }
  private async stopIdleChat(entry:Entry){
    if(entry.deskChat?.snapshot().state!=='idle')throw new ProjectError('BUSY','대화가 사용 중입니다.',409);
    let timer:ReturnType<typeof setTimeout>|undefined,ended=()=>{};
    try{
      await new Promise<void>((accept,reject)=>{
        ended=()=>accept();entry.events.once('exit',ended);
        timer=setTimeout(()=>reject(new ProjectError('BUSY','대화 종료를 기다리고 있습니다.',409)),5000);
        try{this.stop(entry.info.id);if(entry.info.state!=='running')accept();}catch(error){reject(error);}
      });
    }finally{clearTimeout(timer);entry.events.off('exit',ended);}
  }
  private autoPreparations=new RecentRequests<{hash:string;result:Promise<DeskChatPrepareResponse>}>();
  async prepareDeskChat(value:unknown):Promise<DeskChatPrepareResponse>{
    const input=parseDeskChatPrepareInput(value&&typeof value==='object'&&(value as {cwd?:unknown}).cwd===''?{...value,cwd:this.defaultCwd}:value);
    const hash=createHash('sha256').update(JSON.stringify(input)).digest('hex'),previous=this.autoPreparations.get(input.key);
    if(previous){if(previous.hash!==hash)throw new ProjectError('INVALID','같은 키로 다른 대화를 만들 수 없습니다.');return previous.result;}
    if(this.preparations.has(input.key))return this.prepareDeskChatReserved(input);
    const occupied=(desk:Desk)=>this.pendingDesks.has(desk.id)||[...this.entries.values()].some(e=>e.info.deskId===desk.id&&e.info.state==='running');
    if(this.desks.length===12&&this.desks.every(occupied)){
      const target=this.desks.find(d=>d.id===input.deskId);
      if(!deskChatPrepareTargetMatches(target,this.deskChatRunIds.get(input.deskId),input.expected))throw new ConversationTargetError('TARGET_CHANGED');
      const excluded=this.desks.filter(d=>d.header||d.projectId||this.pendingDesks.has(d.id)).map(d=>d.id);
      const id=idleChatSeat([...this.entries.values()].filter(e=>e.deskChat?.snapshot().state==='idle').map(e=>e.info),excluded);
      if(!id)throw new ProjectError('BUSY','모든 대화가 사용 중입니다. 대화가 끝난 뒤 다시 시도하세요.',409);
      if(this.closed||this.creationBusy||this.layoutReadOnly)throw new ProjectError('BUSY','대화를 준비할 수 없습니다.',409);
      const result=(async()=>{
      const entry=this.entries.get(id)!,desk=this.desks[entry.info.deskId];this.pendingDesks.add(desk.id);
      try{
        await this.stopIdleChat(entry);
        const expected={provider:desk.provider??null,cwd:desk.projectCwd??null,projectId:desk.projectId??null,terminalId:desk.terminalId??null,runId:this.deskChatRunIds.get(desk.id)??null};
        return await this.prepareDeskChatReserved({...input,deskId:desk.id,expected},true);
      }finally{this.pendingDesks.delete(desk.id);}
      })();this.autoPreparations.set(input.key,{hash,result});return result;
    }
    return this.prepareDeskChatReserved(input);
  }
  private prepareDeskChatReserved(value:unknown,claimed=false):Promise<DeskChatPrepareResponse>{
    let input:DeskChatPrepareInput;
    try{if(value&&typeof value==='object'&&(value as {cwd?:unknown}).cwd==='')value={...value,cwd:this.defaultCwd};input=parseDeskChatPrepareInput(value);}catch(error){return Promise.reject(error);}
    const hash=createHash('sha256').update(JSON.stringify([input.deskId,input.provider,input.cwd,input.displayName??null,...prepareExpectedKeys.map(key=>input.expected[key])])).digest('hex'),previous=this.preparations.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('같은 키로 다른 설정을 저장할 수 없어요.'));
    const check=(reserved=false,cwd?:string,projectRoots:Map<string,string|null>=new Map())=>{
      const desk=this.desks.find(d=>d.id===input.deskId);
      if(!desk)throw Error('책상을 찾을 수 없어요.');
      if(!deskChatPrepareTargetMatches(desk,this.deskChatRunIds.get(desk.id),input.expected))throw new ConversationTargetError('TARGET_CHANGED');
      const occupied=[...this.entries.values()].some(entry=>entry.info.deskId===desk.id&&(entry.info.state==='running'||entry.stoppingPty||entry.deskChat?.exitedState===false||this.chats.get(entry.info.id)?.exitedState===false));
      const reason=deskChatPrepareBlockReason({closed:this.closed,creationBusy:this.creationBusy,layoutReadOnly:this.layoutReadOnly,pending:!reserved&&this.pendingDesks.has(desk.id),occupied,header:!!desk.header,projectId:desk.projectId!=null,projectRoot:cwd!==undefined&&this.projects.some(project=>normalizeProjectRoot(cwd)===(projectRoots.get(project.id)??normalizeProjectRoot(project.rootCwd)))});
      if(reason)throw Error(reason);
      if(!this.providers.some(provider=>provider.id===input.provider&&!!provider.file))throw Error('설치된 CLI를 선택해 주세요.');
      return desk;
    };
    try{check(claimed);}catch(error){return Promise.reject(error);}
    this.pendingDesks.add(input.deskId);
    const result=(async()=>{
      let cwd:string;
      try{cwd=await realpath(input.cwd);if(cwd.length>1024||!(await stat(cwd)).isDirectory())throw Error();}catch{throw Error('실재하는 작업 폴더를 선택해 주세요.');}
      const projectRoots=new Map(await Promise.all(this.projects.map(async project=>[project.id,await projectRootKey(project.rootCwd)] as const)));
      const desk=check(true,cwd,projectRoots),before={...desk},oldRun=this.deskChatRunIds.get(desk.id),runId=randomUUID();
      desk.provider=input.provider;desk.projectCwd=cwd;
      if(input.displayName!==undefined)desk.displayName=input.displayName.trim();
      delete desk.terminalId;delete desk.conversationId;
      this.deskChatRunIds.set(desk.id,runId);
      try{await this.persist();if(this.layoutReadOnly)throw Error();}
      catch{
        const current=this.desks.find(d=>d.id===desk.id)!;
        for(const field of ['provider','projectCwd','displayName','projectId','terminalId','conversationId'] as const){delete current[field];if(Object.hasOwn(before,field))Object.assign(current,{[field]:before[field]});}
        if(oldRun===undefined)this.deskChatRunIds.delete(desk.id);else this.deskChatRunIds.set(desk.id,oldRun);
        throw Error('책상 설정을 저장하지 못했어요.');
      }
      this.changed();return {snapshot:this.snapshot(),deskId:desk.id,runId};
    })().finally(()=>this.pendingDesks.delete(input.deskId));
    this.preparations.set(input.key,{hash,result});return result;
  }
  async changeDeskFolder(input:{deskId:number;cwd:string}){
    if(this.closed||this.creationBusy)throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');
    const desk=this.desks.find(d=>d.id===input?.deskId);
    if(!desk)throw Error('책상을 찾을 수 없어요.');
    if(this.pendingDesks.has(desk.id)||[...this.entries.values()].some(e=>e.info.deskId===desk.id&&e.info.state==='running'))throw Error('이 책상은 이미 실행 중이에요.');
    if(!desk.projectCwd||!desk.provider)throw Error('저장된 폴더가 없어요.');
    this.pendingDesks.add(desk.id);
    try{
      if(typeof input.cwd!=='string'||!isAbsolute(input.cwd)||input.cwd.length>1024||input.cwd.includes('\0'))throw Error('존재하는 작업 폴더의 절대 경로를 입력해 주세요.');
      let cwd:string;try{cwd=await realpath(input.cwd);if(cwd.length>1024||!(await stat(cwd)).isDirectory())throw Error();}catch{throw Error('존재하는 작업 폴더의 절대 경로를 입력해 주세요.');}
      if(this.closed||this.creationBusy)throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');
      const current=this.desks.find(d=>d.id===desk.id)!;
      if(!current.projectCwd||!current.provider)throw Error('저장된 폴더가 없어요.');
      this.deskChatRunIds.delete(desk.id);
      if(current.terminalId&&this.entries.get(current.terminalId)?.deskChat)delete current.terminalId;
      current.projectCwd=cwd;this.clearMismatchedProject(current);await this.persist();this.changed();return this.snapshot();
    }finally{this.pendingDesks.delete(desk.id);}
  }
  private assertSessionAvailable(provider:ProviderId,sessionId:string,reserved?:Set<string>,editing=false,except?:Entry){
    const key=provider+':'+sessionId.toLowerCase();
    if(this.pendingSessions.has(key)&&!reserved?.has(key)||[...this.entries.values()].some(entry=>{
      if(entry===except||entry.info.provider!==provider||entry.info.state!=='running'&&!entry.stoppingPty&&!(editing&&(entry.deskChat instanceof HeaderChat&&!entry.deskChat.exitedState||this.chats.get(entry.info.id)?.exitedState===false)))return false;
      if(entry.session){
        const identity=entry.session.expected??entry.session.identity;
        return !!identity&&sessionId.toLowerCase().startsWith(identity);
      }
      const current=entry.deskChat?entry.personalSessionId:entry.claudeSessionId;
      return current?.toLowerCase()===sessionId.toLowerCase();
    }))throw new ConversationTargetError('SESSION_RUNNING');
    return key;
  }
  private reserveSession(provider:ProviderId,sessionId:string){
    const key=this.assertSessionAvailable(provider,sessionId);this.pendingSessions.add(key);return key;
  }
  private preparedTarget(input:{deskId:number;target?:Desk;runId?:string;chat?:'header'|'desk'}){
    const target=input.target;if(!target)return;
    const current=this.desks.find(d=>d.id===input.deskId);
    if(!current||current.terminalId!==target.terminalId||current.header!==target.header||current.provider!==target.provider||current.projectId!==target.projectId||current.projectCwd!==target.projectCwd||input.chat==='desk'&&this.deskChatRunIds.get(input.deskId)!==input.runId)throw new ConversationTargetError('TARGET_CHANGED');
  }
  private async start(input:{provider:ProviderId;cwd:string;deskId:number;displayName?:string;resumeSessionId?:string;chat?:'header'|'desk';runId?:string;workType?:string;taskKey?:string;personalTarget?:Desk;persistPersonal?:boolean;conversation?:Conversation;target?:Desk}):Promise<ManagedTerminal>{
    const reservation=input.resumeSessionId?this.reserveSession(input.provider,input.resumeSessionId):undefined;
    let launchId:string|undefined,registered=false;
    try{
    const provider=this.providers.find(p=>p.id===input.provider);if(!provider?.file)throw Error('설치된 CLI 실행 파일을 찾을 수 없어요.');
    let cwd:string;try{cwd=await realpath(input.cwd);if(!(await stat(cwd)).isDirectory())throw Error();}catch{throw Error('존재하는 작업 폴더의 절대 경로를 입력해 주세요.');}
    if(this.closed)throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');
    const personal=input.chat==='desk';
    this.preparedTarget(input);
    const personalDesk=personal?this.deskChatTarget(input.deskId,input.runId):undefined;
    // A chat without a project is a plain conversation: it never gets the access of a terminal session.
    const id=personal?input.runId!:randomUUID(),args=personal?[...CHAT_ARGS[provider.id]]:[...provider.args],env=childEnvironment();
    launchId=id;
    const claudeSessionId=provider.id==='claude-code'?(input.resumeSessionId||randomUUID()):undefined;
    if(claudeSessionId&&!input.chat)args.push(input.resumeSessionId?'--resume':'--session-id',claudeSessionId);
    const fullAccess=hasFullAccess(args);
    const approvalSupported=provider.id==='claude-code'&&fullAccess&&!!this.hookUrl;
    let statusLineSource:string|undefined,limitsSupported=false,limitsNote='';
    const approvalScript=this.options.hookScript||resolve('hooks/claude-approval.cjs');
    if(provider.id==='claude-code'&&!input.chat){
      if(!this.hookUrl)limitsNote='한도 수신 경로 없음';
      else{
       if(await existingClaudeStatusLine([
        this.options.claudeSettingsFile??join(homedir(),'.claude','settings.json'),
        join(cwd,'.claude','settings.json'),
        join(cwd,'.claude','settings.local.json'),
       ]))limitsNote='이 터미널에서만 한도 수집 상태줄 사용';
       statusLineSource=join(dirname(approvalScript),'claude-statusline.cjs');
      }
    }
    if(this.closed)throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');
    if(approvalSupported||statusLineSource){
      const files=await createApprovalSettings({approvalSource:approvalSupported?approvalScript:undefined,statusLineSource});
      if(this.closed){await files.cleanup?.();throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');}
      if(files.settings){this.hookCleanup.set(id,files.cleanup);args.push('--settings',files.settings);}
      limitsSupported=files.limitsSupported;limitsNote=files.limitsNote||limitsNote;
    }
    const registerClaudeApproval=()=>{
      env.AGENT_WORLD_HOOK_TERMINAL=id;env.AGENT_WORLD_HOOK_SECRET=this.approvals.register(id);env.AGENT_WORLD_HOOK_URL=this.hookUrl;
    };
    if(approvalSupported)registerClaudeApproval();
    let notifySupported=false,notifyNote='';
    if(provider.id==='codex'&&fullAccess&&this.hookUrl){
      if(await existingNotify())notifyNote='기존 notify 또는 프로필 설정 유지 · 턴 완료 관측 미지원';
      else{const files=await createNotifyProgram(join(dirname(this.options.hookScript||resolve('hooks/claude-approval.cjs')),'codex-notify.cjs'));if(this.closed){await files.cleanup();throw Error('앱이 종료 중이에요.');}this.hookCleanup.set(id,files.cleanup);args.push('-c','notify='+JSON.stringify(files.program));notifySupported=true;}
    }
    let statusSupported=false,statusNote='';
    if(provider.id==='antigravity'&&!input.chat){
      if(!this.hookUrl)statusNote='상태 수신 경로 없음';
      else if(await existingAgyStatusLine(this.options.agySettingsFile))statusNote='기존 statusline 설정 유지';
      else{
        if(this.closed)throw Error('앱이 종료 중이에요.');
        const files=await createAgyStatusLine(join(dirname(this.options.hookScript||resolve('hooks/claude-approval.cjs')),'agy-statusline.cjs'));
        if(this.closed){if(files.ok)await files.cleanup();throw Error('앱이 종료 중이에요.');}
        if(files.ok){this.hookCleanup.set(id,files.cleanup);args.push('--settings',files.settings);statusSupported=true;}else statusNote=files.note;
      }
    }
    if(approvalSupported||notifySupported||statusSupported||limitsSupported){env.AGENT_WORLD_EVENT_TERMINAL=id;env.AGENT_WORLD_EVENT_SECRET=this.activity.register(id);env.AGENT_WORLD_EVENT_URL=new URL('/api/hooks/activity',this.hookUrl).href;}
    if(this.closed){this.disposeApproval(id);throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');}
    const policyFile=this.modelSettings?.file;
    let pty:PtyHandle|undefined;let chat:HeaderChat|CodexDeskTurn|AgyDeskTurn|undefined;let launchSettings:LaunchSettings|undefined;
    let restartReserved=false;
    const releaseRestart=()=>{if(restartReserved){restartReserved=false;this.pendingDesks.delete(input.deskId);}};
    const title=provider.id==='codex'&&!input.chat&&policyFile?new CodexTitle():undefined;
    const recordRoot=title||notifySupported&&!input.chat?codexTokenRoot(env):undefined;
    const transcriptRoot=claudeSessionId&&!input.chat?claudeTokenRoot(env):undefined;
    try{
      if(personalDesk){
        const policy=policyFile?(await loadPolicy(policyFile)).policy:undefined;
        if(this.closed)throw Error();
        this.preparedTarget(input);
        const current=this.deskChatTarget(input.deskId,input.runId),target=input.personalTarget!;
        if(current.terminalId!==target.terminalId||current.provider!==target.provider||current.projectCwd!==target.projectCwd||current.projectId!==target.projectId)throw Error('저장된 대화를 확인할 수 없어요.');
        if(input.conversation){
          const latest=this.savedPersonalConversation(input.conversation.id,current);
          if(!sameConversation(latest,input.conversation))throw Error('저장된 대화를 확인할 수 없어요.');
          if(normalizeProjectRoot(cwd)!==normalizeProjectRoot(latest.cwd))throw Error('이 대화의 작업 폴더가 달라졌어요.');
        }
        const agent=provider.id==='claude-code'?'claude':provider.id;
        const resolved=resolveModelSettings({agent,policy});
        const modelArgs=toArgs(agent,resolved);
        const {modelArg,effortArg,source,fallbackReason}=resolved;
        launchSettings={modelArg,effortArg,source,fallbackReason};
        // HeaderChat supplies a work type; personal chats must use only the agent's effort.
        const modelSettings={policy:{...policy,headerClaude:{mode:'fixed'}}};
        chat=provider.id==='codex'
          ?new CodexDeskTurn({file:provider.file,cwd,env,args,spawn:this.options.chatSpawn,end:this.childEnd(!!this.options.chatSpawn),modelArgs,sessionId:input.resumeSessionId})
          :provider.id==='antigravity'
          ?new AgyDeskTurn({file:provider.file,cwd,env,args,rule:CHAT_RULE,spawn:this.options.chatSpawn,end:this.childEnd(!!this.options.chatSpawn),modelArgs,sessionId:input.resumeSessionId})
          :new HeaderChat({file:provider.file,args,cwd,desk:personalDesk,sessionId:claudeSessionId!,env,spawn:this.options.chatSpawn,end:this.childEnd(!!this.options.chatSpawn),personal:true,persistSession:!!this.headerConversations&&input.persistPersonal===true,resume:!!input.resumeSessionId,modelSettings});
      }else if(input.chat){
        const modelSettings=policyFile?{
          policy:(await loadPolicy(policyFile)).policy,
          reload:async()=>(await loadPolicy(policyFile)).policy,
          workType:input.workType??'unknown',
          taskKey:input.taskKey
        }:undefined;
        if(this.closed)throw Error();
        const desk=this.desks.find(d=>d.id===input.deskId)!;
        const projectId=desk.projectId??null,rotation=this.rotationFor(projectId);
        await rotation.initialize();
        if(this.closed)throw Error();
        this.preparedTarget(input);
        if(input.conversation){
          const latest=this.savedHeaderConversation(input.conversation.id,this.desks.find(d=>d.id===input.deskId)!);
          if(!sameConversation(latest,input.conversation))throw Error('저장된 대화를 확인할 수 없어요.');
          if(normalizeProjectRoot(cwd)===null||normalizeProjectRoot(cwd)!==normalizeProjectRoot(latest.cwd))throw Error('이 대화의 작업 폴더가 달라졌어요.');
        }
        const canRestart=()=>!this.closed&&this.desks.some(d=>d.id===desk.id&&d.header&&d.terminalId===id&&(d.projectId??null)===projectId);
        const rotationEnabled=()=>canRestart()&&rotation.snapshot().enabled;
        const usageFile=this.rotationFile?join(dirname(this.rotationFile),...(projectId?['projects',projectId]:[]),'header-usage.jsonl'):undefined;
        chat=new HeaderChat({file:provider.file,args:provider.args,cwd,desk,sessionId:claudeSessionId!,resume:!!input.resumeSessionId,settings:approvalSupported?args.at(-1):undefined,env,spawn:this.options.chatSpawn,end:this.childEnd(!!this.options.chatSpawn),tokenTotals:this.tokens,errorLog:this.options.errorLog,...(modelSettings?{modelSettings}:{}),...(usageFile?{usageFile}:{}),rotation:{
          enabled:rotationEnabled,
          canRestart,
          pendingDecisions:()=>this.pendingDecisions?.(projectId)??Promise.resolve(false),
          reserve:()=>rotation.reserve(),
          prepareRestart:async active=>{
            const running=[...this.entries.values()].filter(e=>e.info.state==='running');
            if(this.creationBusy||this.pendingDesks.has(desk.id)||running.some(e=>e.info.deskId===desk.id)||running.length+this.pendingDesks.size>=12)throw Error('대화 실행 한도 초과');
            this.pendingDesks.add(desk.id);restartReserved=true;
            if(!approvalSupported)return;
            const files=await createApprovalSettings(approvalScript);
            if(!active()||!canRestart()){await files.cleanup();return;}
            this.hookCleanup.set(id,files.cleanup);
            registerClaudeApproval();
            env.AGENT_WORLD_EVENT_SECRET=this.activity.register(id);
            return files.settings;
          },
          persist:async(session,active,autoStarted)=>{
            const current=this.desks.find(d=>d.id===desk.id);
            if(!canRestart()||!current||this.layoutReadOnly||(active&&!active()))throw Error('교체 저장 실패');
            const previous={claudeSessionId:current.claudeSessionId,previousClaudeSessionIds:current.previousClaudeSessionIds};
            const entry=this.entries.get(id),previousEntrySessionId=entry?.claudeSessionId;
            const restore=()=>{
              const latest=this.desks.find(d=>d.id===desk.id);
              if(latest?.terminalId===id&&latest.claudeSessionId===session.claudeSessionId){
                Object.assign(latest,previous);
                if(entry&&this.entries.get(id)===entry&&entry.claudeSessionId===session.claudeSessionId)entry.claudeSessionId=previousEntrySessionId;
              }
            };
            Object.assign(current,session);
            if(entry)entry.claudeSessionId=session.claudeSessionId;
            const connection={projectId:current.projectId??null,deskId:current.id,cwd,sessionId:session.claudeSessionId,autoStarted};
            try{await this.persist();}catch(error){restore();throw error;}
            if(active&&!active()){restore();await this.persist();return;}
            if(canRestart()&&!this.layoutReadOnly&&current.provider==='claude-code'&&!this.chats.get(id)?.exitedState)this.headerConversations?.record(connection);
            if(!active)this.changed();
          }
        }});
      }else{
        const spawn=this.options.spawn||(await import('node-pty')).spawn;
        if(this.closed)throw Error();
        if(policyFile){
          const loaded=await loadPolicy(policyFile);
          if(this.closed||input.resumeSessionId&&!claudeSessionId&&(!('source' in loaded)||loaded.source!=='file'))throw Error();
          const {policy}=loaded;
          const agent=provider.id==='claude-code'?'claude':provider.id;
          const resolved=resolveModelSettings({agent,policy});
          let {modelArg,effortArg,fallbackReason}=resolved;
          try{args.push(...toArgs(agent,resolved));}
          catch{
            if(input.resumeSessionId&&!claudeSessionId)throw Error();
            modelArg=null;effortArg=null;fallbackReason='모델·effort 실행 인자를 만들 수 없어요';
          }
          launchSettings={modelArg,effortArg,source:resolved.source,fallbackReason};
        }
        if(title)args.push('-c','tui.terminal_title=["session-id","run-state"]');
        if(input.resumeSessionId&&!claudeSessionId){
          if(!isConversationUUID(input.resumeSessionId)||!launchSettings)throw Error();
          if(title){args.unshift('resume');args.push(input.resumeSessionId);}
          else if(statusSupported)args.push('--conversation',input.resumeSessionId);
          else throw Error();
        }
        pty=spawn(provider.file,args,{name:'xterm-256color',cols:100,rows:28,cwd,env,useConpty:true});
      }
      if(chat){const current=chat;pty={write(){throw Error('채팅 API를 사용해 주세요.');},resize(){},kill:()=>current.stop(),onData:()=>({dispose(){}}),onExit:()=>({dispose(){}})};}
      if(!pty)throw Error();
    }catch(error){
      this.disposeApproval(id);
      if(error instanceof ConversationTargetError||(personal||input.conversation)&&error instanceof Error&&['저장된 대화를 확인할 수 없어요.','이 대화의 작업 폴더가 달라졌어요.'].includes(error.message))throw error;
      throw Error('에이전트 터미널을 시작할 수 없어요.');
    }
    const info:ManagedTerminal={id,provider:input.provider,cwd,deskId:input.deskId,state:'running',createdAt:new Date().toISOString(),exitCode:null,fullAccess,approvalSupported,displayName:typeof input.displayName==='string'?input.displayName.trim().slice(0,80):'',activity:'unknown',notifySupported,notifyNote,statusSupported,statusNote,limitsSupported,limitsNote};
    if(launchSettings)info.launchSettings={...launchSettings,at:info.createdAt};
    const entry:Entry={info,pty,output:'',events:new EventEmitter(),claudeSessionId,codexTokenRoot:recordRoot};entry.events.setMaxListeners(20);this.entries.set(info.id,entry);
    if(title||statusSupported)entry.session=new TerminalSession(input.resumeSessionId);
    entry.conversationId=input.conversation?.id;
    registered=true;if(reservation)this.pendingSessions.delete(reservation);
    const invalidateRun=()=>{if(this.desks[input.deskId].terminalId===id)this.deskChatRunIds.delete(input.deskId);};
    if(chat&&personal){
      info.kind='chat';info.activity='idle';entry.deskChat=chat;
      entry.persistPersonal=input.persistPersonal;entry.personalSessionId=input.resumeSessionId;
      chat.events.on('item',()=>this.changed());
      {
        const personalChat=chat;
        personalChat.events.once('session-id',(sessionId:string)=>{
          entry.personalSessionId=sessionId.toLowerCase();
          if(!input.persistPersonal)return;
          const current=this.desks.find(d=>d.id===input.deskId);
          if(this.closed||personalChat.exitedState||!current||current.header||!isPersonalDesk(current,this.projects)||current.terminalId!==id||current.provider!==input.provider||normalizeProjectRoot(current.projectCwd)!==normalizeProjectRoot(cwd))return;
          if(!this.headerConversations)return;
          if(this.layoutReadOnly){this.headerConversations.attachPersonal(personalChat);return;}
          if(!input.conversation)this.headerConversations.recordPersonal({deskId:input.deskId,provider:input.provider,cwd,sessionId},personalChat);
          if(entry.touchNeeded){entry.touchNeeded=false;this.touchSession(input.provider,sessionId);}
        });
      }
      chat.events.on('state',({state})=>{
        info.activityAt=new Date().toISOString();
        if(state==='exited')invalidateRun();else info.activity=state;
        this.changed();
      });
      chat.events.once('process-ended',()=>{info.state='exited';this.disposeApproval(id);entry.events.emit('exit',null);this.changed();void this.returnPersonalDesk(input.deskId,id);});
    }else if(chat instanceof HeaderChat){
      info.kind='chat';info.activity='idle';this.chats.set(id,chat);
      this.headerConversations?.attach(input.deskId,chat);
      chat.events.on('process-stopped',()=>{info.state='exited';this.disposeApproval(id);entry.events.emit('exit',null);this.changed();});
      chat.events.on('process-restart-failed',()=>{releaseRestart();info.state='exited';this.disposeApproval(id);this.changed();});
      chat.events.on('process-resumed',()=>{releaseRestart();info.state='running';info.activity='idle';info.activityAt=new Date().toISOString();this.changed();});
      chat.events.on('state',({state})=>{info.activityAt=new Date().toISOString();if(state==='exited'){releaseRestart();info.state='exited';this.disposeApproval(id);entry.events.emit('exit',null);}else info.activity=state;this.changed();});
    }else if(claudeSessionId)this.claudeTokens.register(id,transcriptRoot,claudeSessionId);
    pty.onData(data=>{title?.read(data,(prefix,state)=>this.sessionState(entry,prefix,state));const safe=redactTerminal(data);entry.output=(entry.output+safe).slice(-65536);entry.events.emit('data',safe);});
    pty.onExit(({exitCode})=>{
      if(entry.session?.expected&&!this.closed&&info.state==='running')this.terminalNote(entry,'같은 세션을 다시 열지 못했어요. 세션을 확인해 주세요.');
      const switching=entry.session&&entry.stoppingPty;
      if(info.state==='running'||entry.stoppingPty)invalidateRun();
      entry.stoppingPty=false;info.state='exited';info.exitCode=exitCode;
      this.disposeApproval(id);this.finishPtyTokens(id);try{entry.pty.kill();}catch{}
      entry.events.emit('exit',exitCode);this.changed();
      if(!input.chat&&!switching)void this.returnPersonalDesk(input.deskId,id);
    });
    if(!personal)this.deskChatRunIds.delete(input.deskId);
    Object.assign(this.desks[input.deskId],{terminalId:info.id,projectCwd:cwd,provider:info.provider,displayName:info.displayName,...(claudeSessionId&&!personal?{claudeSessionId}:{})});
    this.clearMismatchedProject(this.desks[input.deskId]);
    if(chat&&personal&&input.persistPersonal){
      if(this.headerConversations)this.headerConversations.attachPersonal(chat);
      else chat.note('대화 연결을 저장하지 못했어요. 대화는 계속되지만 앱을 다시 켜면 이어갈 수 없을 수 있어요.');
    }
    if(info.provider!=='claude-code'){delete this.desks[input.deskId].header;delete this.desks[input.deskId].claudeSessionId;delete this.desks[input.deskId].previousClaudeSessionIds;}
    try{await this.persist();}catch(error){this.stop(id);throw error;}
    const current=this.desks[input.deskId];
    if(!this.closed&&!this.layoutReadOnly&&!personal&&current.header&&current.provider==='claude-code'&&current.terminalId===id&&info.state==='running'&&claudeSessionId)
      this.headerConversations?.record({projectId:current.projectId??null,deskId:current.id,cwd,sessionId:claudeSessionId,autoStarted:input.resumeSessionId?null:false});
    this.changed();return structuredClone(info);
    }finally{
      if(reservation)this.pendingSessions.delete(reservation);
      if(launchId&&!registered)this.disposeApproval(launchId);
    }
  }
  terminal(id:string){const entry=this.entries.get(id);if(!entry)throw Error('앱에서 시작한 터미널을 찾을 수 없어요.');return entry;}
  input(id:string,data:string){
    const e=this.terminal(id);
    if(e.info.state!=='running'||e.session&&e.stoppingPty||typeof data!=='string'||Buffer.byteLength(data)>8192)throw Error('터미널 입력을 처리할 수 없어요.');
    if(e.session?.input(data))this.waitForQueuedTurn(e,e.session);
    e.pty.write(data);
  }
  resize(id:string,cols:number,rows:number){const e=this.terminal(id);if(!Number.isInteger(cols)||!Number.isInteger(rows)||cols<20||cols>300||rows<5||rows>150)throw Error('올바르지 않은 터미널 크기예요.');if(e.info.state==='running')e.pty.resize(cols,rows);}
  private disposeApproval(id:string){this.entries.get(id)?.session?.cancelWait();this.pendingModels.delete(id);this.codexThreads.delete(id);this.activity.remove(id);this.approvals.cancelTerminal(id);const cleanup=this.hookCleanup.get(id);this.hookCleanup.delete(id);if(cleanup)this.cleanups.push(cleanup());}
  private finishPtyTokens(id:string){
    for(const records of [this.codexTokens,this.claudeTokens]){
      const read=records.finish(id);
      if(read)this.cleanups.push(read);
    }
  }
  stop(id:string){
    const e=this.terminal(id);
    if(e.deskChat){e.deskChat.stop();return{...e.info};}
    if(e.session&&e.stoppingPty){this.pendingDesks.delete(e.info.deskId);return{...e.info};}
    if(e.info.state==='running'){
      this.disposeApproval(id);
      if(this.desks[e.info.deskId].terminalId===id)this.deskChatRunIds.delete(e.info.deskId);
      e.stoppingPty=!this.options.spawn&&e.info.kind!=='chat'&&e.info.provider==='claude-code';
      // Off Windows the kill of a terminal only hangs up its first process.
      if(this.options.spawn||process.platform==='win32'||e.info.kind==='chat'||!e.pty.pid)e.pty.kill();
      else this.cleanups.push(import('./host-runner.js').then(host=>host.endTerminal(e.pty)).catch(error=>{this.options.errorLog?.('runtime.stop-tree',errorClass(error));}));
      e.info.state='exited';this.changed();
    }
    return{...e.info};
  }
  close(){if(this.closed)return;this.closed=true;this.headerConversations?.close();this.authenticationTerminal?.stop();this.onboarding.close();this.codexThreads.clear();this.limits?.stop();this.activity.close();this.approvals.close();for(const id of this.hookCleanup.keys())this.disposeApproval(id);this.events.emit('shutdown');for(const e of this.entries.values())if(e.info.state==='running'||e.info.kind==='chat'){e.session?.cancelWait();e.info.state='exited';try{e.pty.kill();}catch(error){this.options.errorLog?.('runtime.close-pty-kill',errorClass(error));}
    // No time to wait here: off Windows the terminal's whole group is ended at once.
    if(process.platform!=='win32'&&!this.options.spawn&&e.pty.pid&&e.pty.pid>1)try{process.kill(-e.pty.pid,'SIGKILL');}catch{}}}
}
export function redactTerminal(data:string):string{
  // Never enable OSC clipboard writes; terminal text is memory-only and isolated from the public timeline.
  return data.replace(/\x1b\]52;[^\x07]*(?:\x07|\x1b\\)/g,'').replace(/\bBearer\s+[^\s\x1b]+/gi,'Bearer [REDACTED]').replace(/\bsk-[a-zA-Z0-9_-]{12,}/g,'[REDACTED]').replace(/\b(?:gh[pousr]_|github_pat_)[a-zA-Z0-9_]+/g,'[REDACTED]');
}

