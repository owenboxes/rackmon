// The flow as the screen edits it, saved as cables between nodes. Endpoints hold the team's key in the draft, which is its number once saved,
// so a team that has no number yet takes cables too. The rules themselves are shared/patch.mjs.
import type {Agent} from '../../shared/model-settings.mjs';
import {sameModel, type Cable, type Classify, type Patch, type Review} from '../../shared/patch.mjs';
import type {Lang} from '../i18n/dict.js';

/** No modules and no cables means the default wiring, which is saved as no `patch` at all. */
export type Wiring = {modules: (Classify | Review)[]; cables: Cable[]};
export const emptyWiring = (): Wiring => ({modules: [], cables: []});
export const isEmpty = (wiring: Wiring) => !wiring.modules.length && !wiring.cables.length;
export const toPatch = (wiring: Wiring): Patch => ({version: 1, ...wiring});

export type Out = {node: string; out?: string};
export type Drawn = Cable & {normal: boolean};

const sameOut = (cable: Cable, from: Out) => cable.from === from.node && (cable.out ?? '') === (from.out ?? '');
/** The teams below another one, each with the team above it. */
export const lowerOf = (wiring: Wiring): Map<string, string> =>
  new Map(wiring.cables.filter(c => c.out === 'sub' && c.to !== c.from).map(c => [c.to, c.from]));
/** The teams that can take work from elsewhere than a team above them. */
export const topTeams = (wiring: Wiring, teams: string[]) => {
  const lower = lowerOf(wiring);
  return teams.filter(t => !lower.has(t));
};

/** The cables plus the normal ones. resolvePatch() gives nothing for a wiring that is not finished yet. */
export function drawn(wiring: Wiring, teams: string[]): Drawn[] {
  const cables: Drawn[] = wiring.cables.map(c => ({...c, normal: false}));
  const normal = (node: string, out: string | undefined, to: string[]) => {
    if (!wiring.cables.some(c => sameOut(c, {node, out}))) cables.push(...to.map(t => ({from: node, ...(out ? {out} : {}), to: t, normal: true})));
  };
  normal('goal', undefined, ['coordinator']);
  // A team below another one gets its work from that team only.
  normal('coordinator', undefined, topTeams(wiring, teams));
  for (const team of teams) normal(team, undefined, ['merge']);
  for (const m of wiring.modules) normal(m.id, m.kind === 'classify' ? 'unknown' : 'pass', [m.kind === 'classify' ? 'coordinator' : 'merge']);
  return cables;
}

/** One output holds one cable, so a new one replaces it. The coordinator, and a team's way down, hold one per team. */
export function connect(wiring: Wiring, from: Out, to: string): Wiring {
  const many = from.node === 'coordinator' || from.out === 'sub';
  const kept = wiring.cables.filter(c => !sameOut(c, from) || many && c.to !== to);
  return {...wiring, cables: [...kept, {from: from.node, ...(from.out ? {out: from.out} : {}), to}]};
}
/** Where the goal or a branch sends its work. What goes to the coordinator by itself needs nothing saved. */
export function setDestination(wiring: Wiring, from: Out, to: string): Wiring {
  return to === 'coordinator' && (from.node === 'goal' || from.out === 'unknown')
    ? {...wiring, cables: wiring.cables.filter(c => !sameOut(c, from))} : connect(wiring, from, to);
}
export const coordinatorTargets = (wiring: Wiring, teams: string[]) => {
  const top = topTeams(wiring, teams);
  return drawn(wiring, teams).filter(c => c.from === 'coordinator' && top.includes(c.to)).map(c => c.to);
};
/** Nothing saved means every team, so the last one cannot be taken out and choosing all saves nothing. */
export function setCoordinatorTeam(wiring: Wiring, teams: string[], team: string, on: boolean): Wiring {
  const top = topTeams(wiring, teams), now = coordinatorTargets(wiring, teams), next = top.filter(t => t === team ? on : now.includes(t));
  if (!next.length) return wiring;
  const rest = wiring.cables.filter(c => c.from !== 'coordinator');
  return {...wiring, cables: next.length === top.length ? rest : [...rest, ...next.map(to => ({from: 'coordinator', to}))]};
}
const listed = (wiring: Wiring) => wiring.cables.some(c => c.from === 'coordinator');
/** A coordinator with every team it can give work to listed says the same as with none listed. */
function tidy(wiring: Wiring, teams: string[]): Wiring {
  if (!listed(wiring)) return wiring;
  const top = topTeams(wiring, teams), to = new Set(wiring.cables.filter(c => c.from === 'coordinator').map(c => c.to));
  return to.size === top.length && top.every(t => to.has(t)) ? {...wiring, cables: wiring.cables.filter(c => c.from !== 'coordinator')} : wiring;
}

// ---- Teams below a team
/** Puts a team below another, or takes it out again. What led to it leads to the team above, so nothing is left without a place. */
export function setUpper(wiring: Wiring, teams: string[], team: string, upper: string | null): Wiring {
  const rest = wiring.cables.filter(c => !(c.out === 'sub' && c.to === team));
  if (upper === null) {
    if (rest.length === wiring.cables.length) return wiring;
    // A coordinator that lists its teams gets this one back.
    const back = {...wiring, cables: rest};
    return tidy(listed(back) ? connect(back, {node: 'coordinator'}, team) : back, teams);
  }
  const cables: Cable[] = [];
  for (const cable of rest) {
    const next = cable.to === team ? {...cable, to: upper} : cable;
    if (!cables.some(c => sameOut(c, {node: next.from, ...(next.out ? {out: next.out} : {})}) && c.to === next.to)) cables.push(next);
  }
  return tidy({...wiring, cables: [...cables, {from: upper, out: 'sub', to: team}]}, teams);
}

export type PatchTeams = {teams: {id: string; owns: string[]; members: object[]; coordinator?: object}[]};

// ---- Teams
export const teamCables = (wiring: Wiring, teams: string[]) => wiring.cables.filter(c => teams.includes(c.from) || teams.includes(c.to));
/** The reviews some result or other review leads to. */
const fed = (wiring: Wiring) => new Set(wiring.cables.filter(c => c.out !== 'back').map(c => c.to));
/** With these teams go their cables and the reviews that only they led to. Their teams below take their place. */
export function withoutTeams(wiring: Wiring, teams: string[]): Wiring {
  const lost = new Set(teamCables(wiring, teams));
  if (!lost.size) return wiring;
  const below = [...lowerOf(wiring)].filter(([team, upper]) => teams.includes(upper) && !teams.includes(team)).map(([team]) => team);
  let next: Wiring = {...wiring, cables: wiring.cables.filter(c => !lost.has(c))};
  if (listed(wiring)) for (const team of below) next = connect(next, {node: 'coordinator'}, team);
  const before = fed(wiring);
  for (let gone = true; gone;) {
    const now = fed(next), idle = next.modules.find(m => m.kind === 'review' && before.has(m.id) && !now.has(m.id));
    gone = !!idle;
    if (idle) next = {modules: next.modules.filter(m => m !== idle), cables: next.cables.filter(c => c.from !== idle.id && c.to !== idle.id)};
  }
  return next;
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
export const setModule = (wiring: Wiring, next: Classify | Review): Wiring =>
  ({...wiring, modules: wiring.modules.map(m => m.id === next.id ? next : m)});
/** What led into a review that goes leads on to where the review led. */
export function removeModule(wiring: Wiring, id: string): Wiring {
  const review = wiring.modules.some(m => m.id === id && m.kind === 'review');
  const on = review ? wiring.cables.find(c => c.from === id && c.out === 'pass')?.to : undefined;
  return {modules: wiring.modules.filter(m => m.id !== id), cables: wiring.cables.flatMap(c => c.from === id ? []
    : c.to !== id ? [c] : on !== undefined && on !== 'merge' ? [{...c, to: on}] : [])};
}

// ---- Reviews. A team's result goes through its reviews, one way out of each, to merge.
const passOf = (node: string, review: boolean): Out => review ? {node, out: 'pass'} : {node};
/** The reviews each team's result passes, in order. */
export function reviewChains(wiring: Wiring, teams: string[]): Map<string, string[]> {
  const reviews = new Set(wiring.modules.filter(m => m.kind === 'review').map(m => m.id));
  return new Map(teams.map(team => {
    const chain: string[] = [];
    for (let from = passOf(team, false); ; from = passOf(chain.at(-1)!, true)) {
      const to = wiring.cables.find(c => sameOut(c, from))?.to;
      if (to === undefined || !reviews.has(to) || chain.includes(to)) return [team, chain];
      chain.push(to);
    }
  }));
}
/** One way out of a node: to a review, or to merge, which needs no cable. */
const send = (wiring: Wiring, from: Out, to: string): Wiring =>
  to === 'merge' ? {...wiring, cables: wiring.cables.filter(c => !sameOut(c, from))} : connect(wiring, from, to);
export const REVIEW_LIMIT = 2;
/** A new review of these teams' results. It goes as close to merge as it can without looking at another team's
 *  result, so a second review of one team comes before the one it shares, and a second review of all comes after. */
export function addReview(wiring: Wiring, teams: string[], targets: string[], review: Omit<Review, 'id' | 'kind'>): {wiring: Wiring; id: string} {
  const id = free(wiring.modules.map(m => m.id), 'review:'), n = id.slice('review:'.length);
  const chains = reviewChains(wiring, teams);
  const only = (node: string) => teams.every(t => targets.includes(t) || !chains.get(t)!.includes(node));
  // Per target: the output the new review takes over, and where that output led.
  const places = targets.map(team => {
    const chain = chains.get(team)!;
    let i = chain.length - 1;
    while (i >= 0 && !only(chain[i]!)) i--;
    return {from: i < 0 ? passOf(team, false) : passOf(chain[i]!, true), to: chain[i + 1] ?? 'merge'};
  });
  const to = places[0]?.to ?? 'merge';
  // Outputs that lead to different places cannot pass through one review there, so it goes after the last one of each.
  const outs = places.every(p => p.to === to) ? places.map(p => p.from)
    : targets.map(team => { const last = chains.get(team)!.at(-1); return last ? passOf(last, true) : passOf(team, false); });
  let next: Wiring = {...wiring, modules: [...wiring.modules, {...review, name: n === '1' ? review.name : `${review.name} ${n}`, id, kind: 'review'}]};
  for (const from of outs) next = send(next, from, id);
  next = send(next, passOf(id, true), places.every(p => p.to === to) ? to : 'merge');
  return {wiring: {...next, cables: [...next.cables, {from: id, out: 'back', to: 'maker', limit: REVIEW_LIMIT}]}, id};
}
/** The wiring with the review looking at this team's results too, or no longer; null when one way out of each cannot say it. */
export function setReviewTeam(wiring: Wiring, teams: string[], id: string, team: string, on: boolean): Wiring | null {
  const chains = reviewChains(wiring, teams), now = chains.get(team)!;
  if (now.includes(id) === on) return wiring;
  // What follows this review for the teams it looks at follows it for this one too.
  const holder = [...chains.values()].find(c => c.includes(id)), tail = holder ? holder.slice(holder.indexOf(id)) : [id];
  chains.set(team, on ? [...now.filter(x => !tail.includes(x)), ...tail] : now.filter(x => x !== id));
  const after = new Map<string, string>();
  for (const chain of chains.values()) for (const [i, node] of chain.entries()) {
    const to = chain[i + 1] ?? 'merge';
    if ((after.get(node) ?? to) !== to) return null;
    after.set(node, to);
  }
  let next = send(wiring, passOf(team, false), chains.get(team)![0] ?? 'merge');
  for (const [node, to] of after) next = send(next, passOf(node, true), to);
  return next;
}
/** The reviewers to try, best first: an AI the teams do not use, else another model, named, of one they do, and a model
 *  on this PC last. One that would run what a member runs, under the user's own default models, is left out. */
export function reviewerCandidates({used, catalog, local, running = {}}: {
  used: readonly {agent: Agent; model: string}[]; catalog: readonly {provider: string; modelId: string}[]; local: readonly string[];
  running?: Partial<Record<Agent, {model: string}>>;
}): {agent: Agent; model: string}[] {
  const listed = (agent: Agent) => catalog.filter(c => c.provider === agent && c.modelId !== 'cli').map(c => c.modelId);
  // A bare alias names no model. The current Sonnet comes first, a step below the usual Opus, then the other Opus and
  // Sonnet. Fable costs more than any of them, so it is not chosen for the user while one is left; Haiku is last.
  const claude = listed('claude').filter(id => id.startsWith('claude-'));
  const current = ['sonnet', 'opus'].map(family => claude.find(id => id.includes(family)));
  const rank = (id: string) => id.includes('haiku') ? 4 : id.includes('fable') ? 3 : current.includes(id) ? current.indexOf(id) : 2;
  const models = (agent: Agent, ids: readonly string[]) => ids.map(model => ({agent, model}));
  return [
    ...(['antigravity', 'claude'] as const).filter(agent => !used.some(m => m.agent === agent)).map(agent => ({agent: agent as Agent, model: ''})),
    ...models('claude', claude.sort((a, b) => rank(a) - rank(b))),
    ...models('antigravity', listed('antigravity')),
    ...models('opencode', [...new Set(local)]),
  ].filter(({agent, model}) => !used.some(m => m.agent === agent &&
    sameModel(agent, m.model || running[agent]?.model, model || running[agent]?.model)));
}
export const reviewLimit = (wiring: Wiring, id: string) => wiring.cables.find(c => c.from === id && c.out === 'back')?.limit ?? REVIEW_LIMIT;
export const setReviewLimit = (wiring: Wiring, id: string, limit: number): Wiring =>
  ({...wiring, cables: [...wiring.cables.filter(c => c.from !== id || c.out !== 'back'), {from: id, out: 'back', to: 'maker', limit}]});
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
