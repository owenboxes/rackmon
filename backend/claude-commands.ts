import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {childEnvironment,discoverProviders,redactTerminal,type Provider} from './runtime.js';
import {count,row,type Usage} from '../shared/run-usage.mjs';
import type {CliCommandInfo} from '../shared/app-api.js';
import {validateModelId} from '../shared/model-settings.mjs';

export const commandName=/^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/;
export const commandNotRun={delivered:false,reason:null,result:{ok:false,text:'작업이 멈춰 실행하지 않았습니다.'}};
export const commandClean=(text:string)=>redactTerminal(text).replace(/[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/g,'***').slice(0,32768);
export function compactResult(value:unknown){const m=row(value);return count(m.pre_tokens)&&count(m.post_tokens)?`토큰 ${m.pre_tokens.toLocaleString('en-US')} → ${m.post_tokens.toLocaleString('en-US')}`:undefined;}
export function finishCommand(name:string,ok:boolean,answer:string,compact?:string){
  if(ok&&name==='compact')return {ok:!!compact,text:compact??'압축 완료를 확인하지 못했습니다.'};
  if(ok&&!commandClean(answer).trim())return {ok:false,text:'답이 비어 있습니다.'};
  return {ok,text:commandClean(answer).slice(0,8000)};
}
export type ModelTotals=Record<string,{usage:Usage;usd?:number}>;
export function modelTotals(value:unknown):ModelTotals|undefined{
  const result:ModelTotals={};
  for(const [model,raw] of Object.entries(row(value))){const m=row(raw);
    if(!validateModelId('claude',model).ok||/^sk-/i.test(model))return;
    const values=[m.inputTokens,m.cacheReadInputTokens,m.cacheCreationInputTokens,m.outputTokens];
    if(!values.every(count))return;
    result[model]={usage:{input:values[0] as number,cached:values[1] as number,cacheWrite:values[2] as number,output:values[3] as number,cacheWrite1h:m.cacheCreationInputTokens===0?0:null},...(typeof m.costUSD==='number'&&Number.isFinite(m.costUSD)&&m.costUSD>=0?{usd:m.costUSD}:{})};
  }
  return Object.keys(result).length?result:undefined;
}
const clean=(value:unknown,size:number)=>redactTerminal(typeof value==='string'?value:'').replace(/[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/g,'***').replace(/[\r\n\x00-\x1f\x7f-\x9f\u2028\u2029]+/g,' ').slice(0,size);
export function commandList(value:unknown):CliCommandInfo[]{
  const seen=new Set<string>();
  return (Array.isArray(value)?value:[]).flatMap(item=>{const c=row(item),name=c.name;
    if(typeof name!=='string'||!commandName.test(name)||seen.has(name))return [];
    const builtin=c.builtin===true,custom=!builtin&&(c.source==='project'||c.source==='user');
    if(!(builtin&&['context','compact','code-review'].includes(name))&&!custom)return [];
    seen.add(name);return [{name,about:clean(c.description,300),hint:clean(c.argumentHint??c.argument_hint,100),kind:builtin?'builtin' as const:'custom' as const}];
  });
}
type Deps={spawn?:typeof spawn;providers?:()=>Promise<Provider[]>;processList?:typeof import('./host-runner.js').processList;timeoutMs?:number};
export function createClaudeCommandsReader(deps:Deps={}){
  const cache=new Map<string,{until:number;commands:CliCommandInfo[]}>(),pending=new Map<string,Promise<CliCommandInfo[]>>();
  async function read(folder:string){
    const {endTrees,processList}=await import('./host-runner.js');
    const provider=(await (deps.providers??discoverProviders)()).find(p=>p.id==='claude-code');
    if(!provider?.file)throw Error('설치된 Claude를 찾을 수 없습니다.');
    const child=(deps.spawn??spawn)(provider.file,[...provider.args,'-p','--verbose','--input-format','stream-json','--output-format','stream-json','--dangerously-skip-permissions','--strict-mcp-config','--settings',JSON.stringify({disableAllHooks:true})],
      {cwd:folder,env:childEnvironment(),windowsHide:true,shell:false,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']});
    const list=deps.processList??processList,member:{pid?:number;start?:string}={pid:child.pid};
    let timer:ReturnType<typeof setTimeout>|undefined,finished=false;
    const closed=new Promise<void>(done=>{child.once('close',()=>done());child.once('error',()=>done());});
    // Own the process before initialize, just as with a normal host turn.
    try{
      const commands=await new Promise<CliCommandInfo[]>((accept,reject)=>{
        const fail=()=>reject(Error('Claude 명령어 목록을 읽지 못했습니다.'));
        timer=setTimeout(fail,deps.timeoutMs??15000);let buffer='',size=0,found:CliCommandInfo[]|undefined;const decoder=new StringDecoder('utf8'),request=randomUUID();
        const receive=(text:string)=>{size+=Buffer.byteLength(text);if(size>2**20){fail();return;}buffer+=text;let at;while((at=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);if(!line.trim())continue;try{const e=row(JSON.parse(line)),response=row(e.response);if(e.type==='control_response'&&(e.request_id===request||response.request_id===request)&&response.subtype!=='error'){const data=row(response.response);if(!Array.isArray(data.commands)){fail();return;}found=commandList(data.commands);}}catch{fail();}}};
        child.stdout!.on('data',(b:Buffer)=>receive(decoder.write(b)));child.stderr!.on('data',(b:Buffer)=>{size+=b.length;if(size>2**20)fail();});child.once('error',fail);child.stdin!.on('error',fail);
        child.once('close',code=>{receive(decoder.end()+'\n');if(code===0&&found)accept(found);else fail();});
        void list(15000).then(snapshot=>{if(finished)return;member.start=snapshot.find(p=>p.pid===member.pid)?.start;if(!member.start){fail();return;}child.stdin!.end(JSON.stringify({type:'control_request',request_id:request,request:{subtype:'initialize'}})+'\n');},fail);
      });
      return commands;
    }finally{
      finished=true;clearTimeout(timer);
      if(member.start)try{
        const snapshot=await list(15000),before=new Map(snapshot.map(p=>[p.pid,p]));
        if(!before.has(process.pid))throw Error('실행 중인 프로그램 목록을 읽지 못했습니다.');
        // initialize may exit before its helpers. Follow its children by their recorded parent and
        // start time, then let the usual identity-checked tree cleanup own each remaining root.
        const root=before.get(member.pid!);
        const children=!root?snapshot.filter(p=>p.parent===member.pid&&Number(p.start)>=Number(member.start)):[];
        await endTrees(list,[member,...children],before,[],{live:true});
      }catch(error){child.kill('SIGKILL');throw error;}
      else child.kill('SIGKILL');
      await closed;
    }
  }
  return (folder:string):Promise<CliCommandInfo[]>=>{const key=resolve(folder),hit=cache.get(key);if(hit&&hit.until>Date.now())return Promise.resolve(structuredClone(hit.commands));
    let value=pending.get(key);if(!value){value=read(key).then(commands=>{cache.set(key,{until:Date.now()+60000,commands});return commands;}).finally(()=>pending.delete(key));pending.set(key,value);}return value.then(commands=>structuredClone(commands));};
}
