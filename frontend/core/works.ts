// What the shell shows from what is already loaded: what waits for the user, what is recent, search, and a folder in use.
import type {GoalStatus, GoalView, ProjectInfo} from '../../shared/app-api.js';
import type {AuthStatus} from '../../shared/onboarding.js';
import {normalizeProjectRoot} from '../../shared/workplace.js';
import type {Route} from './route.js';

/** project is the project's id; its name is looked up when shown, so a rename needs no new read. */
export type Work = {project: string; goal: GoalView};

export function projectAt(projects: readonly ProjectInfo[], folder: string): ProjectInfo | undefined {
  const key = normalizeProjectRoot(folder.trim());
  return key === null ? undefined : projects.find(p => normalizeProjectRoot(p.rootCwd) === key);
}

export const waitsForUser = (goal: GoalView) =>
  goal.status === 'needs-user' || !!goal.hold || goal.tasks.some(task => task.status === 'needs-user');

const ACTIVE: readonly GoalStatus[] = ['planning', 'queued', 'running', 'waiting', 'needs-user', 'landing'];
// A work carries no time of its own: its newest task's, and an active one counts as now.
const time = (goal: GoalView) => ACTIVE.includes(goal.status) ? Number.MAX_SAFE_INTEGER
  : goal.tasks.reduce((latest, task) => Math.max(latest, Date.parse(task.endedAt ?? task.startedAt ?? '') || 0), 0);
export const recentWorks = (works: readonly Work[], count = 5) => [...works].sort((a, b) => time(b.goal) - time(a.goal)).slice(0, count);
export function recentProjects(projects: readonly ProjectInfo[], works: readonly Work[], count = 5) {
  const at = new Map<string, number>();
  for (const {project, goal} of works) at.set(project, Math.max(at.get(project) ?? 0, time(goal)));
  return [...projects].sort((a, b) => (at.get(b.id) ?? 0) - (at.get(a.id) ?? 0) || Number(b.pinned) - Number(a.pinned)).slice(0, count);
}

export type Hit = {kind: 'project' | 'work' | 'chat'; key: string; label: string; detail: string; route: Route};
export type Searched = {projects: readonly ProjectInfo[]; works: readonly Work[]; chats: readonly {id: string; title: string}[]};
/** Every word of the query has to be in the name or, for a work, in its project's name. */
export function search(query: string, {projects, works, chats}: Searched, limit = 30): Hit[] {
  const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const name = new Map(projects.map(p => [p.id, p.name]));
  const all: Hit[] = [
    ...projects.map(p => ({kind: 'project' as const, key: 'p:' + p.id, label: p.name, detail: '', route: {view: 'project' as const, project: p.id}})),
    ...works.map(w => ({kind: 'work' as const, key: 'w:' + w.project + ':' + w.goal.id, label: w.goal.text, detail: name.get(w.project) ?? '',
      route: {view: 'run' as const, project: w.project, goal: w.goal.id}})),
    ...chats.map(c => ({kind: 'chat' as const, key: 'c:' + c.id, label: c.title, detail: '', route: {view: 'chat' as const, conversation: c.id}})),
  ];
  return all.filter(hit => {
    const text = `${hit.label} ${hit.detail}`.toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  }).slice(0, limit);
}

export type AiState = 'connected' | 'signedOut' | 'checking' | 'unknown' | 'missing';
export function aiState(available: boolean, status: AuthStatus | 'checking' | undefined): AiState {
  if (!available || status === 'unavailable') return 'missing';
  if (status === 'authenticated') return 'connected';
  if (status === 'loggedOut') return 'signedOut';
  return status === undefined || status === 'checking' ? 'checking' : 'unknown';
}
