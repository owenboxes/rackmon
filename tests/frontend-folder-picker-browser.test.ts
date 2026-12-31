// The folder button in the installed Edge, with a stand-in for the desktop app's bridge and without one.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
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
  dist = await mkdtemp(join(tmpdir(), 'aw-ui-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

// next: what the stand-in dialog answers. A string is picked, null is Cancel, false fails.
type Stub = {next: string | null | false; asked: unknown[]};
async function open(t: TestContext, scenario: Scenario, {lang = 'ko', bridge = true} = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs: 100});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width: 1200, height: 800}, locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  await context.addInitScript(value => localStorage.setItem('agent-world.lang', value), lang);
  // Script text: the test runner adds a helper to named functions that the page does not have.
  if (bridge) await context.addInitScript({content: `window.stub = {next: null, asked: []};
    window.agentWorldDesktop = Object.freeze({pickFolder: async options => {
      window.stub.asked.push(options);
      if (window.stub.next === false) throw Error('internal detail');
      return window.stub.next;
    }});`});
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  return {page, api: createClient({base: fake.url, headers: {origin: fake.url}}), go: (hash: string) => page.goto(fake.url + '/' + hash)};
}
const answer = (page: Page, next: Stub['next']) => page.evaluate(value => {(window as unknown as {stub: Stub}).stub.next = value;}, next);
const asked = (page: Page) => page.evaluate(() => (window as unknown as {stub: Stub}).stub.asked);
const focused = (page: Page, text: string) => page.waitForFunction(value => document.activeElement?.textContent === value, text);
const newProject = async (page: Page, label = '+ 새 프로젝트') => {
  await page.getByRole('button', {name: label}).click();
  return page.getByRole('dialog');
};

test('new project: the folder comes first, a pick fills it and an empty name, Cancel and failure change nothing', {skip}, async t => {
  const {page, go} = await open(t, 'empty');
  await go('#work');
  const form = await newProject(page), folder = form.getByLabel('폴더', {exact: true}), name = form.getByLabel('이름');
  const choose = form.getByRole('button', {name: '폴더 선택'});
  await form.getByText('작업 폴더(git worktree)는 앱이 만들므로', {exact: false}).waitFor();
  assert.ok(await folder.evaluate(e => e === document.activeElement), 'the folder is the first field');
  // By keyboard: the next stop is the button, and the focus comes back to it.
  await page.keyboard.press('Tab');
  await focused(page, '폴더 선택');
  await answer(page, 'C:\\fake\\picked\\my-shop');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('dialog input')!.value !== '');
  await focused(page, '폴더 선택');
  assert.deepEqual([await folder.inputValue(), await name.inputValue()], ['C:\\fake\\picked\\my-shop', 'my-shop']);
  assert.deepEqual(await asked(page), [{}]);

  await name.fill('내 가게');
  await answer(page, 'C:\\fake\\picked\\other');
  await choose.click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('dialog input')!.value.endsWith('other'));
  assert.equal(await name.inputValue(), '내 가게', 'a typed name stays');

  await answer(page, null);
  await choose.click();
  await focused(page, '폴더 선택');
  assert.deepEqual([await folder.inputValue(), await name.inputValue()], ['C:\\fake\\picked\\other', '내 가게']);
  assert.equal(await form.getByRole('alert').count(), 0);

  await answer(page, false);
  await choose.click();
  await form.getByRole('alert').getByText('폴더 선택 창을 열지 못했습니다. 경로를 직접 적어 주세요.').waitFor();
  assert.equal(await folder.inputValue(), 'C:\\fake\\picked\\other');
  assert.equal(await page.getByText('internal detail').count(), 0);
  assert.deepEqual((await asked(page)).at(-1), {start: 'C:\\fake\\picked\\other'});
  // The path can still be typed.
  await folder.fill('C:/fake/typed');
  await form.getByRole('button', {name: '만들기'}).click();
  await page.waitForURL(/#project\//);
});

test('project folder panel: the dialog starts at the current folder and saving stays a separate click', {skip}, async t => {
  const {page, api, go} = await open(t, 'working', {lang: 'en'});
  const root = async () => (await api.call('GET /api/projects')).projects.find(p => p.id === FAKE_PROJECT)!.rootCwd;
  await go('#project/' + FAKE_PROJECT);
  const row = page.locator('[data-setting=folder]');
  await row.getByRole('button', {name: 'Edit'}).click();
  await answer(page, 'C:\\fake\\moved');
  await row.getByRole('button', {name: 'Choose folder'}).click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-setting=folder] input')!.value === 'C:\\fake\\moved');
  await focused(page, 'Choose folder');
  assert.deepEqual(await asked(page), [{start: 'C:/fake/shop'}]);
  assert.equal(await root(), 'C:/fake/shop');
  await row.getByRole('button', {name: 'Save'}).click();
  await row.locator('input').waitFor({state: 'detached'});
  assert.equal(await root(), 'C:\\fake\\moved');
});

test('team folders: a folder inside the project is added once; others are refused in plain words', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go('#build/' + FAKE_PROJECT);
  const team = page.locator('.tm-box').first();
  await team.getByRole('button', {name: '담당 폴더 편집'}).click();
  const text = team.getByRole('textbox', {name: '담당 폴더'}), choose = team.getByRole('button', {name: '폴더 선택'});
  await text.fill('src');
  await answer(page, 'C:\\FAKE\\Shop\\web\\parts');
  await choose.click();
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('.tm-box textarea')!.value === 'src\nweb/parts');
  await focused(page, '폴더 선택');
  assert.deepEqual(await asked(page), [{start: 'C:/fake/shop'}]);
  const refuses = async (path: string, message: string) => {
    await answer(page, path);
    await choose.click();
    await team.getByRole('alert').getByText(message).waitFor();
    assert.equal(await text.inputValue(), 'src\nweb/parts');
  };
  await refuses('C:\\fake\\elsewhere', '프로젝트 폴더 밖은 담당 폴더로 정할 수 없습니다. 프로젝트 안의 폴더를 골라 주세요.');
  await refuses('C:\\fake\\shop', '프로젝트 폴더 전체는 담당 폴더로 정할 수 없습니다. 그 안의 폴더를 골라 주세요.');
  await refuses('C:\\fake\\shop\\app\\[id]', '쓸 수 없는 폴더 이름입니다: app/[id]');
  await answer(page, 'C:\\fake\\shop\\SRC');
  await choose.click();
  await team.getByRole('alert').waitFor({state: 'detached'});
  assert.equal(await text.inputValue(), 'src\nweb/parts');
});

test('without the desktop app there is no button and typing works', {skip}, async t => {
  const {page, go} = await open(t, 'working', {bridge: false});
  const absent = async () => assert.equal(await page.getByRole('button', {name: '폴더 선택'}).count(), 0);
  await go('#project/' + FAKE_PROJECT);
  await page.locator('[data-setting=folder]').getByRole('button', {name: '편집'}).click();
  await page.locator('[data-setting=folder] input').fill('C:/fake/typed');
  await absent();
  await go('#build/' + FAKE_PROJECT);
  await page.getByRole('button', {name: '담당 폴더 편집'}).first().click();
  await page.getByRole('textbox', {name: '담당 폴더'}).fill('src');
  await absent();
  await go('#work');
  await page.getByRole('button', {name: 'Work'}).click();
  const form = await newProject(page);
  await form.getByLabel('폴더', {exact: true}).fill('C:/fake/typed-new');
  await absent();
});
