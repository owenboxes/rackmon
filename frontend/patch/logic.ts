// The wiring as the screen edits it. Endpoints hold the team's key in the draft, which is its number once saved,
// so a team that has no number yet takes cables too. The rules themselves are shared/patch.mjs.
import {validatePatch, type Cable, type Classify, type Patch, type Review} from '../../shared/patch.mjs';
import type {Lang} from '../i18n/dict.js';

/** No modules and no cables means the default wiring, which is saved as no `patch` at all. */
export type Wiring = {modules: (Classify | Review)[]; cables: Cable[]};
export const emptyWiring = (): Wiring => ({modules: [], cables: []});
export const isEmpty = (wiring: Wiring) => !wiring.modules.length && !wiring.cables.length;
export const toPatch = (wiring: Wiring): Patch => ({version: 1, ...wiring});

export type Out = {node: string; out?: string};
export type Jack = Out & {side: 'in' | 'out'};
export const jackId = (jack: Jack) => `${jack.side}|${jack.node}|${jack.out ?? ''}`;
export type Drawn = Cable & {normal: boolean};

const classifiers = (wiring: Wiring) => wiring.modules.filter((m): m is Classify => m.kind === 'classify');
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

function walk(cables: Cable[], start: string): Set<string> {
  const seen = new Set([start]);
  for (const node of seen) for (const c of cables) if (c.from === node && c.out !== 'back') seen.add(c.to);
  return seen;
}
/** Teams no work comes to. The rules allow it, so the screen has to say it. */
export function unreached(wiring: Wiring, teams: string[]): string[] {
  const reached = walk(drawn(wiring, teams), 'goal');
  return teams.filter(t => !reached.has(t));
}

/** One output holds one cable, so a new one replaces it. The coordinator holds one per team. */
export function connect(wiring: Wiring, from: Out, to: string): Wiring {
  const kept = wiring.cables.filter(c => !sameOut(c, from) || from.node === 'coordinator' && c.to !== to);
  return {...wiring, cables: [...kept, {from: from.node, ...(from.out ? {out: from.out} : {}), to}]};
}
export const disconnect = (wiring: Wiring, index: number): Wiring => ({...wiring, cables: wiring.cables.filter((_, i) => i !== index)});

export type PatchTeams = {teams: {id: string; owns: string[]; members: object[]}[]};
function allowed(wiring: Wiring, tenant: PatchTeams, from: Out, to: string): boolean {
  // Already there. The coordinator's normal cables can still be plugged: that keeps the work to those teams.
  if (from.node === to || drawn(wiring, tenant.teams.map(t => t.id)).some(c => sameOut(c, from) && c.to === to && !(c.normal && from.node === 'coordinator'))) return false;
  const next = connect(wiring, from, to), at = `cables.${next.cables.length - 1}`;
  if (validatePatch(toPatch(next), tenant).some(e => e.path === at || e.path.startsWith(at + '.'))) return false;
  // Checked here too: the shared check stops before the graph while anything else is still wrong.
  return !walk(drawn(next, tenant.teams.map(t => t.id)), to).has(from.node);
}

export const outputsOf = (wiring: Wiring, tenant: PatchTeams): Out[] => [{node: 'goal'},
  ...classifiers(wiring).flatMap(m => [...m.branches.map(b => ({node: m.id, out: b.id})), {node: m.id, out: 'unknown'}]),
  {node: 'coordinator'}, ...tenant.teams.map(t => ({node: t.id}))];
export const inputsOf = (wiring: Wiring, tenant: PatchTeams): string[] =>
  [...classifiers(wiring).map(m => m.id), 'coordinator', ...tenant.teams.map(t => t.id), 'merge'];

/** The jacks this jack can be joined to now: what lights up while dragging and what the list offers. */
export function targets(wiring: Wiring, tenant: PatchTeams, jack: Jack): Jack[] {
  return jack.side === 'out'
    ? inputsOf(wiring, tenant).filter(to => allowed(wiring, tenant, jack, to)).map(node => ({node, side: 'in'}))
    : outputsOf(wiring, tenant).filter(from => allowed(wiring, tenant, from, jack.node)).map(from => ({...from, side: 'out'}));
}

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
const DEFAULT_BRANCHES = {ko: [['쉬움', '파일 하나를 조금 고치는 일'], ['어려움', '여러 곳을 고치거나 설계가 필요한 일']],
  en: [['Easy', 'A small change in one file'], ['Hard', 'Changes in several places, or design']]} as const;
const byModel = (): Classify['by'] => ({type: 'model', agent: 'claude', model: SMALL_MODEL});

export function addClassify(wiring: Wiring, lang: Lang): Wiring {
  const id = free(wiring.modules.map(m => m.id), 'classify:'), n = id.slice('classify:'.length);
  return {...wiring, modules: [...wiring.modules, {id, kind: 'classify', name: (lang === 'ko' ? '분류' : 'Sort') + (n === '1' ? '' : ' ' + n),
    branches: DEFAULT_BRANCHES[lang].map(([name, hint], i) => ({id: 'b' + (i + 1), name, hint})), by: byModel()}]};
}
export const setModule = (wiring: Wiring, next: Classify): Wiring => ({...wiring, modules: wiring.modules.map(m => m.id === next.id ? next : m)});
export const removeModule = (wiring: Wiring, id: string): Wiring =>
  ({modules: wiring.modules.filter(m => m.id !== id), cables: wiring.cables.filter(c => c.from !== id && c.to !== id)});
export const addBranch = (wiring: Wiring, id: string, name: string): Wiring => ({...wiring, modules: wiring.modules.map(m =>
  m.id !== id || m.kind !== 'classify' ? m : {...m, branches: [...m.branches, {id: free(m.branches.map(b => b.id), 'b'), name, hint: ''}]})});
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
/** Easy work goes straight to one team; hard work and "not sure" go to the coordinator. */
export function easyWiring(team: string, lang: Lang): Wiring {
  const id = 'classify:difficulty', names = DEFAULT_BRANCHES[lang];
  return {modules: [{id, kind: 'classify', name: lang === 'ko' ? '난이도' : 'Difficulty',
    branches: [{id: 'easy', name: names[0][0], hint: names[0][1]}, {id: 'hard', name: names[1][0], hint: names[1][1]}], by: byModel()}],
  cables: [{from: 'goal', to: id}, {from: id, out: 'easy', to: team}, {from: id, out: 'hard', to: 'coordinator'}]};
}

// ---- Drawing
export type Point = {x: number; y: number};
export type Run = {a: Point; b: Point; right: boolean; bus?: string};
/** Square cables in the side gutters, work on the left and results on the right, so none crosses a label.
    Cables whose heights overlap take lanes of their own; the shortest lie closest to the rack. */
export function routes(runs: Run[], width: number): string[] {
  const paths: string[] = [];
  for (const right of [false, true]) {
    // Runs of one bus take a lane together.
    const groups = new Map<string | number, {run: Run; i: number}[]>();
    runs.forEach((run, i) => {
      if (run.right !== right) return;
      const key = run.bus ?? i;
      groups.set(key, [...groups.get(key) ?? [], {run, i}]);
    });
    const spans = [...groups.values()].map(group => {
      const ys = group.flatMap(({run}) => [run.a.y, run.b.y]);
      return {group, low: Math.min(...ys), high: Math.max(...ys)};
    }).sort((m, n) => m.high - m.low - (n.high - n.low));
    const lanes: {low: number; high: number}[][] = [];
    const placed = spans.flatMap(span => {
      let lane = lanes.findIndex(taken => taken.every(o => span.high < o.low - 4 || span.low > o.high + 4));
      if (lane < 0) lane = lanes.push([]) - 1;
      lanes[lane]!.push(span);
      return span.group.map(({run, i}) => ({...run, i, lane}));
    });
    for (const {a, b, i, lane} of placed) {
      const edge = right ? Math.max(a.x, b.x) : Math.min(a.x, b.x), room = right ? width - edge : edge;
      const first = Math.min(18, room / 2), step = Math.min(10, (room - first - 3) / Math.max(1, lanes.length - 1));
      const out = right ? 1 : -1, x = edge + out * (first + lane * step), down = b.y >= a.y ? 1 : -1;
      const r = Math.min(6, Math.abs(b.y - a.y) / 2, Math.abs(a.x - x));
      paths[i] = `M${a.x} ${a.y}H${x - out * r}Q${x} ${a.y} ${x} ${a.y + down * r}V${b.y - down * r}Q${x} ${b.y} ${x - out * r} ${b.y}H${b.x}`;
    }
  }
  return paths;
}
