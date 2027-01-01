// "필요한 프로그램" on the settings and model screens. The setup route is answered here: no server installs anything.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import type {SetupProblem, SetupProgram, SetupState, SetupView} from '../shared/app-api.js';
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

const program = (id: 'sandboxes' | 'ollama', state: SetupState, problem: SetupProblem | null = null,
  installer: SetupProgram['installer'] = 'winget'): SetupProgram =>
  ({id, state, problem, installer, version: state === 'missing' || state === 'unsupported' ? null : '1.2.3'});
const seen = (sandboxes: SetupProgram, ollama: SetupProgram, more: Partial<SetupView> = {}): SetupView =>
  ({os: 'windows', programs: [sandboxes, ollama], job: null, signIn: null, ...more});
const nothing = () => seen(program('sandboxes', 'missing'), program('ollama', 'missing'));

type Look = {lang?: 'ko' | 'en'; theme?: 'light' | 'dark'; width?: number; height?: number; hash?: string; scenario?: 'empty' | 'working'};
async function open(t: TestContext, view: SetupView | null, {lang = 'ko', theme = 'light', width = 1280, height = 900,
  hash = '#settings', scenario = 'working'}: Look = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs: 100});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, locale: lang === 'ko' ? 'ko-KR' : 'en-US'});
  t.after(() => context.close());
  context.setDefaultTimeout(10_000);
  await context.addInitScript(value => {localStorage.setItem('agent-world.lang', value);}, lang);
  await context.addInitScript(() => {
    (window as any).opened = [];
    window.open = url => {(window as any).opened.push(String(url)); return null;};
  });
  const page = await context.newPage(), errors: string[] = [], sent: unknown[] = [];
  const server = {view, sent};
  if (view) await page.route('**/api/workplace/setup', async route => {
    if (route.request().method() === 'POST') sent.push(route.request().postDataJSON());
    await route.fulfill({json: server.view});
  });
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(fake.url + '/' + hash);
  await page.locator('.side, .aw-bar').first().waitFor();
  return {page, server};
}
const group = (page: Page) => page.locator('[data-setup]');
const row = (page: Page, id: string) => page.locator(`[data-setup] [data-program=${id}]`);
const opened = (page: Page) => page.evaluate(() => (window as any).opened as string[]);
/** No sideways scroll, and on a phone every button of this feature is 44px to press. */
async function narrow(page: Page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scroll');
  if (page.viewportSize()!.width >= 780) return;
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-setup] button, dialog button')]
    .map(b => ({text: b.textContent, box: b.getBoundingClientRect()})).filter(b => b.box.height > 0 && (b.box.height < 43.5 || b.box.width < 43.5))
    .map(b => `${b.text} ${Math.round(b.box.width)}x${Math.round(b.box.height)}`)), []);
}
async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.screenshot({path: join(folder, name + '.png')});
}

for (const [lang, theme, width] of [['ko', 'light', 1280], ['en', 'dark', 390]] as const) {
  test(`one button, a confirmation, the step in words, then ready (${lang}, ${theme}, ${width})`, {skip}, async t => {
    const word = (ko: string, en: string) => lang === 'ko' ? ko : en;
    const {page, server} = await open(t, nothing(), {lang, theme, width, height: width < 500 ? 844 : 900});
    const button = group(page).getByRole('button', {name: word('한 번에 준비하기', 'Set up everything')});
    await button.waitFor();
    await row(page, 'ollama').getByText(word('설치되지 않음', 'Not installed')).waitFor();
    await group(page).scrollIntoViewIfNeeded();
    await narrow(page);
    await shot(page, `missing-${lang}-${theme}-${width}`);

    await button.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText(word('‘설치하기’를 누르면 위 약관에 동의하는 것입니다.', 'Selecting “Install” accepts the terms above.')).waitFor();
    assert.equal(await dialog.locator('[data-confirm]').count(), 2);
    assert.ok((await dialog.innerText()).includes('2.1 GB'));
    assert.equal(await dialog.locator('a[target=_blank]').count(), 4);
    await narrow(page);
    await shot(page, `confirm-${lang}-${theme}-${width}`);
    await dialog.getByRole('button', {name: word('취소', 'Cancel')}).click();
    assert.deepEqual(server.sent, [], 'closing the dialog asks for nothing');

    await button.click();
    server.view = seen(program('sandboxes', 'missing'), program('ollama', 'missing'), {job: {program: 'ollama', step: 'install'}});
    await page.getByRole('dialog').getByRole('button', {name: word('설치하기', 'Install')}).click();
    await page.getByRole('dialog').waitFor({state: 'detached'});
    assert.deepEqual(server.sent, [{action: 'prepare', target: 'all', confirmed: true}]);
    await group(page).getByText(word('Ollama 설치 중… 몇 분 걸릴 수 있어요.', 'Installing Ollama… This can take a few minutes.')).waitFor();
    assert.equal(await button.count(), 0);
    await shot(page, `installing-${lang}-${theme}-${width}`);

    server.view = seen(program('sandboxes', 'signin'), program('ollama', 'ready'),
      {job: {program: 'sandboxes', step: 'signin'}, signIn: {url: 'https://login.docker.com/activate', code: 'ABCD-EFGH'}});
    await group(page).getByText('ABCD-EFGH').waitFor();
    assert.equal(await group(page).locator('[data-job=signin] a').getAttribute('href'), 'https://login.docker.com/activate');
    await narrow(page);
    await shot(page, `signin-${lang}-${theme}-${width}`);

    server.view = seen(program('sandboxes', 'ready'), program('ollama', 'ready'));
    await row(page, 'sandboxes').getByText(word('준비됨', 'Ready')).waitFor();
    assert.equal(await button.count(), 0, 'nothing to press once all is ready');
    await narrow(page);
    await shot(page, `ready-${lang}-${theme}-${width}`);
  });
}

for (const [lang, theme, width] of [['ko', 'dark', 390], ['en', 'light', 1280]] as const) {
  test(`what went wrong is said, and each program can be prepared alone (${lang}, ${theme}, ${width})`, {skip}, async t => {
    const word = (ko: string, en: string) => lang === 'ko' ? ko : en;
    const {page, server} = await open(t, seen(program('sandboxes', 'off', 'virtualization'), program('ollama', 'missing', 'network')),
      {lang, theme, width, height: 844});
    await row(page, 'sandboxes').getByRole('status').waitFor();
    assert.ok((await row(page, 'sandboxes').getByRole('status').innerText()).includes(word('하이퍼바이저', 'Hypervisor')));
    assert.equal(await row(page, 'ollama').getByRole('link').getAttribute('href'), 'https://ollama.com/download');
    await group(page).getByRole('button', {name: word('보기', 'View')}).click();
    const alone = group(page).getByRole('button', {name: word('Ollama만 준비하기', 'Set up Ollama only')});
    await alone.scrollIntoViewIfNeeded();
    await narrow(page);
    await shot(page, `problems-${lang}-${theme}-${width}`);
    await alone.click();
    const dialog = page.getByRole('dialog');
    assert.equal(await dialog.locator('[data-confirm]').count(), 1);
    await dialog.getByRole('button', {name: word('설치하기', 'Install')}).click();
    await dialog.waitFor({state: 'detached'});
    assert.deepEqual(server.sent, [{action: 'prepare', target: 'ollama', confirmed: true}]);

    server.view = seen(program('sandboxes', 'ready'), program('ollama', 'missing', 'underway'));
    await group(page).getByRole('button', {name: word('다시 확인', 'Check again'), exact: true}).click();
    await row(page, 'ollama').getByText(word('이미 설치가 진행 중이에요. 끝나면 다시 확인을 눌러 주세요.',
      'An installation is already running. When it ends, press Check again.')).waitFor();
  });
}

test('a PC that cannot run sbx, with Ollama ready, has no button to press', {skip}, async t => {
  const {page} = await open(t, seen(program('sandboxes', 'unsupported'), program('ollama', 'ready'), {os: 'mac'}));
  await row(page, 'sandboxes').getByText('Apple 칩 맥', {exact: false}).waitFor();
  assert.equal(await group(page).getByRole('button', {name: '한 번에 준비하기'}).count(), 0);
});

test('virtualization off alone leaves nothing to press but looking again', {skip}, async t => {
  const {page} = await open(t, seen(program('sandboxes', 'off', 'virtualization'), program('ollama', 'ready')));
  await group(page).getByRole('button', {name: '다시 확인'}).waitFor();
  assert.equal(await group(page).getByRole('button', {name: '한 번에 준비하기'}).count(), 0);
});

test('without an installer the official page is opened by the confirmation, not before', {skip}, async t => {
  const {page, server} = await open(t, seen(program('sandboxes', 'ready'), program('ollama', 'missing', null, 'page'), {os: 'mac'}));
  await group(page).getByRole('button', {name: '한 번에 준비하기'}).click();
  assert.deepEqual(await opened(page), []);
  const dialog = page.getByRole('dialog');
  assert.ok((await dialog.innerText()).includes('250 MB'));
  await dialog.getByRole('button', {name: '설치 페이지 열기'}).click();
  await dialog.waitFor({state: 'detached'});
  assert.deepEqual(await opened(page), ['https://ollama.com/download']);
  assert.deepEqual(server.sent, [{action: 'prepare', target: 'all', confirmed: true}]);
});

test('the model screen installs Ollama with the same confirmation', {skip}, async t => {
  const {page, server} = await open(t, nothing(), {hash: '#models', scenario: 'empty'});
  const button = page.getByRole('button', {name: 'Ollama 설치'});
  await button.waitFor();
  await shot(page, 'models-ko-light-1280');
  await button.click();
  const dialog = page.getByRole('dialog');
  assert.equal(await dialog.locator('[data-confirm]').count(), 1);
  assert.deepEqual(server.sent, []);
  let reads = 0;
  page.on('request', request => {if (request.url().endsWith('/api/models')) reads++;});
  server.view = seen(program('sandboxes', 'missing'), program('ollama', 'missing'), {job: {program: 'ollama', step: 'install'}});
  await dialog.getByRole('button', {name: '설치하기'}).click();
  await dialog.waitFor({state: 'detached'});
  assert.deepEqual(server.sent, [{action: 'prepare', target: 'ollama', confirmed: true}]);
  // Installed and still being started: the step stays on the screen.
  server.view = seen(program('sandboxes', 'missing'), program('ollama', 'off'), {job: {program: 'ollama', step: 'start'}});
  await page.getByText('Ollama 켜는 중…').waitFor();
  await page.waitForTimeout(500);
  assert.equal(reads, 0, 'the model screen waits for the job to end');
  const again = page.waitForRequest(request => request.url().endsWith('/api/models'));
  server.view = seen(program('sandboxes', 'missing'), program('ollama', 'ready'));
  await again;
});

test('a server that cannot install keeps the download page and shows no group', {skip}, async t => {
  const {page} = await open(t, null, {hash: '#models', scenario: 'empty'});
  await page.getByRole('button', {name: '설치 페이지 열기'}).click();
  assert.deepEqual(await opened(page), ['https://ollama.com/download']);
  await page.goto(page.url().replace('#models', '#settings'));
  await page.getByRole('heading', {name: '설정'}).waitFor();
  await page.waitForTimeout(500);
  assert.equal(await group(page).count(), 0);
});
