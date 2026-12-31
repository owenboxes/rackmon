// The window frame without Electron: the theme call, its colours, the start and failure pages, the remembered place and port.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {overlay,statusPage,themeReceiver,type Theme} from '../theme.js';
import {parseState,placement,readState,writeState,MINIMUM,DEFAULT_SIZE} from '../window-state.js';
import {reusablePort} from '../port.js';
import {keepLoginEntry,OLD_LOGIN_NAME} from '../background.js';
import {PRODUCT} from '../product.js';
import {PRODUCT as screens} from '../../frontend/core/product.js';

const origin='http://127.0.0.1:4310';
const frame={url:origin+'/#chat'},contents={mainFrame:frame},caller={sender:contents,senderFrame:frame};

test('the theme call takes one of three words from our own window only',async()=>{
 const applied:Theme[]=[];
 const receive=themeReceiver({contents:()=>contents,origin:()=>origin,apply:theme=>applied.push(theme)});
 for(const theme of ['system','dark','light'])await receive(caller,theme);
 assert.deepEqual(applied,['system','dark','light']);
 for(const value of [undefined,'','Dark','#000000',{color:'red'},['dark'],1])await assert.rejects(receive(caller,value),/argument refused/,String(value));
 await assert.rejects(receive({sender:{},senderFrame:frame},'dark'),/caller refused/);
 await assert.rejects(receive({sender:contents,senderFrame:{url:frame.url}},'dark'),/caller refused/);
 await assert.rejects(themeReceiver({contents:()=>contents,origin:()=>'',apply:()=>{}})(caller,'dark'),/caller refused/);
 assert.equal(applied.length,3);
});
test('the Windows buttons have the colours of the screens, and both names agree',async()=>{
 const css=await readFile('../frontend/base.css','utf8');
 const pair=(name:string)=>{const [,light,dark]=new RegExp(`--${name}:light-dark\\((#[0-9a-f]+),(#[0-9a-f]+)\\)`).exec(css)!;return {light,dark};};
 const side=pair('side'),ink=pair('ink');
 assert.deepEqual(overlay(true),{color:side.dark,symbolColor:ink.dark,height:40});
 assert.deepEqual(overlay(false),{color:side.light,symbolColor:ink.light,height:40});
 assert.equal(PRODUCT,screens);
});
test('the start and failure pages share the look, drag by their bar and carry their words',async()=>{
 const url=statusPage('실행 오류','다시 열어 주세요.\nQuit and reopen.'),html=decodeURIComponent(url.slice(url.indexOf(',')+1));
 assert.ok(url.startsWith('data:text/html;charset=utf-8,'));
 assert.ok(html.includes('<h1>실행 오류</h1>')&&html.includes('Quit and reopen.')&&html.includes(PRODUCT));
 assert.match(html,/header\{[^}]*height:40px[^}]*-webkit-app-region:drag/);
 assert.match(html,/color-scheme:light dark/);
 // Its colours are the screens' own.
 const css=await readFile('../frontend/base.css','utf8'),ours=new Set(css.match(/light-dark\(#[0-9a-f]+,#[0-9a-f]+\)/g));
 for(const used of html.match(/light-dark\([^)]+\)/g)!)assert.ok(ours.has(used),used);
});
const screen={x:0,y:0,width:1920,height:1040},second={x:1920,y:0,width:1280,height:1000};
test('the window comes back where it was, never off screen',()=>{
 const kept={x:100,y:80,width:1100,height:700};
 assert.deepEqual(placement(kept,[screen]),kept);
 assert.deepEqual(placement({...kept,x:2000},[screen,second]),{...kept,x:2000},'on the second screen');
 assert.deepEqual(placement({...kept,x:2000},[screen]),DEFAULT_SIZE,'that screen is gone: centred on the first');
 for(const bounds of [{...kept,y:-500},{...kept,y:2000},{...kept,x:-1050},{...kept,x:1900}])assert.deepEqual(placement(bounds,[screen]),DEFAULT_SIZE,JSON.stringify(bounds));
 assert.deepEqual(placement({x:0,y:0,width:5000,height:3000},[screen]),screen,'no larger than the screen');
 assert.deepEqual(placement({x:10,y:10,width:100,height:100},[screen]),{x:10,y:10,...MINIMUM});
 assert.deepEqual(placement(undefined,[{x:0,y:0,width:1000,height:700}]),{width:1000,height:700});
 assert.equal(MINIMUM.width,720);assert.ok(MINIMUM.height>500,'below 501px the screens would turn into the phone layout');
});
test('a broken or odd state file means a fresh window; a good one is kept whole',async()=>{
 const fresh={maximized:false,theme:'system'};
 for(const text of ['','x','null','[]','{"theme":"red","maximized":"yes","bounds":{"x":1}}','{"bounds":{"x":0,"y":0,"width":-5,"height":10}}','{"bounds":{"x":1e99,"y":0,"width":900,"height":600}}'])
  assert.deepEqual(parseState(text),fresh,text);
 const dir=await mkdtemp(join(tmpdir(),'aw-state-'));
 try{
  const file=join(dir,'deeper','window.json'),state={bounds:{x:5,y:6,width:900,height:600},maximized:true,theme:'dark' as const};
  assert.deepEqual(readState(file),fresh);
  writeState(file,state);writeState(file,state);
  assert.deepEqual(readState(file),state);
  assert.deepEqual(await readdir(join(dir,'deeper')),['window.json']);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('the last port is used again while it is free, so what the screens remember stays',async()=>{
 for(const text of ['','x','0','80','70000','12.5'])assert.equal(await reusablePort(text),0,text);
 const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
 const {port}=server.address() as {port:number};
 assert.equal(await reusablePort(String(port)),0,'taken');
 await new Promise<void>(done=>server.close(()=>done()));
 assert.equal(await reusablePort(port+'\n'),port);
});
test('an old autostart entry moves to the new name, keeping its off switch; without one nothing is written',()=>{
 const writes:unknown[]=[];
 const fake=(items:{name:string;path:string;scope:string;enabled:boolean}[])=>({getLoginItemSettings:()=>({openAtLogin:false,launchItems:items}),setLoginItemSettings:(value:unknown)=>writes.push(value)});
 keepLoginEntry(fake([]),'app.exe');keepLoginEntry(fake([{name:'org.agentworld.desktop',path:'app.exe',scope:'user',enabled:true},{name:OLD_LOGIN_NAME,path:'app.exe',scope:'machine',enabled:true}]),'app.exe');
 // Another copy's entry (a test copy, say) stays as it is.
 keepLoginEntry(fake([{name:OLD_LOGIN_NAME,path:'C:\\installed\\app.exe',scope:'user',enabled:true}]),'app.exe');
 assert.deepEqual(writes,[]);
 keepLoginEntry(fake([{name:OLD_LOGIN_NAME,path:'APP.exe',scope:'user',enabled:false}]),'app.exe');
 assert.deepEqual(writes,[{path:'app.exe',args:['--hidden'],openAtLogin:true,enabled:false},{openAtLogin:false,name:OLD_LOGIN_NAME}]);
});
