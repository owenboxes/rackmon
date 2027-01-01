// The two tabs of the team screen in the installed Edge against the fake server, which runs the real organisation rules.
// AW_PATCH_SHOTS=<folder> also saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Locator, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {createClient} from '../frontend/core/client.js';
import type {AppTeam} from '../shared/app-api.js';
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

async function open(t: TestContext, {lang = 'ko', theme = 'light' as 'dark' | 'light', width = 1280, height = 900} = {}) {
  const fake = await startFakeApi({scenario: 'working', staticRoot: dist});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, reducedMotion: 'reduce',
    locale: lang === 'ko' ? 'ko-KR' : 'en-US', hasTouch: width < 780});
  t.after(() => context.close());
  context.setDefaultTimeout(15_000);
  await context.addInitScript(value => localStorage.setItem('agent-world.lang', value), lang);
  // tsx names the functions inside page.evaluate with a helper the page does not have.
  await context.addInitScript('globalThis.__name = value => value');
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  t.after(() => assert.deepEqual(errors, []));
  const api = createClient({base: fake.url, headers: {origin: fake.url}});
  await page.goto(`${fake.url}/#build/${FAKE_PROJECT}`);
  const org = () => api.call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}});
  const saved = async () => (await org()).org!.tenants[0]!;
  return {page, saved, org, api, url: fake.url};
}
async function shot(page: Page, name: string) {
  const folder = process.env.AW_PATCH_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  const size = page.viewportSize()!, height = await page.locator('.main').evaluate(e => e.scrollHeight);
  if (height + 60 > size.height && size.width >= 780) await page.setViewportSize({width: size.width, height: height + 60});
  await page.waitForTimeout(300);
  await page.screenshot({path: join(folder, name + '.png')});
  await page.setViewportSize(size);
}
const fits = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll('.aw, .main, .side, [data-screen], .fl-tab, .fl-scroll')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className));
const tab = (page: Page, name: '흐름' | '팀' | 'Flow' | 'Team') => page.getByRole('tab', {name, exact: true});
const selected = async (target: Locator) => await target.getAttribute('aria-selected') === 'true';
const box = (page: Page, name: string) => page.locator('.fl-map').getByRole('button', {name, exact: true});
const panel = (page: Page) => page.locator('.fl-panel');
const saveButton = (page: Page) => page.getByRole('button', {name: '이 팀으로 저장'});
async function save(page: Page) {
  await saveButton(page).click();
  await page.getByText('팀을 저장했습니다. 다음 작업부터 적용됩니다.').waitFor();
}
const boxes = (page: Page, kind: string) => page.locator(`.fl-map .fl-box.${kind} .fl-title`).allTextContents();

/** What the screen really drew: no line over another, through a box or through the group, and no box on another. */
const overlaps = (page: Page) => page.locator('.fl-map').evaluate(map => {
  const found: string[] = [], rect = (e: Element) => e.getBoundingClientRect();
  const drawn = [...map.querySelectorAll<HTMLElement>('.fl-box')].map(e => ({name: e.dataset.box!, r: rect(e), h: parseFloat(e.style.height)}));
  const group = map.querySelector('.fl-group');
  const lines = [...map.querySelectorAll('line')].map(e => rect(e));
  const shared = (a: number, b: number, c: number, d: number) => Math.min(b, d) - Math.max(a, c);
  for (const {name, r, h} of drawn) if (Math.abs(r.height - h) > .5) found.push(`${name} is ${r.height}px high, not ${h}`);
  drawn.forEach((a, i) => drawn.slice(i + 1).forEach(b => {
    if (shared(a.r.left, a.r.right, b.r.left, b.r.right) > .5 && shared(a.r.top, a.r.bottom, b.r.top, b.r.bottom) > .5) found.push(`${a.name} covers ${b.name}`);
  }));
  lines.forEach((l, i) => {
    const flat = l.height < .5, at = `line ${Math.round(l.x)},${Math.round(l.y)} ${Math.round(l.width)}x${Math.round(l.height)}`;
    for (const {name, r} of [...drawn, ...(group ? [{name: 'group', r: rect(group)}] : [])]) {
      const through = flat ? l.y > r.top + .5 && l.y < r.bottom - .5 && shared(l.left, l.right, r.left, r.right) > .5
        : l.x > r.left + .5 && l.x < r.right - .5 && shared(l.top, l.bottom, r.top, r.bottom) > .5;
      if (through) found.push(`${at} runs over ${name}`);
    }
    for (const m of lines.slice(i + 1)) {
      if (flat === m.height < .5) {
        if (flat ? Math.abs(l.y - m.y) < 1 && shared(l.left, l.right, m.left, m.right) > .5
          : Math.abs(l.x - m.x) < 1 && shared(l.top, l.bottom, m.top, m.bottom) > .5) found.push(`${at} lies on another line`);
      } else {
        const [h, v] = flat ? [l, m] : [m, l];
        if (v.x > h.left + .5 && v.x < h.right - .5 && h.y > v.top + .5 && h.y < v.bottom - .5) found.push(`${at} crosses another line`);
      }
    }
  });
  return found;
});

test('with saved teams the flow opens first: goal, coordinator, teams, merge and one button to split by difficulty', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  assert.ok(await selected(tab(page, '흐름')));
  assert.deepEqual(await boxes(page, 'chip'), ['web', 'docs']);
  assert.equal(await page.locator('.fl-box.way, .fl-box.classify, .tm-box').count(), 0);
  await page.getByText('쉬운 일은 한 명이 바로 해서 사용량을 아낍니다.').waitFor();
  assert.doesNotMatch(await page.locator('[data-screen=team]').innerText(), /%|뒤집기|케이블/);
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await fits(page), []);
  await shot(page, '01-flow-default');

  await page.getByRole('button', {name: '난이도로 나누기 (추천)'}).click();
  assert.deepEqual(await boxes(page, 'way'), ['쉬움', '어려움', '모르겠음']);
  // Easy work goes straight to one team, which then shows twice: on its row and in the coordinator's group.
  assert.deepEqual(await boxes(page, 'team'), ['web']);
  assert.deepEqual(await boxes(page, 'chip'), ['web', 'docs']);
  assert.equal(await panel(page).getByRole('textbox', {name: '갈래 1 설명'}).inputValue(),
    '한 사람이 계획 없이 바로 끝낼 수 있다. 바꿀 것이 작고 분명해서 나눌 필요가 없다.');
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await fits(page), []);
  await shot(page, '03-flow-panel-open');
  // Choosing the team marks it in both places.
  await box(page, '쉬움에서 web 설정 (한 명이 바로)').click();
  assert.deepEqual(await page.locator('.fl-box[aria-pressed=true]').evaluateAll(list => list.map(e => e.getAttribute('data-node'))), ['team:web', 'team:web']);
  await box(page, '난이도 설정').click();
  assert.equal(await panel(page).getByRole('combobox', {name: '분류 모델', exact: true}).inputValue(), 'claude-haiku-5-5');
  await panel(page).getByRole('textbox', {name: '이름', exact: true}).first().press('Escape');
  await panel(page).getByText('칸을 누르면 설정이 여기에 열립니다.').waitFor();
  // The first picture of the split map: no focus ring and no pointer on it.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await shot(page, '02-flow-split');

  await save(page);
  const patch = (await saved()).patch!;
  assert.deepEqual(patch.cables, [{from: 'goal', to: 'classify:difficulty'},
    {from: 'classify:difficulty', out: 'easy', to: 'team:web'}, {from: 'classify:difficulty', out: 'hard', to: 'coordinator'}]);
  // Opened again, the same map is there.
  await page.reload();
  await page.locator('.fl-box.way').first().waitFor();
  assert.deepEqual(await boxes(page, 'team'), ['web']);
  assert.equal(await page.getByRole('button', {name: '난이도로 나누기 (추천)'}).count(), 0);
});

test('by keyboard only: split, open a branch, send it somewhere else, and come back to its box', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '');
  async function tabTo(name: string) {
    for (let i = 0; i < 80; i++) {
      if (await focused() === name) return;
      await page.keyboard.press('Tab');
    }
    assert.fail('no keyboard way to ' + name);
  }
  await tabTo('난이도로 나누기 (추천)');
  await page.keyboard.press('Enter');
  await page.locator('.fl-box.way').first().waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '갈래 1 이름');
  await page.keyboard.press('Escape');
  assert.equal(await focused(), '쉬움 갈래 설정');
  await tabTo('어려움 갈래 설정');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '갈래 2 이름');
  await tabTo('보낼 곳');
  const destination = panel(page).getByRole('combobox', {name: '보낼 곳'});
  assert.equal(await destination.inputValue(), 'coordinator');
  // The dropdown opens on a key, the arrows move inside it, and Enter takes the choice.
  const dropdownOpen = () => destination.evaluate(e => e.matches(':open'));
  await page.keyboard.press('Enter');
  assert.ok(await dropdownOpen());
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await destination.inputValue(), 'team:web');
  assert.deepEqual(await boxes(page, 'team'), ['web', 'web']);
  assert.equal(await focused(), '보낼 곳', 'the focus stays while the map is laid out again');
  assert.deepEqual(await overlaps(page), []);
  // Escape closes the open dropdown first, and only the next one the panel.
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  assert.ok(!await dropdownOpen());
  assert.equal(await focused(), '보낼 곳', 'the panel stays open');
  await page.keyboard.press('Escape');
  assert.equal(await focused(), '어려움 갈래 설정');
  await tabTo('이 팀으로 저장');
  await page.keyboard.press('Enter');
  await page.getByText('팀을 저장했습니다. 다음 작업부터 적용됩니다.').waitFor();
  assert.equal((await saved()).patch!.cables.find(c => c.out === 'hard')!.to, 'team:web');
});

test('both tabs edit one draft; a team box leads to its team; effort stands beside the model', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  await tab(page, '팀').click();
  const docs = page.getByRole('group', {name: 'docs', exact: true});
  await docs.getByRole('textbox', {name: '팀 이름'}).fill('문서');
  // No step to open: the effort is there.
  await page.getByRole('combobox', {name: 'web-1 노력'}).selectOption('high');
  assert.equal(await page.getByRole('button', {name: '세부 설정'}).count(), 0);
  await shot(page, '05-team-tab');
  // Arrows move between the tabs.
  await tab(page, '팀').press('ArrowLeft');
  assert.ok(await selected(tab(page, '흐름')));
  assert.deepEqual(await boxes(page, 'chip'), ['web', '문서']);

  await box(page, '코디네이터 설정').click();
  await panel(page).getByRole('checkbox', {name: 'web'}).uncheck();
  assert.ok(await panel(page).getByRole('checkbox', {name: '문서'}).isDisabled(), 'one team stays');
  await page.getByText('일이 오지 않는 팀').waitFor();
  assert.deepEqual(await boxes(page, 'chip'), ['문서']);
  await box(page, '문서 설정 (코디네이터가 나눔)').click();
  await panel(page).getByText('PC에서 바로').waitFor();
  await panel(page).getByRole('button', {name: '팀 탭에서 열기'}).click();
  assert.ok(await selected(tab(page, '팀')));
  await page.waitForFunction(() => (document.activeElement as HTMLInputElement | null)?.value === '문서');
  assert.equal(await page.getByRole('combobox', {name: 'web-1 노력'}).inputValue(), 'high', 'the draft is kept across tabs');

  await save(page);
  assert.ok(await selected(tab(page, '팀')), 'saving does not move the screen');
  const tenant = await saved();
  assert.equal(tenant.teams[1]!.name, '문서');
  assert.equal(tenant.teams[0]!.members.find(m => m.kind === 'worker')!.effort, 'high');
  assert.deepEqual(tenant.patch!.cables, [{from: 'coordinator', to: 'team:docs'}]);
});

test('a broken rule is said on the tab where it can be fixed and on the other one', {skip}, async t => {
  const {page} = await open(t);
  await page.getByRole('button', {name: '난이도로 나누기 (추천)'}).click();
  await tab(page, '팀').click();
  const web = page.getByRole('group', {name: 'web', exact: true});
  await web.getByRole('button', {name: '담당 폴더 편집'}).click();
  await web.getByRole('textbox', {name: '담당 폴더'}).fill('');
  await page.getByText('흐름에 고칠 곳이 있습니다.').waitFor();
  await page.getByRole('button', {name: '흐름 탭에서 고치기'}).click();
  await page.getByRole('alert').filter({hasText: '바로 일을 받는 팀에 담당 폴더를'}).waitFor();
  await page.getByText('팀 구성에 고칠 곳이 있습니다.').waitFor();
  assert.ok(await saveButton(page).isDisabled());
  assert.ok(await page.locator('.fl-box.way.bad').count());
  await shot(page, '09-flow-violation');
  // The broken row is sent to the coordinator, and only the folder of the team is left to fix.
  await page.locator('.fl-issues button').first().click();
  await panel(page).getByRole('combobox', {name: '보낼 곳'}).selectOption('coordinator');
  assert.equal(await page.locator('.fl-issues').count(), 0);
  await page.getByRole('button', {name: '팀 탭에서 고치기'}).click();
  assert.ok(await selected(tab(page, '팀')));

  // A team the flow uses is not removed without naming what goes with it.
  await web.getByRole('button', {name: '담당 폴더 편집'}).click();
  await web.getByRole('textbox', {name: '담당 폴더'}).fill('web');
  await tab(page, '흐름').click();
  await box(page, '쉬움 갈래 설정').click();
  await panel(page).getByRole('combobox', {name: '보낼 곳'}).selectOption('team:web');
  await tab(page, '팀').click();
  await page.getByRole('button', {name: 'web 팀 삭제'}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('분류 · 쉬움 → web').or(dialog.getByText('난이도 · 쉬움 → web')).waitFor();
  await dialog.getByRole('button', {name: '삭제'}).click();
  await page.getByText('흐름에 고칠 곳이 있습니다.').waitFor();
  await page.getByRole('button', {name: '흐름 탭에서 고치기'}).click();
  assert.deepEqual(await boxes(page, 'pick'), ['보낼 곳 고르기']);
  await box(page, '쉬움: 보낼 곳 고르기').click();
  await panel(page).getByRole('combobox', {name: '보낼 곳'}).selectOption('team:docs');
  assert.equal(await page.getByText('흐름에 고칠 곳이 있습니다.').count(), 0);
  assert.ok(await saveButton(page).isEnabled());
});

test('module settings: names, branches, and fixed words or a model; the module can go again', {skip}, async t => {
  const {page, saved} = await open(t, {theme: 'dark'});
  await page.getByRole('button', {name: '난이도로 나누기 (추천)'}).click();
  await box(page, '난이도 설정').click();
  const form = panel(page);
  await form.getByRole('combobox', {name: '고르는 방법'}).selectOption('rule');
  const words = form.getByRole('textbox', {name: '쉬움 단어'});
  await words.pressSequentially('오타, 문구');
  assert.equal(await words.inputValue(), '오타, 문구');
  await form.getByRole('button', {name: '+ 갈래'}).click();
  // A new branch starts at the coordinator, so nothing breaks.
  assert.deepEqual(await boxes(page, 'way'), ['쉬움', '어려움', '새 갈래', '모르겠음']);
  assert.equal(await page.locator('.fl-issues').count(), 0);
  await form.getByRole('textbox', {name: '새 갈래 단어'}).fill('남은 단어');
  await form.getByRole('button', {name: '새 갈래 갈래 빼기'}).click();
  await form.getByRole('button', {name: '+ 갈래'}).click();
  assert.equal(await form.getByRole('textbox', {name: '새 갈래 단어'}).inputValue(), '');
  await form.getByRole('button', {name: '새 갈래 갈래 빼기'}).click();
  await shot(page, '06-flow-dark');
  await save(page);
  const [module] = (await saved()).patch!.modules;
  assert.deepEqual(module!.kind === 'classify' && module.by, {type: 'rule', rules: [{branch: 'easy', words: ['오타', '문구']}]});

  await box(page, '난이도 설정').click();
  await form.getByRole('button', {name: '분류 없애기'}).click();
  await save(page);
  assert.ok(!('patch' in await saved()));
});

test('a project without teams opens on the Team tab, and stays there after the first save', {skip}, async t => {
  const {page, api, url} = await open(t);
  const made = await api.call('POST /api/projects', {request: {name: '새 프로젝트', rootCwd: 'C:\\work\\new-one'}});
  await page.goto(`${url}/#build/${made.id}`);
  await page.locator(`[data-project="${made.id}"] .tm-box`).first().waitFor();
  assert.ok(await selected(tab(page, '팀')));
  await save(page);
  assert.ok(await selected(tab(page, '팀')), 'the first save does not turn the screen over');
  await tab(page, '흐름').click();
  await page.locator('.fl-map').waitFor();
});

test('in a 1280px window with real scroll bars the map stands beside a long panel without scrolling sideways', {skip}, async t => {
  const real = await chromium.launch({executablePath: edge!, ignoreDefaultArgs: ['--hide-scrollbars']});
  t.after(() => real.close());
  const fake = await startFakeApi({scenario: 'working', staticRoot: dist});
  t.after(() => fake.close());
  const page = await real.newPage({viewport: {width: 1280, height: 600}, locale: 'ko-KR'});
  await page.addInitScript(() => localStorage.setItem('agent-world.lang', 'ko'));
  await page.goto(`${fake.url}/#build/${FAKE_PROJECT}`);
  await page.getByRole('button', {name: '난이도로 나누기 (추천)'}).click();
  await box(page, '난이도 설정').click();
  const main = await page.locator('.main').evaluate(e => ({bar: (e as HTMLElement).offsetWidth - e.clientWidth, long: e.scrollHeight > e.clientHeight}));
  assert.ok(main.long && main.bar > 5, 'the page has a scroll bar: ' + JSON.stringify(main));
  assert.deepEqual(await fits(page), []);
  const [map, side] = await Promise.all([page.locator('.fl-main').boundingBox(), panel(page).boundingBox()]);
  assert.ok(side!.x >= map!.x + map!.width - 1, 'the panel is beside the map');
});

/** Teams and branches put straight into the saved settings, with branches that go to different places. */
async function arrange(open_: Awaited<ReturnType<typeof open>>, teams: number, ways: number) {
  const {org, api, page} = open_, view = await org(), tenant = view.org!.tenants[0]!;
  tenant.teams = Array.from({length: teams}, (_, i): AppTeam => ({id: 'team:t' + i, name: '팀 ' + (i + 1), owns: ['t' + i], container: false,
    members: [{id: 'role:m' + i, kind: 'worker', agent: 'claude'}]}));
  const branches = Array.from({length: ways}, (_, i) => ({id: 'b' + (i + 1), name: '갈래 ' + (i + 1), hint: ''}));
  tenant.patch = {version: 1, modules: [{id: 'classify:1', kind: 'classify', name: '분류', branches, by: {type: 'model', agent: 'claude', model: 'claude-haiku-5-5'}}],
    cables: [{from: 'goal', to: 'classify:1'}, ...branches.map((b, i) => ({from: 'classify:1', out: b.id,
      to: i % 2 ? 'coordinator' : 'team:t' + (i / 2) % teams}))]};
  await api.call('PUT /api/projects/:id/org', {params: {id: FAKE_PROJECT}, request: {org: view.org!, revision: view.revision}});
  await page.reload();
  await page.locator('.fl-box.way').nth(ways).waitFor();
}

test('one, four and eight teams with two and four branches: the drawn lines and boxes never overlap', {skip}, async t => {
  const opened = await open(t), {page} = opened;
  await page.locator('.fl-map').waitFor();
  for (const teams of [1, 4, 8]) for (const ways of [2, 4]) {
    await arrange(opened, teams, ways);
    for (const [width, height] of [[1280, 900], [390, 844], [844, 390]] as const) {
      await page.setViewportSize({width, height});
      // The map is laid out again after the window changed: down the screen under 780px, across it from there.
      await page.waitForFunction(down => (document.querySelector<HTMLElement>('.fl-map')!.offsetWidth < 500) === down, width < 780);
      const label = `${teams} teams, ${ways} branches, ${width}px`;
      assert.equal(await page.locator('.fl-box.chip').count(), teams, label);
      assert.deepEqual(await overlaps(page), [], label);
      assert.deepEqual(await fits(page), [], label);
    }
    await page.setViewportSize({width: 1280, height: 900});
    if (teams === 8 && ways === 4) await shot(page, '04-flow-eight-teams');
  }
});

test('at phone width the flow runs down, and the settings come up from below', {skip}, async t => {
  const {page, saved} = await open(t, {width: 390, height: 844});
  await page.locator('.fl-map').waitFor();
  assert.equal(await panel(page).count(), 0, 'nothing covers the first screen');
  assert.deepEqual(await overlaps(page), []);
  await shot(page, '07-phone-default');
  await page.getByRole('button', {name: '난이도로 나누기 (추천)'}).tap();
  await page.locator('.fl-box.way').first().waitFor();
  assert.equal(await panel(page).count(), 0);
  const tops = await page.locator('.fl-box').evaluateAll(list => ['goal', 'classify', 'merge', 'result']
    .map(kind => list.find(e => e.classList.contains(kind))!.getBoundingClientRect().top));
  assert.deepEqual([...tops].sort((a, b) => a - b), tops);
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await fits(page), []);
  await shot(page, '07-phone-split');
  await box(page, '어려움 갈래 설정').tap();
  const sheet = await panel(page).boundingBox();
  assert.ok(Math.abs(sheet!.y + sheet!.height - 844) < 2 && sheet!.width === 390, JSON.stringify(sheet));
  await shot(page, '07-phone-panel');
  // The name and the way out stay in sight while the settings scroll.
  await panel(page).evaluate(e => e.scrollTop = e.scrollHeight);
  const head = (await panel(page).locator('.fl-head').boundingBox())!;
  assert.ok(Math.abs(head.y - sheet!.y) < 3, JSON.stringify([head, sheet]));
  await panel(page).getByRole('combobox', {name: '보낼 곳'}).selectOption('team:docs');
  await panel(page).getByRole('button', {name: '닫기'}).tap();
  assert.equal(await panel(page).count(), 0);
  await save(page);
  assert.equal((await saved()).patch!.cables.find(c => c.out === 'hard')!.to, 'team:docs');
});

test('English and dark: the flow has no Korean of its own', {skip}, async t => {
  const {page} = await open(t, {lang: 'en', theme: 'dark'});
  await page.getByRole('button', {name: 'Split by difficulty (recommended)'}).click();
  await page.locator('.fl-box.way').first().waitFor();
  assert.deepEqual(await overlaps(page), []);
  assert.doesNotMatch(await page.locator('[data-screen=team]').innerText(), /\p{Script=Hangul}/u);
  await shot(page, '08-english-dark');
  assert.deepEqual(await fits(page), []);
});
