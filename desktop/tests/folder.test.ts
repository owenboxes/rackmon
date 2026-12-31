import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {firstFolder,folderPicker,startArgument,trustedCaller} from '../folder.js';
const origin='http://127.0.0.1:4310';
const frame={url:origin+'/#chat'},contents={mainFrame:frame};
const caller={sender:contents,senderFrame:frame};

test('only the main frame of our window at the current local origin may ask',()=>{
 assert.equal(trustedCaller(caller,contents,origin),true);
 const other={mainFrame:frame};
 assert.equal(trustedCaller({sender:other,senderFrame:frame},contents,origin),false,'another window');
 assert.equal(trustedCaller({sender:contents,senderFrame:{url:frame.url}},contents,origin),false,'a subframe');
 assert.equal(trustedCaller({sender:contents,senderFrame:null},contents,origin),false,'a frame that is gone');
 assert.equal(trustedCaller(caller,undefined,origin),false,'no window');
 assert.equal(trustedCaller(caller,contents,''),false,'the service is not ready or has failed');
 for(const url of ['https://example.com/','http://127.0.0.1:4311/','data:text/html,x','about:blank']){
  const at={url},window={mainFrame:at};
  assert.equal(trustedCaller({sender:window,senderFrame:at},window,origin),false,url);
 }
});
test('the argument is nothing, {} or {start: text}',()=>{
 assert.equal(startArgument(undefined),undefined);
 assert.equal(startArgument({}),undefined);
 assert.equal(startArgument({start:undefined}),undefined);
 assert.equal(startArgument({start:'C:\\a'}),'C:\\a');
 for(const value of [null,'C:\\a',1,[],{start:1},{start:null},{start:'a\0b'},{start:'x'.repeat(40000)},{start:'C:\\a',properties:['openFile']},{title:'x'}])
  assert.throws(()=>startArgument(value),/refused/,JSON.stringify(value)?.slice(0,60));
});
test('the first folder shown is only an existing absolute folder',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-pick-'));
 try{
  await mkdir(join(dir,'inside'));await writeFile(join(dir,'file.txt'),'x');
  assert.equal(await firstFolder(join(dir,'inside')),join(dir,'inside'));
  assert.equal(await firstFolder(dir.replaceAll('\\','/')+'/inside'),join(dir,'inside'),'the dialog gets the native form');
  for(const value of [undefined,'','inside','.','\\Windows','/Windows','C:',join(dir,'file.txt'),join(dir,'missing')])assert.equal(await firstFolder(value),undefined,String(value));
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('one dialog at a time: a second request is refused, cancel is null, and a failure frees the next',async()=>{
 const shown:(string|undefined)[]=[];
 let answer:(value:{canceled:boolean;filePaths:string[]})=>void=()=>{},fail:(error:Error)=>void=()=>{};
 const pick=folderPicker({contents:()=>contents,origin:()=>origin,show:start=>{shown.push(start);return new Promise((accept,reject)=>{answer=accept;fail=reject;});}});
 const opened=async()=>{const count=shown.length;while(shown.length===count)await new Promise(done=>setImmediate(done));};
 let wait=opened();const first=pick(caller,{});
 await assert.rejects(pick(caller,{}),/already open/);
 await wait;answer({canceled:false,filePaths:['C:\\picked']});
 assert.equal(await first,'C:\\picked');
 wait=opened();const cancelled=pick(caller);await wait;answer({canceled:true,filePaths:['C:\\ignored']});
 assert.equal(await cancelled,null);
 wait=opened();const broken=pick(caller);await wait;fail(Error('no dialog'));
 await assert.rejects(broken,/no dialog/);
 wait=opened();const again=pick(caller);await wait;answer({canceled:false,filePaths:[]});
 assert.equal(await again,null);
});
test('a refused caller or argument opens no dialog',async()=>{
 let shown=0;
 const pick=folderPicker({contents:()=>contents,origin:()=>origin,show:async()=>{shown++;return {canceled:true,filePaths:[]};}});
 await assert.rejects(pick({sender:{},senderFrame:frame},{}),/refused/);
 await assert.rejects(pick(caller,{start:5}),/refused/);
 assert.equal(shown,0);
});
