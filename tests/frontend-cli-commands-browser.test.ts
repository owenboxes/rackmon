// F52: Claude CLI commands in the Work order box, right panel, and order history (Edge against fake server).
// AW_F52_SHOTS=<folder> saves the 4 verification screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import type {CliCommand, CliCommandInfo, GoalView, OrderView} from '../shared/app-api.js';
import {FAKE_PROJECT, startFakeApi, type CliOrderBehavior} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-f52-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

const LONG_CUSTOM_ABOUT = 'Deploy the current workspace build to the staging environment and run all smoke checks across services';
const SAMPLE_COMMANDS: CliCommandInfo[] = [
  {name: 'context', about: 'Show current context usage', hint: '', kind: 'builtin'},
  {name: 'compact', about: 'Compact conversation history', hint: '[instructions]', kind: 'builtin'},
  {name: 'code-review', about: 'Review changed code', hint: '[focus]', kind: 'builtin'},
  {name: 'deploy', about: LONG_CUSTOM_ABOUT, hint: '<env>', kind: 'custom'},
  {name: 'help', about: 'Colliding CLI help', hint: '', kind: 'builtin'},
  {name: 'team', about: 'Colliding CLI team', hint: '', kind: 'custom'},
];

const CONTEXT_TABLE = [
  '## Context Usage',
  '',
  '**Model:** claude-sonnet-4-6',
  '',
  '| Category | Tokens | Percentage |',
  '| --- | ---: | ---: |',
  '| System prompt | 3.2k | 1.6% |',
  '| System tools | 12.4k | 6.2% |',
  '| Messages | 20.5k | 10.2% |',
  '| Free space | 163.9k | 82.0% |',
  '',
  '<img src=x onerror="window.__f52_xss=1">',
].join('\n');

const runHash = (goal = 'run') => `#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-' + goal)}`;

type Setup = {
  lang?: 'ko' | 'en';
  theme?: 'dark' | 'light';
  width?: number;
  height?: number;
  cliCommands?: CliCommandInfo[] | ((task: GoalView['tasks'][number]) => CliCommandInfo[] | {error: string});
  cliOrder?: (order: {role: string; text: string; command: CliCommand; task: GoalView['tasks'][number] | undefined; goal: GoalView}) => CliOrderBehavior;
  editGoal?: (goal: GoalView) => void;
};

async function openRun(t: TestContext, {lang = 'ko', theme = 'dark', width = 1700, height = 960, cliCommands, cliOrder, editGoal}: Setup = {}) {
  const fake = await startFakeApi({scenario: 'working', staticRoot: dist, cliCommands, cliOrder});
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, locale: lang === 'ko' ? 'ko-KR' : 'en-US'});
  // The page asks again on its own, so its requests end before the server they go to.
  t.after(async () => {
    await Promise.all(context.pages().map(page => page.unrouteAll({behavior: 'ignoreErrors'})));
    await context.close();
    await fake.close();
  });
  context.setDefaultTimeout(15_000);
  await context.addInitScript(value => {
    if (sessionStorage.getItem('started')) return;
    sessionStorage.setItem('started', '1');
    localStorage.setItem('agent-world.lang', value);
  }, lang);
  const page = await context.newPage(), errors: string[] = [];
  const postedOrders: unknown[] = [];
  const commandFetches: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname.endsWith('/commands')) commandFetches.push(url.pathname);
    if (request.method() === 'POST' && url.pathname.endsWith('/orders')) {
      try {postedOrders.push(JSON.parse(request.postData() ?? 'null'));} catch {postedOrders.push(request.postData());}
    }
  });
  t.after(() => assert.deepEqual(errors, []));

  // Make the host Claude task (docs / task:guide) running by default unless editGoal overrides it.
  await page.route('**/api/projects/*/goals/*', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const goal = await response.json() as GoalView;
    const guide = goal.tasks.find(x => x.id === 'task:guide');
    if (guide) {
      guide.status = 'running';
      guide.startedAt = '2026-01-05T09:00:00.000Z';
      for (const a of guide.agents) {a.status = 'working'; a.doing = '문서를 정리하고 있습니다.';}
    }
    editGoal?.(goal);
    await route.fulfill({response, json: goal});
  });

  await page.goto(fake.url + '/' + runHash('run'));
  await page.locator('.rn-graph').waitFor();
  return {fake, page, postedOrders, commandFetches};
}

async function shot(page: Page, name: string) {
  const folder = process.env.AW_F52_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({path: join(folder, name + '.png'), animations: 'disabled'});
}

const menu = (page: Page) => page.getByRole('listbox', {name: /명령어 목록|Command list/});
const menuNames = (page: Page) => menu(page).locator('[role=option] .cmd-name').allTextContents();
const cmdPanel = (page: Page) => page.getByRole('complementary', {name: /^(명령어|Commands)$/});
const panelNames = (page: Page) => cmdPanel(page).locator('button .cmd-name').allTextContents();
const cmdToggle = (page: Page) => page.getByRole('button', {name: /^(명령어|Commands)$/});
const orderBox = (page: Page) => page.locator('.rn-panel').getByRole('combobox', {name: /^(지시|Order)$/});

async function openDocsClaude(page: Page) {
  await page.locator('.fl-map').getByRole('button', {name: 'docs', exact: true}).click();
  await page.getByRole('group', {name: 'guide 작업', exact: true}).getByRole('button', {name: /docs-1/}).click();
  await orderBox(page).waitFor();
}

test('Claude host running worker loads Claude-only commands, drops collisions, supports B-087 chosung, and hides elsewhere', {skip}, async t => {
  const {page, commandFetches} = await openRun(t, {cliCommands: SAMPLE_COMMANDS});
  await openDocsClaude(page);

  await cmdPanel(page).getByRole('heading', {name: 'Claude 전용', exact: true}).waitFor();
  assert.deepEqual(await panelNames(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/팀', '/멈춤', '/context', '/compact', '/code-review', '/deploy']);
  await cmdPanel(page).getByText('AI가 지금 기억하는 양 보기').waitFor();
  await cmdPanel(page).getByText('대화를 요약해 기억 공간 늘리기').waitFor();
  await cmdPanel(page).getByText('바뀐 코드 검토하기. 사용량이 큽니다').waitFor();
  const deployAbout = cmdPanel(page).locator('button', {hasText: '/deploy'}).locator('.cmd-about');
  assert.equal(await deployAbout.getAttribute('title'), LONG_CUSTOM_ABOUT);
  await cmdPanel(page).locator('button', {hasText: '/deploy'}).getByText('<env>').waitFor();
  await shot(page, '01-claude-panel-open');

  // "/" menu shows Claude-only group, custom hint, title on long description, and keyboard/IME behavior.
  const box = orderBox(page);
  await box.fill('/');
  await menu(page).waitFor();
  await menu(page).locator('.cmd-menu-group', {hasText: 'Claude 전용'}).waitFor();
  assert.deepEqual(await menuNames(page), ['/사용량', '/모델받기', '/설정', '/도움말', '/팀', '/멈춤', '/context', '/compact', '/code-review', '/deploy']);
  assert.equal(await menu(page).locator('[role=option]', {hasText: '/deploy'}).locator('.cmd-about').getAttribute('title'), LONG_CUSTOM_ABOUT);
  await shot(page, '02-claude-slash-menu');

  // B-087: Korean initial consonant "/ㅅ" keeps matching commands visible instead of disappearing.
  await box.fill('/ㅅ');
  await menu(page).waitFor();
  assert.deepEqual(await menuNames(page), ['/설정', '/사용량']);
  await box.press('Escape');
  await menu(page).waitFor({state: 'detached'});

  // A container team: its Claude coordinator has the commands too, its Codex member does not.
  await page.locator('.fl-map').getByRole('button', {name: 'web', exact: true}).click();
  await page.getByRole('group', {name: 'api 작업', exact: true}).getByRole('button', {name: /web-lead/}).click();
  await orderBox(page).waitFor();
  await cmdPanel(page).getByRole('heading', {name: 'Claude 전용'}).waitFor();
  const countBefore = commandFetches.length;
  await page.getByRole('group', {name: 'api 작업', exact: true}).getByRole('button', {name: /web-1/}).click();
  await cmdPanel(page).getByRole('heading', {name: 'Claude 전용'}).waitFor({state: 'detached'});

  // Top coordinator, Chat, and Project goal box never show Claude-only commands.
  await page.locator('.fl-map').getByRole('button', {name: '코디네이터', exact: true}).click();
  await page.locator('.rn-top').getByRole('combobox', {name: '지시'}).waitFor();
  assert.equal(await cmdPanel(page).getByRole('heading', {name: 'Claude 전용'}).count(), 0);
  assert.equal(commandFetches.length, countBefore, 'no extra /commands fetches for ineligible agents');

  await page.getByRole('button', {name: 'Chat', exact: true}).click();
  await page.getByRole('combobox', {name: '메시지'}).waitFor();
  assert.equal(await cmdPanel(page).getByRole('heading', {name: 'Claude 전용'}).count(), 0);

  await page.goto(page.url().replace(/#.*/, '') + '#project/' + FAKE_PROJECT);
  await page.getByRole('combobox', {name: '새 작업'}).waitFor();
  assert.equal(await cmdPanel(page).getByRole('heading', {name: 'Claude 전용'}).count(), 0);
});

test('empty CLI command list hides the group; load failure shows inline retry while RackMon commands keep working', {skip}, async t => {
  // 1) Empty list hides the group cleanly.
  const emptyRun = await openRun(t, {cliCommands: []});
  await openDocsClaude(emptyRun.page);
  await emptyRun.page.waitForTimeout(300);
  assert.equal(await cmdPanel(emptyRun.page).getByRole('heading', {name: 'Claude 전용'}).count(), 0);

  // 2) Failure shows short notice + reload in the group slot, blocks unknown slash commands, and retry recovers.
  let failOnce = true;
  const {page, postedOrders} = await openRun(t, {
    cliCommands: () => failOnce ? {error: 'CLI 목록 읽기 실패'} : SAMPLE_COMMANDS,
  });
  await openDocsClaude(page);
  await cmdPanel(page).getByRole('heading', {name: 'Claude 전용'}).waitFor();
  await cmdPanel(page).getByText('목록을 읽지 못했어요.').waitFor();

  // RackMon commands still work while CLI list failed.
  const box = orderBox(page);
  await box.fill('/도움');
  await menu(page).waitFor();
  await page.locator('.cmd-menu .cmd-menu-err').getByText('목록을 읽지 못했어요.').waitFor();
  await box.press('Enter');
  await page.getByRole('dialog').getByRole('button', {name: '닫기'}).click();
  await page.getByRole('dialog').waitFor({state: 'detached'});

  // Trying to send /context or /reveiw low while list failed tells the user the list wasn't loaded and sends nothing.
  for (const draft of ['/context', '/reveiw low']) {
    await box.fill(draft);
    await page.locator('.rn-panel').getByRole('button', {name: '보내기'}).click();
    await page.locator('.rn-panel').getByText(/목록을 아직 읽지 못했습니다/).first().waitFor();
    assert.equal(await box.inputValue(), draft);
  }
  assert.equal(postedOrders.length, 0);

  // Clicking reload recovers and populates the Claude-only group.
  failOnce = false;
  await cmdPanel(page).getByRole('button', {name: '다시 읽기'}).click();
  await cmdPanel(page).locator('button', {hasText: '/context'}).waitFor();
  assert.equal(await cmdPanel(page).getByText('목록을 읽지 못했어요.').count(), 0);
});

test('selection hint rules, multiline rejection, unknown command vs paths, Codex unchanged, and server refusal', {skip}, async t => {
  let refuseNext = false;
  const {page, postedOrders} = await openRun(t, {
    cliCommands: [
      {name: 'context', about: 'Show context', hint: '', kind: 'builtin'},
      {name: 'compact', about: 'Compact', hint: '[instructions]', kind: 'builtin'},
      {name: 'code-review', about: 'Review', hint: '', kind: 'builtin'},
      {name: 'deploy', about: 'Deploy app', hint: '<env>', kind: 'custom'},
    ],
    cliOrder: ({command}) => {
      if (refuseNext) return {kind: 'refused', reason: '확인 단계에서는 실행할 수 없습니다.'};
      if (command.name === 'context') return {kind: 'done', text: CONTEXT_TABLE};
      return {kind: 'queued'};
    },
  });
  await openDocsClaude(page);
  await cmdPanel(page).locator('button', {hasText: '/context'}).waitFor();
  const box = orderBox(page);

  // No-hint command (/context) sends immediately on Enter.
  await box.fill('/cont');
  await menu(page).waitFor();
  await box.press('Enter');
  await page.waitForFunction(() => (document.querySelector('.rn-panel textarea') as HTMLTextAreaElement)?.value === '');
  assert.deepEqual(postedOrders.at(-1), {role: 'role:docs-1', text: '/context', command: {name: 'context', args: ''}});

  // /code-review without hint follows the same immediate-send rule.
  await box.fill('/code-');
  await menu(page).waitFor();
  await box.press('Enter');
  await page.waitForFunction(() => (document.querySelector('.rn-panel textarea') as HTMLTextAreaElement)?.value === '');
  assert.deepEqual(postedOrders.at(-1), {role: 'role:docs-1', text: '/code-review', command: {name: 'code-review', args: ''}});

  // Hint command (/compact) fills "/compact " on first Enter, and sends empty args on second Enter.
  await box.fill('/comp');
  await menu(page).waitFor();
  await box.press('Enter');
  assert.equal(await box.inputValue(), '/compact ');
  assert.equal(postedOrders.length, 2, 'not sent on first Enter');
  await box.press('Enter');
  await page.waitForFunction(() => (document.querySelector('.rn-panel textarea') as HTMLTextAreaElement)?.value === '');
  assert.deepEqual(postedOrders.at(-1), {role: 'role:docs-1', text: '/compact', command: {name: 'compact', args: ''}});

  // Panel click on hint command (/deploy) fills "/deploy ", then typing args + Enter sends with args.
  await cmdPanel(page).locator('button', {hasText: '/deploy'}).click();
  assert.equal(await box.inputValue(), '/deploy ');
  await page.keyboard.type('staging');
  await box.press('Enter');
  await page.waitForFunction(() => (document.querySelector('.rn-panel textarea') as HTMLTextAreaElement)?.value === '');
  assert.deepEqual(postedOrders.at(-1), {role: 'role:docs-1', text: '/deploy staging', command: {name: 'deploy', args: 'staging'}});

  // Multiline args are rejected locally and text stays.
  await box.fill('/compact first line\nsecond line');
  await box.press('Enter');
  await page.locator('.rn-panel').getByText('명령어 인자는 한 줄로 적어 주세요.').waitFor();
  assert.equal(await box.inputValue(), '/compact first line\nsecond line');
  assert.equal(postedOrders.length, 4);

  // Unknown "/login" and "/reveiw low" (typo with trailing args) on Claude are rejected locally with exact message and text stays.
  for (const unknown of ['/login', '/reveiw low']) {
    await box.fill(unknown);
    await page.locator('.rn-panel').getByRole('button', {name: '보내기'}).click();
    await page.locator('.rn-panel').getByText('이 에이전트에서 쓸 수 없는 명령어입니다. 명령어가 아니면 맨 앞의 /를 빼 주세요.').first().waitFor();
    assert.equal(await box.inputValue(), unknown);
  }
  assert.equal(postedOrders.length, 4);

  // Path "/home/user" and path with trailing text on Claude are sent as ordinary orders without command field.
  for (const pathText of ['/home/user', '/home/user 파일을 봐줘']) {
    await box.fill(pathText);
    await page.locator('.rn-panel').getByRole('button', {name: '보내기'}).click();
    await page.waitForTimeout(150);
    assert.deepEqual(postedOrders.at(-1), {role: 'role:docs-1', text: pathText});
  }

  // Server refusal shows reason and keeps draft text in box.
  refuseNext = true;
  await box.fill('/context');
  await box.press('Enter');
  await page.locator('.rn-panel').getByText(/확인 단계에서는 실행할 수 없습니다/).waitFor();
  assert.equal(await box.inputValue(), '/context');

  // Codex agent keeps existing behavior: "/login" and "/reveiw low" are sent as plain orders.
  await page.locator('.fl-map').getByRole('button', {name: 'web', exact: true}).click();
  await page.getByRole('group', {name: 'api 작업', exact: true}).getByRole('button', {name: /web-1/}).click();
  await orderBox(page).waitFor();
  for (const codexText of ['/login', '/reveiw low']) {
    await orderBox(page).fill(codexText);
    await page.locator('.rn-panel').getByRole('button', {name: '보내기'}).click();
    await page.waitForFunction(() => (document.querySelector('.rn-panel textarea') as HTMLTextAreaElement)?.value === '');
    assert.deepEqual(postedOrders.at(-1), {role: 'role:web-1', text: codexText});
  }
});

test('order history shows command states, short vs foldable markdown table, XSS safety, and ended-without-result', {skip}, async t => {
  const at = (m: number) => `2026-01-05T09:0${m}:00.000Z`;
  let goalEnded = false;
  const seed: OrderView[] = [
    {role: 'role:docs-1', text: '/compact', command: {name: 'compact', args: ''}, at: at(1), delivered: true, reason: null,
      result: {ok: true, text: '압축 완료: 36,055 → 10,498 토큰'}},
    {role: 'role:docs-1', text: '/context', command: {name: 'context', args: ''}, at: at(2), delivered: true, reason: null,
      result: {ok: true, text: CONTEXT_TABLE}},
    {role: 'role:docs-1', text: '/deploy prod', command: {name: 'deploy', args: 'prod'}, at: at(3), delivered: false, reason: null,
      result: {ok: false, text: '작업이 멈춰 실행하지 않았습니다.'}},
    {role: 'role:docs-1', text: '/code-review low', command: {name: 'code-review', args: 'low'}, at: at(4), delivered: true, reason: null},
    {role: 'role:docs-1', text: '/compact focus', command: {name: 'compact', args: 'focus'}, at: at(5), delivered: false, reason: '다음 차례에 전달합니다.'},
  ];
  const {page} = await openRun(t, {
    cliCommands: SAMPLE_COMMANDS,
    editGoal: goal => {
      const guide = goal.tasks.find(x => x.id === 'task:guide')!;
      guide.orders = seed;
      if (goalEnded) {
        goal.status = 'stopped';
        guide.status = 'stopped';
      }
    },
  });
  await openDocsClaude(page);

  const orders = page.locator('.rn-orders');
  await orders.waitFor();
  // Short result (<=3 lines) is immediately visible.
  await orders.getByText('압축 완료: 36,055 → 10,498 토큰').waitFor();
  // Failed command shows fail status (never done) and its reason.
  const failItem = orders.locator('li.rn-cmd-fail-item');
  await failItem.locator('.st.fail', {hasText: '실패'}).waitFor();
  await failItem.getByText('작업이 멈춰 실행하지 않았습니다.').waitFor();
  // Running & queued states shown cleanly.
  await orders.locator('.st.work', {hasText: '실행 중'}).waitFor();
  await orders.locator('.st.wait', {hasText: '지금 하는 일이 끝나면 실행합니다'}).waitFor();

  // Long /context markdown table is folded by default and opens on click.
  const toggleBtn = orders.getByRole('button', {name: '결과 보기'});
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(await orders.locator('table.rn-md-table').count(), 0);
  await toggleBtn.click();
  assert.equal(await orders.getByRole('button', {name: '결과 접기'}).getAttribute('aria-expanded'), 'true');
  await orders.locator('table.rn-md-table').waitFor();
  assert.deepEqual(await orders.locator('table.rn-md-table th').allTextContents(), ['Category', 'Tokens', 'Percentage']);
  assert.equal(await orders.locator('table.rn-md-table tbody tr').count(), 4);
  // Raw HTML stays literal text and never executes.
  await orders.getByText('<img src=x onerror="window.__f52_xss=1">').waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as {__f52_xss?: number}).__f52_xss), undefined);
  await orders.locator('li.rn-cmd-fail-item').scrollIntoViewIfNeeded();
  await orders.locator('table.rn-md-table').scrollIntoViewIfNeeded();
  await shot(page, '03-claude-orders-result');

  // When goal is no longer running and a command has no result, it shows "실행하지 않았습니다".
  goalEnded = true;
  await page.reload();
  await page.locator('.fl-map').getByRole('button', {name: 'docs', exact: true}).click();
  await page.getByRole('group', {name: 'guide 작업', exact: true}).getByRole('button', {name: /docs-1/}).click();
  assert.equal(await page.locator('.rn-orders .st.idle', {hasText: '실행하지 않았습니다'}).count(), 2);
});

test('narrow English window folds panel into overlay, shows Claude only, and keeps layout free of sideways scroll', {skip}, async t => {
  const {page} = await openRun(t, {
    lang: 'en',
    theme: 'dark',
    width: 900,
    height: 780,
    cliCommands: SAMPLE_COMMANDS,
    editGoal: goal => {
      const guide = goal.tasks.find(x => x.id === 'task:guide')!;
      guide.orders = [
        {role: 'role:docs-1', text: '/context', command: {name: 'context', args: ''}, at: '2026-01-05T09:01:00.000Z',
          delivered: true, reason: null, result: {ok: true, text: CONTEXT_TABLE}},
        {role: 'role:docs-1', text: '/compact', command: {name: 'compact', args: ''}, at: '2026-01-05T09:02:00.000Z',
          delivered: false, reason: '다음 차례에 전달합니다.'},
      ];
    },
  });
  await openDocsClaude(page);

  // Panel is folded on narrow window and opens over content on click.
  assert.equal(await cmdToggle(page).getAttribute('aria-expanded'), 'false');
  await page.locator('.rn-orders').getByRole('button', {name: 'Show result'}).click();
  await page.locator('table.rn-md-table').waitFor();
  await cmdToggle(page).click();
  await cmdPanel(page).waitFor();
  await cmdPanel(page).getByRole('heading', {name: 'Claude only', exact: true}).waitFor();
  await cmdPanel(page).getByText('See how much the AI remembers now').waitFor();
  await page.locator('.rn-orders').getByText('Queued · Runs after the current turn').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), 'no sideways scroll');
  await shot(page, '04-claude-narrow-en');
  await page.keyboard.press('Escape');
  await cmdPanel(page).waitFor({state: 'detached'});

  // English unknown command with trailing text shows exact English guidance and keeps text.
  await orderBox(page).fill('/reveiw low');
  await page.locator('.rn-panel').getByRole('button', {name: 'Send'}).click();
  await page.locator('.rn-panel').getByText('This command is not available for this agent. If it is not a command, remove the / at the start.').first().waitFor();
  assert.equal(await orderBox(page).inputValue(), '/reveiw low');
});
