import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/usr/bin/microsoft-edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  .find(path => path && existsSync(path));
const skip = !edge && 'Edge unavailable';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-rack-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {await browser?.close(); if (dist) await rm(dist, {recursive: true, force: true});});
async function open(t: TestContext, scenario: Scenario) {
  const fake = await startFakeApi({scenario, staticRoot: dist});
  t.after(() => fake.close());
  const context = await browser.newContext({locale: 'ko-KR'});
  t.after(() => context.close());
  await context.addInitScript(() => {localStorage.setItem('agent-world.lang', 'ko');});
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  return {page, go: (hash: string) => page.goto(fake.url + '/' + hash)};
}
const build = `#build/${FAKE_PROJECT}`, run = (id: string) => `#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-' + id)}`;
async function fits(page: Page) {
  assert.deepEqual(await page.locator('.main,[data-screen],.tm-scroll,.tm-box').evaluateAll(list => list
    .filter(e => e.getBoundingClientRect().width > 0 && e.scrollWidth > e.clientWidth + 1).map(e => e.className)), []);
}
async function shot(page: Page, name: string) {
  if (!process.env.AW_RACK_SHOTS) return;
  await mkdir(process.env.AW_RACK_SHOTS, {recursive: true});
  await page.screenshot({path: join(process.env.AW_RACK_SHOTS, name + '.png')});
}

test('rack and graph preserve editor fields, picked session and typed orders with a shared device preference', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go(build);
  await page.locator('[data-layout=rack] .tm-box').first().waitFor();
  const field = page.getByRole('textbox', {name: '팀 이름', exact: true}).first();
  await field.fill('아직 저장하지 않은 팀');
  const node = page.locator('.tm-box').first();
  await node.getByRole('button', {name: '담당 폴더 편집'}).click();
  await page.getByRole('button', {name: '그래프', exact: true}).click();
  assert.equal(await field.inputValue(), '아직 저장하지 않은 팀');
  assert.ok(await node.getByRole('textbox', {name: '담당 폴더', exact: true}).isVisible());
  await go(run('run'));
  await page.locator('[data-layout=graph] .rn-node').first().click();
  await page.locator('.rn-panel textarea').first().fill('입력 중인 지시');
  const panel = await page.locator('.rn-panel').elementHandle();
  await page.getByRole('button', {name: '렉', exact: true}).click();
  assert.equal(await page.locator('.rn-panel textarea').first().inputValue(), '입력 중인 지시');
  assert.ok(await panel!.evaluate(e => e.isConnected));
  await page.reload();
  await page.locator('[data-layout=rack] .rn-node').first().waitFor();
});

test('approved design and both rack screens in both themes at all requested sizes', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await page.goto(pathToFileURL(fileURLToPath(new URL('../docs/design/team-rack.html', import.meta.url))).href);
  for (const theme of ['dark', 'light']) for (const screen of ['team', 'run']) {
    await page.locator(`[data-k=t] [data-v=${theme}]`).click();
    await page.locator(`[data-k=s] [data-v=${screen}]`).click();
    await shot(page, `design-${screen}-${theme}`);
  }
  for (const theme of ['dark', 'light']) for (const [width, height] of [[1280, 850], [1720, 1000], [390, 844]]) {
    await page.setViewportSize({width: width!, height: height!});
    await page.emulateMedia({colorScheme: theme as 'dark' | 'light'});
    for (const screen of ['team', 'run']) {
      await go(screen === 'team' ? build : run('run'));
      await page.locator('[data-layout=rack] .tm-box').first().waitFor();
      await fits(page);
      await shot(page, `${screen}-${theme}-${width}x${height}`);
    }
  }
});

test('one to eight teams, six agents, long names, no tasks and all failure states fit a phone', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await page.setViewportSize({width: 390, height: 844});
  for (let count = 1; count <= 8; count++) {
    await page.route('**/api/projects/*/org', async route => {
      const response = await route.fetch(), data = await response.json();
      const sample = data.org.tenants[0].teams[0];
      data.org.tenants[0].teams = Array.from({length: count}, (_, n) => ({...sample, id: `team:t${n}`,
        name: '아주 긴 팀 이름 '.repeat(8), members: Array.from({length: 5}, (_, m) => ({...sample.members[0], id: `role:t${n}-${m}`}))}));
      await route.fulfill({response, json: data});
    });
    await go(build); await page.reload();
    await page.waitForFunction(n => document.querySelectorAll('[data-screen=team] .tm-box').length === n, count);
    assert.equal(await page.locator('.tm-box .tm-members>.tm-node').count(), count * 6);
    await fits(page);
    await page.unroute('**/api/projects/*/org');
  }
  await go(run('plan'));
  await page.locator('[data-screen=run] .rn-node').waitFor();
  assert.equal(await page.locator('.tm-box').count(), 0);
  for (const [scenario, id] of [['failed', 'broken'], ['limit-paused', 'limit'], ['working', 'done'], ['needs-user', 'ask']] as const) {
    const next = await open(t, scenario);
    await next.page.setViewportSize({width: 390, height: 844});
    await next.go(run(id));
    await next.page.locator('[data-screen=run] .rn-node').first().waitFor();
    await fits(next.page);
  }
});
