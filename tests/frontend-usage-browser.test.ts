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
import type {AccountView, AccountWindow, AiUsage, UsageLimitsView} from '../shared/app-api.js';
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
  ({number, label: number === 1 ? '이 PC' : '계정 ' + number, limits: [{fivehour, weekly}], inUse: false, ...more});
const ai = (id: string, name: string, ...accounts: AccountView[]): AiUsage => ({id, name, accounts});
const agy = (gemini: [AccountWindow, AccountWindow], other: [AccountWindow, AccountWindow]) => ai('antigravity', 'Antigravity',
  {number: 1, label: '이 PC', inUse: true,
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

type Options = {ais?: AiUsage[]; lang?: 'ko' | 'en'; theme?: 'dark' | 'light'; signedOut?: ProviderId[];
  places?: ('list' | 'bar')[]; sheet?: boolean; phone?: boolean; height?: number; logos?: unknown};
async function open(t: TestContext, {ais = DESIGN, lang = 'ko', theme = 'dark', signedOut = [], places = ['list'], sheet, phone, height = 640, logos = {}}: Options = {}) {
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
const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('data-usage') ?? document.activeElement?.tagName);
const levels = (page: Page, ai: ProviderId) => icon(page, ai).evaluate(button => ({
  ring: button.querySelector('.usage-value')?.getAttribute('data-level') ?? (button.querySelector('.usage-unknown') ? 'unknown' : 'none'),
  pips: [...button.querySelectorAll('.usage-pip')].map(pip => pip.getAttribute('data-level') ?? '-')}));

test('icons say everything in words; the percent left is under them in the list only', {skip}, async t => {
  const {page} = await open(t, {places: ['list', 'bar']});
  assert.equal(await icon(page, 'claude-code').getAttribute('aria-label'), 'Claude, 이 PC: 5시간 72% 남음, 주간 60% 남음, 사용 중');
  assert.equal(await icon(page, 'claude-code').getAttribute('title'), await icon(page, 'claude-code').getAttribute('aria-label'));
  assert.equal(await icon(page, 'antigravity').getAttribute('aria-label'),
    'Antigravity, 이 PC: Gemini 5시간 94% 남음, 주간 88% 남음. 다른 모델 5시간 97% 남음, 주간 95% 남음, 사용 중');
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
  assert.deepEqual(await levels(page, 'claude-code'), {ring: 'normal', pips: ['normal', 'normal', 'normal', '-']});
  assert.deepEqual(await levels(page, 'codex'), {ring: 'warn', pips: ['normal', 'normal', '-', '-']});
  const size = (place: string) => page.locator(`.usage-${place} .usage-glyph`).first().evaluate(e => e.getBoundingClientRect().width);
  assert.deepEqual([await size('list'), await size('bar')], [30, 28]);
  const tops = await page.locator('.usage-bar button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().y));
  assert.equal(new Set(tops).size, 1, 'side by side in the title bar');
  assert.ok((await page.locator('.usage-bar').boundingBox())!.height <= 40);
  // No logo ships: the AI's letter stands in the middle, centred in the ring.
  assert.deepEqual(await page.locator('.usage-list .usage-letter').allTextContents(), ['C', 'X', 'A']);
  assert.equal(await page.locator('image').count(), 0);
  for (const place of ['list', 'bar']) {
    // The ring's circle has its centre where the drawing has, so the letter is compared with the drawing's middle.
    const [dx, dy] = await icon(page, 'claude-code', place).evaluate(button => {
      const svg = button.querySelector('svg')!.getBoundingClientRect();
      const letter = button.querySelector('.usage-letter')!.getBoundingClientRect();
      return [letter.x + letter.width / 2 - (svg.x + svg.width / 2), letter.y + letter.height / 2 - (svg.y + svg.height / 2)];
    });
    assert.ok(Math.abs(dx!) < 1 && Math.abs(dy!) < 2, `${place}: ${dx}, ${dy}`);
  }
});

test('low, nearly empty, unknown and signed out stay apart, and unknown is never a number', {skip}, async t => {
  const {page} = await open(t, {ais: BAD, signedOut: ['codex']});
  assert.deepEqual(await levels(page, 'claude-code'), {ring: 'bad', pips: ['warn', '-', '-', '-']});
  assert.match((await icon(page, 'claude-code').getAttribute('aria-label'))!, /5시간 4% 남음, 주간 20% 남음, 3시간 전 읽음$/);
  assert.equal(await icon(page, 'codex').getAttribute('aria-label'), 'Codex, 이 PC: 연결 안 됨');
  assert.deepEqual(await levels(page, 'codex'), {ring: 'unknown', pips: []});
  assert.equal(await icon(page, 'codex').locator('.usage-slash').count(), 1);
  // As drawn: a signed out letter is dimmed and struck through.
  assert.equal(await icon(page, 'codex').locator('.usage-letter[data-off]').count(), 1);
  assert.equal(await icon(page, 'antigravity').getAttribute('aria-label'),
    'Antigravity, 이 PC: 사용량 모름, 사용 중');
  assert.deepEqual(await levels(page, 'antigravity'), {ring: 'unknown', pips: []});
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
  assert.match(await row('codex', 1).innerText(), /Codex · 이 PC\s+연결 안 됨$/);
  await shot(page, 'card-bad-dark');
});

test('the card lists every account; Escape and an outside click close it and the focus returns', {skip}, async t => {
  const {page} = await open(t);
  const card = page.getByRole('dialog', {name: '남은 사용량'});
  await icon(page, 'codex').focus();
  await page.keyboard.press('Enter');
  await card.waitFor();
  assert.deepEqual(await card.locator('.usage-name span').allTextContents(),
    ['Claude · 이 PC', 'Claude · 계정 2', 'Codex · 이 PC', 'Antigravity · 이 PC']);
  assert.equal(await card.locator('.usage-name em').count(), 3);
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
    assert.match(await card.innerText(), /Claude · This PC[\s\S]*5-hour 72% left, Weekly 60% left[\s\S]*Claude · Account 2/);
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
  assert.equal(await icon(page, 'sample-low' as ProviderId).locator('.usage-letter').textContent(), 'L');
  const more = page.locator('.usage-list [data-more]');
  assert.equal(await more.innerText(), '모두 보기 (4개 더)');
  await more.click();
  const card = page.getByRole('dialog', {name: '남은 사용량'});
  await card.waitFor();
  assert.equal(await card.locator('.usage-row').count(), 9);
  const none = card.locator('[data-usage="sample-none"]');
  assert.match(await none.innerText(), /^N?\s*No reading\s+사용량 모름$/);
  assert.equal(await none.locator('.usage-unknown').count(), 1);
  assert.equal(await none.locator('.usage-value,.usage-pip').count(), 0, 'neither a full nor an empty ring');
  await shot(page, 'card-eight');
  await page.keyboard.press('Escape');
  await card.waitFor({state: 'detached'});
  assert.equal(await more.evaluate(button => button === document.activeElement), true);
});

test('an AI without a readable limit says so in words, and a long name is cut', {skip}, async t => {
  const {page} = await open(t, {ais: [EIGHT[3]!, EIGHT[4]!, EIGHT[0]!]});
  assert.equal(await icon(page, 'sample-none' as ProviderId).getAttribute('aria-label'), 'No reading: 사용량 모름');
  assert.equal(await icon(page, 'sample-none' as ProviderId).locator('.usage-text').textContent(), '사용량 모름');
  assert.deepEqual(await levels(page, 'sample-none' as ProviderId), {ring: 'unknown', pips: []});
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
    assert.equal(await page.locator('table image:visible').count(), 21, 'an entry in the logo table is drawn');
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
      assert.deepEqual(await page.locator(`.usage-${place} image:visible`).evaluateAll(images => images.map(image =>
        [image.getAttribute('href'), Number(image.getAttribute('width'))])), [14.5, 14.5, 14.5].map(size => [theme === 'dark' ? DARK : LIGHT, size]));
      // Inside the ring and above the dots, in the icon's own units.
      const marks = await page.locator(`.usage-${place} .usage-glyph`).evaluateAll(glyphs => glyphs.map(glyph => {
        const image = glyph.querySelector('image')!, pip = glyph.querySelector<SVGCircleElement>('.usage-pip')!;
        const [x, y, size] = ['x', 'y', 'width'].map(name => Number(image.getAttribute(name)));
        return {corner: Math.hypot(20 - x!, 20 - y!), bottom: y! + size!, pips: pip.cy.baseVal.value - pip.r.baseVal.value};
      }));
      for (const mark of marks) assert.ok(mark.corner < 16.5 - 1.5 && mark.bottom < mark.pips, JSON.stringify(mark));
    }
    // The words for screen readers are those of the letters' time.
    assert.equal(await icon(page, 'claude-code').getAttribute('aria-label'), 'Claude, 이 PC: 5시간 72% 남음, 주간 60% 남음, 사용 중');
    assert.equal(await page.locator('.usage-glyph:not([aria-hidden="true"])').count(), 0);
    await shot(page, 'logos-' + theme);
    await icon(page, 'codex').click();
    const card = page.getByRole('dialog');
    await card.waitFor();
    assert.equal(await card.locator('image:visible').count(), 4);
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
  assert.equal(await icon(page, 'claude-code').locator('.usage-slash').getAttribute('d'), 'M16.5 38.5 23.5 32.5');
  for (const place of ['list', 'bar']) {
    assert.equal(await icon(page, 'codex', place).locator('image:visible').count(), 1);
    assert.equal(await icon(page, 'codex', place).locator('.usage-stop').count(), 1);
  }
  assert.equal(await icon(page, 'antigravity').locator('.usage-letter').textContent(), 'A', 'no file, so the letter');
  await shot(page, 'logos-bad-dark');
});

test('a failed request, a broken picture or a foreign address leaves the letters', {skip}, async t => {
  for (const [logos, letters] of [
    ['fail', ['C', 'X', 'A']],
    [{'claude-code': {light: BROKEN, dark: BROKEN}, codex: {light: 'https://elsewhere.test/x.svg', dark: LIGHT}, antigravity: PAIR}, ['C', 'X']],
    [{'claude-code': {light: LIGHT, dark: BROKEN}}, ['X', 'A']],
  ] as const) {
    const {page, server} = await open(t, {logos});
    if (logos !== 'fail') await page.locator('image').first().waitFor({state: 'attached'});
    else await page.clock.runFor(2 * 60_000);
    assert.deepEqual(await page.locator('.usage-list .usage-letter').allTextContents(), [...letters]);
    assert.equal(server.logoReads, 1);
    // A broken dark picture falls back to the light one.
    if (letters.length === 2 && letters[0] === 'X')
      assert.equal(await icon(page, 'claude-code').locator('image:visible').getAttribute('href'), LIGHT);
  }
});

// Marks of a colour nothing else in the icon has, with more or less empty space around them.
const magenta = (svg: string, ...rect: number[]) => {
  const [x, y, width, height] = rect;
  const data = 'data:image/svg+xml;base64,' + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${svg}>` +
    (rect.length ? `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="#f0f"/>` : '') + '</svg>').toString('base64');
  return {light: data, dark: data};
};

/** The box of the mark as it is really painted, in the icon's 40 units: a copy of the icon is drawn 400px large. */
async function painted(page: Page, ai: ProviderId) {
  const glyph = (await icon(page, ai).locator('.usage-glyph').elementHandle())!;
  await glyph.evaluate(svg => {
    const copy = svg.cloneNode(true) as SVGElement;
    copy.id = 'big';
    copy.setAttribute('width', '400');
    copy.setAttribute('height', '400');
    copy.setAttribute('style', 'position:fixed;left:0;top:0;z-index:99;background:#000');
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
    return {left: left / 10, top: top / 10, right: right / 10, bottom: bottom / 10};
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
    const {page} = await open(t, {logos});
    await page.locator('image').first().waitFor({state: 'attached'});
    for (const [ai, ratio] of Object.entries(shapes) as [ProviderId, number][]) {
      const box = await painted(page, ai), width = box.right - box.left, height = box.bottom - box.top, say = ai + JSON.stringify(box);
      assert.ok(Math.abs(width - 14.5) < 0.6 && Math.abs(height - 14.5 / ratio) < 0.6, say);
      assert.ok(Math.abs((box.left + box.right) / 2 - 20) < 0.5 && Math.abs((box.top + box.bottom) / 2 - 20) < 0.5, say);
      // The ring's inner edge is 15 from the middle, the dots begin at 33.85.
      assert.ok(Math.hypot(width / 2, height / 2) < 15 && box.bottom < 33.85, say);
    }
    await shot(page, 'logos-margins');
  }
});

test('a picture with nothing on it leaves the letter', {skip}, async t => {
  const {page} = await open(t, {logos: {'claude-code': magenta('viewBox="0 0 10 10"'), codex: PAIR}});
  await page.locator('image').first().waitFor({state: 'attached'});
  assert.deepEqual(await page.locator('.usage-list .usage-letter').allTextContents(), ['C', 'A']);
});
