// Chat with a model on this PC, in the installed Edge against the fake server. AW_SHOTS=<folder> also saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-ui-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

async function open(t: TestContext, scenario: Scenario, {local = '', width = 1200} = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs: 600});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height: 800}, colorScheme: 'dark', locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  await context.addInitScript(value => {localStorage.setItem('agent-world.lang', 'ko'); if (value) localStorage.setItem('agent-world.local-model', value);}, local);
  const page = await context.newPage(), errors: string[] = [], sent: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  page.on('request', request => {if (request.method() === 'POST') sent.push(new URL(request.url()).pathname);});
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(fake.url + '/');
  return {fake, page, sent};
}
async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.screenshot({path: join(folder, name + '.png')});
}
const sees = (page: Page, text: string | RegExp) => page.getByText(text).first().waitFor();

test('a model of this PC is picked from its own group, answers, and is listed, continued, renamed and deleted like other chats', {skip}, async t => {
  const {page, sent} = await open(t, 'working');
  const ai = page.getByRole('button', {name:'AI 설정',exact:true});
  await ai.click();const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'에이전트',exact:true}).click();await dialog.getByRole('button',{name:'이 컴퓨터',exact:true}).click();
  await dialog.getByRole('button',{name:'모델',exact:true}).click();
  const names = await dialog.locator('.ai-setting-options button>span:first-child').allTextContents();
  assert.ok(names.length && !names.some(name => name.startsWith('lmstudio')), names.join());
  await dialog.locator('.ai-setting-options button').first().click();await dialog.getByRole('button',{name:'완료',exact:true}).click();await dialog.waitFor({state:'detached'});
  await sees(page, '이 대화는 이 컴퓨터에만 저장됩니다.');
  assert.ok((await ai.textContent())!.includes('이 컴퓨터'));
  await shot(page, 'local-01-new');
  await page.locator('textarea').fill('이 컴퓨터에서 답해 줘');
  await page.locator('.composer button.pri:enabled').click();
  await page.getByRole('button', {name: '중지'}).waitFor();
  await page.waitForURL(/#chat\/[0-9a-f-]+$/);
  await sees(page, '이 컴퓨터의 가짜 답입니다.');
  await sees(page, '토큰: 입력 12 · 출력 7 · 0원');
  await ai.click();assert.ok(await dialog.getByRole('button',{name:'에이전트',exact:true}).isDisabled());await dialog.press('Escape');
  assert.equal(await page.getByText('이 대화는 이 컴퓨터에만').count(), 0);
  assert.ok(!sent.some(path => path.includes('desk-chat')), sent.join());
  await shot(page, 'local-02-answer');

  await page.reload();
  await sees(page, '이 컴퓨터의 가짜 답입니다.');
  await page.locator('textarea').fill('두 번째');
  await page.locator('textarea').press('Enter');
  await page.getByRole('button', {name: '중지'}).click();
  await sees(page, '중지했습니다. 끝까지 쓴 답이 아닙니다.');
  await shot(page, 'local-03-stopped');

  // The same list, menu and confirmation as other chats.
  await page.getByRole('button', {name: '이 컴퓨터에서 답해 줘 메뉴'}).click();
  await page.getByRole('button', {name: '이름 바꾸기'}).click();
  await page.getByLabel('대화 이름').fill('내 컴퓨터 대화');
  await page.getByLabel('대화 이름').press('Enter');
  await page.getByRole('button', {name: '내 컴퓨터 대화 메뉴'}).click();
  await page.getByRole('button', {name: '삭제'}).click();
  await sees(page, '"내 컴퓨터 대화" 대화를 목록에서 지웁니다.');
  await page.getByRole('dialog').getByRole('button', {name: '삭제'}).click();
  await page.getByRole('button', {name: '내 컴퓨터 대화 메뉴'}).waitFor({state: 'detached'});
  await sees(page, '무엇을 도와드릴까요?');
});

test('with no model on this PC there is no link under the box; the AI box leads to the model screen', {skip}, async t => {
  const {page} = await open(t, 'empty');
  await page.getByRole('button', {name: 'AI 설정', exact: true}).waitFor();
  assert.equal(await page.locator('.composer a').count(), 0);
  assert.equal(await page.locator('.composer optgroup').count(), 0);
  await shot(page, 'local-04-none');
  await page.getByRole('button', {name: 'AI 설정', exact: true}).click();
  await page.getByRole('dialog').getByRole('button', {name: '이 컴퓨터의 모델 받기'}).click();
  await page.waitForURL(/#models$/);
});

test('a choice of this PC never turns into a cloud message when Ollama is gone', {skip}, async t => {
  const {page} = await open(t, 'empty', {local: 'qwen3.5:9b'});
  await sees(page, 'Ollama에 연결할 수 없습니다.');
  await page.locator('textarea').fill('밖으로 나가면 안 되는 말');
  assert.ok((await page.getByRole('button',{name:'AI 설정',exact:true}).textContent())!.includes('이 컴퓨터'));
  assert.ok(await page.locator('.composer button.pri').isDisabled());
  await shot(page, 'local-05-off');
  // Only the user's own choice goes back to a cloud AI.
  await page.getByRole('button',{name:'AI 설정',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'에이전트',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Claude',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'완료',exact:true}).click();
  await page.locator('.composer button.pri:enabled').waitFor();
  assert.equal(await page.locator('textarea').inputValue(), '밖으로 나가면 안 되는 말');
});

test('a saved chat whose model was deleted says so and does not move to another model by itself', {skip}, async t => {
  const {fake, page} = await open(t, 'working', {local: 'granite4.2:3b'});
  await sees(page, '이 대화는 이 컴퓨터에만 저장됩니다.');
  await page.locator('textarea').fill('질문');
  await page.locator('.composer button.pri:enabled').click();
  await sees(page, '이 컴퓨터의 가짜 답입니다.');
  // The model screen deletes it; coming back reads the list again.
  await page.getByRole('link', {name: '모델'}).or(page.getByRole('button', {name: '모델', exact: true})).first().click();
  await page.waitForURL(/#models$/);
  const removed = await fetch(fake.url + '/api/models/delete', {method: 'POST', body: JSON.stringify({model: 'granite4.2:3b', confirmed: true}),
    headers: {'x-agent-world-token': fake.token, origin: fake.url, 'content-type': 'application/json'}});
  assert.equal(removed.status, 200);
  await page.goBack();
  await sees(page, '이 모델이 이 컴퓨터에 없습니다.');
  await page.locator('textarea').fill('다시');
  assert.ok(await page.locator('.composer button.pri').isDisabled());
  assert.ok((await page.getByRole('button',{name:'AI 설정',exact:true}).textContent())!.includes('granite4.2:3b'));
});

test('local chat input grows upward, scrolls internally only past window height, resets on clear/send, and keeps bottom fixed while talking', {skip}, async t => {
  const {page} = await open(t, 'working', {local: 'granite4.2:3b'});
  const area = page.locator('.comp textarea');
  const measure = () => page.evaluate(() => {
    const el = document.querySelector<HTMLTextAreaElement>('.comp textarea')!;
    const comp = document.querySelector<HTMLElement>('.comp')!.getBoundingClientRect();
    const main = document.querySelector<HTMLElement>('main')!.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    return {
      top: rect.top, bottom: rect.bottom, height: rect.height,
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      overflowY: getComputedStyle(el).overflowY,
      compTop: comp.top, compBottom: comp.bottom,
      mainTop: main.top, mainBottom: main.bottom,
    };
  });

  await area.fill('첫 인사');
  await page.locator('.composer button.pri:enabled').click();
  await sees(page, '이 컴퓨터의 가짜 답입니다.');
  await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('.comp textarea')?.value ?? '') === '');

  const initial = await measure();
  const medium = Array.from({length: 8}, (_, i) => `로컬 줄 ${i + 1}`).join('\n');
  await area.fill(medium);
  const expanded = await measure();
  assert.ok(expanded.height > initial.height + 60, `grows with 8 lines (${expanded.height} vs ${initial.height})`);
  assert.ok(expanded.scrollHeight <= expanded.clientHeight + 1, `shows all text without internal scroll (${expanded.scrollHeight}/${expanded.clientHeight})`);
  assert.ok(expanded.top < initial.top - 60, `grows upward (${expanded.top} vs ${initial.top})`);
  assert.ok(Math.abs(expanded.bottom - initial.bottom) <= 1.5, `textarea bottom stays fixed (${expanded.bottom} vs ${initial.bottom})`);
  assert.ok(Math.abs(expanded.compBottom - initial.compBottom) <= 1.5, `composer bottom stays fixed (${expanded.compBottom} vs ${initial.compBottom})`);

  const huge = Array.from({length: 60}, (_, i) => `로컬 긴 입력 ${i + 1}`).join('\n');
  await area.fill(huge);
  const capped = await measure();
  assert.ok(capped.height > expanded.height, `grows further up to window cap (${capped.height} vs ${expanded.height})`);
  assert.ok(capped.compTop >= capped.mainTop - 1, `composer stays inside window top (${capped.compTop} vs ${capped.mainTop})`);
  assert.ok(capped.compBottom <= capped.mainBottom + 1, `composer stays inside window bottom (${capped.compBottom} vs ${capped.mainBottom})`);
  assert.ok(capped.scrollHeight > capped.clientHeight + 10, `scrolls internally past window height (${capped.scrollHeight}/${capped.clientHeight})`);
  assert.equal(capped.overflowY, 'auto');
  assert.ok(Math.abs(capped.bottom - initial.bottom) <= 1.5, `textarea bottom stays fixed when capped (${capped.bottom} vs ${initial.bottom})`);
  assert.ok(Math.abs(capped.compBottom - initial.compBottom) <= 1.5, `composer bottom stays fixed when capped (${capped.compBottom} vs ${initial.compBottom})`);

  await area.fill('');
  const cleared = await measure();
  assert.ok(Math.abs(cleared.height - initial.height) <= 1.5, `resets height on clear (${cleared.height} vs ${initial.height})`);
  assert.ok(Math.abs(cleared.compBottom - initial.compBottom) <= 1.5, `bottom stays fixed on clear (${cleared.compBottom} vs ${initial.compBottom})`);

  await area.fill(medium);
  assert.ok((await measure()).height > initial.height + 60);
  await area.press('Enter');
  await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('.comp textarea')?.value ?? '') === '');
  const sent = await measure();
  assert.ok(Math.abs(sent.height - initial.height) <= 1.5, `resets height on send (${sent.height} vs ${initial.height})`);
  assert.ok(Math.abs(sent.compBottom - initial.compBottom) <= 1.5, `bottom stays fixed on send (${sent.compBottom} vs ${initial.compBottom})`);
});
