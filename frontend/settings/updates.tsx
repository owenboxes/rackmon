import {useState,useSyncExternalStore} from 'react';
import type {UpdateState} from '../../desktop/updates.js';
import {useWords} from '../core/context.js';
import {updateWords} from './update-words.js';
import {createUpdateReader} from './update-reader.js';
type Bridge={updateState(automatic?:boolean):Promise<UpdateState>;checkUpdate():Promise<UpdateState>;downloadUpdate():Promise<UpdateState>;installUpdate():Promise<UpdateState>};
function bridge(){const value=(globalThis as {agentWorldDesktop?:Bridge}).agentWorldDesktop;return typeof value?.updateState==='function'?value:undefined;}
const reader=createUpdateReader(()=>bridge()?.updateState()??Promise.resolve(undefined));
export function useUpdates(){return useSyncExternalStore(reader.subscribe,reader.snapshot,()=>undefined);}
export function UpdateSettings(){
 const state=useUpdates(),t=useWords(updateWords),[error,setError]=useState(false);if(!state)return null;
 const run=(action:()=>Promise<UpdateState>,phase?:UpdateState['phase'])=>{setError(false);void reader.run(action,phase).catch(()=>setError(true));};
 const busy=['checking','downloading','installing'].includes(state.phase);
 return <div className="st-group"><h2>{t.title}</h2><div className="st-card">
  <div className="st-row"><span className="grow">{t.current(state.current)}</span><button type="button" disabled={busy} onClick={()=>run(()=>bridge()!.checkUpdate(),'checking')}>{t.check}</button></div>
  <label className="st-row"><input type="checkbox" checked={state.automatic} onChange={event=>run(()=>bridge()!.updateState(event.target.checked))}/>{t.automatic}</label>
  {state.version&&state.phase!=='current'&&<div className="st-row wrap"><span>{t.available(state.version)}</span><p style={{whiteSpace:'pre-wrap'}}>{state.notes}</p></div>}
  {(state.phase==='available'||state.phase==='failed'&&state.version)&&<button type="button" onClick={()=>run(()=>bridge()!.downloadUpdate(),'downloading')}>{t.download}</button>}
  {state.phase==='downloading'&&<div role="status">{t.downloading} <progress max={100} value={state.progress??0}/>{Math.floor(state.progress??0)}%</div>}
  {state.phase==='downloaded'&&<button type="button" onClick={()=>run(()=>bridge()!.installUpdate(),'installing')}>{t.restart}</button>}
  {state.phase==='checking'&&<p role="status">{t.checking}</p>}
  {state.phase==='installing'&&<p role="status">{t.installing}</p>}
  {state.code&&<p role="status">{t[state.code]}</p>}{error&&<p role="alert">{t.requestFailed}</p>}
 </div></div>;
}
export function UpdateNotice({open}:{open:()=>void}){
 const state=useUpdates(),t=useWords(updateWords);return state?.version&&['available','downloading','downloaded','installing'].includes(state.phase)?<button type="button" className="sm" onClick={open}>{t.notice(state.version)}</button>:null;
}
