// Team screen and work graph in the installed Edge against the fake server. AW_SHOTS=<folder> also saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import type {AppOrg, GoalView, TaskView} from '../shared/app-api.js';
import {buildUi} from '../frontend/build.js';
import {createClient} from '../frontend/core/client.js';
import {reasoningName} from '../frontend/ui/ai-settings-logic.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';
import {agentRow, aiButton, box as node, choose, offered, openTeam, save, saveButton, setAi, settings} from './fakes/team-screen.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-team-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

async function open(t: TestContext, scenario: Scenario, {lang = 'ko', theme = 'dark' as 'dark' | 'light', width = 1280, height = 900, preparing}:
  {lang?: string; theme?: 'dark' | 'light'; width?: number; height?: number; preparing?: TaskView['preparing']} = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, preparing});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  await context.addInitScript(value => {if (!localStorage.getItem('agent-world.lang')) localStorage.setItem('agent-world.lang', value);}, lang);
  // These original scenarios exercise the graph; rack behavior is covered separately.
  await context.addInitScript(() => localStorage.setItem('agent-world.team-view', 'graph'));
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  t.after(() => assert.deepEqual(errors, []));
  const api = createClient({base: fake.url, headers: {origin: fake.url}});
  return {fake, api, page, go: (hash: string) => page.goto(fake.url + '/' + hash)};
}
async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  // The screen scrolls inside .main, so the window is made tall enough for the whole of it.
  const size = page.viewportSize()!, height = await page.locator('.main').evaluate(e => e.scrollHeight);
  if (height > size.height) await page.setViewportSize({width: size.width, height});
  await page.screenshot({path: join(folder, name + '.png')});
  await page.setViewportSize(size);
}
// Chat stays mounted and hidden beside these screens, so text is looked for in the shown screen only.
const sees = (page: Page, text: string | RegExp) => page.locator('[data-screen]').getByText(text).first().waitFor();
const fits = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.aw, .main, .side, .tb-head, .tb-top, .tb-flow')].every(e => e.scrollWidth <= e.clientWidth + 1));
const build = `#build/${FAKE_PROJECT}`, run = (goal: string) => `#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-' + goal)}`;
const params = {id: FAKE_PROJECT};
/** A team or task of the run screen. */
const box = (page: Page, name: string) => page.getByRole('group', {name, exact: true});
/** The box of a team on the team screen's map. */
const card = (page: Page, name: string) => page.locator('.fl-map').getByRole('group', {name, exact: true});
const texts = (list: {text: string}[]) => list.map(o => o.text);

test('a new project: the standard team is offered, rules block saving, and a saved team stays', {skip}, async t => {
  const {api, page, go} = await open(t, 'empty');
  const project = await api.call('POST /api/projects', {request: {name: '새 가게', rootCwd: 'C:/fake/new'}});
  await go(`#build/${project.id}`);
  await card(page, '개발 팀').waitFor();
  await page.getByRole('button', {name: '구성 고르기'}).click();
  assert.equal(await page.locator('.tb-list').getByRole('button', {name: '기본 팀', exact: true}).getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Escape');
  await sees(page, 'Antigravity: 이 컴퓨터에 설치되어 있지 않아 고를 수 없습니다.');
  await sees(page, '컨테이너 1개를 함께 돌리려면 빈 메모리가 약 10GB 필요합니다');
  const lead = await offered(page, '팀장 AI', 'agent');
  assert.ok(lead.find(o => o.text.startsWith('Antigravity'))!.disabled);
  assert.ok(lead.find(o => o.text.startsWith('Antigravity'))!.text.includes('컨테이너 없는 팀'));
  await node(page, '코디네이터 설정').click();
  assert.deepEqual(texts(await offered(page, '최상위 코디네이터 AI', 'agent')), ['Claude', 'Antigravity (설치되지 않음)']);
  await openTeam(page, '개발 팀');
  await shot(page, '01-build-new-ko-dark');
  // The chosen text of every AI button fits, also the longest default model name, once the model list has named it.
  await page.locator('.tb-top .ai-settings-trigger').filter({hasText: /· 기본$/}).first().waitFor();
  assert.deepEqual(await page.locator('.tb-top .ai-setting-summary').evaluateAll(list =>
    list.filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.textContent)), []);
  await aiButton(page,'검토 AI').filter({hasText:'Claude'}).waitFor();
  const button = saveButton(page);

  // A container team without a coordinator cannot be saved.
  await agentRow(page, '팀장').getByRole('switch').uncheck();
  await sees(page, '컨테이너를 쓰는 팀은 Claude 또는 Codex 코디네이터가 필요합니다.');
  assert.ok(await button.isDisabled());
  // The new standard reviewer is Claude and can coordinate; AGY remains disabled in the AI list above.
  assert.ok(await agentRow(page, '검토').getByRole('switch').isEnabled());
  await agentRow(page, '구현').getByRole('switch').check();
  assert.ok(await button.isEnabled());

  // Owned folders must be usable.
  await page.getByRole('button', {name: '담당 폴더 편집'}).click();
  const folders = page.getByRole('textbox', {name: '담당 폴더'});
  await folders.fill('../밖');
  await sees(page, '쓸 수 없는 폴더 이름입니다: ../밖');
  assert.ok(await button.isDisabled());
  await shot(page, '02-build-errors-ko-dark');
  await folders.fill('src\ntests');

  // Turning the container off explains the difference and can be refused.
  const container = page.getByRole('switch', {name: '컨테이너에서 실행'});
  await container.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('한 차례 안에서는 한도를 넘을 수 있습니다.', {exact: false}).waitFor();
  await shot(page, '03-build-container-off-ko-dark');
  await dialog.getByRole('button', {name: '취소'}).click();
  assert.ok(await container.isChecked());

  await save(page);
  const saved = (await api.call('GET /api/projects/:id/org', {params: {id: project.id}})).org!;
  assert.deepEqual(saved.tenants[0]!.teams.map(x => [x.id, x.owns, x.coordinator?.id, x.members.map(m => m.id)]),
    [['team:dev', ['src', 'tests'], 'role:builder', ['role:lead', 'role:reviewer']]]);
  await page.reload();
  await card(page, '개발 팀').waitFor();
  assert.ok(await agentRow(page, '구현').getByRole('switch').isChecked());

  // Over a saved team a preset asks first, and cancel changes nothing.
  await choose(page, '구성 고르기', '혼자');
  await dialog.getByText('지금 화면의 팀을 프리셋으로 바꿉니다.', {exact: false}).waitFor();
  await dialog.getByRole('button', {name: '취소'}).click();
  assert.equal(await card(page, '개발 팀').count(), 1);
  await choose(page, '구성 고르기', '조사와 글쓰기');
  await dialog.getByText('반영 전 승인은 상세 설정에서 켤 수 있습니다.', {exact: false}).waitFor();
  await dialog.getByRole('button', {name: '바꾸기'}).click();
  await card(page, '조사 팀').waitFor();
  assert.ok(!await container.isChecked());
  await sees(page, '컴퓨터에서 바로 실행됩니다. 파일이 분리되지 않습니다.');
  await shot(page, '04-build-research-ko-dark');
});

test('a failed or conflicting save keeps the edits, and other settings are not lost', {skip}, async t => {
  const {api, page, go} = await open(t, 'working', {lang: 'en', theme: 'light'});
  await go(build);
  await card(page, 'web').waitFor();
  await shot(page, '05-build-working-en-light');
  // The effort is said with the model, without a step to open.
  await aiButton(page, 'web-1 AI').filter({hasText: /Default$/}).waitFor();
  const name = settings(page).getByRole('textbox', {name: 'Team name'});
  await name.fill('Storefront');

  // The real server answers its own refusals as 409 BUSY.
  await page.route('**/org', route => route.request().method() === 'PUT'
    ? route.fulfill({status: 409, json: {error: '프로젝트 요청을 처리하고 있습니다.', code: 'BUSY'}}) : route.continue());
  await saveButton(page, 'en').click();
  await sees(page, 'What you entered is still here. Check it and save again.');
  assert.equal(await name.inputValue(), 'Storefront');
  await page.unroute('**/org');

  // Someone else saves meanwhile: a limit, and the other team's name.
  const view = await api.call('GET /api/projects/:id/org', {params});
  const other = view.org as AppOrg;
  other.tenants[0]!.teams[0]!.limits = {usdPerTask: 7};
  other.tenants[0]!.teams[1]!.name = 'Writers';
  await api.call('PUT /api/projects/:id/org', {params, request: {org: other, revision: view.revision}});
  // The screen keeps the edit, also after looking elsewhere.
  await page.getByRole('button', {name: 'Settings', exact: true}).click();
  await page.goBack();
  await card(page, 'Storefront').waitFor();
  await saveButton(page, 'en').click();
  await sees(page, 'The team settings changed meanwhile.');
  await card(page, 'Writers').waitFor();
  await card(page, 'Storefront').waitFor();
  await shot(page, '06-build-conflict-en-light');
  await save(page, 'en');
  const teams = (await api.call('GET /api/projects/:id/org', {params})).org!.tenants[0]!.teams;
  assert.deepEqual(teams.map(x => [x.id, x.name]), [['team:web', 'Storefront'], ['team:docs', 'Writers']]);
  assert.deepEqual(teams[0]!.limits, {usdPerTask: 7});

  // Keyboard: the preset menu, an item, Enter, Escape closes the question.
  await page.getByRole('button', {name: 'Presets'}).focus();
  await page.keyboard.press('Enter');
  await page.locator('.tb-list').getByRole('button', {name: 'Custom'}).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({state: 'detached'});

  // Long names at 780px stay inside their boxes.
  await page.setViewportSize({width: 780, height: 900});
  await name.fill('A very long team name '.repeat(3) + 'x'.repeat(40));
  await choose(page, '+ Add', 'Team');
  assert.ok(await fits(page));
  await shot(page, '07-build-long-en-light-780');
});

test('the work graph: selection, orders and typed text survive live updates', {skip}, async t => {
  const {api, page, go} = await open(t, 'working', {height: 620});
  await go(run('run'));
  await box(page, 'web').waitFor();
  await node(page, 'docs').click();
  await page.locator('.rn-detail').getByText('이 컴퓨터에서 실행').waitFor();
  await node(page, 'web').click();
  await shot(page, '08-run-working-ko-dark');
  const panel = page.locator('.rn-panel');
  const builder = box(page, 'api 작업').getByRole('button', {name: /web-1/});
  await builder.click();
  await panel.getByRole('heading', {name: 'web-1'}).waitFor();
  await panel.getByText('이름을 짧게 지어 주세요.').waitFor();
  await panel.getByText('이 에이전트와 팀 코디네이터에게만 전달').waitFor();
  const input = panel.getByRole('combobox', {name: '지시'});
  await input.fill('버튼 문구를 바꿔 주세요');
  await input.focus();
  // Opening a session scrolls it into view in the next frame; on a slow computer that came after the line below.
  await page.waitForFunction(() => document.querySelector('.main')!.scrollTop > 0);
  // The commands of the agent arrive on their own and may move it once more, so wait until it rests.
  for (let last = -1, same = 0; same < 5;) {
    const now = await page.locator('.main').evaluate(e => new Promise<number>(done => requestAnimationFrame(() => done(e.scrollTop))));
    same = now === last ? same + 1 : 0; last = now;
  }
  await page.locator('.main').evaluate(e => {e.scrollTop = 120;});
  const scrolled = await page.locator('.main').evaluate(e => e.scrollTop);
  assert.ok(scrolled > 0);

  // A live event from elsewhere changes the goal.
  const goal = {id: FAKE_PROJECT, goal: 'goal:g-run'};
  await api.call('POST /api/projects/:id/goals/:goal/orders', {params: goal, request: {role: 'role:web-1', text: '바깥에서 보낸 지시'}});
  await panel.getByText('바깥에서 보낸 지시').waitFor();
  assert.equal(await input.inputValue(), '버튼 문구를 바꿔 주세요');
  assert.equal(await builder.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.main').evaluate(e => e.scrollTop), scrolled);

  // Another session has its own text, and coming back shows the first one.
  await node(page, 'docs').click();
  await box(page, 'guide 작업').getByRole('button').click();
  assert.equal(await input.inputValue(), '');
  await input.fill('나중에 해 주세요');
  await panel.getByRole('button', {name: '보내기'}).click();
  await panel.getByText(/전달하지 못했습니다: 지금 일하고 있지 않아/).first().waitFor();
  assert.equal(await input.inputValue(), '나중에 해 주세요');
  await panel.getByRole('button',{name:'AI 설정',exact:true}).click();
  assert.ok(await page.getByRole('dialog').getByRole('button',{name:'모델',exact:true}).isDisabled());
  await page.getByRole('dialog').press('Escape');
  await node(page, 'web').click();
  await builder.click();
  assert.equal(await input.inputValue(), '버튼 문구를 바꿔 주세요');

  // A failed send keeps the text; a second try delivers it.
  await page.route('**/orders', route => route.fulfill({status: 500, json: {error: '요청 처리 실패', code: 'INTERNAL'}}));
  await panel.getByRole('button', {name: '보내기'}).click();
  await panel.getByRole('alert').waitFor();
  assert.equal(await input.inputValue(), '버튼 문구를 바꿔 주세요');
  await page.unroute('**/orders');
  await panel.getByRole('button', {name: '보내기'}).click();
  await panel.getByText('지시를 보냈습니다.').waitFor();
  assert.equal(await input.inputValue(), '');

  await panel.getByRole('button',{name:'AI 설정',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'모델',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'gpt-6-astra',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'완료',exact:true}).click();
  await builder.getByText('gpt-6-astra').waitFor();

  await box(page, 'style 작업').getByRole('button', {name: /web-1/}).click();
  await panel.getByRole('button', {name: '자세히'}).click();
  await panel.getByRole('listitem').filter({hasText: 'web/style.ts'}).waitFor();
  await panel.getByText('아직 승인 기록이 없습니다.').waitFor();
  await shot(page, '09-run-details-ko-dark');
  await box(page, 'audit 작업').getByRole('button', {name: /web-1/}).click();
  await panel.getByRole('button', {name: '자세히'}).click();
  await panel.getByText('같은 명령을 되풀이했습니다.').waitFor();

  // Stop the whole work, then continue it.
  await page.getByRole('button', {name: '멈춤', exact: true}).click();
  await page.getByRole('button', {name: '이어가기'}).click();
  await page.getByRole('button', {name: '멈춤', exact: true}).waitFor();

  await node(page, '코디네이터').click();
  await page.locator('.rn-detail').getByRole('heading', {name: '최상위 코디네이터'}).waitFor();
  await page.locator('.rn-detail').getByText('이 작업 전체에 적용됩니다').waitFor();

  // Unchecked is its own state, never green.
  await go(run('nocheck'));
  await sees(page, '성공으로 세지 않습니다');
  await node(page, 'docs').click();
  // The server's reason only repeats the status (and is not translated), so the status alone says it.
  assert.equal(await page.locator('.main .note.prewrap').filter({hasText: '끝남, 검사 안 함'}).count(), 0);
  assert.equal(await page.locator('.main .st.done, .main .dot.done').count(), 0);
  await page.getByRole('button', {name: /끝난 과제 1개 · 검사 안 함 1/}).click();
  await box(page, 'notes 작업').waitFor();
  assert.equal(await page.locator('.main .st.done, .main .dot.done').count(), 0);
  await shot(page, '10-run-unchecked-ko-dark');

  // A host team never shows an approval.
  await box(page, 'notes 작업').getByRole('button').click();
  await panel.getByRole('button', {name: '자세히'}).click();
  await panel.getByRole('listitem').filter({hasText: 'docs/notes.ts'}).waitFor();
  assert.equal(await panel.getByText('승인', {exact: false}).count(), 0);
  await go(run('plan'));
  await sees(page, '아직 나눠 맡긴 과제가 없습니다.');
});

test('waiting for the user: a question, an approval of the shown result, and a held result', {skip}, async t => {
  const {api, page, go} = await open(t, 'needs-user', {width: 780, theme: 'light'});
  await go(run('ask'));
  const answer = page.getByRole('textbox', {name: '답을 적어 주세요'});
  await answer.fill('지금 화면을 고쳐 주세요');
  await shot(page, '11-run-question-ko-light-780');
  assert.ok(await fits(page));
  await page.getByRole('button', {name: '답 보내기'}).click();
  await answer.waitFor({state: 'detached'});

  await go(run('approve'));
  await sees(page, 'payment 작업: 확인이 필요합니다.');
  await page.getByRole('button', {name: '바뀐 내용 보고 결정'}).click();
  const panel = page.locator('.rn-panel');
  await panel.getByRole('listitem').filter({hasText: 'web/payment.ts'}).waitFor();
  await shot(page, '12-run-approval-ko-light-780');
  assert.ok(await fits(page));
  await panel.getByRole('button', {name: '승인', exact: true}).click();
  await panel.getByText('사용자가 승인했습니다.').waitFor();
  await page.getByText('payment 작업: 확인이 필요합니다.').waitFor({state: 'detached'});
  const goal = await api.call('GET /api/projects/:id/goals/:goal', {params: {id: FAKE_PROJECT, goal: 'goal:g-approve'}});
  assert.equal(goal.tasks[0]!.status, 'applied');

  await go(run('held'));
  await sees(page, '저장하지 않은 파일과 겹쳐 결과를 보관했습니다. 파일을 저장한 뒤 합치세요.');
  await sees(page, 'web/header.ts');
  await shot(page, '13-run-held-ko-light-780');
  await page.getByRole('button', {name: '저장한 뒤 합치기'}).click();
  await page.getByRole('button', {name: '저장한 뒤 합치기'}).waitFor({state: 'detached'});
});

test('failure and limits say why and what to do next', {skip}, async t => {
  const failed = await open(t, 'failed', {lang: 'en'});
  await failed.go(run('broken'));
  await sees(failed.page, 'Check the reason, then give the work again from the project screen.');
  await node(failed.page, 'docs').click();
  await box(failed.page, 'search-docs 작업').getByText('Blocked').waitFor();
  assert.equal(await failed.page.locator('.main .st.done').count(), 0);
  await shot(failed.page, '14-run-failed-en-dark');

  const limited = await open(t, 'limit-paused', {lang: 'en', theme: 'light'});
  await limited.go(run('wait'));
  await sees(limited.page, 'Waiting because an account limit was reached.');
  await shot(limited.page, '15-run-limit-wait-en-light');
  await limited.go(run('limit'));
  await sees(limited.page, 'Stopped at a usage limit.');
  await limited.page.getByRole('button', {name: 'Continue'}).waitFor();
  await shot(limited.page, '16-run-limit-stop-en-light');
  await limited.go(`#run/${FAKE_PROJECT}/goal%3Ag-none`);
  await limited.page.getByRole('alert').waitFor();
  await limited.page.getByRole('button', {name: 'Try again'}).waitFor();
});

test('many teams and tasks, long names and markup in text stay readable', {skip}, async t => {
  const {page, go} = await open(t, 'large');
  // A failed read of the team settings says so and the graph is still drawn.
  await page.route('**/org', route => route.fulfill({status: 500, json: {error: '요청 처리 실패', code: 'INTERNAL'}}));
  await go(run('a'));
  await sees(page, '요청 처리 실패');
  await box(page, 'app').waitFor();
  await page.unroute('**/org');
  await page.getByRole('button', {name: '다시 시도'}).click();
  await page.getByText('요청 처리 실패').waitFor({state: 'detached'});
  await shot(page, '17-run-large-ko-dark');
  await go(build);
  await card(page, 'docs').waitFor();
  await shot(page, '18-build-large-ko-dark');

  const long = '아주 긴 과제 이름 '.repeat(20) + 'x'.repeat(200) + '<img src=x onerror=alert(1)>';
  await page.route('**/goals/goal%3Ag-a', async route => {
    const goal = await (await route.fetch()).json() as GoalView, first = goal.tasks[0]!;
    goal.text = long;
    goal.queued = {code: 'memory', message: '빈 메모리를 기다립니다.', goal: null, task: null, files: ['app/' + 'f'.repeat(120)]};
    for (let i = 0; i < 12; i++) goal.tasks.push({...first, id: 'task:many-' + i, title: long, status: i % 2 ? 'applied' : 'queued'});
    first.title = long;
    first.agents[0]!.doing = long;
    await route.fulfill({json: goal});
  });
  await go(run('a'));
  await sees(page, /끝난 과제 6개 · 반영됨 6/);
  assert.equal(await page.locator('.main img').count(), 0);
  for (const width of [1280, 780]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await fits(page), `${width}`);
  }
  await page.locator('.rn-task .rn-node').first().click();
  assert.ok(await fits(page));
  await page.locator('.rn-panel').getByRole('combobox', {name: '지시'}).waitFor();
  await shot(page, '19-run-long-ko-dark-780');

  // Keyboard alone reaches a session and its order box.
  await node(page, '코디네이터').focus();
  await page.keyboard.press('Enter');
  await page.locator('.rn-detail').getByRole('heading', {name: '최상위 코디네이터'}).waitFor();
  // The focus moves in on the next frame: a Tab before that would leave from the box on the map.
  await page.waitForFunction(() => document.activeElement?.classList.contains('rn-detail'));
  await page.keyboard.press('Tab');
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle), 'none');
});

test('names and models chosen on the team screen are saved and shown on the work screen', {skip}, async t => {
  const {api, page, go} = await open(t, 'working');
  await go(build);
  await card(page, 'web').waitFor();
  assert.equal(await page.getByText('아직 없습니다', {exact: false}).count(), 0);
  await page.getByRole('textbox', {name: 'web-1 이름'}).fill('버튼 담당');
  const ai = '버튼 담당 AI', summary = aiButton(page, ai);
  assert.equal(texts(await offered(page, ai, 'model'))[0], '기본값 (gpt-6.1-sol)');
  await setAi(page, ai, {model: 'gpt-6-astra'});
  // The levels are the ones the catalogue gives this model, after "default".
  const levels = (await api.call('GET /api/workplace/model-settings')).catalog.find(c => c.provider === 'codex' && c.modelId === 'gpt-6-astra')!.efforts!;
  assert.ok(levels.includes('high'));
  assert.deepEqual(texts(await offered(page, ai, 'effort')), ['', ...levels].map(value => reasoningName(value, 'ko')));
  await setAi(page, ai, {effort: 'high'});
  // Another AI starts from its own defaults, and the name stays.
  await setAi(page, ai, {agent: 'claude'});
  assert.match(await summary.innerText(), /^Claude · 기본값 \(Opus 5\.6\)/);
  const claude = (await offered(page, ai, 'model'))[0]!;
  assert.deepEqual([claude.text, claude.pressed], ['기본값 (Opus 5.6)', true]);
  await setAi(page, ai, {agent: 'codex', model: 'gpt-6-astra', effort: 'high'});

  await page.getByRole('textbox', {name: 'web-lead 이름'}).fill('화면 대장');
  await setAi(page, '화면 대장 AI', {model: 'claude-sonnet-5-5'});
  await node(page, '코디네이터 설정').click();
  await page.getByRole('textbox', {name: '최상위 코디네이터 이름'}).fill('총괄');
  await setAi(page, '최상위 코디네이터 AI', {model: 'claude-fable-5-2'});
  await shot(page, '20-build-models-ko-dark');
  await save(page);
  const tenant = (await api.call('GET /api/projects/:id/org', {params})).org!.tenants[0]!, web = tenant.teams[0]!;
  assert.deepEqual(tenant.topCoordinator, {id: 'role:top', kind: 'top', agent: 'claude', name: '총괄', model: 'claude-fable-5-2'});
  assert.deepEqual(web.coordinator, {id: 'role:web-lead', kind: 'team-coordinator', agent: 'claude', name: '화면 대장', model: 'claude-sonnet-5-5'});
  assert.deepEqual(web.members, [{id: 'role:web-1', kind: 'worker', agent: 'codex', name: '버튼 담당', model: 'gpt-6-astra', effort: 'high'}]);

  const stored = new RegExp(`gpt-6-astra.*${reasoningName('high', 'ko')}`);
  // The level is said once the model list has come, which can be after the screen itself.
  const saysStored = () => summary.filter({hasText: stored}).waitFor();
  await page.route('**/model-settings', async route => {await new Promise(done => setTimeout(done, 1000)); await route.continue();});
  await page.reload();
  await card(page, 'web').waitFor();
  await saysStored();

  // The catalogue fails to load: what is stored stays on screen, and it can be read again.
  await page.route('**/model-settings', route => route.fulfill({status: 500, json: {error: '요청 처리 실패'}}));
  await page.reload();
  await card(page, 'web').waitFor();
  await page.getByRole('button', {name: '다시 시도'}).waitFor();
  assert.match(await summary.innerText(), /gpt-6-astra/);
  await page.unroute('**/model-settings');
  await page.getByRole('button', {name: '다시 시도'}).click();
  await page.getByRole('button', {name: '다시 시도'}).waitFor({state: 'detached'});
  await saysStored();
  assert.ok(texts(await offered(page, ai, 'model')).includes('gpt-6-sol'));

  await go(run('run'));
  const agent = box(page, 'api 작업').getByRole('button', {name: /버튼 담당/});
  await agent.click();
  const panel = page.locator('.rn-panel');
  await panel.getByRole('heading', {name: '버튼 담당'}).waitFor();
  assert.equal(await panel.getAttribute('aria-label'), '버튼 담당');
  await box(page, 'api 작업').getByRole('button', {name: /화면 대장/}).waitFor();
  await node(page, '코디네이터').click();
  await page.locator('.rn-detail').getByText('총괄 · Claude').waitFor();
  await node(page, 'web').click();
  await box(page, 'audit 작업').getByRole('button', {name: /버튼 담당/}).click();
  await panel.getByRole('button', {name: '자세히'}).click();
  await panel.getByRole('listitem').filter({hasText: '같은 명령을 되풀이했습니다.'}).getByText('버튼 담당', {exact: false}).waitFor();
  await shot(page, '21-run-names-ko-dark');
  await go(run('done'));
  await node(page, 'web').click();
  await page.locator('.rn-detail').getByRole('button', {name: /끝난 과제/}).click();
  await box(page, 'login 작업').getByRole('button', {name: /화면 대장/}).click();
  await panel.getByRole('button', {name: '자세히'}).click();
  await panel.getByText('결정: 화면 대장').waitFor();

  // The longest name stays inside its boxes.
  await page.setViewportSize({width: 780, height: 900});
  await go(build);
  await card(page, 'web').waitFor();
  await page.getByRole('textbox', {name: 'web-1 이름'}).fill('가'.repeat(80));
  assert.ok(await fits(page));
  await shot(page, '22-build-long-name-ko-dark-780');

  // Saved unbroken names on the work screen: beside the tag, in the panel heading and in the top card.
  const long = 'x'.repeat(80);
  await page.getByRole('textbox', {name: 'web-lead 이름'}).fill(long);
  await node(page, '코디네이터 설정').click();
  await page.getByRole('textbox', {name: '최상위 코디네이터 이름'}).fill(long);
  assert.ok(await fits(page));
  await save(page);
  await go(run('run'));
  await box(page, 'api 작업').getByRole('button', {name: new RegExp(long)}).click();
  await panel.getByRole('heading', {name: long}).waitFor();
  assert.ok(await fits(page));
  // Nothing inside a card, the top card or the panel is wider than it.
  assert.equal(await page.locator('.rn-node, .rn-panel').evaluateAll(list => list.filter(e => e.scrollWidth > e.clientWidth + 1).length), 0);
  await shot(page, '23-run-long-name-ko-dark-780');
});

test('B-092: preparing stages localize in Korean and English, and normal reasons stay intact', {skip}, async t => {
  const cases = [
    {lang: 'ko' as const, text: (step: number) => `컨테이너에 넣을 프로그램을 받는 중입니다. 처음 한 번만 하며, 인터넷 속도에 따라 10분 넘게 걸릴 수 있습니다. (${step}/3)`, noKorean: false},
    {lang: 'en' as const, text: (step: number) => `Downloading programs for the container. This only happens the first time and can take over 10 minutes depending on your internet speed. (${step}/3)`, noKorean: true},
  ];
  for (const {lang, text, noKorean} of cases) {
    const {fake, page, go} = await open(t, 'working', {lang, preparing: 1});
    await go(run('run'));
    const taskCard = box(page, 'api 작업');
    await taskCard.waitFor();
    await taskCard.getByRole('button', {name: /web-1/}).click();
    const panel = page.locator('.rn-panel'), banner = page.locator('.rn-banners .rn-banner');

    for (const step of [1, 2, 3] as const) {
      if (step > 1) fake.setPreparing(step);
      const wanted = text(step);
      const cardNote = taskCard.locator('.note');
      await cardNote.filter({hasText: wanted}).waitFor();
      assert.equal(await cardNote.getAttribute('title'), wanted);
      const panelNote = panel.locator('.rn-card .note');
      await panelNote.filter({hasText: wanted}).waitFor();
      await banner.filter({hasText: wanted}).waitFor();
      if (noKorean) {
        assert.equal(/[가-힣]/u.test((await cardNote.textContent()) ?? ''), false);
        assert.equal(/[가-힣]/u.test((await panelNote.textContent()) ?? ''), false);
        assert.equal(/[가-힣]/u.test((await banner.textContent()) ?? ''), false);
      }
    }

    // Another task without preparing keeps showing its normal reason.
    await box(page, 'audit 작업').locator('.note').filter({hasText: '감사가 잠시 멈췄습니다.'}).waitFor();

    // Once preparing ends, a normal reason is shown in the same place instead.
    const fallbackReason = '일반 안내 문구입니다.';
    fake.setPreparing(null, fallbackReason);
    await taskCard.locator('.note').filter({hasText: fallbackReason}).waitFor();
    await panel.locator('.rn-card .note').filter({hasText: fallbackReason}).waitFor();
    await banner.waitFor({state: 'detached'});
  }
});

test('run order input grows with text, scrolls internally only past window height, and resets on clear and send', {skip}, async t => {
  const {page, go} = await open(t, 'working', {height: 800});
  await go(run('run'));
  await box(page, 'web').waitFor();
  await box(page, 'api 작업').getByRole('button', {name: /web-1/}).click();
  const panel = page.locator('.rn-panel');
  const input = panel.getByRole('combobox', {name: '지시'});
  await input.waitFor();

  const measure = (scope: string) => page.evaluate(sel => {
    const el = document.querySelector<HTMLTextAreaElement>(`${sel} textarea`)!;
    const main = document.querySelector<HTMLElement>('main')!.getBoundingClientRect();
    const container = el.closest<HTMLElement>('.rn-panel');
    const maxCap = container ? parseFloat(getComputedStyle(container).maxHeight) : NaN;
    const cap = Number.isFinite(maxCap) ? Math.min(main.height, maxCap) : main.height;
    return {
      height: el.getBoundingClientRect().height,
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      overflowY: getComputedStyle(el).overflowY,
      cap,
    };
  }, scope);

  const initial = await measure('.rn-panel');
  const medium = Array.from({length: 10}, (_, i) => `지시 줄 ${i + 1}`).join('\n');
  await input.fill(medium);
  const expanded = await measure('.rn-panel');
  assert.ok(expanded.height > initial.height + 80, `grows with 10 lines (${expanded.height} vs ${initial.height})`);
  assert.ok(expanded.scrollHeight <= expanded.clientHeight + 1, `shows all text without internal scroll (${expanded.scrollHeight}/${expanded.clientHeight})`);

  const huge = Array.from({length: 60}, (_, i) => `아주 긴 지시 줄 ${i + 1}`).join('\n');
  await input.fill(huge);
  const capped = await measure('.rn-panel');
  assert.ok(capped.height > expanded.height, `grows further up to window cap (${capped.height} vs ${expanded.height})`);
  assert.ok(capped.height < capped.cap, `stays inside panel/window cap (${capped.height} vs ${capped.cap})`);
  assert.ok(capped.scrollHeight > capped.clientHeight + 10, `scrolls internally past window height (${capped.scrollHeight}/${capped.clientHeight})`);
  assert.equal(capped.overflowY, 'auto');

  await input.fill('');
  const cleared = await measure('.rn-panel');
  assert.ok(Math.abs(cleared.height - initial.height) <= 1.5, `resets height on clear (${cleared.height} vs ${initial.height})`);
  assert.ok(cleared.scrollHeight <= cleared.clientHeight + 1, `no scroll after clear (${cleared.scrollHeight}/${cleared.clientHeight})`);

  await input.fill(medium);
  assert.ok((await measure('.rn-panel')).height > initial.height + 80);
  await panel.getByRole('button', {name: '보내기'}).click();
  await panel.getByText('지시를 보냈습니다.').waitFor();
  assert.equal(await input.inputValue(), '');
  const sent = await measure('.rn-panel');
  assert.ok(Math.abs(sent.height - initial.height) <= 1.5, `resets height on send (${sent.height} vs ${initial.height})`);

  // Top coordinator order box in .rn-detail behaves the same way.
  await node(page, '코디네이터').click();
  const topInput = page.locator('.rn-detail').getByRole('combobox', {name: '지시'});
  await topInput.waitFor();
  const topInitial = await measure('.rn-detail');
  await topInput.fill(medium);
  const topExpanded = await measure('.rn-detail');
  assert.ok(topExpanded.height > topInitial.height + 80, `top order box grows (${topExpanded.height} vs ${topInitial.height})`);
  assert.ok(topExpanded.scrollHeight <= topExpanded.clientHeight + 1, `top order box shows all text (${topExpanded.scrollHeight}/${topExpanded.clientHeight})`);
  await topInput.fill('');
  const topCleared = await measure('.rn-detail');
  assert.ok(Math.abs(topCleared.height - topInitial.height) <= 1.5, `top order box resets (${topCleared.height} vs ${topInitial.height})`);
});
