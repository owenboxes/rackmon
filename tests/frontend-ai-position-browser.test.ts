import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {startFakeApi,FAKE_PROJECT} from './fakes/app-api.js';
test('AI box keeps its opening edge and scrolls lists; Chat sizes to content while task panel fills',async t=>{
 const dist=await mkdtemp(join(tmpdir(),'u2b-ui-')),shots=join(tmpdir(),'q','u2b-shots');await mkdir(shots,{recursive:true});
 await buildUi(dist);const fake=await startFakeApi({scenario:'working',staticRoot:dist}),browser=await chromium.launch({channel:'msedge'});
 t.after(async()=>{await browser.close();await fake.close();await rm(dist,{recursive:true,force:true});});
 const page=await browser.newPage({viewport:{width:1280,height:900},reducedMotion:'reduce'});
 await page.addInitScript(()=>localStorage.setItem('agent-world.lang','ko'));await page.goto(fake.url);
 const trigger=page.locator('.chat .ai-settings-trigger'),box=page.getByRole('dialog');
 await page.waitForFunction(()=>document.querySelector('.ai-settings-trigger')?.textContent?.includes('Opus 5.6'));
 assert.ok((await trigger.boundingBox())!.width<350);
 for(const [theme,top] of [['light',180],['dark',700]] as const){
  await page.evaluate(({theme,top})=>{
   document.documentElement.dataset.theme=theme;
   Object.assign(document.querySelector<HTMLElement>('.chat .ai-settings-trigger')!.style,{position:'fixed',top:top+'px',left:'400px',zIndex:'2'});
  },{theme,top});
  await trigger.click();const before=(await box.boundingBox())!;
  const side=before.y>=top+36?'below':'above';assert.equal(side,top===180?'below':'above');
  const style=await box.evaluate(e=>({outline:getComputedStyle(e).outlineStyle,shadow:getComputedStyle(e).boxShadow,focused:e===document.activeElement}));
  assert.equal(style.outline,'none');assert.equal(style.focused,true);assert.ok(style.shadow.startsWith('rgba(0, 0, 0,'),style.shadow);
  await page.screenshot({path:join(shots,`chat-box-${theme}.png`)});
  await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>getComputedStyle(document.activeElement!).outlineStyle),'solid');
  await box.getByRole('button',{name:'모델',exact:true}).click();const after=(await box.boundingBox())!;
  assert.ok(Math.abs(side==='below'?before.y-after.y:before.y+before.height-after.y-after.height)<1,JSON.stringify({side,before,after}));
  const list=box.locator('.ai-setting-options');assert.equal(await list.evaluate(e=>getComputedStyle(e).overflowY),'auto');
  assert.ok(after.y>=11&&after.y+after.height<=889);
  assert.ok(await list.evaluate(e=>e.scrollHeight>e.clientHeight));
  if(theme==='dark')await page.screenshot({path:join(shots,'model-list.png')});
  await box.getByRole('button',{name:'뒤로',exact:true}).click();const back=(await box.boundingBox())!;
  assert.ok(Math.abs(side==='below'?before.y-back.y:before.y+before.height-back.y-back.height)<1);
  await box.press('Escape');
 }
 await trigger.evaluate(e=>e.removeAttribute('style'));
 const summary=trigger.locator('.ai-setting-summary'),text=await summary.textContent();
 await summary.evaluate(e=>e.textContent='Very long model and reasoning setting '.repeat(10));
 assert.ok((await trigger.boundingBox())!.width<=381);
 assert.ok(await summary.evaluate(e=>e.scrollWidth>e.clientWidth&&getComputedStyle(e).textOverflow==='ellipsis'));
 await summary.evaluate((e,text)=>e.textContent=text,text);
 for(const theme of ['light','dark']){
  await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);await trigger.click();
  await page.screenshot({path:join(shots,`chat-box-${theme}.png`)});
  if(theme==='dark'){
   await box.getByRole('button',{name:'모델',exact:true}).click();
   await page.screenshot({path:join(shots,'model-list.png')});
  }
  await box.press('Escape');
 }
 await page.goto(fake.url+'/#run/'+FAKE_PROJECT+'/'+encodeURIComponent('goal:g-run'));
 await page.getByRole('group',{name:'api 작업',exact:true}).getByRole('button').first().click();
 const button=page.locator('.rn-panel .ai-settings-trigger'),container=page.locator('.rn-model');
 assert.ok(Math.abs((await button.boundingBox())!.width-(await container.boundingBox())!.width)<=1);
});
