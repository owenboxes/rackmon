// UsageDock in the installed Edge. The server is answered inside the browser; nothing else is asked for.
// AW_USAGE_SHOTS=<folder> also saves screenshots to look at.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, type Browser, type Page} from 'playwright-core';
import {rolldown} from 'rolldown';
import {buildUi} from '../frontend/build.js';
import type {AccountView, AccountWindow, AiUsage, UsageLimitsView, UsageSource} from '../shared/app-api.js';
import type {ProviderId} from '../shared/workplace.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, script: string, style: string, font: Buffer;
before(async () => {
  if (!edge) return;
  // The app's own style sheet, so that the dock meets every rule it will meet there.
  const dist = await mkdtemp(join(tmpdir(), 'aw-usage-ui-'));
  try {
    await buildUi(dist);
    style = await readFile(join(dist, 'app.css'), 'utf8');
    font = await readFile(join(dist, 'PretendardVariable.woff2'));
  } finally {await rm(dist, {recursive: true, force: true});}
  const bundle = await rolldown({input: fileURLToPath(new URL('./fixtures/usage-dock.tsx', import.meta.url)), platform: 'browser',
    resolve: {extensionAlias: {'.js': ['.ts', '.tsx', '.js']}},
    transform: {jsx: 'react-jsx', define: {'process.env.NODE_ENV': '"production"'}}});
  try {script = (await bundle.generate({format: 'es'})).output[0].code;} finally {await bundle.close();}
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {await browser?.close();});

const START = new Date(2027, 0, 1, 12, 0).getTime(), HOUR = 3600_000;
const iso = (at: number) => new Date(at).toISOString();
const win = (percentLeft: number, hours: number, age = 60_000): AccountWindow =>
  ({usedPercent: 100 - percentLeft, resetsAt: iso(START + hours * HOUR), validUntil: iso(START + hours * HOUR), readAt: iso(START - age)});
const account = (number: number, fivehour: AccountWindow, weekly: AccountWindow, more: Partial<AccountView> = {}): AccountView =>
  ({number, label: number === 1 ? '이 컴퓨터' : '계정 ' + number, limits: [{fivehour, weekly}], inUse: false, ...more});
const ai = (id: string, name: string, ...accounts: AccountView[]): AiUsage => ({id, name, accounts});
const agy = (gemini: [AccountWindow, AccountWindow], other: [AccountWindow, AccountWindow]) => ai('antigravity', 'Antigravity',
  {number: 1, label: '이 컴퓨터', inUse: true,
    limits: [{name: 'Gemini', fivehour: gemini[0], weekly: gemini[1]}, {rest: true, fivehour: other[0], weekly: other[1]}]});
const DESIGN = [ai('claude-code', 'Claude', account(1, win(72, 6.2), win(60, 80), {inUse: true}), account(2, win(100, 4), win(91, 90))),
  ai('codex', 'Codex', account(1, win(18, 4.7), win(45, 60), {inUse: true})),
  agy([win(94, 3), win(88, 100)], [win(97, 3), win(95, 100)])];
const BAD = [ai('claude-code', 'Claude', account(1, win(4, 2), win(20, 50, 3 * HOUR)), account(2, {readAt: iso(START - 9 * HOUR)}, null),
    account(3, win(0, 1), win(0, 70), {blockedUntil: iso(START + HOUR)})),
  ai('codex', 'Codex', account(1, win(0, 1), win(3, 30))), agy([null, null], [null, null])];
// Sample entries only: ids without a logo show a letter. None of them is a supported AI.
const EIGHT = [...DESIGN,
  ai('sample-long', 'Sample assistant with a very long display name', account(1, win(50, 2), win(70, 90))),
  ai('sample-none', 'No reading'), ai('sample-low', 'Low sample', account(1, win(4, 2), win(60, 90))),
  ai('sample-stop', 'Stopped sample', account(1, win(40, 2), win(60, 90), {blockedUntil: iso(START + HOUR)})),
  ai('sample-mid', 'Middle sample', account(1, win(30, 2), win(60, 90)))];

type Options = {ais?: AiUsage[]; copilot?: UsageSource; lang?: 'ko' | 'en'; theme?: 'dark' | 'light'; signedOut?: ProviderId[];
  places?: ('list' | 'bar')[]; sheet?: boolean; phone?: boolean; height?: number; logos?: unknown};
async function open(t: TestContext, {ais = DESIGN, copilot, lang = 'ko', theme = 'dark', signedOut = [], places = ['list'], sheet, phone, height = 640, logos = {}}: Options = {}) {
  const context = await browser.newContext({viewport: phone ? {width: 390, height: 780} : {width: 900, height}, locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  const page = await context.newPage(), errors: string[] = [], outside: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {if (!/^(http:\/\/usage\.test\/|data:)/.test(request.url())) outside.push(request.url());});
  t.after(() => {assert.deepEqual(errors, []); assert.deepEqual(outside, [], 'nothing is loaded from elsewhere');});
  const server = {reads: 0, logoReads: 0, fail: false, ais};
  const providers = [{id: 'claude-code', name: 'Claude Code'}, {id: 'codex', name: 'Codex'}];
  await page.route('http://usage.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/bootstrap') return route.fulfill({json: {token: 'fixture', workplace: true}});
    if (path === '/api/workplace/usage-limits') {
      server.reads++;
      const view: UsageLimitsView = {codex: {fivehour: null, weekly: null, status: 'unavailable'},
        ...(copilot ? {copilot} : {}),
        tokens: {since: iso(START), items: [], unavailable: []}, ais: server.ais};
      return server.fail ? route.fulfill({status: 500, json: {error: '요청을 처리할 수 없어요.'}}) : route.fulfill({json: view});
    }
    if (path === '/api/workplace/usage-logos') {
      server.logoReads++;
      assert.equal(route.request().headers()['x-agent-world-token'], 'fixture');
      return logos === 'fail' ? route.fulfill({status: 500, json: {error: '요청을 처리할 수 없어요.'}}) : route.fulfill({json: {logos}});
    }
    if (path === '/app.js') return route.fulfill({contentType: 'text/javascript', body: script});
    if (path === '/app.css') return route.fulfill({contentType: 'text/css', body: style});
    if (path === '/PretendardVariable.woff2') return route.fulfill({contentType: 'font/woff2', body: font});
    if (path !== '/') return route.fulfill({status: 404, body: ''});
    return route.fulfill({contentType: 'text/html; charset=utf-8', body: `<!DOCTYPE html><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css">
      <div id="root"></div><script>window.setup=${JSON.stringify({lang, theme, signedOut, places, sheet, providers})}</script><script type="module" src="/app.js"></script>`});
  });
  await page.clock.install({time: START});
  await page.goto('http://usage.test/');
  if (!sheet && !server.fail) await page.locator('.usage-value').first().waitFor();
  return {page, server};
}
const shot = async (page: Page, name: string, fullPage = false) => {
  if (process.env.AW_USAGE_SHOTS) await page.screenshot({path: join(process.env.AW_USAGE_SHOTS, name + '.png'), fullPage});
};
const icon = (page: Page, ai: ProviderId, place = 'list') => page.locator(`.usage-${place} [data-usage="${ai}"]`);
// The mark is drawn in a spent and a coloured part, so a letter is read once per icon.
const letters = (page: Page, within: string) => page.locator(within + ' .usage-mark').evaluateAll(marks =>
  marks.flatMap(mark => mark.querySelector('.usage-letter')?.textContent ?? []));
const coloured = (page: Page, within: string) => page.locator(within + ' .usage-colour image:visible');
const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('data-usage') ?? document.activeElement?.tagName);
const levels = (page: Page, ai: ProviderId) => icon(page, ai).evaluate(button => ({
  ring: button.querySelector('.usage-value')?.getAttribute('data-level') ?? (button.querySelector('.usage-unknown') ? 'unknown' : 'none'),
  week: button.querySelector('.usage-mark')!.getAttribute('data-week'),
  dots: button.querySelector('.usage-count')?.textContent ??
    [...button.querySelectorAll('.usage-dot')].map(dot => dot.hasAttribute('data-use') ? 'use' : '-').join(' ')}));

test('icons say everything in words; the percent left is under them in the list only', {skip}, async t => {
  const {page} = await open(t, {places: ['list', 'bar']});
  assert.equal(await icon(page, 'claude-code').getAttribute('aria-label'), 'Claude, 이 컴퓨터: 5시간 72% 남음, 주간 60% 남음, 사용 중, 계정 2개');
  assert.equal(await icon(page, 'claude-code').getAttribute('title'), await icon(page, 'claude-code').getAttribute('aria-label'));
  assert.equal(await icon(page, 'antigravity').getAttribute('aria-label'),
    'Antigravity, 이 컴퓨터: Gemini 5시간 94% 남음, 주간 88% 남음. 다른 모델 5시간 97% 남음, 주간 95% 남음, 사용 중, 계정 1개');
  assert.deepEqual(await page.locator('.usage-list .usage-text').allTextContents(), ['72%', '18%', '94%']);
  assert.deepEqual(await page.locator('.usage-list .usage-title').allTextContents(), ['Claude', 'Codex', 'Antigravity']);
  assert.deepEqual(await page.locator('.usage-list .usage-note').allTextContents(),
    ['18:12에 다시 채워짐', '16:42에 다시 채워짐', '15:00에 다시 채워짐']);
  // One full width row under the other, the icon at the left and the percent at the right, no lines between.
  const rows = await page.locator('.usage-list button').evaluateAll(buttons => buttons.map(button => {
    const box = button.getBoundingClientRect(), glyph = button.querySelector('svg')!.getBoundingClientRect();
    const percent = button.querySelector('.usage-text')!.getBoundingClientRect();
    return {x: box.x, y: box.y, width: box.width, height: box.height, icon: glyph.x - box.x, end: box.right - percent.right,
      border: getComputedStyle(button).borderTopWidth};
  }));
  const side = (await page.locator('.side').boundingBox())!;
  for (const [i, row] of rows.entries()) {
    assert.ok(row.width > side.width - 25 && row.height >= 40 && row.height <= 44 && row.icon === 8 && row.end === 8, JSON.stringify(row));
    assert.equal(row.border, '0px');
    if (i) assert.deepEqual([row.x, row.y], [rows[i - 1]!.x, rows[i - 1]!.y + rows[i - 1]!.height]);
  }
  await shot(page, 'list-design-dark');
  assert.equal(await page.locator('.usage-bar .usage-text').count(), 0, 'no percent in the title bar');
  assert.deepEqual(await levels(page, 'claude-code'), {ring: 'normal', week: '60', dots: 'use -'});
  assert.deepEqual(await levels(page, 'codex'), {ring: 'warn', week: '45', dots: 'use'});
  const size = (place: string) => page.locator(`.usage-${place} .usage-glyph`).first().evaluate(e => e.getBoundingClientRect().width);
  assert.deepEqual([await size('list'), await size('bar')], [34, 30]);
  const tops = await page.locator('.usage-bar button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().y));
  assert.equal(new Set(tops).size, 1, 'side by side in the title bar');
  assert.ok((await page.locator('.usage-bar').boundingBox())!.height <= 40);
  // No logo ships: the AI's letter stands in the middle, centred in the ring.
  assert.deepEqual(await letters(page, '.usage-list'), ['C', 'X', 'A']);
  assert.equal(await page.locator('image').count(), 0);
  // The number at the right of a row and the length of its ring are the same reading.
  for (const ai of ['claude-code', 'codex', 'antigravity'] as const) {
    const dash = await icon(page, ai).locator('.usage-value').getAttribute('stroke-dasharray');
    const percent = Math.round(parseFloat(dash!) / (2 * Math.PI * 17.5 * 264 / 360) * 100);
    assert.equal(await icon(page, ai).locator('.usage-text').textContent(), percent + '%');
  }
  for (const place of ['list', 'bar']) {
    // The mark stands a little above the ring's middle, at 18.5 of 40.
    const [dx, dy] = await icon(page, 'claude-code', place).evaluate(button => {
      const svg = button.querySelector('svg')!.getBoundingClientRect();
      const letter = button.querySelector('.usage-letter')!.getBoundingClientRect();
      return [letter.x + letter.width / 2 - (svg.x + svg.width / 2), letter.y + letter.height / 2 - (svg.y + svg.height * 18.5 / 40)];
    });
    assert.ok(Math.abs(dx!) < 1 && Math.abs(dy!) < 2, `${place}: ${dx}, ${dy}`);
  }
});

test('low, nearly empty, unknown and signed out stay apart, and unknown is never a number', {skip}, async t => {
  const {page} = await open(t, {ais: BAD, signedOut: ['codex']});
  assert.deepEqual(await levels(page, 'claude-code'), {ring: 'bad', week: '20', dots: '- - -'});
  assert.match((await icon(page, 'claude-code').getAttribute('aria-label'))!, /5시간 4% 남음, 주간 20% 남음, 3시간 전 읽음, 계정 3개$/);
  assert.equal(await icon(page, 'codex').getAttribute('aria-label'), 'Codex, 이 컴퓨터: 연결 안 됨, 계정 1개');
  assert.deepEqual(await levels(page, 'codex'), {ring: 'unknown', week: 'unknown', dots: '-'});
  assert.equal(await icon(page, 'codex').locator('.usage-slash').count(), 1);
  // As drawn: a signed out letter is all grey and struck through.
  assert.equal(await icon(page, 'codex').locator('.usage-colour').count(), 0);
  assert.equal(await icon(page, 'codex').locator('.usage-spent .usage-letter').count(), 1);
  assert.equal(await icon(page, 'antigravity').getAttribute('aria-label'),
    'Antigravity, 이 컴퓨터: 사용량 모름, 사용 중, 계정 1개');
  assert.deepEqual(await levels(page, 'antigravity'), {ring: 'unknown', week: 'unknown', dots: 'use'});
  assert.equal(await icon(page, 'antigravity').locator('.usage-slash').count(), 0);
  assert.deepEqual(await page.locator('.usage-list .usage-text').allTextContents(), ['4%', '연결 안 됨', '사용량 모름']);
  assert.equal(await icon(page, 'claude-code').locator('.usage-age').textContent(), '3시간 전', 'an old number shows its age');
  assert.equal(await page.locator('.usage-age').count(), 1);
  await shot(page, 'icons-bad-dark');

  await icon(page, 'claude-code').click();
  const card = page.getByRole('dialog', {name: '남은 사용량'}), row = (ai: string, n: number) => card.locator(`[data-usage="${ai}"][data-account="${n}"]`);
  await card.waitFor();
  assert.match(await row('claude-code', 2).innerText(), /Claude · 계정 2\s+5시간 모름, 주간 모름\s+지난 값의 기간이 끝나 새로 읽기 전까지 모름\s+9시간 전 읽음/);
  assert.match(await row('claude-code', 3).innerText(), /0% 남음[\s\S]*5시간 한도 13:00에 다시 채워짐\s+주간 한도 1월 4일.*10:00에 다시 채워짐[\s\S]*한도로 멈춤, 13:00까지/);
  assert.match(await row('antigravity', 1).innerText(), /Gemini 사용량 모름 \(아직 읽은 적 없음\)\s+다른 모델 사용량 모름 \(아직 읽은 적 없음\)/);
  assert.match(await row('codex', 1).innerText(), /Codex · 이 컴퓨터\s+연결 안 됨$/);
  await shot(page, 'card-bad-dark');
});

test('the card lists every account; Escape and an outside click close it and the focus returns', {skip}, async t => {
  const {page} = await open(t);
  const card = page.getByRole('dialog', {name: '남은 사용량'});
  await icon(page, 'codex').focus();
  await page.keyboard.press('Enter');
  await card.waitFor();
  assert.deepEqual(await card.locator('.usage-name span').allTextContents(),
    ['Claude · 이 컴퓨터', 'Claude · 계정 2', 'Codex · 이 컴퓨터', 'Antigravity · 이 컴퓨터']);
  assert.equal(await card.locator('.usage-name em').count(), 3);
  assert.equal(await card.locator('.usage-dot, .usage-count').count(), 0, 'a row of the card is one account: no dots');
  assert.match(await card.locator('[data-usage="codex"]').innerText(), /5시간 18% 남음, 주간 45% 남음\s+5시간 한도 16:42에 다시 채워짐\s+1분 전 읽음/);
  assert.equal(await icon(page, 'codex').getAttribute('aria-expanded'), 'true');
  const [box, button] = [await card.boundingBox(), await icon(page, 'codex').boundingBox()];
  assert.ok(box!.width === 330 && box!.y + box!.height <= button!.y && box!.x >= 8 && box!.y >= 8, 'above the list icons, inside the window ' + JSON.stringify([box, button]));
  await shot(page, 'card-dark');
  await page.keyboard.press('Escape');
  await card.waitFor({state: 'detached'});
  assert.equal(await focused(page), 'codex');

  await icon(page, 'antigravity').click();
  await card.waitFor();
  // Inside the card nothing closes it; beside it does.
  await card.locator('h3').click();
  assert.equal(await card.count(), 1);
  await page.mouse.click(800, 100);
  await card.waitFor({state: 'detached'});
  assert.equal(await focused(page), 'antigravity');
  assert.deepEqual(await page.evaluate(() => (window as unknown as {heard: string[]}).heard), ['Enter']);
});

test('from the title bar the card opens below, in both themes and in English', {skip}, async t => {
  for (const theme of ['dark', 'light'] as const) {
    const {page} = await open(t, {theme, places: ['bar'], lang: 'en'});
    await icon(page, 'claude-code', 'bar').click();
    const card = page.getByRole('dialog', {name: 'Usage left'});
    await card.waitFor();
    const [box, button] = [await card.boundingBox(), await icon(page, 'claude-code', 'bar').boundingBox()];
    assert.ok(box!.y >= button!.y + button!.height && box!.x + box!.width <= 900 - 8);
    assert.match(await card.innerText(), /Claude · This computer[\s\S]*5-hour 72% left, Weekly 60% left[\s\S]*Claude · Account 2/);
    await shot(page, 'card-bar-' + theme);
  }
  const {page} = await open(t, {theme: 'light'});
  await shot(page, 'icons-design-light');
});

test('on a phone the card is a full width sheet with its own close button', {skip}, async t => {
  const {page} = await open(t, {phone: true, theme: 'light'});
  await icon(page, 'codex').click();
  const card = page.getByRole('dialog');
  await card.waitFor();
  const box = (await card.boundingBox())!;
  assert.deepEqual([box.x, box.width, box.y + box.height], [0, 390, 780]);
  await shot(page, 'card-phone-light');
  await card.getByRole('button', {name: '닫기'}).click();
  await card.waitFor({state: 'detached'});
  assert.equal(await focused(page), 'codex');
  const heights = await page.locator('.usage-list button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height));
  assert.ok(heights.every(height => height >= 44), 'rows large enough to tap: ' + heights);
});

test('read once a minute while visible only, and a passed reset is unknown even without a new read', {skip}, async t => {
  const {page, server} = await open(t, {ais: [ai('claude-code', 'Claude', account(1, win(50, 0.04), win(60, 80)))]});
  // Script text: the test runner adds a helper to named functions that the page does not have.
  const visibility = (state: 'visible' | 'hidden') => page.evaluate(
    `Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => '${state}'}); document.dispatchEvent(new Event('visibilitychange'))`);
  const reads = async (count: number) => {
    for (let i = 0; i < 300 && server.reads < count; i++) await new Promise(done => setTimeout(done, 10));
    await new Promise(done => setTimeout(done, 100));
    assert.equal(server.reads, count);
  };
  await reads(1);
  await page.clock.runFor(59_000);
  await reads(1);
  await page.clock.runFor(1_000);
  await reads(2);
  await visibility('hidden');
  await page.clock.runFor(10 * 60_000);
  await reads(2);
  server.fail = true;
  // Back after the reset at 12:02: the read fails, yet the old number is gone.
  await visibility('visible');
  await reads(3);
  await page.waitForFunction(() => document.querySelector('.usage-list .usage-text')!.textContent === '5시간 모름');
  assert.match((await icon(page, 'claude-code').getAttribute('aria-label'))!, /5시간 모름, 주간 60% 남음/);
  assert.doesNotMatch((await icon(page, 'claude-code').getAttribute('aria-label'))!, /연결 안 됨/);
  await icon(page, 'claude-code').click();
  await page.getByRole('dialog').getByRole('status').getByText('지금은 새로 읽지 못했습니다.').waitFor();
});

test('the dock shows what the server lists: 1, 3, 4 or 8 AIs, four at most and then one way to all', {skip}, async t => {
  for (const [count, rows] of [[1, 1], [3, 3], [4, 4], [8, 4]] as const) {
    const {page} = await open(t, {ais: EIGHT.slice(0, count), places: ['list', 'bar']});
    for (const place of ['list', 'bar']) {
      assert.equal(await page.locator(`.usage-${place} [data-usage]`).count(), rows, `${count} in the ${place}`);
      assert.equal(await page.locator(`.usage-${place} [data-more]`).count(), count > 4 ? 1 : 0);
    }
    if (count > 4) assert.equal(await page.locator('.usage-bar [data-more]').textContent(), '+4');
    await shot(page, 'entries-' + count);
  }
});

test('with more than four the least left come first, and the last row opens the card with all', {skip}, async t => {
  const {page} = await open(t, {ais: EIGHT, places: ['list']});
  // Blocked counts as nothing left.
  assert.deepEqual(await page.locator('.usage-list .usage-title').allTextContents(), ['Stopped sample', 'Low sample', 'Codex', 'Middle sample']);
  assert.equal(await page.locator('.usage-list .usage-note').first().textContent(), '한도로 멈춤, 13:00까지');
  assert.equal(await page.locator('.usage-list [data-blocked]').getAttribute('data-usage'), 'sample-stop');
  assert.equal((await letters(page, '.usage-list'))[1], 'L');
  const more = page.locator('.usage-list [data-more]');
  assert.equal(await more.innerText(), '모두 보기 (4개 더)');
  await more.click();
  const card = page.getByRole('dialog', {name: '남은 사용량'});
  await card.waitFor();
  assert.equal(await card.locator('.usage-row').count(), 9);
  const none = card.locator('[data-usage="sample-none"]');
  assert.match(await none.innerText(), /^N?\s*No reading\s+사용량 모름$/);
  assert.equal(await none.locator('.usage-unknown').count(), 1);
  assert.equal(await none.locator('.usage-value,.usage-colour,.usage-dot').count(), 0, 'neither a full ring nor a coloured mark');
  await shot(page, 'card-eight');
  await page.keyboard.press('Escape');
  await card.waitFor({state: 'detached'});
  assert.equal(await more.evaluate(button => button === document.activeElement), true);
});

test('an AI without a readable limit says so in words, and a long name is cut', {skip}, async t => {
  const {page} = await open(t, {ais: [EIGHT[3]!, EIGHT[4]!, EIGHT[0]!]});
  assert.equal(await icon(page, 'sample-none' as ProviderId).getAttribute('aria-label'), 'No reading: 사용량 모름');
  assert.equal(await icon(page, 'sample-none' as ProviderId).locator('.usage-text').textContent(), '사용량 모름');
  assert.deepEqual(await levels(page, 'sample-none' as ProviderId), {ring: 'unknown', week: 'unknown', dots: ''});
  const title = icon(page, 'sample-long' as ProviderId).locator('.usage-title');
  assert.equal(await title.evaluate(e => e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow), 'ellipsis');
  assert.equal(await page.locator('.side').evaluate(e => e.scrollWidth <= e.clientWidth), true);
  await shot(page, 'list-long-none');
});

test('a blocked AI has a mark of its own shape, in the title bar too', {skip}, async t => {
  const {page} = await open(t, {ais: EIGHT, places: ['list', 'bar']});
  for (const place of ['list', 'bar']) {
    assert.equal(await page.locator(`.usage-${place} .usage-stop`).count(), 1, place);
    assert.equal(await icon(page, 'sample-stop' as ProviderId, place).locator('.usage-stop').count(), 1);
    assert.equal(await icon(page, 'sample-low' as ProviderId, place).locator('.usage-stop').count(), 0, 'nearly empty is not stopped');
  }
  assert.match((await icon(page, 'sample-stop' as ProviderId, 'bar').getAttribute('aria-label'))!, /한도로 멈춤, 13:00까지/);
  await shot(page, 'blocked-dark');
});

test('a low window drops the second line so that the projects keep their room', {skip}, async t => {
  const {page} = await open(t, {height: 560});
  assert.equal(await page.locator('.usage-note:visible').count(), 0);
  const height = (await icon(page, 'codex').boundingBox())!.height;
  assert.ok(height >= 34 && height < 40, String(height));
  await shot(page, 'list-low-window');
});

test('every state at 28, 30 and 34 px', {skip}, async t => {
  for (const theme of ['dark', 'light'] as const) {
    const {page} = await open(t, {sheet: true, theme});
    await page.locator('table .usage-glyph').last().waitFor();
    assert.equal(await page.locator('table .usage-glyph').count(), 84);
    assert.equal(await page.locator('table image:visible').count(), 33, 'an entry in the logo table is drawn, in both its parts');
    await shot(page, 'sheet-' + theme, true);
  }
});

// Invented neutral pictures: a plain square, one grey for each theme.
const picture = (fill: string) => 'data:image/svg+xml;base64,' +
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="${fill}"/></svg>`).toString('base64');
const LIGHT = picture('gray'), DARK = picture('silver'), BROKEN = 'data:image/svg+xml;base64,' + Buffer.from('<svg><oops').toString('base64');
const PAIR = {light: LIGHT, dark: DARK};

test('logos from the PC stand in place of the letters, in both themes, list, title bar and card', {skip}, async t => {
  for (const theme of ['dark', 'light'] as const) {
    const {page, server} = await open(t, {theme, places: ['list', 'bar'], logos: {'claude-code': PAIR, codex: PAIR, antigravity: PAIR}});
    await page.locator('.usage-bar image').first().waitFor({state: 'attached'});
    for (const place of ['list', 'bar']) {
      assert.equal(await page.locator(`.usage-${place} .usage-letter`).count(), 0);
      assert.deepEqual(await coloured(page, `.usage-${place}`).evaluateAll(images => images.map(image =>
        [image.getAttribute('href'), Number(image.getAttribute('width'))])), [19, 19, 19].map(size => [theme === 'dark' ? DARK : LIGHT, size]));
      // Inside the ring and above the dots, in the icon's own units.
      const marks = await page.locator(`.usage-${place} .usage-glyph`).evaluateAll(glyphs => glyphs.map(glyph => {
        const image = glyph.querySelector('image')!, dot = glyph.querySelector<SVGCircleElement>('.usage-dot')!;
        const [x, y, size] = ['x', 'y', 'width'].map(name => Number(image.getAttribute(name)));
        return {corner: Math.hypot(20 - x!, 20 - y!), bottom: y! + size!, dots: dot.cy.baseVal.value - 1.9};
      }));
      for (const mark of marks) assert.ok(mark.corner < 17.5 - 1.2 && mark.bottom < mark.dots, JSON.stringify(mark));
    }
    // The words for screen readers are those of the letters' time.
    assert.equal(await icon(page, 'claude-code').getAttribute('aria-label'), 'Claude, 이 컴퓨터: 5시간 72% 남음, 주간 60% 남음, 사용 중, 계정 2개');
    assert.equal(await page.locator('.usage-glyph:not([aria-hidden="true"])').count(), 0);
    await shot(page, 'logos-' + theme);
    await icon(page, 'codex').click();
    const card = page.getByRole('dialog');
    await card.waitFor();
    assert.equal(await coloured(page, '.usage-card').count(), 4);
    assert.equal(await card.locator('.usage-letter').count(), 0);
    await shot(page, 'logos-card-' + theme);
    // Asked once, however often the numbers are read.
    await page.clock.runFor(3 * 60_000);
    assert.equal(server.logoReads, 1);
  }
});

test('a signed out or stopped AI keeps its mark beside the logo', {skip}, async t => {
  const stopped = ai('codex', 'Codex', account(1, win(40, 2), win(60, 90), {blockedUntil: iso(START + HOUR)}));
  const {page} = await open(t, {ais: [BAD[0]!, stopped, BAD[2]!], signedOut: ['claude-code'], places: ['list', 'bar'],
    logos: {'claude-code': PAIR, codex: PAIR}});
  await page.locator('image').first().waitFor({state: 'attached'});
  // Between the mark and the dots, which still say how many accounts there are.
  assert.equal(await icon(page, 'claude-code').locator('.usage-slash').getAttribute('d'), 'M16 32.6 24 29');
  assert.equal(await icon(page, 'claude-code').locator('.usage-dot').count(), 3);
  for (const place of ['list', 'bar']) {
    assert.equal(await coloured(page, `.usage-${place} [data-usage="codex"]`).count(), 1);
    assert.equal(await icon(page, 'codex', place).locator('.usage-stop').count(), 1);
  }
  assert.deepEqual(await letters(page, '.usage-list [data-usage="antigravity"]'), ['A'], 'no file, so the letter');
  await shot(page, 'logos-bad-dark');
});

test('a failed request, a broken picture or a foreign address leaves the letters', {skip}, async t => {
  for (const [logos, expected] of [
    ['fail', ['C', 'X', 'A']],
    [{'claude-code': {light: BROKEN, dark: BROKEN}, codex: {light: 'https://elsewhere.test/x.svg', dark: LIGHT}, antigravity: PAIR}, ['C', 'X']],
    [{'claude-code': {light: LIGHT, dark: BROKEN}}, ['X', 'A']],
  ] as const) {
    const {page, server} = await open(t, {logos});
    if (logos !== 'fail') await page.locator('image').first().waitFor({state: 'attached'});
    else await page.clock.runFor(2 * 60_000);
    assert.deepEqual(await letters(page, '.usage-list'), [...expected]);
    assert.equal(server.logoReads, 1);
    // A broken dark picture falls back to the light one.
    if (expected.length === 2 && expected[0] === 'X')
      assert.equal(await coloured(page, '.usage-list [data-usage="claude-code"]').getAttribute('href'), LIGHT);
  }
});

// Marks of a colour nothing else in the icon has, with more or less empty space around them.
const magenta = (svg: string, ...rect: number[]) => {
  const [x, y, width, height] = rect;
  const data = 'data:image/svg+xml;base64,' + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${svg}>` +
    (rect.length ? `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="#f0f"/>` : '') + '</svg>').toString('base64');
  return {light: data, dark: data};
};

/** The box of the coloured part as it is really painted, in the icon's 40 units: a copy of the icon is drawn 400px large.
 * null when nothing of it is coloured. */
async function painted(page: Page, ai: ProviderId) {
  const glyph = (await icon(page, ai).locator('.usage-glyph').elementHandle())!;
  await glyph.evaluate(svg => {
    const copy = svg.cloneNode(true) as SVGElement;
    copy.id = 'big';
    copy.setAttribute('width', '400');
    copy.setAttribute('height', '400');
    copy.setAttribute('style', 'position:fixed;left:0;top:0;z-index:99;background:#000');
    // A letter has no colour of its own to look for, so it is given one.
    for (const letter of copy.querySelectorAll<SVGElement>('.usage-letter')) letter.style.fill = '#f0f';
    document.body.append(copy);
  });
  const png = (await page.locator('#big').screenshot({scale: 'css'})).toString('base64');
  return page.evaluate(async png => {
    document.getElementById('big')!.remove();
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 400;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const {data} = context.getImageData(0, 0, 400, 400);
    let left = 400, top = 400, right = 0, bottom = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i]! > 180 && data[i + 1]! < 80 && data[i + 2]! > 180) {
      const x = i / 4 % 400, y = Math.floor(i / 4 / 400);
      left = Math.min(left, x); right = Math.max(right, x + 1); top = Math.min(top, y); bottom = Math.max(bottom, y + 1);
    }
    return right ? {left: left / 10, top: top / 10, right: right / 10, bottom: bottom / 10} : null;
  }, png);
}

test('a mark is drawn equally large whatever empty space its file has, clear of the ring and the dots', {skip}, async t => {
  for (const [logos, shapes] of [
    // The whole canvas without width and height; a 716px canvas filled to 49%; off centre on a canvas twice as wide as high.
    [{'claude-code': magenta('viewBox="0 0 10 10"', 0, 0, 10, 10),
      codex: magenta('width="716" height="716" viewBox="0 0 716 716"', 183, 183, 350, 350),
      antigravity: magenta('width="200" height="100" viewBox="0 0 200 100"', 10, 10, 80, 40)},
    {'claude-code': 1, codex: 1, antigravity: 2}],
    // Half of each side empty, without width and height; a tall canvas.
    [{'claude-code': magenta('viewBox="0 0 100 100"', 25, 25, 50, 50), codex: magenta('viewBox="0 0 50 100"', 5, 60, 20, 20)},
    {'claude-code': 1, codex: 1}],
  ] as const) {
    // A full week, so that the whole mark has its colour.
    const {page} = await open(t, {logos, ais: FULL});
    await page.locator('image').first().waitFor({state: 'attached'});
    for (const [ai, ratio] of Object.entries(shapes) as [ProviderId, number][]) {
      const box = (await painted(page, ai))!, width = box.right - box.left, height = box.bottom - box.top, say = ai + JSON.stringify(box);
      assert.ok(Math.abs(width - 19) < 0.6 && Math.abs(height - 19 / ratio) < 0.6, say);
      assert.ok(Math.abs((box.left + box.right) / 2 - 20) < 0.5 && Math.abs((box.top + box.bottom) / 2 - 18.5) < 0.5, say);
      // The ring's inner edge is 16.3 from the middle, the dots begin at 34.1.
      assert.ok(Math.hypot(width / 2, height / 2 + 1.5) < 16.3 && box.bottom < 34.1, say);
    }
    await shot(page, 'logos-margins');
  }
});

test('a picture with nothing on it leaves the letter', {skip}, async t => {
  const {page} = await open(t, {logos: {'claude-code': magenta('viewBox="0 0 10 10"'), codex: PAIR}});
  await page.locator('image').first().waitFor({state: 'attached'});
  assert.deepEqual(await letters(page, '.usage-list'), ['C', 'A']);
});

const week = (percent: number | null): AccountWindow => percent === null ? null : win(percent, 80);
const FULL = [ai('claude-code', 'Claude', account(1, win(72, 6), week(100))), ai('codex', 'Codex', account(1, win(50, 6), week(100))),
  ai('antigravity', 'Antigravity', account(1, win(50, 6), week(100)))];
/** One login each: a logo with empty margin, a wide logo and a letter, all at the same week. */
const weeks = (percent: number | null) => [ai('claude-code', 'Claude', account(1, win(72, 6), week(percent))),
  ai('codex', 'Codex', account(1, win(72, 6), week(percent))), ai('antigravity', 'Antigravity', account(1, win(72, 6), week(percent)))];

test('the logo colour is the week left: spent from the top, cut inside the visible box of the mark', {skip}, async t => {
  const logos = {'claude-code': magenta('width="716" height="716" viewBox="0 0 716 716"', 183, 183, 350, 350),
    antigravity: magenta('width="200" height="100" viewBox="0 0 200 100"', 10, 10, 80, 40)};
  // Top and height of each mark: a square logo, a logo twice as wide as high, and the letter's capital.
  const marks = [['claude-code', 9, 19], ['antigravity', 13.75, 9.5], ['codex', 9.1, 18.8]] as const;
  for (const [percent, signedOut] of [[100, false], [40, false], [0, false], [null, false], [100, true]] as const) {
    const {page} = await open(t, {ais: weeks(percent), logos, signedOut: signedOut ? ['claude-code', 'codex'] : []});
    await page.locator('image').first().waitFor({state: 'attached'});
    for (const [id, top, height] of marks) {
      // Antigravity has no sign-in of this kind.
      const off = signedOut && id !== 'antigravity', share = off || percent === null ? 0 : percent / 100;
      const box = await painted(page, id), say = `${id} ${percent} ${off} ${JSON.stringify(box)}`;
      assert.equal(await icon(page, id).locator('.usage-mark').getAttribute('data-week'), off || percent === null ? 'unknown' : String(percent), say);
      assert.equal(await icon(page, id).locator('.usage-spent').count(), share === 1 ? 0 : 1, say);
      if (!share) assert.equal(box, null, say);
      else assert.ok(box && Math.abs(box.top - (top + height * (1 - share))) < 0.5 && Math.abs(box.bottom - (top + height)) < 0.5, say);
    }
    await shot(page, `week-${signedOut ? 'signed-out' : percent ?? 'unknown'}`);
  }
});

/** Brightness 0 to 255 of the icon at some points of its 40 units, drawn large on the list's background. */
async function tones(page: Page, ai: ProviderId, points: [number, number][]) {
  await icon(page, ai).locator('.usage-glyph').evaluate(svg => {
    const copy = svg.cloneNode(true) as SVGElement;
    copy.id = 'big';
    copy.setAttribute('width', '400');
    copy.setAttribute('height', '400');
    copy.setAttribute('style', 'position:fixed;left:0;top:0;z-index:99;background:' + getComputedStyle(document.querySelector('.side')!).backgroundColor);
    document.body.append(copy);
  });
  const png = (await page.locator('#big').screenshot({scale: 'css'})).toString('base64');
  return page.evaluate(async ([png, points]) => {
    document.getElementById('big')!.remove();
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 400;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    return points.map(([x, y]) => {
      const [r, g, b] = context.getImageData(x * 10, y * 10, 1, 1).data;
      return 0.213 * r! + 0.715 * g! + 0.072 * b!;
    });
  }, [png, points] as const);
}

test('the spent part of a black or white mark is still seen, and differs from the coloured part', {skip}, async t => {
  for (const [theme, fill] of [['light', '#000'], ['dark', '#fff']] as const) {
    const {page} = await open(t, {theme, ais: weeks(50), logos: {'claude-code': {light: picture(fill), dark: picture(fill)}}});
    await page.locator('image').first().waitFor({state: 'attached'});
    // Spent, coloured, and the background between the mark and the ring.
    const [spent, kept, back] = await tones(page, 'claude-code', [[20, 13], [20, 24], [7, 18]]);
    assert.ok(Math.abs(spent! - back!) > 30 && Math.abs(spent! - kept!) > 50, `${theme}: ${spent} ${kept} ${back}`);
    // The letter X: its strokes cross above and below the middle.
    const [top, bottom, behind] = await tones(page, 'codex', [[15, 10.5], [15, 26.5], [7, 18]]);
    assert.ok(Math.abs(top! - behind!) > 30 && Math.abs(top! - bottom!) > 50, `${theme} letter: ${top} ${bottom} ${behind}`);
    await shot(page, 'spent-' + theme);
  }
});

test('a dot for each account, the one in use teal and larger; a number from six; nothing without an account', {skip}, async t => {
  const many = (count: number, used: number) => ai('claude-code', 'Claude',
    ...Array.from({length: count}, (_, i) => account(i + 1, win(72, 6), win(60, 80), {inUse: i + 1 === used})));
  for (const [theme, teal] of [['dark', 'rgb(95, 224, 200)'], ['light', 'rgb(10, 117, 103)']] as const) {
    for (const [count, used] of [[1, 1], [3, 2], [5, 5], [5, 0], [6, 2]] as const) {
      const {page} = await open(t, {theme, ais: [many(count, used)], places: ['list', 'bar']});
      for (const place of ['list', 'bar']) {
        const drawn = await icon(page, 'claude-code', place).evaluate(button => ({
          dots: [...button.querySelectorAll<SVGCircleElement>('.usage-dot')].map(dot =>
            ({x: dot.cx.baseVal.value, y: dot.cy.baseVal.value, r: dot.r.baseVal.value, fill: getComputedStyle(dot).fill})),
          number: button.querySelector('.usage-count')?.textContent ?? ''}));
        const say = `${theme} ${count} ${used} ${JSON.stringify(drawn)}`;
        assert.equal(drawn.number, count > 5 ? String(count) : '', say);
        assert.equal(drawn.dots.length, count > 5 ? 0 : count, say);
        if (!drawn.dots.length) continue;
        assert.ok(Math.abs((drawn.dots[0]!.x + drawn.dots.at(-1)!.x) / 2 - 20) < 0.01, 'centred: ' + say);
        for (const [i, dot] of drawn.dots.entries()) {
          assert.equal(dot.fill === teal, i + 1 === used, say);
          assert.equal(dot.r.toFixed(1), i + 1 === used ? '1.9' : '1.5', say);
          if (i + 1 !== used) assert.equal(dot.fill, drawn.dots[used === 1 ? 1 : 0]!.fill, 'the others alike: ' + say);
        }
      }
      // Another account than the one shown is in use: the words say which, as the dot does.
      const label = (await icon(page, 'claude-code').getAttribute('aria-label'))!;
      assert.ok(label.endsWith(`계정 ${count}개`), label);
      assert.equal(label.includes(`계정 ${used} 사용 중`), used > 1, label);
      await shot(page, `accounts-${count}-${used}-${theme}`);
    }
  }
  for (const [count, text] of [[1, '1 account'], [3, '3 accounts']] as const) {
    const {page} = await open(t, {lang: 'en', ais: [many(count, count)]});
    assert.equal(await icon(page, 'claude-code').getAttribute('aria-label'), 'Claude, This computer: 5-hour 72% left, Weekly 60% left' +
      (count === 1 ? ', In use' : ', Account 3 in use') + ', ' + text);
  }
  const {page} = await open(t, {ais: [DESIGN[0]!, EIGHT[4]!]});
  assert.equal(await icon(page, 'sample-none' as ProviderId).locator('.usage-dot, .usage-count').count(), 0);
});

test('the ring, also the dotted one, and the dots touch neither each other nor the mark', {skip}, async t => {
  const five = (id: string, name: string, window: AccountWindow) =>
    ai(id, name, ...Array.from({length: 5}, (_, i) => account(i + 1, window, null, {inUse: i === 0 || i === 4})));
  const {page} = await open(t, {ais: [DESIGN[0]!, five('codex', 'Codex', null), five('antigravity', 'Antigravity', win(100, 2))]});
  for (const id of ['claude-code', 'codex', 'antigravity'] as const) {
    const near = await icon(page, id).evaluate(button => {
      const rings = [...button.querySelectorAll<SVGGeometryElement>('.usage-track, .usage-value')];
      const points = rings.flatMap(ring => {
        const at = ring.transform.baseVal.consolidate()?.matrix;
        // A known ring is a circle of which 264 degrees are drawn; the dotted one is that arc itself.
        const length = ring.getTotalLength() * (ring.tagName === 'circle' ? 264 / 360 : 1);
        return Array.from({length: 400}, (_, i) => {
          const point = ring.getPointAtLength(length * i / 399);
          return at ? point.matrixTransform(at) : point;
        });
      });
      const dots = [...button.querySelectorAll<SVGCircleElement>('.usage-dot')];
      return {
        // From the ring's line to the edge of a dot, and to the box the mark is drawn in at most.
        dot: Math.min(...dots.flatMap(dot => points.map(p => Math.hypot(p.x - dot.cx.baseVal.value, p.y - dot.cy.baseVal.value) - dot.r.baseVal.value))),
        mark: Math.min(...points.map(p => Math.hypot(p.x - Math.max(10.5, Math.min(29.5, p.x)), p.y - Math.max(9, Math.min(28, p.y))))),
        top: Math.min(...dots.map(dot => dot.cy.baseVal.value - dot.r.baseVal.value))};
    });
    // Half of the ring's width is 1.2; the mark ends at 28.
    assert.ok(near.dot > 1.2 && near.mark > 1.2 && near.top > 28, id + JSON.stringify(near));
  }
  await shot(page, 'unknown-five-accounts');
});

test('two-letter Copilot Co and OpenCode O marks fit cleanly inside the usage ring', {skip}, async t => {
  const {page} = await open(t, {ais: [
    DESIGN[0]!,
    ai('opencode', 'OpenCode', account(1, win(60, 2), win(80, 70))),
    ai('copilot', 'Copilot', account(1, win(40, 2), win(50, 70))),
  ]});
  assert.deepEqual(await letters(page, '.usage-list'), ['C', 'O', 'Co']);
  for (const id of ['opencode', 'copilot'] as const) {
    const fit = await page.locator(`.usage-list [data-usage="${id}"] .usage-letter`).first().evaluate(el => {
      const text = el as SVGTextElement;
      const b = text.getBBox();
      const fontSize = parseFloat(getComputedStyle(text).fontSize);
      const cap = 0.71 * fontSize;
      // Baseline is at y attribute; visible capital extends cap above it, horizontally [b.x, b.x + b.width].
      const y = Number(text.getAttribute('y'));
      const corners = [[b.x, y - cap], [b.x + b.width, y - cap], [b.x, y], [b.x + b.width, y]];
      const maxDist = Math.max(...corners.map(([cx, cy]) => Math.hypot(cx! - 20, cy! - 20)));
      return {x: b.x, width: b.width, cap, y, maxDist};
    });
    // Ring inner edge is at radius 17.5 - 1.2 = 16.3.
    assert.ok(fit.maxDist < 16.0, `${id} letter overflows ring: ${JSON.stringify(fit)}`);
  }
  await shot(page, 'two-letter-marks');
});

test('Copilot monthly allowance shows percent left and reset date in list and card without 5-hour or weekly windows', {skip}, async t => {
  const reset = '2027-02-01T00:00:00.000Z';
  const readAt = iso(START - 60_000);

  // Not installed: not listed.
  {
    const {page} = await open(t, {ais: DESIGN});
    assert.equal(await page.locator('.usage-list [data-usage="copilot"]').count(), 0);
  }

  // Normal reading in Korean and English.
  for (const [lang, expected] of [
    ['ko', {val: '99%', note: '2월 1일에 다시 채워짐', label: '이번 달 99% 남음', card: /이번 달 99% 남음\s+이번 달 한도 2월 1일에 다시 채워짐/, forbid: /5시간|주간/}],
    ['en', {val: '99%', note: 'Refills Feb 1', label: 'This month 99% left', card: /This month 99% left\s+This month limit resets Feb 1/, forbid: /5-hour|Weekly/}],
  ] as const) {
    const {page} = await open(t, {
      ais: DESIGN,
      lang,
      copilot: {fivehour: null, weekly: null, monthly: {usedPercent: 0.9, resetsAt: reset, readAt}, status: 'ok'},
    });
    const btn = page.locator('.usage-list [data-usage="copilot"]');
    assert.equal(await btn.count(), 1);
    assert.equal(await btn.locator('.usage-text').textContent(), expected.val);
    assert.equal(await btn.locator('.usage-note').textContent(), expected.note);
    const aria = (await btn.getAttribute('aria-label'))!;
    assert.ok(aria.includes(expected.label), aria);
    assert.doesNotMatch(aria, expected.forbid);

    await btn.click();
    const card = page.getByRole('dialog');
    await card.waitFor();
    const rowText = await card.locator('[data-usage="copilot"]').innerText();
    assert.match(rowText, expected.card);
    assert.doesNotMatch(rowText, expected.forbid);
    await page.keyboard.press('Escape');
    await card.waitFor({state: 'detached'});
  }

  // Unlimited allowance.
  for (const [lang, val, cardPattern] of [
    ['ko', '무제한', /이번 달 무제한/],
    ['en', 'Unlimited', /This month unlimited/],
  ] as const) {
    const {page} = await open(t, {
      ais: DESIGN,
      lang,
      copilot: {fivehour: null, weekly: null, monthly: {unlimited: true, resetsAt: null, readAt}, status: 'ok'},
    });
    const btn = page.locator('.usage-list [data-usage="copilot"]');
    assert.equal(await btn.locator('.usage-text').textContent(), val);
    assert.equal(await btn.locator('.usage-value').getAttribute('data-level'), 'normal');
    await btn.click();
    const card = page.getByRole('dialog');
    await card.waitFor();
    assert.match(await card.locator('[data-usage="copilot"]').innerText(), cardPattern);
    await page.keyboard.press('Escape');
    await card.waitFor({state: 'detached'});
  }

  // Over allowance: shown as used up with reset date.
  for (const [lang, val, note, cardPattern] of [
    ['ko', '다 씀', '2월 1일에 다시 채워짐', /이번 달 다 씀\s+이번 달 한도 2월 1일에 다시 채워짐/],
    ['en', 'Used up', 'Refills Feb 1', /This month used up\s+This month limit resets Feb 1/],
  ] as const) {
    const {page} = await open(t, {
      ais: DESIGN,
      lang,
      copilot: {fivehour: null, weekly: null, monthly: {usedPercent: 100, over: true, resetsAt: reset, readAt}, status: 'ok'},
    });
    const btn = page.locator('.usage-list [data-usage="copilot"]');
    assert.equal(await btn.locator('.usage-text').textContent(), val);
    assert.equal(await btn.locator('.usage-note').textContent(), note);
    assert.equal(await btn.locator('.usage-track').getAttribute('data-level'), 'bad');
    await btn.click();
    const card = page.getByRole('dialog');
    await card.waitFor();
    assert.match(await card.locator('[data-usage="copilot"]').innerText(), cardPattern);
    await page.keyboard.press('Escape');
    await card.waitFor({state: 'detached'});
  }

  // Unknown (never read or failed): shown as unknown, never 0% or 100%.
  for (const [monthly, cardPattern] of [
    [null, /사용량 모름 \(아직 읽은 적 없음\)/],
    [{readAt}, /이번 달 모름/],
  ] as const) {
    const {page} = await open(t, {
      ais: DESIGN,
      copilot: {fivehour: null, weekly: null, monthly, status: 'unavailable'},
    });
    const btn = page.locator('.usage-list [data-usage="copilot"]');
    assert.equal(await btn.locator('.usage-text').textContent(), '사용량 모름');
    assert.equal(await btn.locator('.usage-unknown').count(), 1);
    assert.doesNotMatch((await btn.getAttribute('aria-label'))!, /0%|100%|5시간|주간/);
    await btn.click();
    const card = page.getByRole('dialog');
    await card.waitFor();
    const rowText = await card.locator('[data-usage="copilot"]').innerText();
    assert.match(rowText, cardPattern);
    assert.doesNotMatch(rowText, /0%|100%|5시간|주간/);
    await page.keyboard.press('Escape');
    await card.waitFor({state: 'detached'});
  }
});
