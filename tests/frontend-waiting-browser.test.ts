// A question or approval waiting in a chat is seen from every screen. The fake server never raises one, so the
// approvals are added to its snapshots on the way. AW_SHOTS=<folder> also saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Locator, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {startFakeApi} from './fakes/app-api.js';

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

/** 'chat': the chat that was asked "첫 질문" waits. 'elsewhere': only desks the chat screen cannot open wait. */
type Waiting = 'none' | 'chat' | 'elsewhere';
const approval = (terminalId: string) => ({id: 'a-' + terminalId, terminalId, responseToken: 'r', tool: 'AskUserQuestion', createdAt: 0,
  content: '{}', questions: [{question: '어느 쪽으로 할까요?', options: [{label: '이메일'}, {label: 'Google'}]}]});

async function open(t: TestContext, {lang = 'ko', width = 1200, theme = 'dark' as 'dark' | 'light'} = {}) {
  const fake = await startFakeApi({scenario: 'working', staticRoot: dist, replyMs: 100});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height: 800}, colorScheme: theme, locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(10_000);
  await context.addInitScript(value => {if (!localStorage.getItem('agent-world.lang')) localStorage.setItem('agent-world.lang', value);}, lang);
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  t.after(() => assert.deepEqual(errors, []));

  let waiting: Waiting = 'none', last = '', deliver = () => {};
  await page.routeWebSocket(/\/api\/workplace\/events$/, socket => {
    const server = socket.connectToServer();
    deliver = () => {
      const message = JSON.parse(last), {desks} = message.snapshot;
      if (waiting === 'chat') {
        const desk = desks.find((d: any) => d.chat?.items.some((i: any) => i.text === '첫 질문'));
        if (desk) message.snapshot.approvals = [approval(desk.terminalId)];
      } else if (waiting === 'elsewhere') {
        const [header, project, cli] = desks.filter((d: any) => !d.provider);
        const run = {runId: 'x', state: 'running', busy: true, items: [], reason: ''};
        Object.assign(header, {header: true, provider: 'claude-code', terminalId: 'header-1'});
        Object.assign(project, {provider: 'claude-code', projectId: 'p', projectCwd: 'C:/fake/p', terminalId: 'project-1', chat: run});
        // A terminal on a desk with a folder: the server gives such a desk an idle chat.
        Object.assign(cli, {provider: 'claude-code', projectCwd: 'C:/fake/c', terminalId: 'cli-1', chat: {...run, state: 'idle', busy: false}});
        message.snapshot.approvals = ['header-1', 'project-1', 'cli-1', 'nobody'].map(approval);
      }
      socket.send(JSON.stringify(message));
    };
    server.onMessage(data => {last = String(data); deliver();});
  });
  await page.goto(fake.url + '/');
  return {page, waits: (next: Waiting) => {waiting = next; deliver();}};
}
async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.screenshot({path: join(folder, name + '.png')});
}
const say = async (page: Page, text: string) => {
  await page.locator('textarea').fill(text);
  await page.locator('.composer button.pri:enabled').waitFor();
  await page.locator('textarea').press('Enter');
  await page.locator('.chat .msg', {hasText: text}).waitFor();
  await page.waitForURL(/#chat\/[0-9a-f-]+$/);
};
const tab = (page: Page) => page.locator('.side .tabs button').first();
const row = (page: Page, title: string) => page.locator('.side .item button.grow', {hasText: title});
const marked = (at: Locator) => at.locator('.dot.wait').waitFor({state: 'attached'});
const unmarked = (at: Locator) => at.locator('.dot.wait').waitFor({state: 'detached'});
const card = (page: Page) => page.getByRole('group', {name: 'AI가 묻고 있어요'});

/** The button by its whole name: a chat whose first line is not read yet is listed as "새 대화" too. */
const startChat = (page: Page, name: string) => page.locator('.side').getByRole('button', {name, exact: true}).click();

/** Chat A ("첫 질문") and, on screen afterwards, chat B. */
async function twoChats(page: Page, newChat = '+ 새 대화') {
  await say(page, '첫 질문');
  await startChat(page, newChat);
  await page.waitForURL(/#chat$/);
  await say(page, '둘째 질문');
  await row(page, '둘째 질문').waitFor();
}

test('a waiting chat is marked in the list and on the Chat tab, from Chat, Work and Settings', {skip}, async t => {
  const {page, waits} = await open(t);
  await twoChats(page);
  assert.equal(await page.locator('.dot.wait').count(), 0);
  waits('chat');
  await marked(row(page, '첫 질문'));
  await marked(tab(page));
  await unmarked(row(page, '둘째 질문'));
  assert.match((await row(page, '첫 질문').textContent())!, /확인 필요/);
  assert.match((await tab(page).textContent())!, /확인 필요/);
  assert.equal(await card(page).count(), 0);
  await shot(page, 'waiting-list-ko-dark');

  // Opening it shows the question; the tab has nothing else to point at, the row keeps its state.
  await row(page, '첫 질문').click();
  await card(page).waitFor();
  await unmarked(tab(page));
  await marked(row(page, '첫 질문'));

  // The chat that was on screen counts again once another screen covers it.
  await page.locator('.side .tabs button', {hasText: 'Work'}).click();
  await marked(tab(page));
  await page.locator('.side button.end', {hasText: '설정'}).click();
  await marked(tab(page));
  await shot(page, 'waiting-settings-ko-dark');

  // Answered or withdrawn: nothing stays behind.
  waits('none');
  await unmarked(tab(page));
  assert.equal(await page.locator('.dot.wait').count(), 0);
});

test('with the list closed the mark is on the list button', {skip}, async t => {
  const {page, waits} = await open(t);
  await twoChats(page);
  const button = page.locator('.aw-title .aw-brand button');
  await button.click();
  assert.equal(await button.getAttribute('aria-label'), '목록 펼치기');
  waits('chat');
  await marked(button);
  assert.equal(await button.getAttribute('aria-label'), '목록 펼치기 · 확인 필요');
  await shot(page, 'waiting-closed-ko-dark');
  // Opening the list moves the mark to the tab.
  await button.click();
  await marked(tab(page));
  await unmarked(button);
});

test('on a phone the mark is on the menu button, and in English', {skip}, async t => {
  const {page, waits} = await open(t, {lang: 'en', width: 400, theme: 'light'});
  await say(page, '첫 질문');
  const menu = page.locator('.aw-menu');
  await menu.click();
  await startChat(page, '+ New chat');
  await page.waitForURL(/#chat$/);
  await say(page, '둘째 질문');
  assert.equal(await menu.getAttribute('aria-label'), 'Open menu');
  waits('chat');
  await marked(menu);
  assert.equal(await menu.getAttribute('aria-label'), 'Open menu · Needs you');
  await shot(page, 'waiting-phone-en-light');
  await menu.click();
  await marked(tab(page));
  await marked(row(page, '첫 질문'));
  assert.match((await row(page, '첫 질문').textContent())!, /Needs you/);
});

test('questions the chat screen cannot open leave no mark', {skip}, async t => {
  const {page, waits} = await open(t);
  await say(page, '첫 질문');
  waits('elsewhere');
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.dot.wait').count(), 0);
});
