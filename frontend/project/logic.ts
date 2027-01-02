// Pure logic for the project screen: command parsing, safe org patching, decision items and display helpers.
import {taskSucceeded, usesContainer, type AppOrg, type GoalView, type LandingHold, type ProjectInfo, type Roi, type TaskView} from '../../shared/app-api.js';
import type {Preset} from '../../shared/org.mjs';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {money, relativeTime} from '../core/format.js';
import type {Lang} from '../i18n/dict.js';
import {taskReason} from '../run/words.js';

// What /work took from the Chat box, until a project's goal box takes it.
let carried = '';
export const carry = (text: string) => {carried = carried ? `${carried}\n${text}` : text;};
export const carriedText = () => carried;
export function takeCarried() {const text = carried; carried = ''; return text;}

export type CommandError = 'unclosed-quote' | 'trailing-escape' | 'invalid-char' | 'empty-arg' | 'too-many' | 'arg-too-long';
export type ParsedCommand = {ok: true; args: string[]} | {ok: false; reason: CommandError};

/** Parses a single-line command into an argument list, handling quotes and escapes without losing Windows paths. */
export function parseCommandLine(line: string): ParsedCommand {
  if (/[\0\r\n]/.test(line)) return {ok: false, reason: 'invalid-char'};
  const args: string[] = [];
  let i = 0;
  const len = line.length;
  while (i < len) {
    while (i < len && /\s/.test(line[i]!)) i++;
    if (i >= len) break;
    let token = '';
    while (i < len && !/\s/.test(line[i]!)) {
      const ch = line[i]!;
      if (ch === "'") {
        i++;
        let closed = false;
        while (i < len) {
          if (line[i] === "'") {i++; closed = true; break;}
          token += line[i++];
        }
        if (!closed) return {ok: false, reason: 'unclosed-quote'};
      } else if (ch === '"') {
        i++;
        let closed = false;
        while (i < len) {
          const c = line[i]!;
          if (c === '"') {i++; closed = true; break;}
          if (c === '\\' && i + 1 < len && (line[i + 1] === '"' || line[i + 1] === '\\')) {
            token += line[i + 1]!;
            i += 2;
          } else {
            token += c;
            i++;
          }
        }
        if (!closed) return {ok: false, reason: 'unclosed-quote'};
      } else if (ch === '\\') {
        if (i + 1 >= len) return {ok: false, reason: 'trailing-escape'};
        const next = line[i + 1]!;
        if (/[\s"'\\]/.test(next)) {token += next; i += 2;}
        else {token += ch; i++;}
      } else {
        token += ch;
        i++;
      }
    }
    if (!token.trim()) return {ok: false, reason: 'empty-arg'};
    if (token.length > 1000) return {ok: false, reason: 'arg-too-long'};
    args.push(token);
    if (args.length > 32) return {ok: false, reason: 'too-many'};
  }
  return {ok: true, args};
}

/** Formats an argument list back to a round-trippable single command line. */
export function formatCommandLine(args: readonly string[] | null | undefined): string {
  if (!args || args.length === 0) return '';
  return args.map(arg => {
    if (/^[^\s"'\\]+$/.test(arg)) return arg;
    return '"' + arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  }).join(' ');
}

export type LimitDraft = {
  teamsRunning: string;
  teams: Record<string, {usdPerTask: string; tokensPerTask: string}>;
};
export type LimitValidationError = {field: string; kind: 'positive-int' | 'positive-number'};

const numStr = (value: number | null | undefined): string => typeof value === 'number' ? String(value) : '';

/** Reads the existing team limit fields. */
export function readLimitDraft(org: AppOrg): LimitDraft {
  const tenant = org.tenants[0];
  const teams: LimitDraft['teams'] = {};
  for (const team of tenant?.teams ?? []) {
    teams[team.id] = {
      usdPerTask: numStr(team.limits?.usdPerTask),
      tokensPerTask: numStr(team.limits?.tokensPerTask),
    };
  }
  return {teamsRunning: numStr(tenant?.limits?.teamsRunning), teams};
}

function parsePositive(raw: string, integer: boolean): {ok: true; value: number | undefined} | {ok: false} {
  const trimmed = raw.trim();
  if (!trimmed) return {ok: true, value: undefined};
  if (integer && !/^\d+$/.test(trimmed)) return {ok: false};
  if (!integer && !/^\d+(\.\d+)?$/.test(trimmed)) return {ok: false};
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) return {ok: false};
  if (integer && !Number.isInteger(n)) return {ok: false};
  return {ok: true, value: n};
}

/** Patches only the limit fields whose text changed from initial, leaving every other org field untouched. */
export function applyLimitDraft(
  org: AppOrg,
  initial: LimitDraft,
  current: LimitDraft,
): {ok: true; org: AppOrg; changed: boolean} | {ok: false; error: LimitValidationError} {
  const next = structuredClone(org);
  const tenant = next.tenants[0];
  if (!tenant) return {ok: true, org: next, changed: false};
  let changed = false;

  if (current.teamsRunning.trim() !== initial.teamsRunning.trim()) {
    const parsed = parsePositive(current.teamsRunning, true);
    if (!parsed.ok) return {ok: false, error: {field: 'teamsRunning', kind: 'positive-int'}};
    changed = true;
    if (parsed.value === undefined) {
      if (tenant.limits) {
        delete tenant.limits.teamsRunning;
        if (Object.keys(tenant.limits).length === 0) delete tenant.limits;
      }
    } else {
      tenant.limits = {...tenant.limits, teamsRunning: parsed.value};
    }
  }

  for (const team of tenant.teams) {
    const init = initial.teams[team.id] ?? {usdPerTask: '', tokensPerTask: ''};
    const curr = current.teams[team.id];
    if (!curr) continue;
    for (const [key, integer] of [['usdPerTask', false], ['tokensPerTask', true]] as const) {
      if (curr[key].trim() === init[key].trim()) continue;
      const parsed = parsePositive(curr[key], integer);
      if (!parsed.ok) return {ok: false, error: {field: `${team.id}.${key}`, kind: integer ? 'positive-int' : 'positive-number'}};
      changed = true;
      if (parsed.value === undefined) {
        if (team.limits) {
          delete team.limits[key];
          if (Object.keys(team.limits).length === 0) delete team.limits;
        }
      } else {
        team.limits = {...team.limits, [key]: parsed.value};
      }
    }
  }
  return {ok: true, org: next, changed};
}

/** Updates only the tenant approval preset, leaving the rest of the org document untouched. */
export function applyApprovalPreset(org: AppOrg, preset: Preset): AppOrg {
  const next = structuredClone(org);
  if (next.tenants[0]) next.tenants[0].preset = preset;
  return next;
}

export type DecisionItem =
  | {kind: 'question'; key: string; goal: GoalView; question: string}
  | {kind: 'approval'; key: string; goal: GoalView; task: TaskView}
  | {kind: 'hold'; key: string; goal: GoalView; hold: LandingHold};

/** Collects questions, result decisions and held merges. */
export function pendingDecisions(goals: readonly GoalView[]): DecisionItem[] {
  const items: DecisionItem[] = [];
  for (const goal of goals) {
    let hasApproval = false;
    for (const task of goal.tasks) {
      if (task.status === 'needs-user' && !!task.approval) {
        hasApproval = true;
        items.push({kind: 'approval', key: `approval:${goal.id}:${task.id}`, goal, task});
      }
    }
    if (goal.status === 'needs-user' && goal.question && !hasApproval) {
      items.push({kind: 'question', key: `question:${goal.id}`, goal, question: goal.question});
    }
    if (goal.hold) {
      items.push({kind: 'hold', key: `hold:${goal.id}`, goal, hold: goal.hold});
    }
  }
  return items;
}

/** Checks whether a new work can be started right now. Unsaved changes never block. */
export function canStartGoal(
  project: ProjectInfo,
  org: AppOrg | null,
): {ok: true} | {ok: false; reason: 'no-team' | 'missing-folder' | 'not-git'} {
  if (project.git.state === 'missing') return {ok: false, reason: 'missing-folder'};
  if (!org || !org.tenants[0] || project.team.teams === 0) return {ok: false, reason: 'no-team'};
  // The server refuses every team without a commit, host teams too.
  if (project.git.state !== 'ready') return {ok: false, reason: 'not-git'};
  return {ok: true};
}

/** Only applied tasks count toward completion; unchecked is never counted as success. */
export function goalProgress(goal: GoalView): {done: number; total: number; percent: number} | null {
  const total = goal.tasks.length;
  if (total === 0) return null;
  const done = goal.tasks.filter(t => taskSucceeded(t.status)).length;
  return {done, total, percent: Math.round((done / total) * 100)};
}

/** One-line reason for waiting, queued, stopped, failed or unchecked works. */
/** A server reason that says nothing beyond the status; the screen's own status words say it in the chosen language. */
export const repeatsStatus = (reason: string, statusLabel: string): boolean =>
  [statusLabel, '끝남, 검사 안 함', 'Finished, not checked'].includes(reason);

export function goalReason(goal: GoalView, statusLabel: string, lang: Lang, now = Date.now()): string | null {
  if (goal.status === 'queued') return goal.queued?.message || goal.reason || null;
  if (goal.status === 'running') {
    const preparing = goal.tasks.find(t => t.status === 'running' && t.preparing)?.preparing;
    return goal.reason || (preparing ? taskReason({preparing, reason: null}, lang) : null)
      || goal.tasks.find(t => (t.status === 'running' || t.status === 'waiting') && t.reason)?.reason || null;
  }
  if (goal.status === 'waiting') {
    const base = goal.reason || goal.tasks.find(t => t.status === 'waiting' && t.reason)?.reason || null;
    if (goal.limit?.resetsAt) {
      const rel = relativeTime(goal.limit.resetsAt, now, lang);
      if (rel) {
        const prefix = lang === 'ko' ? '초기화' : 'resets';
        return base ? `${prefix} ${rel} · ${base}` : `${prefix} ${rel}`;
      }
    }
    return base;
  }
  if (goal.status === 'needs-user') {
    if (goal.question) return goal.question;
    if (goal.hold) return goal.reason || goal.hold.files.join(', ') || null;
    const approval = goal.tasks.find(t => t.status === 'needs-user' && !!t.approval);
    return approval?.approval?.reason || approval?.reason || goal.reason || null;
  }
  if (goal.status === 'stopped') return goal.reason || null;
  if (goal.status === 'failed') return goal.reason || goal.tasks.find(t => t.status === 'failed' && t.reason)?.reason || null;
  if (goal.status === 'unchecked') {
    if (goal.reason && !repeatsStatus(goal.reason, statusLabel)) return goal.reason;
    return goal.tasks.find(t => t.status === 'unchecked' && t.reason)?.reason || null;
  }
  return null;
}

export function folderLabel(rootCwd: string): string {
  const parts = rootCwd.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? (rootCwd || '/');
}

const AGENT_NAMES = {claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', copilot: 'Copilot'} as const;

export function topModelLabel(org: AppOrg | null, settings: ModelSettingsView | undefined, cliDefault: string): string | null {
  const top = org?.tenants[0]?.topCoordinator, agent = top?.agent;
  if (!agent || agent === 'opencode' || agent === 'copilot') return null;
  const modelId = top.model || settings?.policy.agents?.[agent]?.model || settings?.next[agent]?.model;
  if (!modelId) return AGENT_NAMES[agent];
  if (modelId === 'cli') return cliDefault;
  const entry = settings?.catalog.find(c => c.provider === agent && c.modelId === modelId);
  return entry ? entry.label.split(' · ')[0]!.replace(' (별칭)', '') : modelId;
}

export function limitSummary(
  org: AppOrg | null,
  labels: {
    none: string; usageOnly: string; perTaskUsd: (v: string) => string;
    perTaskTokens: (v: string) => string; teamsRunning: (n: number) => string; perTeam: string;
  },
): string {
  const tenant = org?.tenants[0];
  if (!tenant || tenant.teams.length === 0) return labels.none;
  const containers = tenant.teams;
  const usds = containers.map(t => t.limits?.usdPerTask).filter((v): v is number => typeof v === 'number');
  if (usds.length > 0) {
    const distinct = new Set(usds);
    return distinct.size === 1 && usds.length === containers.length ? labels.perTaskUsd(money(usds[0]!)) : labels.perTeam;
  }
  const tokens = containers.map(t => t.limits?.tokensPerTask).filter((v): v is number => typeof v === 'number');
  if (tokens.length > 0) {
    const distinct = new Set(tokens);
    return distinct.size === 1 && tokens.length === containers.length ? labels.perTaskTokens(tokens[0]!.toLocaleString('en-US')) : labels.perTeam;
  }
  if (typeof tenant.limits?.teamsRunning === 'number') return labels.teamsRunning(tenant.limits.teamsRunning);
  return labels.none;
}

export function roiTotal(roi: Roi): {usd: number; partial: boolean} {
  return {
    usd: roi.costCoverage.minimumUsd + roi.coordinator.usd,
    partial: roi.partial || roi.costCoverage.partial > 0 || roi.costCoverage.unknown > 0 || roi.coordinator.unknown > 0,
  };
}
