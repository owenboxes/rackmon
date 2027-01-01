// The frame's colours, the page's one call that changes them, and the start and failure pages. No electron import, so it is tested alone.
import {trustedCaller} from './folder.js';
import {PRODUCT} from './product.js';
export type Theme='system'|'dark'|'light';
export const isTheme=(value:unknown):value is Theme=>value==='system'||value==='dark'||value==='light';
// --side and --ink of frontend/base.css (tests/frame.test.ts compares them).
export const overlay=(dark:boolean)=>({color:dark?'#17191a':'#eff1f1',symbolColor:dark?'#eceeee':'#1a1d1e',height:40});

type Caller=Parameters<typeof trustedCaller>[0];
type Contents=Parameters<typeof trustedCaller>[1];
export function themeReceiver({contents,origin,apply}:{contents:()=>Contents;origin:()=>string;apply:(theme:Theme)=>void}){
 return async(event:Caller,argument:unknown):Promise<void>=>{
  if(!trustedCaller(event,contents(),origin()))throw Error('theme: caller refused');
  if(!isTheme(argument))throw Error('theme: argument refused');
  apply(argument);
 };
}
// Only our own fixed sentences go in. The bar drags the window; Windows draws the buttons over its right end, a mac over its left.
export function statusPage(heading:string,body:string):string{
 return 'data:text/html;charset=utf-8,'+encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>${PRODUCT}</title><style>
:root{color-scheme:light dark}body{margin:0;font:14px/1.6 "Segoe UI","Malgun Gothic",sans-serif;background:light-dark(#fff,#1f2223);color:light-dark(#1a1d1e,#eceeee)}
header{height:40px;display:flex;align-items:center;padding-left:calc(env(titlebar-area-x,0px) + 14px);font-weight:600;background:light-dark(#eff1f1,#17191a);-webkit-app-region:drag;user-select:none}
main{padding:28px}h1{font-size:20px;margin:0 0 8px}p{margin:0;white-space:pre-line;color:light-dark(#5f676a,#9da4a6)}
</style><header>${PRODUCT}</header><main><h1>${heading}</h1><p>${body}</p></main>`);
}
