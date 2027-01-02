import type {ResolvedPatch} from './patch.mjs';
// The one contract between the app screens and the server (docs/specs/app-ui.md, sections 2-4).
// Browser-safe: only type imports, because org.mjs and model-settings.mjs reach node modules.
import type {Agent, PolicyChange} from './model-settings.mjs';
import type {EffectiveLimit, Org, OrgIssue, Team, TeamLimit, Tenant} from './org.mjs';
import type {DeskChatPrepareInput, DeskChatPrepareResponse, ManagedTerminal, ModelSettingsView, Project, ProviderId, RuntimeSnapshot} from './workplace.js';
import type {AuthResult, OnboardingRead, OnboardingResult, OnboardingState} from './onboarding.js';
import type {ConversationDelete, ConversationHistory, ConversationList, ConversationRename, ConversationTopic,
  LocalChatList, LocalChatView, LocalModelChoices} from './conversations.js';
import type {ModelsView} from './models.js';

// ---- Organisation
export type AppTeam = Team;
export type AppTenant = Tenant;
export type AppOrg = Org;
/** Settings saved before the switch existed are container teams. */
export const usesContainer = (team: Pick<AppTeam, 'container'>) => team.container !== false;
export type OrgView = {org: AppOrg | null; revision: string | null;
  limits: Record<string, Record<TeamLimit | 'teamsRunning', EffectiveLimit>>; warnings: OrgIssue[]};

// ---- Projects
export type GitState = {state: 'missing'} | {state: 'none'} | {state: 'empty'}
  | {state: 'ready'; branch: string | null; dirty: boolean};
export type TeamSummary = {teams: number; agents: number; containerTeams: number};
/** agents counts team coordinators and members, not the top coordinator. */
export function teamSummary(org: AppOrg | null): TeamSummary {
  const teams = org?.tenants.flatMap(t => t.teams) ?? [];
  return {teams: teams.length, agents: teams.reduce((sum, t) => sum + t.members.length + (t.coordinator ? 1 : 0), 0),
    containerTeams: teams.filter(usesContainer).length};
}
/** rootCwd is the folder. Commands are argument lists, as a goal's check is today. */
export interface ProjectInfo extends Project {
  pinned: boolean; git: GitState; instructions: string;
  setup: string[] | null; check: string[] | null; suggestedCheck: string[] | null;
  team: TeamSummary;
}
export type ProjectPatch = Partial<Pick<ProjectInfo, 'name' | 'rootCwd' | 'pinned' | 'instructions' | 'setup' | 'check'>>;
/** init: "변경 기록 시작하기". land: "저장한 뒤 합치기" for a goal held by unsaved files;
 * it answers UNSAVED_FILES while those files are still not saved, and the result stays held. */
export type GitAction = {action: 'init'} | {action: 'land'; goal: string};

// ---- Goals and tasks. Field names and states follow backend/goal-api.ts.
/** done is the only success. unchecked is "끝남, 검사 안 함" and must never be shown or counted as success. */
export const GOAL_STATUSES = ['planning', 'queued', 'running', 'waiting', 'needs-user', 'landing',
  'stopped', 'failed', 'unchecked', 'done'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];
/** applied is the only success. checked has passed its check and is not merged yet. */
export const TASK_STATUSES = ['pending', 'queued', 'running', 'waiting', 'paused', 'needs-user', 'checked', 'landing',
  'stopped', 'failed', 'blocked', 'unchecked', 'applied'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const goalSucceeded = (status: GoalStatus) => status === 'done';
export const taskSucceeded = (status: TaskStatus) => status === 'applied';

/** cap: the limit on tasks running together is reached. */
export const QUEUE_CODES = ['same-files', 'shared-file', 'order', 'memory', 'cap', 'team-limit', 'account-limit'] as const;
export type QueueInfo = {code: (typeof QUEUE_CODES)[number]; message: string; goal: string | null; task: string | null; files: string[]};
/** A finished result kept aside because the user is editing the same files (3.3). */
export type LandingHold = {code: 'unsaved-files'; files: string[]};

export type ApprovalView = {status: string; level: string | null; by: string; reason: string};
export type AuditView = {severity: string; reason: string; decision: string | null; agent: string | null; at: string | null;
  nudged: boolean; delivered: boolean | null; running: boolean | null; decidedBy: string | null; fallback: string | null; paused?: true};
export const AGENT_STATUSES = ['idle', 'working', 'waiting', 'done', 'stopped', 'failed'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];
/** doing is one short line about what the session does now. The server redacts it and puts no command text in it. */
export type AgentView = {role: string; cli: Agent; model: string; effort?: string; status: AgentStatus; doing: string | null};
/** A direct order as it was kept. at is an ISO time; reason says why it was not delivered.
 * It is kept with the task it went to, or with the goal when no task is its place. */
export type OrderView = Order & {at: string; delivered: boolean; reason: string | null;
  /** Of a command that has ended. ok is true only when the CLI confirmed it. */
  result?: {ok: boolean; text: string}};
/** One reviewer's answer about one result of a task. round counts that reviewer's answers; 'back' sent the task back. */
export type ReviewView = {module: string; name: string; agent: Agent; model: string; round: number; decision: 'pass' | 'back'; reason: string};
export type TaskView = {
  id: string; team: string; title: string; risk: 'low' | 'mid' | 'high'; status: TaskStatus; after: string[];
  reason: string | null; startedAt: string | null; endedAt: string | null;
  preparing?: 1 | 2 | 3;
  agents: AgentView[]; orders: OrderView[];
  hash: string | null; audits: AuditView[]; sessionContinued: boolean | null; queued: QueueInfo | null;
} & {container: boolean; approval: ApprovalView | null;
  /** Absent without a review on the task's way, oldest first. */
  reviews?: ReviewView[];
  /** parent: the task this one was split from. parts: the tasks this one was split into; it does not run itself. */
  parent?: string; parts?: string[]};
export type GoalView = {
  wiring?: ResolvedPatch;
  route?: {module: string; name: string; branch: string; branchName: string; to: string; reason: string}[];
  id: string; status: GoalStatus; text: string; question: string | null; summary: string | null; reason: string | null;
  cost: {usd: number; tokens: number; partial: boolean}; tasks: TaskView[];
  queued: QueueInfo | null; hold: LandingHold | null;
  /** Orders to the top coordinator, or to a role with no task in this goal yet. */
  orders: OrderView[];
  /** Set while an account or usage limit holds the goal (waiting or stopped). resetsAt is epoch ms. */
  limit: {resetsAt: number | null} | null;
};
export type GoalAccepted = {id: string; status: GoalStatus};
export type GoalStart = {tenant: string; text: string; check?: string[];
  limits?: Partial<Record<'tokens' | 'usd' | 'taskMs' | 'callMs', number | null>>};
export type TaskChanges = {hash: string | null; files: string[]; diff: string; truncated: boolean};
/** A command of the agent's own CLI, by the name the CLI reported. It is sent alone, never inside other text. */
export type CliCommand = {name: string; args: string};
export type Order = {role: string; text: string; command?: CliCommand};
/** about and hint are the CLI's own words. */
export type CliCommandInfo = {name: string; about: string; hint: string; kind: 'builtin' | 'custom'};
export type OrderResult = {delivered: true} | {delivered: false; reason: string};

// ---- Usage, as GET /api/roi answers today.
export type Distribution = '기록 부족' | {median: number; min: number; max: number};
export type RoiStats = {samples: number; success: {samples: number; rate: number | null};
  firstPass: {samples: number; rate: number | null};
  costCoverage: {complete: number; partial: number; unknown: number; minimumUsd: number};
  costPerSuccess: number | null; seconds: Distribution; usd: Distribution};
export type Roi = RoiStats & {costLabel: string; breakEvenMinutes: number | null;
  difficulty: Record<'low' | 'medium' | 'high', RoiStats>; partial: boolean;
  coordinator: {calls: number; usd: number; unknown: number}; skipped: number};

// ---- Settings screen: today's workplace routes. Onboarding and auth types are in shared/onboarding.ts;
// these routes answer a refusal as {ok: false, error}, not as ApiError.
export type UsageWindow = {usedPercent: number; resetsAt: string; readAt: string} | {readAt: string; stale?: true};
export type MonthlyUsageWindow =
  | {usedPercent: number; resetsAt: string | null; readAt: string; over?: true}
  | {unlimited: true; resetsAt: string | null; readAt: string}
  | {readAt: string; stale?: true};
export type UsageSource = {fivehour: UsageWindow | null; weekly: UsageWindow | null; monthly?: MonthlyUsageWindow | null;
  inUse?: boolean; status: 'ok' | 'partial' | 'unavailable'};
type Tokens = {input: number; output: number; cacheRead: number};
export type TokenItem = Tokens & ({source: 'header-chat' | 'app-pty-codex' | 'app-pty-claude'; model: string; cacheCreation: number}
  | {source: 'supervisor-codex' | 'supervisor-agy'; model: null; cacheCreation: null; tasks: number});
/** A window of one login: a reading that still counts, one that no longer does (its reset passed), or never read.
 * usedPercent is what was used; validUntil is when the number stops counting. */
export type AccountWindow = {usedPercent: number; resetsAt: string | null; validUntil: string; readAt: string} | {readAt: string} | null;
/** Monthly allowance of an AI that has no 5-hour or weekly windows (e.g. Copilot). */
export type AccountMonthlyWindow =
  | {usedPercent: number; resetsAt: string | null; validUntil: string; readAt: string; over?: true}
  | {unlimited: true; resetsAt: string | null; validUntil: string; readAt: string}
  | {readAt: string}
  | null;
/** name: which part of the AI the limit is for, when it has more than one; rest: everything not named. */
export type AccountLimit = {name?: string; rest?: true; fivehour: AccountWindow; weekly: AccountWindow; monthly?: AccountMonthlyWindow};
/** One login. number 1 is this PC's, higher ones are registered container accounts. Never an id, name or email.
 * blockedUntil is absent when not blocked, null when the reset time is unknown. */
export type AccountView = {number: number; label: string; limits: AccountLimit[]; inUse: boolean; blockedUntil?: string | null};
/** One AI and its logins. The screens show whatever is in the list; an AI without a readable limit has no windows. */
export type AiUsage = {id: string; name: string; accounts: AccountView[]};
/** A source without a reading is absent, except codex. ais is absent when the server has no data folder. */
export type UsageLimitsView = {codex: UsageSource; claude?: UsageSource; 'agy-gemini'?: UsageSource; 'agy-3p'?: UsageSource;
  copilot?: UsageSource; ais?: AiUsage[];
  tokens: {since: string; items: TokenItem[]; unavailable: {source: 'app-pty-codex' | 'app-pty-claude' | 'app-pty-agy' | 'supervisor'}[]}};
/** WebSocket /api/workplace/auth/terminal (same protocols as events), opened after a login answers action 'terminal'. */
export type AuthTerminalMessage = {type: 'output'; data: string} | {type: 'exit'} | {type: 'error'; message: string};
export type AuthTerminalInput = {type: 'input'; data: string} | {type: 'resize'; cols: number; rows: number};

// ---- Agent programs (docs/specs/agent-updates.md): the CLIs on this PC and their updates. No paths are sent.
export type AgentProgramId = 'claude' | 'codex' | 'antigravity' | 'opencode' | 'copilot';
export type AgentProgramStatus = 'unchecked' | 'latest' | 'waiting' | 'updating' | 'updated' | 'failed' | 'unknown';
/** Why it waits, or why it failed or ended unknown. */
export type AgentProgramReason = 'app-task' | 'app-session' | 'outside' | 'process-list'
  | 'exit' | 'version' | 'connect' | 'start' | 'timeout' | 'closed' | 'restart';
/** available: the newer version that waits. holders: names of the outside programs that use it. openUpdate: it can be
 * updated now although they use it. */
export type AgentProgramView = {id: AgentProgramId; name: string; version: string | null; available: string | null;
  checkedAt: string | null; status: AgentProgramStatus; reason: AgentProgramReason | null; holders: string[];
  automatic: boolean; untested: boolean; manual: string; openUpdate: boolean; removed?: boolean};
/** consent null: not asked yet, so nothing happens by itself. */
export type AgentUpdatesView = {consent: boolean | null; programs: AgentProgramView[]; containers: ContainerClisView | null};
/** The Claude and Codex that teams run in containers. They come from the official images, not from this PC. */
export type ContainerClisView = {claude: string | null; codex: string | null; available: {claude: string; codex: string} | null;
  status: 'unchecked' | 'latest' | 'updating' | 'waiting' | 'updated' | 'failed';
  reason: 'team' | 'disk' | 'memory' | 'nothing' | 'failed' | null; checkedAt: string | null};
export type AgentUpdatesAction = {action: 'consent'; automatic: boolean}
  | {action: 'auto'; id: AgentProgramId; automatic: boolean} | {action: 'update' | 'update-open'; id: AgentProgramId};

// ---- Errors. Upper case like the conversation API, whose codes are included.
export const ERROR_CODES = [
  'FORBIDDEN', 'INVALID', 'NOT_FOUND', 'METHOD', 'CONTENT_TYPE', 'TOO_LARGE', 'BUSY', 'INTERNAL',
  'TARGET_CHANGED', 'SESSION_RUNNING', 'NAME_CHANGED', 'CONVERSATION_CHANGED', 'CONVERSATION_BUSY',
  'CURRENT_SESSION', 'NOT_LINKABLE', 'HEADER_EXISTS', 'READ_ONLY', 'NOT_OPEN', 'EXTERNAL_CHANGE', 'FILE_LIMIT', 'WRITE_FAILED',
  'DUPLICATE', 'LIMIT', 'ORG_INVALID', 'ORG_CONFLICT', 'ORG_MISSING', 'NOT_GIT', 'GIT_READY', 'NOT_HELD', 'UNSAVED_FILES',
  'NOT_RUNNING', 'NOT_RESUMABLE', 'DECISION_PENDING', 'NO_APPROVAL', 'HASH_MISMATCH',
  'IN_USE', 'NO_SERVER', 'NO_SPACE',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
/** New routes always send code. */
export type ApiError = {error: string; code: ErrorCode};
/** Existing workplace routes mostly send the sentence only. Show it when there is no known code. */
export type WorkplaceError = {error: string; code?: ErrorCode};

// ---- The programs the app can set up (docs/specs/setup.md). No paths, account names or program output are sent.
export type SetupProgramId = 'sandboxes' | 'ollama';
/** unknown: found or answering, but its state could not be read. Nothing is installed then. */
export type SetupState = 'missing' | 'off' | 'signin' | 'ready' | 'unsupported' | 'unknown';
/** What stands in the way, or what went wrong the last time. underway: an installer the app started has not ended, so
 * no other one was started. */
export type SetupProblem = 'page' | 'winget' | 'cancelled' | 'failed' | 'network' | 'timeout' | 'underway' | 'busy' | 'notfound'
  | 'restart' | 'virtualization' | 'start' | 'signin' | 'policy';
export type SetupStep = 'check' | 'install' | 'start' | 'policy' | 'signin';
export type SetupProgram = {id: SetupProgramId; state: SetupState; version: string | null; problem: SetupProblem | null;
  /** How the app would install it. page: the user installs it from the official page. */
  installer: 'winget' | 'brew' | 'page'};
export type SetupView = {os: 'windows' | 'mac' | 'other'; programs: SetupProgram[];
  job: {program: SetupProgramId; step: SetupStep} | null;
  /** While sbx waits for the sign-in in the browser. Kept in memory only. */
  signIn: {url: string | null; code: string | null} | null};
export type SetupAction = {action: 'prepare'; target: 'all' | SetupProgramId; confirmed: true} | {action: 'cancel'};

// ---- Events. GET /api/events is server-sent and has no token (EventSource sends no headers),
// so an app event carries ids and statuses only. Read the data again after one.
export const APP_EVENT = 'app';
export type AppEvent = {type: 'project'; project: string} | {type: 'org'; project: string}
  | {type: 'goal'; project: string; goal: string; status: GoalStatus};
/** WebSocket /api/workplace/events, protocols ['agent-world', token]. Chat replies arrive this way. */
export type WorkplaceMessage = {type: 'snapshot'; snapshot: RuntimeSnapshot};

// ---- The type map. A GET request's fields go into the query string; null means nothing is sent.
type Route<Request, Response> = {request: Request; response: Response};
type Empty = Record<string, never>;
export interface ApiMap {
  'GET /api/agents': Route<null, {agents: AgentInfo[]}>;
  'GET /api/bootstrap': Route<null, {token: string; workplace: boolean}>;
  'GET /api/events': Route<null, AppEvent>;
  'GET /api/projects': Route<null, {projects: ProjectInfo[]}>;
  'POST /api/projects': Route<{name: string; rootCwd: string}, ProjectInfo>;
  'PATCH /api/projects/:id': Route<ProjectPatch, ProjectInfo>;
  'POST /api/projects/:id/git': Route<GitAction, ProjectInfo>;
  'GET /api/projects/:id/org': Route<null, OrgView>;
  'PUT /api/projects/:id/org': Route<{org: AppOrg; revision: string | null}, {org: AppOrg; revision: string}>;
  'GET /api/projects/:id/goals': Route<null, {goals: GoalView[]}>;
  'POST /api/projects/:id/goals': Route<GoalStart, GoalAccepted>;
  'GET /api/projects/:id/goals/:goal': Route<null, GoalView>;
  'POST /api/projects/:id/goals/:goal/answer': Route<{text: string}, GoalAccepted>;
  'POST /api/projects/:id/goals/:goal/stop': Route<Empty, GoalAccepted>;
  'POST /api/projects/:id/goals/:goal/resume': Route<Empty, GoalAccepted>;
  'POST /api/projects/:id/goals/:goal/orders': Route<Order, OrderResult>;
  'POST /api/projects/:id/goals/:goal/tasks/:task/decision': Route<{decision: 'approve' | 'reject'; hash: string}, GoalAccepted>;
  // Section 2 asks for a model change; the body is that of today's /api/teams/:id/model.
  'POST /api/projects/:id/goals/:goal/tasks/:task/model': Route<{role: string; model: string; effort?: string; context?: number; handoff?: 'claude' | 'codex'}, GoalAccepted>;
  'GET /api/projects/:id/goals/:goal/tasks/:task/changes': Route<null, TaskChanges>;
  'GET /api/projects/:id/goals/:goal/tasks/:task/commands': Route<null, {commands: CliCommandInfo[]}>;
  'GET /api/projects/:id/roi': Route<{hourlyValue?: number}, Roi>;
  // Chat without a project: the existing personal desk chat.
  'GET /api/workplace': Route<null, RuntimeSnapshot>;
  'POST /api/workplace/desk-chat/prepare': Route<DeskChatPrepareInput, DeskChatPrepareResponse>;
  'POST /api/workplace/desk-chat/start': Route<{deskId: number; runId: string; key: string; conversationId?: string}, ManagedTerminal>;
  'POST /api/workplace/desk-chat/send': Route<{deskId: number; runId: string; text: string; key: string}, {ok: true}>;
  'POST /api/workplace/desk-chat/stop': Route<{deskId: number; runId: string}, {ok: true}>;
  'GET /api/workplace/conversations': Route<null, ConversationList>;
  'GET /api/workplace/conversations/:conversation/topic': Route<null, ConversationTopic>;
  'GET /api/workplace/conversations/:conversation/history': Route<{cursor?: string}, ConversationHistory>;
  'POST /api/workplace/conversations/:conversation/name': Route<{customName: string | null; expectedCustomName: string | null}, ConversationRename>;
  'POST /api/workplace/conversations/:conversation/delete': Route<{expectedState: string}, ConversationDelete>;
  'GET /api/workplace/model-settings': Route<null, ModelSettingsView>;
  'POST /api/workplace/model-settings': Route<PolicyChange, ModelSettingsView>;
  'GET /api/workplace/onboarding': Route<null, OnboardingRead>;
  'POST /api/workplace/onboarding': Route<OnboardingState, OnboardingResult>;
  'POST /api/workplace/auth/status': Route<{provider: ProviderId}, AuthResult>;
  'POST /api/workplace/auth/login': Route<{provider: ProviderId}, AuthResult>;
  'POST /api/workplace/auth/logout': Route<{provider: ProviderId}, AuthResult>;
  'GET /api/workplace/usage-limits': Route<null, UsageLimitsView>;
  'GET /api/models': Route<null, ModelsView>;
  'POST /api/models/download': Route<{model: string}, {ok: true}>;
  'POST /api/models/download/stop': Route<{model: string}, {ok: true}>;
  'POST /api/models/test': Route<{model: string}, {ok: true}>;
  /** 409 IN_USE while a team uses it, unless confirmed is true. */
  'POST /api/models/delete': Route<{model: string; confirmed?: boolean}, {ok: true}>;
  'GET /api/workplace/agent-updates': Route<null, AgentUpdatesView>;
  'POST /api/workplace/agent-updates': Route<AgentUpdatesAction, AgentUpdatesView>;
  'GET /api/workplace/setup': Route<null, SetupView>;
  /** Nothing is installed or started without confirmed. 409 BUSY while an earlier request is at work. */
  'POST /api/workplace/setup': Route<SetupAction, SetupView>;
  // Chat with a model on this PC. Nothing here leaves it.
  'GET /api/local-chat-models': Route<null, LocalModelChoices>;
  'GET /api/local-chats': Route<null, LocalChatList>;
  'GET /api/local-chats/:id': Route<null, LocalChatView>;
  /** The page chooses the id of a new chat and sends create, so that a repeated request makes one chat. */
  'POST /api/local-chats/:id/send': Route<{model: string; text: string; key: string; create?: boolean}, LocalChatView>;
  'POST /api/local-chats/:id/stop': Route<Record<string, never>, {ok: true}>;
  'POST /api/local-chats/:id/name': Route<{customName: string | null}, {ok: true}>;
  'POST /api/local-chats/:id/delete': Route<Record<string, never>, {ok: true}>;
}
export type ApiRoute = keyof ApiMap;
export type ApiRequest<K extends ApiRoute> = ApiMap[K]['request'];
export type ApiResponse<K extends ApiRoute> = ApiMap[K]['response'];

const routes: Record<ApiRoute, true> = {
  'GET /api/agents': true, 'GET /api/bootstrap': true, 'GET /api/events': true,
  'GET /api/projects': true, 'POST /api/projects': true, 'PATCH /api/projects/:id': true, 'POST /api/projects/:id/git': true,
  'GET /api/projects/:id/org': true, 'PUT /api/projects/:id/org': true,
  'GET /api/projects/:id/goals': true, 'POST /api/projects/:id/goals': true, 'GET /api/projects/:id/goals/:goal': true,
  'POST /api/projects/:id/goals/:goal/answer': true, 'POST /api/projects/:id/goals/:goal/stop': true,
  'POST /api/projects/:id/goals/:goal/resume': true, 'POST /api/projects/:id/goals/:goal/orders': true,
  'POST /api/projects/:id/goals/:goal/tasks/:task/decision': true, 'POST /api/projects/:id/goals/:goal/tasks/:task/model': true,
  'GET /api/projects/:id/goals/:goal/tasks/:task/changes': true,
  'GET /api/projects/:id/goals/:goal/tasks/:task/commands': true,
  'GET /api/projects/:id/roi': true,
  'GET /api/workplace': true, 'POST /api/workplace/desk-chat/prepare': true, 'POST /api/workplace/desk-chat/start': true,
  'POST /api/workplace/desk-chat/send': true, 'POST /api/workplace/desk-chat/stop': true,
  'GET /api/workplace/conversations': true, 'GET /api/workplace/conversations/:conversation/topic': true,
  'GET /api/workplace/conversations/:conversation/history': true, 'POST /api/workplace/conversations/:conversation/name': true,
  'POST /api/workplace/conversations/:conversation/delete': true,
  'GET /api/workplace/model-settings': true, 'POST /api/workplace/model-settings': true,
  'GET /api/workplace/onboarding': true, 'POST /api/workplace/onboarding': true, 'POST /api/workplace/auth/status': true,
  'POST /api/workplace/auth/login': true, 'POST /api/workplace/auth/logout': true, 'GET /api/workplace/usage-limits': true,
  'GET /api/models': true, 'POST /api/models/download': true, 'POST /api/models/download/stop': true,
  'POST /api/models/test': true, 'POST /api/models/delete': true,
  'GET /api/workplace/agent-updates': true, 'POST /api/workplace/agent-updates': true,
  'GET /api/workplace/setup': true, 'POST /api/workplace/setup': true,
  'GET /api/local-chat-models': true, 'GET /api/local-chats': true, 'GET /api/local-chats/:id': true,
  'POST /api/local-chats/:id/send': true, 'POST /api/local-chats/:id/stop': true, 'POST /api/local-chats/:id/name': true,
  'POST /api/local-chats/:id/delete': true,
};
export const API_ROUTES = Object.keys(routes) as ApiRoute[];

type ParamName<S extends string> = S extends `${string}:${infer R}`
  ? R extends `${infer P}/${infer Rest}` ? P | ParamName<`/${Rest}`> : R : never;
/** Builds the request line of a route. Ids hold colons, so every value is encoded. */
export function apiPath<K extends ApiRoute>(route: K,
  ...[params]: [ParamName<K>] extends [never] ? [] : [Record<ParamName<K>, string>]) {
  const [method, template] = route.split(' ') as [string, string];
  const values = (params ?? {}) as Record<string, string>;
  return {method, path: template.replace(/:([a-z]+)/g, (_, name: string) => encodeURIComponent(values[name]!))};
}
/** The route of a request. allowed lists the methods of a known path when the method is wrong. */
export function matchRoute(method: string, path: string): {route: ApiRoute; params: Record<string, string>} | {allowed: string[]} | null {
  const parts = path.split('/'), allowed: string[] = [];
  for (const route of API_ROUTES) {
    const [verb, template] = route.split(' ') as [string, string];
    const wanted = template.split('/');
    if (wanted.length !== parts.length) continue;
    const params: Record<string, string> = {};
    if (!wanted.every((part, i) => {
      if (!part.startsWith(':')) return part === parts[i];
      try {params[part.slice(1)] = decodeURIComponent(parts[i]!);} catch {return false;}
      return parts[i] !== '';
    })) continue;
    if (verb === method) return {route, params};
    allowed.push(verb);
  }
  return allowed.length ? {allowed} : null;
}

/** An agent program a containerless team can use besides the three built in. verdict is our own test, not the maker's claim. */
export type AgentInfo = {id: 'opencode' | 'copilot'; name: string; installed: boolean; version: string | null;
  verdict: 'ok' | 'partial'; models: 'local' | 'own'; note: {ko: string; en: string} | null};
