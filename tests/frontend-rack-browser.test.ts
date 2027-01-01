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
import {openTeam, settings} from './fakes/team-screen.js';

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
  assert.deepEqual(await page.locator('.main,[data-screen],.tm-scroll,.tm-box,.tb-head,.tb-top,.tb-flow').evaluateAll(list => list
    .filter(e => e.getBoundingClientRect().width > 0 && e.scrollWidth > e.clientWidth + 1).map(e => e.className)), []);
}
async function shot(page: Page, name: string) {
  if (!process.env.AW_RACK_SHOTS) return;
  await mkdir(process.env.AW_RACK_SHOTS, {recursive: true});
  await page.screenshot({path: join(process.env.AW_RACK_SHOTS, name + '.png')});
}

test('rack and graph preserve the picked session and typed orders, and the team screen keeps what was typed meanwhile', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go(build);
  const field = page.getByRole('textbox', {name: '팀 이름', exact: true});
  await field.fill('아직 저장하지 않은 팀');
  assert.equal(await page.getByRole('button', {name: '랙', exact: true}).count(), 0, 'the team screen has one view');
  await go(run('run'));
  await page.locator('[data-layout=rack] .rn-node').first().waitFor();
  await page.getByRole('button', {name: '그래프', exact: true}).click();
  await page.locator('[data-layout=graph] .rn-node').first().click();
  await page.locator('.rn-panel textarea').first().fill('입력 중인 지시');
  const panel = await page.locator('.rn-panel').elementHandle();
  await page.getByRole('button', {name: '랙', exact: true}).click();
  assert.equal(await page.locator('.rn-panel textarea').first().inputValue(), '입력 중인 지시');
  assert.ok(await panel!.evaluate(e => e.isConnected));
  await page.getByRole('button', {name: '그래프', exact: true}).click();
  await page.reload();
  // The choice of view is kept on this device.
  await page.locator('[data-layout=graph] .rn-node').first().waitFor();
  await go(build);
  await field.waitFor();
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
      await page.locator(screen === 'team' ? '[data-screen=team] .fl-box.card' : '[data-layout=rack] .tm-box').first().waitFor();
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
        name: '아주 긴 팀 이름 '.repeat(8), owns: ['t' + n], members: Array.from({length: 5}, (_, m) => ({...sample.members[0], id: `role:t${n}-${m}`}))}));
      await route.fulfill({response, json: data});
    });
    await go(build); await page.reload();
    await page.waitForFunction(n => document.querySelectorAll('[data-screen=team] .fl-box.card').length === n, count);
    // Six in every team: three are named in its box and the rest counted; all six are set above.
    assert.deepEqual(await page.locator('.fl-box.card .fl-agent.more').allTextContents(), Array(count).fill('외 3명'));
    await page.locator('.fl-box.card .fl-card-name').last().click();
    assert.equal(await settings(page).locator('.tb-agent').count(), 6);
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

test('English rack pages contain no Korean app text and distinguish released limits from absent data', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await page.addInitScript(() => localStorage.setItem('agent-world.lang', 'en'));
  await page.route('**/api/projects/*/org', async route => {
    const response = await route.fetch(), data = await response.json();
    data.org.tenants[0].limits.teamsRunning = null;
    data.limits = { 'team:web': {usdPerTask: {state: 'released', value: null}, tokensPerTask: {state: 'set', value: 7000}}};
    await route.fulfill({response, json: data});
  });
  await page.route('**/api/projects/*/goals/*', async route => {
    const response = await route.fetch(), data = await response.json();
    data.text = 'Example goal'; data.reason = null; data.summary = null;
    for (const task of data.tasks) {task.title = task.id; task.reason = null; task.agents.forEach((a: {doing: string | null}) => a.doing = null);}
    await route.fulfill({response, json: data});
  });
  for (const screen of ['team', 'run']) {
    await go(screen === 'team' ? build : run('run'));
    if (screen === 'team') {
      // The limits stand under "More" of the team, and the overall ones with the coordinator.
      await openTeam(page, 'web', 'en');
      await settings(page).getByRole('button', {name: 'More', exact: true}).click();
    } else await page.locator('[data-layout=rack] .tm-box').first().waitFor();
    const attributes = await page.locator('[data-screen] [aria-label],[data-screen] [title],[data-screen] [placeholder]').evaluateAll(list =>
      list.flatMap(e => ['aria-label', 'title', 'placeholder'].map(key => e.getAttribute(key) ?? '')).join('\n'));
    const text = ((await page.locator('[data-screen]').innerText()) + '\n' + attributes).replaceAll('쇼핑몰', 'Example project');
    assert.equal(/[가-힣]/u.test(text), false, text);
    assert.equal(text.includes('알 수 없음'), false);
    if (screen === 'team') {
      assert.ok(text.includes('No limit') && text.includes('7000'), text);
      await page.locator('.fl-map').getByRole('button', {name: 'Coordinator settings'}).click();
      assert.match(await settings(page).innerText(), /Concurrent teams\s+No limit/);
    } else {
      assert.equal(await page.locator('.rn-top-cost').innerText(), 'Cost: $0.40');
      assert.equal(await page.locator('.rn-top-waits').count(), 0);
      assert.equal((await page.locator('.tm-limits').allTextContents()).join(''), 'Task limitsTokens 7000');
    }
  }
});

test('rack slots are compact and other tasks open the same panel, with graph details retained', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await page.setViewportSize({width: 1280, height: 850});
  await go(run('run'));
  const running = page.getByRole('group', {name: 'api 작업', exact: true});
  await running.waitFor();
  assert.ok((await running.locator('.rn-node').first().boundingBox())!.height <= 80);
  assert.equal(await running.getByText('gpt-6.1-sol', {exact: true}).isVisible(), false);
  const brief = page.getByRole('group', {name: 'style 작업', exact: true});
  assert.equal(await brief.locator('.rn-node').count(), 0);
  await brief.getByRole('button', {name: /style 작업/}).click();
  await page.locator('.rn-panel').waitFor();
  assert.ok((await page.locator('.rn-panel').innerText()).includes('style 작업'));
  await page.locator('.rn-panel').getByLabel('세션', {exact: true}).selectOption('role:web-1');
  assert.equal(await page.locator('.rn-panel').getByLabel('세션', {exact: true}).inputValue(), 'role:web-1');
  await page.getByRole('button', {name: '그래프', exact: true}).click();
  assert.equal(await brief.locator('.rn-node').first().isVisible(), true);
  await page.getByRole('button', {name: '랙', exact: true}).click();
  await page.setViewportSize({width: 390, height: 844});
  await go(run('run'));
  await page.locator('.tm-col').last().waitFor();
  assert.equal(await page.locator('.tm-col').last().evaluate(e => getComputedStyle(e, ':after').display), 'none');
  await go(build);
  await settings(page).locator('.tb-agent').first().waitFor();
  const small = await settings(page).locator('button,select,input:not([role=switch]),.sw').evaluateAll(list =>
    list.filter(e => e.getBoundingClientRect().height > 0 && e.getBoundingClientRect().height < 43.5 && !e.closest('select button'))
      .map(e => e.getAttribute('aria-label') ?? e.textContent));
  assert.deepEqual(small, []);
  await settings(page).locator('.tb-agent').first().scrollIntoViewIfNeeded();
  await shot(page, 'team-phone-member-detail');
});
