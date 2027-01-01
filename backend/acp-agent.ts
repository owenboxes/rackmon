import type {ChildProcess} from 'node:child_process';
import {lstat,realpath,readFile,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,relative,resolve,basename} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {emptyUsage,type Usage,row} from '../shared/run-usage.mjs';

const inside=(root:string,path:string)=>{const r=relative(root,path);return !isAbsolute(r)&&r!=='..'&&!r.startsWith('..\\')&&!r.startsWith('../');};
async function canonical(path:string):Promise<string>{try{return await realpath(path);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;const parent=dirname(path);if(parent===path)throw e;return resolve(await canonical(parent),basename(path));}}
export async function permittedPath(folder:string,owns:string[],path:unknown,edit:boolean){
 if(typeof path!=='string'||!isAbsolute(path)||/[\x00-\x1f]/.test(path))return false;
 try{const root=await realpath(folder),target=await canonical(path);if(!inside(root,target))return false;
  // Git metadata and credentials are not task files, even when an agent asks explicitly.
  if(relative(root,target).split(/[\\/]/).some(p=>/^(\.git|\.env(?:\..*)?|credentials(?:\.json)?|auth\.json|\.npmrc)$/i.test(p)))return false;
  return !edit||owns.some(p=>inside(root,resolve(root,p))&&inside(resolve(root,p),target));
 }catch{return false;}
}
// OpenCode 2.7.0 sends the tool's name, or for a permission without a tool only a title. Only these words are kept.
const TOOL_NAMES=new Set(['read','edit','write','patch','apply_patch','glob','grep','list','bash','shell','task','subagent','skill','lsp','todowrite','todoread','question','webfetch','websearch','codesearch','external_directory','doom_loop','plan_enter','plan_exit','invalid']);
export type AcpEvent={type:'permission';kind:string;name:string|null;allowed:boolean;outside:boolean;inputPath:'absolute'|'relative'|'missing';locations:number}|{type:'turn';stopReason:string};
type Options={folder:string;owns:string[];timeout?:number;signal?:AbortSignal;event?:(event:AcpEvent)=>void};
/** One bounded JSON-RPC connection. Never logs frames or agent errors. Host owns process-tree cleanup. */
export class AcpClient{
 private seq=0;private pending=new Map<number,{resolve:(v:Record<string,unknown>)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
 private buffer='';private decoder=new StringDecoder('utf8');private sid='';private expected?:string;private confirmed=false;private failure?:Error;private incoming=0;
 private answer='';private denied=false;private refusedCommands=0;private usage:Usage=emptyUsage();private config:unknown;private abort=()=>{this.cancel();this.fail('사용자가 정지했습니다.');};
 constructor(private child:ChildProcess,private options:Options){
  child.stdout!.on('data',(b:Buffer)=>{if(this.failure)return;this.buffer+=this.decoder.write(b);if(this.buffer.length>2**20){this.fail('에이전트 응답이 너무 큽니다.');return;}let end;while((end=this.buffer.indexOf('\n'))>=0){const line=this.buffer.slice(0,end);this.buffer=this.buffer.slice(end+1);if(line.trim())try{void this.receive(JSON.parse(line)).catch(()=>this.fail('에이전트 응답을 처리하지 못했습니다.'));}catch{this.fail('에이전트 응답 형식이 올바르지 않습니다.');}}});
  child.stderr!.on('data',()=>{});child.stdin!.on('error',()=>this.fail('에이전트 연결이 끊겼습니다.'));
  child.once('error',()=>this.fail('에이전트를 실행하지 못했습니다.'));child.once('close',()=>this.fail('에이전트 연결이 끊겼습니다.'));
  options.signal?.addEventListener('abort',this.abort,{once:true});
  if(options.signal?.aborted)this.abort();
  if(child.exitCode!==null)this.fail('에이전트 연결이 끊겼습니다.');
 }
 private send(value:unknown){if(!this.child.stdin!.destroyed)this.child.stdin!.write(JSON.stringify({jsonrpc:'2.0',...row(value)})+'\n');}
 private fail(reason:string){this.failure??=Error(reason);this.buffer='';for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(this.failure);}this.pending.clear();}
 private request(method:string,params:unknown):Promise<Record<string,unknown>>{if(this.failure)return Promise.reject(this.failure);if(this.pending.size>=8)return Promise.reject(Error('에이전트 요청이 너무 많습니다.'));const id=++this.seq;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.cancel();this.fail('에이전트 응답 시간이 지났습니다.');},this.options.timeout??90000);this.pending.set(id,{resolve,reject,timer});this.send({id,method,params});});}
 private checkConfig(value:unknown){this.config=value;if(this.confirmed&&this.expected){const models=Array.isArray(value)?value.filter(x=>row(x).category==='model'||row(x).id==='model'):[];if(models.length&&models.some(x=>row(x).currentValue!==this.expected)){this.cancel();this.fail('작업 중 로컬 모델이 바뀌어 중단했습니다.');}}}
 private async receive(x:Record<string,unknown>){const p=row(x.params);
  if(typeof x.method==='string'&&x.id!==undefined){if(++this.incoming>16){this.fail('에이전트 요청이 너무 많습니다.');return;}let result:unknown;
   try{if(x.method==='session/request_permission'){
    const tool=row(p.toolCall),reported=Array.isArray(tool.locations)?tool.locations:[],kind=tool.kind,input=row(tool.rawInput),inputPath=input.path;
    // Check both sources when supplied; a location cannot override a contradictory tool input.
    // Only a clear raw input without a path can use the session root, never a title or earlier call.
    const rawPresent=tool.rawInput!==null&&typeof tool.rawInput==='object'&&!Array.isArray(tool.rawInput);
    const pathGiven=rawPresent&&Object.hasOwn(input,'path'),pathReadable=typeof inputPath==='string'&&!!inputPath.trim();
    const locations=[...reported,...kind==='search'&&pathGiven&&pathReadable?[{path:resolve(this.options.folder,inputPath as string)}]:[]];
    const searchClear=kind!=='search'||(!Object.hasOwn(tool,'rawInput')||rawPresent)&&(!pathGiven||pathReadable);
    const rootSearch=kind==='search'&&rawPresent&&!Object.hasOwn(input,'path')&&Object.keys(input).every(k=>['pattern','include'].includes(k))&&Object.values(input).every(v=>typeof v==='string'&&!isAbsolute(v)&&!/^[\\/]|[A-Za-z]:/.test(v)&&!v.split(/[\\/]/).includes('..'));
    const pathsOk=searchClear&&(locations.length>0?(await Promise.all(locations.map(l=>permittedPath(this.options.folder,this.options.owns,row(l).path,kind==='edit')))).every(Boolean):rootSearch);
    const allow=this.confirmed&&pathsOk&&((kind==='read'||kind==='edit')||kind==='search');
    if(!allow){if(kind==='execute')this.refusedCommands++;else if(kind!=='search'||(locations.length>0&&!pathsOk))this.denied=true;}
    const outside=(await Promise.all(locations.map(async l=>{try{return !inside(await realpath(this.options.folder),await canonical(String(row(l).path)));}catch{return false;}}))).some(Boolean);
    const name=[tool.name,tool.title].find((v):v is string=>typeof v==='string'&&TOOL_NAMES.has(v))??null;
    this.options.event?.({type:'permission',kind:typeof kind==='string'&&['read','edit','search','execute'].includes(kind)?kind:'unknown',name,allowed:allow,outside,inputPath:typeof inputPath==='string'?(isAbsolute(inputPath)?'absolute':'relative'):'missing',locations:Math.min(locations.length,2048)});
    const choice=(Array.isArray(p.options)?p.options:[]).find(o=>row(o).kind===(allow?'allow_once':'reject_once'));
    result={outcome:choice&&typeof row(choice).optionId==='string'?{outcome:'selected',optionId:row(choice).optionId}:{outcome:'cancelled'}};
   }else if(x.method==='terminal/create'){
    this.refusedCommands++;this.send({id:x.id,error:{code:-32000,message:'명령을 실행할 수 없습니다.'}});return;
   }else if(x.method==='fs/read_text_file'||x.method==='fs/write_text_file'){
    const edit=x.method==='fs/write_text_file';if(!this.confirmed||!await permittedPath(this.options.folder,this.options.owns,p.path,edit))throw Error();
    const path=String(p.path);if(edit){if(typeof p.content!=='string'||Buffer.byteLength(p.content)>2**20)throw Error();await writeFile(path,p.content);result={};}
    else{const stat=await lstat(path);if(!stat.isFile()||stat.size>2**20)throw Error();const lines=(await readFile(path,'utf8')).split('\n');const from=typeof p.line==='number'?Math.max(0,p.line-1):0;result={content:lines.slice(from,typeof p.limit==='number'?from+Math.max(0,p.limit):undefined).join('\n')};}
   }else throw Error();
   this.send({id:x.id,result});
   }catch{this.denied=true;this.send({id:x.id,error:{code:-32000,message:'요청한 작업을 허용하지 않습니다.'}});}finally{this.incoming--;}return;
  }
  if(x.method==='session/update'){const u=row(p.update);
   if(u.sessionUpdate==='config_option_update')this.checkConfig(u.configOptions);
   if(u.sessionUpdate==='current_model_update'&&this.expected&&u.currentModelId!==this.expected){this.cancel();this.fail('작업 중 로컬 모델이 바뀌어 중단했습니다.');}
   if(u.sessionUpdate==='agent_message_chunk'&&row(u.content).type==='text')this.answer=(this.answer+String(row(u.content).text??'')).slice(-32768);
   if(u.sessionUpdate==='usage_update'&&typeof u.used==='number'&&u.used>=0)this.usage={input:u.used,output:0,cached:0,cacheWrite:0,cacheWrite1h:0};
  }else if(!x.method){const item=this.pending.get(Number(x.id));if(!item)return;this.pending.delete(Number(x.id));clearTimeout(item.timer);if(x.error)item.reject(Error('에이전트 요청을 완료하지 못했습니다.'));else item.resolve(row(x.result));}
 }
 async initialize(){const r=await this.request('initialize',{protocolVersion:1,clientInfo:{name:'agent-world',version:'0.5.0'},clientCapabilities:{fs:{readTextFile:true,writeTextFile:true},terminal:false}});if(r.protocolVersion!==1)throw Error('지원하지 않는 에이전트 연결 버전입니다.');}
 async session(id?:string){const r=await this.request(id?'session/load':'session/new',{...id?{sessionId:id}:{},cwd:this.options.folder,mcpServers:[]});this.sid=id??String(r.sessionId??'');if(!/^[A-Za-z0-9_-]{1,160}$/.test(this.sid))throw Error('에이전트 세션을 확인하지 못했습니다.');this.config=r.configOptions;return this.sid;}
 async localModel(name:string){if(!/^[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9._-]+)?$/.test(name)||/cloud$/i.test(name)||name.includes('..'))throw Error('로컬 모델 이름을 확인하세요.');this.expected='ollama/'+name;
  const config=(Array.isArray(this.config)?this.config:[]).find(x=>row(x).category==='model'||row(x).id==='model');
  const r=await this.request('session/set_config_option',{sessionId:this.sid,configId:row(config).id??'model',value:this.expected});
  const models=(Array.isArray(r.configOptions)?r.configOptions:[]).filter(x=>row(x).category==='model'||row(x).id==='model');
  if(!models.length||models.some(x=>row(x).currentValue!==this.expected))throw Error('로컬 모델 전환을 확인하지 못해 시작하지 않았습니다.');this.confirmed=true;
 }
 async prompt(text:string){this.answer='';this.usage=emptyUsage();this.denied=false;this.refusedCommands=0;if(Buffer.byteLength(text)>2**20)throw Error('작업 지시가 너무 큽니다.');if(this.expected&&!this.confirmed)throw Error('로컬 모델 전환을 먼저 확인하세요.');this.confirmed=true;const r=await this.request('session/prompt',{sessionId:this.sid,prompt:[{type:'text',text}]});this.options.event?.({type:'turn',stopReason:['end_turn','cancelled','max_tokens','max_turn_requests','refusal'].includes(String(r.stopReason))?String(r.stopReason):'unknown'});if(this.failure)throw this.failure;
  if(this.denied)throw Error('허용되지 않은 경로 또는 작업을 요청하여 완료하지 못했습니다.');if(r.stopReason!=='end_turn')throw Error('에이전트 차례가 정상적으로 끝나지 않았습니다.');
  const u=row(r.usage);if(typeof u.inputTokens==='number'&&typeof u.outputTokens==='number'&&u.inputTokens>=0&&u.outputTokens>=0)this.usage={input:u.inputTokens,output:u.outputTokens,cached:0,cacheWrite:0,cacheWrite1h:0};const footer=this.refusedCommands?'\n명령 요청 '+this.refusedCommands+'회를 거절했습니다. 에이전트의 검사를 실행하지 않았습니다.':'\n명령을 실행할 수 없어 에이전트의 검사를 실행하지 않았습니다.';return {answer:this.answer.slice(0,32768-footer.length)+footer,usage:this.usage};
 }
 cancel(){this.send({method:'session/cancel',params:{sessionId:this.sid}});}
 dispose(){this.options.signal?.removeEventListener('abort',this.abort);this.fail('에이전트 연결을 닫았습니다.');this.buffer='';}
}
