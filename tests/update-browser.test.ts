import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {startFakeApi} from './fakes/app-api.js';
const edge=[process.env['PROGRAMFILES(X86)'],process.env.PROGRAMFILES,process.env.LOCALAPPDATA].map(p=>p&&join(p,'Microsoft/Edge/Application/msedge.exe')).find(p=>p&&existsSync(p));
test('update settings and shared notice follow language, stay text-only and use one state reader',{skip:!edge,timeout:30000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'f23-ui-'));await buildUi(dir);const fake=await startFakeApi({scenario:'working',staticRoot:dir});const browser=await chromium.launch({executablePath:edge});
 try{
  for(const lang of ['ko','en']){
   const context=await browser.newContext();const page=await context.newPage();const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
   await context.addInitScript({content:`localStorage.setItem('agent-world.lang',${JSON.stringify(lang)});window.f23={reads:0,state:{current:'1.0.0',automatic:true,phase:'available',version:'1.1.0',notes:'<b>text only</b>'}};window.agentWorldDesktop={pickFolder:async()=>null,updateState:async value=>{window.f23.reads++;if(value!==undefined)window.f23.state.automatic=value;return {...window.f23.state};},checkUpdate:async()=>{window.f23.state.phase='checking';return {...window.f23.state};},downloadUpdate:async()=>{window.f23.state.phase='downloaded';return {...window.f23.state};},installUpdate:async()=>{window.f23.state={...window.f23.state,phase:'failed',code:'file-invalid'};return {...window.f23.state};}};`});
   await page.goto(fake.url+'/#settings');await page.getByRole('heading',{name:lang==='ko'?'앱 업데이트':'App updates',exact:true}).waitFor();
   await page.getByRole('checkbox',{name:lang==='ko'?'새 버전을 자동으로 받기':'Download new versions automatically',exact:true}).waitFor();
   await page.getByText(lang==='ko'?'설치는 버튼을 누를 때만 합니다':'Updates are installed only when you click the button',{exact:true}).waitFor();
   assert.equal(await page.locator('.st-group b').count(),0);await page.getByText('<b>text only</b>',{exact:true}).waitFor();
   assert.equal(await page.evaluate('window.f23.reads'),1,'notice and settings share the initial read');
   await page.clock.install();await page.clock.runFor(1000);assert.equal(await page.evaluate('window.f23.reads'),1,'idle does not poll every second');
   await page.getByRole('button',{name:lang==='ko'?'업데이트 확인':'Check for updates',exact:true}).click();
   await page.clock.runFor(1000);assert.equal(await page.evaluate('window.f23.reads'),2,'busy state polls once, shared by both views');
   await page.evaluate("window.f23.state.phase='available'");await page.clock.runFor(1000);
   await page.getByRole('button',{name:lang==='ko'?'업데이트 받기':'Download update',exact:true}).click();
   await page.getByRole('button',{name:lang==='ko'?'다시 시작하고 업데이트':'Restart and update',exact:true}).click();
   await page.getByText(lang==='ko'?'실행 중인 작업은 계속돼요.':'Your running works continue.',{exact:false}).waitFor();
   await page.getByRole('button',{name:lang==='ko'?'업데이트 받기':'Download update',exact:true}).waitFor();
   assert.deepEqual(errors,[]);await context.close();
  }
 }finally{await browser.close();await fake.close();await rm(dir,{recursive:true,force:true});}
});
