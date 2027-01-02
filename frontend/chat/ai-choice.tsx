import type {ProviderId} from '../../shared/workplace.js';
import type {Agent,SettingEffort} from '../../shared/model-settings.mjs';
import {useApp,useLoad,useWords} from '../core/context.js';
import {AI_NAMES} from '../core/auth.js';
import {AiSettings,type AiAgent,type AiChoice,type AiModel} from '../ui/ai-settings.js';
import {modelOptions} from '../ui/model-effort-logic.js';
import {Failed} from '../ui/index.js';
import {blockedBy} from './logic.js';
import {words} from './words.js';
export type ChatAgent='claude'|'codex'|'antigravity'|'local';
const providerOf={claude:'claude-code',codex:'codex',antigravity:'antigravity'} as const;
export function ChatAiSettings({provider,localModel,localModels,noModels,onProvider,onLocal,agentLocked,modelLocked,disabled}: {
 provider?:ProviderId;localModel?:string;localModels:string[];/** No model is downloaded here: the box offers to get one. */noModels?:boolean;onProvider(value:ProviderId):void;onLocal(value:string):void;
 agentLocked?:string;modelLocked?:string;disabled?:boolean;
}) {
 const {api,lang,snapshot,auth,navigate}=useApp(),t=useWords(words),settings=useLoad('models',()=>api.call('GET /api/workplace/model-settings'));
 const catalog=settings.data?.catalog??[];
 const choiceFor=(agent:ChatAgent):AiChoice<ChatAgent>=>agent==='local'?{agent,model:localModel||localModels[0]||'',effort:''}:{
  agent,model:settings.data?.policy.agents?.[agent]?.model??settings.data?.next[agent].model??'cli',
  effort:settings.data?.policy.agents?.[agent]?.effort??settings.data?.next[agent].effortArg??'',
 };
 const selected:ChatAgent=localModel!==undefined?'local':provider==='claude-code'?'claude':provider??'claude';
 const agents:AiAgent<ChatAgent>[]=(snapshot?.providers??[]).map(p=>{
  const why=blockedBy(p,auth.status[p.id]),agent=p.id==='claude-code'?'claude':p.id;
  return {value:agent,label:AI_NAMES[p.id],disabled:!!why,reason:why?t[why]:undefined,choice:choiceFor(agent)};
 });
 if(localModels.length||selected==='local')agents.push({value:'local',label:t.thisPc,choice:choiceFor('local')});
 const models=(agent:ChatAgent):AiModel[]=>agent==='local'?localModels.map(value=>({value,label:value,group:t.localModels})):
  modelOptions(agent,catalog,lang);
 async function apply(next:AiChoice<ChatAgent>){
  const focus=()=>requestAnimationFrame(()=>document.querySelector<HTMLButtonElement>('.chat .ai-settings-trigger')?.focus());
  if(next.agent==='local'){onLocal(next.model);focus();return;}
  await api.call('POST /api/workplace/model-settings',{request:{kind:'agent',agent:next.agent as Agent,model:next.model,effort:(next.effort||'cli') as SettingEffort}});
  await settings.reload();onProvider(providerOf[next.agent]);focus();
 }
 return <>
  <AiSettings choice={choiceFor(selected)} agents={agents} catalog={catalog} models={models} onApply={apply} disabled={disabled}
   more={noModels?{label:t.computerModels,action:t.get,run:()=>navigate({view:'models'})}:undefined}
   agentLocked={agentLocked} modelLocked={choice=>modelLocked||(choice.agent!=='local'&&!settings.data?.available?(lang==='ko'?'모델 설정을 불러오지 못했습니다.':'Model settings are unavailable.'):undefined)}
   defaultModel={agent=>agent==='local'?undefined:settings.data?.next[agent].model} />
  {settings.error!==undefined&&<Failed error={settings.error} retry={()=>void settings.reload()} />}
 </>;
}
