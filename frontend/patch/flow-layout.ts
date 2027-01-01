// Where every box and line of the flow map goes, left to right or top to bottom. Each branch gets a lane of its own and
// lines only run across or down, so none crosses another or runs over a box.
// It is worked out once, along the flow (m) and across it (c), and turned into x and y at the end.
import type {Classify} from '../../shared/patch.mjs';
import {drawn, type Wiring} from './logic.js';

export type Rect = {x: number; y: number; w: number; h: number};
export type FlowBox = Rect & {
  id: string;
  /** What the box stands for: goal, merge, coordinator, a module id, a team key or a way id. */
  node: string;
  /** card: a team with its agents. direct: a team shown on a card elsewhere, reached on this lane without a plan. */
  kind: 'goal' | 'classify' | 'way' | 'coordinator' | 'card' | 'direct' | 'pick' | 'stage' | 'merge';
  /** The way on whose lane a directly reached team or an empty destination sits. */
  way?: string;
};
/** One straight piece. rows are the rows of `Flow.rows` that run over it. */
export type FlowLine = {x1: number; y1: number; x2: number; y2: number; rows: number[]};
export type Flow = {
  width: number; height: number; boxes: FlowBox[]; lines: FlowLine[]; group: Rect | null;
  /** The ways each row went through, from the goal on. */
  rows: string[][];
  /** Teams no work comes to, and modules that are not part of the flow. */
  unreached: string[]; unused: string[];
};
/** What a card has to hold. extra: further lines under the name, such as the team it stands below. */
export type TeamCard = {key: string; agents: number; extra?: number};
export type LayoutOptions = {
  vertical?: boolean;
  /** Buttons at least 44px. */
  touch?: boolean;
  /** Modules every result passes before merge, in order. */
  stages?: readonly string[];
};

export const wayId = (module: string, branch: string) => `way|${module}|${branch}`;
export function readWay(id: string): {module: string; branch: string} | null {
  const [head, module, branch] = id.split('|');
  return head === 'way' && module && branch ? {module, branch} : null;
}

// ---- Team cards
const TEAM_WIDTH = 152, LINES = 4;
/** The heights of the parts of a card; the map draws with the same ones. */
export const cardParts = (touch: boolean) => ({pad: 5, head: touch ? 44 : 24, line: 18, plus: touch ? 44 : 22, note: 16});
/** How many agents are named; past four lines the last one says how many more there are. */
export const namedAgents = (agents: number) => agents > LINES ? LINES - 1 : agents;
function cardHeight(team: TeamCard, direct: boolean, touch: boolean) {
  const part = cardParts(touch);
  // Two of padding and two of border.
  return 2 * part.pad + 2 + part.head + (direct ? part.note : 0) + Math.min(team.agents, LINES) * part.line + part.plus + (team.extra ?? 0) * part.note;
}

// ---- The tree of the work
type Leaf = {to: 'coordinator' | 'team' | 'pick'; team?: string; way?: string; row: number; c: number};
type Sort = {to: 'classify'; module: string; items: {way: string; dest: Dest; c: number}[]; c: number};
type Dest = Leaf | Sort;
type Run = {first: number; last: number; primary: boolean};
type Tap = {c: number; rows: number[]};

const rowsOf = (dest: Dest): number[] => dest.to === 'classify' ? dest.items.flatMap(i => rowsOf(i.dest)) : [dest.row];
const depthOf = (dest: Dest): number => dest.to === 'classify' ? 1 + Math.max(...dest.items.map(i => depthOf(i.dest))) : 0;

/** The work from the goal on. Branches to one place end up next to each other. */
function tree(wiring: Wiring, teams: string[]) {
  const cables = drawn(wiring, teams), seen = new Set<string>();
  const target = (from: string, out?: string) => cables.find(c => c.from === from && (c.out ?? '') === (out ?? ''))?.to;
  const rank = (dest: Dest) => dest.to === 'team' ? teams.indexOf(dest.team!) : teams.length + {classify: 0, pick: 1, coordinator: 2}[dest.to];
  function resolve(to: string | undefined): Dest {
    const leaf = (kind: Leaf['to'], team?: string): Leaf => ({to: kind, ...(team ? {team} : {}), row: 0, c: 0});
    if (to === 'coordinator') return leaf('coordinator');
    if (to !== undefined && teams.includes(to)) return leaf('team', to);
    const module = wiring.modules.find((m): m is Classify => m.id === to && m.kind === 'classify');
    // A classifier reached a second time is not drawn again: that lane waits for another destination.
    if (!module || seen.has(module.id)) return leaf('pick');
    seen.add(module.id);
    const items = [...module.branches.map(b => b.id), 'unknown']
      .map(branch => ({way: wayId(module.id, branch), dest: resolve(target(module.id, branch)), c: 0}));
    return {to: 'classify', module: module.id, items: [...items].sort((a, b) => rank(a.dest) - rank(b.dest)), c: 0};
  }
  const root = resolve(target('goal'));
  const leaves: Leaf[] = [], rows: string[][] = [];
  (function walk(dest: Dest, ways: string[]) {
    if (dest.to === 'classify') return void dest.items.forEach(item => walk(item.dest, [...ways, item.way]));
    dest.row = rows.length;
    const way = ways.at(-1);
    if (way) dest.way = way;
    rows.push(ways);
    leaves.push(dest);
  })(root, []);
  const runs: Run[] = [];
  leaves.forEach((leaf, i) => {
    if (leaf.to !== 'coordinator') return;
    const run = runs.at(-1);
    if (run && run.last === i - 1) run.last = i; else runs.push({first: i, last: i, primary: false});
  });
  if (runs.length) runs.at(-1)!.primary = true;
  const coordinated = runs.length ? teams.filter(t => cables.some(c => c.from === 'coordinator' && c.to === t)) : [];
  return {root, leaves, rows, runs, coordinated, seen};
}

// ---- Drawing along the flow
type Size = {w: number; h: number};
const SIZE = {goal: {w: 62, h: 44}, classify: {w: 98, h: 48}, way: {w: 92, h: 44}, coordinator: {w: 112, h: 48},
  pick: {w: 104, h: 44}, stage: {w: 108, h: 48}, merge: {w: 76, h: 48}} satisfies Record<string, Size>;
/** Between boxes on neighbouring lanes, and inside the group. */
const LANE_GAP = 14, CARD_GAP = 6, GROUP_PAD = 6, EDGE = 8;

export function layoutFlow(wiring: Wiring, teams: TeamCard[], {vertical = false, touch = false, stages = []}: LayoutOptions = {}): Flow {
  const {root, leaves, rows, runs, coordinated, seen} = tree(wiring, teams.map(t => t.key));
  const main = (size: Size) => vertical ? size.h : size.w, cross = (size: Size) => vertical ? size.w : size.h;
  const team = (key: string) => teams.find(t => t.key === key)!;
  const boxes: FlowBox[] = [], lines: FlowLine[] = [];
  const depth = depthOf(root), all = rows.map((_, i) => i);

  // A team has one card: in the group when the coordinator gives it work, else on the first lane that reaches it.
  const carded = new Set(coordinated), direct = new Map<Leaf, {kind: 'card' | 'direct'; size: Size}>();
  for (const leaf of leaves) if (leaf.to === 'team') {
    const kind = carded.has(leaf.team!) ? 'direct' as const : 'card' as const;
    carded.add(leaf.team!);
    direct.set(leaf, {kind, size: {w: TEAM_WIDTH, h: kind === 'card' ? cardHeight(team(leaf.team!), true, touch) : touch ? 48 : 46}});
  }
  const cards = coordinated.map(key => ({key, size: {w: TEAM_WIDTH, h: cardHeight(team(key), false, touch)}}));
  const group = cards.length ? {
    main: Math.max(...cards.map(c => main(c.size))) + 2 * GROUP_PAD,
    cross: cards.reduce((sum, c) => sum + cross(c.size), 0) + (cards.length - 1) * CARD_GAP + 2 * GROUP_PAD,
  } : null;

  // Lanes. The lanes of a run to the coordinator share one band, wide enough for its group.
  const lane = (leaf: Leaf) => {
    const dest = leaf.to === 'team' ? cross(direct.get(leaf)!.size) : leaf.to === 'pick' ? cross(SIZE.pick) : cross(SIZE.coordinator);
    return Math.max(leaf.way ? cross(SIZE.way) : cross(SIZE.goal), dest) + LANE_GAP;
  };
  let at = EDGE;
  const middle = new Map<Run, number>();
  for (let i = 0; i < leaves.length;) {
    const run = runs.find(r => r.first === i), own = run ? leaves.slice(run.first, run.last + 1) : [leaves[i]!];
    const sum = own.reduce((total, leaf) => total + lane(leaf), 0);
    const band = Math.max(sum, run?.primary && group ? group.cross + LANE_GAP : 0);
    let c = at + (band - sum) / 2;
    for (const leaf of own) {
      leaf.c = c + lane(leaf) / 2;
      c += lane(leaf);
    }
    if (run) middle.set(run, (own[0]!.c + own.at(-1)!.c) / 2);
    at += band;
    i += own.length;
  }
  (function centre(dest: Dest): number {
    if (dest.to !== 'classify') return dest.c;
    for (const item of dest.items) item.c = centre(item.dest);
    return dest.c = (dest.items[0]!.c + dest.items.at(-1)!.c) / 2;
  })(root);

  // Columns along the flow.
  let m = 4;
  const column = (gap: number, size: number) => {const out = {m: m + gap, size, end: m + gap + size}; m = out.end; return out;};
  const goal = column(0, main(SIZE.goal));
  const sorting = Array.from({length: depth}, () => ({sort: column(24, main(SIZE.classify)), way: column(28, main(SIZE.way))}));
  const coordinator = runs.length ? column(28, main(SIZE.coordinator)) : null;
  const held = [...[...direct.values()].map(d => main(d.size) + GROUP_PAD), ...(group ? [group.main] : []),
    ...(leaves.some(l => l.to === 'pick') ? [main(SIZE.pick) + GROUP_PAD] : [])];
  const place = held.length ? column(coordinator ? 22 : 28, Math.max(...held)) : null;
  const between = stages.map(() => column(28, main(SIZE.stage)));
  const merge = column(28, main(SIZE.merge));
  /** Where every result gathers, before the first thing all of them pass. */
  const gather = (between[0] ?? merge).m - 14;

  // Across and along, turned into x and y only here.
  const rect = (along: number, across: number, w: number, h: number): Rect => vertical ? {x: across, y: along, w: h, h: w} : {x: along, y: across, w, h};
  const box = (kind: FlowBox['kind'], node: string, along: number, c: number, size: Size, way?: string) => {
    // The same through any change of order, so the button on the screen stays the same one.
    const id = kind === 'coordinator' ? `coordinator#${boxes.filter(b => b.kind === kind).length}`
      : kind === 'direct' || kind === 'pick' ? `${kind}@${way ?? 'goal'}` : node;
    boxes.push({id, node, kind, ...(way ? {way} : {}), ...rect(along, c - cross(size) / 2, main(size), cross(size))});
  };
  const line = (m1: number, c1: number, m2: number, c2: number, through: number[]) => {
    if (m1 === m2 && c1 === c2) return;
    lines.push(vertical ? {x1: c1, y1: m1, x2: c2, y2: m2, rows: through} : {x1: m1, y1: c1, x2: m2, y2: c2, rows: through});
  };
  const along = (from: number, to: number, c: number, through: number[]) => line(from, c, to, c, through);
  /** A line across the flow from `from` to every tap, cut where they meet so each piece knows its rows. */
  const trunk = (where: number, from: number, taps: Tap[]) => {
    const cs = [...new Set([from, ...taps.map(t => t.c)])].sort((a, b) => a - b);
    for (let i = 1; i < cs.length; i++) {
      const a = cs[i - 1]!, b = cs[i]!;
      line(where, a, where, b, taps.filter(t => b <= from ? t.c <= a : t.c >= b).flatMap(t => t.rows));
    }
  };

  const goalAt = runs.length && root.to === 'coordinator' ? middle.get(runs[0]!)! : root.c;
  box('goal', 'goal', goal.m, goalAt, SIZE.goal);
  const taps: Tap[] = [];
  /** A directly reached team or an empty destination; `from` is where its line starts. */
  const reach = (leaf: Leaf, from: number) => {
    const where = place!.m + GROUP_PAD;
    along(from, where, leaf.c, [leaf.row]);
    if (leaf.to !== 'team') return box('pick', leaf.way ?? 'goal', where, leaf.c, SIZE.pick, leaf.way);
    const {kind, size} = direct.get(leaf)!;
    box(kind, leaf.team!, where, leaf.c, size, leaf.way);
    along(where + main(size), gather, leaf.c, [leaf.row]);
    taps.push({c: leaf.c, rows: [leaf.row]});
  };
  (function draw(dest: Dest, level: number) {
    if (dest.to !== 'classify') return;
    const column = sorting[level]!, fork = column.sort.end + 14;
    box('classify', dest.module, column.sort.m, dest.c, SIZE.classify);
    along(column.sort.end, fork, dest.c, rowsOf(dest));
    trunk(fork, dest.c, dest.items.map(i => ({c: i.c, rows: rowsOf(i.dest)})));
    for (const item of dest.items) {
      const next = item.dest;
      along(fork, column.way.m, item.c, rowsOf(next));
      box('way', item.way, column.way.m, item.c, SIZE.way);
      if (next.to === 'classify') {
        along(column.way.end, sorting[level + 1]!.sort.m, item.c, rowsOf(next));
        draw(next, level + 1);
      } else if (next.to === 'coordinator') along(column.way.end, coordinator!.m - 14, item.c, [next.row]);
      else reach(next, column.way.end);
    }
  })(root, 0);
  if (root.to === 'classify') along(goal.end, sorting[0]!.sort.m, goalAt, all);
  else if (root.to !== 'coordinator') reach(root, goal.end);

  let grouped: Rect | null = null;
  for (const run of runs) {
    const c = middle.get(run)!, own = leaves.slice(run.first, run.last + 1), ids = own.map(l => l.row);
    box('coordinator', 'coordinator', coordinator!.m, c, SIZE.coordinator);
    if (root.to === 'coordinator') along(goal.end, coordinator!.m, c, ids);
    else {
      trunk(coordinator!.m - 14, c, own.map(l => ({c: l.c, rows: [l.row]})));
      along(coordinator!.m - 14, coordinator!.m, c, ids);
    }
    if (run.primary && group) {
      let start = c - group.cross / 2;
      grouped = rect(place!.m, start, group.main, group.cross);
      start += GROUP_PAD;
      for (const card of cards) {
        box('card', card.key, place!.m + GROUP_PAD, start + cross(card.size) / 2, card.size);
        start += cross(card.size) + CARD_GAP;
      }
      along(coordinator!.end, place!.m, c, ids);
      along(place!.m + group.main, gather, c, ids);
    } else along(coordinator!.end, gather, c, ids);
    taps.push({c, rows: ids});
  }

  const merged = taps.flatMap(t => t.rows);
  if (taps.length) trunk(gather, goalAt, taps);
  const last = [...between, merge];
  if (taps.length) along(gather, last[0]!.m, goalAt, merged);
  stages.forEach((node, i) => {
    box('stage', node, between[i]!.m, goalAt, SIZE.stage);
    along(between[i]!.end, last[i + 1]!.m, goalAt, merged);
  });
  box('merge', 'merge', merge.m, goalAt, SIZE.merge);

  const length = merge.end + 4, breadth = Math.max(at, goalAt + cross(SIZE.merge) / 2) + EDGE;
  const shown = new Set(boxes.filter(b => b.kind === 'card').map(b => b.node));
  return {width: vertical ? breadth : length, height: vertical ? length : breadth, boxes, lines, group: grouped, rows,
    unreached: teams.map(t => t.key).filter(key => !shown.has(key)), unused: wiring.modules.filter(x => !seen.has(x.id)).map(x => x.id)};
}
