// "/" commands in the text boxes and the panel that lists them, in the installed Edge against the fake server.
// AW_SHOTS=<folder> also saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-commands-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

type Look = {scenario?: Scenario; lang?: 'ko' | 'en'; theme?: 'light' | 'dark'; width?: number; height?: number; local?: string;
  panel?: 'closed'; hash?: string};
async function open(t: TestContext, {scenario = 'working', lang = 'ko', theme = 'dark', width = 1440, height = 900, local = '',
  panel, hash = '#chat'}: Look = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs: 1200});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, locale: lang === 'ko' ? 'ko-KR' : 'en-US'});
  t.after(() => context.close());
  context.setDefaultTimeout(15_000);
  await context.addInitScript(([lang, local, panel]) => {
    // Once: a reload keeps what the page itself has saved.
    if (sessionStorage.getItem('started')) return;
    sessionStorage.setItem('started', '1');
    localStorage.setItem('agent-world.lang', lang!);
    if (local) localStorage.setItem('agent-world.local-model', local);
    if (panel) localStorage.setItem('agent-world.commands-panel', panel);
  }, [lang, local, panel ?? '']);
  const page = await context.newPage(), errors: string[] = [], sent: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  page.on('request', request => {if (request.method() === 'POST') sent.push(new URL(request.url()).pathname);});
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(fake.url + '/' + hash);
  await page.locator('.side, .aw-bar').first().waitFor();
  return {fake, page, sent};
}
async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({path: join(folder, name + '.png'), animations: 'disabled'});
}

const menu = (page: Page) => page.getByRole('listbox', {name: /명령어 목록|Command list/});
const names = (page: Page) => menu(page).locator('[role=option] .cmd-name').allTextContents();
const chosen = (page: Page) => menu(page).locator('[role=option][aria-selected=true] .cmd-name').textContent();
const box = (page: Page) => page.getByRole('combobox', {name: /^(메시지|Message)$/});
const panel = (page: Page) => page.getByRole('complementary', {name: /^(명령어|Commands)$/});
const toggle = (page: Page) => page.getByRole('button', {name: /^(명령어|Commands)$/});
const rows = (page: Page) => panel(page).locator('button .cmd-name').allTextContents();
const row = (page: Page, name: string) => panel(page).locator('button').filter({has: page.getByText(name, {exact: true})});
const where = (page: Page) => page.evaluate(() => location.hash);
/** The draft is empty, once the screen has drawn what the key did. */
const emptied = async (page: Page) => {
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLTextAreaElement>('textarea[role=combobox]')]
    .some(area => area.offsetParent !== null && area.value === ''));
};
const inside = async (page: Page, selector: string) => {
  const rect = await page.locator(selector).boundingBox(), size = page.viewportSize()!;
  assert.ok(rect, selector);
  assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= size.width + 0.5 && rect.y + rect.height <= size.height + 0.5,
    `${selector} in the window: ${JSON.stringify(rect)}`);
};
const run = (goal: string) => `#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-' + goal)}`;

test('the menu opens on "/", narrows, moves with the arrows, and Enter, Tab, Escape and a click act; nothing is sent', {skip}, async t => {
  const {page, sent} = await open(t);
  const text = box(page);
  await text.waitFor();
  assert.equal(await text.getAttribute('aria-expanded'), 'false');
  assert.match((await text.getAttribute('placeholder'))!, /\/ 로 명령어|\/로 명령어/);
  await page.waitForTimeout(500);
  sent.length = 0;

  await text.fill('/');
  await menu(page).waitFor();
  assert.equal(await text.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await names(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/새대화', '/모델', '/작업']);
  await inside(page, '.cmd-menu');
  const [top, field] = await Promise.all([page.locator('.cmd-menu').boundingBox(), page.locator('.comp').boundingBox()]);
  assert.ok(top!.y + top!.height <= field!.y + 1, 'above the box');
  await shot(page, 'chat-menu-dark');

  await text.fill('/모');
  assert.deepEqual(await names(page), ['/모델', '/모델받기']);
  assert.equal(await chosen(page), '/모델');
  await shot(page, 'chat-filtered-dark');
  await text.press('ArrowDown');
  assert.equal(await chosen(page), '/모델받기');
  assert.equal(await text.getAttribute('aria-activedescendant'),
    await menu(page).locator('[role=option][aria-selected=true]').getAttribute('id'));
  await text.press('ArrowDown');
  assert.equal(await chosen(page), '/모델', 'round');
  await text.press('ArrowUp');
  assert.equal(await chosen(page), '/모델받기');
  assert.ok(await text.evaluate(element => element === document.activeElement), 'focus stays in the textarea');

  await text.press('Escape');
  await menu(page).waitFor({state: 'detached'});
  assert.equal(await text.inputValue(), '/모', 'Escape only closes');
  await text.fill('/모델');
  await menu(page).waitFor();

  // A Korean syllable still being composed keeps its Enter.
  await text.dispatchEvent('keydown', {key: 'Enter', isComposing: true});
  await text.dispatchEvent('keydown', {key: 'Enter', keyCode: 229});
  assert.equal(await text.inputValue(), '/모델');
  assert.equal(await page.getByRole('dialog').count(), 0);

  await text.press('Enter');
  await page.getByRole('dialog').waitFor();
  assert.equal(await text.inputValue(), '');
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state: 'detached'});

  await text.fill('/도움');
  await text.press('Tab');
  const help = page.getByRole('dialog');
  await help.getByText('/팀').waitFor();
  await help.getByText('/새대화').waitFor();
  assert.equal(await text.inputValue(), '');
  await help.getByRole('button', {name: '닫기'}).click();
  await help.waitFor({state: 'detached'});

  await text.fill('/usage');
  await text.press('Control+Enter');
  await page.getByRole('dialog').getByRole('heading', {name: '남은 사용량'}).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state: 'detached'});
  assert.ok(await text.evaluate(element => element === document.activeElement), 'back in the textarea');

  await text.fill('/설');
  await menu(page).locator('[role=option]').first().click();
  await page.waitForURL(/#settings$/);
  await page.goBack();
  await emptied(page);
  await text.fill('/models');
  await text.press('Enter');
  await page.waitForURL(/#models$/);
  assert.deepEqual(sent.filter(path => !path.includes('/auth/')), [], 'a command is not sent');
});

test('text that is no command is sent as before, paths too; a command that cannot run is not', {skip}, async t => {
  const {page, sent} = await open(t);
  const text = box(page);
  await text.waitFor();
  await page.locator('.composer button.pri').waitFor();
  await page.waitForTimeout(500);
  sent.length = 0;

  await text.fill('/멈춤');
  await page.getByText('지금은 쓸 수 없는 명령어예요.').waitFor();
  assert.equal(await menu(page).count(), 0);
  await text.press('Enter');
  assert.equal(await text.inputValue(), '/멈춤');
  await text.fill('/team');
  await page.locator('.composer button.pri').click();
  assert.equal(await text.inputValue(), '/team');
  await page.waitForTimeout(300);
  assert.deepEqual(sent.filter(path => !path.includes('/auth/')), []);

  await text.fill('/home/me');
  assert.equal(await menu(page).count(), 0);
  const posted = page.waitForRequest(request => request.url().includes('/desk-chat/'));
  await text.press('Enter');
  await posted;

  // While it answers, stop is there, and it stops.
  await text.fill('/멈');
  await menu(page).waitFor();
  assert.deepEqual(await names(page), ['/멈춤']);
  await text.press('Enter');
  await page.waitForFunction(() => !document.querySelector('.composer .bar button.sec:not(.ai-settings-trigger)'));
  assert.ok(sent.some(path => path.endsWith('/desk-chat/stop')), sent.join());
  assert.equal(await text.inputValue(), '');
  sent.length = 0;
  await text.fill('/새대화');
  await text.press('Enter');
  await page.getByRole('heading', {name: '무엇을 도와드릴까요?'}).waitFor();
  await emptied(page);
  assert.deepEqual(sent.filter(path => !path.includes('/auth/')), []);
});

test('a chat with a model of this computer has the same commands', {skip}, async t => {
  const {page, sent} = await open(t, {local: 'qwen3.5:9b'});
  const text = box(page);
  await text.waitFor();
  await page.waitForTimeout(500);
  sent.length = 0;
  await text.fill('/');
  await menu(page).waitFor();
  assert.deepEqual(await names(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/새대화', '/모델', '/작업']);
  await text.fill('/model');
  await text.press('Enter');
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state: 'detached'});
  assert.deepEqual(sent.filter(path => !path.includes('/auth/')), []);
});

test('/work moves the text to the goal box of the project and starts nothing', {skip}, async t => {
  const {page, sent} = await open(t);
  const text = box(page);
  await text.waitFor();
  await page.waitForTimeout(500);
  sent.length = 0;
  await text.fill('/작업 로그인 버그를 고쳐 줘');
  await text.press('Enter');
  await page.waitForURL(new RegExp('#project/' + FAKE_PROJECT));
  const goal = page.getByRole('combobox', {name: '새 작업'});
  await goal.waitFor();
  await page.waitForFunction(() => (document.querySelector('[data-screen=project] textarea') as HTMLTextAreaElement)?.value === '로그인 버그를 고쳐 줘');

  // Back and again: what was there stays, the new text is added under it.
  await page.getByRole('button', {name: 'Chat', exact: true}).click();
  await emptied(page);
  await text.fill('/work 두 번째 일');
  await text.press('Enter');
  await page.waitForFunction(() => (document.querySelector('[data-screen=project] textarea') as HTMLTextAreaElement)?.value === '로그인 버그를 고쳐 줘\n두 번째 일');
  assert.deepEqual(sent.filter(path => !path.includes('/auth/')), [], 'nothing was started');
});

test('/work without a project lands on the Work home and keeps the text for the next project', {skip}, async t => {
  const {page, sent} = await open(t, {scenario: 'empty'});
  const text = box(page);
  await text.waitFor();
  await page.waitForTimeout(500);
  sent.length = 0;
  await text.fill('/작업 README를 써 줘');
  await text.press('Enter');
  await page.waitForURL(/#work$/);
  await page.getByText('README를 써 줘').waitFor();
  await page.getByRole('textbox', {name: '폴더 경로'}).fill('C:/fake/new');
  await page.getByRole('button', {name: '만들기'}).click();
  await page.waitForURL(/#project\//);
  await page.waitForFunction(() => (document.querySelector('[data-screen=project] textarea') as HTMLTextAreaElement)?.value === 'README를 써 줘');
  assert.deepEqual(sent.filter(path => path !== '/api/projects' && !path.includes('/auth/')), []);
});

test('the goal box of a project: common and team commands, and a command never starts a work', {skip}, async t => {
  const {page, sent} = await open(t, {hash: '#project/' + FAKE_PROJECT});
  const goal = page.getByRole('combobox', {name: '새 작업'});
  await goal.waitFor();
  await page.waitForTimeout(500);
  sent.length = 0;
  await goal.fill('/');
  await menu(page).waitFor();
  assert.deepEqual(await names(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/팀']);
  await inside(page, '.cmd-menu');
  await goal.fill('/새대화');
  await page.getByText('지금은 쓸 수 없는 명령어예요.').waitFor();
  await goal.press('Control+Enter');
  assert.equal(await goal.inputValue(), '/새대화');
  await page.getByRole('button', {name: '맡기기'}).click();
  await page.waitForTimeout(300);
  await goal.fill('/help');
  await goal.press('Escape');
  await page.getByRole('button', {name: '맡기기'}).click();
  await page.getByRole('dialog').getByRole('button', {name: '닫기'}).click();
  await goal.fill('/팀');
  await goal.press('Enter');
  await page.waitForURL(/#build\//);
  assert.deepEqual(sent.filter(path => !path.includes('/auth/')), []);
});

test('the order box of a running work: /stop asks first, /team opens the team', {skip}, async t => {
  const {page, sent} = await open(t, {hash: run('run'), width: 1600});
  await page.getByRole('group', {name: 'api 작업', exact: true}).getByRole('button', {name: /web-1/}).click();
  const order = page.locator('.rn-panel').getByRole('combobox', {name: '지시'});
  await order.waitFor();
  sent.length = 0;
  await order.fill('/');
  await menu(page).waitFor();
  assert.deepEqual(await names(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/팀', '/멈춤']);
  await inside(page, '.cmd-menu');
  await shot(page, 'work-menu-dark');
  await order.fill('/멈');
  await order.press('Enter');
  const ask = page.getByRole('dialog');
  await ask.getByRole('heading', {name: '작업을 멈출까요?'}).waitFor();
  await ask.getByRole('button', {name: '취소'}).click();
  await ask.waitFor({state: 'detached'});
  assert.deepEqual(sent, [], 'asked, not done');
  await order.fill('/stop');
  await order.press('Enter');
  await ask.getByRole('button', {name: '멈춤', exact: true}).click();
  await ask.waitFor({state: 'detached'});
  assert.deepEqual(sent, [`/api/projects/${FAKE_PROJECT}/goals/goal%3Ag-run/stop`]);
  // Stopped now, so there is nothing left to stop.
  await order.fill('/');
  assert.deepEqual(await names(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/팀']);
  await order.fill('/team');
  await order.press('Enter');
  await page.waitForURL(/#build\//);
});

test('the menu fits a 390px phone and does not get cut off', {skip}, async t => {
  const {page} = await open(t, {width: 390, height: 844});
  const text = box(page);
  await text.waitFor();
  await text.fill('/');
  await menu(page).waitFor();
  await inside(page, '.cmd-menu');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scroll');
  await shot(page, 'chat-menu-390-dark');
  await text.press('Escape');
  await page.goto(page.url().replace(/#.*/, '') + '#project/' + FAKE_PROJECT);
  const goal = page.getByRole('combobox', {name: '새 작업'});
  await goal.fill('/');
  await menu(page).waitFor();
  await inside(page, '.cmd-menu');
});

test('the menu in light and in English', {skip}, async t => {
  const {page} = await open(t, {theme: 'light', lang: 'en'});
  const text = box(page);
  await text.waitFor();
  assert.match((await text.getAttribute('placeholder'))!, /\/ for commands/);
  await text.fill('/');
  await menu(page).waitFor();
  assert.deepEqual(await names(page), ['/usage', '/models', '/settings', '/help', '/new', '/model', '/work']);
  await shot(page, 'chat-menu-light-en');
});

test('the panel is open the first time, folds to one button, and the choice is kept on every screen', {skip}, async t => {
  const {page} = await open(t);
  await panel(page).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await rows(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/새대화', '/모델', '/작업']);
  await panel(page).getByRole('heading', {name: '어디서나'}).waitFor();
  await panel(page).getByRole('heading', {name: '이 화면'}).waitFor();
  assert.equal(await panel(page).getByRole('heading').count(), 3, 'no empty group');
  const wide = (await page.locator('.main').boundingBox())!.width;
  await shot(page, 'chat-panel-open-dark');
  await toggle(page).click();
  await panel(page).waitFor({state: 'detached'});
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false');
  assert.ok((await page.locator('.main').boundingBox())!.width >= wide + 200, 'the content has the full width');
  await shot(page, 'chat-panel-folded-dark');
  await box(page).fill('/');
  await menu(page).waitFor();
  await box(page).fill('');

  await page.reload();
  await box(page).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false', 'remembered');
  assert.equal(await panel(page).count(), 0);
  await page.goto(page.url().replace(/#.*/, '') + '#project/' + FAKE_PROJECT);
  await page.getByRole('combobox', {name: '새 작업'}).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false', 'one choice for every screen');
  await toggle(page).click();
  assert.deepEqual(await rows(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/팀']);
  await page.getByRole('button', {name: 'Chat', exact: true}).click();
  await panel(page).waitFor();
  assert.deepEqual(await rows(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/새대화', '/모델', '/작업']);
  // No command box, no panel and no button.
  await page.getByRole('button', {name: '설정', exact: true}).click();
  await page.waitForURL(/#settings$/);
  assert.equal(await panel(page).count(), 0);
  assert.equal(await toggle(page).count(), 0);
});

test('a click in the panel does what the menu does and loses no text', {skip}, async t => {
  const {page, sent} = await open(t);
  const text = box(page);
  await text.waitFor();
  await page.waitForTimeout(500);
  sent.length = 0;

  await text.fill('적던 글');
  await row(page, '/모델').click();
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state: 'detached'});
  assert.equal(await text.inputValue(), '적던 글');
  await row(page, '/도움말').click();
  await page.getByRole('dialog').getByRole('button', {name: '닫기'}).click();
  await page.getByRole('dialog').waitFor({state: 'detached'});
  assert.ok(await text.evaluate(element => element === document.activeElement), 'back in the textarea');
  assert.equal(await text.inputValue(), '적던 글');

  // A half typed command is what the click replaces.
  await text.fill('/모');
  await row(page, '/사용량').click();
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state: 'detached'});
  assert.equal(await text.inputValue(), '');

  await text.fill('정리해 줘');
  await row(page, '/작업').click();
  await page.waitForURL(new RegExp('#project/' + FAKE_PROJECT));
  await page.waitForFunction(() => (document.querySelector('[data-screen=project] textarea') as HTMLTextAreaElement)?.value === '정리해 줘');
  await page.getByRole('button', {name: 'Chat', exact: true}).click();
  await emptied(page);
  assert.deepEqual(sent.filter(path => !path.includes('/auth/')), []);
});

test('text written after a command name is not lost by clicking another command', {skip}, async t => {
  const {page} = await open(t);
  const text = box(page);
  await text.waitFor();
  await panel(page).waitFor();
  await text.fill('/작업 로그인 고쳐');
  await row(page, '/도움말').click();
  await page.getByRole('dialog').getByRole('button', {name: '닫기'}).click();
  assert.equal(await text.inputValue(), '/작업 로그인 고쳐');
  await row(page, '/작업').click();
  await page.waitForURL(new RegExp('#project/' + FAKE_PROJECT));
  const goal = page.getByRole('combobox', {name: '새 작업'});
  await page.waitForFunction(() => (document.querySelector('[data-screen=project] textarea') as HTMLTextAreaElement)?.value === '로그인 고쳐');
  // A command of Chat written here cannot run, and is still the user's text.
  await goal.fill('/작업 고쳐 줘');
  await row(page, '/도움말').click();
  await page.getByRole('dialog').getByRole('button', {name: '닫기'}).click();
  assert.equal(await goal.inputValue(), '/작업 고쳐 줘');
});

test('in a narrow window it is folded, opens over the content, and closes without changing the choice', {skip}, async t => {
  const {page} = await open(t, {width: 900, height: 720});
  await box(page).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false');
  assert.equal(await panel(page).count(), 0);
  const wide = (await page.locator('.main').boundingBox())!.width;
  await toggle(page).click();
  await panel(page).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
  assert.equal((await page.locator('.main').boundingBox())!.width, wide, 'over the content');
  await inside(page, '.cmd-panel');
  await shot(page, 'chat-panel-narrow-over-dark');
  await page.keyboard.press('Escape');
  await panel(page).waitFor({state: 'detached'});
  assert.ok(await toggle(page).evaluate(element => element === document.activeElement), 'back on the button');
  await toggle(page).click();
  await page.mouse.click(400, 300);
  await panel(page).waitFor({state: 'detached'});
  assert.equal(await page.evaluate(() => localStorage.getItem('agent-world.commands-panel')), null);
  await page.setViewportSize({width: 1440, height: 900});
  await panel(page).waitFor();
});

test('on a 390px phone the button is in the bar and the panel opens over the content', {skip}, async t => {
  const {page} = await open(t, {width: 390, height: 844});
  await box(page).waitFor();
  assert.equal(await panel(page).count(), 0);
  await toggle(page).click();
  await panel(page).waitFor();
  await inside(page, '.cmd-panel');
  await shot(page, 'chat-panel-390-over-dark');
  await row(page, '/모델').click();
  await panel(page).waitFor({state: 'detached'});
  await page.getByRole('dialog').waitFor();
});

test('the running work screen is not squeezed: folded until there is room beside the map and the details', {skip}, async t => {
  const {page} = await open(t, {hash: run('run'), width: 1280, panel: undefined});
  await page.getByRole('group', {name: 'api 작업', exact: true}).getByRole('button', {name: /web-1/}).click();
  await page.locator('.rn-panel').getByRole('combobox', {name: '지시'}).waitFor();
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false');
  const before = (await page.locator('.rn-detail').boundingBox())!.width;
  // A common laptop width: docking would take a third of the details, so it stays folded.
  await page.setViewportSize({width: 1440, height: 900});
  assert.equal(await toggle(page).getAttribute('aria-expanded'), 'false');
  await page.setViewportSize({width: 1280, height: 900});
  await toggle(page).click();
  await panel(page).waitFor();
  assert.equal((await page.locator('.rn-detail').boundingBox())!.width, before);
  await page.keyboard.press('Escape');
  await panel(page).waitFor({state: 'detached'});
  await page.setViewportSize({width: 1700, height: 950});
  await panel(page).waitFor();
  assert.deepEqual(await rows(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/팀', '/멈춤']);
  assert.ok((await page.locator('.rn-detail').boundingBox())!.width >= before, 'the details keep their room');
  await shot(page, 'work-panel-open-dark');
  await row(page, '/멈춤').click();
  await page.getByRole('dialog').getByRole('heading', {name: '작업을 멈출까요?'}).waitFor();
});

test('no link under the chat boxes; without a downloaded model the AI box offers to get one', {skip}, async t => {
  const {page} = await open(t, {scenario: 'empty'});
  await box(page).waitFor();
  assert.equal(await page.locator('.composer a').count(), 0);
  await page.getByRole('button', {name: 'AI 설정', exact: true}).click();
  const dialog = page.getByRole('dialog');
  const get = dialog.getByRole('button', {name: '이 컴퓨터의 모델 받기'});
  await get.waitFor();
  assert.ok((await get.innerText()).includes('받기'));
  await shot(page, 'ai-box-no-model-dark');
  await get.click();
  await page.waitForURL(/#models$/);
  await dialog.waitFor({state: 'detached'});
});

test('a choice of this computer with no model keeps its text here, and the box offers to get one', {skip}, async t => {
  const {page, sent} = await open(t, {scenario: 'empty', local: 'qwen3.5:9b'});
  await box(page).waitFor();
  await page.waitForTimeout(500);
  sent.length = 0;
  assert.equal(await page.locator('.composer a').count(), 0);
  await box(page).fill('밖으로 나가면 안 되는 말');
  await box(page).press('Enter');
  await page.getByRole('button', {name: 'AI 설정', exact: true}).click();
  await page.getByRole('dialog').getByRole('button', {name: '이 컴퓨터의 모델 받기'}).click();
  await page.waitForURL(/#models$/);
  assert.equal(await page.evaluate(() => localStorage.getItem('agent-world.local-model')), 'qwen3.5:9b');
  assert.deepEqual(sent.filter(path => !path.includes('/auth/')), []);
});
