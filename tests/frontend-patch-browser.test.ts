// The back of the team rack in the installed Edge against the fake server, which runs the real organisation rules.
// The same wiring is made by mouse, by keyboard and at phone width. AW_PATCH_SHOTS=<folder> also saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Locator, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {createClient} from '../frontend/core/client.js';
import {FAKE_PROJECT, startFakeApi} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-patch-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

async function open(t: TestContext, {lang = 'ko', theme = 'light' as 'dark' | 'light', width = 1280, height = 900, motion = 'reduce' as 'reduce' | 'no-preference'} = {}) {
  const fake = await startFakeApi({scenario: 'working', staticRoot: dist});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, reducedMotion: motion,
    locale: lang === 'ko' ? 'ko-KR' : 'en-US', hasTouch: width < 780});
  t.after(() => context.close());
  context.setDefaultTimeout(15_000);
  await context.addInitScript(value => localStorage.setItem('agent-world.lang', value), lang);
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  t.after(() => assert.deepEqual(errors, []));
  const api = createClient({base: fake.url, headers: {origin: fake.url}});
  await page.goto(`${fake.url}/#build/${FAKE_PROJECT}`);
  const saved = async () => (await api.call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}})).org!.tenants[0]!;
  return {page, saved};
}
async function shot(page: Page, name: string) {
  const folder = process.env.AW_PATCH_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  const size = page.viewportSize()!, height = await page.locator('.main').evaluate(e => e.scrollHeight);
  if (height + 60 > size.height) await page.setViewportSize({width: size.width, height: height + 60});
  await page.waitForTimeout(300);
  await page.screenshot({path: join(folder, name + '.png')});
  await page.setViewportSize(size);
}
const fits = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll('.aw, .main, .side, [data-screen], .pt-rack, dialog')].every(e => e.scrollWidth <= e.clientWidth + 1));
const flip = (page: Page) => page.getByRole('button', {name: /^(뒤집기|Flip)$/}).click();
const jack = (page: Page, start: string) => page.locator(`.pt-jack[aria-label^="${start}:"]`);
const addModule = (page: Page) => page.getByRole('button', {name: '+ 분류 모듈'}).click();
const saveButton = (page: Page) => page.getByRole('button', {name: '이 팀으로 저장'});
async function save(page: Page) {
  await saveButton(page).click();
  await page.getByText('팀을 저장했습니다. 다음 작업부터 적용됩니다.').waitFor();
}
const middle = async (target: Locator) => {const box = (await target.boundingBox())!; return {x: box.x + box.width / 2, y: box.y + box.height / 2};};
async function drag(page: Page, from: Locator, to: Locator) {
  await from.scrollIntoViewIfNeeded();
  const a = await middle(from);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  const b = await middle(to);
  await page.mouse.move(b.x, b.y, {steps: 8});
  await page.mouse.up();
}

// Goal into the module, easy to the docs team, hard to the coordinator.
const LINKS = [['목표 일 출력', '분류 일 입력', '분류'], ['분류 · 쉬움 일 출력', 'docs 일 입력', 'docs'], ['분류 · 어려움 일 출력', '코디네이터 일 입력', '코디네이터']] as const;
const WIRED = [{from: 'goal', to: 'classify:1'}, {from: 'classify:1', out: 'b1', to: 'team:docs'}, {from: 'classify:1', out: 'b2', to: 'coordinator'}];

test('by mouse: flip, drag from jack to jack, only jacks that fit light up, save with the teams', {skip}, async t => {
  const {page, saved} = await open(t, {height: 1000});
  await page.getByRole('group', {name: 'docs', exact: true}).waitFor();
  await shot(page, '01-front-light');
  await flip(page);
  await page.getByRole('group', {name: '배선', exact: true}).waitFor();
  assert.equal(await page.getByRole('button', {name: /^기본/}).getAttribute('aria-pressed'), 'true');
  // The default wiring: goal, coordinator, two teams, merge, and no cable the user could remove.
  assert.equal(await page.locator('.pt-cable.normal').count(), 5);
  assert.equal(await page.locator('.pt-cable.plugged').count(), 0);
  assert.equal(await page.getByText(/추천|검토/).count(), 0);
  await shot(page, '02-back-default-light');

  await addModule(page);
  await page.getByText('이 갈래에는 기본 연결이 없습니다', {exact: false}).first().waitFor();
  assert.ok(await saveButton(page).isDisabled());
  await shot(page, '06-back-violation-light');

  // While dragging from the goal only work inputs it can reach stay lit.
  const from = await middle(jack(page, '목표 일 출력'));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 60, from.y + 90, {steps: 5});
  const lit = await page.locator('.pt-jack.lit').evaluateAll(list => list.map(e => e.getAttribute('data-jack')).sort());
  assert.deepEqual(lit, ['in|classify:1|', 'in|team:docs|', 'in|team:web|']);
  await shot(page, '04-dragging-light');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(await page.locator('.pt-jack.lit, .pt-drag, dialog').count(), 0, 'Escape drops the drag and opens nothing');

  for (const [a, b] of LINKS) await drag(page, jack(page, a), jack(page, b));
  assert.equal(await page.locator('.pt-cable.plugged').count(), 3);
  assert.equal(await page.locator('dialog').count(), 0);
  await shot(page, '03-back-classify-light');

  // A cable is picked and removed; the other end can be dragged from too.
  await page.getByRole('button', {name: '케이블 분류 · 쉬움 → docs'}).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', {name: '빼기', exact: true}).click();
  assert.equal(await page.locator('.pt-cable.plugged').count(), 2);
  await drag(page, jack(page, 'docs 일 입력'), jack(page, '분류 · 쉬움 일 출력'));

  await save(page);
  const tenant = await saved();
  const byEnd = (list: {to: string}[]) => [...list].sort((a, b) => a.to.localeCompare(b.to));
  assert.deepEqual(byEnd(tenant.patch!.cables), byEnd(WIRED));
  assert.equal(tenant.patch!.modules[0]!.id, 'classify:1');
  assert.ok(await fits(page));
});

test('by keyboard: a jack, then its partner from the list; a saved wiring survives a front-side save', {skip}, async t => {
  const {page, saved} = await open(t);
  await flip(page);
  await addModule(page);
  for (const [a, , choice] of LINKS) {
    await jack(page, a).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('dialog').getByRole('button', {name: choice, exact: true}).press('Enter');
    await page.getByRole('dialog').waitFor({state: 'detached'});
    // The focus comes back to the jack, so the next one is a few tabs away.
    assert.ok(await jack(page, a).evaluate(e => e === document.activeElement), a);
  }
  // Every jack and cable has a name that can be read.
  assert.deepEqual(await page.locator('.pt-jack:not([aria-label]), .pt-cable:not([aria-label])').count(), 0);
  await save(page);
  assert.deepEqual((await saved()).patch!.cables, WIRED);
  const wired = (await saved()).patch;

  await flip(page);
  await page.getByRole('group', {name: 'docs', exact: true}).getByRole('textbox', {name: '팀 이름'}).fill('문서');
  await save(page);
  assert.deepEqual((await saved()).patch, wired);

  // A team preset replaces every team, so it names the cables that go with them.
  await page.getByRole('button', {name: /^혼자/}).click();
  await page.getByRole('dialog').getByText('분류 · 쉬움 → 문서').waitFor();
  await page.getByRole('dialog').getByRole('button', {name: '취소'}).click();

  // Removing a team with a cable names the cable and asks.
  await page.getByRole('button', {name: '문서 팀 삭제'}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('분류 · 쉬움 → 문서').waitFor();
  await dialog.getByRole('button', {name: '취소'}).click();
  await page.getByRole('group', {name: '문서', exact: true}).waitFor();
  await page.getByRole('button', {name: '문서 팀 삭제'}).click();
  await page.getByRole('dialog').getByRole('button', {name: '삭제'}).click();
  // The branch is left open, so the front says so and saving waits.
  await page.getByText('배선에 고칠 곳이 있습니다.').waitFor();
  assert.ok(await saveButton(page).isDisabled());
  await page.getByRole('button', {name: '뒤집어서 고치기'}).click();

  // A team without a number yet takes a cable.
  await flip(page);
  await page.getByRole('button', {name: '팀 꽂기'}).click();
  await flip(page);
  await jack(page, '분류 · 쉬움 일 출력').click();
  await page.getByRole('dialog').getByRole('button', {name: '새 팀', exact: true}).click();
  await save(page);
  const tenant = await saved(), made = tenant.teams.find(team => team.name === '새 팀')!;
  assert.equal(tenant.patch!.cables.find(c => c.out === 'b1')!.to, made.id);
});

test('at phone width the same wiring is made from the lists, and nothing runs off the side', {skip}, async t => {
  const {page, saved} = await open(t, {width: 390, height: 844});
  await page.locator('[data-screen=team] .tm-box').first().waitFor();
  await flip(page);
  await addModule(page);
  for (const [a, , choice] of LINKS) {
    await jack(page, a).tap();
    await page.getByRole('dialog').getByRole('button', {name: choice, exact: true}).tap();
  }
  assert.ok(await fits(page));
  await shot(page, '07-phone-classify-light');
  await page.getByRole('button', {name: '분류 설정'}).tap();
  await page.getByRole('dialog').waitFor();
  assert.ok(await fits(page));
  await page.getByRole('dialog').getByRole('button', {name: '닫기'}).tap();
  await save(page);
  assert.deepEqual((await saved()).patch!.cables, WIRED);
});

test('module settings: names, branches, and fixed words or a model', {skip}, async t => {
  const {page, saved} = await open(t, {theme: 'dark'});
  await flip(page);
  await page.getByRole('button', {name: /^쉬운 일은 바로/}).click();
  await page.getByRole('dialog').getByRole('combobox', {name: '쉬운 일을 할 팀'}).selectOption({label: 'docs'});
  await page.getByRole('dialog').getByRole('button', {name: '바꾸기'}).click();
  assert.equal(await page.getByRole('button', {name: /^쉬운 일은 바로/}).getAttribute('aria-pressed'), 'true');
  await shot(page, '08-back-classify-dark');
  // Nothing of the details shows until the module is opened.
  assert.equal(await page.getByRole('textbox', {name: '갈래 1 이름'}).count(), 0);
  await page.getByRole('button', {name: '난이도 설정'}).click();
  const dialog = page.getByRole('dialog');
  assert.equal(await dialog.getByRole('combobox', {name: '분류 모델', exact: true}).inputValue(), 'claude-haiku-5-5');
  await shot(page, '05-module-settings-dark');
  await dialog.getByRole('combobox', {name: '고르는 방법'}).selectOption('rule');
  const words = dialog.getByRole('textbox', {name: '쉬움 단어'});
  await words.pressSequentially('오타, 문구');
  assert.equal(await words.inputValue(), '오타, 문구');
  await dialog.getByRole('button', {name: '+ 갈래'}).click();
  await dialog.getByText('이 갈래에는 기본 연결이 없습니다', {exact: false}).waitFor();
  await dialog.getByRole('button', {name: '새 갈래 갈래 빼기'}).click();
  // The inputs show what will be saved: nothing typed earlier comes back after another method or a removed branch.
  const method = dialog.getByRole('combobox', {name: '고르는 방법'});
  await method.selectOption('model');
  await method.selectOption('rule');
  assert.equal(await words.inputValue(), '');
  await words.pressSequentially('오타, 문구');
  await dialog.getByRole('button', {name: '+ 갈래'}).click();
  await dialog.getByRole('textbox', {name: '새 갈래 단어'}).fill('남은 단어');
  await dialog.getByRole('button', {name: '새 갈래 갈래 빼기'}).click();
  await dialog.getByRole('button', {name: '+ 갈래'}).click();
  assert.equal(await dialog.getByRole('textbox', {name: '새 갈래 단어'}).inputValue(), '');
  await dialog.getByRole('button', {name: '새 갈래 갈래 빼기'}).click();
  await dialog.getByRole('button', {name: '닫기'}).click();
  await save(page);
  const [module] = (await saved()).patch!.modules;
  assert.deepEqual(module!.kind === 'classify' && module.by, {type: 'rule', rules: [{branch: 'easy', words: ['오타', '문구']}]});
  assert.equal((await saved()).patch!.cables.length, 3);

  // "Default" takes every cable and module away again.
  await page.getByRole('button', {name: /^기본/}).click();
  await page.getByRole('dialog').getByRole('button', {name: '바꾸기'}).click();
  await save(page);
  assert.ok(!('patch' in await saved()));
});

test('a team that cannot be saved is said on the back too, and default links stay dashed', {skip}, async t => {
  const {page} = await open(t);
  await page.getByRole('group', {name: 'docs', exact: true}).getByRole('textbox', {name: '팀 이름'}).fill(' ');
  await flip(page);
  await page.getByText('팀 구성에 고칠 곳이 있습니다.').waitFor();
  assert.ok(await saveButton(page).isDisabled());
  // Lines that run together start at the shared jack, so their dashes fall on each other instead of into the gaps.
  const starts = await page.locator('.pt-cable.normal').evaluateAll(list => list.filter(e => e.getAttribute('data-cable')!.endsWith('|merge'))
    .map(e => e.querySelector('.pt-wire')!.getAttribute('d')!.split('H')[0]));
  assert.equal(starts.length, 2);
  assert.equal(new Set(starts).size, 1);
  assert.equal(await page.locator('.pt-cable.normal .pt-wire').first().evaluate(e => getComputedStyle(e).opacity), '1');
  await page.getByRole('button', {name: '앞면에서 고치기'}).click();
  await page.getByRole('textbox', {name: '팀 이름'}).first().waitFor();
});

test('English, dark, and the turn respects reduced motion', {skip}, async t => {
  const {page} = await open(t, {lang: 'en', theme: 'dark', motion: 'reduce'});
  await flip(page);
  assert.equal(await page.locator('.pt-board').evaluate(e => getComputedStyle(e).animationName), 'none');
  await page.getByRole('button', {name: '+ Sorting module'}).click();
  await page.getByText('This branch goes nowhere. Plug a cable in.', {exact: false}).first().waitFor();
  assert.doesNotMatch(await page.locator('[data-screen=team] .pt-board').innerText(), /\p{Script=Hangul}/u);
  await shot(page, '09-back-english-violation-dark');
  assert.ok(await fits(page));
  const moving = await open(t, {motion: 'no-preference'});
  await flip(moving.page);
  assert.equal(await moving.page.locator('.pt-board').evaluate(e => getComputedStyle(e).animationName), 'pt-turn');
});
