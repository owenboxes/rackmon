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
import {agentRow, aiButton, offered, openTeam, save, saveButton, setAi, settings} from './fakes/team-screen.js';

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
  return {fake, api, page, go: (hash: string) => page.goto(fake.url + '/' + hash)};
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
const shown = (list: {text: string}[]) => list.map(o => o.text);
const build = `#build/${FAKE_PROJECT}`;

test('D-037: without installed extra agents, first view shows only the three usual agents and no extra notices', {skip}, async t => {
  const {page, go} = await open(t, 'working', {agents: []});
  await go(build);
  await openTeam(page, 'docs');
  assert.deepEqual(shown(await offered(page, 'docs-1 AI', 'agent')), ['Claude', 'Codex', 'Antigravity']);
  assert.equal(await page.locator('[data-screen=team]').getByText(/OpenCode|Copilot/).count(), 0);
});

test('choosing OpenCode and Copilot in containerless teams, excluded spots explain why, and container switch blocks silent save', {skip}, async t => {
  const {api, page, go} = await open(t, 'working', {agents: BOTH_AGENTS});
  // Give docs a coordinator + worker + advisor so all four excluded spots are in one setup.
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
  await page.locator('.fl-map').waitFor();

  // 1. Excluded spots list installed OpenCode/Copilot as disabled choices with a short reason, and show no always-visible "can't" lines.
  /** The extra agents come into every list at once, when the agent list has arrived. */
  const agents = async (label: string) => {
    let list = await offered(page, label, 'agent');
    for (let i = 0; i < 50 && !list.some(o => o.text.startsWith('Copilot')); i++) list = await offered(page, label, 'agent');
    return list;
  };
  const excluded = async (label: string, usual: string[], reason: string) => {
    const list = await agents(label);
    assert.deepEqual(shown(list), [...usual, `OpenCode (${reason})`, `Copilot (${reason})`], label);
    assert.deepEqual(list.slice(usual.length).map(o => o.disabled), [true, true], label);
  };
  const usual = ['Claude', 'Codex', 'Antigravity'];
  await page.locator('.fl-map').getByRole('button', {name: '코디네이터 설정', exact: true}).click();
  await excluded('최상위 코디네이터 AI', ['Claude', 'Antigravity'], '컨테이너 없는 작업자만');
  assert.equal(await settings(page).getByText(/컨테이너 없는 팀의 작업자로만/).count(), 0);
  await openTeam(page, 'web');
  await excluded('web-1 AI', ['Claude','Codex','Antigravity (Antigravity는 컨테이너 없는 팀에서만 쓸 수 있습니다.)'], '컨테이너를 끄면 사용');
  assert.ok((await agents('web-1 AI')).find(o=>o.text.startsWith('Antigravity'))!.disabled);
  assert.equal(await settings(page).getByText(/컨테이너를 끈 팀에서만/).count(), 0);
  await openTeam(page, '개발(호스트)');
  await excluded('docs-lead AI', usual, '코디네이터 불가');
  assert.equal(await settings(page).getByText(/코디네이터는.*쓸 수 없습니다/).count(), 0);
  await excluded('docs-adv AI', usual, '조언자 불가');
  assert.equal(await settings(page).getByText(/조언자는.*쓸 수 없습니다/).count(), 0);

  // 2. Eligible containerless worker offers the three usual agents first, then installed OpenCode and Copilot under them.
  assert.deepEqual(shown(await agents('docs-1 AI')), [...usual, 'OpenCode', 'Copilot']);

  // Pick OpenCode: lists only installed Ollama models with tools: true, showing fit next to each name.
  await setAi(page, 'docs-1 AI', {agent: 'opencode'});
  const worker1 = agentRow(page, 'docs-1');
  // Names carry their fit only once the model list has arrived.
  await worker1.locator('.ai-setting-summary').filter({hasText: /\((잘 맞음|조금 느림)\)/}).waitFor();
  const modelOpts = shown(await offered(page, 'docs-1 AI', 'model'));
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

  // Coding team warning (non-blocking) stays visible in the row when picking granite4.2:3b (failedMostCoding).
  await setAi(page, 'docs-1 AI', {model: 'granite4.2:3b'});
  await worker1.locator('[data-coding-warn]').getByText(/코딩 팀에는 권하지 않습니다/).waitFor();
  assert.ok(await saveButton(page).isEnabled(), 'coding warning must warn, not block');

  // Pick Copilot on worker2: no model to choose, version/verdict/cost-unknown/limits inside 세부 설정.
  await setAi(page, 'docs-2 AI', {agent: 'copilot'});
  const worker2 = agentRow(page, 'docs-2');
  assert.deepEqual(shown(await offered(page, 'docs-2 AI', 'model')), ['Copilot 자체 설정'], 'Copilot has no model choice');
  await worker2.getByText(/Copilot 자체 설정/).waitFor();
  assert.equal(await worker2.getByText(/조건부 지원/).count(), 0);
  assert.equal(await worker2.getByText(/비용은 알 수 없습니다/).count(), 0);
  assert.equal(await worker2.getByText(/적용 안 됨/).count(), 0);
  const coordSw2 = worker2.getByRole('switch', {name: '코디네이터로 지정'});
  assert.ok(await coordSw2.isDisabled());
  assert.match(await coordSw2.getAttribute('title') ?? '', /Copilot.*코디네이터/);
  assert.match(await coordSw2.getAttribute('aria-description') ?? '', /Copilot.*코디네이터/);

  // Limits, under "자세히": one line per limit plus one short line "일부 적용 안 됨".
  await settings(page).getByRole('button', {name: '자세히', exact: true}).click();
  assert.deepEqual(await settings(page).locator('.tm-limits span').allTextContents(), ['비용 $5', '토큰 50000', '일부 적용 안 됨']);

  // Command execution note is shown ONCE in normal muted colour (not orange .note).
  const cmdNote = page.locator('[data-screen=team] [data-no-commands-note]');
  assert.equal(await cmdNote.count(), 1);
  assert.equal(await cmdNote.evaluate(el => el.classList.contains('note')), false, 'command note is muted, not orange');
  await cmdNote.getByText(/명령을.*실행할 수 없.*검사/).waitFor();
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
  await save(page);
  const stored = (await api.call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}})).org!.tenants[0]!.teams[1]!;
  assert.deepEqual(stored.members.slice(0, 2).map(m => [m.agent, m.model]), [['opencode', 'granite4.2:3b'], ['copilot', undefined]]);

  // Switching container ON must not save silently: says which members have to change.
  const container = settings(page).getByRole('switch', {name: '컨테이너에서 실행'});
  await container.check();
  assert.ok(await saveButton(page).isDisabled(), 'Save disabled when container is turned on with OpenCode/Copilot');
  await settings(page).getByRole('alert').filter({hasText: /docs-1.*docs-2/}).first().waitFor();
  await shot(page, '02-team-container-blocked-ko-dark-1280');

  // Switching container back OFF asks confirmation, then clears the error.
  await container.click();
  await page.getByRole('dialog').getByRole('button', {name: '컨테이너 끄기'}).click();
  assert.ok(await saveButton(page).isEnabled());

  // Changing the team to docs-only (non-coding) removes the coding warning.
  await settings(page).getByRole('textbox', {name: '팀 이름'}).fill('조사 팀');
  await settings(page).getByRole('button', {name: '담당 폴더 편집'}).click();
  await settings(page).getByRole('textbox', {name: '담당 폴더'}).fill('docs');
  assert.equal(await agentRow(page, 'docs-1').locator('[data-coding-warn]').count(), 0);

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
  await openTeam(page, 'docs');
  const row = agentRow(page, 'docs-1');
  // Said in the row itself once the model list has arrived.
  await row.getByText('받지 않은 모델입니다.', {exact: false}).waitFor();
  assert.match(await aiButton(page, 'docs-1 AI').innerText(), /removed-model:7b/);
  const removed = (await offered(page, 'docs-1 AI', 'model')).find(o => o.text.startsWith('removed-model:7b'))!;
  assert.deepEqual(removed, {text: 'removed-model:7b (받지 않은 모델)', disabled: true, pressed: true});

  // Switch to an installed model -> removed model disappears and cannot be picked again.
  await setAi(page, 'docs-1 AI', {model: 'ornith-1.5:9b'});
  assert.ok(!(await offered(page, 'docs-1 AI', 'model')).some(o => o.text.startsWith('removed-model:7b')));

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
  await openTeam(page, 'docs');
  // With no installed tools:true model, link to 모델 screen is shown and navigates to #models.
  const modelsLink = row.getByRole('button', {name: '모델 화면으로'});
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
  for (const [lang, theme, width] of [['ko', 'light', 1400], ['en', 'light', 1200], ['en', 'dark', 780], ['ko', 'dark', 420], ['en', 'light', 420]] as const) {
    const {api, page, go} = await open(t, 'working', {lang, theme, width, agents: BOTH_AGENTS});
    const view = await api.call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}});
    const org = view.org as AppOrg;
    const name = lang === 'ko' ? '로컬 개발 팀' : 'Local dev team';
    org.tenants[0]!.teams[1] = {
      id: 'team:dev2', name, owns: ['src'], container: false,
      limits: {usdPerTask: 5, tokensPerTask: 50000},
      members: [
        {id: 'role:dev2-1', kind: 'worker', agent: 'opencode', model: 'granite4.2:3b'},
        {id: 'role:dev2-2', kind: 'worker', agent: 'copilot'},
      ],
    };
    await api.call('PUT /api/projects/:id/org', {params: {id: FAKE_PROJECT}, request: {org, revision: view.revision}});
    await go(build);
    await openTeam(page, name, lang);
    // Check the filled screen: the coding warning needs the model list.
    await agentRow(page, 'dev2-1').locator('[data-coding-warn]').waitFor();
    await settings(page).getByRole('button', {name: lang === 'ko' ? '자세히' : 'More', exact: true}).click();
    assert.ok(await fits(page), `${lang} ${theme} ${width}`);
    assert.ok(await settings(page).evaluate(e => e.scrollWidth <= e.clientWidth + 1), `${lang} ${theme} ${width} settings`);
    if (lang === 'en') {
      const text = (await page.locator('[data-screen=team]').innerText()).replaceAll('쇼핑몰', 'Shop');
      assert.equal(/[가-힣]/u.test(text), false, `Korean text leaked in English: ${text}`);
    }
    await shot(page, `04-team-${lang}-${theme}-${width}`);
  }
});
