// Makes the README pictures in docs/images again: npx tsx scripts/readme-shots.mts [folder]
// The screens run on the fake server of tests/fakes. Everything shown is made-up example data, set here.
// Needs the installed Microsoft Edge.
import {existsSync} from 'node:fs';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, type Page, type Route} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {easyWiring, toPatch} from '../frontend/patch/logic.js';
import {teamSummary, type AgentStatus, type AiUsage, type AppOrg, type AppTeam, type GoalStatus, type GoalView,
  type ProjectInfo, type TaskStatus, type TaskView} from '../shared/app-api.js';
import {DEFAULT_MODELS, type Agent} from '../shared/model-settings.mjs';
import {FAKE_PROJECT, startFakeApi} from '../tests/fakes/app-api.js';

const out = resolve(process.argv[2] ?? fileURLToPath(new URL('../docs/images', import.meta.url)));
/** The pictures are taken at this moment, so times on them do not change from run to run. */
const NOW = new Date('2027-01-12T14:20:00+09:00'), at = new Date('2027-01-12T13:40:00+09:00').toISOString();
const later = (hours: number) => new Date(NOW.getTime() + hours * 3600_000).toISOString();

// ---- Projects and their teams
const member = (id: string, name: string, agent: Agent) => ({id: 'role:' + id, name, kind: 'worker' as const, agent});
const team = (id: string, name: string, owns: string[], container: boolean, lead: ReturnType<typeof member>, members: ReturnType<typeof member>[]): AppTeam =>
  ({id: 'team:' + id, name, owns, container, coordinator: {...lead, kind: 'team-coordinator' as const}, members});
const teams = [
  team('screen', '화면 팀', ['web'], true, member('screen-lead', '화면 팀장', 'claude'), [member('screen-dev', '화면 구현', 'codex')]),
  team('server', '서버 팀', ['server'], true, member('server-lead', '서버 팀장', 'codex'), [member('server-dev', '서버 구현', 'codex')]),
  team('docs', '문서 팀', ['docs'], false, member('docs-lead', '문서 팀장', 'claude'), [member('docs-writer', '문서 작성', 'claude')]),
];
const organisation: AppOrg = {version: 1, tenants: [{id: 'tenant:main', name: '메인',
  topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, limits: {teamsRunning: 3}, teams,
  // Easy work goes to one team past the coordinator, so that the flow map shows a branch.
  patch: toPatch(easyWiring('team:docs', 'ko'))}]};

const SHOP = FAKE_PROJECT, BOOKING = '00000000-0000-4000-8000-000000000002', BUDGET = '00000000-0000-4000-8000-000000000003';
const project = (id: string, name: string, folder: string, pinned: boolean): ProjectInfo => ({id, name, rootCwd: 'C:/example/' + folder, pinned,
  git: {state: 'ready', branch: 'main', dirty: false}, instructions: '작게 고치고 검사를 통과시켜 주세요.', setup: ['npm', 'ci'],
  check: ['npm', 'test'], suggestedCheck: ['npm', 'test'], team: teamSummary(organisation)});
const projects = [project(SHOP, '쇼핑몰', 'shop', true), project(BOOKING, '예약 사이트', 'booking', false)];
// Just added, with no team yet: the team builder starts on the ready-made team.
const added: ProjectInfo = {...project(BUDGET, '가계부 앱', 'budget', false), team: teamSummary(null)};

// ---- Works
const DOING: Record<string, string> = {'role:screen-dev': '쿠폰 입력 칸과 안내 문구를 만들고 있습니다.', 'role:docs-writer': '쿠폰 사용 방법을 적고 있습니다.'};
function task(id: string, teamId: string, title: string, status: TaskStatus, extra: Partial<TaskView> = {}): TaskView {
  const found = teams.find(t => t.id === 'team:' + teamId)!, started = !['pending', 'queued'].includes(status);
  const agents = [found.coordinator!, ...found.members].map((role, i) => {
    const state: AgentStatus = status === 'running' ? (i === 1 ? 'working' : 'idle') : status === 'applied' ? 'done' : status === 'pending' ? 'idle' : 'waiting';
    return {role: role.id, cli: role.agent, model: DEFAULT_MODELS[role.agent], status: state, doing: state === 'working' ? DOING[role.id] ?? null : null};
  });
  const base = {id: 'task:' + id, team: found.id, title, risk: 'mid' as const, status, after: [], reason: null, startedAt: started ? at : null,
    endedAt: status === 'applied' ? at : null, agents, orders: [], hash: ['needs-user', 'applied'].includes(status) ? 'a'.repeat(64) : null,
    audits: [], sessionContinued: null, queued: null};
  return {...base, container: found.container !== false, approval: null, ...extra};
}
function goal(id: string, status: GoalStatus, text: string, tasks: TaskView[], extra: Partial<GoalView> = {}): GoalView {
  return {id: 'goal:' + id, status, text, question: null, summary: null, reason: null, cost: {usd: tasks.length * 0.42, tokens: tasks.length * 38000, partial: false},
    tasks, queued: null, hold: null, limit: null, orders: [], ...extra};
}
const coupon = goal('coupon', 'running', '장바구니에 쿠폰 적용 기능 추가', [
  task('coupon-screen', 'screen', '쿠폰 입력 화면 만들기', 'running'),
  task('coupon-price', 'server', '할인 금액 계산 고치기', 'needs-user', {reason: '결제 금액 계산이 바뀝니다.',
    approval: {status: 'needs-user', level: 'human', by: 'program', reason: '결제 금액 계산이 바뀝니다.'}}),
  task('coupon-data', 'server', '쿠폰 저장 구조 만들기', 'applied'),
  task('coupon-docs', 'docs', '이용 안내 문서 고치기', 'running'),
]);
const delivery = goal('delivery', 'needs-user', '배송비 안내 화면 만들기', [], {question: '무료 배송 기준을 3만 원과 5만 원 중 어느 쪽으로 할까요?'});
const search = goal('search', 'done', '상품 검색 속도 개선', [task('search-index', 'server', '검색 색인 추가', 'applied'),
  task('search-screen', 'screen', '검색 결과 화면 고치기', 'applied')], {summary: '모두 반영했습니다.'});
const reminder = goal('reminder', 'running', '예약 하루 전 알림 보내기', [task('reminder-send', 'server', '알림 예약 만들기', 'running')]);

const WORKS: Record<string, GoalView[]> = {[SHOP]: [coupon, delivery, search], [BOOKING]: [reminder]};

// ---- Usage: what is left of each AI's limits.
const limit = (five: number, week: number, hours: number) => ({
  fivehour: {usedPercent: 100 - five, resetsAt: later(hours), validUntil: later(hours), readAt: NOW.toISOString()},
  weekly: {usedPercent: 100 - week, resetsAt: later(70), validUntil: later(70), readAt: NOW.toISOString()},
});
const ai = (id: string, name: string, five: number, week: number, hours: number): AiUsage =>
  ({id, name, accounts: [{number: 1, label: '이 PC', inUse: id !== 'antigravity', limits: [limit(five, week, hours)]}]});
const usage = [ai('claude-code', 'Claude', 64, 72, 2), ai('codex', 'Codex', 41, 55, 2.75), ai('antigravity', 'Antigravity', 88, 90, 4.25)];

/** Answers the routes whose data is shown; everything else is the fake server's own. */
async function answer(route: Route, list: ProjectInfo[]) {
  const request = route.request(), path = decodeURIComponent(new URL(request.url()).pathname);
  if (request.method() !== 'GET') return route.fallback();
  if (path === '/api/projects') return route.fulfill({json: {projects: list}});
  const goals = /^\/api\/projects\/([^/]+)\/goals(?:\/([^/]+))?$/.exec(path);
  if (goals) {
    const works = WORKS[goals[1]!] ?? [];
    return route.fulfill({json: goals[2] ? works.find(g => g.id === goals[2]) : {goals: works}});
  }
  const org = /^\/api\/projects\/([^/]+)\/org$/.exec(path);
  if (org) return route.fulfill({json: org[1] === BUDGET ? {org: null, revision: null, limits: {}, warnings: []}
    : {org: organisation, revision: 'rev-1', limits: {}, warnings: []}});
  if (/^\/api\/projects\/[^/]+\/roi$/.test(path)) {
    // The total on the project screen is the sum of its works.
    const real = await (await route.fetch()).json(), usd = WORKS[SHOP]!.reduce((sum, g) => sum + g.cost.usd, 0);
    return route.fulfill({json: {...real, costCoverage: {...real.costCoverage, minimumUsd: usd}}});
  }
  if (path === '/api/workplace/usage-limits') {
    const real = await (await route.fetch()).json();
    return route.fulfill({json: {...real, ais: usage}});
  }
  return route.fallback();
}

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
if (!edge) throw Error('Microsoft Edge is not installed.');

const pictures: [name: string, hash: string, ready: (page: Page) => Promise<unknown>, list?: ProjectInfo[]][] = [
  ['work-home', '#work', page => page.locator('.aw-home .aw-ask').first().waitFor()],
  ['project', '#project/' + SHOP, page => page.getByText(delivery.question!).first().waitFor()],
  // With saved teams the team screen opens on the flow map; with none, as just added, on the teams.
  ['team-flow', '#build/' + SHOP, page => page.locator('.fl-map').waitFor()],
  ['team-builder', '#build/' + BUDGET, page => page.locator('[data-layout=rack] .tm-box').first().waitFor(), [...projects, added]],
  ['work-graph', `#run/${SHOP}/${encodeURIComponent(coupon.id)}`, page => page.locator('[data-layout=rack] .rn-node').first().waitFor()],
];

const dist = await mkdtemp(join(tmpdir(), 'aw-readme-'));
await buildUi(dist);
const fake = await startFakeApi({scenario: 'working', staticRoot: dist});
const browser = await chromium.launch({executablePath: edge});
try {
  for (const [name, hash, ready, list = projects] of pictures) {
    // 2560 pixels wide, as 1280x850 at 2x; laid out 5% larger so that the team builder and the project screen fit whole.
    const context = await browser.newContext({viewport: {width: 1344, height: 893}, deviceScaleFactor: 2560 / 1344,
      colorScheme: 'dark', locale: 'ko-KR', timezoneId: 'Asia/Seoul'});
    await context.addInitScript(() => {
      localStorage.setItem('agent-world.lang', 'ko');
      localStorage.setItem('agent-world.theme', 'dark');
    });
    // As in the installed app (desktop/preload.ts): a folder button in place of the path field. No Windows buttons are drawn.
    await context.addInitScript('window.agentWorldDesktop = Object.freeze({pickFolder: async () => null, setTheme: async () => {}});');
    const page = await context.newPage(), errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(NOW);
    await page.route('**/api/**', route => answer(route, list));
    await page.goto(`${fake.url}/${hash}`);
    await ready(page);
    await page.locator('.usage-letter').first().waitFor();
    await page.evaluate('document.fonts.ready');
    await page.waitForTimeout(500);
    const file = join(out, name + '.png');
    await page.screenshot({path: file, caret: 'hide'});
    // What does not fit is reported, so that nothing is cut off without being noticed.
    const height = await page.evaluate(`document.querySelector('main').scrollHeight - document.querySelector('main').clientHeight`);
    console.log(name, Math.round((await stat(file)).size / 1024) + ' KB', 'below the fold: ' + height + 'px', errors.join(' | '));
    await context.close();
  }
} finally {
  await browser.close();
  await fake.close();
  await rm(dist, {recursive: true, force: true});
}
