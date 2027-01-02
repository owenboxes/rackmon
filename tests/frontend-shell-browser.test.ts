// The frame, the left list, search and the Work home in the installed Edge against the fake server.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {createClient} from '../frontend/core/client.js';
import {PRODUCT} from '../frontend/core/product.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-shell-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

type Stub = {next: string | null | false; themes: string[]};
async function open(t: TestContext, scenario: Scenario, {lang = 'ko', width = 1280, height = 850, bridge = false} = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs: 100});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(20_000);
  await context.addInitScript(value => {if (!localStorage.getItem('agent-world.lang')) localStorage.setItem('agent-world.lang', value);}, lang);
  // Script text: the test runner adds a helper to named functions that the page does not have.
  if (bridge) await context.addInitScript({content: `window.stub = {next: null, themes: []};
    window.agentWorldDesktop = Object.freeze({pickFolder: async () => window.stub.next,
      setTheme: async theme => {window.stub.themes.push(theme);}});`});
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  t.after(() => assert.deepEqual(errors, []));
  return {page, fake, api: createClient({base: fake.url, headers: {origin: fake.url}}), go: (hash = '') => page.goto(fake.url + '/' + hash)};
}
const width = (page: Page, selector: string) => page.locator(selector).evaluate(e => e.getBoundingClientRect().width);
const button = (page: Page, name: string) => page.getByRole('button', {name, exact: true});
const pick = (page: Page, next: Stub['next']) => page.evaluate(value => {(window as unknown as {stub: Stub}).stub.next = value;}, next);

test('the list closes by button and Ctrl+B, the main area takes the width, and it stays closed after a reload', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go('#work');
  await page.locator('.aw-title').getByText(PRODUCT).waitFor();
  assert.equal(await page.locator('.aw').getAttribute('data-list'), null);
  assert.equal(await width(page, '.side'), 248);
  await button(page, '목록 접기').click();
  assert.equal(await page.locator('.aw').getAttribute('data-list'), 'closed');
  assert.equal(await page.locator('nav.side').isVisible(), false);
  assert.equal(await width(page, '.main'), 1280);
  await page.reload();
  await button(page, '목록 펼치기').waitFor();
  assert.equal(await page.locator('nav.side').isVisible(), false);
  await page.keyboard.press('Control+b');
  await page.locator('nav.side').waitFor();
  assert.equal(await page.locator('.aw').getAttribute('data-list'), null);
});

test('back and forward are off at the ends and move between screens; the crumb leads home', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go('#work');
  const back = button(page, '뒤로'), forward = button(page, '앞으로'), crumb = page.locator('.aw-crumb');
  await crumb.getByText('Work').waitFor();
  assert.deepEqual([await back.isDisabled(), await forward.isDisabled()], [true, true]);
  await page.locator('.side .item button.grow', {hasText: '쇼핑몰'}).click();
  await crumb.locator('b', {hasText: '쇼핑몰'}).waitFor();
  assert.deepEqual([await back.isDisabled(), await forward.isDisabled()], [false, true]);
  await back.click();
  await page.waitForURL(/#work$/);
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('[aria-label="뒤로"]')!.disabled);
  assert.equal(await forward.isDisabled(), false);
  await forward.click();
  await page.waitForURL(/#project\//);
  await crumb.getByRole('button', {name: '프로젝트'}).click();
  await page.waitForURL(/#work$/);
});

test('Work goes back to the open project; a second click goes to the home', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go('#chat');
  const work = page.locator('.tabs button', {hasText: 'Work'}), chat = page.locator('.tabs button', {hasText: 'Chat'});
  await work.click();
  await page.waitForURL(/#work$/);
  await page.locator('.side .item button.grow', {hasText: '쇼핑몰'}).click();
  await page.waitForURL(/#project\//);
  await chat.click();
  await work.click();
  await page.waitForURL(/#project\//);
  await work.click();
  await page.waitForURL(/#work$/);
  await chat.click();
  await work.click();
  await page.waitForURL(/#work$/);
});

test('Ctrl+K finds a project, a work and a chat by name and opens it', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go('#chat');
  await page.locator('.side .item').first().waitFor();
  await page.keyboard.press('Control+k');
  const box = page.locator('dialog.aw-find input'), options = page.locator('dialog.aw-find li');
  await box.fill('run 목표');
  await options.filter({hasText: 'run 목표'}).waitFor();
  await page.keyboard.press('Enter');
  await page.waitForURL(/#run\//);
  assert.equal(await page.locator('dialog.aw-find').count(), 0);
  await page.locator('.side .aw-find-open').click();
  await box.fill('배포 순서');
  await options.filter({hasText: '배포 순서'}).click();
  await page.waitForURL(/#chat\//);
  await page.keyboard.press('Control+k');
  await box.fill('zzzz');
  await page.getByText('찾는 것이 없습니다.').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('dialog.aw-find').waitFor({state: 'detached'});
});

test('no project yet: the card sits in the middle with the real sign-in states, and typing a path makes the project', {skip}, async t => {
  const {page, go} = await open(t, 'empty');
  await go('#work');
  await page.getByRole('heading', {name: '어떤 폴더에서 일할까요?'}).waitFor();
  await page.locator('[data-connection=claude-code]', {hasText: '연결됨'}).waitFor();
  await page.locator('[data-connection=codex]', {hasText: '로그인 필요'}).waitFor();
  await page.locator('[data-connection=antigravity]', {hasText: '설치되지 않음'}).waitFor();
  const main = page.locator('main'), card = main.locator('.aw-make');
  assert.equal(await card.getByRole('button', {name: '만들기'}).count(), 0, 'nothing to make before a folder');
  const [m, c] = await Promise.all([main, card].map(async l => (await l.boundingBox())!));
  assert.ok(Math.abs(m!.x + m!.width / 2 - (c!.x + c!.width / 2)) < 12, 'centred');
  await card.getByLabel('폴더 경로').fill('C:/fake/portfolio');
  assert.equal(await card.getByLabel('프로젝트 이름').inputValue(), 'portfolio');
  await card.getByRole('button', {name: '만들기'}).click();
  await page.waitForURL(/#project\//);
  assert.equal(await page.getByRole('dialog').count(), 0);
});

test('a sign-in that cannot be read is never shown as connected', {skip}, async t => {
  const {page, go} = await open(t, 'empty');
  await page.route('**/api/workplace/auth/status', route => route.abort());
  await go('#work');
  await page.locator('[data-connection=claude-code]', {hasText: '확인하지 못함'}).waitFor();
  assert.equal(await page.locator('[data-connection]', {hasText: /연결됨$/}).count(), 0);
});

test('with the folder dialog: pick, rename, make; a folder already in use offers that project instead', {skip}, async t => {
  const {page, api, go} = await open(t, 'working', {bridge: true});
  await go('#work');
  const card = page.locator('main .aw-make');
  await card.getByRole('button', {name: '폴더 선택'}).waitFor();
  assert.equal(await card.getByRole('textbox').count(), 0);
  await pick(page, 'c:\\FAKE\\shop\\');
  await card.getByRole('button', {name: '폴더 선택'}).click();
  await card.getByText('이 폴더는 이미 \'쇼핑몰\' 프로젝트예요.').waitFor();
  assert.equal(await card.getByRole('button', {name: '만들기'}).count(), 0);
  const count = async () => (await api.call('GET /api/projects')).projects.length, had = await count();
  await card.getByRole('button', {name: '\'쇼핑몰\' 열기'}).click();
  await page.waitForURL(url => url.hash === '#project/' + encodeURIComponent(FAKE_PROJECT));
  assert.equal(await count(), had);
  await page.locator('.tabs button', {hasText: 'Work'}).click();
  await pick(page, 'C:\\fake\\picked\\garden');
  await card.getByRole('button', {name: '폴더 선택'}).click();
  await card.getByLabel('프로젝트 이름').fill('정원');
  await card.getByRole('button', {name: '만들기'}).click();
  await page.waitForURL(/#project\//);
  assert.equal(await count(), had + 1);
});

test('a refused folder shows the reason in the card and keeps what was typed', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  // The real server answers only INVALID for a folder it cannot take.
  await page.route('**/api/projects', route => route.request().method() === 'POST'
    ? route.fulfill({status: 400, json: {error: '프로젝트 요청을 처리하지 못했습니다.', code: 'INVALID'}}) : route.fallback());
  await go('#work');
  const card = page.locator('main .aw-make');
  await card.getByLabel('폴더 경로').fill('C:/fake/none');
  await card.getByLabel('프로젝트 이름').fill('없는 곳');
  await card.getByRole('button', {name: '만들기'}).click();
  await card.getByRole('alert').getByText('폴더가 실제로 있는지 확인해 주세요.', {exact: false}).waitFor();
  assert.deepEqual([await card.getByLabel('폴더 경로').inputValue(), await card.getByLabel('프로젝트 이름').inputValue()], ['C:/fake/none', '없는 곳']);
});

test('with projects: what waits comes first, then the card, then recent works and projects', {skip}, async t => {
  const {page, go} = await open(t, 'needs-user');
  await go('#work');
  await page.locator('.aw-ask').first().waitFor();
  const titles = await page.locator('.aw-home h2').allTextContents();
  assert.deepEqual([titles[0], titles[1], titles.at(-1)], ['확인할 일', '새 프로젝트', '최근 프로젝트']);
  await page.locator('.aw-ask').first().click();
  await page.waitForURL(/#project\//);
});

test('a project whose works cannot be read says so', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await page.route('**/api/projects/*/goals', route => route.fulfill({status: 500, json: {error: '읽기 실패', code: 'INTERNAL'}}));
  await go('#work');
  await page.getByRole('alert').getByText('\'쇼핑몰\'의 작업을 읽지 못했습니다.').waitFor();
});

test('in the desktop app a narrow window keeps the title bar and the list, and the theme is told to the window', {skip}, async t => {
  const {page, go} = await open(t, 'working', {bridge: true, width: 720, height: 540});
  await go('#work');
  await page.locator('.aw-title').waitFor();
  assert.equal(await page.locator('.aw-bar').count(), 0);
  assert.equal(await page.locator('nav.side').isVisible(), true);
  assert.equal(await width(page, '.side'), 248);
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('.aw, .main, .side')].every(e => e.scrollWidth <= e.clientWidth + 1)));
  await page.getByRole('button', {name: '설정', exact: true}).click();
  await page.getByLabel('화면 색').selectOption('light');
  await page.waitForFunction(() => (window as unknown as {stub: Stub}).stub.themes.join() === 'system,light');
});

test('390px keeps wide title text inside the frame during the switch to phone controls', {skip}, async t => {
  const {page, go} = await open(t, 'working', {width: 390, height: 844, bridge: true});
  await go('#project/' + FAKE_PROJECT);
  await page.locator('.aw-crumb button').first().waitFor();
  // Freeze the frame between the CSS media change and React replacing the title with the phone bar.
  const sizes = await page.evaluate(() => {
    document.documentElement.removeAttribute('data-desktop');
    const title = document.querySelector<HTMLElement>('.aw-title')!;
    for (const el of title.querySelectorAll<HTMLElement>('span,button,b')) el.style.letterSpacing = '6px';
    return {width: title.scrollWidth, buttons: [...title.querySelectorAll('button')].map(b => {
      const {left, right, width, height} = b.getBoundingClientRect();
      return {left, right, width, height};
    })};
  });
  assert.ok(sizes.width <= 390, JSON.stringify(sizes));
  for (const b of sizes.buttons) assert.ok(b.left >= 0 && b.right <= 390 && b.width >= 42 && b.height >= 42, JSON.stringify(b));
});

test('a phone keeps its own bar, without the title bar or data-list', {skip}, async t => {
  const {page, go} = await open(t, 'working', {width: 390, height: 844});
  await page.addInitScript(() => localStorage.setItem('agent-world.list', 'closed'));
  await go('#work');
  await page.locator('.aw-bar').waitFor();
  assert.equal(await page.locator('.aw-title').count(), 0);
  assert.equal(await page.locator('.aw').getAttribute('data-list'), null);
  await page.getByRole('button', {name: '목록 열기'}).click();
  await page.locator('nav.side').waitFor();
  assert.ok((await page.locator('.side .aw-find-open').boundingBox())!.height >= 44);
});

test('the frame fits a chat without a scroll bar, in both sizes', {skip}, async t => {
  for (const [w, h] of [[1280, 850], [1720, 1000]] as const) {
    const {page, go} = await open(t, 'empty', {width: w, height: h});
    await go('#chat');
    await page.locator('.chat h1').waitFor();
    assert.ok(await page.locator('main').evaluate(e => e.scrollHeight <= e.clientHeight), `${w}x${h}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), h);
  }
});
