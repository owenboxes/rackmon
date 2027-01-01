// The flow as the screen edits it, saved as cables between nodes. Endpoints hold the team's key in the draft, which is its number once saved,
// so a team that has no number yet takes cables too. The rules themselves are shared/patch.mjs.
import type {Cable, Classify, Patch, Review} from '../../shared/patch.mjs';
import type {Lang} from '../i18n/dict.js';

/** No modules and no cables means the default wiring, which is saved as no `patch` at all. */
export type Wiring = {modules: (Classify | Review)[]; cables: Cable[]};
export const emptyWiring = (): Wiring => ({modules: [], cables: []});
export const isEmpty = (wiring: Wiring) => !wiring.modules.length && !wiring.cables.length;
export const toPatch = (wiring: Wiring): Patch => ({version: 1, ...wiring});

export type Out = {node: string; out?: string};
export type Drawn = Cable & {normal: boolean};

const sameOut = (cable: Cable, from: Out) => cable.from === from.node && (cable.out ?? '') === (from.out ?? '');

/** The cables plus the normal ones. resolvePatch() gives nothing for a wiring that is not finished yet. */
export function drawn(wiring: Wiring, teams: string[]): Drawn[] {
  const cables: Drawn[] = wiring.cables.map(c => ({...c, normal: false}));
  const normal = (node: string, out: string | undefined, to: string[]) => {
    if (!wiring.cables.some(c => sameOut(c, {node, out}))) cables.push(...to.map(t => ({from: node, ...(out ? {out} : {}), to: t, normal: true})));
  };
  normal('goal', undefined, ['coordinator']);
  normal('coordinator', undefined, teams);
  for (const team of teams) normal(team, undefined, ['merge']);
  for (const m of wiring.modules) normal(m.id, m.kind === 'classify' ? 'unknown' : 'pass', [m.kind === 'classify' ? 'coordinator' : 'merge']);
  return cables;
}

/** One output holds one cable, so a new one replaces it. The coordinator holds one per team. */
export function connect(wiring: Wiring, from: Out, to: string): Wiring {
  const kept = wiring.cables.filter(c => !sameOut(c, from) || from.node === 'coordinator' && c.to !== to);
  return {...wiring, cables: [...kept, {from: from.node, ...(from.out ? {out: from.out} : {}), to}]};
}
/** Where the goal or a branch sends its work. What goes to the coordinator by itself needs nothing saved. */
export function setDestination(wiring: Wiring, from: Out, to: string): Wiring {
  return to === 'coordinator' && (from.node === 'goal' || from.out === 'unknown')
    ? {...wiring, cables: wiring.cables.filter(c => !sameOut(c, from))} : connect(wiring, from, to);
}
export const coordinatorTargets = (wiring: Wiring, teams: string[]) =>
  drawn(wiring, teams).filter(c => c.from === 'coordinator' && teams.includes(c.to)).map(c => c.to);
/** Nothing saved means every team, so the last one cannot be taken out and choosing all saves nothing. */
export function setCoordinatorTeam(wiring: Wiring, teams: string[], team: string, on: boolean): Wiring {
  const now = coordinatorTargets(wiring, teams), next = teams.filter(t => t === team ? on : now.includes(t));
  if (!next.length) return wiring;
  const rest = wiring.cables.filter(c => c.from !== 'coordinator');
  return {...wiring, cables: next.length === teams.length ? rest : [...rest, ...next.map(to => ({from: 'coordinator', to}))]};
}

export type PatchTeams = {teams: {id: string; owns: string[]; members: object[]}[]};

// ---- Teams
export const teamCables = (wiring: Wiring, teams: string[]) => wiring.cables.filter(c => teams.includes(c.from) || teams.includes(c.to));
export function withoutTeams(wiring: Wiring, teams: string[]): Wiring {
  const lost = new Set(teamCables(wiring, teams));
  return lost.size ? {...wiring, cables: wiring.cables.filter(c => !lost.has(c))} : wiring;
}
export const remap = (wiring: Wiring, ids: Map<string, string>): Wiring =>
  ({...wiring, cables: wiring.cables.map(c => ({...c, from: ids.get(c.from) ?? c.from, to: ids.get(c.to) ?? c.to}))});

// ---- Modules
/** Asked of a small model. Without a model the app's default for Claude would be the largest one. */
export const SMALL_MODEL = 'claude-haiku-5-5';
const free = (taken: string[], prefix: string) => {
  let n = 1;
  while (taken.includes(prefix + n)) n++;
  return prefix + n;
};
// The Korean sentences are the ones scripts/classify-eval.mts measured. The English ones are translations, not measured.
const DEFAULT_BRANCHES = {ko: [['쉬움', '한 사람이 계획 없이 바로 끝낼 수 있다. 바꿀 것이 작고 분명해서 나눌 필요가 없다.'],
  ['어려움', '먼저 계획해서 여러 과제로 나눠야 한다. 여러 부분이 얽혀 있거나, 설계하거나 원인을 찾아야 하거나, 잘못되면 피해가 크다.']],
en: [['Easy', 'One person can finish it right away without a plan. The change is small and clear, so it need not be split.'],
  ['Hard', 'It has to be planned and split into several tasks first. Parts are tangled, it needs design or finding a cause, or a mistake is costly.']]} as const;
const byModel = (): Classify['by'] => ({type: 'model', agent: 'claude', model: SMALL_MODEL});

export function addClassify(wiring: Wiring, lang: Lang): Wiring {
  const id = free(wiring.modules.map(m => m.id), 'classify:'), n = id.slice('classify:'.length);
  return {...wiring, modules: [...wiring.modules, {id, kind: 'classify', name: (lang === 'ko' ? '분류' : 'Sort') + (n === '1' ? '' : ' ' + n),
    branches: DEFAULT_BRANCHES[lang].map(([name, hint], i) => ({id: 'b' + (i + 1), name, hint})), by: byModel()}]};
}
export const setModule = (wiring: Wiring, next: Classify): Wiring => ({...wiring, modules: wiring.modules.map(m => m.id === next.id ? next : m)});
export const removeModule = (wiring: Wiring, id: string): Wiring =>
  ({modules: wiring.modules.filter(m => m.id !== id), cables: wiring.cables.filter(c => c.from !== id && c.to !== id)});
/** A new branch starts at the coordinator, so adding one leaves nothing to fix. */
export function addBranch(wiring: Wiring, id: string, name: string): Wiring {
  const module = wiring.modules.find((m): m is Classify => m.id === id && m.kind === 'classify');
  if (!module) return wiring;
  const branch = free(module.branches.map(b => b.id), 'b');
  return connect(setModule(wiring, {...module, branches: [...module.branches, {id: branch, name, hint: ''}]}), {node: id, out: branch}, 'coordinator');
}
/** Its cables and its words go with it. */
export function removeBranch(wiring: Wiring, id: string, branch: string): Wiring {
  return {modules: wiring.modules.map(m => m.id !== id || m.kind !== 'classify' ? m : {...m, branches: m.branches.filter(b => b.id !== branch),
    by: m.by.type === 'rule' ? {...m.by, rules: m.by.rules.filter(r => r.branch !== branch)} : m.by}),
  cables: wiring.cables.filter(c => c.from !== id || c.out !== branch)};
}
export const parseWords = (text: string) => text.split(/[,\n]/).map(w => w.trim()).filter(Boolean);
export function setWords(module: Classify, branch: string, words: string[]): Classify {
  const rules = module.by.type === 'rule' ? module.by.rules : [];
  return {...module, by: {type: 'rule', rules: module.branches.flatMap(({id}) => {
    const list = id === branch ? words : rules.find(r => r.branch === id)?.words ?? [];
    return list.length ? [{branch: id, words: list}] : [];
  })}};
}
export const setMethod = (module: Classify, type: 'rule' | 'model'): Classify =>
  module.by.type === type ? module : {...module, by: type === 'rule' ? {type, rules: []} : byModel()};

// ---- Presets
export const DIFFICULTY = 'classify:difficulty';
/** Easy work goes straight to one team; hard work and "not sure" go to the coordinator. */
export function easyWiring(team: string, lang: Lang): Wiring {
  const id = DIFFICULTY, names = DEFAULT_BRANCHES[lang];
  return {modules: [{id, kind: 'classify', name: lang === 'ko' ? '난이도' : 'Difficulty',
    branches: [{id: 'easy', name: names[0][0], hint: names[0][1]}, {id: 'hard', name: names[1][0], hint: names[1][1]}], by: byModel()}],
  cables: [{from: 'goal', to: id}, {from: id, out: 'easy', to: team}, {from: id, out: 'hard', to: 'coordinator'}]};
}
/** The same, added to what is there: the teams the coordinator gives work to stay. A sorting by difficulty that was only
    cut off from the goal comes back as it was saved. */
export function splitByDifficulty(wiring: Wiring, team: string, lang: Lang): Wiring {
  if (wiring.modules.some(m => m.id === DIFFICULTY)) return setDestination(wiring, {node: 'goal'}, DIFFICULTY);
  const easy = easyWiring(team, lang);
  return {modules: [...wiring.modules, ...easy.modules],
    cables: [...wiring.cables.filter(c => c.from !== 'goal' && c.from !== DIFFICULTY && c.to !== DIFFICULTY), ...easy.cables]};
}
