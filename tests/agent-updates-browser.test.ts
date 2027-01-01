// The first-screen question and the update of an open program, on the fake API.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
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

async function open(t: TestContext, {askAgents = true, width = 1280, hash = ''} = {}) {
  const fake = await startFakeApi({scenario: 'working', staticRoot: dist, replyMs: 100, askAgents});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height: 800}, locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(10_000);
  const page = await context.newPage(), errors: string[] = [], reads: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {if (request.url().endsWith('/api/workplace/agent-updates') && request.method() === 'GET') reads.push('read');});
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(fake.url + '/' + hash);
  await page.locator('.side, .aw-bar').first().waitFor();
  return {page, fake, reads};
}
const card = (page: Page) => page.getByRole('region', {name: '에이전트 프로그램'});
async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.screenshot({path: join(folder, name + '.png')});
}
/** The card takes its room from the chat, so the composer stays on the screen. */
async function fits(page: Page) {
  const box = (await page.locator('.composer').boundingBox())!, view = page.viewportSize()!;
  assert.ok(box.y + box.height <= view.height, `composer ends at ${box.y + box.height} of ${view.height}`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
}

test('the question is on the first screen; "나중에" answers it for good', {skip}, async t => {
  const {page} = await open(t);
  await card(page).waitFor();
  await fits(page);
  await shot(page, 'ask-ko-1280');
  await card(page).getByRole('button', {name: '나중에'}).click();
  await card(page).waitFor({state: 'detached'});
  await page.reload();
  await page.locator('.composer').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await card(page).count(), 0);
  await page.locator('.side').getByRole('button', {name: '설정'}).click();
  const automatic = page.locator('[data-agents] [role=switch]').first();
  await automatic.waitFor();
  assert.equal(await automatic.isChecked(), false);
});

test('on a narrow screen the card fits, and "자동으로 업데이트" turns it on', {skip}, async t => {
  const {page} = await open(t, {width: 390});
  await card(page).waitFor();
  await fits(page);
  await shot(page, 'ask-ko-390');
  await card(page).getByRole('button', {name: '자동으로 업데이트'}).click();
  await card(page).waitFor({state: 'detached'});
});

test('the link leads to settings, and an answer given there removes the card', {skip}, async t => {
  const {page} = await open(t);
  await card(page).getByRole('link', {name: '설정에서 보기'}).click();
  await page.locator('[data-agents]').getByRole('button', {name: '직접 할게요'}).click();
  await page.locator('[data-agents] [role=switch]').first().waitFor();
  await page.goBack();
  await page.locator('.composer').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await card(page).count(), 0);
});

test('an answered question is not shown, and the programs are not read again on every chat visit', {skip}, async t => {
  const {page, reads} = await open(t, {askAgents: false});
  await page.locator('.composer').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await card(page).count(), 0);
  assert.equal(reads.length, 1);
  await page.locator('.side .tabs button').nth(1).click();
  await page.locator('.side .tabs button').first().click();
  await page.waitForTimeout(300);
  assert.equal(reads.length, 1);
});

test('without any installed program there is no question', {skip}, async t => {
  const {page} = await open(t);
  await page.route('**/api/workplace/agent-updates', route => route.fulfill({json: {consent: null, programs: [], containers: null}}));
  await page.reload();
  await page.locator('.composer').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await card(page).count(), 0);
});

test('settings shows the container versions of Claude and Codex on their own line', {skip}, async t => {
  const {page} = await open(t, {askAgents: false, hash: '#settings'});
  const row = page.locator('[data-containers]');
  await row.waitFor();
  assert.match(await row.innerText(), /컨테이너용[\s\S]*Claude 2\.1\.358 · Codex 0\.180\.0/);
  assert.match(await row.innerText(), /공식 이미지에서 새 버전을 받지 못해/);
  await row.scrollIntoViewIfNeeded();
  await shot(page, 'containers-ko');
});

test('"켜진 채로 업데이트" names who is using it and asks first', {skip}, async t => {
  const {page} = await open(t, {askAgents: false, hash: '#settings'});
  const codex = page.locator('[data-program=codex]');
  await codex.getByRole('button', {name: '켜진 채로 업데이트'}).waitFor();
  assert.equal(await page.getByRole('button', {name: '켜진 채로 업데이트'}).count(), 1);
  await codex.getByRole('button', {name: '켜진 채로 업데이트'}).click();
  const dialog = page.getByRole('dialog');
  assert.match(await dialog.innerText(), /지금 Codex를 쓰는 프로그램\(codex\.exe \(Code\.exe\)\)은 잠시 실패할 수 있으니/);
  await shot(page, 'open-update-ko');
  await dialog.getByRole('button', {name: '취소'}).click();
  await codex.getByText('업데이트 대기').waitFor();
  await codex.getByRole('button', {name: '켜진 채로 업데이트'}).click();
  await dialog.getByRole('button', {name: '업데이트', exact: true}).click();
  await codex.getByText('업데이트함').waitFor();
  assert.equal(await codex.getByRole('button', {name: '켜진 채로 업데이트'}).count(), 0);
});
