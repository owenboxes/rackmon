import type {Agent, Effort} from './model-settings.mjs';
import type {Patch} from './patch.mjs';

export const RELATIONS: readonly ['hasTeam', 'topCoordinator', 'coordinator', 'hasMember', 'owns',
  'performedBy', 'basedOn', 'learnedFrom', 'supersedes', 'partOf', 'dependsOn'];
export type Relation = (typeof RELATIONS)[number];
export type RoleKind = 'top' | 'team-coordinator' | 'worker' | 'advisor';
export type Preset = 'strict' | 'balanced' | 'autonomous';
export type ApprovalLevel = 'peer' | 'team' | 'top' | 'human';
export type HumanAction = 'irreversibleDelete' | 'externalSend' | 'changePermissions'
  | 'changeLimits' | 'releaseLimits' | 'direction';
export type TopAction = 'newRule' | 'deleteTests' | 'deploy';
export type Approvals = Partial<Record<'ownLow' | 'ownMid', ApprovalLevel>
  & {crossTeam: 'team' | 'top' | 'human'; tenantWide: 'top' | 'human'}
  & Record<'high' | 'unowned' | TopAction, 'top' | 'human'>
  & {installHook: 'team' | 'top' | 'human'}
  & Record<HumanAction, 'human'>>;
/** agents counts subordinate agents only, excluding the team coordinator. */
export type TeamLimit = 'agents' | 'tokensPerTask' | 'usdPerTask' | 'rework';

export interface Role<K extends RoleKind = RoleKind> {
  id: string;
  kind: K;
  agent: Agent;
  /** Fallback agents run with their own default model and effort. */
  fallback?: Agent[];
  /** What the user calls this agent. The id stays as it was made. */
  name?: string;
  /** For `agent` only. Absent means the app default for that AI. */
  model?: string;
  effort?: Effort;
}
export interface Team {
  id: string;
  name: string;
  owns: string[];
  container?: boolean;
  coordinator?: Role<'team-coordinator'>;
  members: Role<'worker' | 'advisor'>[];
  limits?: Partial<Record<TeamLimit, number | null>>;
  approvals?: Approvals;
}
export interface Tenant {
  patch?: Patch;
  id: string;
  name: string;
  preset?: Preset;
  topCoordinator: Role<'top'>;
  limits?: {teamsRunning?: number | null};
  accountSwitch?: {claude?: boolean; codex?: boolean};
  teams: Team[];
}
export interface Org {
  version: 1;
  accounts?: {id: string; agent: Agent; label: string}[];
  tenants: Tenant[];
}

export interface Change {
  authorTeam: string;
  action: 'edit' | 'tenantWide' | 'installHook' | TopAction | HumanAction;
  risk: 'low' | 'mid' | 'high';
  reversible: boolean;
  paths: string[];
}
export type EffectiveLimit = {state: 'set' | 'default'; value: number}
  | {state: 'released' | 'undecided'; value: null};
export interface OrgIssue {path: string; message: string}

export function allowed(kind: unknown, agent: unknown, context?: {container?: boolean}): {ok: true} | {ok: false; reason: string};
export function validateOrg(value: unknown): {ok: boolean; errors: OrgIssue[]; warnings: OrgIssue[]};
export function relationsOf(org: Org): [string, Relation, string][];
export function effectiveLimits(org: Pick<Org, 'tenants'>, teamId: string): Record<TeamLimit | 'teamsRunning', EffectiveLimit>;
// team 단계에서는 teamIds에 있는 모든 팀의 코디네이터가 승인한다. 작성자는 승인할 수 없다.
// 코디네이터가 없는 팀이 포함되면 team 대신 top 단계를 돌려준다.
export function requiredApprover(org: Org, change: Change): {level: ApprovalLevel; teamIds: string[]};
