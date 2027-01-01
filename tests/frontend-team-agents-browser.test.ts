// Browser tests for choosing OpenCode / Copilot in teams, limits, coding warnings, waiting reasons, and responsive layouts.
// Set AW_X3_SHOTS=<folder> to save screenshots for visual inspection.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import type {AgentInfo, AppOrg, GoalView} from '../shared/app-api.js';
import type {ModelsView} from '../shared/models.js';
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
  dist = await mkdtemp(join(tmpdir(), 'aw-x3-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

const BOTH_AGENTS: AgentInfo[] = [
  {id: 'opencode', name: 'OpenCode', installed: true, version: '2.7.0', verdict: 'ok', models: 'local',
    note: {ko: '로컬 모델 전환을 확인한 뒤 실행합니다.', en: 'Runs only after the local model selection is confirmed.'}},
  {id: 'copilot', name: 'Copilot', installed: true, version: '1.0.126', verdict: 'partial', models: 'own',
    note: {ko: '직접 파일을 쓰므로 합치기 전 확인이 필요합니다. 비용은 알 수 없습니다.', en: 'Writes directly; changes require review before merging. Cost is unknown.'}},
];

/** With saved teams the builder opens on the Flow tab; what is tested here is on the Team tab. */
const teamTab = (page: Page) => page.getByRole('tab', {name: /^(팀|Team)$/}).click();
async function visit(page: Page, url: string) {
  await page.goto(url);
  if (url.includes('#build/')) await teamTab(page);
}

async function open(t: TestContext, scenario: Scenario,
  {lang = 'ko', theme = 'dark' as 'dark' | 'light', width = 1280, height = 900, layout = 'rack' as 'rack' | 'graph', agents}: {
    lang?: 'ko' | 'en'; theme?: 'dark' | 'light'; width?: number; height?: number; layout?: 'rack' | 'graph'; agents?: AgentInfo[];
  } = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, agents});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, locale: lang === 'ko' ? 'ko-KR' : 'en-US'});
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  await context.addInitScript(({l, v}) => {
    localStorage.setItem('agent-world.lang', l);
    localStorage.setItem('agent-world.team-view', v);
  }, {l: lang, v: layout});
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  t.after(() => assert.deepEqual(errors, []));
  const api = createClient({base: fake.url, headers: {origin: fake.url}});
  return {fake, api, page, go: (hash: string) => visit(page, fake.url + '/' + hash)};
}

async function shot(page: Page, name: string) {
  const folder = process.env.AW_X3_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  const size = page.viewportSize()!;
  const height = await page.locator('.main').evaluate(e => e.scrollHeight).catch(() => size.height);
  const targetH = Math.min(Math.max(size.height, height + 60), 2600);
  if (targetH > size.height) await page.setViewportSize({width: size.width, height: targetH});
  await page.screenshot({path: join(folder, name + '.png')});
  if (targetH > size.height) await page.setViewportSize(size);
}

const fits = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll('.aw, .main, .side, [data-screen]')].every(e => e.scrollWidth <= e.clientWidth + 1));
const box = (page: Page, name: string) => page.getByRole('group', {name, exact: true});
const build = `#build/${FAKE_PROJECT}`;

test('D-037: without installed extra agents, first view shows only the three usual agents and no extra notices', {skip}, async t => {
  const {page, go} = await open(t, 'working', {agents: []});
  await go(build);
  await box(page, 'docs').waitFor();
  assert.deepEqual(await box(page, 'docs-1').getByRole('combobox', {name: 'docs-1 AI'}).locator('option').allTextContents(),
    ['Claude', 'Codex', 'Antigravity']);
  assert.equal(await page.locator('[data-screen=team]').getByText(/OpenCode|Copilot/).count(), 0);
});

test('choosing OpenCode and Copilot in containerless teams, excluded spots explain why, and container switch blocks silent save', {skip}, async t => {
  const {api, page, go} = await open(t, 'working', {agents: BOTH_AGENTS});
  // Give docs a coordinator + worker + advisor so all four excluded spots are visible on one screen.
  const view = await api.call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}});
  const org = view.org as AppOrg;
  org.tenants[0]!.teams[1] = {
    id: 'team:docs', name: '개발(호스트)', owns: ['src'], container: false,
    limits: {usdPerTask: 5, tokensPerTask: 50000},
    coordinator: {id: 'role:docs-lead', kind: 'team-coordinator', agent: 'claude'},
    members: [
      {id: 'role:docs-1', kind: 'worker', agent: 'claude'},
      {id: 'role:docs-2', kind: 'worker', agent: 'claude'},
      {id: 'role:docs-adv', kind: 'advisor', agent: 'claude'},
    ],
  };
  await api.call('PUT /api/projects/:id/org', {params: {id: FAKE_PROJECT}, request: {org, revision: view.revision}});

  await go(build);
  await box(page, '개발(호스트)').waitFor();

  // 1. Excluded spots list installed OpenCode/Copilot as disabled options with a short reason, and show no always-visible "can't" lines.
  const topOpts = page.getByLabel('최상위 코디네이터 AI').locator('option');
  // The extra agents appear in every list at once, when the agent list has arrived. An option is never "visible".
  await topOpts.filter({hasText: 'Copilot'}).waitFor({state: 'attached'});
  assert.deepEqual(await topOpts.allTextContents(), [
    'Claude', 'Antigravity', 'OpenCode (컨테이너 없는 작업자만)', 'Copilot (컨테이너 없는 작업자만)',
  ]);
  assert.ok(await topOpts.nth(2).isDisabled());
  assert.ok(await topOpts.nth(3).isDisabled());
  assert.equal(await page.locator('.tm-topnode').getByText(/컨테이너 없는 팀의 작업자로만/).count(), 0);

  const webOpts = box(page, 'web-1').getByRole('combobox', {name: 'web-1 AI'}).locator('option');
  assert.deepEqual(await webOpts.allTextContents(), [
    'Claude', 'Codex', 'Antigravity', 'OpenCode (컨테이너를 끄면 사용)', 'Copilot (컨테이너를 끄면 사용)',
  ]);
  assert.ok(await webOpts.nth(3).isDisabled());
  assert.ok(await webOpts.nth(4).isDisabled());
  assert.equal(await box(page, 'web').getByText(/컨테이너를 끈 팀에서만/).count(), 0);

  const coordOpts = box(page, 'docs-lead').getByRole('combobox', {name: 'docs-lead AI'}).locator('option');
  assert.deepEqual(await coordOpts.allTextContents(), [
    'Claude', 'Codex', 'Antigravity', 'OpenCode (코디네이터 불가)', 'Copilot (코디네이터 불가)',
  ]);
  assert.ok(await coordOpts.nth(3).isDisabled());
  assert.equal(await box(page, 'docs-lead').getByText(/코디네이터는.*쓸 수 없습니다/).count(), 0);

  const advOpts = box(page, 'docs-adv').getByRole('combobox', {name: 'docs-adv AI'}).locator('option');
  assert.deepEqual(await advOpts.allTextContents(), [
    'Claude', 'Codex', 'Antigravity', 'OpenCode (조언자 불가)', 'Copilot (조언자 불가)',
  ]);
  assert.ok(await advOpts.nth(3).isDisabled());
  assert.equal(await box(page, 'docs-adv').getByText(/조언자는.*쓸 수 없습니다/).count(), 0);

  // 2. Eligible containerless worker offers the three usual agents first, then installed OpenCode and Copilot under them.
  const worker1 = box(page, 'docs-1');
  const ai1 = worker1.getByRole('combobox', {name: 'docs-1 AI'});
  assert.deepEqual(await ai1.locator('option').allTextContents(), ['Claude', 'Codex', 'Antigravity', 'OpenCode', 'Copilot']);

  // Pick OpenCode: lists only installed Ollama models with tools: true, showing fit next to each name.
  await ai1.selectOption('opencode');
  assert.equal(await worker1.locator('.tm-ai').textContent(), 'O');
  const model1 = worker1.getByRole('combobox', {name: 'docs-1 모델'});
  // Names carry their fit only once the model list has arrived.
  await model1.locator('option').filter({hasText: /granite4\.2:3b.*잘 맞음/}).waitFor({state: 'attached'});
  const modelOpts = await model1.locator('option').allTextContents();
  assert.ok(modelOpts.some(o => o.includes('ornith-1.5:9b') && /조금 느림|잘 맞음/.test(o)), modelOpts.join(', '));
  assert.ok(modelOpts.some(o => o.includes('granite4.2:3b') && /잘 맞음/.test(o)), modelOpts.join(', '));
  assert.ok(!modelOpts.some(o => o.includes('lmstudio')), 'excludes LM Studio');
  assert.ok(!modelOpts.some(o => o.includes('qwen3.5:9b')), 'excludes uninstalled model');
  // Coordinator switch is disabled with reason in title and aria-description (not an always-visible line).
  const coordSw1 = worker1.getByRole('switch', {name: '코디네이터로 지정'});
  assert.ok(await coordSw1.isDisabled());
  assert.match(await coordSw1.getAttribute('title') ?? '', /OpenCode.*코디네이터/);
  assert.match(await coordSw1.getAttribute('aria-description') ?? '', /OpenCode.*코디네이터/);
  assert.equal(await worker1.getByText(/OpenCode는 코디네이터가 될 수 없습니다/).count(), 0);
  // Version and limits stay hidden inside 세부 설정 until opened.
  assert.equal(await worker1.getByText(/v2\.7\.0/).count(), 0);
  assert.equal(await worker1.getByText(/0원/).count(), 0);

  // Coding team warning (non-blocking) stays visible on the card when picking granite4.2:3b (failedMostCoding).
  await model1.selectOption('granite4.2:3b');
  await worker1.locator('[data-coding-warn]').getByText(/코딩 팀에는 권하지 않습니다/).waitFor();
  const save = page.getByRole('button', {name: '이 팀으로 저장'});
  assert.ok(await save.isEnabled(), 'coding warning must warn, not block');

  // Pick Copilot on worker2: shows Co mark, no model select, version/verdict/cost-unknown/limits inside 세부 설정.
  const worker2 = box(page, 'docs-2');
  await worker2.getByRole('combobox', {name: 'docs-2 AI'}).selectOption('copilot');
  assert.equal(await worker2.locator('.tm-ai').textContent(), 'Co');
  assert.equal(await worker2.getByRole('combobox', {name: 'docs-2 모델'}).count(), 0, 'Copilot has no model choice');
  await worker2.getByText(/Copilot 자체 설정/).waitFor();
  assert.equal(await worker2.getByText(/조건부 지원/).count(), 0);
  assert.equal(await worker2.getByText(/비용은 알 수 없습니다/).count(), 0);
  assert.equal(await worker2.getByText(/적용 안 됨/).count(), 0);
  const coordSw2 = worker2.getByRole('switch', {name: '코디네이터로 지정'});
  assert.ok(await coordSw2.isDisabled());
  assert.match(await coordSw2.getAttribute('title') ?? '', /Copilot.*코디네이터/);
  assert.match(await coordSw2.getAttribute('aria-description') ?? '', /Copilot.*코디네이터/);

  // Limit column: one line per limit plus one short line "일부 적용 안 됨".
  const limitsCol = box(page, '개발(호스트)').locator('.tm-limits');
  assert.deepEqual(await limitsCol.locator('span').allTextContents(), ['비용 $5', '토큰 50000', '일부 적용 안 됨']);

  // Command execution note is shown ONCE in normal muted colour (not orange .note).
  const cmdNote = page.locator('[data-screen=team] [data-no-commands-note]');
  assert.equal(await cmdNote.count(), 1);
  assert.equal(await cmdNote.evaluate(el => el.classList.contains('note')), false, 'command note is muted, not orange');
  await cmdNote.getByText(/명령을.*실행할 수 없.*검사/).waitFor();

  // Verify Co mark fits cleanly inside the 22px badge without clipping.
  const coFit = await worker2.locator('.tm-ai').evaluate(el => el.scrollWidth <= el.clientWidth + 1);
  assert.ok(coFit, 'Co fits inside .tm-ai');
  await shot(page, '01-team-opencode-copilot-ko-dark-1280');

  // Opening 세부 설정 on OpenCode and Copilot reveals version, partial support, unknown cost, and limit details.
  await worker1.getByRole('button', {name: '세부 설정'}).click();
  await worker1.getByText(/v2\.7\.0/).waitFor();
  await worker1.getByText(/0원/).waitFor();
  await worker1.getByText(/적용 안 됨/).waitFor();
  await worker2.getByRole('button', {name: '세부 설정'}).click();
  await worker2.getByText(/v1\.0\.126.*조건부 지원/).waitFor();
  await worker2.getByText(/비용은 알 수 없습니다/).waitFor();
  await worker2.getByText(/적용 안 됨/).waitFor();
  await shot(page, '01b-team-details-open-ko-dark-1280');

  // Save works cleanly and persists both OpenCode and Copilot.
  await save.click();
  await page.locator('[data-screen=team]').getByText('팀을 저장했습니다.').waitFor();

  // Switching container ON must not save silently: says which members have to change.
  await box(page, '개발(호스트)').getByRole('switch', {name: '컨테이너에서 실행'}).check();
  assert.ok(await save.isDisabled(), 'Save disabled when container is turned on with OpenCode/Copilot');
  await box(page, '개발(호스트)').getByRole('alert').filter({hasText: /docs-1.*docs-2/}).first().waitFor();
  await shot(page, '02-team-container-blocked-ko-dark-1280');

  // Switching container back OFF asks confirmation, then clears the error.
  await box(page, '개발(호스트)').getByRole('switch', {name: '컨테이너에서 실행'}).click();
  await page.getByRole('dialog').getByRole('button', {name: '컨테이너 끄기'}).click();
  assert.ok(await save.isEnabled());

  // Changing the team to docs-only (non-coding) removes the coding warning.
  await box(page, '개발(호스트)').getByRole('textbox', {name: '팀 이름'}).fill('조사 팀');
  await box(page, '조사 팀').getByRole('button', {name: '담당 폴더 편집'}).click();
  await box(page, '조사 팀').getByRole('textbox', {name: '담당 폴더'}).fill('docs');
  assert.equal(await box(page, 'docs-1').locator('[data-coding-warn]').count(), 0);

  // Check Project screen sidebar limits shows OpenCode/Copilot limit notes too.
  await go(`#project/${FAKE_PROJECT}`);
  await page.locator('[data-screen=project]').waitFor();
  const aside = page.locator('aside');
  await aside.locator('[data-setting=limits] button').click();
  await aside.locator('[data-setting=limits]').getByText(/OpenCode.*0원.*적용 안 됨/).waitFor();
  await aside.locator('[data-setting=limits]').getByText(/Copilot.*적용 안 됨/).waitFor();
  await shot(page, '03-project-limits-ko-dark-1280');
});

test('OpenCode: missing saved model stays visible as 받지 않은 모델 and cannot be picked anew; empty installed links to 모델 screen', {skip}, async t => {
  const {api, page, go} = await open(t, 'working', {agents: BOTH_AGENTS});
  const view = await api.call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}});
  const org = view.org as AppOrg;
  org.tenants[0]!.teams[1]!.members = [{id: 'role:docs-1', kind: 'worker', agent: 'opencode', model: 'removed-model:7b'}];
  await api.call('PUT /api/projects/:id/org', {params: {id: FAKE_PROJECT}, request: {org, revision: view.revision}});

  await go(build);
  const card = box(page, 'docs-1');
  await card.waitFor();
  const modelSelect = card.getByRole('combobox', {name: 'docs-1 모델'});
  assert.equal(await modelSelect.inputValue(), 'removed-model:7b');
  const removedOpt = modelSelect.locator('option[value="removed-model:7b"]');
  await removedOpt.filter({hasText: /받지 않은 모델/}).waitFor({state: 'attached'});
  assert.match(await removedOpt.textContent() ?? '', /받지 않은 모델/);
  assert.ok(await removedOpt.isDisabled(), 'removed saved model cannot be picked anew');

  // Switch to an installed model -> removed model disappears and cannot be picked again.
  await modelSelect.selectOption('ornith-1.5:9b');
  assert.equal(await modelSelect.locator('option[value="removed-model:7b"]').count(), 0);

  // Now simulate NO installed local models (or only tools: false models): shows link to 모델 screen.
  await page.route('**/api/models', async route => {
    const res = await route.fetch(), data = await res.json() as ModelsView;
    for (const m of data.models) {
      if (m.id === 'granite4.2:3b') m.installed = {bytes: 2e9, vision: false, tools: false, context: 32768};
      else m.installed = null;
    }
    await route.fulfill({response: res, json: data});
  });
  await page.reload();
  await teamTab(page);
  await card.waitFor();
  // With no installed tools:true model, link to 모델 screen is shown and navigates to #models.
  const modelsLink = card.getByRole('button', {name: /모델/});
  await modelsLink.waitFor();
  await modelsLink.click();
  await page.waitForURL(/#models$/);
  await page.locator('[data-screen=models]').waitFor();
});

test('server waiting reasons are shown as they are on project and run screens', {skip}, async t => {
  const {page, go} = await open(t, 'working', {agents: BOTH_AGENTS});
  const serverReason = '다른 로컬 모델 작업이 끝나기를 기다립니다.';
  await page.route('**/api/projects/*/goals', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch(), data = await res.json() as {goals: GoalView[]};
    data.goals[0]!.tasks[0]!.reason = serverReason;
    await route.fulfill({response: res, json: data});
  });
  await page.route('**/api/projects/*/goals/*', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch(), data = await res.json() as GoalView;
    data.tasks[0]!.reason = serverReason;
    await route.fulfill({response: res, json: data});
  });

  await go(`#project/${FAKE_PROJECT}`);
  await page.locator('[data-screen=project]').getByText(serverReason).waitFor();
  await go(`#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-run')}`);
  await page.locator('[data-screen=run]').getByText(serverReason).first().waitFor();
});

test('run screen rack shows Co for Copilot and O for OpenCode and two letters fit inside .tm-ai', {skip}, async t => {
  const {page, go} = await open(t, 'working', {layout: 'rack', agents: BOTH_AGENTS});
  await page.route('**/api/projects/*/goals/*', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch(), data = await res.json() as GoalView;
    data.tasks[0]!.agents = [
      {role: 'role:oc', cli: 'opencode', model: 'ornith-1.5:9b', status: 'working', doing: '편집 중'},
      {role: 'role:cp', cli: 'copilot', model: 'cli', status: 'idle', doing: null},
    ];
    await route.fulfill({response: res, json: data});
  });
  await go(`#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-run')}`);
  await page.locator('[data-screen=run] .rn-node .tm-ai').first().waitFor();
  const marks = await page.locator('[data-screen=run] .rn-task').first().locator('.rn-node .tm-ai').evaluateAll(els =>
    els.map(e => ({text: e.textContent, fits: e.scrollWidth <= e.clientWidth + 1})));
  assert.deepEqual(marks, [{text: 'O', fits: true}, {text: 'Co', fits: true}]);
  await shot(page, '05-run-rack-marks-ko-dark-1280');
});

test('both languages, both themes, widths 420px to 1400px fit without overflow', {skip}, async t => {
  for (const [lang, theme, width, layout] of [
    ['ko', 'light', 1400, 'rack'],
    ['en', 'light', 1200, 'rack'],
    ['en', 'dark', 780, 'graph'],
    ['ko', 'dark', 420, 'rack'],
    ['en', 'light', 420, 'rack'],
  ] as const) {
    const {api, page, go} = await open(t, 'working', {lang, theme, width, layout, agents: BOTH_AGENTS});
    const view = await api.call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}});
    const org = view.org as AppOrg;
    org.tenants[0]!.teams[1] = {
      id: 'team:dev2', name: lang === 'ko' ? '로컬 개발 팀' : 'Local dev team', owns: ['src'], container: false,
      limits: {usdPerTask: 5, tokensPerTask: 50000},
      members: [
        {id: 'role:dev2-1', kind: 'worker', agent: 'opencode', model: 'granite4.2:3b'},
        {id: 'role:dev2-2', kind: 'worker', agent: 'copilot'},
      ],
    };
    await api.call('PUT /api/projects/:id/org', {params: {id: FAKE_PROJECT}, request: {org, revision: view.revision}});
    await go(build);
    await box(page, lang === 'ko' ? '로컬 개발 팀' : 'Local dev team').waitFor();
    // Check the filled screen: the coding warning needs the model list, the Copilot option the agent list.
    await box(page, 'dev2-1').locator('[data-coding-warn]').waitFor();
    await box(page, 'dev2-1').locator('option[value="copilot"]').waitFor({state: 'attached'});
    assert.ok(await fits(page), `${lang} ${theme} ${width} ${layout}`);
    if (lang === 'en') {
      const text = (await page.locator('[data-screen=team]').innerText()).replaceAll('쇼핑몰', 'Shop');
      assert.equal(/[가-힣]/u.test(text), false, `Korean text leaked in English: ${text}`);
    }
    await shot(page, `04-team-${lang}-${theme}-${width}-${layout}`);
  }
});
