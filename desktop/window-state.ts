// Where the window was, whether it was maximised, and the theme its frame had. A bad file only means a fresh window.
import {mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {isTheme,type Theme} from './theme.js';
export type Bounds={x:number;y:number;width:number;height:number};
export type WindowState={bounds?:Bounds;maximized:boolean;theme:Theme};
// Under 780px wide the desktop app keeps its own frame; under 501px high the screens would turn into the phone layout.
export const MINIMUM={width:720,height:540};
export const DEFAULT_SIZE={width:1280,height:850};

const whole=(value:unknown)=>Number.isSafeInteger(value)&&Math.abs(value as number)<100000;
export function parseState(text:string):WindowState{
 let saved:{bounds?:Partial<Bounds>;maximized?:unknown;theme?:unknown}={};
 try{const value=JSON.parse(text);if(value&&typeof value==='object')saved=value;}catch{}
 const b=saved.bounds,valid=!!b&&[b.x,b.y,b.width,b.height].every(whole)&&b.width!>0&&b.height!>0;
 return {...(valid?{bounds:{x:b.x!,y:b.y!,width:b.width!,height:b.height!}}:{}),maximized:saved.maximized===true,theme:isTheme(saved.theme)?saved.theme:'system'};
}
// areas: the work areas of the screens there are now, the primary one first. Without x and y the window is centred.
export function placement(saved:Bounds|undefined,areas:Bounds[]):{x?:number;y?:number;width:number;height:number}{
 const fit=(value:number,least:number,most:number)=>Math.min(Math.max(value,least),most);
 // Back where it was only if enough of its title bar can be grabbed on some screen.
 const area=saved&&areas.find(a=>Math.min(saved.x+Math.max(saved.width,MINIMUM.width),a.x+a.width)-Math.max(saved.x,a.x)>=120&&saved.y>=a.y-8&&saved.y<=a.y+a.height-40);
 if(saved&&area)return {x:saved.x,y:saved.y,width:fit(saved.width,MINIMUM.width,area.width),height:fit(saved.height,MINIMUM.height,area.height)};
 const first=areas[0]!;
 return {width:Math.min(DEFAULT_SIZE.width,first.width),height:Math.min(DEFAULT_SIZE.height,first.height)};
}
export function readState(file:string):WindowState{
 let text='';try{text=readFileSync(file,'utf8');}catch{}
 return parseState(text);
}
export function writeState(file:string,state:WindowState){
 mkdirSync(dirname(file),{recursive:true});
 writeFileSync(file+'.tmp',JSON.stringify(state));
 renameSync(file+'.tmp',file);
}
