import type {Agent, Effort} from './model-settings.mjs';
import type {Tenant} from './org.mjs';

export type Patch = {version: 1; modules: (Classify | Review)[]; cables: Cable[]};
export type Classify = {id: string; kind: 'classify'; name: string; branches: {id: string; name: string; hint: string}[];
  by: {type: 'rule'; rules: {branch: string; words: string[]}[]} | {type: 'model'; agent: Agent; model?: string; effort?: Effort}};
export type Review = {id: string; kind: 'review'; name: string; agent: Agent; model?: string; effort?: Effort};
/** out 'sub' of a team leads to a team below it. A review's 'back' leads to 'maker', the team that made the result. */
export type Cable = {from: string; out?: string; to: string; limit?: number};
export interface PatchIssue {path: string; message: string}
export interface ResolvedPatch {
  version: 1;
  modules: (Classify | Review)[];
  teams: string[];
  cables: (Cable & {normal: boolean})[];
  /** Present only on invalid input. Execution must stop when this exists. */
  errors?: PatchIssue[];
}
export function validatePatch(patch: unknown, tenant: unknown): PatchIssue[];
export function resolvePatch(patch: Patch | undefined, tenant: Tenant): ResolvedPatch;
export function reachableTeams(resolved: ResolvedPatch): string[];
export function coordinatorTeams(resolved: ResolvedPatch): string[];
export function subTeams(resolved: ResolvedPatch, team: string): string[];
export function reviewsOf(resolved: ResolvedPatch, team: string): (Review & {limit: number})[];
