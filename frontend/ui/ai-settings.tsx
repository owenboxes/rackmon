import {useId,useLayoutEffect,useRef,useState,type CSSProperties} from 'react';
import {createPortal} from 'react-dom';
import type {Agent,CatalogEntry} from '../../shared/model-settings.mjs';
import {useApp} from '../core/context.js';
import {ApiFailure,errorText} from '../core/client.js';
import {changeEffort,changeModel,effortOptions,family,modelOptions,suffix} from './model-effort-logic.js';
import {reasoningName,sameChoice,type AiChoice} from './ai-settings-logic.js';
import {aiLetter} from '../core/ai.js';
import {useLogos} from '../usage/logos.js';
export type {AiChoice} from './ai-settings-logic.js';
export type AiAgent<A extends string=string>={value:A;label:string;disabled?:boolean;reason?:string;choice?:AiChoice<A>};
export type AiModel={value:string;label:string;group?:string;disabled?:boolean;reason?:string;title?:string};
export type AiSettingsProps<A extends string>={
 choice:AiChoice<A>;agents:readonly AiAgent<A>[];catalog?:readonly Readonly<CatalogEntry>[];
 models?:readonly AiModel[]|((agent:A)=>readonly AiModel[]);onApply(next:AiChoice<A>):void|Promise<void>;
 label?:string;name?:string;disabled?:boolean;agentLocked?:string;modelLocked?:string|((choice:AiChoice<A>)=>string|undefined);
 defaultModel?:string|((agent:A)=>string|undefined);
 /** A row below the others that leads somewhere else; the box closes without saving. */
 more?:{label:string;action:string;run():void};
};
/** One transactional editor. Native dialog supplies focus containment and Escape handling. */
export function AiSettings<A extends string>({choice,agents,catalog=[],models,onApply,label,name,disabled,agentLocked,modelLocked,defaultModel,more}:AiSettingsProps<A>) {
 const {lang,api}=useApp(),ko=lang==='ko',logos=useLogos(api),trigger=useRef<HTMLButtonElement>(null),box=useRef<HTMLDialogElement>(null),heading=useId();
 const [open,setOpen]=useState(false),[draft,setDraft]=useState(choice),[initial,setInitial]=useState(choice);
 const [step,setStep]=useState<'agent'|'model'|'effort'|null>(null),[error,setError]=useState<unknown>(),[saving,setSaving]=useState(false);
 const applying=useRef(false),[position,setPosition]=useState<CSSProperties>({});
 const words={agent:ko?'에이전트':'Agent',model:ko?'모델':'Model',effort:ko?'추론 수준':'Reasoning',done:ko?'완료':'Done',back:ko?'뒤로':'Back'};
 const actual=(c:AiChoice<A>)=>c.model&&c.model!=='cli'?c.model:(typeof defaultModel==='function'?defaultModel(c.agent):defaultModel)||c.model;
 const options=(a:A)=>models?(typeof models==='function'?models(a):models):modelOptions(a as Agent,catalog,lang);
 const modelText=(c:AiChoice<A>)=>options(c.agent).find(o=>o.value===family(c.agent,c.model))?.label||c.model||(ko?'기본':'Default');
 const agentText=(c:AiChoice<A>)=>agents.find(a=>a.value===c.agent)?.label??c.agent;
 const efforts=effortOptions(draft.agent as Agent,actual(draft),catalog);
 const selectedEffort=(c:AiChoice<A>)=>c.agent==='antigravity'?suffix(actual(c))??'':c.effort==='cli'?'':c.effort;
 const summary=[agentText(choice),modelText(choice),effortOptions(choice.agent as Agent,actual(choice),catalog).length?reasoningName(selectedEffort(choice),lang):null].filter(Boolean).join(' · ');
 const reason=typeof modelLocked==='function'?modelLocked(draft):modelLocked;
 const logo=logos.get(draft.agent==='claude'?'claude-code':draft.agent);
 function close(){box.current?.close();setOpen(false);trigger.current?.focus();}
 async function apply(){
  if(applying.current)return;
  if(sameChoice(initial,draft)){close();return;}
  applying.current=true;setSaving(true);setError(undefined);
  try{await onApply(draft);close();}catch(failure){setError(failure);}finally{applying.current=false;setSaving(false);}
 }
 useLayoutEffect(()=>{
  if(!open)return;
  if(!box.current!.open)box.current!.showModal();
  if(matchMedia('(max-width:700px),(max-height:500px)').matches){setPosition({});return;}
  const rect=trigger.current!.getBoundingClientRect(),width=Math.min(328,innerWidth-24),height=box.current!.getBoundingClientRect().height;
  const below=innerHeight-12-rect.bottom-8,above=rect.top-8-12;
  const upward=below<height&&above>below;
  // Anchor once per opening. Growing a list keeps this edge and uses the space on the same side.
  setPosition({left:Math.max(12,Math.min(rect.left,innerWidth-width-12)),
   ...(upward?{bottom:innerHeight-rect.top+8}:{top:rect.bottom+8}),maxHeight:Math.max(0,upward?above:below)});
 },[open]);
 useLayoutEffect(()=>{
  if(!open)return;
  box.current!.focus();
 },[open,step]);
 function choose(value:string){
  setError(undefined);
  if(value===(step==='agent'?draft.agent:step==='model'?family(draft.agent,draft.model):selectedEffort(draft))){setStep(null);return;}
  if(step==='agent'){
   const item=agents.find(a=>a.value===value);if(!item||item.disabled)return;
   setDraft(item.choice??{agent:item.value,model:'',effort:''});
  }else if(step==='model'){
   const fallback=typeof defaultModel==='function'?defaultModel(draft.agent):defaultModel;
   const next=changeModel(draft as AiChoice<Agent>,(!value||value==='cli'?fallback:undefined)||value,catalog);
   setDraft({...next,model:draft.agent==='antigravity'?next.model:value} as AiChoice<A>);
  }
  else setDraft(changeEffort(draft as AiChoice<Agent>,value,catalog) as AiChoice<A>);
  setStep(null);
 }
 let list:readonly AiModel[]=step==='agent'?agents.map(a=>({...a,title:a.reason})):step==='model'?options(draft.agent):
  [{value:'',label:reasoningName('',lang)},...efforts.map(value=>({value,label:reasoningName(value,lang)}))];
 const selected=step==='agent'?draft.agent:step==='model'?family(draft.agent,draft.model):selectedEffort(draft);
 if(step&&selected&&!list.some(o=>o.value===selected))list=[{value:selected,label:step==='model'?modelText(draft):selected},...list];
 const row=(key:'agent'|'model'|'effort',value:string,locked?:string)=><div className="ai-setting-row" key={key}>
  <button type="button" disabled={!!locked||saving} onClick={()=>{setStep(key);setError(undefined);}} aria-label={words[key]}>
   <span>{words[key]}</span><span className="ai-setting-value" title={key==='model'?draft.model:undefined}>{value}</span>{!locked&&<span aria-hidden="true">›</span>}
  </button>{locked&&<small className="mute">{locked}</small>}
 </div>;
 return <>
  <button type="button" className="ai-settings-trigger sec" ref={trigger} disabled={disabled} aria-label={label??(ko?'AI 설정':'AI settings')} aria-haspopup="dialog" aria-expanded={open}
   title={summary} onClick={()=>{setDraft({...choice});setInitial({...choice});setStep(null);setError(undefined);setOpen(true);}}>
   <span className="ai-setting-summary">{summary}</span><span className="ai-setting-chevron" aria-hidden="true" />
  </button>
  {open&&createPortal(<dialog ref={box} className="ai-settings-box" style={position} aria-labelledby={heading} tabIndex={-1}
   onCancel={event=>{event.preventDefault();if(!saving)close();}} onClick={event=>{
    if(event.target!==event.currentTarget)return;const r=event.currentTarget.getBoundingClientRect();
    if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)void apply();
   }}>
   <div className="ai-setting-head">
    {step?<button type="button" aria-label={words.back} disabled={saving} onClick={()=>setStep(null)}>‹</button>:<span className="ai-setting-logo" aria-hidden="true">{logo?<svg viewBox="0 0 40 40" width="32" height="32">{(['light','dark'] as const).map(theme=><image key={theme} className={'usage-logo-'+theme} href={logo[theme]} x={logo.x} y={logo.y} width={logo.size} height={logo.size} />)}</svg>:aiLetter(draft.agent,agentText(draft))}</span>}
    <h2 id={heading}>{step?words[step]:name??agentText(draft)}</h2>
    <button type="button" className="pri ai-setting-done" aria-label={words.done} disabled={saving} onClick={()=>void apply()}>✓</button>
   </div>
   {step?<div className="ai-setting-options" role="group" aria-label={words[step]}>
    {list.map((item,index)=><div key={item.value}>
     {item.group&&item.group!==list[index-1]?.group&&<div className="ai-setting-group mute">{item.group}</div>}
     <button type="button" aria-pressed={item.value===selected} disabled={item.disabled||saving} title={item.title??item.value} onClick={()=>choose(item.value)}>
      <span>{item.label}{item.reason&&<small>{item.reason}</small>}</span><span aria-hidden="true">{item.value===selected?'✓':''}</span>
     </button>
    </div>)}
   </div>:<div className="ai-setting-rows">
    {row('agent',agentText(draft),agentLocked)}{row('model',modelText(draft),reason)}
    {efforts.length>0&&row('effort',reasoningName(selectedEffort(draft),lang),reason)}
    {more&&<div className="ai-setting-row"><button type="button" disabled={saving} aria-label={`${more.label} ${more.action}`} onClick={()=>{close();more.run();}}>
     <span>{more.label}</span><span className="ai-setting-value">{more.action}</span><span aria-hidden="true">›</span>
    </button></div>}
   </div>}
   {saving&&<div className="mute sm" role="status">{ko?'저장 중…':'Saving…'}</div>}
   {error!==undefined&&<div className="err sm" role="alert">{error instanceof ApiFailure?errorText(error,lang):error instanceof Error?error.message:ko?'변경을 저장하지 못했습니다.':'Could not save changes.'}</div>}
  </dialog>,document.body)}
 </>;
}
