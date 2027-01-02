// The team screen and its flow map in the installed Edge against the fake server, which runs the real organisation rules.
// AW_PATCH_SHOTS=<folder> also saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {createClient} from '../frontend/core/client.js';
import type {AppTeam} from '../shared/app-api.js';
import {FAKE_PROJECT, startFakeApi} from './fakes/app-api.js';
import {agentRow, aiButton, box, choose, openTeam, save, saveButton, setAi, settings} from './fakes/team-screen.js';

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
  [...document.querySelectorAll('.aw, .main, .side, [data-screen], .tb-head, .tb-top, .tb-flow')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className));
/** The box names of one kind, as drawn. A team drawn with its agents is a 'card'. */
const boxes = (page: Page, kind: string) => page.locator(`.fl-map .fl-box.${kind} .fl-title`).allTextContents();
const add = (page: Page, item: string) => choose(page, '+ 추가', item);
const split = (page: Page) => add(page, '난이도로 나누기 (추천)');
const direction = (page: Page, name: '가로' | '세로') => page.getByRole('group', {name: '흐름 방향'}).getByRole('button', {name, exact: true}).click();
const chosen = (page: Page) => settings(page).getAttribute('data-selected');
const heading = (page: Page) => settings(page).locator('h2').textContent();
/** The accessible name of what has the focus; '' when the page itself has it. */
const focused = (page: Page) => page.evaluate(() => {
  const e = document.activeElement;
  if (!e || e === document.body || e.tagName === 'DIALOG') return '';
  const by = e.getAttribute('aria-labelledby');
  return (by ? document.getElementById(by)!.textContent : e.getAttribute('aria-label') ?? e.textContent) ?? '';
});
/** Nothing of a team's card may reach out of it. */
const spilled = (page: Page) => page.locator('.fl-map').evaluate(map => [...map.querySelectorAll('.fl-box.card')].flatMap(card => {
  const frame = card.getBoundingClientRect();
  return [...card.children].filter(child => {
    const r = child.getBoundingClientRect();
    return r.width > 2 && (r.bottom > frame.bottom + .5 || r.right > frame.right + .5 || r.left < frame.left - .5);
  }).map(child => `${card.getAttribute('data-node')}: ${child.className} ${child.textContent}`);
}));
async function addProject(opened: Awaited<ReturnType<typeof open>>) {
  const {page, api, url} = opened;
  const made = await api.call('POST /api/projects', {request: {name: '새 프로젝트', rootCwd: 'C:\\work\\new-one'}});
  await page.goto(`${url}/#build/${made.id}`);
  await page.locator(`[data-project="${made.id}"] .fl-box.card`).first().waitFor();
  return made.id;
}

/** What the screen really drew: no line over another, through a box or through the group (but on the way to a team below),
 *  no box on another, and the words on the way back on nothing. */
const overlaps = (page: Page) => page.locator('.fl-map').evaluate(map => {
  const found: string[] = [], rect = (e: Element) => e.getBoundingClientRect();
  const shared = (a: number, b: number, c: number, d: number) => Math.min(b, d) - Math.max(a, c);
  const drawn = [...map.querySelectorAll<HTMLElement>('.fl-box')].map(e => ({name: e.dataset.box!, r: rect(e), h: parseFloat(e.style.height)}));
  const group = map.querySelector('.fl-group');
  const lines = [...map.querySelectorAll('line')].map(e => rect(e));
  const words = [...map.querySelectorAll('.fl-words')].map(e => ({name: 'the words ' + e.textContent, r: rect(e), e: e as HTMLElement}));
  // The way to a team below starts at its team's card, inside the group.
  const under = group && [...map.querySelectorAll<HTMLElement>('.fl-box.card')].some(c => c.querySelector('.fl-note'));
  for (const {name, r, e} of words) {
    if (e.scrollWidth > e.clientWidth + 1) found.push(name + ' are cut');
    for (const other of [...drawn, ...words.filter(w => w.e !== e)]) {
      if (shared(r.left, r.right, other.r.left, other.r.right) > .5 && shared(r.top, r.bottom, other.r.top, other.r.bottom) > .5) found.push(`${name} lie on ${other.name}`);
    }
  }
  for (const {name, r, h} of drawn) if (Math.abs(r.height - h) > .5) found.push(`${name} is ${r.height}px high, not ${h}`);
  drawn.forEach((a, i) => drawn.slice(i + 1).forEach(b => {
    if (shared(a.r.left, a.r.right, b.r.left, b.r.right) > .5 && shared(a.r.top, a.r.bottom, b.r.top, b.r.bottom) > .5) found.push(`${a.name} covers ${b.name}`);
  }));
  lines.forEach((l, i) => {
    const flat = l.height < .5, at = `line ${Math.round(l.x)},${Math.round(l.y)} ${Math.round(l.width)}x${Math.round(l.height)}`;
    for (const {name, r} of [...drawn, ...(group && !under ? [{name: 'group', r: rect(group)}] : [])]) {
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

test('one screen: the first team above, the flow below; no tabs, rack or side panel', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  assert.equal(await page.locator('[role=tab], .tm-box, .tm-tree, .tm-view, aside.fl-panel').count(), 0);
  assert.equal(await chosen(page), 'team:web');
  assert.equal(await heading(page), 'web');
  assert.deepEqual(await boxes(page, 'card'), ['web', 'docs']);
  assert.equal(await page.locator('.fl-box.way, .fl-box.classify').count(), 0);
  // Who is in each team stands in its box, the coordinator marked.
  assert.deepEqual(await page.locator('.fl-box[data-node="team:web"] .fl-agent').allTextContents(), ['◆ web-lead (코디네이터)', 'web-1']);
  assert.deepEqual(await page.locator('.fl-box[data-node="team:docs"] .fl-agent').allTextContents(), ['docs-1']);
  assert.doesNotMatch(await page.locator('[data-screen=team]').innerText(), /%|뒤집기|케이블|랙/);
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await spilled(page), []);
  assert.deepEqual(await fits(page), []);
  await shot(page, '01-default');

  await page.getByRole('button', {name: '+ 추가', exact: true}).click();
  await page.getByText('쉬운 일은 한 명이 바로 해서 사용량을 아낍니다.').waitFor();
  assert.deepEqual(await page.locator('.tb-list button>span').allTextContents(), ['팀', '에이전트', '팀 코디네이터', '아래 팀', '난이도로 나누기 (추천)', '검토']);
  await shot(page, '02-add-menu');
  // A press outside closes the menu and nothing is added.
  await page.locator('.tb-flow h2').click();
  assert.equal(await page.locator('.tb-list').count(), 0);

  await split(page);
  assert.deepEqual(await boxes(page, 'way'), ['쉬움', '어려움', '모르겠음']);
  // Easy work goes straight to one team, which then shows twice: on its way and in the coordinator's group.
  assert.deepEqual(await boxes(page, 'direct'), ['web']);
  assert.deepEqual(await boxes(page, 'card'), ['web', 'docs']);
  // The way that was added is chosen and set above.
  assert.equal(await heading(page), '쉬움');
  assert.equal(await settings(page).getByRole('textbox', {name: '갈래 1 설명'}).inputValue(),
    '한 사람이 계획 없이 바로 끝낼 수 있다. 바꿀 것이 작고 분명해서 나눌 필요가 없다.');
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await fits(page), []);
  await shot(page, '03-split');
  // Choosing the team marks it in both places.
  await box(page, '쉬움에서 web 설정 (한 명이 바로)').click();
  assert.deepEqual(await page.locator('.fl-map [aria-pressed=true]').evaluateAll(list => list.map(e => e.closest('.fl-box')!.getAttribute('data-node'))),
    ['team:web', 'team:web']);
  assert.equal(await heading(page), 'web');
  await box(page, '난이도 설정').click();
  await aiButton(page, '분류 AI').filter({hasText: /Claude · .*Haiku/}).waitFor();
  await box(page, '합치기 설정').click();
  await settings(page).getByText('검사를 통과해야 프로젝트에 들어갑니다. 뺄 수 없습니다.').waitFor();
  await box(page, '목표 설정').click();
  await settings(page).getByRole('combobox', {name: '바로 보낼 곳'}).waitFor();

  await save(page);
  const patch = (await saved()).patch!;
  assert.deepEqual(patch.cables, [{from: 'goal', to: 'classify:difficulty'},
    {from: 'classify:difficulty', out: 'easy', to: 'team:web'}, {from: 'classify:difficulty', out: 'hard', to: 'coordinator'}]);
  // Opened again, the same map is there, and the work cannot be split twice.
  await page.reload();
  await page.locator('.fl-box.way').first().waitFor();
  assert.deepEqual(await boxes(page, 'direct'), ['web']);
  await page.getByRole('button', {name: '+ 추가', exact: true}).click();
  const again = page.locator('.tb-list').getByRole('button', {name: '난이도로 나누기 (추천)'});
  assert.ok(await again.isDisabled());
  assert.match(await again.innerText(), /이미 일을 나누어 보내고 있습니다/);
});

test('by keyboard only: add a team, set its AI, split, open a branch, send it elsewhere, come back and save', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  async function tabTo(name: string, key = 'Tab') {
    for (let i = 0; i < 100; i++) {
      if (await focused(page) === name) return;
      await page.keyboard.press(key);
    }
    assert.fail('no keyboard way to ' + name);
  }
  const addByKeys = async (item: string) => {
    await tabTo('+ 추가');
    await page.keyboard.press('Enter');
    await tabTo(item);
    await page.keyboard.press('Enter');
  };
  // Escape closes the menu and stays on its button.
  await tabTo('+ 추가');
  await page.keyboard.press('Enter');
  await page.locator('.tb-list').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.tb-list').count(), 0);
  assert.equal(await focused(page), '+ 추가');

  await addByKeys('팀');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '팀 이름');
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('server');
  assert.equal(await heading(page), 'server');
  assert.deepEqual(await boxes(page, 'card'), ['web', 'docs', 'server']);
  await tabTo('에이전트 AI');
  await page.keyboard.press('Enter');
  await tabTo('에이전트');
  await page.keyboard.press('Enter');
  await tabTo('Codex');
  await page.keyboard.press('Enter');
  await tabTo('완료');
  await page.keyboard.press('Enter');
  await page.locator('dialog.ai-settings-box').waitFor({state: 'detached'});
  assert.equal(await focused(page), '에이전트 AI', 'the focus returns to the button');
  await addByKeys('에이전트');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '에이전트 2 이름');

  await addByKeys('난이도로 나누기 (추천)');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '갈래 1 이름');
  await page.keyboard.press('Escape');
  assert.equal(await focused(page), '쉬움 갈래 설정');
  await tabTo('어려움 갈래 설정');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '갈래 2 이름');
  await tabTo('보낼 곳');
  const destination = settings(page).getByRole('combobox', {name: '보낼 곳'});
  assert.equal(await destination.inputValue(), 'coordinator');
  // The dropdown opens on a key, the arrows move inside it, and Enter takes the choice.
  const dropdownOpen = () => destination.evaluate(e => e.matches(':open'));
  await page.keyboard.press('Space');
  assert.ok(await dropdownOpen());
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await destination.inputValue(), 'team:web');
  assert.deepEqual(await boxes(page, 'direct'), ['web', 'web']);
  assert.equal(await focused(page), '보낼 곳', 'the focus stays while the map is laid out again');
  assert.deepEqual(await overlaps(page), []);
  // Escape closes the open dropdown first, and only the next one goes back to the map.
  await page.keyboard.press('Space');
  await page.keyboard.press('Escape');
  assert.ok(!await dropdownOpen());
  assert.equal(await focused(page), '보낼 곳');
  await page.keyboard.press('Escape');
  assert.equal(await focused(page), '어려움 갈래 설정');
  await tabTo('저장', 'Shift+Tab');
  await page.keyboard.press('Enter');
  await page.getByText('팀을 저장했습니다. 다음 작업부터 적용됩니다.').waitFor();
  const tenant = await saved();
  assert.equal(tenant.patch!.cables.find(c => c.out === 'hard')!.to, 'team:web');
  const server = tenant.teams.find(x => x.name === 'server')!;
  assert.equal(server.coordinator!.agent, 'codex');
  assert.equal(server.members.length, 1);
});

test('"+ 추가" and "+ 에이전트": the team is asked for when none is chosen, a new coordinator takes over, and saving keeps the choice', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  await box(page, '코디네이터 설정').click();
  await page.getByRole('button', {name: '+ 추가', exact: true}).click();
  const list = page.locator('.tb-list');
  await list.getByRole('button', {name: '에이전트', exact: true}).click();
  await list.getByText('어느 팀에 더할까요?').waitFor();
  assert.deepEqual(await list.locator('button>span').allTextContents(), ['web', 'docs']);
  await list.getByRole('button', {name: 'docs', exact: true}).click();
  assert.equal(await chosen(page), 'team:docs');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '에이전트 이름');

  await box(page, '코디네이터 설정').click();
  await page.getByRole('button', {name: '+ 추가', exact: true}).click();
  await list.getByRole('button', {name: '팀 코디네이터', exact: true}).click();
  assert.match(await list.getByRole('button', {name: 'web', exact: true}).innerText(), /지금 코디네이터 web-lead 대신 새 사람이 이어받습니다/);
  await list.getByRole('button', {name: 'web', exact: true}).click();
  assert.equal(await chosen(page), 'team:web');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '팀장 이름');
  assert.deepEqual(await page.locator('.fl-box[data-node="team:web"] .fl-agent').allTextContents(), ['◆ 팀장 (코디네이터)', 'web-lead', 'web-1']);

  // With a team chosen, its name is said and no question follows.
  await page.getByRole('button', {name: '+ 추가', exact: true}).click();
  assert.match(await list.getByRole('button', {name: '에이전트', exact: true}).innerText(), /web에 더합니다/);
  await page.keyboard.press('Escape');
  // The button in a team's box adds to that team and shows it. Beyond four, the rest is counted.
  await box(page, 'docs 설정').click();
  for (let i = 0; i < 3; i++) await page.getByRole('button', {name: 'web에 에이전트 더하기'}).click();
  assert.equal(await chosen(page), 'team:web');
  assert.deepEqual(await page.locator('.fl-box[data-node="team:web"] .fl-agent').allTextContents(),
    ['◆ 팀장 (코디네이터)', 'web-lead', 'web-1', '외 3명']);
  assert.equal(await settings(page).locator('.tb-agent').count(), 6);
  assert.deepEqual(await spilled(page), []);
  assert.deepEqual(await overlaps(page), []);

  await add(page, '팀');
  const name = await settings(page).getByRole('textbox', {name: '팀 이름'}).inputValue();
  await save(page);
  assert.equal(await heading(page), name, 'the added team is still the chosen one under its saved id');
  assert.match(await chosen(page) ?? '', /^team:/);
  const tenant = await saved();
  assert.equal(tenant.teams.length, 3);
  assert.equal(tenant.teams[0]!.coordinator!.id, 'role:lead');
  assert.equal(tenant.teams[0]!.members.length, 5);
  await page.reload();
  await page.locator('.fl-map').waitFor();
  assert.deepEqual(await boxes(page, 'card'), ['web', 'docs', name]);
});

test('one draft: a name, an effort and the teams the coordinator splits between; ‹ asks before dropping changes', {skip}, async t => {
  const {page, saved, url} = await open(t);
  await page.locator('.fl-map').waitFor();
  await setAi(page, 'web-1 AI', {effort: 'high'});
  await openTeam(page, 'docs');
  await settings(page).getByText('컴퓨터에서 바로 실행됩니다. 파일이 분리되지 않습니다.').waitFor();
  await settings(page).getByRole('textbox', {name: '팀 이름'}).fill('문서');
  assert.deepEqual(await boxes(page, 'card'), ['web', '문서']);

  await box(page, '코디네이터 설정').click();
  await settings(page).getByRole('checkbox', {name: 'web'}).uncheck();
  assert.ok(await settings(page).getByRole('checkbox', {name: '문서'}).isDisabled(), 'one team stays');
  await page.getByText('일이 오지 않는 팀').waitFor();
  assert.deepEqual(await boxes(page, 'card'), ['문서']);
  // A team no work reaches can still be chosen, from the list under the map.
  await page.locator('.fl-loose').getByRole('button', {name: 'web', exact: true}).click();
  assert.equal(await heading(page), 'web');
  // The draft is kept while another box is set.
  await aiButton(page, 'web-1 AI').filter({hasText: /높음/}).waitFor();

  const back = page.locator('[data-screen=team]').getByRole('button', {name: '뒤로'}), dialog = page.getByRole('dialog');
  await back.click();
  await dialog.getByText('바꾼 내용은 사라집니다.').waitFor();
  await dialog.getByRole('button', {name: '취소'}).click();
  assert.equal(await heading(page), 'web');
  assert.equal(await focused(page), '뒤로');
  await save(page);
  const tenant = await saved();
  assert.equal(tenant.teams[1]!.name, '문서');
  assert.equal(tenant.teams[0]!.members.find(m => m.kind === 'worker')!.effort, 'high');
  assert.deepEqual(tenant.patch!.cables, [{from: 'coordinator', to: 'team:docs'}]);

  // Nothing changed: ‹ leaves at once.
  await back.click();
  await page.locator('[data-screen=team]').waitFor({state: 'detached'});
  // Changed and dropped: what is saved is what opens again.
  await page.goto(`${url}/#build/${FAKE_PROJECT}`);
  await openTeam(page, '문서');
  await settings(page).getByRole('textbox', {name: '팀 이름'}).fill('버릴 이름');
  await back.click();
  await dialog.getByRole('button', {name: '나가기'}).click();
  await page.locator('[data-screen=team]').waitFor({state: 'detached'});
  await page.goto(`${url}/#build/${FAKE_PROJECT}`);
  await page.locator('.fl-map').waitFor();
  assert.deepEqual(await boxes(page, 'card'), ['문서']);
  assert.equal((await saved()).teams[1]!.name, '문서');
});

test('a broken rule marks its box, is listed with a way to it, and stops saving', {skip}, async t => {
  const {page} = await open(t);
  await page.locator('.fl-map').waitFor();
  await split(page);
  await openTeam(page, 'docs');
  await settings(page).getByRole('button', {name: '담당 폴더 편집'}).click();
  await settings(page).getByRole('textbox', {name: '담당 폴더'}).fill('');
  await box(page, '어려움 갈래 설정').click();
  // A team that is not shown still has its rule said.
  const list = page.getByRole('group', {name: '저장하려면 고쳐 주세요'});
  await list.getByText('docs: 담당 폴더를 하나 이상 적어 주세요.').waitFor();
  await page.getByText('고칠 곳 1곳을 먼저 고쳐 주세요.').waitFor();
  assert.ok(await saveButton(page).isDisabled());
  assert.ok(await page.locator('.fl-box.card.bad[data-node="team:docs"]').count());
  await list.getByRole('button').first().click();
  assert.equal(await heading(page), 'docs');
  await settings(page).getByRole('alert').getByText('담당 폴더를 하나 이상 적어 주세요.').waitFor();

  // Without a folder the team that works directly breaks a rule of the wiring too, said on its way.
  await openTeam(page, 'docs');
  await box(page, '쉬움에서 web 설정 (한 명이 바로)').click();
  await settings(page).getByRole('button', {name: '담당 폴더 편집'}).click();
  await settings(page).getByRole('textbox', {name: '담당 폴더'}).fill('');
  await list.getByRole('alert').filter({hasText: '바로 일을 받는 팀에 담당 폴더를'}).waitFor();
  assert.ok(await page.locator('.fl-box.way.bad').count());
  await shot(page, '09-violation');
  await list.getByRole('button').filter({hasText: '바로 일을 받는 팀'}).click();
  await settings(page).getByRole('combobox', {name: '보낼 곳'}).selectOption('coordinator');
  assert.equal(await list.getByRole('alert').count(), 0);

  await openTeam(page, 'web');
  await settings(page).getByRole('button', {name: '담당 폴더 편집'}).click();
  await settings(page).getByRole('textbox', {name: '담당 폴더'}).fill('web');
  await openTeam(page, 'docs');
  await settings(page).getByRole('button', {name: '담당 폴더 편집'}).click();
  await settings(page).getByRole('textbox', {name: '담당 폴더'}).fill('docs');
  await box(page, '쉬움 갈래 설정').click();
  await settings(page).getByRole('combobox', {name: '보낼 곳'}).selectOption('team:web');

  // A team the flow uses is not removed without naming what goes with it.
  await openTeam(page, 'web');
  await settings(page).getByRole('button', {name: 'web 팀 삭제'}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('난이도 · 쉬움 → web').waitFor();
  await dialog.getByRole('button', {name: '삭제'}).click();
  await dialog.waitFor({state: 'detached'});
  assert.equal(await focused(page), 'docs', 'the keyboard goes on in the settings, not lost with the removed button');
  assert.deepEqual(await boxes(page, 'pick'), ['보낼 곳 고르기']);
  await box(page, '쉬움: 보낼 곳 고르기').click();
  await settings(page).getByRole('combobox', {name: '보낼 곳'}).selectOption('team:docs');
  assert.equal(await page.locator('.tb-issues').count(), 0);
  assert.ok(await saveButton(page).isEnabled());
});

test('presets and the container switch ask first, and the keyboard is never left behind a closed question', {skip}, async t => {
  const {page} = await open(t);
  await page.locator('.fl-map').waitFor();
  const dialog = page.getByRole('dialog');
  await choose(page, '구성 고르기', '혼자');
  await dialog.getByText('지금 화면의 팀을 프리셋으로 바꿉니다.', {exact: false}).waitFor();
  await dialog.getByRole('button', {name: '취소'}).click();
  await dialog.waitFor({state: 'detached'});
  assert.equal(await focused(page), '구성 고르기');
  assert.deepEqual(await boxes(page, 'card'), ['web', 'docs']);
  await choose(page, '구성 고르기', '화면 + 서버');
  await dialog.getByRole('button', {name: '바꾸기'}).click();
  await dialog.waitFor({state: 'detached'});
  assert.deepEqual(await boxes(page, 'card'), ['화면 팀', '서버 팀']);
  assert.equal(await focused(page), '화면 팀');
  const container = settings(page).getByRole('switch', {name: '컨테이너에서 실행'});
  // The switch stays on until the question is answered.
  await container.click();
  await dialog.getByRole('button', {name: '컨테이너 끄기'}).click();
  await dialog.waitFor({state: 'detached'});
  assert.ok(!await container.isChecked());
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'switch', 'back on the switch that asked');
  // Removing an agent leaves the keyboard in its team.
  await settings(page).getByRole('button', {name: '화면 구현 삭제'}).click();
  assert.equal(await focused(page), '+ 에이전트');
});

test('module settings: names, branches, and fixed words or a model; the module can go again', {skip}, async t => {
  const {page, saved} = await open(t, {theme: 'dark'});
  await page.locator('.fl-map').waitFor();
  await split(page);
  await box(page, '난이도 설정').click();
  const form = settings(page);
  await form.getByRole('combobox', {name: '고르는 방법'}).selectOption('rule');
  await box(page, '쉬움 갈래 설정').click();
  const words = form.getByRole('textbox', {name: '쉬움 단어'});
  await words.pressSequentially('오타, 문구');
  assert.equal(await words.inputValue(), '오타, 문구');
  await box(page, '난이도 설정').click();
  await form.getByRole('button', {name: '+ 갈래'}).click();
  // A new branch starts at the coordinator, so nothing breaks, and it is the one shown.
  assert.deepEqual(await boxes(page, 'way'), ['쉬움', '어려움', '새 갈래', '모르겠음']);
  assert.equal(await heading(page), '새 갈래');
  assert.equal(await page.locator('.tb-issues').count(), 0);
  await form.getByRole('textbox', {name: '새 갈래 단어'}).fill('남은 단어');
  await form.getByRole('button', {name: '이 갈래 빼기'}).click();
  await form.getByRole('button', {name: '+ 갈래'}).click();
  assert.equal(await form.getByRole('textbox', {name: '새 갈래 단어'}).inputValue(), '');
  await form.getByRole('button', {name: '이 갈래 빼기'}).click();
  await shot(page, '06-dark');
  await save(page);
  const [module] = (await saved()).patch!.modules;
  assert.deepEqual(module!.kind === 'classify' && module.by, {type: 'rule', rules: [{branch: 'easy', words: ['오타', '문구']}]});

  await box(page, '난이도 설정').click();
  await form.getByRole('button', {name: '분류 없애기'}).click();
  assert.equal(await chosen(page), 'coordinator');
  await save(page);
  assert.ok(!('patch' in await saved()));
});

test('a project without teams opens on the first team of the standard setup, and stays there after the first save', {skip}, async t => {
  const opened = await open(t), {page} = opened;
  await addProject(opened);
  assert.equal(await heading(page), '개발 팀');
  await save(page);
  assert.equal(await heading(page), '개발 팀');
  // Without any team the settings are the coordinator's, and an agent needs a team first.
  await settings(page).getByRole('button', {name: '개발 팀 팀 삭제'}).click();
  assert.equal(await heading(page), '코디네이터');
  await page.getByRole('button', {name: '+ 추가', exact: true}).click();
  const agent = page.locator('.tb-list').getByRole('button', {name: '에이전트', exact: true});
  assert.ok(await agent.isDisabled());
  assert.match(await agent.innerText(), /팀을 먼저 더하세요/);
});

test('the direction is the one the user picked last, on this device and for every project', {skip}, async t => {
  const opened = await open(t), {page} = opened;
  await page.locator('.fl-map').waitFor();
  const now = () => page.locator('.fl-map').getAttribute('data-direction');
  assert.equal(await now(), 'across', 'it fits the window');
  await direction(page, '세로');
  assert.equal(await now(), 'down');
  assert.deepEqual(await overlaps(page), []);
  await addProject(opened);
  assert.equal(await now(), 'down');
  await page.reload();
  await page.locator('.fl-map').waitFor();
  assert.equal(await now(), 'down');
  await direction(page, '가로');
  assert.equal(await now(), 'across');
});

test('in a narrow window the direction starts down, and no default model name is cut at any width', {skip}, async t => {
  const narrow = await open(t, {width: 780, height: 800});
  await narrow.page.locator('.fl-map').waitFor();
  assert.equal(await narrow.page.locator('.fl-map').getAttribute('data-direction'), 'down');
  await addProject(narrow);
  // The names the model list gives are the long ones.
  await narrow.page.locator('.tb-top .ai-settings-trigger').filter({hasText: /· (기본|Default)$/}).first().waitFor();
  for (const width of [780, 820, 1000, 1180, 1280, 1400]) {
    await narrow.page.setViewportSize({width, height: 800});
    await narrow.page.waitForTimeout(100);
    const cut = await narrow.page.locator('.tb-top .ai-setting-summary').evaluateAll(list =>
      list.filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.textContent));
    assert.equal(await narrow.page.locator('.tb-top .ai-setting-summary').count(), 3);
    assert.deepEqual(cut, [], `${width}px`);
    assert.deepEqual(await fits(narrow.page), [], `${width}px`);
    if (width === 780 || width === 1400) await shot(narrow.page, `10-${width}`);
  }
});

/** Teams and branches put straight into the saved settings, with branches that go to different places and teams of different sizes. */
async function arrange(open_: Awaited<ReturnType<typeof open>>, teams: number, ways: number) {
  const {org, api, page} = open_, view = await org(), tenant = view.org!.tenants[0]!;
  tenant.teams = Array.from({length: teams}, (_, i): AppTeam => ({id: 'team:t' + i, name: '팀 ' + (i + 1), owns: ['t' + i], container: false,
    members: Array.from({length: [2, 1, 6, 4][i % 4]!}, (_, n) => ({id: `role:m${i}-${n}`, kind: 'worker' as const, agent: 'claude' as const}))}));
  const branches = Array.from({length: ways}, (_, i) => ({id: 'b' + (i + 1), name: '갈래 ' + (i + 1), hint: ''}));
  tenant.patch = {version: 1, modules: [{id: 'classify:1', kind: 'classify', name: '분류', branches, by: {type: 'model', agent: 'claude', model: 'claude-haiku-5-5'}}],
    cables: [{from: 'goal', to: 'classify:1'}, ...branches.map((b, i) => ({from: 'classify:1', out: b.id,
      to: i % 2 ? 'coordinator' : 'team:t' + (i / 2) % teams}))]};
  await api.call('PUT /api/projects/:id/org', {params: {id: FAKE_PROJECT}, request: {org: view.org!, revision: view.revision}});
  await page.reload();
  await page.locator('.fl-box.way').nth(ways).waitFor();
}

test('one, four and eight teams with two and four branches, across and down: lines and boxes never overlap', {skip}, async t => {
  const opened = await open(t), {page} = opened;
  await page.locator('.fl-map').waitFor();
  for (const teams of [1, 4, 8]) for (const ways of [2, 4]) {
    await arrange(opened, teams, ways);
    for (const [width, height] of [[1280, 900], [390, 844]] as const) {
      await page.setViewportSize({width, height});
      for (const way of ['가로', '세로'] as const) {
        await direction(page, way);
        const label = `${teams} teams, ${ways} branches, ${width}px, ${way}`;
        assert.equal(await page.locator('.fl-map').getAttribute('data-direction'), way === '가로' ? 'across' : 'down', label);
        assert.equal(await page.locator('.fl-box.card').count(), teams, label);
        assert.deepEqual(await overlaps(page), [], label);
        assert.deepEqual(await spilled(page), [], label);
        // The map may be wider than its place; it scrolls there, and the page does not.
        assert.deepEqual(await fits(page), [], label);
        if (teams === 8 && ways === 4) await shot(page, `04-eight-${width}-${way === '가로' ? 'across' : 'down'}`);
      }
    }
    await page.setViewportSize({width: 1280, height: 900});
  }
});

test('a box far down or far right shows its settings without moving the map', {skip}, async t => {
  const opened = await open(t), {page} = opened;
  await page.locator('.fl-map').waitFor();
  await arrange(opened, 8, 4);
  for (const [width, height, way] of [[1280, 620, '세로'], [780, 700, '세로'], [1280, 620, '가로']] as const) {
    await page.setViewportSize({width, height});
    await direction(page, way);
    const card = page.locator('.fl-box.card').last();
    await card.scrollIntoViewIfNeeded();
    const before = (await card.boundingBox())!;
    await card.locator('.fl-card-name').click();
    const after = (await card.boundingBox())!, title = (await settings(page).locator('h2').boundingBox())!;
    assert.equal(await heading(page), await card.getAttribute('aria-label'));
    assert.ok(Math.abs(after.y - before.y) < 2, `${width} ${way}: the box moved from ${before.y} to ${after.y}`);
    assert.ok(title.y >= 0 && title.y + title.height <= height, `${width} ${way}: the settings are at ${title.y}`);
    await box(page, '목표 설정').click();
  }
});

test('with real scroll bars the screen has no sideways scroll at 1280px', {skip}, async t => {
  const real = await chromium.launch({executablePath: edge!, ignoreDefaultArgs: ['--hide-scrollbars']});
  t.after(() => real.close());
  const fake = await startFakeApi({scenario: 'working', staticRoot: dist});
  t.after(() => fake.close());
  const page = await real.newPage({viewport: {width: 1280, height: 600}, locale: 'ko-KR'});
  await page.addInitScript(() => localStorage.setItem('agent-world.lang', 'ko'));
  await page.goto(`${fake.url}/#build/${FAKE_PROJECT}`);
  await page.locator('.fl-map').waitFor();
  await split(page);
  await box(page, '난이도 설정').click();
  const main = await page.locator('.main').evaluate(e => ({bar: (e as HTMLElement).offsetWidth - e.clientWidth, long: e.scrollHeight > e.clientHeight}));
  assert.ok(main.long && main.bar > 5, 'the page has a scroll bar: ' + JSON.stringify(main));
  assert.deepEqual(await fits(page), []);
});

test('at phone width the flow runs down, the settings are above it and a pressed box brings them into view', {skip}, async t => {
  const {page, saved} = await open(t, {width: 390, height: 844});
  await page.locator('.fl-map').waitFor();
  assert.equal(await page.locator('.fl-map').getAttribute('data-direction'), 'down');
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await spilled(page), []);
  await shot(page, '07-phone-default');
  await page.getByRole('button', {name: '+ 추가', exact: true}).tap();
  const list = (await page.locator('.tb-list').boundingBox())!;
  assert.ok(list.x >= 0 && list.x + list.width <= 390 && list.y + list.height <= 844, JSON.stringify(list));
  await shot(page, '07-phone-menu');
  await page.locator('.tb-list').getByRole('button', {name: '난이도로 나누기 (추천)'}).tap();
  await page.locator('.fl-box.way').first().waitFor();
  const tops = await page.locator('.fl-box').evaluateAll(all => ['goal', 'classify', 'merge']
    .map(kind => all.find(e => e.classList.contains(kind))!.getBoundingClientRect().top));
  assert.deepEqual([...tops].sort((a, b) => a - b), tops);
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await fits(page), []);
  await shot(page, '07-phone-split');
  await box(page, '어려움 갈래 설정').tap();
  const title = (await settings(page).locator('h2').boundingBox())!;
  assert.ok(title.y >= 0 && title.y < 300, JSON.stringify(title));
  assert.equal(await focused(page), '어려움', 'no field takes the focus, so no keyboard covers the screen');
  await settings(page).getByRole('combobox', {name: '보낼 곳'}).selectOption('team:docs');
  await shot(page, '07-phone-branch');
  // Every button that sets something is large enough to press.
  const small = await page.locator('[data-screen=team] :is(button, select, label.sw)').evaluateAll(all =>
    // The face of a dropdown is inside its select, which is what is pressed.
    all.filter(e => e.tagName === 'SELECT' || !e.closest('select')).map(e => ({name: e.getAttribute('aria-label') ?? e.textContent, height: e.getBoundingClientRect().height}))
      .filter(x => x.height > 0 && x.height < 43.5));
  assert.deepEqual(small, []);
  await save(page);
  assert.equal((await saved()).patch!.cables.find(c => c.out === 'hard')!.to, 'team:docs');
});

test('English and dark: the screen has no Korean of its own, in its menus and AI box too', {skip}, async t => {
  const {page} = await open(t, {lang: 'en', theme: 'dark'});
  await page.locator('.fl-map').waitFor();
  // The project's name is what the user typed.
  const korean = async (where: string) =>
    assert.doesNotMatch((await page.locator(where).innerText()).replaceAll('쇼핑몰', ''), /\p{Script=Hangul}/u, where);
  await settings(page).getByText('Opus 5.6', {exact: false}).first().waitFor();
  await korean('[data-screen=team]');
  await agentRow(page, 'web-1').getByRole('button', {name: 'web-1 AI'}).click();
  await korean('dialog.ai-settings-box');
  for (const row of ['Agent', 'Model', 'Reasoning']) {
    await page.locator('dialog.ai-settings-box').getByRole('button', {name: row, exact: true}).click();
    await korean('dialog.ai-settings-box');
    await page.locator('dialog.ai-settings-box').getByRole('button', {name: 'Back'}).click();
  }
  await page.keyboard.press('Escape');
  for (const menu of ['+ Add', 'Presets']) {
    await page.getByRole('button', {name: menu, exact: true}).click();
    await korean('.tb-list');
    await page.keyboard.press('Escape');
  }
  await choose(page, '+ Add', 'Split by difficulty (recommended)');
  await page.locator('.fl-box.way').first().waitFor();
  assert.deepEqual(await overlaps(page), []);
  await korean('[data-screen=team]');
  await box(page, 'Difficulty settings').click();
  await korean('[data-screen=team]');
  await box(page, 'Coordinator settings').click();
  await korean('[data-screen=team]');
  await shot(page, '08-english-dark');
  assert.deepEqual(await fits(page), []);
});

// ---- Review and teams below a team
const words = (page: Page) => page.locator('.fl-map .fl-words').allTextContents();
const menuItem = async (page: Page, name: string) => {
  await page.getByRole('button', {name: '+ 추가', exact: true}).click();
  return page.locator('.tb-list').getByRole('button', {name, exact: true});
};
const closeMenu = (page: Page) => page.keyboard.press('Escape');
const issues = (page: Page) => page.getByRole('group', {name: '저장하려면 고쳐 주세요'});

test('review: added for the chosen team, set above, drawn once with its way back, saved and opened again', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  await add(page, '검토');
  assert.equal(await heading(page), '검토');
  const form = settings(page), reads = form.getByRole('group', {name: '볼 팀 결과'});
  await aiButton(page, '검토 AI').filter({hasText: 'Antigravity'}).waitFor();
  assert.equal(await form.getByRole('combobox', {name: '돌려보내는 횟수'}).inputValue(), '2');
  assert.deepEqual([await reads.getByRole('checkbox', {name: 'web'}).isChecked(), await reads.getByRole('checkbox', {name: 'docs'}).isChecked()], [true, false]);
  assert.ok(await reads.getByRole('checkbox', {name: 'web'}).isDisabled(), 'a review keeps one team to read');
  assert.deepEqual(await boxes(page, 'review'), ['검토']);
  assert.deepEqual(await words(page), ['돌려보냄 2회']);
  assert.ok(await page.locator('.fl-map line.back').count() > 0);
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await fits(page), []);
  await shot(page, '11-review-across');
  await direction(page, '세로');
  assert.deepEqual(await overlaps(page), []);
  await shot(page, '11-review-down');
  await direction(page, '가로');

  await form.getByRole('combobox', {name: '돌려보내는 횟수'}).selectOption('3');
  await reads.getByRole('checkbox', {name: 'docs'}).check();
  assert.deepEqual(await boxes(page, 'review'), ['검토']);
  await form.getByRole('textbox', {name: '이름'}).fill('코드 검토');
  assert.deepEqual(await words(page), ['돌려보냄 3회']);
  assert.equal(await page.locator('.tb-issues').count(), 0);
  await save(page);
  const patch = (await saved()).patch!;
  assert.deepEqual(patch.modules, [{id: 'review:1', kind: 'review', name: '코드 검토', agent: 'antigravity'}]);
  assert.deepEqual(patch.cables.map(c => `${c.from}.${c.out ?? ''}>${c.to} ${c.limit ?? ''}`.trim()).sort(),
    ['review:1.back>maker 3', 'team:docs.>review:1', 'team:web.>review:1']);
  await page.reload();
  await page.locator('.fl-box.review').click();
  assert.equal(await heading(page), '코드 검토');
  assert.deepEqual(await words(page), ['돌려보냄 3회']);
  await form.getByRole('button', {name: '검토 없애기'}).click();
  assert.equal(await chosen(page), 'coordinator');
  await save(page);
  assert.ok(!('patch' in await saved()));
});

test('a team below: added under the chosen one or moved there, marked as below, and saved with it', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  // A team without a Claude coordinator takes none below it, and says why.
  await openTeam(page, 'docs');
  const refused = await menuItem(page, '아래 팀');
  assert.ok(await refused.isDisabled());
  assert.match(await refused.innerText(), /docs에 Claude 코디네이터가 있어야 합니다/);
  await closeMenu(page);

  await openTeam(page, 'web');
  await add(page, '아래 팀');
  const name = await settings(page).getByRole('textbox', {name: '팀 이름'}).inputValue();
  await settings(page).getByRole('textbox', {name: '팀 이름'}).fill('api');
  assert.ok(name);
  const upper = settings(page).getByRole('combobox', {name: '위 팀'});
  assert.equal(await upper.inputValue(), 'team:web');
  await settings(page).getByText('위 팀 web에서만 일을 받습니다.').waitFor();
  assert.equal(await page.locator('.fl-box[data-node="team:web"] .fl-note').count(), 0);
  assert.equal(await page.locator('.fl-box.card .fl-note').textContent(), 'web 아래');
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await spilled(page), []);
  // The new team has no way from the coordinator: its card stands beside its team.
  const [web, api] = await Promise.all(['web', 'api'].map(x => page.locator(`.fl-box.card[aria-label="${x}"]`).boundingBox()));
  assert.ok(api!.x > web!.x + web!.width && api!.y > web!.y, JSON.stringify({web, api}));
  await shot(page, '12-below-across');
  await direction(page, '세로');
  assert.deepEqual(await overlaps(page), []);
  await shot(page, '12-below-down');
  await direction(page, '가로');

  // An existing team moves below from its own settings.
  await openTeam(page, 'docs');
  await settings(page).getByRole('combobox', {name: '위 팀'}).selectOption('team:web');
  assert.equal(await page.locator('.fl-box.card .fl-note').count(), 2);
  await openTeam(page, 'web');
  assert.ok(await settings(page).getByRole('combobox', {name: '위 팀'}).isDisabled());
  await settings(page).getByText('아래 팀: docs, api').waitFor();
  await box(page, '코디네이터 설정').click();
  assert.deepEqual(await settings(page).getByRole('group', {name: '일을 나눌 팀'}).locator('label').allTextContents(), ['web']);
  await box(page, '목표 설정').click();
  assert.deepEqual(await settings(page).getByRole('combobox', {name: '바로 보낼 곳'}).locator('option').allTextContents(), ['코디네이터가 나눠 맡김', 'web 팀이 바로']);
  assert.equal(await page.locator('.tb-issues').count(), 0);
  await save(page);
  const tenant = await saved(), id = (x: string) => tenant.teams.find(team => team.name === x)!.id;
  assert.deepEqual(tenant.patch!.cables.map(c => `${c.from}.${c.out}>${c.to}`).sort(), [`team:web.sub>${id('api')}`, 'team:web.sub>team:docs'].sort());
  await page.reload();
  await page.locator('.fl-map').waitFor();
  assert.equal(await page.locator('.fl-box.card .fl-note').count(), 2);

  // Removing the team above names what goes, and the teams below take their own places again.
  await openTeam(page, 'web');
  await settings(page).getByRole('button', {name: 'web 팀 삭제'}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('web → docs (아래 팀)').waitFor();
  await dialog.getByRole('button', {name: '삭제'}).click();
  await dialog.waitFor({state: 'detached'});
  assert.deepEqual(await boxes(page, 'card'), ['docs', 'api']);
  await save(page);
  assert.ok(!('patch' in await saved()));
});

test('asked which team takes a team below, the keyboard starts on the first one that can', {skip}, async t => {
  const {page} = await open(t);
  await page.locator('.fl-map').waitFor();
  await add(page, '팀');
  const name = await settings(page).getByRole('textbox', {name: '팀 이름'}).inputValue();
  await setAi(page, '에이전트 AI', {agent: 'claude'});
  await openTeam(page, 'web');
  await setAi(page, 'web-lead AI', {agent: 'codex'});
  await box(page, '목표 설정').click();
  await (await menuItem(page, '아래 팀')).click();
  await page.locator('.tb-list').getByText('어느 팀에 더할까요?').waitFor();
  assert.ok(await page.locator('.tb-list').getByRole('button', {name: 'web', exact: true}).isDisabled());
  await page.waitForFunction(wanted => document.activeElement?.closest('.tb-list') !== null
    && document.getElementById(document.activeElement!.getAttribute('aria-labelledby') ?? '')?.textContent === wanted, name, {timeout: 5_000});
});

test('review and a team below together, a preset over them, and a reviewer the teams caught up with', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  await add(page, '아래 팀');
  await box(page, '코디네이터 설정').click();
  // With no team chosen, a review reads every team work comes to, and the team for a team below is asked.
  await add(page, '검토');
  assert.equal(await settings(page).getByRole('group', {name: '볼 팀 결과'}).locator('input:checked').count(), 3);
  await box(page, '목표 설정').click();
  await (await menuItem(page, '아래 팀')).click();
  const list = page.locator('.tb-list');
  assert.ok(await list.getByRole('button', {name: 'docs', exact: true}).isDisabled());
  await closeMenu(page);
  await openTeam(page, 'web');
  await add(page, '난이도로 나누기 (추천)');
  assert.deepEqual(await overlaps(page), []);
  assert.deepEqual(await spilled(page), []);
  await shot(page, '13-both-across');
  await direction(page, '세로');
  assert.deepEqual(await overlaps(page), []);
  await shot(page, '13-both-down');
  await direction(page, '가로');

  // The reviewer takes a model used by the team: the review is marked and the way to it is in the list.
  await box(page, '검토 설정').click();
  await setAi(page, '검토 AI', {agent: 'claude', model:'claude-opus-5-6'});
  assert.ok(await page.locator('.fl-box.review.bad').count() > 0);
  assert.ok(await saveButton(page).isDisabled());
  await shot(page, '13-both-violation');
  // Said once, however many teams it concerns.
  assert.equal(await issues(page).getByRole('button').filter({hasText: '검토자'}).count(), 1);
  await issues(page).getByRole('button').filter({hasText: '검토자'}).click();
  assert.equal(await heading(page), '검토');
  await aiButton(page, '검토 AI').filter({hasText: 'Claude'}).waitFor();
  await setAi(page, '검토 AI', {agent: 'antigravity'});
  const left = await issues(page).count() ? await issues(page).innerText() : '';
  assert.equal(left, '');
  await save(page);
  assert.equal((await saved()).patch!.cables.filter(c => c.out === 'sub').length, 1);

  await choose(page, '구성 고르기', '화면 + 서버');
  const dialog = page.getByRole('dialog');
  await dialog.getByText('함께 없어지는 검토: 검토').waitFor();
  await dialog.getByRole('button', {name: '바꾸기'}).click();
  await dialog.waitFor({state: 'detached'});
  assert.equal(await page.locator('.fl-box.review, .fl-map line.back').count(), 0);
  // As before, the branch that sent work to a team of the old setup asks where to go now; nothing else is left over.
  await box(page, '쉬움: 보낼 곳 고르기').click();
  await settings(page).getByRole('combobox', {name: '보낼 곳'}).selectOption('coordinator');
  assert.equal(await page.locator('.tb-issues').count(), 0);
  await save(page);
  const after = (await saved()).patch!;
  assert.deepEqual([after.modules.map(m => m.kind), after.cables.filter(c => c.out === 'sub' || c.from.startsWith('review'))], [['classify'], []]);
});

/** Teams led by Claude, some below the first, with reviews of all of them and of the first. */
async function family(opened: Awaited<ReturnType<typeof open>>, teams: number, lowers: number, reviews: number) {
  const {org, api, page} = opened, view = await org(), tenant = view.org!.tenants[0]!;
  const make = (key: string, n: number): AppTeam => ({id: 'team:' + key, name: '팀 ' + key, owns: [key], container: false,
    coordinator: {id: `role:${key}-lead`, kind: 'team-coordinator' as const, agent: 'claude' as const},
    members: Array.from({length: n}, (_, i) => ({id: `role:${key}-${i}`, kind: 'worker' as const, agent: 'claude' as const}))});
  const top = Array.from({length: teams}, (_, i) => make('t' + i, [1, 0, 3, 2][i % 4]!));
  const below = Array.from({length: lowers}, (_, i) => make('s' + i, [1, 3, 0][i]!));
  tenant.teams = [...top, ...below];
  const cables = below.map(x => ({from: top[0]!.id, out: 'sub', to: x.id})) as NonNullable<typeof tenant.patch>['cables'];
  const modules: NonNullable<typeof tenant.patch>['modules'] = [];
  for (let r = 1; r <= reviews; r++) {
    modules.push({id: 'review:' + r, kind: 'review', name: '검토 ' + r, agent: 'antigravity'});
    cables.push({from: 'review:' + r, out: 'back', to: 'maker', limit: 2});
  }
  // The first review reads everything; a second one reads the first team's result before it.
  if (reviews) for (const x of [...top, ...below]) cables.push({from: x.id, to: reviews > 1 && x === top[0] ? 'review:2' : 'review:1'});
  if (reviews > 1) cables.push({from: 'review:2', out: 'pass', to: 'review:1'});
  tenant.patch = {version: 1, modules, cables};
  await api.call('PUT /api/projects/:id/org', {params: {id: FAKE_PROJECT}, request: {org: view.org!, revision: view.revision}});
  await page.reload();
  await page.locator(`.fl-box.card[data-node="team:${lowers ? 's' + (lowers - 1) : 't' + (teams - 1)}"]`).waitFor();
}

test('up to eight teams in all, with one and two reviews and one and three teams below, across and down: nothing overlaps', {skip}, async t => {
  const opened = await open(t), {page} = opened;
  await page.locator('.fl-map').waitFor();
  for (const teams of [1, 4, 8]) for (const [lowers, reviews] of [[0, 1], [0, 2], [1, 0], [3, 0], [1, 1], [3, 2]] as const) {
    if (teams + lowers > 8) continue;
    await family(opened, teams, lowers, reviews);
    for (const [width, height] of [[1280, 900], [390, 844]] as const) {
      await page.setViewportSize({width, height});
      for (const way of ['가로', '세로'] as const) {
        await direction(page, way);
        const label = `${teams} teams, ${lowers} below, ${reviews} reviews, ${width}px, ${way}`;
        assert.equal(await page.locator('.fl-box.card').count(), teams + lowers, label);
        assert.equal(await page.locator('.fl-words').count(), reviews, label);
        assert.deepEqual(await overlaps(page), [], label);
        assert.deepEqual(await spilled(page), [], label);
        assert.deepEqual(await fits(page), [], label);
        if (teams === 4 && lowers === 3) await shot(page, `14-four-${width}-${way === '가로' ? 'across' : 'down'}`);
      }
    }
    await page.setViewportSize({width: 1280, height: 900});
  }
});

test('the settings are about 250px high, scroll inside, and choosing another box leaves the map where it is', {skip}, async t => {
  const {page} = await open(t);
  await page.locator('.fl-map').waitFor();
  const frame = () => page.locator('.tb-top').evaluate(e => ({height: e.getBoundingClientRect().height, long: e.scrollHeight > e.clientHeight + 1}));
  const top = () => page.locator('.tb-flow').evaluate(e => e.getBoundingClientRect().top);
  const where = await top();
  assert.equal((await frame()).height, 250);
  await box(page, '코디네이터 설정').click();
  assert.equal((await frame()).height, 250);
  assert.equal(await top(), where);
  await add(page, '검토');
  assert.equal((await frame()).height, 250);
  assert.equal(await top(), where);
});

test('review and a team below at phone width and in English with dark colours', {skip}, async t => {
  const phone = await open(t, {width: 390, height: 844, theme: 'dark'});
  await phone.page.locator('.fl-map').waitFor();
  await add(phone.page, '아래 팀');
  await openTeam(phone.page, 'web');
  await add(phone.page, '검토');
  assert.deepEqual(await overlaps(phone.page), []);
  assert.deepEqual(await fits(phone.page), []);
  const small = await phone.page.locator('[data-screen=team] :is(button, select, label.sw, label.tb-check)').evaluateAll(all =>
    all.filter(e => e.tagName === 'SELECT' || !e.closest('select')).map(e => ({name: e.getAttribute('aria-label') ?? e.textContent, height: e.getBoundingClientRect().height}))
      .filter(x => x.height > 0 && x.height < 43.5));
  assert.deepEqual(small, []);
  await shot(phone.page, '15-phone-dark');
  // The phone shows one screenful, so the map is brought into view at the review and at the team below.
  for (const [name, target] of [['review', '.fl-box.review'], ['below', '.fl-box.card:has(.fl-note)']] as const) {
    await phone.page.locator(target).last().evaluate(e => e.scrollIntoView({block: 'center', inline: 'center'}));
    await shot(phone.page, '15-phone-dark-' + name);
  }

  const dark = await open(t, {theme: 'dark'});
  await dark.page.locator('.fl-map').waitFor();
  await add(dark.page, '아래 팀');
  await openTeam(dark.page, 'web');
  await add(dark.page, '검토');
  await direction(dark.page, '세로');
  assert.deepEqual(await overlaps(dark.page), []);
  await shot(dark.page, '15-desktop-dark-both-down');

  const {page} = await open(t, {lang: 'en'});
  await page.locator('.fl-map').waitFor();
  const korean = async (where: string) => assert.doesNotMatch((await page.locator(where).innerText()).replaceAll('쇼핑몰', ''), /\p{Script=Hangul}/u, where);
  await choose(page, '+ Add', 'Team below');
  await korean('[data-screen=team]');
  await openTeam(page, 'web', 'en');
  await korean('[data-screen=team]');
  await choose(page, '+ Add', 'Review');
  await korean('[data-screen=team]');
  await page.getByText('Sent back ×2').waitFor();
  await shot(page, '16-english');
  // A broken rule of a review reads in English too.
  await box(page, 'Review settings').click();
  await setAi(page, 'Reviewing AI', {agent:'claude',model:'claude-opus-5-6'}, 'en');
  await korean('[data-screen=team]');
  assert.ok(await page.locator('.fl-box.review.bad').count() > 0);
  await openTeam(page, 'docs', 'en');
  await page.getByRole('button', {name: '+ Add', exact: true}).click();
  await korean('.tb-list');
});

test('every preset takes a review; the standard team by another AI, and the same model says whose it is', {skip}, async t => {
  const {page, saved} = await open(t);
  await page.locator('.fl-map').waitFor();
  const dialog = page.getByRole('dialog');
  const preset = async (name: string) => {
    await choose(page, '구성 고르기', name);
    await dialog.getByRole('button', {name: '바꾸기'}).click();
    await dialog.waitFor({state: 'detached'});
  };
  for (const name of ['혼자', '화면 + 서버', '조사와 글쓰기', '직접 구성', '기본 팀']) {
    await preset(name);
    await page.getByRole('button', {name: '+ 추가', exact: true}).click();
    assert.ok(await page.locator('.tb-list').getByRole('button', {name: '검토', exact: true}).isEnabled(), name);
    await page.locator('.tb-flow h2').click();
  }

  // The new standard team leaves AGY available; a saved older team using all three AIs still has model alternatives.
  await add(page, '검토');
  assert.equal(await heading(page), '검토');
  await aiButton(page, '검토 AI').filter({hasText: 'Antigravity'}).waitFor();
  assert.equal(await page.locator('.fl-box.review.bad, [data-same-model]').count(), 0);
  await shot(page, '17-base-review');
  await setAi(page, '검토 AI', {agent:'claude',model: 'claude-opus-5-6'});
  const note = settings(page).locator('[data-same-model]');
  assert.equal(await note.innerText(), '같은 모델로 보는 에이전트: 개발 팀 · 팀장 (claude-opus-5-6), 개발 팀 · 검토 (claude-opus-5-6). 다른 AI나 다른 모델을 고르세요.');
  assert.ok(await saveButton(page).isDisabled());
  assert.deepEqual(await fits(page), []);
  await shot(page, '17-base-same-model');
  await setAi(page, '검토 AI', {model: 'claude-sonnet-5-6'});
  await note.waitFor({state: 'detached'});
  await save(page);
  assert.deepEqual((await saved()).patch!.modules.map(m => m.kind === 'review' && [m.agent, m.model]), [['claude', 'claude-sonnet-5-6']]);
});
