import {useEffect,useId,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react';
import {inDesktop,updateBridge,type AppUpdateState,type ManualUpdateReason} from '../core/desktop.js';
import {useWords} from '../core/context.js';
import {updateWords} from './update-words.js';
import {createUpdateReader} from './update-reader.js';

type Rect={left:number;top:number;right:number;bottom:number};
const MARGIN=16,GAP=12,TOP_SAFE=48;
const hit=(a:Rect,b:Rect)=>a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top;
function editable(el:Element|null):HTMLElement|null{
 if(!(el instanceof HTMLElement))return null;
 if(el.tagName==='TEXTAREA'||el.isContentEditable)return el;
 if(el.tagName==='INPUT'&&!['checkbox','radio','button','submit','reset','hidden'].includes((el as HTMLInputElement).type))return el;
 return null;
}
function inputRects():Rect[]{
 const seen=new Set<Element>(),rects:Rect[]=[];
 const add=(el:Element|null)=>{
  if(!el||seen.has(el))return;seen.add(el);
  const r=el.getBoundingClientRect();
  if(r.width>0&&r.height>0)rects.push({left:r.left,top:r.top,right:r.right,bottom:r.bottom});
 };
 const active=editable(document.activeElement);
 if(active)add(active.closest('.comp, .prj-comp')??active);
 for(const comp of document.querySelectorAll('.comp'))add(comp);
 return rects;
}
function avoidInputs(view:{width:number;height:number},size:{width:number;height:number},rects:Rect[]){
 let right=MARGIN,bottom=MARGIN;
 const box=(r:number,b:number):Rect=>({left:view.width-r-size.width,top:view.height-b-size.height,right:view.width-r,bottom:view.height-b});
 for(let step=0;step<4;step++){
  const blocker=rects.find(rect=>hit(box(right,bottom),rect));if(!blocker)break;
  const above=Math.ceil(view.height-blocker.top+GAP);
  if(view.height-above-size.height>=TOP_SAFE){bottom=above;continue;}
  const leftOf=Math.ceil(view.width-blocker.left+GAP);
  if(view.width-leftOf-size.width>=MARGIN){right=leftOf;continue;}
  const below=Math.floor(view.height-(blocker.bottom+GAP+size.height));
  if(below>=MARGIN){bottom=below;continue;}
  break;
 }
 return {right,bottom};
}
const manualText=(manual:ManualUpdateReason|undefined,t:typeof updateWords.ko)=>
 manual==='location'?t.manualLocation:manual==='permission'?t.manualPermission:undefined;

const reader=createUpdateReader(()=>updateBridge()?.updateState()??Promise.resolve(undefined));
export function useUpdates(){return useSyncExternalStore(reader.subscribe,reader.snapshot,()=>undefined);}
export function UpdateSettings(){
 const state=useUpdates(),t=useWords(updateWords),[error,setError]=useState(false),noteId=useId();
 if(!inDesktop()||!state)return null;
 const run=(action:()=>Promise<AppUpdateState>,phase?:AppUpdateState['phase'])=>{setError(false);void reader.run(action,phase).catch(()=>setError(true));};
 const busy=['checking','downloading','installing'].includes(state.phase),manual=manualText(state.manual,t);
 return <div className="st-group"><h2>{t.title}</h2><div className="st-card">
  <div className="st-row"><span className="grow">{t.current(state.current)}</span><button type="button" disabled={busy} onClick={()=>run(()=>updateBridge()!.checkUpdate(),'checking')}>{t.check}</button></div>
  <div className="st-row st-check-row"><div className="grow st-text">
   <label className="st-check"><input type="checkbox" checked={state.automatic} aria-describedby={noteId} onChange={event=>run(()=>updateBridge()!.updateState(event.target.checked))}/><span>{t.automatic}</span></label>
   <div id={noteId} className="mute sm st-desc">{t.automaticNote}</div>
  </div></div>
  {state.version&&state.phase!=='current'&&<div className="st-row wrap"><span>{t.available(state.version)}</span><p style={{whiteSpace:'pre-wrap'}}>{state.notes}</p></div>}
  {manual&&<div className="st-row wrap"><p className="grow st-text" role="status">{manual}</p><button type="button" onClick={()=>run(()=>updateBridge()!.downloadUpdate())}>{t.openDownload}</button></div>}
  {!manual&&(state.phase==='available'||state.phase==='failed'&&state.version)&&<button type="button" onClick={()=>run(()=>updateBridge()!.downloadUpdate(),'downloading')}>{t.download}</button>}
  {!manual&&state.phase==='downloading'&&<div role="status">{t.downloading} <progress max={100} value={state.progress??0}/>{Math.floor(state.progress??0)}%</div>}
  {!manual&&state.phase==='downloaded'&&<button type="button" onClick={()=>run(()=>updateBridge()!.installUpdate(),'installing')}>{t.restart}</button>}
  {state.phase==='checking'&&<p role="status">{t.checking}</p>}
  {state.phase==='installing'&&<p role="status">{t.installing}</p>}
  {state.code&&<p role="status">{t[state.code]}</p>}{error&&<p role="alert">{t.requestFailed}</p>}
 </div></div>;
}
export function UpdateNotice({open}:{open:()=>void}){
 const state=useUpdates(),t=useWords(updateWords);
 return inDesktop()&&state?.version&&['available','downloading','downloaded','installing'].includes(state.phase)?<button type="button" className="sm" onClick={open}>{t.notice(state.version)}</button>:null;
}
export function UpdateToast({screen}:{screen:string}){
 const state=useUpdates(),t=useWords(updateWords),[dismissed,setDismissed]=useState<string[]>([]),[error,setError]=useState(false);
 const ref=useRef<HTMLElement>(null);
 const version=state?.version,failed=state?.phase==='failed'&&state.code==='install-failed';
 const kind=state?.phase==='downloaded'&&version?'downloaded':failed?'failed':undefined;
 const key=kind?`${kind}:${version??''}`:'';
 const shown=inDesktop()&&!!kind&&!dismissed.includes(key);
 const manual=state?manualText(state.manual,t):undefined;
 useEffect(()=>{setError(false);},[shown,key]);
 useLayoutEffect(()=>{
  if(!shown)return;
  let raf=0;
  const place=()=>{
   const el=ref.current;if(!el||el.contains(document.activeElement))return;
   const {width,height}=el.getBoundingClientRect();if(!width||!height)return;
   const pos=avoidInputs({width:innerWidth,height:innerHeight},{width,height},inputRects());
   el.style.right=`${pos.right}px`;el.style.bottom=`${pos.bottom}px`;
  };
  const soon=()=>{if(!raf)raf=requestAnimationFrame(()=>{raf=0;place();});};
  const onFocusOut=(event:FocusEvent)=>{if(!ref.current?.contains(event.relatedTarget as Node|null))place();};
  place();
  addEventListener('resize',place);document.addEventListener('focusin',place);document.addEventListener('focusout',onFocusOut);
  document.addEventListener('input',place);document.addEventListener('scroll',place,true);
  const resize=typeof ResizeObserver==='function'&&ref.current?new ResizeObserver(place):undefined;
  if(resize&&ref.current)resize.observe(ref.current);
  const main=document.querySelector('main');
  const mutate=main&&typeof MutationObserver==='function'?new MutationObserver(soon):undefined;
  if(mutate&&main)mutate.observe(main,{childList:true,subtree:true,attributes:true,attributeFilter:['class','hidden']});
  return()=>{
   if(raf)cancelAnimationFrame(raf);
   removeEventListener('resize',place);document.removeEventListener('focusin',place);document.removeEventListener('focusout',onFocusOut);
   document.removeEventListener('input',place);document.removeEventListener('scroll',place,true);
   resize?.disconnect();mutate?.disconnect();
  };
 },[shown,key,manual,screen]);
 if(!shown||!kind)return null;
 const run=(action:()=>Promise<AppUpdateState>,phase?:AppUpdateState['phase'])=>{setError(false);void reader.run(action,phase).catch(()=>setError(true));};
 return <aside ref={ref} className="upd-toast" role="region" aria-label={t.title} data-update-toast="">
  <div className="upd-toast-title">{failed?t.installFailed(version):t.ready(version!)}</div>
  {manual&&<p className="sm mute upd-toast-note" role="status">{manual}</p>}
  {error&&<p className="sm err upd-toast-note" role="alert">{t.requestFailed}</p>}
  <div className="upd-toast-actions">
   {manual
    ?<button type="button" className="pri" onClick={()=>run(()=>updateBridge()!.downloadUpdate())}>{t.openDownload}</button>
    :failed
     ?<button type="button" className="pri" onClick={()=>run(()=>updateBridge()!.downloadUpdate(),'downloading')}>{t.downloadAgain}</button>
     :<button type="button" className="pri" onClick={()=>run(()=>updateBridge()!.installUpdate(),'installing')}>{t.updateNow}</button>}
   <button type="button" className="sec" onClick={()=>setDismissed(old=>old.includes(key)?old:[...old,key])}>{t.later}</button>
  </div>
 </aside>;
}
