// A fake of the app server for front-end work and tests. Everything is in memory with made-up folders.
// Run: npx tsx tests/fakes/app-api.ts --scenario working --static dist [--port 5178]
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {extname, resolve, sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {WebSocket, WebSocketServer} from 'ws';
import type {LocalChatView, LocalMessage} from '../../shared/conversations.js';
import {APP_EVENT, matchRoute, taskSucceeded, teamSummary, usesContainer,
  type AccountView, type AgentInfo, type AgentStatus, type AgentView, type AiUsage, type AuthTerminalMessage, type CliCommand, type CliCommandInfo, type OrderView, type UsageSource, type ApiResponse, type ApiRoute, type AppEvent, type AppOrg, type AppTeam, type ErrorCode,
  type GoalStatus, type GoalView, type ProjectInfo, type QueueInfo, type RoiStats, type TaskChanges, type TaskStatus, type TaskView,
  type AgentUpdatesView} from '../../shared/app-api.js';
import {APP_DEFAULTS, CATALOG, DEFAULT_BY_WORK_TYPE, DEFAULT_MODELS, EFFORTS, WORK_TYPES, resolve as resolveModel,
  validateModelId, validatePolicy, type Agent, type ModelPolicy} from '../../shared/model-settings.mjs';
import {effectiveLimits, validateOrg, type Org, type OrgIssue} from '../../shared/org.mjs';
import {defaultDesks, normalizeProjectRoot, type ChatItem, type Desk, type ManagedTerminal, type ModelSettingsView,
  type ProviderId, type ProviderInfo, type RuntimeSnapshot} from '../../shared/workplace.js';
import {conversationLinked, type ConversationItem} from '../../shared/conversations.js';
import {tokenEquals} from '../../backend/token-compare.js';
import type {AuthStatus, OnboardingState} from '../../shared/onboarding.js';
import type {CatalogModel, Fit, ModelRow, ModelsView} from '../../shared/models.js';

export const SCENARIOS = ['empty', 'working', 'needs-user', 'failed', 'limit-paused', 'large'] as const;
export type Scenario = (typeof SCENARIOS)[number];
export const FAKE_PROJECT = '00000000-0000-4000-8000-000000000001';
const chatFolder = 'C:/fake/chat';

type ProjectState = {info: Omit<ProjectInfo, 'team'>; org: AppOrg | null; revision: number; goals: GoalView[];
  changes: Map<string, TaskChanges>};
type Chat = {items: ChatItem[]; busy: boolean; running: boolean; reason: string; conversation?: string;
  timer?: ReturnType<typeof setTimeout>};
type Saved = {id: string; deskId: number; provider: ProviderId; cwd: string; customName: string | null; lastUsedAt: string;
  session: string; entries: {kind: 'user' | 'assistant'; text: string}[]};

class Reply extends Error {constructor(readonly status: number, message: string, readonly code?: ErrorCode) {super(message);}}
const fail = (status: number, code: ErrorCode, message: string): never => {throw new Reply(status, message, code);};
// Workplace routes answer with the sentence only, like backend/workplace-api.ts.
const refuse = (message: string): never => {throw new Reply(400, message);};
function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key)))
    fail(400, 'INVALID', '요청 항목을 확인하세요.');
  return value as Record<string, unknown>;
}
const text = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= max;
const command = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every(v => text(v, 1000));

export const checkOrg = (value: unknown): OrgIssue[] => validateOrg(value as Org).errors;

// ---- Scenario data
function team(name: string, container: boolean, agents: Agent[], coordinator?: Agent): AppTeam {
  return {id: 'team:' + name, name, owns: [name], container,
    ...(coordinator ? {coordinator: {id: `role:${name}-lead`, kind: 'team-coordinator' as const, agent: coordinator}} : {}),
    members: agents.map((agent, i) => ({id: `role:${name}-${i + 1}`, kind: 'worker' as const, agent}))};
}
const organisation = (teams: AppTeam[]): AppOrg => ({version: 1, tenants: [{id: 'tenant:main', name: '메인',
  topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, limits: {teamsRunning: 4}, teams}]});
const twoTeams = () => organisation([team('web', true, ['codex'], 'claude'), team('docs', false, ['claude'])]);

// One agent of a running task works at a time (3.1): the first member, after a coordinator.
function acting(status: TaskStatus, agents: Pick<AgentView, 'role' | 'cli' | 'model' | 'effort'>[], preparing?: TaskView['preparing']): AgentView[] {
  const rest: Record<TaskStatus, AgentStatus> = {pending: 'idle', queued: 'idle', blocked: 'idle', running: 'idle', waiting: 'waiting',
    paused: 'waiting', 'needs-user': 'waiting', checked: 'done', landing: 'done', unchecked: 'done', applied: 'done',
    stopped: 'stopped', failed: 'failed'};
  return agents.map(({role, cli, model, effort}, i) => {
    const works = status === 'running' && !preparing && i === Math.min(1, agents.length - 1);
    return {role, cli, model, ...(effort !== undefined ? {effort} : {}), status: works ? 'working' : rest[status], doing: works ? '파일을 고치고 있습니다.' : null};
  });
}

const at = '2026-01-05T09:00:00.000Z';
const hashOf = (value: string) => createHash('sha256').update(value).digest('hex');
function task(org: AppOrg, name: string, teamName: string, status: TaskStatus, extra: Partial<TaskView> = {}): TaskView {
  const found = org.tenants[0]!.teams.find(t => t.id === 'team:' + teamName)!;
  const container = usesContainer(found), started = !['pending', 'queued', 'blocked'].includes(status);
  const approved = ['applied', 'landing'].includes(status) && container;
  const {preparing, ...rest} = extra;
  const stage = status === 'running' && container ? preparing : undefined;
  return {id: 'task:' + name, team: found.id, title: name + ' 작업', risk: 'mid', status, after: [], reason: null,
    startedAt: started ? at : null, endedAt: ['applied', 'failed', 'unchecked'].includes(status) ? at : null,
    agents: acting(status, [...(found.coordinator ? [found.coordinator] : []), ...found.members].map(r => ({role: r.id, cli: r.agent, model: r.model ?? DEFAULT_MODELS[r.agent]})), stage),
    orders: [],
    hash: ['checked', 'needs-user', 'landing', 'applied', 'unchecked'].includes(status) ? hashOf(name) : null,
    audits: [], sessionContinued: null, queued: null, ...rest,
    ...(stage !== undefined ? {preparing: stage} : {}),
    ...(container ? {container: true as const, approval: (extra as {approval?: TaskView['approval']}).approval
      ?? (approved ? {status: 'approved', level: 'team', by: found.coordinator!.id, reason: '검사를 통과했습니다.'} : null)}
      : {container: false as const, approval: null})};
}
function goal(name: string, status: GoalStatus, tasks: TaskView[], extra: Partial<GoalView> = {}): GoalView {
  return {id: 'goal:g-' + name, status, text: name + ' 목표', question: null, summary: status === 'done' ? '모두 반영했습니다.' : null,
    reason: null, cost: {usd: tasks.length * 0.1, tokens: tasks.length * 1000, partial: false}, tasks, queued: null, hold: null, limit: null, orders: [], ...extra};
}
const waits = (code: QueueInfo['code'], message: string, other: string, taskName: string, files: string[]): QueueInfo =>
  ({code, message, goal: 'goal:g-' + other, task: 'task:' + taskName, files});

function goalsOf(scenario: Exclude<Scenario, 'empty'>, org: AppOrg, started: number): GoalView[] {
  const t = (name: string, teamName: string, status: TaskStatus, extra?: Partial<TaskView>) => task(org, name, teamName, status, extra);
  if (scenario === 'working') {
    const queued = waits('same-files', '먼저 맡긴 작업이 같은 파일을 고치고 있습니다.', 'run', 'api', ['web/api.ts']);
    const orders = [{role: 'role:web-1', text: '이름을 짧게 지어 주세요.', at, delivered: true, reason: null}];
    return [
      goal('run', 'running', [t('api', 'web', 'running', {orders}), t('style', 'web', 'checked'),
        t('audit', 'web', 'paused', {reason: '감사가 잠시 멈췄습니다.', audits: [{severity: 'pause', reason: '같은 명령을 되풀이했습니다.',
          decision: null, agent: 'role:web-1', at, nudged: true, delivered: true, running: true, decidedBy: null, fallback: null, paused: true}]}),
        t('guide', 'docs', 'pending', {after: ['task:api']})]),
      goal('plan', 'planning', []),
      goal('queue', 'queued', [t('api-next', 'web', 'queued', {queued})], {queued}),
      goal('merge', 'landing', [t('footer', 'web', 'landing')]),
      goal('done', 'done', [t('login', 'web', 'applied'), t('readme', 'docs', 'applied')]),
      goal('nocheck', 'unchecked', [t('notes', 'docs', 'unchecked', {reason: '검사 명령이 없습니다.'})], {reason: '끝남, 검사 안 함'}),
    ];
  }
  if (scenario === 'needs-user') return [
    goal('ask', 'needs-user', [], {question: '결제 화면을 새로 만들까요, 지금 화면을 고칠까요?'}),
    goal('approve', 'needs-user', [t('payment', 'web', 'needs-user', {reason: '사용자 확인이 필요합니다.',
      approval: {status: 'needs-user', level: 'human', by: 'program', reason: '사용자 확인이 필요합니다.'}}),
      t('receipt', 'docs', 'pending', {after: ['task:payment']})]),
    goal('held', 'needs-user', [t('header', 'web', 'applied')],
      {hold: {code: 'unsaved-files', files: ['web/header.ts']}, reason: '저장하지 않은 파일과 겹쳐 결과를 보관했습니다.'}),
  ];
  if (scenario === 'failed') return [goal('broken', 'failed', [t('search', 'web', 'failed', {reason: '검사가 실패했습니다.'}),
    t('search-docs', 'docs', 'blocked', {after: ['task:search'], reason: '선행 과제가 끝나지 않아 멈췄습니다.'})],
    {reason: '과제를 마치지 못했습니다. 검사 결과를 보고 다시 맡기세요.'})];
  if (scenario === 'limit-paused') {
    // The two real outcomes of a limit: waiting for an account reset, and stopped at a usage limit.
    const reason = '모든 Claude 계정이 한도에 도달했습니다. 초기화까지 기다린 뒤 재개하세요.', stop = '한도에 도달했습니다. 한도를 올릴까요?';
    return [goal('wait', 'waiting', [t('cart', 'web', 'waiting', {reason})], {reason, limit: {resetsAt: started + 3600_000}}),
      goal('limit', 'stopped', [t('mail', 'web', 'stopped', {reason: stop})], {reason: stop, limit: {resetsAt: null}})];
  }
  const busy = waits('cap', '동시에 하는 과제 수가 찼습니다.', 'a', 'a1', []);
  return [
    goal('a', 'running', [t('a1', 'app', 'running'), t('a2', 'server', 'running'), t('a3', 'data', 'pending', {after: ['task:a2']})]),
    goal('b', 'running', [t('b1', 'data', 'running'), t('b2', 'docs', 'applied')]),
    goal('c', 'queued', [t('c1', 'app', 'queued', {queued: busy})], {queued: busy}),
    goal('d', 'needs-user', [t('d1', 'server', 'needs-user', {approval: {status: 'needs-user', level: 'human', by: 'program', reason: '사용자 확인이 필요합니다.'}})]),
    goal('e', 'done', [t('e1', 'app', 'applied'), t('e2', 'server', 'applied')]),
    goal('f', 'unchecked', [t('f1', 'docs', 'unchecked')]),
  ];
}
function projects(scenario: Scenario, started: number): Map<string, ProjectState> {
  if (scenario === 'empty') return new Map();
  const org = scenario !== 'large' ? twoTeams() : organisation([
    team('app', true, ['claude', 'claude', 'codex'], 'claude'), team('server', true, ['codex', 'codex', 'claude'], 'codex'),
    team('data', true, ['claude', 'codex', 'codex'], 'claude'), team('docs', false, ['claude', 'claude', 'codex', 'codex'])]);
  const goals = goalsOf(scenario, org, started), changes = new Map<string, TaskChanges>();
  for (const g of goals) for (const item of g.tasks) {
    if (!item.hash) continue;
    const file = `${item.team.slice(5)}/${item.id.slice(5)}.ts`, big = scenario === 'large' && item.id === 'task:e1';
    changes.set(item.id, {hash: item.hash, files: [file], truncated: big,
      diff: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+${big ? 'new '.repeat(5000) : 'new'}\n`});
  }
  return new Map([[FAKE_PROJECT, {org, revision: 1, goals, changes, info: {id: FAKE_PROJECT, name: '쇼핑몰', rootCwd: 'C:/fake/shop',
    pinned: true, git: {state: 'ready', branch: 'main', dirty: scenario === 'needs-user'}, instructions: '작게 고치고 검사를 통과시키세요.',
    setup: ['npm', 'ci'], check: ['npm', 'test'], suggestedCheck: ['npm', 'test']}}]]);
}

const mime: Record<string, string> = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'};
type Input = {params: Record<string, string>; body: unknown; query: URLSearchParams};
type Handlers = {[K in Exclude<ApiRoute, 'GET /api/events'>]: (input: Input) => ApiResponse<K>};

export type CliOrderBehavior =
  | {kind: 'queued'}
  | {kind: 'running'}
  | {kind: 'done'; text: string}
  | {kind: 'failed'; text: string; delivered?: boolean}
  | {kind: 'refused'; reason: string};

const DEFAULT_CLI_COMMANDS: CliCommandInfo[] = [
  {name: 'context', about: 'Show current context usage', hint: '', kind: 'builtin'},
  {name: 'compact', about: 'Compact conversation history', hint: '[instructions]', kind: 'builtin'},
  {name: 'code-review', about: 'Review changed code', hint: '[focus]', kind: 'builtin'},
];

/** chunks above 1 streams a reply: one item that grows over that many snapshots, as Antigravity's does. */
/** askAgents: the question about automatic agent updates is still open. */
export async function startFakeApi({scenario, port = 0, staticRoot, replyMs = 300, chunks = 1, askAgents = false, agents = [], preparing, reply: replyText, localReply, cliCommands, cliOrder}:
  {scenario: Scenario; port?: number; staticRoot?: string; replyMs?: number; chunks?: number; askAgents?: boolean; agents?: AgentInfo[];
    preparing?: TaskView['preparing']; reply?: (text: string) => string; localReply?: (text: string) => string;
    cliCommands?: CliCommandInfo[] | ((task: TaskView) => CliCommandInfo[] | {error: string});
    cliOrder?: (order: {role: string; text: string; command: CliCommand; task: TaskView | undefined; goal: GoalView}) => CliOrderBehavior}) {
  if (!SCENARIOS.includes(scenario)) throw Error('알 수 없는 시나리오입니다: ' + SCENARIOS.join(', '));
  const token = randomBytes(32).toString('hex'), started = Date.now(), state = projects(scenario, started);
  const streams = new Set<ServerResponse>(), sockets = new WebSocketServer({noServer: true, maxPayload: 16384, handleProtocols: () => 'agent-world'});
  const terminalSockets = new WebSocketServer({noServer: true, maxPayload: 16384, handleProtocols: () => 'agent-world'});
  const emit = (event: AppEvent) => {for (const res of streams) res.write(`event: ${APP_EVENT}\ndata: ${JSON.stringify(event)}\n\n`);};

  // ---- Projects
  const find = (id: string) => state.get(id) ?? fail(404, 'NOT_FOUND', '프로젝트를 찾을 수 없습니다.');
  const view = (p: ProjectState): ProjectInfo => ({...p.info, team: teamSummary(p.org)});
  const announceProject = (p: ProjectState) => {emit({type: 'project', project: p.info.id}); return view(p);};
  const projectName = (value: unknown) => text(value, 80) ? value.trim() : fail(400, 'INVALID', '이름은 1자에서 80자로 입력하세요.');
  const folder = (value: unknown, self?: string): string => {
    const root = normalizeProjectRoot(value);
    if (root === null) fail(400, 'INVALID', '폴더의 절대 경로를 입력하세요.');
    if ([...state.values()].some(p => p.info.id !== self && normalizeProjectRoot(p.info.rootCwd) === root))
      fail(409, 'DUPLICATE', '이미 등록한 폴더입니다.');
    return value as string;
  };

  // ---- Goals
  const goalOf = (p: ProjectState, id: string) => p.goals.find(g => g.id === id) ?? fail(404, 'NOT_FOUND', '목표를 찾을 수 없습니다.');
  const taskOf = (g: GoalView, id: string) => g.tasks.find(t => t.id === id) ?? fail(404, 'NOT_FOUND', '과제를 찾을 수 없습니다.');
  const moved = (p: ProjectState, g: GoalView) => {for (const t of g.tasks) t.agents = acting(t.status, t.agents, t.preparing); emit({type: 'goal', project: p.info.id, goal: g.id, status: g.status}); return {id: g.id, status: g.status};};
  const setPreparing = (step: TaskView['preparing'] | null, reason: string | null = null) => {
    for (const p of state.values()) for (const g of p.goals) {
      const t = g.tasks.find(x => x.status === 'running' && x.container);
      if (!t) continue;
      if (step !== null) {t.preparing = step; t.reason = null;}
      else {delete t.preparing; t.reason = reason;}
      moved(p, g);
      return;
    }
  };
  if (preparing !== undefined) setPreparing(preparing);
  const target = (params: Record<string, string>) => {
    const p = find(params.id!), g = goalOf(p, params.goal!);
    return {p, g};
  };
  const active: GoalStatus[] = ['planning', 'queued', 'running', 'waiting', 'needs-user', 'landing'];
  const finish = (g: GoalView) => {
    if (g.tasks.every(t => taskSucceeded(t.status))) {g.status = 'done'; g.summary = '모두 반영했습니다.';}
    else if (g.tasks.every(t => taskSucceeded(t.status) || t.status === 'unchecked')) g.status = 'unchecked';
    else g.status = g.tasks.some(t => t.status === 'needs-user') ? 'needs-user' : 'running';
  };

  function stats(tasks: TaskView[]): RoiStats {
    const known = tasks.filter(t => t.status === 'applied' || t.status === 'failed'), passed = known.filter(t => t.status === 'applied').length;
    const usd = known.length / 10;
    return {samples: known.length, success: {samples: known.length, rate: known.length ? passed / known.length : null},
      firstPass: {samples: known.length, rate: known.length ? passed / known.length : null},
      costCoverage: {complete: known.length, partial: 0, unknown: 0, minimumUsd: usd},
      costPerSuccess: passed ? usd / passed : null, seconds: '기록 부족', usd: '기록 부족'};
  }

  // ---- Chat: the personal desk chat of backend/runtime.ts
  const desks: Desk[] = defaultDesks(), runIds = new Map<number, string>(), chats = new Map<number, Chat>();
  const terminals: ManagedTerminal[] = [], saved: Saved[] = [], keys = new Set<string>();
  const providers: ProviderInfo[] = [{id: 'claude-code', name: 'Claude Code', available: true, fullAccess: true},
    {id: 'codex', name: 'Codex', available: true, fullAccess: true},
    // One missing AI on first run, so that the screen has a reason to show.
    {id: 'antigravity', name: 'Antigravity', available: scenario !== 'empty', fullAccess: true}];
  let policy: ModelPolicy = {version: APP_DEFAULTS.version}, revision = 1;
  if (scenario !== 'empty') saved.push({id: '00000000-0000-4000-8000-0000000000c1', deskId: 0, provider: 'claude-code', cwd: chatFolder,
    customName: null, lastUsedAt: at, session: '00000000-0000-4000-8000-0000000000d1',
    entries: [{kind: 'user', text: '배포 순서를 알려 줘'}, {kind: 'assistant', text: '검사, 커밋, 배포 순서입니다.'}]});
  if (saved[0]) Object.assign(desks[0]!, {provider: 'claude-code', projectCwd: chatFolder, conversationId: saved[0].id});

  // ---- Settings screen, shaped like backend/onboarding.ts and the usage-limits route
  const since = new Date(started).toISOString();
  let onboarding: OnboardingState | null = scenario === 'empty' ? null
    : {selectedAgents: ['claude-code', 'codex', 'antigravity'], firstSetupCompleted: true};
  const logins: Record<ProviderId, AuthStatus> = {'claude-code': 'authenticated',
    codex: scenario === 'empty' ? 'loggedOut' : 'authenticated', antigravity: 'authenticated'};
  let loginTerminal: 'none' | 'waiting' | 'open' = 'none', connecting: ReturnType<typeof setTimeout> | undefined;
  const isProvider = (value: unknown): value is ProviderId => providers.some(p => p.id === value);
  function auth(operation: 'status' | 'login' | 'logout', body: unknown): ApiResponse<'POST /api/workplace/auth/status'> {
    const input = (body ?? {}) as Record<string, unknown>, provider = input.provider;
    if (Object.keys(input).length !== 1 || !isProvider(provider)) return {ok: false, error: 'invalid'};
    const antigravity = provider === 'antigravity';
    if (antigravity && loginTerminal !== 'none') return {ok: false, error: 'busy'};
    if (antigravity && operation === 'logout') return {ok: true, provider, status: 'unknown', action: 'guide', guide: 'agy-logout-manual'};
    if (!providers.find(p => p.id === provider)!.available) return {ok: true, provider, status: 'unavailable'};
    if (antigravity && operation === 'login') {
      loginTerminal = 'waiting';
      // A page that never connects frees the login, as AuthTerminal in backend/runtime.ts does.
      connecting = setTimeout(() => {loginTerminal = 'none';}, 30_000).unref();
      return {ok: true, provider, status: 'unknown', action: 'terminal'};
    }
    if (operation !== 'status') logins[provider] = operation === 'login' ? 'authenticated' : 'loggedOut';
    return {ok: true, provider, status: logins[provider]};
  }
  // The accounts list, shaped like backend/account-usage.ts.
  function aiUsage(now: number): AiUsage[] {
    const held = scenario === 'limit-paused';
    const window = (usedPercent: number, hours: number) => {
      const until = new Date(started + hours * 3600_000).toISOString();
      return scenario === 'empty' ? null : {usedPercent, resetsAt: until, validUntil: until, readAt: new Date(now).toISOString()};
    };
    const account = (number: number, limits: AccountView['limits'], more: Partial<AccountView> = {}): AccountView =>
      ({number, label: number === 1 ? '이 컴퓨터' : '계정 ' + number, limits, inUse: false, ...more});
    const limit = (used: number, hours = 2) => ({fivehour: window(used, hours), weekly: window(30, 72)});
    return [{id: 'claude-code', name: 'Claude', accounts: [account(1, [limit(held ? 100 : 18, held ? 1 : 2)],
      held ? {blockedUntil: new Date(started + 3600_000).toISOString()} : {})]},
      {id: 'codex', name: 'Codex', accounts: [account(1, [limit(42)])]},
      {id: 'antigravity', name: 'Antigravity', accounts: [account(1, [{name: 'Gemini', ...limit(6)}, {rest: true, ...limit(3)}])]}];
  }
  function usageLimits(): ApiResponse<'GET /api/workplace/usage-limits'> {
    const now = Date.now(), tokens = {since, items: [], unavailable: [{source: 'app-pty-agy' as const}, {source: 'supervisor' as const}]};
    if (scenario === 'empty') return {codex: {fivehour: null, weekly: null, status: 'unavailable'}, ais: aiUsage(now), tokens};
    const window = (usedPercent: number, hours: number) =>
      ({usedPercent, resetsAt: new Date(started + hours * 3600_000).toISOString(), readAt: new Date(now).toISOString()});
    const source = (fivehour: number, hours = 2): UsageSource => ({fivehour: window(fivehour, hours), weekly: window(30, 72), status: 'ok'});
    return {codex: source(42), claude: scenario === 'limit-paused' ? source(100, 1) : source(18), ais: aiUsage(now), tokens: {...tokens,
      items: [{source: 'header-chat', model: DEFAULT_MODELS.claude, input: 1200, output: 340, cacheRead: 5000, cacheCreation: 800}]}};
  }

  // ---- Local open models (docs/specs/more-agents.md 2.2, 2.3)
  const gib = (value: number) => Math.round(value * 1024 ** 3);
  const catalog: CatalogModel[] = [
    {id: 'qwen3.5:4b', use: 'summary', maker: 'Alibaba (Qwen)', vision: true,
      summary: {ko: '요약과 분류, 간단한 대화에 맞는 작은 모델입니다. 이미지도 이해합니다.',
        en: 'A small model for summary, triage, and light chat. It also understands images.'},
      released: {date: '2026-02', basis: 'announced'}, parameters: {ko: '40억', en: '4B'},
      korean: {ko: '201개 언어라고만 밝힘', en: 'Only says 201 languages'}, tools: true, context: 262144, bytes: 3_324_173_757,
      license: {name: 'Apache 2.0', note: null},
      scores: [{test: 'MMLU-Pro', label: {ko: '지식', en: 'Knowledge'}, value: '79.1', by: 'Qwen'},
        {test: 'GPQA Diamond', label: {ko: '과학 추론', en: 'Science reasoning'}, value: '76.2', by: 'Qwen'},
        {test: 'LiveCodeBench v6', label: {ko: '코딩 문제', en: 'Coding problems'}, value: '55.8', by: 'Qwen'}],
      downloads: {count: 32_900_000, readAt: '2027-01-01'}, likes: {count: 1486, readAt: '2027-01-01'},
      huggingFace: 'Qwen/Qwen3.5-4B', sources: [], checkedAt: '2027-01-01', coding: {passed: 4, runs: 6}},
    {id: 'qwen3.5:9b', use: 'chat', maker: 'Alibaba (Qwen)', vision: true,
      summary: {ko: '여러 언어로 대화하고 이미지도 이해하는 범용 모델입니다.', en: 'General multilingual chat model that also understands images.'},
      released: {date: '2026-02', basis: 'announced'}, parameters: {ko: '90억', en: '9B'},
      korean: {ko: '201개 언어라고만 밝힘', en: '201 languages claimed'}, tools: true, context: 262144, bytes: gib(6.6),
      license: {name: 'Apache 2.0', note: null},
      scores: [{test: 'MMLU-Pro', label: {ko: '지식', en: 'Knowledge'}, value: '82.5', by: 'Qwen'},
        {test: 'GPQA Diamond', label: {ko: '과학 추론', en: 'Science reasoning'}, value: '81.7', by: 'Qwen'},
        {test: 'SWE-bench Verified', label: {ko: '코드 수정', en: 'Code editing'}, value: '53.2 / 60.0', by: 'Ornith / Xiaomi'}],
      downloads: {count: 32_900_000, readAt: '2027-01-01'}, likes: {count: 2647, readAt: '2027-01-01'},
      huggingFace: 'Qwen/Qwen3.5-9B', sources: [], checkedAt: '2027-01-01', coding: {passed: 4, runs: 6}},
    {id: 'ornith-1.5:9b', use: 'coding', maker: 'Ornith', vision: true,
      summary: {ko: '코드 수정과 도구 사용에 맞춘 모델입니다. 답하기 전에 생각하는 단계를 거칩니다.',
        en: 'Tuned for code editing and tool use, with a reasoning step before answering.'},
      released: {date: '2026-08-19', basis: 'announced'}, parameters: {ko: '90억', en: '9B'},
      korean: null, tools: true, context: 262144, bytes: gib(5.6), license: {name: 'MIT', note: null},
      scores: [{test: 'SWE-bench Verified', label: {ko: '코드 수정', en: 'Code editing'}, value: '70.6', by: 'Ornith'},
        {test: 'Terminal-Bench 2.1', label: {ko: '터미널 작업', en: 'Terminal tasks'}, value: '46.2', by: 'Ornith'},
        {test: 'GPQA Diamond', label: {ko: '과학 추론', en: 'Science reasoning'}, value: '86.4', by: 'Ornith'}],
      downloads: {count: 664_500, readAt: '2027-01-01'}, likes: {count: 630, readAt: '2027-01-01'},
      huggingFace: 'ornith-ai/Ornith-1.5-9B', sources: [], checkedAt: '2027-01-01', coding: {passed: 6, runs: 6}},
    {id: 'lfm3:1.7b', use: 'summary', maker: 'Liquid AI', vision: false,
      summary: {ko: '아주 작은 모델입니다. 만든 곳에서도 긴 코딩 작업과 복잡한 추론에는 권하지 않습니다.',
        en: 'Very small model. Even the maker advises against long coding tasks or complex reasoning.'},
      released: {date: '2026-10-23', basis: 'registered'}, parameters: {ko: '17억', en: '1.7B'},
      korean: {ko: '지원 언어에 있음', en: 'Listed as supported'}, tools: true, context: 262144, bytes: gib(1.7),
      license: {name: 'LFM Open License v1.0', note: {ko: '연 매출 1천만 달러를 넘는 회사는 상업 이용 제한', en: 'Commercial limit above $10M annual revenue'}},
      scores: [{test: 'GPQA Diamond', label: {ko: '과학 추론', en: 'Science reasoning'}, value: '63.4', by: 'Liquid AI'},
        {test: 'SWE-bench Verified', label: {ko: '코드 수정', en: 'Code editing'}, value: '43.4', by: 'Liquid AI'}],
      downloads: {count: 230_200, readAt: '2027-01-01'}, likes: {count: 1586, readAt: '2027-01-01'},
      huggingFace: 'LiquidAI/LFM3-1.7B', sources: [], checkedAt: '2027-01-01', coding: null},
    {id: 'granite4.2:3b', use: 'summary', maker: 'IBM', vision: false,
      summary: {ko: '작고 빠르며 도구 호출을 지원합니다. 다만 우리 한국어 확인 8개 중 2개만 통과해 요약과 분류 추천에서는 뺐습니다.',
        en: 'Small and fast with tool support, but it passed only 2 of 8 of our Korean checks, so it is not recommended for summary and triage.'},
      released: {date: '2026-08-25', basis: 'announced'}, parameters: {ko: '37억', en: '3.7B'},
      korean: {ko: '지원 언어에 있음', en: 'Listed as supported'}, tools: true, context: 131072, bytes: gib(2.2),
      license: {name: 'Apache 2.0', note: null},
      scores: [{test: 'MMLU-Pro', label: {ko: '지식', en: 'Knowledge'}, value: '67.8', by: 'IBM'},
        {test: 'LiveCodeBench v6', label: {ko: '코딩 문제', en: 'Coding'}, value: '69.7', by: 'IBM'}],
      downloads: {count: 480_200, readAt: '2027-01-01'}, likes: {count: 155, readAt: '2027-01-01'},
      huggingFace: 'ibm-granite/granite-4.2-3b', sources: [], checkedAt: '2027-01-01', coding: {passed: 2, runs: 6}},
    {id: 'gemma4:e4b', use: 'chat', maker: 'Google DeepMind', vision: true,
      summary: {ko: '개인 기기에서 쓰도록 만든 모델로 이미지를 이해합니다.', en: 'Built for personal devices and understands images.'},
      released: {date: '2026-03-31', basis: 'announced'}, parameters: {ko: '45억(실효)', en: '4.5B effective'},
      korean: {ko: '140개 이상 언어라고만 밝힘', en: '140+ languages claimed'}, tools: true, context: 131072, bytes: gib(6.6),
      license: {name: 'Apache 2.0', note: null},
      scores: [{test: 'MMLU-Pro', label: {ko: '지식', en: 'Knowledge'}, value: '69.4', by: 'Google'},
        {test: 'LiveCodeBench v6', label: {ko: '코딩 문제', en: 'Coding'}, value: '52.0', by: 'Google'},
        {test: 'GPQA Diamond', label: {ko: '과학 추론', en: 'Science reasoning'}, value: '58.6', by: 'Google'}],
      downloads: {count: 33_000_000, readAt: '2027-01-01'}, likes: {count: 2220, readAt: '2027-01-01'},
      huggingFace: 'google/gemma-4-E4B-it', sources: [], checkedAt: '2027-01-01', coding: null},
    {id: 'mimo-v2.6:9b', use: 'coding', maker: 'Xiaomi', vision: true,
      summary: {ko: 'Qwen3.5 9B를 바탕으로 코딩과 화면 보고 코드 만들기를 더 학습한 모델입니다.',
        en: 'Built on Qwen3.5 9B with extra training for coding and UI-to-code.'},
      released: {date: '2026-09-21', basis: 'registered'}, parameters: {ko: '90억', en: '9B'},
      korean: null, tools: true, context: 262144, bytes: gib(6.6), license: {name: 'MIT', note: null},
      scores: [{test: 'SWE-bench Verified', label: {ko: '코드 수정', en: 'Code editing'}, value: '61.1', by: 'Xiaomi'},
        {test: 'Terminal-Bench 2.1', label: {ko: '터미널 작업', en: 'Terminal tasks'}, value: '37.1', by: 'Xiaomi'}],
      downloads: {count: 330_000, readAt: '2027-01-01'}, likes: {count: 720, readAt: '2027-01-01'},
      huggingFace: 'XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B', sources: [], checkedAt: '2027-01-01', coding: null},
    {id: 'gpt-oss:20b', use: 'coding', maker: 'OpenAI', vision: false,
      summary: {ko: '추론과 도구 사용에 강하고 생각하는 정도를 세 단계로 고를 수 있습니다.',
        en: 'Strong at reasoning and tool use with three configurable reasoning levels.'},
      released: {date: '2025-08-05', basis: 'announced'}, parameters: {ko: '210억 중 36억씩 사용', en: '21B (3.6B active)'},
      korean: {ko: '주로 영어로 학습', en: 'Mostly English'}, tools: true, context: 131072, bytes: gib(14),
      license: {name: 'Apache 2.0', note: null},
      scores: [{test: 'MMLU-Pro', label: {ko: '지식', en: 'Knowledge'}, value: '74.8', by: 'Qwen'},
        {test: 'GPQA Diamond', label: {ko: '과학 추론', en: 'Science reasoning'}, value: '71.5', by: 'Qwen'}],
      downloads: {count: 17_300_000, readAt: '2027-01-01'}, likes: {count: 5409, readAt: '2027-01-01'},
      huggingFace: 'openai/gpt-oss-20b', sources: [], checkedAt: '2027-01-01', coding: null},
    {id: 'qwen3.8:27b', use: 'coding', maker: 'Alibaba (Qwen)', vision: true,
      summary: {ko: '코딩과 오래 걸리는 작업을 강화한 모델입니다. 이미지와 영상도 이해합니다.',
        en: 'Strengthened for coding and long tasks; understands images and video.'},
      released: {date: '2026-08', basis: 'announced'}, parameters: {ko: '270억', en: '27B'},
      korean: null, tools: true, context: 262144, bytes: gib(18), license: {name: 'Apache 2.0', note: null},
      scores: [{test: 'GPQA Diamond', label: {ko: '과학 추론', en: 'Science reasoning'}, value: '89.2', by: 'Qwen'},
        {test: 'SWE-bench Pro', label: {ko: '어려운 코드 수정', en: 'Hard code editing'}, value: '61.7', by: 'Qwen'}],
      downloads: {count: 9_900_000, readAt: '2027-01-01'}, likes: {count: 21734, readAt: '2027-01-01'},
      huggingFace: 'Qwen/Qwen3.8-27B', sources: [], checkedAt: '2027-01-01', coding: null},
    {id: 'gpt-oss:120b', use: 'coding', maker: 'OpenAI', vision: false,
      summary: {ko: '큰 추론 모델입니다. 일반 노트북에서는 돌리기 어렵습니다.',
        en: 'Large reasoning model that is hard to run on a typical laptop.'},
      released: {date: '2025-08-05', basis: 'announced'}, parameters: {ko: '1,170억 중 51억씩 사용', en: '117B (5.1B active)'},
      korean: {ko: '주로 영어로 학습', en: 'Mostly English'}, tools: true, context: 131072, bytes: gib(65),
      license: {name: 'Apache 2.0', note: null},
      scores: [{test: 'MMLU-Pro', label: {ko: '지식', en: 'Knowledge'}, value: '80.8', by: 'Qwen'},
        {test: 'GPQA Diamond', label: {ko: '과학 추론', en: 'Science reasoning'}, value: '80.1', by: 'Qwen'}],
      downloads: {count: 17_300_000, readAt: '2027-01-01'}, likes: {count: 5562, readAt: '2027-01-01'},
      huggingFace: 'openai/gpt-oss-120b', sources: [], checkedAt: '2027-01-01', coding: null},
  ];
  const fitOf = (need: number): Fit => need <= gib(6) ? 'good' : need <= gib(10) ? 'fair' : need <= gib(26) ? 'slow' : 'hard';
  const ollamaReady = scenario !== 'empty';
  const modelRows: ModelRow[] = catalog.map(info => {
    const needBytes = info.bytes + gib(1.8);
    const installed = ollamaReady && (info.id === 'granite4.2:3b' || info.id === 'ornith-1.5:9b')
      ? {bytes: info.bytes, vision: info.vision, tools: info.tools ?? false, context: info.context} : null;
    const measured = installed && info.id === 'granite4.2:3b'
      ? {at: '2027-01-01T08:00:00.000Z', tokensPerSecond: 93, gpuPercent: 100, context: 32768, tools: {passed: 2, of: 2}}
      : installed && info.id === 'ornith-1.5:9b'
      ? {at: '2027-01-01T08:15:00.000Z', tokensPerSecond: 28, gpuPercent: 76, context: 32768, tools: {passed: 6, of: 6}} : null;
    return {id: info.id, server: 'ollama', info, installed, fit: fitOf(needBytes), needBytes,
      usedBy: installed && info.id === 'ornith-1.5:9b' ? [{project: '쇼핑몰', team: 'web'}] : [],
      download: null, testing: false, testError: null, measured};
  });
  if (ollamaReady) modelRows.push({
    id: 'lmstudio-community/qwen3-4b', server: 'lmstudio', info: null,
    installed: {bytes: gib(2.8), vision: false, tools: true, context: 32768},
    fit: 'good', needBytes: gib(4.6), usedBy: [], download: null, testing: false, testError: null, measured: null,
  });
  const modelTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const localChats = new Map<string, LocalChatView>();
  const localChat = (id: string | undefined) => localChats.get(id!) ?? fail(404, 'NOT_FOUND', '저장된 대화를 찾을 수 없습니다.');
  const localItem = ({id, kind, customName, title, lastUsedAt, unreadable, busy}: LocalChatView) =>
    ({id, kind, customName, title, lastUsedAt, unreadable, busy});
  const modelsView = (): ModelsView => ({
    pc: {gpu: {name: 'RTX 5060 Laptop', total: gib(8), free: gib(6)}, memory: gib(31), diskFree: gib(618)},
    servers: [
      {id: 'ollama', state: ollamaReady ? 'ready' : 'missing', version: ollamaReady ? '0.12.0' : null},
      {id: 'lmstudio', state: ollamaReady ? 'ready' : 'missing', version: ollamaReady ? '0.3.20' : null},
    ],
    recommended: [
      {use: 'chat', model: 'qwen3.5:9b', why: {ko: '이미지도 볼 수 있는 대화용입니다. 일부가 일반 메모리로 넘어갈 수 있습니다.',
        en: 'General chat model with image understanding. Part of it may use normal memory.'}},
      {use: 'summary', model: 'qwen3.5:4b', why: {ko: '그래픽 메모리에 모두 들어갑니다.',
        en: 'It fits entirely in graphics memory.'}},
      {use: 'coding', model: 'ornith-1.5:9b', why: {ko: '이 컴퓨터에서 작은 코딩 과제 6번을 모두 해냈습니다. 일부는 일반 메모리를 씁니다.',
        en: 'Passed all 6 small coding tasks on this computer. Uses some normal memory.'}},
    ],
    models: structuredClone(modelRows),
  });
  const modelName = (body: unknown, keys = ['model']) => {
    const input = fields(body, keys);
    if (!text(input.model, 200)) return fail(400, 'INVALID', '모델 이름을 입력하세요.');
    return {input, name: input.model.trim()};
  };
  const requireOllama = () => {if (!ollamaReady) fail(409, 'NO_SERVER', 'Ollama가 설치되어 있지 않거나 실행 중이 아닙니다.');};

  function snapshot(): RuntimeSnapshot {
    const list = structuredClone(desks);
    for (const desk of list) {
      if (!desk.provider || !desk.projectCwd) continue;
      if (!runIds.has(desk.id)) runIds.set(desk.id, randomUUID());
      const chat = chats.get(desk.id);
      desk.chat = {runId: runIds.get(desk.id)!, state: !chat ? 'idle' : chat.running ? 'running' : 'stopped', busy: !!chat?.busy,
        items: structuredClone(chat?.items ?? []), reason: chat?.reason ?? ''};
    }
    return {projects: [...state.values()].map(({info}) => ({id: info.id, name: info.name, rootCwd: info.rootCwd})),
      desks: list, terminals: structuredClone(terminals), providers: structuredClone(providers), defaultCwd: chatFolder, approvals: [], approvalNotices: {}};
  }
  const send = (socket: WebSocket) => {if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type: 'snapshot', snapshot: snapshot()}));};
  const changed = () => {for (const socket of sockets.clients) send(socket);};
  const deskOf = (id: unknown) => desks.find(d => d.id === id) ?? refuse('개인 책상을 확인해 주세요.');
  const running = (input: Record<string, unknown>) => {
    const desk = deskOf(input.deskId), chat = chats.get(desk.id);
    if (runIds.get(desk.id) !== input.runId) refuse('책상의 현재 실행 ID를 확인해 주세요.');
    return chat?.running ? {desk, chat} : refuse('실행 중인 개인 대화가 없어요.');
  };
  const key = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]{16,100}$/.test(value) ? value : refuse('중복 방지 키를 확인해 주세요.');
  // A repeated key with the same request answers as the first time, like backend/runtime.ts.
  const answered = new Map<string, {hash: string; value: unknown}>();
  function replay<T>(route: string, input: Record<string, unknown>, message: string, run: () => T): T {
    const name = `${route}:${key(input.key)}`, hash = hashOf(JSON.stringify(input)), previous = answered.get(name);
    if (previous) return previous.hash === hash ? previous.value as T : refuse(message);
    const value = run();
    answered.set(name, {hash, value});
    return value;
  }
  function halt(deskId: number) {
    const chat = chats.get(deskId);
    if (!chat) return;
    clearTimeout(chat.timer);
    Object.assign(chat, {running: false, busy: false, reason: '사용자가 중지했어요'});
    for (const terminal of terminals) if (terminal.deskId === deskId && terminal.state === 'running') Object.assign(terminal, {state: 'exited', exitCode: 0});
  }
  const stateKey = (row: Saved) => createHash('sha256').update(JSON.stringify([row.id, row.deskId, row.provider, row.cwd, row.session])).digest('base64url');
  const item = (row: Saved): ConversationItem => ({id: row.id, kind: 'personal', projectId: null, deskId: row.deskId, provider: row.provider,
    cwd: row.cwd, customName: row.customName, lastUsedAt: row.lastUsedAt, stateKey: stateKey(row), sessionCount: 1,
    historySupported: row.provider !== 'antigravity',
    linked: conversationLinked({id: row.id, kind: 'personal', projectId: null, deskId: row.deskId, provider: row.provider, cwd: row.cwd,
      customName: row.customName, lastUsedAt: row.lastUsedAt, sessions: []}, desks, [])});
  const conversation = (id: string) => saved.find(c => c.id === id) ?? fail(404, 'NOT_FOUND', '저장된 대화를 찾을 수 없어요.');
  function modelSettings(): ModelSettingsView {
    return {available: true, file: 'app-data', policy: structuredClone(policy), catalog: CATALOG, efforts: EFFORTS, workTypes: WORK_TYPES,
      defaultByWorkType: DEFAULT_BY_WORK_TYPE, next: {claude: resolveModel({agent: 'claude', policy}), codex: resolveModel({agent: 'codex', policy}),
        antigravity: resolveModel({agent: 'antigravity', policy}),
        header: Object.fromEntries(WORK_TYPES.map(workType => [workType, resolveModel({agent: 'claude', workType, policy})])) as ModelSettingsView['next']['header']}};
  }

  // ---- Agent programs, shaped like backend/agent-updates.ts. One of them waits for a program outside the app.
  let consent: boolean | null = askAgents ? null : false;
  const programs: AgentUpdatesView['programs'] = ([['claude', 'Claude Code', '2.1.358', 'claude update'],
    ['codex', 'Codex', '0.179.0', 'codex update'], ['antigravity', 'Antigravity', '1.6.7', 'agy update']] as const).map(([id, name, version, manual]) =>
    ({id, name, version, available: id === 'codex' ? '0.180.0' : null, checkedAt: since, status: id === 'codex' ? 'waiting' : 'latest',
      reason: id === 'codex' ? 'outside' : null, holders: id === 'codex' ? ['codex.exe (Code.exe)'] : [], automatic: true, untested: false, manual,
      openUpdate: id === 'codex'}));
  const containers: AgentUpdatesView['containers'] = {claude: '2.1.358', codex: '0.180.0', available: {claude: '2.1.360', codex: '0.180.0'},
    status: 'failed', reason: 'nothing', checkedAt: since};
  const agentUpdates = (): AgentUpdatesView => structuredClone({consent, programs, containers});
  const handlers: Handlers = {
    'GET /api/agents': () => ({agents: structuredClone(agents)}),
    'GET /api/bootstrap': () => ({token, workplace: true}),
    'GET /api/projects': () => ({projects: [...state.values()].map(view)}),
    'POST /api/projects': ({body}) => {
      const input = fields(body, ['name', 'rootCwd']), name = projectName(input.name), rootCwd = folder(input.rootCwd);
      if (state.size >= 32) fail(409, 'LIMIT', '프로젝트는 32개까지 만들 수 있습니다.');
      const p: ProjectState = {org: null, revision: 0, goals: [], changes: new Map(), info: {id: randomUUID(), name, rootCwd,
        pinned: false, git: {state: 'none'}, instructions: '', setup: null, check: null, suggestedCheck: null}};
      state.set(p.info.id, p);
      return announceProject(p);
    },
    'PATCH /api/projects/:id': ({params, body}) => {
      const p = find(params.id!), input = fields(body, ['name', 'rootCwd', 'pinned', 'instructions', 'setup', 'check']), next = {...p.info};
      if ('name' in input) next.name = projectName(input.name);
      if ('rootCwd' in input) next.rootCwd = folder(input.rootCwd, p.info.id);
      if ('pinned' in input) next.pinned = typeof input.pinned === 'boolean' ? input.pinned : fail(400, 'INVALID', '고정 여부를 확인하세요.');
      if ('instructions' in input) next.instructions = typeof input.instructions === 'string' && input.instructions.length <= 20000
        ? input.instructions : fail(400, 'INVALID', '지침은 2만 자까지 입력하세요.');
      for (const name of ['setup', 'check'] as const) if (name in input) {
        const value = input[name];
        next[name] = value === null || command(value) ? value : fail(400, 'INVALID', '명령을 확인하세요.');
      }
      p.info = next;
      return announceProject(p);
    },
    'POST /api/projects/:id/git': ({params, body}) => {
      const p = find(params.id!), input = fields(body, ['action', 'goal']);
      if (input.action === 'init') {
        if (p.info.git.state === 'ready') fail(409, 'GIT_READY', '이미 변경 기록이 있습니다.');
        p.info.git = {state: 'ready', branch: 'main', dirty: false};
      } else if (input.action === 'land') {
        const g = goalOf(p, String(input.goal));
        if (!g.hold) fail(409, 'NOT_HELD', '보관 중인 결과가 없습니다.');
        g.hold = null; g.reason = null;
        finish(g);
        if (p.info.git.state === 'ready') p.info.git = {...p.info.git, dirty: false};
        moved(p, g);
      } else fail(400, 'INVALID', '요청 항목을 확인하세요.');
      return announceProject(p);
    },
    'GET /api/projects/:id/org': ({params}) => {
      const p = find(params.id!), org = p.org;
      return {org: structuredClone(org), revision: org ? 'rev-' + p.revision : null,
        limits: Object.fromEntries((org?.tenants ?? []).flatMap(t => t.teams.map(t => [t.id, effectiveLimits(org as Org, t.id)]))),
        warnings: org ? validateOrg(org as Org).warnings : []};
    },
    'PUT /api/projects/:id/org': ({params, body}) => {
      const p = find(params.id!), input = fields(body, ['org', 'revision']);
      if (!input.org || typeof input.org !== 'object' || (input.revision !== null && typeof input.revision !== 'string'))
        fail(400, 'INVALID', '설정과 버전을 보내 주세요.');
      let issue: string | undefined;
      try {issue = checkOrg(input.org)[0]?.message;} catch {issue = '';}
      if (issue !== undefined) fail(400, 'ORG_INVALID', `설정 내용을 확인하세요. ${issue}`.trim());
      if (input.revision !== (p.org ? 'rev-' + p.revision : null)) fail(409, 'ORG_CONFLICT', '저장 충돌이 발생했습니다. 설정을 다시 읽고 시도하세요.');
      p.org = structuredClone(input.org as AppOrg);
      p.revision++;
      emit({type: 'org', project: p.info.id});
      return {org: structuredClone(p.org), revision: 'rev-' + p.revision};
    },
    'GET /api/projects/:id/goals': ({params}) => ({goals: find(params.id!).goals}),
    'POST /api/projects/:id/goals': ({params, body}) => {
      const p = find(params.id!), input = fields(body, ['tenant', 'text', 'check', 'limits']);
      if (!p.org) fail(409, 'ORG_MISSING', '팀을 먼저 구성하세요.');
      const tenant = p.org!.tenants.find(t => t.id === input.tenant);
      if (!tenant || !text(input.text, 20000) || (input.check !== undefined && !command(input.check))) fail(400, 'INVALID', '목표와 검사 명령을 확인하세요.');
      if (p.info.git.state !== 'ready' && tenant!.teams.some(usesContainer)) fail(409, 'NOT_GIT', '컨테이너 팀은 변경 기록이 필요합니다. 먼저 시작하세요.');
      const g = goal(randomUUID().slice(0, 8), 'planning', [], {text: input.text as string});
      p.goals.push(g);
      return moved(p, g);
    },
    'GET /api/projects/:id/goals/:goal': ({params}) => target(params).g,
    'POST /api/projects/:id/goals/:goal/answer': ({params, body}) => {
      const {p, g} = target(params), input = fields(body, ['text']);
      if (g.tasks.some(t => t.status === 'needs-user')) fail(409, 'DECISION_PENDING', '과제의 승인 결정을 기다리는 중입니다.');
      if (g.status !== 'needs-user' || !g.question) fail(409, 'NOT_RUNNING', '답을 기다리는 질문이 없습니다.');
      if (!text(input.text, 4000)) fail(400, 'INVALID', '답을 입력하세요.');
      g.status = g.tasks.length ? 'running' : 'planning'; g.question = null;
      return moved(p, g);
    },
    'POST /api/projects/:id/goals/:goal/stop': ({params, body}) => {
      const {p, g} = target(params);
      fields(body, []);
      if (!active.includes(g.status)) fail(409, 'NOT_RUNNING', '실행 중인 목표가 아닙니다.');
      Object.assign(g, {status: 'stopped', reason: '사용자가 정지했습니다.', question: null, queued: null, limit: null}); // a kept result stays (3.3)
      for (const t of g.tasks) if (['queued', 'running', 'waiting', 'paused', 'needs-user', 'landing'].includes(t.status)) {
        Object.assign(t, {status: 'stopped', reason: '사용자가 정지했습니다.', queued: null});
        delete t.preparing;
        if (t.container && t.approval?.status === 'needs-user') t.approval = null;
      }
      return moved(p, g);
    },
    'POST /api/projects/:id/goals/:goal/resume': ({params, body}) => {
      const {p, g} = target(params);
      fields(body, []);
      if (g.status !== 'stopped') fail(409, 'NOT_RESUMABLE', '이어갈 수 없는 목표입니다.');
      Object.assign(g, {status: g.hold ? 'needs-user' : g.tasks.length ? 'running' : 'planning', reason: null, limit: null});
      for (const t of g.tasks) if (t.status === 'stopped') Object.assign(t, {status: 'running', reason: null, startedAt: t.startedAt ?? new Date().toISOString()});
      return moved(p, g);
    },
    'POST /api/projects/:id/goals/:goal/orders': ({params, body}) => {
      const {p, g} = target(params), input = fields(body, ['role', 'text', 'command']);
      const top = p.org?.tenants.find(t => t.topCoordinator.id === input.role);
      const known = !!top || p.org?.tenants.some(t => t.teams.some(x => [x.coordinator, ...x.members].some(r => r?.id === input.role)));
      if (!known || !text(input.text, 4000)) fail(400, 'INVALID', '보낼 대상과 내용을 확인하세요.');
      const theirs = g.tasks.filter(t => t.agents.some(a => a.role === input.role)), current = theirs.find(t => t.status === 'running');
      if (input.command !== undefined) {
        const raw = fields(input.command, ['name', 'args']);
        if (!text(raw.name, 200) || typeof raw.args !== 'string' || raw.args.length > 4000) return fail(400, 'INVALID', '명령어를 확인하세요.');
        const cmd: CliCommand = {name: raw.name.trim(), args: raw.args};
        const behavior: CliOrderBehavior = cliOrder
          ? cliOrder({role: input.role as string, text: input.text as string, command: cmd, task: current ?? theirs.at(-1), goal: g})
          : current && !current.container && current.agents.some(a => a.role === input.role && a.cli === 'claude')
            ? {kind: 'done', text: cmd.name === 'context'
              ? '## Context Usage\n\n| Category | Tokens | Percentage |\n| --- | --- | --- |\n| System prompt | 3.2k | 1.6% |\n| Messages | 18.4k | 9.2% |'
              : `/${cmd.name} 완료`}
            : {kind: 'refused', reason: '지금은 명령어를 실행할 수 없습니다.'};
        if (behavior.kind === 'refused') return {delivered: false, reason: behavior.reason};
        const entry: OrderView = behavior.kind === 'queued'
          ? {role: input.role as string, text: input.text as string, command: cmd, at: new Date().toISOString(), delivered: false, reason: '다음 차례에 전달합니다.'}
          : behavior.kind === 'running'
          ? {role: input.role as string, text: input.text as string, command: cmd, at: new Date().toISOString(), delivered: true, reason: null}
          : behavior.kind === 'done'
          ? {role: input.role as string, text: input.text as string, command: cmd, at: new Date().toISOString(), delivered: true, reason: null, result: {ok: true, text: behavior.text}}
          : {role: input.role as string, text: input.text as string, command: cmd, at: new Date().toISOString(), delivered: behavior.delivered ?? true, reason: null, result: {ok: false, text: behavior.text}};
        ((current ?? theirs.at(-1))?.orders ?? g.orders).push(entry);
        moved(p, g);
        return behavior.kind === 'queued' ? {delivered: false, reason: '다음 차례에 전달합니다.'} : {delivered: true};
      }
      const delivered = top ? active.includes(g.status) : !!current, reason = delivered ? null : '지금 일하고 있지 않아 전달하지 못했습니다.';
      // Kept with the running task, else with the role's latest one; with the goal when there is no such task (the top has none).
      ((current ?? theirs.at(-1))?.orders ?? g.orders).push({role: input.role as string, text: input.text as string, at: new Date().toISOString(), delivered, reason});
      moved(p, g);
      return delivered ? {delivered} : {delivered, reason: reason!};
    },
    'POST /api/projects/:id/goals/:goal/tasks/:task/decision': ({params, body}) => {
      const {p, g} = target(params), t = taskOf(g, params.task!), input = fields(body, ['decision', 'hash']);
      if ((input.decision !== 'approve' && input.decision !== 'reject') || typeof input.hash !== 'string') fail(400, 'INVALID', '결정과 해시를 확인하세요.');
      if (!t.container || t.status !== 'needs-user') fail(409, 'NO_APPROVAL', '승인을 기다리는 과제가 아닙니다.');
      if (input.hash !== t.hash) fail(409, 'HASH_MISMATCH', '보여 준 결과와 다릅니다. 다시 확인하세요.');
      const ok = input.decision === 'approve';
      Object.assign(t, {status: ok ? 'applied' : 'failed', reason: ok ? null : '사용자가 반려했습니다.', endedAt: new Date().toISOString(),
        approval: {status: ok ? 'approved' : 'rejected', level: 'human', by: 'user', reason: ok ? '사용자가 승인했습니다.' : '사용자가 반려했습니다.'}});
      for (const next of g.tasks.filter(x => x.status === 'pending' && x.after.includes(t.id)))
        Object.assign(next, ok ? {status: 'running', startedAt: new Date().toISOString()} : {status: 'blocked', reason: '선행 과제가 끝나지 않아 멈췄습니다.'});
      if (ok) finish(g);
      else Object.assign(g, {status: 'failed', reason: '과제를 반려했습니다.'});
      return moved(p, g);
    },
    'POST /api/projects/:id/goals/:goal/tasks/:task/model': ({params, body}) => {
      const {p, g} = target(params), t = taskOf(g, params.task!), input = fields(body, ['role', 'model', 'effort', 'context', 'handoff']);
      const agent = t.agents.find(a => a.role === input.role) ?? fail(400, 'INVALID', '역할과 모델을 확인하세요.');
      const handoff = input.handoff === 'claude' || input.handoff === 'codex' ? input.handoff : undefined;
      if (input.handoff !== undefined && !handoff) fail(400, 'INVALID', '역할과 모델을 확인하세요.');
      if (!validateModelId(handoff ?? agent.cli, input.model).ok) fail(400, 'INVALID', '역할과 모델을 확인하세요.');
      if (!['running', 'waiting', 'paused'].includes(t.status)) fail(409, 'NOT_RUNNING', '실행 중인 과제가 아닙니다.');
      agent.model = input.model as string;
      if (input.effort !== undefined) agent.effort = input.effort as string;
      if (handoff) agent.cli = handoff;
      return moved(p, g);
    },
    'GET /api/projects/:id/goals/:goal/tasks/:task/changes': ({params}) => {
      const {p, g} = target(params);
      return p.changes.get(taskOf(g, params.task!).id) ?? {hash: null, files: [], diff: '', truncated: false};
    },
    'GET /api/projects/:id/goals/:goal/tasks/:task/commands': ({params}) => {
      const {g} = target(params), t = taskOf(g, params.task!);
      const eligible = t.agents.some(a => a.cli === 'claude');
      if (!eligible) return {commands: []};
      if (typeof cliCommands === 'function') {
        const answer = cliCommands(t);
        if (!Array.isArray(answer)) return fail(500, 'INTERNAL', answer.error);
        return {commands: structuredClone(answer)};
      }
      return {commands: structuredClone(cliCommands ?? DEFAULT_CLI_COMMANDS)};
    },
    'GET /api/projects/:id/roi': ({params, query}) => {
      const tasks = find(params.id!).goals.flatMap(g => g.tasks), all = stats(tasks);
      const hourly = query.has('hourlyValue') ? Number(query.get('hourlyValue')) : undefined;
      if (hourly !== undefined && !(Number.isFinite(hourly) && hourly > 0)) fail(400, 'INVALID', '시간당 가치는 양수로 입력하세요.');
      return {...all, costLabel: 'API 정가로 환산한 값', breakEvenMinutes: all.costPerSuccess !== null && hourly ? all.costPerSuccess / hourly * 60 : null,
        difficulty: {low: stats([]), medium: stats(tasks), high: stats([])}, partial: false,
        coordinator: {calls: 0, usd: 0, unknown: 0}, skipped: 0};
    },
    'GET /api/workplace': snapshot,
    'POST /api/workplace/desk-chat/prepare': ({body}) => {
      const input = fields(body, ['deskId', 'provider', 'cwd', 'displayName', 'key', 'expected']);
      return replay('prepare', input, '같은 키로 다른 설정을 저장할 수 없어요.', () => {
        const desk = deskOf(input.deskId), expected = (input.expected ?? {}) as Record<string, unknown>;
        snapshot(); // assigns the run ids the client has seen
        const current = {provider: desk.provider ?? null, cwd: desk.projectCwd ?? null, projectId: desk.projectId ?? null,
          terminalId: desk.terminalId ?? null, runId: runIds.get(desk.id) ?? null};
        if (Object.entries(current).some(([name, value]) => expected[name] !== value))
          fail(409, 'TARGET_CHANGED', '대화 대상이 바뀌었어요. 대화 목록을 다시 확인해 주세요.');
        const provider = providers.find(p => p.id === input.provider && p.available) ?? refuse('설치된 CLI를 선택해 주세요.');
        const root = normalizeProjectRoot(input.cwd) ?? refuse('실재하는 작업 폴더를 선택해 주세요.');
        if ([...state.values()].some(p => normalizeProjectRoot(p.info.rootCwd) === root)) refuse('개인 책상과 폴더를 선택해 주세요.');
        if (chats.get(desk.id)?.running) refuse('이 책상은 사용 중이에요.');
        Object.assign(desk, {provider: provider.id, projectCwd: input.cwd as string});
        if (typeof input.displayName === 'string') desk.displayName = input.displayName.trim().slice(0, 80);
        delete desk.terminalId; delete desk.conversationId;
        chats.delete(desk.id);
        const runId = randomUUID();
        runIds.set(desk.id, runId);
        changed();
        return {snapshot: snapshot(), deskId: desk.id, runId};
      });
    },
    'POST /api/workplace/desk-chat/start': ({body}) => {
      const input = fields(body, ['deskId', 'runId', 'key', 'conversationId', 'target', 'newConversation']);
      return replay('start', input, '이미 사용한 실행 키예요.', () => {
        const desk = deskOf(input.deskId);
        if (runIds.get(desk.id) !== input.runId || !desk.provider || !desk.projectCwd) refuse('책상의 현재 실행 ID를 확인해 주세요.');
        if (chats.get(desk.id)?.running || terminals.filter(t => t.state === 'running').length >= 8)
          refuse('이 책상은 이미 실행 중이거나 동시에 실행할 수 있는 8개를 넘었어요.');
        const row = input.conversationId === undefined ? undefined : saved.find(c => c.id === input.conversationId && c.deskId === desk.id && c.provider === desk.provider)
          ?? refuse('저장된 대화를 확인할 수 없어요.');
        const terminal: ManagedTerminal = {kind: 'chat', id: randomUUID(), provider: desk.provider!, cwd: desk.projectCwd!, deskId: desk.id,
          state: 'running', createdAt: new Date().toISOString(), exitCode: null};
        terminals.push(terminal);
        desk.terminalId = terminal.id;
        if (row) desk.conversationId = row.id; else delete desk.conversationId;
        chats.set(desk.id, {items: [], busy: false, running: true, reason: '', conversation: row?.id});
        changed();
        return terminal;
      });
    },
    'POST /api/workplace/desk-chat/send': ({body}) => {
      const input = fields(body, ['deskId', 'runId', 'text', 'key', 'target']), {desk, chat} = running(input), once = key(input.key);
      if (keys.has(once)) return {ok: true};
      if (chat.busy) refuse('응답 중이에요');
      if (!text(input.text, 100000)) refuse('보낼 내용을 입력해 주세요.');
      keys.add(once);
      let row = saved.find(c => c.id === chat.conversation);
      if (!row) {
        row = {id: randomUUID(), deskId: desk.id, provider: desk.provider!, cwd: desk.projectCwd!, customName: null,
          lastUsedAt: '', session: randomUUID(), entries: []};
        saved.push(row);
        chat.conversation = desk.conversationId = row.id;
      }
      const said = input.text as string, answer = replyText ? replyText(said) : '가짜 서버의 답입니다.';
      row.lastUsedAt = new Date().toISOString();
      row.entries.push({kind: 'user', text: said});
      chat.items.push({role: 'user', text: said});
      chat.busy = true;
      revision++;
      changed();
      const reply = {role: 'assistant' as const, text: ''};
      const step = (part: number) => {
        reply.text = answer.slice(0, Math.ceil(answer.length * part / chunks));
        if (part === 1) chat.items.push(reply);
        if (part === chunks) {
          row.entries.push({kind: 'assistant', text: answer});
          chat.items.push({role: 'result', contextTokens: 100, contextWindow: 200000, isError: false});
          chat.busy = false;
        } else chat.timer = setTimeout(step, replyMs / chunks, part + 1);
        changed();
      };
      chat.timer = setTimeout(step, replyMs / chunks, 1);
      return {ok: true};
    },
    'POST /api/workplace/desk-chat/stop': ({body}) => {
      const {desk} = running(fields(body, ['deskId', 'runId', 'target']));
      halt(desk.id);
      changed();
      return {ok: true};
    },
    'GET /api/workplace/conversations': () => ({revision, readOnly: false,
      items: [...saved].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt)).map(item)}),
    'GET /api/workplace/conversations/:conversation/topic': ({params}) =>
      ({topic: conversation(params.conversation!).entries.find(e => e.kind === 'user')?.text.slice(0, 24) ?? null}),
    'GET /api/workplace/conversations/:conversation/history': ({params}) => {
      const row = conversation(params.conversation!);
      return {status: 'ok', done: true, cursor: null, bounded: false, sections: [{sessionKey: stateKey(row), provider: row.provider,
        autoStarted: false, state: 'ok', complete: true, entries: row.entries.map((e, i) => ({...e, entryKey: `${row.id}:${i}`}))}]};
    },
    'POST /api/workplace/conversations/:conversation/name': ({params, body}) => {
      const row = conversation(params.conversation!), input = fields(body, ['customName', 'expectedCustomName']);
      const name = input.customName === null ? null : text(input.customName, 80) ? input.customName.trim() : fail(400, 'INVALID', '잘못된 대화 요청이에요.');
      if (input.expectedCustomName !== row.customName) fail(409, 'NAME_CHANGED', '대화 이름이 변경됐어요. 목록을 다시 확인해 주세요.');
      row.customName = name;
      revision++;
      return {revision, conversation: item(row)};
    },
    'POST /api/workplace/conversations/:conversation/delete': ({params, body}) => {
      const row = conversation(params.conversation!), input = fields(body, ['expectedState']);
      if (input.expectedState !== stateKey(row)) fail(409, 'CONVERSATION_CHANGED', '대화 상태가 바뀌었어요. 대화 목록을 다시 확인해 주세요.');
      if ([...chats.values()].some(c => c.running && c.conversation === row.id))
        fail(409, 'CONVERSATION_BUSY', '이 대화를 사용하고 있어요. 실행 중이면 중지한 뒤 다시 시도해 주세요.');
      saved.splice(saved.indexOf(row), 1);
      for (const desk of desks) if (desk.conversationId === row.id) delete desk.conversationId;
      revision++;
      changed();
      return {revision};
    },
    'GET /api/workplace/onboarding': () => ({ok: true, state: structuredClone(onboarding), gate: true}),
    'POST /api/workplace/onboarding': ({body}) => {
      const input = (body ?? {}) as Record<string, unknown>, agents = input.selectedAgents;
      if (Object.keys(input).length !== 2 || typeof input.firstSetupCompleted !== 'boolean' || !Array.isArray(agents) || !agents.length
          || !agents.every(isProvider) || new Set(agents).size !== agents.length) return {ok: false, error: 'invalid'};
      onboarding = {selectedAgents: [...agents], firstSetupCompleted: input.firstSetupCompleted};
      return {ok: true, state: structuredClone(onboarding)};
    },
    'POST /api/workplace/auth/status': ({body}) => auth('status', body),
    'POST /api/workplace/auth/login': ({body}) => auth('login', body),
    'POST /api/workplace/auth/logout': ({body}) => auth('logout', body),
    'GET /api/workplace/usage-limits': usageLimits,
    // Setting up programs is not part of the fake: setup-browser.test.ts answers these itself.
    'GET /api/workplace/setup': () => fail(404, 'NOT_FOUND', '프로그램 준비를 사용할 수 없어요.'),
    'POST /api/workplace/setup': () => fail(404, 'NOT_FOUND', '프로그램 준비를 사용할 수 없어요.'),
    'GET /api/workplace/agent-updates': agentUpdates,
    'POST /api/workplace/agent-updates': ({body}) => {
      const input = (body ?? {}) as Record<string, unknown>, program = programs.find(p => p.id === input.id);
      if (input.action === 'consent' && typeof input.automatic === 'boolean') consent = input.automatic;
      else if (input.action === 'auto' && program && typeof input.automatic === 'boolean') program.automatic = input.automatic;
      else if (input.action === 'update' && program || input.action === 'update-open' && program?.openUpdate) {
        Object.assign(program, {status: 'updated', version: program.available ?? program.version, available: null, reason: null, holders: [], openUpdate: false});
      } else fail(400, 'INVALID', '요청을 확인하세요.');
      return agentUpdates();
    },
    'GET /api/workplace/model-settings': modelSettings,
    // Only the per-AI choice, which is what the chat input needs.
    'POST /api/workplace/model-settings': ({body}) => {
      const {kind, agent, ...selection} = (body ?? {}) as Record<string, unknown>;
      const next = {...policy, agents: {...policy.agents, [String(agent)]: selection}};
      if (kind !== 'agent' || !validatePolicy(next).ok) refuse('모델 설정 요청을 처리할 수 없어요.');
      policy = next as ModelPolicy;
      return modelSettings();
    },
    'GET /api/models': modelsView,
    'POST /api/models/download': ({body}) => {
      const {name} = modelName(body);
      requireOllama();
      if (/(?::|-)cloud$/i.test(name)) fail(400, 'INVALID', '외부로 나가는 클라우드 모델은 받을 수 없습니다.');
      let row = modelRows.find(m => m.server === 'ollama' && m.id === name);
      if (!row) {
        row = {id: name, server: 'ollama', info: null, installed: null, fit: 'unknown', needBytes: null,
          usedBy: [], download: null, testing: false, testError: null, measured: null};
        modelRows.push(row);
      }
      if (row.installed && !row.download) return {ok: true};
      clearTimeout(modelTimers.get(name));
      const total = row.info?.bytes ?? gib(3.2);
      const start = row.download?.state === 'stopped' || row.download?.state === 'failed' ? row.download.done : 0;
      row.download = {state: 'running', done: start, total, secondsLeft: 3, reason: null};
      const step = () => {
        if (!row?.download || row.download.state !== 'running') return;
        const next = Math.min(total, row.download.done + Math.ceil(total / 3));
        if (next >= total) {
          row.download = null;
          row.installed = {bytes: total, vision: row.info?.vision ?? false, tools: row.info?.tools ?? false, context: row.info?.context ?? 32768};
          modelTimers.delete(name);
        } else {
          row.download = {state: 'running', done: next, total, secondsLeft: Math.max(1, Math.ceil((total - next) / (total / 3))), reason: null};
          modelTimers.set(name, setTimeout(step, Math.max(50, replyMs)));
        }
      };
      modelTimers.set(name, setTimeout(step, Math.max(50, replyMs)));
      return {ok: true};
    },
    'POST /api/models/download/stop': ({body}) => {
      const {name} = modelName(body);
      requireOllama();
      const row = modelRows.find(m => m.server === 'ollama' && m.id === name);
      if (!row?.download || row.download.state !== 'running') return fail(409, 'NOT_RUNNING', '내려받는 중인 모델이 아닙니다.');
      clearTimeout(modelTimers.get(name));
      modelTimers.delete(name);
      row.download = {...row.download, state: 'stopped', secondsLeft: null};
      return {ok: true};
    },
    'POST /api/models/test': ({body}) => {
      const {name} = modelName(body);
      requireOllama();
      const row = modelRows.find(m => m.server === 'ollama' && m.id === name && m.installed && !m.download);
      if (!row) return fail(404, 'NOT_FOUND', '받은 모델을 찾을 수 없습니다.');
      if (row.testing) return {ok: true};
      row.testing = true;
      row.testError = null;
      clearTimeout(modelTimers.get('test:' + name));
      modelTimers.set('test:' + name, setTimeout(() => {
        row.testing = false;
        row.measured = {at: new Date().toISOString(), tokensPerSecond: 42, gpuPercent: 85, context: 32768, tools: {passed: 2, of: 2}};
        modelTimers.delete('test:' + name);
      }, Math.max(50, replyMs)));
      return {ok: true};
    },
    'POST /api/models/delete': ({body}) => {
      const {input, name} = modelName(body, ['model', 'confirmed']);
      if (input.confirmed !== undefined && typeof input.confirmed !== 'boolean') return fail(400, 'INVALID', '확인 값을 확인하세요.');
      requireOllama();
      const index = modelRows.findIndex(m => m.server === 'ollama' && m.id === name);
      const row = index >= 0 ? modelRows[index] : undefined;
      if (!row || !row.installed || row.download) return fail(404, 'NOT_FOUND', '받은 모델을 찾을 수 없습니다.');
      if (row.usedBy.length > 0 && input.confirmed !== true) return fail(409, 'IN_USE', '지금 팀이 쓰고 있는 모델입니다.');
      clearTimeout(modelTimers.get(name));
      clearTimeout(modelTimers.get('test:' + name));
      if (row.info === null) modelRows.splice(index, 1);
      else Object.assign(row, {installed: null, measured: null, usedBy: [], testError: null, testing: false});
      return {ok: true};
    },
    // Chat with a model on this PC. The answer comes after replyMs.
    'GET /api/local-chat-models': () => ({server: ollamaReady ? 'ready' : 'missing',
      models: ollamaReady ? modelRows.filter(m => m.server === 'ollama' && m.installed).map(m => m.id) : []}),
    'GET /api/local-chats': () => ({chats: [...localChats.values()].map(localItem).sort((a, b) => b.lastUsedAt!.localeCompare(a.lastUsedAt!))}),
    'GET /api/local-chats/:id': ({params}) => structuredClone(localChat(params.id)),
    'POST /api/local-chats/:id/send': ({params, body}) => {
      const input = fields(body, ['model', 'text', 'key', 'create']), id = params.id!;
      if (!text(input.model, 200) || !text(input.text, 100_000)) return fail(400, 'INVALID', '요청 항목을 확인하세요.');
      const chat = localChats.get(id) ?? (input.create === true ? {id, kind: 'local' as const, customName: null,
        title: Array.from(input.text.trim()).slice(0, 24).join(''), lastUsedAt: '', unreadable: false, busy: false,
        model: input.model, messages: [], phase: null, noticeAt: null} : localChat(id));
      if (chat.busy) return fail(409, 'CONVERSATION_BUSY', '답하는 중인 대화입니다.');
      localChats.set(id, chat);
      const reply: LocalMessage = {role: 'assistant', text: '', state: 'answering'};
      chat.messages.push({role: 'user', text: input.text}, reply);
      Object.assign(chat, {model: input.model, lastUsedAt: new Date().toISOString(), busy: true, phase: 'answering'});
      modelTimers.set('chat:' + id, setTimeout(() => {
        const text = localReply ? localReply(input.text as string) : '이 컴퓨터의 가짜 답입니다.';
        Object.assign(reply, {text, state: 'done', tokens: {input: 12, output: 7}});
        Object.assign(chat, {busy: false, phase: null});
      }, replyMs));
      return structuredClone(chat);
    },
    'POST /api/local-chats/:id/stop': ({params}) => {
      const chat = localChat(params.id);
      clearTimeout(modelTimers.get('chat:' + chat.id));
      if (chat.busy) Object.assign(chat.messages.at(-1)!, {state: 'stopped'});
      Object.assign(chat, {busy: false, phase: null});
      return {ok: true};
    },
    'POST /api/local-chats/:id/name': ({params, body}) => {
      const {customName} = fields(body, ['customName']);
      localChat(params.id).customName = typeof customName === 'string' ? customName.trim() || null : null;
      return {ok: true};
    },
    'POST /api/local-chats/:id/delete': ({params}) => {
      if (localChat(params.id).busy) return fail(409, 'CONVERSATION_BUSY', '답하는 중인 대화입니다.');
      localChats.delete(params.id!);
      return {ok: true};
    },
  };

  async function read(req: IncomingMessage, limit: number) {
    if (!req.headers['content-type']?.startsWith('application/json')) fail(415, 'CONTENT_TYPE', 'JSON만 허용');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {size += chunk.length; if (size > limit) fail(413, 'TOO_LARGE', '요청 크기 초과'); chunks.push(chunk);}
    try {return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;} catch {return fail(400, 'INVALID', '잘못된 JSON');}
  }
  const hosts = (req: IncomingMessage) => [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`].includes(req.headers.host ?? '');

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const json = (status: number, value: unknown) => {res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'}); res.end(JSON.stringify(value));};
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'");
    // Onboarding and auth refuse as {ok: false, error}.
    const settings = /^\/api\/workplace\/(onboarding|auth\/(status|login|logout))(\?|$)/.test(req.url ?? '');
    const no = (error: 'token' | 'origin' | 'invalid') => ({ok: false, error});
    try {
      if (!hosts(req)) return json(403, {error: '허용되지 않은 Host', code: 'FORBIDDEN'});
      const origin = `http://${req.headers.host}`, method = req.method ?? '';
      if (req.headers.origin && req.headers.origin !== origin) return json(403, {error: '허용되지 않은 Origin', code: 'FORBIDDEN'});
      const url = new URL(req.url || '/', origin), path = (req.url || '/').split('?')[0]!;
      const found = matchRoute(method, path);
      if (found && 'route' in found) {
        const {route, params} = found, workplace = route.includes(' /api/workplace') && !route.includes('/conversations');
        if (route === 'GET /api/events') {
          res.writeHead(200, {'Content-Type': 'text/event-stream', Connection: 'keep-alive'});
          res.write(': connected\n\n');
          streams.add(res);
          res.once('close', () => streams.delete(res));
          return;
        }
        if (route !== 'GET /api/bootstrap') {
          if (!tokenEquals(req.headers['x-agent-world-token'], token) || (method !== 'GET' && req.headers.origin !== origin)) {
            if (settings) return json(403, no(tokenEquals(req.headers['x-agent-world-token'], token) ? 'origin' : 'token'));
            if (workplace) throw new Reply(403, '전달 연결을 다시 확인해 주세요.');
            fail(403, 'FORBIDDEN', '요청을 확인할 수 없어요.');
          }
        }
        const body = method === 'GET' ? null : await read(req, route.endsWith('/send') ? 262144 : route.includes('/workplace') ? 16384 : 128 * 1024);
        const value = handlers[route]({params, body, query: url.searchParams});
        // Goal changes are accepted and go on in the background, as the real goal routes answer.
        if (settings && method === 'POST' && 'ok' in value && !value.ok) return json('error' in value && value.error === 'busy' ? 409 : 400, value);
        return json(method === 'POST' && route.includes('/goals') && !route.endsWith('/orders') ? 202 : 200, value);
      }
      if (found) {res.setHeader('Allow', found.allowed.join(', ')); return json(405, settings ? no('invalid') : {error: '허용되지 않은 메서드', code: 'METHOD'});}
      if (path.startsWith('/api/')) return json(404, {error: 'API를 찾을 수 없습니다.', code: 'NOT_FOUND'});
      if (method !== 'GET' && method !== 'HEAD') return json(405, {error: '허용되지 않은 메서드', code: 'METHOD'});
      const root = resolve(staticRoot ?? 'dist');
      let file: string;
      try {file = resolve(root, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));}
      catch {return json(400, {error: '잘못된 요청 주소'});}
      if (!staticRoot || !file.startsWith(root + sep)) return json(404, {error: '찾을 수 없습니다.'});
      try {
        const bytes = await readFile(file);
        res.setHeader('Content-Type', mime[extname(file)] || 'application/octet-stream');
        res.end(method === 'HEAD' ? undefined : bytes);
      } catch {return json(404, {error: '먼저 화면을 빌드하세요.'});}
    } catch (error) {
      if (res.headersSent) return res.end();
      if (error instanceof Reply && settings) return json(error.status, no('invalid'));
      if (error instanceof Reply) return json(error.status, {error: error.message, ...(error.code ? {code: error.code} : {})});
      json(500, {error: '요청 처리 실패', code: 'INTERNAL'});
    }
  }

  const server = createServer((req, res) => void handle(req, res));
  server.on('upgrade', (req, socket, head) => {
    const protocols = (req.headers['sec-websocket-protocol'] || '').split(',').map(v => v.trim());
    const path = req.url?.split('?')[0], login = path === '/api/workplace/auth/terminal' && loginTerminal === 'waiting';
    if (!hosts(req) || req.headers.origin !== `http://${req.headers.host}` || (path !== '/api/workplace/events' && !login)
        || protocols.length !== 2 || protocols[0] !== 'agent-world' || !tokenEquals(protocols[1], token)) {socket.destroy(); return;}
    if (!login) return sockets.handleUpgrade(req, socket, head, client => {client.on('error', () => {}); send(client);});
    loginTerminal = 'open';
    clearTimeout(connecting);
    terminalSockets.handleUpgrade(req, socket, head, client => {
      const say = (value: AuthTerminalMessage) => client.send(JSON.stringify(value));
      client.on('error', () => {});
      client.on('close', () => {loginTerminal = 'none';});
      // Any input ends the made-up login.
      client.on('message', data => {
        let type: unknown;
        try {type = (JSON.parse(data.toString()) as {type?: unknown}).type;} catch {}
        if (type === 'resize') return;
        if (type !== 'input') return say({type: 'error', message: '터미널 요청을 처리할 수 없어요.'});
        logins.antigravity = 'authenticated';
        say({type: 'exit'});
        client.close();
      });
      say({type: 'output', data: '가짜 로그인입니다. Enter를 누르세요.\r\n'});
    });
  });
  await new Promise<void>((accept, reject) => {server.once('error', reject); server.listen(port, '127.0.0.1', () => accept());});
  const listening = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${listening}`, port: listening, token, setPreparing,
    async close() {
      for (const chat of chats.values()) clearTimeout(chat.timer);
      for (const timer of modelTimers.values()) clearTimeout(timer);
      clearTimeout(connecting);
      for (const client of [...sockets.clients, ...terminalSockets.clients]) client.terminate();
      sockets.close();
      terminalSockets.close();
      for (const res of streams) res.end();
      const closed = new Promise<void>(done => server.close(() => done()));
      server.closeAllConnections();
      await closed;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const option = (name: string) => {const i = process.argv.indexOf('--' + name); return i < 0 ? undefined : process.argv[i + 1];};
  const scenario = (option('scenario') ?? 'working') as Scenario;
  const fake = await startFakeApi({scenario, port: Number(option('port') ?? 5178), staticRoot: option('static')});
  // The token is not printed; the page reads it from /api/bootstrap.
  console.log(`가짜 서버 ${fake.url} (시나리오: ${scenario})`);
}
