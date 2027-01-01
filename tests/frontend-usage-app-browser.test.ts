// Where the usage icons stand in the whole app, in the installed Edge against the fake server.
// AW_USAGE_SHOTS=<folder> also saves screenshots to look at.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Locator, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {createClient} from '../frontend/core/client.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-usage-app-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

// Windows draws its three buttons over the right end of the title bar. A browser has none, so the room is kept by hand.
const WINDOW_BUTTONS = 138;
type Options = {width?: number; height?: number; theme?: 'dark' | 'light'; scenario?: Scenario; phone?: boolean; update?: boolean};
async function open(t: TestContext, {width = 1280, height = 850, theme = 'dark', scenario = 'working', phone, update}: Options = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs: 100});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, locale: 'ko-KR', hasTouch: !!phone});
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  await context.addInitScript(() => {if (!localStorage.getItem('agent-world.lang')) localStorage.setItem('agent-world.lang', 'ko');});
  // The desktop app unless it is a phone. Script text: the test runner adds a helper to named functions that the page does not have.
  if (!phone) await context.addInitScript({content: `window.agentWorldDesktop = Object.freeze({pickFolder: async () => null, setTheme: async () => {}
    ${update ? `, updateState: async () => ({current: '0.4.0', automatic: true, phase: 'available', version: '9.9.9'})` : ''}});`});
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  t.after(() => assert.deepEqual(errors, []));
  const api = createClient({base: fake.url, headers: {origin: fake.url}});
  const go = async (hash = '') => {
    await page.goto(fake.url + '/' + hash);
    if (!phone) await page.addStyleTag({content: `.aw-title{padding-right:${WINDOW_BUTTONS}px!important}`});
  };
  return {page, api, go};
}
const shot = async (page: Page, name: string) => {
  if (process.env.AW_USAGE_SHOTS) await page.screenshot({path: join(process.env.AW_USAGE_SHOTS, name + '.png')});
};
const box = async (locator: Locator) => (await locator.boundingBox())!;
const RUN = `#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-run')}`;

/** The rows stand directly above 모델, with 설정 under it, and all are inside the window. */
async function aboveSettings(page: Page, height: number) {
  const dock = page.locator('.side .usage-list');
  await dock.locator('.usage-value').first().waitFor();
  const [rows, models, settings] = [await box(dock), await box(page.locator('.side .aw-models-nav')), await box(page.locator('.side .end'))];
  const gap = models.y - (rows.y + rows.height);
  assert.ok(gap >= 0 && gap <= 4, `directly above models: ${gap}`);
  const below = settings.y - (models.y + models.height);
  assert.ok(below >= 0 && below <= 4, `models directly above settings: ${below}`);
  assert.ok(settings.y + settings.height <= height, `settings on screen: ${settings.y + settings.height} of ${height}`);
}

test('desktop: rows above settings with the list open, icons beside the path with it shut', {skip}, async t => {
  for (const theme of ['dark', 'light'] as const) for (const [width, height] of [[1280, 850], [720, 540], [1720, 1000]] as const) {
    const size = `${width}x${height}-${theme}`;
    const {page, api, go} = await open(t, {width, height, theme});
    await go();
    // A long name, so that the path needs all the room there is.
    await api.call('PATCH /api/projects/:id', {params: {id: FAKE_PROJECT}, request: {name: '이름이 아주 길어서 제목 줄에 다 들어가지 않는 쇼핑몰 프로젝트'}});
    await go(RUN);
    await aboveSettings(page, height);
    assert.equal(await page.locator('.side .usage-list button').count(), 3);
    assert.equal(await page.locator('.aw-title .usage-dock').count(), 0, size);
    await shot(page, `app-${size}-open`);

    await page.getByRole('button', {name: '목록 접기', exact: true}).click();
    const bar = page.locator('.aw-title .usage-bar');
    await bar.locator('.usage-value').first().waitFor();
    assert.equal(await page.locator('.usage-list').count(), 0, 'only one dock at a time');
    const [icons, crumb, title] = [await box(bar), await box(page.locator('.aw-crumb')), await box(page.locator('.aw-title'))];
    assert.equal(await bar.locator('button').count(), 3);
    assert.ok(icons.x >= crumb.x + crumb.width - 0.5, `${size}: the icons do not cover the path`);
    assert.ok(crumb.width > 120, `${size}: the path keeps room: ${crumb.width}`);
    // Both ends of the path are whole; only the long project name is cut.
    assert.deepEqual(await page.locator('.aw-crumb>button:first-child,.aw-crumb>b').evaluateAll(parts => parts.map(e => e.scrollWidth <= e.clientWidth)),
      [true, true], size);
    assert.ok(icons.x + icons.width <= width - WINDOW_BUTTONS + 0.5, `${size}: left of the window buttons`);
    assert.ok(icons.y >= title.y && icons.y + icons.height <= title.y + title.height);
    assert.deepEqual(await bar.locator('button').evaluateAll(buttons => buttons.map(b => getComputedStyle(b).getPropertyValue('-webkit-app-region'))),
      ['no-drag', 'no-drag', 'no-drag']);
    await shot(page, `app-${size}-shut`);

    await bar.locator('button').first().click();
    const card = page.getByRole('dialog', {name: '남은 사용량'});
    await card.waitFor();
    const open_ = await box(card);
    // A narrow desktop window keeps the desktop card: no full width sheet.
    assert.ok(open_.width === 330 && open_.y >= title.height - 8 && open_.y + open_.height <= height, `${size}: ${JSON.stringify(open_)}`);
    await shot(page, `app-${size}-card`);
    await page.keyboard.press('Escape');
    await card.waitFor({state: 'detached'});
  }
});

test('a long project list scrolls above the update notice, the usage rows and settings', {skip}, async t => {
  const {page, api, go} = await open(t, {width: 720, height: 540, update: true});
  await go('#work');
  for (let i = 1; i <= 28; i++) await api.call('POST /api/projects', {request: {name: '프로젝트 ' + i, rootCwd: 'C:/fake/p' + i}});
  await page.locator('.side .item', {hasText: '프로젝트 28'}).waitFor();
  await aboveSettings(page, 540);
  const list = page.locator('.aw-list');
  assert.ok(await list.evaluate(e => e.scrollHeight > e.clientHeight && e.clientHeight >= 96), 'the list scrolls');
  assert.ok(await page.locator('.side').evaluate(e => e.scrollHeight <= e.clientHeight), 'the side itself does not');
  const [notice, rows] = [await box(page.getByRole('button', {name: '새 업데이트 9.9.9'})), await box(page.locator('.side .usage-list'))];
  assert.ok(notice.y >= (await box(list)).y + (await box(list)).height && notice.y + notice.height <= rows.y, 'notice, then usage');
  await shot(page, 'app-720x540-long-list');
  await list.evaluate(e => {e.scrollTop = e.scrollHeight;});
  await page.locator('.side .item button.grow', {hasText: '프로젝트 28'}).click();
  await page.waitForURL(/#project\//);
});

test('a stopped AI carries its mark in the real title bar', {skip}, async t => {
  const {page, go} = await open(t, {scenario: 'limit-paused', width: 720, height: 540});
  await go('#work');
  await page.getByRole('button', {name: '목록 접기', exact: true}).click();
  const stopped = page.locator('.aw-title [data-usage="claude-code"]');
  await stopped.locator('.usage-stop').waitFor();
  assert.equal(await page.locator('.aw-title .usage-stop').count(), 1);
  assert.match((await stopped.getAttribute('aria-label'))!, /한도로 멈춤/);
  await shot(page, 'app-720x540-stopped-dark');
});

test('a phone has the rows in the drawer only, and Escape closes the card before the drawer', {skip}, async t => {
  for (const theme of ['dark', 'light'] as const) {
    const {page, go} = await open(t, {width: 390, height: 844, theme, phone: true});
    await go('#work');
    await page.getByRole('button', {name: '목록 열기'}).waitFor();
    assert.equal(await page.locator('.usage-dock').count(), 0, 'nothing while the drawer is shut');
    await page.getByRole('button', {name: '목록 열기'}).tap();
    await aboveSettings(page, 844);
    const heights = await page.locator('.usage-list button').evaluateAll(buttons => buttons.map(b => b.getBoundingClientRect().height));
    assert.ok(heights.every(h => h >= 44), 'large enough to tap: ' + heights);
    await shot(page, 'app-390x844-drawer-' + theme);
    await page.locator('.usage-list [data-usage="codex"]').tap();
    const card = page.getByRole('dialog', {name: '남은 사용량'});
    await card.waitFor();
    const sheet = await box(card);
    assert.deepEqual([sheet.x, sheet.width, sheet.y + sheet.height], [0, 390, 844]);
    await shot(page, 'app-390x844-sheet-' + theme);
    await page.keyboard.press('Escape');
    await card.waitFor({state: 'detached'});
    assert.ok(await page.locator('.side.aw-drawer.open').isVisible(), 'the drawer stays');
  }
  // On its side the phone has little height: the rows give way, settings stays.
  const {page, go} = await open(t, {width: 844, height: 390, phone: true});
  await go('#work');
  await page.getByRole('button', {name: '목록 열기'}).tap();
  await aboveSettings(page, 390);
  await shot(page, 'app-844x390-drawer');
});

test('settings and the usage rows say the same numbers, also for an old reading, and one read updates both', {skip}, async t => {
  const {page, go} = await open(t);
  let used = 18;
  await page.route('**/api/workplace/usage-limits', async route => {
    const response = await route.fetch(), view = await response.json();
    // Claude's reading is twenty minutes old: past the ten minutes after which the server's snapshot drops a number.
    const five = view.ais[0].accounts[0].limits[0].fivehour;
    Object.assign(five, {usedPercent: used, readAt: new Date(Date.now() - 20 * 60_000).toISOString()});
    view.claude.fivehour = {stale: true, readAt: five.readAt};
    await route.fulfill({response, json: view});
  });
  await go('#settings');
  const row = page.locator('[data-limit="claude-code:1"]'), icon = page.locator('.side [data-usage="claude-code"]');
  const same = async (percent: number) => {
    await row.getByText(`5시간 ${percent}% 남음, 주간 70% 남음`).waitFor();
    await icon.locator('.usage-text', {hasText: percent + '%'}).waitFor();
    assert.ok((await icon.getAttribute('aria-label'))!.includes(`5시간 ${percent}% 남음, 주간 70% 남음`));
  };
  await same(82);
  assert.match(await row.innerText(), /20분 전/);
  assert.equal(await icon.locator('.usage-age').textContent(), '20분 전');
  // Every other row too.
  for (const [limit, ai, words] of [['codex:1', 'codex', '5시간 58% 남음, 주간 70% 남음'], ['antigravity:1', 'antigravity', '5시간 94% 남음, 주간 70% 남음']] as const) {
    await page.locator(`[data-limit="${limit}"]`).getByText(words).first().waitFor();
    assert.ok((await page.locator(`.side [data-usage="${ai}"]`).getAttribute('aria-label'))!.includes(words));
  }
  await row.getByRole('button', {name: '보기'}).click();
  assert.equal(await row.getByRole('progressbar', {name: '5시간'}).getAttribute('aria-valuenow'), '82');
  await shot(page, 'app-settings-limits');
  used = 40;
  await page.getByRole('button', {name: '새로 읽기'}).click();
  await same(60);
});
