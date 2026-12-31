// The team builder's draft: only what the screen edits. Saving lays it over the newest organisation,
// so limits, approvals, fallbacks, other tenants and fields this screen does not know stay as they are.
// The rules are written again here because shared/org.mjs reaches node modules; tests compare the two.
import type {AppOrg, AppTeam} from '../../shared/app-api.js';
import type {Agent} from '../../shared/model-settings.mjs';
import type {Role, RoleKind} from '../../shared/org.mjs';
import type {Lang} from '../i18n/dict.js';

/** id is null until the first save. slug is the name part of a new role's id. */
export type Member = {key: string; id: string | null; slug: string; agent: Agent; coord: boolean};
/** folders is the text box: one folder per line. */
export type DraftTeam = {key: string; id: string | null; slug: string; name: string; container: boolean; folders: string; members: Member[]};
export type Draft = {top: Agent; teams: DraftTeam[]};

export const AGENT_NAMES: Record<Agent, string> = {claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity'};
/** What goal runs use today (backend/goal-api.ts models()); no route stores another choice for them. */
export const DEFAULT_GOAL_MODELS: Record<Agent, string> =
  {claude: 'claude-opus-5-5', codex: 'gpt-6.1-sol', antigravity: 'gemini-4-neon-medium'};

// Roles have no name field, and the runner takes ASCII ids only, so preset names are read back from the id.
const NAMES: Record<string, [string, string]> = {owner: ['담당', 'Owner'], lead: ['팀장', 'Lead'], builder: ['구현', 'Builder'],
  reviewer: ['검토', 'Reviewer'], 'screen-lead': ['화면 팀장', 'Screen lead'], 'screen-builder': ['화면 구현', 'Screen builder'],
  'server-lead': ['서버 팀장', 'Server lead'], 'server-builder': ['서버 구현', 'Server builder'], editor: ['정리', 'Editor'],
  researcher: ['조사', 'Researcher'], agent: ['에이전트', 'Agent']};
export function roleLabel(id: string, lang: Lang): string {
  const slug = id.replace(/^[a-z]+:/, ''), [, base, n] = /^(.*?)(?:-(\d+))?$/s.exec(slug)!;
  const known = Object.hasOwn(NAMES, base!) ? NAMES[base!] : undefined;
  return known ? known[lang === 'ko' ? 0 : 1] + (n ? ' ' + n : '') : slug;
}

let serial = 0;
const key = () => 'new-' + ++serial;
const member = (slug: string, agent: Agent, coord = false): Member => ({key: key(), id: null, slug, agent, coord});
const draftTeam = (slug: string, name: string, folders: string[], members: Member[], container = true): DraftTeam =>
  ({key: key(), id: null, slug, name, container, folders: folders.join('\n'), members});

export const PRESETS = ['solo', 'base', 'web', 'write', 'own'] as const;
export type Preset = (typeof PRESETS)[number];
export function presetDraft(preset: Preset, lang: Lang): DraftTeam[] {
  const l = (ko: string, en: string) => lang === 'ko' ? ko : en;
  switch (preset) {
    case 'solo': return [draftTeam('work', l('작업 팀', 'Work team'), ['src', 'tests', 'docs'], [member('owner', 'claude', true)])];
    case 'base': return [draftTeam('dev', l('개발 팀', 'Dev team'), ['src', 'tests'],
      [member('lead', 'claude', true), member('builder', 'codex'), member('reviewer', 'antigravity')])];
    case 'web': return [
      draftTeam('screen', l('화면 팀', 'Screen team'), ['frontend'], [member('screen-lead', 'claude', true), member('screen-builder', 'claude')]),
      draftTeam('server', l('서버 팀', 'Server team'), ['backend', 'shared'], [member('server-lead', 'codex', true), member('server-builder', 'codex')])];
    case 'write': return [draftTeam('research', l('조사 팀', 'Research team'), ['docs'],
      [member('editor', 'claude', true), member('researcher', 'antigravity')], false)];
    case 'own': return [draftTeam('team', l('새 팀', 'New team'), ['src'], [member('agent', 'claude', true)])];
  }
}

const rolesOf = (team: AppTeam): Role[] => [...(team.coordinator ? [team.coordinator] : []), ...team.members];
export function readDraft(org: AppOrg | null): Draft {
  const tenant = org?.tenants[0];
  return {top: tenant?.topCoordinator.agent ?? 'claude', teams: (tenant?.teams ?? []).map(team => ({
    key: team.id, id: team.id, slug: team.id.slice(5), name: team.name, container: team.container !== false, folders: team.owns.join('\n'),
    members: rolesOf(team).map(role => ({key: role.id, id: role.id, slug: role.id.slice(5), agent: role.agent, coord: role.kind === 'team-coordinator'})),
  }))};
}

// ---- Editing
const change = (team: DraftTeam, at: string, patch: (old: Member) => Partial<Member>): DraftTeam =>
  ({...team, members: team.members.map(m => m.key === at ? {...m, ...patch(m)} : m)});
export const setAgent = (team: DraftTeam, at: string, agent: Agent) =>
  change(team, at, old => ({agent, coord: old.coord && agent !== 'antigravity'}));
/** A team has at most one coordinator, and never Antigravity. */
export function setCoordinator(team: DraftTeam, at: string, on: boolean): DraftTeam {
  if (on && team.members.find(m => m.key === at)?.agent === 'antigravity') return team;
  return {...team, members: team.members.map(m => ({...m, coord: m.key === at ? on : m.coord && !on}))};
}
export const addMember = (team: DraftTeam): DraftTeam => ({...team, members: [...team.members, member('agent', 'claude')]});

/** Segments of a folder, or null when the server would refuse it (shared/org.mjs and backend/plan.ts). */
function folderParts(folder: string): string[] | null {
  if (/^\/|[:*?[\]{}\0-\x1f]/.test(folder)) return null;
  const parts = folder.toLowerCase().split('/');
  return parts.some(part => !part || /[. ]$/.test(part)) ? null : parts;
}
export const parseFolders = (text: string) => text.split('\n').map(line => line.trim().replace(/\\/g, '/').replace(/(?<=.)\/$/, '')).filter(Boolean);
const overlaps = (a: string[], b: string[]) => a.slice(0, b.length).every((part, i) => part === b[i]);

export function addTeam(draft: Draft, lang: Lang): Draft {
  const used = draft.teams.flatMap(t => parseFolders(t.folders)).flatMap(f => {const parts = folderParts(f); return parts ? [parts] : [];});
  const free = ['src', 'frontend', 'backend', 'docs', 'tests', 'scripts'].find(f => !used.some(parts => overlaps(parts, [f])));
  return {...draft, teams: [...draft.teams, {...presetDraft('own', lang)[0]!, folders: free ?? ''}]};
}

// ---- Rules
export type IssueCode = 'topAgent' | 'noTeam' | 'teamName' | 'noAgent' | 'noCoordinator' | 'manyCoordinators'
  | 'noFolder' | 'badFolder' | 'overlap' | 'agentName' | 'coordinatorAgent';
/** at: 'top', 'teams', or the key of a team or member. */
export type Issue = {at: string; code: IssueCode; value?: string};
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,55}$/;

export function check(draft: Draft): Issue[] {
  const issues: Issue[] = [], add = (at: string, code: IssueCode, value?: string) => issues.push({at, code, ...(value ? {value} : {})});
  if (draft.top === 'codex') add('top', 'topAgent');
  if (!draft.teams.length) add('teams', 'noTeam');
  const owned: {team: string; parts: string[]; folder: string}[] = [];
  for (const team of draft.teams) {
    if (!team.name.trim()) add(team.key, 'teamName');
    const leads = team.members.filter(m => m.coord);
    if (!team.members.length) add(team.key, 'noAgent');
    else if (team.container && !leads.length) add(team.key, 'noCoordinator');
    if (leads.length > 1) add(team.key, 'manyCoordinators');
    for (const m of team.members) {
      if (m.coord && m.agent === 'antigravity') add(m.key, 'coordinatorAgent');
      if (m.id === null && (!ID.test(m.slug) || /^sk-/i.test(m.slug))) add(m.key, 'agentName');
    }
    const folders = parseFolders(team.folders);
    if (!folders.length) add(team.key, 'noFolder');
    for (const folder of folders) {
      const parts = folderParts(folder);
      if (!parts) add(team.key, 'badFolder', folder);
      else owned.push({team: team.key, parts, folder});
    }
  }
  const clash = new Map<string, string>();
  for (const a of owned) for (const b of owned) if (a.team !== b.team && overlaps(a.parts, b.parts)) {
    clash.set(a.team, a.folder);
    clash.set(b.team, b.folder);
  }
  for (const [team, folder] of clash) add(team, 'overlap', folder);
  return issues;
}

// ---- Saving
const allowed = (kind: RoleKind, agent: Agent) => kind === 'top' || kind === 'advisor' ? agent !== 'codex' : agent !== 'antigravity';
function roleWith<K extends RoleKind>(old: Role | undefined, id: string, kind: K, agent: Agent): Role<K> {
  if (old && old.kind === kind && old.agent === agent) return old as Role<K>;
  const next: Role<K> = {...old, id, kind, agent};
  if (next.fallback) next.fallback = next.fallback.filter(other => other !== agent && allowed(kind, other));
  return next;
}

export function applyDraft(org: AppOrg | null, draft: Draft): AppOrg {
  const tenant = org?.tenants[0];
  // Ids already taken by what stays. Windows file names ignore case, so ids do too.
  const used = new Set<string>([
    ...(org?.accounts ?? []).map(a => a.id),
    ...(org?.tenants.slice(1) ?? []).flatMap(t => [t.id, t.topCoordinator.id, ...t.teams.flatMap(x => [x.id, ...rolesOf(x).map(r => r.id)])]),
    ...(tenant ? [tenant.id, tenant.topCoordinator.id] : []),
    ...draft.teams.flatMap(t => [t.id, ...t.members.map(m => m.id)]).filter(id => id !== null),
  ].map(id => id.toLowerCase()));
  function mint(kind: 'team' | 'role' | 'tenant', slug: string): string {
    const base = `${kind}:${slug.slice(0, 50)}`;
    let id = base;
    for (let n = 2; used.has(id.toLowerCase()); n++) id = `${base}-${n}`;
    used.add(id.toLowerCase());
    return id;
  }
  const teams = draft.teams.map(team => {
    const old = team.id === null ? undefined : tenant?.teams.find(t => t.id === team.id);
    const roles = old ? rolesOf(old) : [];
    const built = team.members.map(m => {
      const before = m.id === null ? undefined : roles.find(r => r.id === m.id);
      const kind: RoleKind = m.coord ? 'team-coordinator' : m.agent === 'antigravity' ? 'advisor'
        : before && before.agent === m.agent && before.kind !== 'team-coordinator' ? before.kind : 'worker';
      return roleWith(before, m.id ?? mint('role', m.slug), kind, m.agent);
    });
    const coordinator = built.find(r => r.kind === 'team-coordinator');
    const next = {...old, id: team.id ?? mint('team', team.slug), name: team.name === old?.name ? old.name : team.name.trim(),
      owns: old && team.folders === old.owns.join('\n') ? old.owns : parseFolders(team.folders),
      ...(coordinator ? {coordinator} : {}), members: built.filter(r => r !== coordinator)} as AppTeam;
    if (!coordinator) delete next.coordinator;
    // A team saved before the switch existed keeps having no key while its switch stays on.
    if (!team.container) next.container = false;
    else if (old && 'container' in old) next.container = true;
    return next;
  });
  const top = tenant ? roleWith(tenant.topCoordinator, tenant.topCoordinator.id, 'top', draft.top)
    : {id: mint('role', 'top'), kind: 'top' as const, agent: draft.top};
  const first = {...(tenant ?? {id: mint('tenant', 'main'), name: '메인'}), topCoordinator: top, teams};
  return {...(org ?? {version: 1 as const}), tenants: [first, ...(org?.tenants.slice(1) ?? [])]};
}

/** Three-way merge of a list by id. What I did not change follows the newer save, also a removal there. */
function mergeList<T extends {id: string | null}>(original: T[], mine: T[], latest: T[], both: (before: T, mine: T, latest: T) => T): T[] {
  const find = (list: T[], id: string | null) => id === null ? undefined : list.find(item => item.id === id);
  const kept = mine.flatMap(item => {
    const before = find(original, item.id), now = find(latest, item.id);
    if (!before) return [item];
    if (now) return [both(before, item, now)];
    return JSON.stringify(before) === JSON.stringify(item) ? [] : [item];
  });
  return [...kept, ...latest.filter(item => !find(original, item.id) && !find(mine, item.id))];
}
const pickValue = <T,>(before: T, mine: T, latest: T) => JSON.stringify(mine) === JSON.stringify(before) ? latest : mine;

/** Lays my edits over a newer save: teams field by field, agents one by one. */
export function rebase(original: Draft, mine: Draft, latest: Draft): Draft {
  const teams = mergeList(original.teams, mine.teams, latest.teams, (before, team, now) => ({...team,
    name: pickValue(before.name, team.name, now.name), container: pickValue(before.container, team.container, now.container),
    folders: pickValue(before.folders, team.folders, now.folders),
    members: mergeList(before.members, team.members, now.members, pickValue)}));
  return {top: pickValue(original.top, mine.top, latest.top), teams};
}

/** backend/admission.ts: 6 GB kept free plus 3 GB and 0.7 GB of overhead for each container. */
export const memoryGB = (containers: number) => containers ? Math.ceil(6 + 3.7 * containers) : 0;
