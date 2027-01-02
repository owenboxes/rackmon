// The work screen draws the team screen's flow map (D-075): what is chosen on it, what is lit and where nothing may get lost.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {createClient} from '../frontend/core/client.js';
import {addReview, easyWiring, emptyWiring, setUpper, type Wiring} from '../frontend/patch/logic.js';
import type {GoalView, OrgView, TaskView} from '../shared/app-api.js';
import {resolvePatch, type ResolvedPatch} from '../shared/patch.mjs';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/usr/bin/microsoft-edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  .find(path => path && existsSync(path));
const skip = !edge && 'Edge unavailable';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-run-map-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {await browser?.close(); if (dist) await rm(dist, {recursive: true, force: true});});

type Options = {lang?: 'ko' | 'en'; theme?: 'light' | 'dark'; width?: number; height?: number; direction?: 'across' | 'down'};
/** change edits every answer for one goal; org edits the team settings answer. Both may read `state` set by the test. */
type Edits = {change?(goal: GoalView): void; org?(view: OrgView): void};
async function open(t: TestContext, scenario: Scenario, {lang = 'ko', theme = 'light', width = 1280, height = 900, direction}: Options = {}, edits: Edits = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, locale: lang === 'ko' ? 'ko-KR' : 'en-US'});
  t.after(() => context.close());
  context.setDefaultTimeout(15_000);
  await context.addInitScript(([lang, direction]) => {
    localStorage.setItem('agent-world.lang', lang!);
    if (direction && !localStorage.getItem('agent-world.flow-direction')) localStorage.setItem('agent-world.flow-direction', direction);
  }, [lang, direction ?? '']);
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/api/projects/*/goals/*', async route => {
    if (route.request().method() !== 'GET' || !edits.change) return route.fallback();
    const response = await route.fetch(), goal = await response.json() as GoalView;
    edits.change(goal);
    await route.fulfill({response, json: goal});
  });
  await page.route('**/api/projects/*/org', async route => {
    if (route.request().method() !== 'GET' || !edits.org) return route.fallback();
    const response = await route.fetch(), view = await response.json() as OrgView;
    edits.org(view);
    await route.fulfill({response, json: view});
  });
  return {fake, page, go: (goal: string) => page.goto(`${fake.url}/#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-' + goal)}`)};
}
const card = (page: Page, name: string) => page.locator('.fl-map').getByRole('group', {name, exact: true});
const node = (page: Page, name: string) => page.locator('.fl-map').getByRole('button', {name, exact: true});
const detail = (page: Page, name: string) => page.locator('.rn-detail').getByRole('region', {name, exact: true});
const task = (page: Page, name: string) => page.getByRole('group', {name, exact: true});
const noSideScroll = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.aw, .main, [data-screen], .rn-graph, .rn-detail, .rn-panel')]
  .filter(e => e.getBoundingClientRect().width > 0 && e.scrollWidth > e.clientWidth + 1).map(e => e.className));
async function shot(page: Page, name: string) {
  const folder = process.env.AW_RUN_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.screenshot({path: join(folder, name + '.png'), fullPage: true});
}
/** The wiring a goal would have saved, over the fake project's two teams. */
const wiring = (org: OrgView, patch: Wiring): ResolvedPatch => {
  const resolved = resolvePatch({version: 1, ...patch}, org.org!.tenants[0]!);
  assert.equal(resolved.errors, undefined, JSON.stringify(resolved.errors));
  return resolved;
};
const teamsOf = (url: string) => createClient({base: url, headers: {origin: url}}).call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}});

test('the working team is chosen at first and follows the work until the user chooses a box', {skip}, async t => {
  let docsWorks = false;
  const {page, go} = await open(t, 'working', {}, {change: goal => {
    if (!docsWorks) return;
    for (const x of goal.tasks) {
      if (x.team === 'team:web') {x.status = 'checked'; for (const a of x.agents) {a.status = 'done'; a.doing = null;}}
      else {x.status = 'running'; x.agents[0]!.status = 'working'; x.agents[0]!.doing = '문서를 쓰고 있습니다.';}
    }
  }});
  await go('run');
  await detail(page, 'web').waitFor();
  assert.equal(await page.getByRole('button', {name: '랙', exact: true}).count(), 0, 'one picture, no switch');
  assert.equal(await page.locator('.tm-tree').count(), 0);
  assert.equal(await page.locator('.rn-panel').count(), 0, 'no session is opened by itself');
  assert.deepEqual(await page.locator('.fl-box.card.working').evaluateAll(list => list.map(e => e.getAttribute('aria-label'))), ['web']);
  assert.equal(await page.locator('.fl-agent.working').count(), 1);
  assert.equal(await card(page, 'web').getByRole('button').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.fl-line.passed').count(), 0, 'no way was taken by a classifier');
  await shot(page, 'running-light-across');

  // Nothing was chosen yet, so the next read moves to the team that works now.
  docsWorks = true;
  await detail(page, 'docs').waitFor();
  await detail(page, 'docs').getByText('문서를 쓰고 있습니다.').waitFor();

  // Chosen by the user: later reads leave it.
  await node(page, 'web').click();
  await detail(page, 'web').waitFor();
  docsWorks = false;
  await node(page, 'docs').click();
  await detail(page, 'docs').waitFor();
  await task(page, 'guide 작업').getByText('대기', {exact: false}).first().waitFor();
  await page.waitForTimeout(3600);
  assert.equal(await detail(page, 'docs').count(), 1, 'a read does not move a chosen box');
  assert.equal(await detail(page, 'web').count(), 0);
});

test('a session opened on the default team keeps that team when the work moves on', {skip}, async t => {
  let moved = false;
  const {page, go} = await open(t, 'working', {}, {change: goal => {
    if (moved) for (const x of goal.tasks) x.status = x.team === 'team:web' ? 'checked' : 'running';
  }});
  await go('run');
  await task(page, 'api 작업').getByRole('button', {name: /web-1/}).click();
  const input = page.locator('.rn-panel').getByRole('combobox', {name: '지시'});
  await input.fill('적는 중');
  moved = true;
  await page.waitForTimeout(3600);
  await detail(page, 'web').waitFor();
  assert.equal(await input.inputValue(), '적는 중');
  // Choosing another box closes the session; the text is still there when it is opened again.
  await node(page, 'docs').click();
  await detail(page, 'docs').waitFor();
  assert.equal(await page.locator('.rn-panel').count(), 0);
  await node(page, 'web').click();
  await task(page, 'api 작업').getByRole('button', {name: /web-1/}).click();
  assert.equal(await input.inputValue(), '적는 중');
});

test('the order on screen is title, what needs the user, the map, then the chosen box', {skip}, async t => {
  const {page, go} = await open(t, 'needs-user');
  await go('approve');
  await detail(page, 'web').waitFor();
  const top = async (selector: string) => (await page.locator(selector).boundingBox())!.y;
  const order = [await top('[data-screen=run] h1'), await top('[data-screen=run] .ask'), await top('.rn-graph'), await top('.rn-detail')];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // Colour and words together, inside the team's own box; nothing is left under the map.
  const state = card(page, 'web').locator('.fl-state .st.wait');
  assert.equal(await state.innerText(), '확인 필요');
  assert.equal(await page.locator('.rn-chips').count(), 0);
  assert.equal(await page.locator('.fl-card-add').count(), 0);
  // The state is heard with the team's name.
  const described = await node(page, 'web').getAttribute('aria-describedby');
  assert.equal(await page.locator(`[id="${described}"]`).innerText(), '확인 필요');
  assert.equal(await page.locator('.fl-box.working').count(), 0, 'teal only while something works');
  await shot(page, 'needs-user-light');
  await page.getByRole('button', {name: '바뀐 내용 보고 결정'}).click();
  await page.locator('.rn-panel').getByRole('button', {name: '승인', exact: true}).waitFor();
});

test('a failed team says so in words in its box', {skip}, async t => {
  const {page, go} = await open(t, 'failed', {theme: 'dark'});
  await go('broken');
  await detail(page, 'web').waitFor();
  assert.equal(await card(page, 'web').locator('.st.fail').innerText(), '실패');
  assert.equal(await page.locator('.rn-chips').count(), 0);
  // Pressing on the words chooses the team, as anywhere else on its card.
  await card(page, 'docs').locator('.fl-state .st.fail').click({force: true});
  await detail(page, 'docs').waitFor();
  await shot(page, 'failed-dark');
});

test('the way taken is lit and the classifier says why', {skip}, async t => {
  let saved: ResolvedPatch | undefined;
  const {fake, page, go} = await open(t, 'working', {}, {change: goal => {
    if (goal.id !== 'goal:g-run') return;
    goal.wiring = saved!;
    goal.route = [{module: 'classify:difficulty', name: '난이도', branch: 'hard', branchName: '어려움', to: 'coordinator', reason: '여러 부분이 얽혀 있습니다.'}];
  }});
  saved = wiring(await teamsOf(fake.url), easyWiring('team:web', 'ko'));
  await go('run');
  await detail(page, 'web').waitFor();
  assert.ok(await page.locator('.fl-line.passed').count() > 0);
  // The work went through the coordinator, so the "one person, direct" box of the same team is not lit.
  assert.equal(await page.locator('.fl-box.card.working').count(), 1);
  assert.equal(await page.locator('.fl-box.direct.working').count(), 0);
  assert.equal(await page.locator('.fl-box.direct .st').count(), 0);
  // A paused task asks for a look before the word for working does; the teal marks still say it works.
  assert.equal(await card(page, 'web').locator('.fl-state .st').innerText(), '잠시 멈춤');
  await node(page, '난이도').click();
  await detail(page, '난이도').waitFor();
  const why = detail(page, '난이도');
  await why.getByText('여러 부분이 얽혀 있습니다.').waitFor();
  await why.getByText('어려움 → 코디네이터').waitFor();
  await shot(page, 'difficulty-split-light');
  await node(page, '쉬움').click();
  await detail(page, '난이도').getByText('여러 부분이 얽혀 있습니다.').waitFor();
  await node(page, '목표').click();
  await page.locator('.rn-detail').getByText('run 목표').waitFor();
  await node(page, '합치기').click();
  await detail(page, '합치기').getByText('api 작업').waitFor();
  // The coordinator box is the top coordinator's panel, with its order box.
  await node(page, '코디네이터').click();
  await page.locator('.rn-detail').getByRole('heading', {name: '최상위 코디네이터'}).waitFor();
  await page.locator('.rn-detail').getByText('이 작업 전체에 적용됩니다').waitFor();
});

for (const [size, width, height, lang] of [['desktop', 1280, 900, 'ko'], ['phone', 390, 844, 'ko'], ['desktop-en', 1280, 900, 'en']] as const) {
  test(`work that went to one person is marked and read in the direct box, ${size}`, {skip}, async t => {
    let saved: ResolvedPatch | undefined;
    const {fake, page, go} = await open(t, 'working', {width, height, lang}, {change: goal => {
      if (goal.id !== 'goal:g-run') return;
      goal.wiring = saved!;
      goal.route = [{module: 'classify:difficulty', name: '난이도', branch: 'easy', branchName: '쉬움', to: 'team:web', reason: '한 곳만 고칩니다.'}];
    }});
    saved = wiring(await teamsOf(fake.url), easyWiring('team:web', 'ko'));
    await go('run');
    await page.locator('.rn-detail .rn-task').first().waitFor();
    assert.equal(await page.locator('.fl-box.direct.working').count(), 1);
    assert.equal(await page.locator('.fl-box.card.working, .fl-box.card .fl-agent.working, .fl-box.card .st').count(), 0);
    const direct = page.locator('.fl-box.direct');
    assert.equal(await direct.locator('.st').innerText(), lang === 'ko' ? '잠시 멈춤' : 'Paused');
    // The three lines stand whole inside the box.
    const cut = await direct.evaluate(box => {
      const frame = box.getBoundingClientRect();
      return [...box.children].map(line => {
        const r = line.getBoundingClientRect();
        return {name: line.className, height: r.height, needs: line.scrollHeight,
          out: r.top < frame.top - .5 || r.bottom > frame.bottom + .5 || line.scrollHeight > line.clientHeight + 1};
      });
    });
    assert.equal(cut.length, 3);
    assert.deepEqual(cut.filter(line => line.out), [], JSON.stringify(cut));
    await direct.scrollIntoViewIfNeeded();
    await shot(page, 'direct-route-' + size);
  });
}

test('a split task shows where it went and came from, a team below stays reachable, and reviews are said', {skip}, async t => {
  let saved: ResolvedPatch | undefined;
  const {fake, page, go} = await open(t, 'working', {}, {change: goal => {
    if (goal.id !== 'goal:g-run') return;
    goal.wiring = saved!;
    const api = goal.tasks.find(x => x.id === 'task:api')!;
    const part = {...api, id: 'task:api_s_doc', team: 'team:docs', title: '설명 쓰기', parent: 'task:api', container: false, status: 'pending' as const,
      agents: [{role: 'role:docs-1', cli: 'claude' as const, model: 'claude-sonnet-5-6', status: 'idle' as const, doing: null}],
      reviews: [
        {module: 'review:r', name: '꼼꼼 검토', agent: 'antigravity' as const, model: 'gemini-3.6-flash', round: 1, decision: 'back' as const, reason: '예제를 넣으세요.'},
        {module: 'review:r', name: '꼼꼼 검토', agent: 'antigravity' as const, model: 'gemini-3.6-flash', round: 2, decision: 'pass' as const, reason: '됐습니다.'}],
    } satisfies TaskView;
    const split = {...api, parts: [part.id], agents: [], status: 'running' as const};
    goal.tasks = [split, part];
  }});
  saved = wiring(await teamsOf(fake.url), {modules: [], cables: [{from: 'team:web', out: 'sub', to: 'team:docs'}]});
  await go('run');
  // The split task runs nothing itself, so its part's team stands for the work.
  await detail(page, 'docs').waitFor();
  assert.equal(await page.locator('.fl-box.working').count(), 0, 'a split task runs nothing itself');
  await node(page, 'web').click();
  await task(page, 'api 작업').getByRole('button', {name: /설명 쓰기/}).click();
  await detail(page, 'docs').waitFor();
  const part = task(page, '설명 쓰기');
  await part.getByRole('button', {name: /api 작업/}).waitFor();
  await part.getByText('1번째 검토').waitFor();
  await part.getByText('돌려보냄').waitFor();
  await part.getByText('예제를 넣으세요.').waitFor();
  await part.getByText('2번째 검토').waitFor();
  await part.getByText('통과', {exact: true}).waitFor();
  assert.equal(await part.locator('.st.done').count(), 0, 'a passed review is not a success yet');
  // Whether the map draws the team below or not, it can be chosen.
  await node(page, 'web').click();
  await page.locator('.rn-chips, .fl-map').getByRole('button', {name: /^docs/}).first().click();
  await detail(page, 'docs').waitFor();
  await shot(page, 'split-review-light');
});

/** The shadows of a box: teal inside says it works, a ring standing apart outside says it is chosen. */
const marks = (page: Page, name: string) => card(page, name).evaluate(e => {
  const s = getComputedStyle(e);
  return {inside: s.boxShadow.includes('inset'), ring: /0px 0px 0px 4px/.test(s.boxShadow), border: s.borderColor};
});
for (const theme of ['light', 'dark'] as const) test(`chosen and working are marked in different ways, ${theme}`, {skip}, async t => {
  const {page, go} = await open(t, 'working', {theme});
  await go('run');
  await detail(page, 'web').waitFor();
  const both = await marks(page, 'web'), plain = await marks(page, 'docs');
  assert.deepEqual([both.inside, both.ring], [true, true], 'chosen and working');
  assert.deepEqual([plain.inside, plain.ring], [false, false], 'neither');
  await node(page, 'docs').click();
  await detail(page, 'docs').waitFor();
  const working = await marks(page, 'web'), chosen = await marks(page, 'docs');
  assert.deepEqual([working.inside, working.ring], [true, false], 'working only');
  assert.deepEqual([chosen.inside, chosen.ring], [false, true], 'chosen only');
  assert.notEqual(chosen.border, working.border);
  await shot(page, 'chosen-and-working-' + theme);
  // The keyboard's own ring stays outside the mark of the chosen box.
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  const focus = await node(page, 'docs').evaluate(e => {const s = getComputedStyle(e, '::after'); return [s.outlineStyle, parseFloat(s.outlineOffset)];});
  assert.deepEqual(focus, ['solid', 5]);
});

test('a team the map does not draw keeps its state under the map', {skip}, async t => {
  let saved: ResolvedPatch | undefined;
  const {fake, page, go} = await open(t, 'working', {}, {change: goal => {
    if (goal.id !== 'goal:g-run') return;
    goal.wiring = saved!;
    goal.tasks.push({...goal.tasks[0]!, id: 'task:gone', team: 'team:gone', title: '옛 과제', status: 'failed', agents: []});
  }});
  saved = wiring(await teamsOf(fake.url), emptyWiring());
  await go('run');
  await detail(page, 'web').waitFor();
  const chips = page.locator('.rn-graph .rn-chips');
  assert.equal(await chips.getByRole('button').count(), 1);
  assert.equal(await chips.getByRole('button', {name: /gone/}).locator('.st.fail').innerText(), '실패');
  await chips.getByRole('button', {name: /gone/}).click();
  await task(page, '옛 과제').waitFor();
});

for (const direction of ['across', 'down'] as const) test(`a review box opens its records and a team below its tasks, ${direction}`, {skip}, async t => {
  let saved: ResolvedPatch | undefined, review = '';
  const {fake, page, go} = await open(t, 'working', {direction}, {change: goal => {
    if (goal.id !== 'goal:g-run') return;
    goal.wiring = saved!;
    const api = goal.tasks.find(x => x.id === 'task:api')!;
    const verdict = {module: review, name: '검토', agent: 'antigravity' as const, model: 'gemini-3.6-flash'};
    const part = {...api, id: 'task:api_s_doc', team: 'team:docs', title: '설명 쓰기', parent: 'task:api', container: false, status: 'running' as const,
      agents: [{role: 'role:docs-1', cli: 'claude' as const, model: 'claude-sonnet-5-6', status: 'working' as const, doing: '설명을 씁니다.'}]};
    const split = {...api, parts: [part.id], agents: [], status: 'running' as const, reviews: [
      {...verdict, round: 1, decision: 'back' as const, reason: '시험이 빠졌습니다.'}, {...verdict, round: 2, decision: 'pass' as const, reason: '시험을 넣었습니다.'}]};
    goal.tasks = [split, part];
  }});
  const keys = ['team:web', 'team:docs'];
  const patch = addReview(setUpper(emptyWiring(), keys, 'team:docs', 'team:web'), keys, ['team:web'], {name: '검토', agent: 'antigravity'}).wiring;
  review = patch.modules[0]!.id;
  saved = wiring(await teamsOf(fake.url), patch);
  await go('run');
  await detail(page, 'docs').waitFor();
  // The team below works; the way down to it and the way the result was sent back are drawn over.
  assert.deepEqual(await page.locator('.fl-box.card.working').evaluateAll(list => list.map(e => e.getAttribute('aria-label'))), ['docs']);
  assert.equal(await card(page, 'docs').locator('.st.work').innerText(), '진행 중');
  assert.ok(await page.locator('.fl-line.back.passed').count() > 0);
  assert.ok(await page.locator('.fl-line.passed:not(.back)').count() > 0);
  // Nothing says a review is going on right now, so its box is never drawn as busy.
  assert.equal(await page.locator('.fl-box.review.working').count(), 0);
  await shot(page, 'review-and-below-' + direction);
  await node(page, '검토').click();
  const box = detail(page, '검토');
  await box.getByText('1번째 검토').waitFor();
  await box.getByText('시험이 빠졌습니다.').waitFor();
  await box.getByText('2번째 검토').waitFor();
  await box.getByText('시험을 넣었습니다.').waitFor();
  await shot(page, 'review-records-' + direction);
  await node(page, 'docs').click();
  await detail(page, 'docs').waitFor();
  await task(page, '설명 쓰기').getByText('설명을 씁니다.').waitFor();
  assert.equal(await page.locator('.rn-chips').count(), 0);
});

test('an old goal draws the default wiring, also when the team settings cannot be read', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await page.route('**/api/projects/*/org', route => route.fulfill({status: 500, json: {error: '요청 처리 실패', code: 'INTERNAL'}}));
  await go('run');
  await page.locator('[data-screen=run]').getByText('요청 처리 실패').waitFor();
  await node(page, '코디네이터').waitFor();
  await card(page, 'web').waitFor();
  await card(page, 'docs').waitFor();
  await task(page, 'api 작업').getByRole('button', {name: /web-1/}).waitFor();
});

test('the direction is the one chosen on the team screen, and a choice made here is kept there', {skip}, async t => {
  const {fake, page, go} = await open(t, 'working', {direction: 'down'});
  await go('run');
  const map = page.locator('.fl-map');
  await map.waitFor();
  assert.equal(await map.getAttribute('data-direction'), 'down');
  await shot(page, 'running-light-down');
  await page.getByRole('button', {name: '가로', exact: true}).click();
  assert.equal(await map.getAttribute('data-direction'), 'across');
  await page.goto(`${fake.url}/#build/${FAKE_PROJECT}`);
  await page.locator('[data-screen=team] .fl-map[data-direction=across]').waitFor();
});

test('finished tasks fold per team, and a finished goal shows its last team', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go('done');
  // Both ended at the same time: the later team on the map is the last one.
  await detail(page, 'docs').waitFor();
  await page.getByRole('button', {name: /끝난 과제 1개/}).click();
  await task(page, 'readme 작업').getByRole('button').click();
  await page.locator('.rn-panel').getByRole('heading', {name: 'docs-1'}).waitFor();
  assert.equal(await page.locator('.fl-box.working').count(), 0);
  await shot(page, 'done-light');
});

/** Eight teams, each with a task in another state. */
const eight: Edits = {
  org: view => {
    const sample = view.org!.tenants[0]!.teams[0]!;
    view.org!.tenants[0]!.teams = Array.from({length: 8}, (_, n) => ({...sample, id: `team:t${n}`, name: '아주 긴 팀 이름 '.repeat(n === 3 ? 6 : 1) + n, owns: ['t' + n],
      coordinator: {...sample.coordinator!, id: `role:t${n}-lead`}, members: Array.from({length: 5}, (_, m) => ({...sample.members[0]!, id: `role:t${n}-${m}`}))}));
  },
  change: goal => {
    const base = goal.tasks[0]!, states = ['running', 'needs-user', 'failed', 'waiting', 'applied', 'pending', 'running', 'blocked'] as const;
    goal.tasks = states.map((status, n) => ({...base, id: 'task:t' + n, team: `team:t${n}`, title: '과제 ' + n, status,
      agents: [{role: `role:t${n}-0`, cli: 'codex', model: 'gpt-6.1-sol', status: status === 'running' ? 'working' : 'idle', doing: null}]}));
  },
};
for (const direction of ['across', 'down'] as const) test(`eight teams ${direction} stay inside the window and every one can be chosen`, {skip}, async t => {
  const {page, go} = await open(t, 'working', {direction}, eight);
  await go('run');
  await page.waitForFunction(() => document.querySelectorAll('.fl-box.card').length === 8);
  assert.equal(await page.locator('.fl-box.card.working').count(), 2);
  for (const width of [1280, 780, 390]) {
    await page.setViewportSize({width, height: 900});
    assert.deepEqual(await noSideScroll(page), [], String(width));
  }
  await page.setViewportSize({width: 1280, height: 900});
  await page.locator('.fl-box.card .fl-card-name').last().click();
  await task(page, '과제 7').waitFor();
  await shot(page, 'eight-teams-' + direction);
});

test('dark, English and phone pictures of a running work', {skip}, async t => {
  for (const [name, options] of [['running-dark', {theme: 'dark'}], ['running-en-light', {lang: 'en'}],
    ['running-phone-dark', {theme: 'dark', width: 390, height: 844}]] as const) {
    const {page, go} = await open(t, 'working', options);
    await go('run');
    await page.locator('.rn-detail .rn-task').first().waitFor();
    assert.deepEqual(await noSideScroll(page), [], name);
    await shot(page, name);
  }
});
