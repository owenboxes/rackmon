import {useEffect,useState} from 'react';
import type {UpdateState} from '../../desktop/updates.js';
type Bridge={updateState(automatic?:boolean):Promise<UpdateState>;checkUpdate():Promise<UpdateState>;downloadUpdate():Promise<UpdateState>;installUpdate():Promise<UpdateState>};
function bridge(){const value=(globalThis as {agentWorldDesktop?:Bridge}).agentWorldDesktop;return typeof value?.updateState==='function'?value:undefined;}
export function useUpdates(){
 const [state,setState]=useState<UpdateState>();
 useEffect(()=>{
  let alive=true;const read=()=>{void bridge()?.updateState().then(value=>{if(alive)setState(value);}).catch(()=>{});};
  read();const timer=setInterval(read,1000);return()=>{alive=false;clearInterval(timer);};
 },[]);return state;
}
export function UpdateSettings(){
 const state=useUpdates(),[error,setError]=useState(false);if(!state)return null;
 const run=(action:()=>Promise<unknown>)=>{setError(false);void action().catch(()=>setError(true));};
 const busy=['checking','downloading','installing'].includes(state.phase);
 return <div className="st-group"><h2>앱 업데이트</h2><div className="st-card">
  <div className="st-row"><span className="grow">현재 버전 {state.current}</span><button type="button" disabled={busy} onClick={()=>run(()=>bridge()!.checkUpdate())}>업데이트 확인</button></div>
  <label className="st-row"><input type="checkbox" checked={state.automatic} onChange={event=>run(()=>bridge()!.updateState(event.target.checked))}/>시작할 때와 하루에 한 번 업데이트 확인</label>
  {state.version&&state.phase!=='current'&&<div className="st-row wrap"><span>새 버전 {state.version}</span><p style={{whiteSpace:'pre-wrap'}}>{state.notes}</p></div>}
  {(state.phase==='available'||state.phase==='failed'&&state.version)&&<button type="button" onClick={()=>run(()=>bridge()!.downloadUpdate())}>업데이트 받기</button>}
  {state.phase==='downloading'&&<div role="status">업데이트를 받고 있어요. <progress max={100} value={state.progress??0}/>{Math.floor(state.progress??0)}%</div>}
  {state.phase==='downloaded'&&<button type="button" onClick={()=>run(()=>bridge()!.installUpdate())}>다시 시작하고 업데이트</button>}
  {state.phase==='checking'&&<p role="status">업데이트를 확인하고 있어요.</p>}
  {state.phase==='installing'&&<p role="status">작업을 마치고 업데이트를 준비하고 있어요.</p>}
  {state.message&&<p role="status">{state.message}</p>}{error&&<p role="alert">업데이트 요청을 처리하지 못했어요. 다시 시도해 주세요.</p>}
 </div></div>;
}
export function UpdateNotice({open}:{open:()=>void}){
 const state=useUpdates();return state?.version&&['available','downloading','downloaded','installing'].includes(state.phase)?<button type="button" className="sm" onClick={open}>새 업데이트 {state.version}</button>:null;
}
