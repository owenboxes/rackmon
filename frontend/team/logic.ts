// The team builder's draft: only what the screen edits. Saving lays it over the newest organisation,
// so limits, approvals, fallbacks, other tenants and fields this screen does not know stay as they are.
// The rules are written again here because shared/org.mjs reaches node modules; tests compare the two.
import type {AppOrg, AppTeam} from '../../shared/app-api.js';
import type {Agent, Effort} from '../../shared/model-settings.mjs';
import type {ModelRow, ModelsView} from '../../shared/models.js';
import type {Role, RoleKind} from '../../shared/org.mjs';
import {validatePatch, type PatchIssue} from '../../shared/patch.mjs';
import type {Lang} from '../i18n/dict.js';
import {failedMostCoding, isDownloaded} from '../models/logic.js';
import {addReview, isEmpty, lowerOf, remap, setUpper, toPatch, type PatchTeams, type Wiring} from '../patch/logic.js';

/** The AI a role runs on. '' for model or effort means the default. */
export type Choice = {agent: Agent; model: string; effort: Effort | ''};
/** id is null until the first save; slug is the name part of a new role's id. name is what the user typed, '' for none.
    advisor is the AI this role is saved as an advisor with. */
export type Member = Choice & {key: string; id: string | null; slug: string; name: string; coord: boolean; advisor: Agent | null};
export type TopDraft = Choice & {name: string};
/** folders is the text box: one folder per line. */
export type DraftTeam = {key: string; id: string | null; slug: string; name: string; container: boolean; folders: string; members: Member[]};
/** patch: the cables on the back of the rack. Its ends name teams by key. */
export type Draft = {top: TopDraft; teams: DraftTeam[]; patch: Wiring};

export const EXTRA_AGENTS = ['opencode', 'copilot'] as const;
export type ExtraAgent = (typeof EXTRA_AGENTS)[number];
export const isExtraAgent = (agent: Agent): agent is ExtraAgent => agent === 'opencode' || agent === 'copilot';
export const isAdvisor = (member: Pick<Member, 'agent' | 'coord' | 'advisor'>): boolean =>
  !member.coord && member.advisor === member.agent;
export const canUseExtraAgent = (team: Pick<DraftTeam, 'container'>, member: Pick<Member, 'agent' | 'coord' | 'advisor'>): boolean =>
  !team.container && !member.coord && !isAdvisor(member);

const modelKey = (id: string) => (id.slice(id.lastIndexOf('/') + 1).includes(':') ? id : id + ':latest').toLowerCase();
/** Installed Ollama models that support tools; partial downloads and LM Studio models are excluded. */
export const pickableLocalModels = (view: ModelsView | undefined): ModelRow[] =>
  (view?.models ?? []).filter(row => row.server === 'ollama' && isDownloaded(row) && row.installed?.tools === true);
export const defaultLocalModel = (models: readonly ModelRow[]): string =>
  (models.find(m => m.id === DEFAULT_GOAL_MODELS.opencode) ?? models.find(m => !failedMostCoding(m)) ?? models[0])?.id ?? '';
export const localModelRow = (view: ModelsView | undefined, modelId: string): ModelRow | undefined => {
  if (!view || !modelId) return undefined;
  const key = modelKey(modelId);
  return view.models.find(m => m.server === 'ollama' && modelKey(m.id) === key);
};

const DOC_FOLDERS = new Set(['docs', 'doc', 'documentation', 'notes', 'memo', 'writing', 'research', 'drafts', 'content', 'blog', '문서', '조사', '글', '메모']);
const CODE_NAME = /code|coding|dev|web|app|server|backend|frontend|screen|api|ui|build|eng|test|코딩|개발|화면|서버|프론트|백엔드|구현|앱/i;
/** True unless every owned folder is docs/writing only and the team name does not indicate coding. */
export function isCodingTeam(team: Pick<DraftTeam, 'name' | 'folders'>): boolean {
  if (CODE_NAME.test(team.name)) return true;
  const folders = parseFolders(team.folders);
  if (!folders.length) return true;
  return !folders.every(folder => DOC_FOLDERS.has(folder.split('/')[0]!.toLowerCase()));
}

export const AGENT_NAMES: Record<Agent, string> = {claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', copilot: 'Copilot'};
/** What a goal run uses for a role without a model (backend/goal-api.ts models()); a test compares the two. */
export const DEFAULT_GOAL_MODELS: Record<Agent, string> =
  {opencode: 'ornith-1.5:9b', copilot: 'cli', claude: 'claude-opus-5-6', codex: 'gpt-6.1-sol', antigravity: 'gemini-4-neon-medium'};

// A role without a stored name is labelled from its id, so preset names follow the screen's language.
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
const member = (slug: string, agent: Agent, coord = false): Member =>
  ({key: key(), id: null, slug, name: '', agent, model: '', effort: '', coord, advisor: null});
const draftTeam = (slug: string, name: string, folders: string[], members: Member[], container = true): DraftTeam =>
  ({key: key(), id: null, slug, name, container, folders: folders.join('\n'), members});

export const PRESETS = ['solo', 'base', 'web', 'write', 'own'] as const;
export type Preset = (typeof PRESETS)[number];
export function presetDraft(preset: Preset, lang: Lang): DraftTeam[] {
  const l = (ko: string, en: string) => lang === 'ko' ? ko : en;
  switch (preset) {
    case 'solo': return [draftTeam('work', l('작업 팀', 'Work team'), ['src', 'tests', 'docs'], [member('owner', 'claude', true)])];
    case 'base': return [draftTeam('dev', l('개발 팀', 'Dev team'), ['src', 'tests'],
      [member('lead', 'claude', true), member('builder', 'codex'), member('reviewer', 'claude')])];
    case 'web': return [
      draftTeam('screen', l('화면 팀', 'Screen team'), ['frontend'], [member('screen-lead', 'claude', true), member('screen-builder', 'claude')]),
      draftTeam('server', l('서버 팀', 'Server team'), ['backend', 'shared'], [member('server-lead', 'codex', true), member('server-builder', 'codex')])];
    case 'write': return [draftTeam('research', l('조사 팀', 'Research team'), ['docs'],
      [member('editor', 'claude', true), member('researcher', 'antigravity')], false)];
    case 'own': return [draftTeam('team', l('새 팀', 'New team'), ['src'], [member('agent', 'claude', true)])];
  }
}

const rolesOf = (team: AppTeam): Role[] => [...(team.coordinator ? [team.coordinator] : []), ...team.members];
const read = (role: Role | undefined): TopDraft =>
  ({agent: role?.agent ?? 'claude', name: role?.name ?? '', model: role?.model ?? '', effort: role?.effort ?? ''});
export function readDraft(org: AppOrg | null): Draft {
  const tenant = org?.tenants[0];
  return {top: read(tenant?.topCoordinator), teams: (tenant?.teams ?? []).map(team => ({
    key: team.id, id: team.id, slug: team.id.slice(5), name: team.name, container: team.container !== false, folders: team.owns.join('\n'),
    members: rolesOf(team).map(role => ({...read(role), key: role.id, id: role.id, slug: role.id.slice(5),
      coord: role.kind === 'team-coordinator', advisor: role.kind === 'advisor' ? role.agent : null})),
  })), patch: {modules: tenant?.patch?.modules ?? [], cables: tenant?.patch?.cables ?? []}};
}

// ---- Editing
const change = (team: DraftTeam, at: string, patch: (old: Member) => Partial<Member>): DraftTeam =>
  ({...team, members: team.members.map(m => m.key === at ? {...m, ...patch(m)} : m)});
/** A model and an effort belong to one AI, so another AI starts from its own defaults. */
export const withAgent = <T extends Choice>(choice: T, agent: Agent): T =>
  agent === choice.agent ? choice : {...choice, agent, model: '', effort: ''};
export const setAgent = (team: DraftTeam, at: string, agent: Agent) =>
  change(team, at, old => ({...withAgent(old, agent), advisor:agent==='antigravity'&&old.agent!==agent?null:old.advisor, coord: old.coord && !(agent === 'antigravity'&&team.container) && !isExtraAgent(agent)}));

/** Antigravity can coordinate without a container; OpenCode and Copilot remain workers. */
export function setCoordinator(team: DraftTeam, at: string, on: boolean): DraftTeam {
  const agent = team.members.find(m => m.key === at)?.agent;
  if (on && (agent === 'antigravity'&&team.container || (agent !== undefined && isExtraAgent(agent)))) return team;
  return {...team, members: team.members.map(m => ({...m, coord: m.key === at ? on : m.coord && !on}))};
}
/** A slug no role on screen has, so the label shown before saving is the one shown after it. */
function freeAgent(teams: DraftTeam[]): Member {
  const taken = new Set(teams.flatMap(t => t.members.map(m => m.slug.toLowerCase())));
  let slug = 'agent';
  for (let n = 2; taken.has(slug); n++) slug = 'agent-' + n;
  return member(slug, 'claude');
}
export const addMember = (team: DraftTeam, others: DraftTeam[] = []): DraftTeam =>
  ({...team, members: [...team.members, freeAgent([...others, team])]});

/** Segments of a folder, or null when the server would refuse it (shared/org.mjs and backend/plan.ts). */
function folderParts(folder: string): string[] | null {
  if (/^\/|[:*?[\]{}\0-\x1f]/.test(folder)) return null;
  const parts = folder.toLowerCase().split('/');
  return parts.some(part => !part || /[. ]$/.test(part)) ? null : parts;
}
export const parseFolders = (text: string) => text.split('\n').map(line => line.trim().replace(/\\/g, '/').replace(/(?<=.)\/$/, '')).filter(Boolean);
const overlaps = (a: string[], b: string[]) => a.slice(0, b.length).every((part, i) => part === b[i]);

/** The line for a folder picked on this PC: relative to the project folder. Windows ignores case, so Windows paths do here. */
export function pickedFolder(root: string, picked: string):
  {ok: true; folder: string} | {ok: false; reason: 'outside' | 'whole'} | {ok: false; reason: 'bad'; folder: string} {
  const split = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  const windows = /^(?:[a-z]:|\\\\|\/\/)/i.test(root), same = (part: string) => windows ? part.toLowerCase() : part;
  const base = split(root), parts = split(picked);
  if (parts.length < base.length || base.some((part, i) => same(part) !== same(parts[i]!))) return {ok: false, reason: 'outside'};
  // The rules have no way to write the whole project: an empty path and '.' are both refused.
  if (parts.length === base.length) return {ok: false, reason: 'whole'};
  const folder = parts.slice(base.length).join('/');
  return folderParts(folder) && parseFolders(folder)[0] === folder ? {ok: true, folder} : {ok: false, reason: 'bad', folder};
}
/** The text box with the folder as a new line; unchanged when it is listed already. */
export function addFolder(text: string, folder: string): string {
  if (parseFolders(text).some(line => line.toLowerCase() === folder.toLowerCase())) return text;
  const kept = text.trimEnd();
  return kept ? kept + '\n' + folder : folder;
}

/** The member who takes over as coordinator, first in the list; whoever led stays as a worker. */
export function addTeamCoordinator(team: DraftTeam, others: DraftTeam[] = []): DraftTeam {
  const taken = new Set([...others, team].flatMap(t => t.members.map(m => m.slug.toLowerCase())));
  let slug = 'lead';
  for (let n = 2; taken.has(slug); n++) slug = 'lead-' + n;
  return {...team, members: [member(slug, 'claude', true), ...team.members.map(m => ({...m, coord: false}))]};
}

export function addTeam(draft: Draft, lang: Lang): Draft {
  const used = draft.teams.flatMap(t => parseFolders(t.folders)).flatMap(f => {const parts = folderParts(f); return parts ? [parts] : [];});
  const free = ['src', 'frontend', 'backend', 'docs', 'tests', 'scripts'].find(f => !used.some(parts => overlaps(parts, [f])));
  const team = presetDraft('own', lang)[0]!;
  // Cables from the coordinator name the teams it gives work to, so a new team gets one too.
  const named = draft.patch.cables.some(c => c.from === 'coordinator');
  return {...draft, teams: [...draft.teams, {...team, folders: free ?? '', members: [{...freeAgent(draft.teams), coord: true}]}],
    patch: named ? {...draft.patch, cables: [...draft.patch.cables, {from: 'coordinator', to: team.key}]} : draft.patch};
}

// ---- Teams below a team, and reviews
/** The AIs that can answer without tools: what shared/patch.mjs asks of a reviewer and of the lead above other teams. */
export const TOOL_FREE: readonly Agent[] = ['claude', 'antigravity', 'opencode'];
export type UpperRefusal = 'depth' | 'lead';
/** Why this team cannot have a team below it, or why `moving` cannot be that team; null when it can. */
export function upperRefusal(draft: Draft, upper: string, moving?: string): UpperRefusal | null {
  const lower = lowerOf(draft.patch);
  if (lower.has(upper) || moving !== undefined && [...lower.values()].includes(moving)) return 'depth';
  const lead = draft.teams.find(t => t.key === upper)?.members.find(m => m.coord);
  return lead && TOOL_FREE.includes(lead.agent) ? null : 'lead';
}
/** A new team below `upper`: like any new team, but its work comes from there only. */
export function addTeamBelow(draft: Draft, upper: string, lang: Lang): Draft {
  const next = addTeam(draft, lang);
  return {...next, patch: setUpper(next.patch, next.teams.map(t => t.key), next.teams.at(-1)!.key, upper)};
}
/** The first of these AIs the rules take as the reviewer of these teams' results; null when none is another AI than theirs. */
export function pickReviewer<T extends {agent: Agent; model: string}>(draft: Draft, targets: string[], candidates: readonly T[]): T | null {
  const keys = draft.teams.map(t => t.key);
  return candidates.find(({agent, model}) => {
    const {wiring} = addReview(draft.patch, keys, targets, {name: 'x', agent, ...(model ? {model} : {})});
    const path = `modules.${wiring.modules.length - 1}.`;
    return !patchIssues({...draft, patch: wiring}).some(i => i.path.startsWith(path));
  }) ?? null;
}

// ---- Rules
export type IssueCode = 'topAgent' | 'noTeam' | 'teamName' | 'noAgent' | 'noCoordinator' | 'manyCoordinators'
  | 'noFolder' | 'badFolder' | 'overlap' | 'badName' | 'coordinatorAgent' | 'containerAgent' | 'noWorker';
/** at: 'top', 'teams', or the key of a team or member. */
export type Issue = {at: string; code: IssueCode; value?: string};
/** The name rule of shared/org.mjs, after the spaces around it are dropped. */
const badName = (name: string) => name.trim().length > 80 || /\p{Cc}/u.test(name.trim());

export function check(draft: Draft): Issue[] {
  const issues: Issue[] = [], add = (at: string, code: IssueCode, value?: string) => issues.push({at, code, ...(value ? {value} : {})});
  if (draft.top.agent !== 'claude' && draft.top.agent !== 'antigravity') add('top', 'topAgent');
  if (badName(draft.top.name)) add('top', 'badName');
  if (!draft.teams.length) add('teams', 'noTeam');
  const owned: {team: string; parts: string[]; folder: string}[] = [];
  for (const team of draft.teams) {
    if (!team.name.trim()) add(team.key, 'teamName');
    const leads = team.members.filter(m => m.coord);
    if (!team.members.length) add(team.key, 'noAgent');
    else if (team.container && !leads.length) add(team.key, 'noCoordinator');
    // Without a coordinator someone has to change files, and an advisor does not.
    else if (!leads.length && !team.members.some(m => !isAdvisor(m))) add(team.key, 'noWorker');
    if (leads.length > 1) add(team.key, 'manyCoordinators');
    for (const m of team.members) {
      if (m.coord && isExtraAgent(m.agent)) add(m.key, 'coordinatorAgent', AGENT_NAMES[m.agent]);
      if (team.container && (isExtraAgent(m.agent)||m.agent==='antigravity'&&!isAdvisor(m))) add(m.key, 'containerAgent', AGENT_NAMES[m.agent]);
      if (badName(m.name)) add(m.key, 'badName');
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

/** What the wiring's rules need of the teams on screen, numbered by key. */
export const patchTenant = (draft: Draft): PatchTeams => ({teams: draft.teams.map(team => {
  const coordinator = team.members.find(m => m.coord);
  return {id: team.key, owns: parseFolders(team.folders), members: team.members, ...(coordinator ? {coordinator} : {})};
})});
export const patchIssues = (draft: Draft): PatchIssue[] =>
  isEmpty(draft.patch) ? [] : validatePatch(toPatch(draft.patch), patchTenant(draft));

// ---- Saving
const allowed = (kind: RoleKind, agent: Agent, container?:boolean) =>
  isExtraAgent(agent) ? kind === 'worker' : agent==='antigravity'&&kind!=='top'&&kind!=='advisor'&&container===true?false:kind === 'top' || kind === 'advisor' ? agent !== 'codex' : agent !== 'antigravity'||container===false;
/** The saved role with what the draft says. An unchanged one stays the very same object. */
function roleWith<K extends RoleKind>(old: Role | undefined, id: string, kind: K, to: TopDraft, container?:boolean): Role<K> {
  const name = to.name === (old?.name ?? '') ? old?.name : to.name.trim() || undefined;
  const {agent} = to, model = to.model || undefined, effort = to.effort || undefined;
  if (old && old.kind === kind && old.agent === agent && old.name === name && old.model === model && old.effort === effort) return old as Role<K>;
  const next: Role<K> = {...old, id, kind, agent};
  delete next.name;
  delete next.model;
  delete next.effort;
  Object.assign(next, name && {name}, model && {model}, effort && {effort});
  if (next.fallback) next.fallback = next.fallback.filter(other => other !== agent && !isExtraAgent(other) && allowed(kind, other,container));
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
  const ids = new Map<string, string>();
  const teams = draft.teams.map(team => {
    const old = team.id === null ? undefined : tenant?.teams.find(t => t.id === team.id);
    const roles = old ? rolesOf(old) : [];
    const built = team.members.map(m => {
      const before = m.id === null ? undefined : roles.find(r => r.id === m.id);
      const kind: RoleKind = m.coord ? 'team-coordinator' : isAdvisor(m) ? 'advisor' : 'worker';
      return roleWith(before, m.id ?? mint('role', m.slug), kind, m,team.container);
    });
    const coordinator = built.find(r => r.kind === 'team-coordinator');
    const next = {...old, id: team.id ?? mint('team', team.slug), name: team.name === old?.name ? old.name : team.name.trim(),
      owns: old && team.folders === old.owns.join('\n') ? old.owns : parseFolders(team.folders),
      ...(coordinator ? {coordinator} : {}), members: built.filter(r => r !== coordinator)} as AppTeam;
    if (!coordinator) delete next.coordinator;
    // A team saved before the switch existed keeps having no key while its switch stays on.
    if (!team.container) next.container = false;
    else if (old && 'container' in old) next.container = true;
    ids.set(team.key, next.id);
    return next;
  });
  const top = tenant ? roleWith(tenant.topCoordinator, tenant.topCoordinator.id, 'top', draft.top)
    : roleWith(undefined, mint('role', 'top'), 'top', draft.top);
  const first: AppOrg['tenants'][number] = {...(tenant ?? {id: mint('tenant', 'main'), name: '메인'}), topCoordinator: top, teams};
  if (isEmpty(draft.patch)) delete first.patch;
  else first.patch = toPatch(remap(draft.patch, ids));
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

/** AI, model and effort are taken from one side together; the name and the other fields each on their own. */
function mergeRole<T extends TopDraft>(before: T, mine: T, latest: T): T {
  const ai = ({agent, model, effort}: Choice) => ({agent, model, effort});
  return {...mine, ...pickValue(ai(before), ai(mine), ai(latest)), name: pickValue(before.name, mine.name, latest.name)};
}
const mergeMember = (before: Member, mine: Member, latest: Member): Member => ({...mergeRole(before, mine, latest),
  coord: pickValue(before.coord, mine.coord, latest.coord), advisor: pickValue(before.advisor, mine.advisor, latest.advisor)});

/** Lays my edits over a newer save: teams field by field, agents one by one. */
export function rebase(original: Draft, mine: Draft, latest: Draft): Draft {
  const teams = mergeList(original.teams, mine.teams, latest.teams, (before, team, now) => ({...team,
    name: pickValue(before.name, team.name, now.name), container: pickValue(before.container, team.container, now.container),
    folders: pickValue(before.folders, team.folders, now.folders),
    members: mergeList(before.members, team.members, now.members, mergeMember)}));
  return {top: mergeRole(original.top, mine.top, latest.top), teams, patch: pickValue(original.patch, mine.patch, latest.patch)};
}

/** backend/admission.ts: 6 GB kept free plus 3 GB and 0.7 GB of overhead for each container. */
export const memoryGB = (containers: number) => containers ? Math.ceil(6 + 3.7 * containers) : 0;
