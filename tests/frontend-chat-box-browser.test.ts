// Chat composer layout across narrow (<=779px) and wide viewports: model box at bottom-left, send button at bottom-right.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {startFakeApi} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the chat composer is not tested in a browser';
let browser: Browser, dist: string;

before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-chat-box-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

async function open(t: TestContext, {width = 1200, height = 800, local = '', desktop = false} = {}) {
  const fake = await startFakeApi({scenario: 'working', staticRoot: dist});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: 'dark', locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  await context.addInitScript(({value, isDesktop}) => {
    localStorage.setItem('agent-world.lang', 'ko');
    if (value) localStorage.setItem('agent-world.local-model', value);
    if (isDesktop) (window as unknown as {agentWorldDesktop: object}).agentWorldDesktop = {};
  }, {value: local, isDesktop: desktop});
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());
  });
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(fake.url + '/');
  await page.locator('.comp .ai-settings-trigger').waitFor();
  return page;
}

async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({width, height});
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function checkComposerCorners(page: Page, label: string) {
  const box = await page.evaluate(() => {
    const [comp, area, bar, model, send] = ['.comp', '.comp textarea', '.comp .bar', '.comp .ai-settings-trigger', '.comp .bar > button']
      .map(selector => {
        const r = document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
        return {left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height};
      });
    return {
      comp: comp!, area: area!, bar: bar!, model: model!, send: send!,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  const detail = `${label}: ${JSON.stringify(box)}`;
  assert.ok(box.bar.width >= 250, `composer bar has normal width (${detail})`);
  assert.ok(box.docOverflow <= 1, `no sideways scroll (${detail})`);
  assert.ok(box.model.top >= box.area.bottom - 1, `model box is below textarea (${detail})`);
  assert.ok(Math.abs(box.model.left - box.bar.left) <= 2, `model box stays at bottom-left (${detail})`);
  assert.ok(Math.abs(box.send.right - box.bar.right) <= 2, `send button stays at bottom-right (${detail})`);
  assert.ok(box.model.right <= box.send.left - 4, `model box and send button do not overlap (${detail})`);
  const modelMid = (box.model.top + box.model.bottom) / 2;
  const sendMid = (box.send.top + box.send.bottom) / 2;
  assert.ok(Math.abs(modelMid - sendMid) <= 4, `model box and send button share the bottom row (${detail})`);
  assert.ok(box.model.bottom <= box.comp.bottom && box.send.bottom <= box.comp.bottom, `controls stay inside composer (${detail})`);
}

test('model box stays at bottom-left and send button at bottom-right across narrow and wide widths', {skip}, async t => {
  const page = await open(t, {width: 1200, height: 800});
  await page.waitForFunction(() => document.querySelector('.ai-settings-trigger')?.textContent?.includes('Opus 5.6'));

  for (const [width, height] of [
    [1200, 800],
    [780, 800],
    [779, 800],
    [640, 800],
    [390, 844],
    [360, 740],
    [844, 390],
  ] as const) {
    await resize(page, width, height);
    await checkComposerCorners(page, `${width}x${height}`);
  }

  // Long model text still truncates cleanly on the left without pushing the send button off the bottom row.
  const summary = page.locator('.comp .ai-setting-summary');
  const original = await summary.textContent();
  await summary.evaluate(el => {el.textContent = 'Very long model and reasoning setting '.repeat(8);});
  for (const [width, height] of [[360, 740], [779, 800], [1200, 800]] as const) {
    await resize(page, width, height);
    await checkComposerCorners(page, `long-${width}x${height}`);
    assert.ok(await summary.evaluate(el => el.scrollWidth > el.clientWidth), `long summary truncates at ${width}x${height}`);
  }
  await summary.evaluate((el, text) => {el.textContent = text;}, original);
});

test('local chat keeps model box at bottom-left and send button at bottom-right on narrow and wide widths', {skip}, async t => {
  const page = await open(t, {width: 640, height: 800, local: 'granite4.2:3b'});
  await page.waitForFunction(() => document.querySelector('.ai-settings-trigger')?.textContent?.includes('granite4.2:3b'));
  await checkComposerCorners(page, 'local-640x800');
  await resize(page, 1200, 800);
  await checkComposerCorners(page, 'local-1200x800');
});

test('narrow desktop window keeps model box at bottom-left and send button at bottom-right', {skip}, async t => {
  const page = await open(t, {width: 779, height: 800, desktop: true});
  await page.waitForFunction(() => document.querySelector('.ai-settings-trigger')?.textContent?.includes('Opus 5.6'));
  await checkComposerCorners(page, 'desktop-779x800');
  await resize(page, 640, 800);
  await checkComposerCorners(page, 'desktop-640x800');
  await resize(page, 1280, 800);
  await checkComposerCorners(page, 'desktop-1280x800');
});

test('chat input grows upward with long text, scrolls only past window height, resets on clear/send, and keeps bottom fixed while talking', {skip}, async t => {
  const page = await open(t, {width: 1200, height: 800});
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

  // Start a conversation so the composer is in the talking state.
  await area.fill('안녕');
  await page.locator('.composer button.pri:enabled').click();
  await page.getByText('가짜 서버의 답입니다.').first().waitFor();
  await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('.comp textarea')?.value ?? '') === '');

  const initial = await measure();
  const medium = Array.from({length: 8}, (_, i) => `줄 ${i + 1}`).join('\n');
  await area.fill(medium);
  const expanded = await measure();
  assert.ok(expanded.height > initial.height + 60, `grows with 8 lines (${expanded.height} vs ${initial.height})`);
  assert.ok(expanded.scrollHeight <= expanded.clientHeight + 1, `shows all text without internal scroll (${expanded.scrollHeight}/${expanded.clientHeight})`);
  assert.ok(expanded.top < initial.top - 60, `grows upward (${expanded.top} vs ${initial.top})`);
  assert.ok(Math.abs(expanded.bottom - initial.bottom) <= 1.5, `textarea bottom stays fixed (${expanded.bottom} vs ${initial.bottom})`);
  assert.ok(Math.abs(expanded.compBottom - initial.compBottom) <= 1.5, `composer bottom stays fixed (${expanded.compBottom} vs ${initial.compBottom})`);
  await checkComposerCorners(page, 'talking-expanded');

  const huge = Array.from({length: 60}, (_, i) => `아주 긴 입력 줄 ${i + 1}`).join('\n');
  await area.fill(huge);
  const capped = await measure();
  assert.ok(capped.height > expanded.height, `grows further up to window cap (${capped.height} vs ${expanded.height})`);
  assert.ok(capped.compTop >= capped.mainTop - 1, `composer stays inside window top (${capped.compTop} vs ${capped.mainTop})`);
  assert.ok(capped.compBottom <= capped.mainBottom + 1, `composer stays inside window bottom (${capped.compBottom} vs ${capped.mainBottom})`);
  assert.ok(capped.scrollHeight > capped.clientHeight + 10, `scrolls internally past window height (${capped.scrollHeight}/${capped.clientHeight})`);
  assert.equal(capped.overflowY, 'auto');
  assert.ok(Math.abs(capped.bottom - initial.bottom) <= 1.5, `textarea bottom stays fixed when capped (${capped.bottom} vs ${initial.bottom})`);
  assert.ok(Math.abs(capped.compBottom - initial.compBottom) <= 1.5, `composer bottom stays fixed when capped (${capped.compBottom} vs ${initial.compBottom})`);
  await checkComposerCorners(page, 'talking-capped');

  // Clearing returns to default size without moving the bottom.
  await area.fill('');
  const cleared = await measure();
  assert.ok(Math.abs(cleared.height - initial.height) <= 1.5, `resets height on clear (${cleared.height} vs ${initial.height})`);
  assert.ok(cleared.scrollHeight <= cleared.clientHeight + 1, `no scroll after clear (${cleared.scrollHeight}/${cleared.clientHeight})`);
  assert.ok(Math.abs(cleared.compBottom - initial.compBottom) <= 1.5, `bottom stays fixed on clear (${cleared.compBottom} vs ${initial.compBottom})`);

  // Sending returns to default size without moving the bottom.
  await area.fill(medium);
  assert.ok((await measure()).height > initial.height + 60);
  await area.press('Enter');
  await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('.comp textarea')?.value ?? '') === '');
  const sent = await measure();
  assert.ok(Math.abs(sent.height - initial.height) <= 1.5, `resets height on send (${sent.height} vs ${initial.height})`);
  assert.ok(Math.abs(sent.compBottom - initial.compBottom) <= 1.5, `bottom stays fixed on send (${sent.compBottom} vs ${initial.compBottom})`);

  // Narrow viewport keeps the same upward growth and fixed bottom while talking.
  await resize(page, 390, 740);
  const narrowInit = await measure();
  await area.fill(huge);
  const narrowCapped = await measure();
  assert.ok(narrowCapped.height > narrowInit.height + 60, `grows on narrow screen (${narrowCapped.height} vs ${narrowInit.height})`);
  assert.ok(narrowCapped.scrollHeight > narrowCapped.clientHeight + 10, `scrolls internally on narrow screen`);
  assert.ok(Math.abs(narrowCapped.compBottom - narrowInit.compBottom) <= 1.5, `bottom stays fixed on narrow screen (${narrowCapped.compBottom} vs ${narrowInit.compBottom})`);
  await area.fill('');
  const narrowCleared = await measure();
  assert.ok(Math.abs(narrowCleared.height - narrowInit.height) <= 1.5, `resets on narrow screen (${narrowCleared.height} vs ${narrowInit.height})`);
});
