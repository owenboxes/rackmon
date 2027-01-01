// Where every box and line of the flow map goes, left to right or top to bottom. Each branch gets a lane of its own and
// lines only run across or down, so none crosses another or runs over a box.
// It is worked out once, along the flow (m) and across it (c), and turned into x and y at the end.
// A team below another stands one column further, beside its team; results pass their reviews on the way to merge.
import type {Classify} from '../../shared/patch.mjs';
import {drawn, lowerOf, reviewChains, reviewLimit, type Wiring} from './logic.js';

export type Rect = {x: number; y: number; w: number; h: number};
export type FlowBox = Rect & {
  id: string;
  /** What the box stands for: goal, merge, coordinator, a module id, a team key or a way id. */
  node: string;
  /** card: a team with its agents. direct: a team shown on a card elsewhere, reached on this lane without a plan. */
  kind: 'goal' | 'classify' | 'way' | 'coordinator' | 'card' | 'direct' | 'pick' | 'review' | 'merge';
  /** The way on whose lane a directly reached team or an empty destination sits. */
  way?: string;
  /** The team this one takes its work from, on the card of a team below another. */
  below?: string;
};
/** One straight piece. rows are the rows of `Flow.rows` that run over it. subs: only work of these teams below goes
 *  along it. back: it leads back from these reviews to who made the result. */
export type FlowLine = {x1: number; y1: number; x2: number; y2: number; rows: number[]; subs?: string[]; back?: string[]};
export type Flow = {
  width: number; height: number; boxes: FlowBox[]; lines: FlowLine[]; group: Rect | null;
  /** Where each review's limit on sending back is written, once. */
  labels: ({review: string; limit: number} & Rect)[];
  /** The ways each row went through, from the goal on. */
  rows: string[][];
  /** Teams no work comes to, and modules that are not part of the flow. */
  unreached: string[]; unused: string[];
};
export type TeamCard = {key: string; agents: number};
export type LayoutOptions = {
  vertical?: boolean;
  /** Buttons at least 44px. */
  touch?: boolean;
  /** What closes a card: the "+ agent" button, or on a map that only shows, a line for the team's state. */
  foot?: 'add' | 'state';
};

export const wayId = (module: string, branch: string) => `way|${module}|${branch}`;
export function readWay(id: string): {module: string; branch: string} | null {
  const [head, module, branch] = id.split('|');
  return head === 'way' && module && branch ? {module, branch} : null;
}

// ---- Team cards
const TEAM_WIDTH = 152, LINES = 4;
/** What a "one person, direct" box grows by where it may say the team's state as a third line. */
const STATED = 8;
/** The heights of the parts of a card; the map draws with the same ones. */
export const cardParts = (touch: boolean) => ({pad: 5, head: touch ? 44 : 24, line: 18, plus: touch ? 44 : 22, note: 16, state: 18});
/** How many agents are named; past four lines the last one says how many more there are. */
export const namedAgents = (agents: number) => agents > LINES ? LINES - 1 : agents;
function cardHeight(team: TeamCard, note: boolean, touch: boolean, foot: 'add' | 'state') {
  const part = cardParts(touch);
  // Two of padding and two of border.
  return 2 * part.pad + 2 + part.head + (note ? part.note : 0) + Math.min(team.agents, LINES) * part.line + (foot === 'add' ? part.plus : part.state);
}

// ---- The tree of the work
type Leaf = {to: 'coordinator' | 'team' | 'pick'; team?: string; way?: string; row: number; c: number};
type Sort = {to: 'classify'; module: string; items: {way: string; dest: Dest; c: number}[]; c: number};
type Dest = Leaf | Sort;
type Run = {first: number; last: number; primary: boolean};
type Tap = {c: number; rows: number[]; subs?: string[] | undefined};

const rowsOf = (dest: Dest): number[] => dest.to === 'classify' ? dest.items.flatMap(i => rowsOf(i.dest)) : [dest.row];
const depthOf = (dest: Dest): number => dest.to === 'classify' ? 1 + Math.max(...dest.items.map(i => depthOf(i.dest))) : 0;

/** The work from the goal on. Branches to one place end up next to each other. lower: the teams below another one. */
function tree(wiring: Wiring, teams: string[], lower: ReadonlyMap<string, string>) {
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
  const coordinated = runs.length ? teams.filter(t => !lower.has(t) && cables.some(c => c.from === 'coordinator' && c.to === t)) : [];
  return {root, leaves, rows, runs, coordinated, seen};
}

// ---- Drawing along the flow
type Size = {w: number; h: number};
const SIZE = {goal: {w: 62, h: 44}, classify: {w: 98, h: 48}, way: {w: 92, h: 44}, coordinator: {w: 112, h: 48},
  pick: {w: 104, h: 44}, review: {w: 98, h: 48}, merge: {w: 76, h: 48}} satisfies Record<string, Size>;
/** Between boxes on neighbouring lanes, and inside the group. */
const LANE_GAP = 14, CARD_GAP = 6, GROUP_PAD = 6, EDGE = 8;
const LABEL: Size = {w: 72, h: 14};
/** A result on its way to merge, from a team's box or the group. */
type Exit = {c: number; at: number; origin: number; chain: string[]; rows: number[]; subs?: string[];
  /** The reviews met so far, each with where its box starts and its middle, along the flow. */
  marks: {review: string; start: number; mid: number}[]};
/** The room a card or box takes on either side of its line. */
type Unit = {key: string; size: Size; c: number; before: number; after: number};
const union = <T,>(lists: readonly (readonly T[])[]) => [...new Set(lists.flat())];
const allSubs = (list: readonly {subs?: string[] | undefined}[]) => list.every(x => x.subs) ? union(list.map(x => x.subs!)) : undefined;

export function layoutFlow(wiring: Wiring, teams: TeamCard[], {vertical = false, touch = false, foot = 'add'}: LayoutOptions = {}): Flow {
  const keys = teams.map(t => t.key), pairs = lowerOf(wiring), chains = reviewChains(wiring, keys);
  // One level only, as the rules have it: what breaks it is drawn as an ordinary team.
  const below = new Map([...pairs].filter(([t, u]) => keys.includes(t) && keys.includes(u) && !pairs.has(u)));
  const {root, leaves, rows, runs, coordinated, seen} = tree(wiring, keys, below);
  const main = (size: Size) => vertical ? size.h : size.w, cross = (size: Size) => vertical ? size.w : size.h;
  const team = (key: string) => teams.find(t => t.key === key)!;
  const boxes: FlowBox[] = [], lines: FlowLine[] = [], labels: Flow['labels'] = [];
  const depth = depthOf(root), all = rows.map((_, i) => i);

  // Room beside a line with a review: the box, and the way back with its words on the far side.
  const half = cross(SIZE.review) / 2, off = half + 8, beyond = off + (vertical ? LABEL.w / 2 : LABEL.h + 2) + 2;
  const chainOf = (key: string) => chains.get(key) ?? [];
  const unit = (key: string, size: Size, reviewed: boolean, least = cross(size) / 2): Unit =>
    ({key, size, c: 0, before: Math.max(least, reviewed ? half : 0), after: Math.max(least, reviewed ? beyond : 0)});

  // The teams below, under the card of theirs that work comes to.
  const reachedUp = new Set([...coordinated, ...leaves.flatMap(l => l.to === 'team' ? [l.team!] : [])]);
  const lowers = new Map<string, string[]>();
  for (const key of keys) {
    const upper = below.get(key);
    if (upper !== undefined && reachedUp.has(upper)) lowers.set(upper, [...lowers.get(upper) ?? [], key]);
  }
  const lowerSize = (key: string): Size => ({w: TEAM_WIDTH, h: cardHeight(team(key), true, touch, foot)});
  /** Where the teams below stand, after the card of their team at c. Returns the end of the room they take. */
  const stack = (upper: string, c: number, edge: number): {units: Unit[]; from: number; to: number} => {
    const units = (lowers.get(upper) ?? []).map(key => unit(key, lowerSize(key), chainOf(key).length > 0));
    const from = c + edge + CARD_GAP;
    let at = from;
    for (const u of units) {u.c = at + u.before; at = u.c + u.after + CARD_GAP;}
    return {units, from, to: units.length ? at - CARD_GAP : c};
  };

  // A team has one card: in the group when the coordinator gives it work, else on the first lane that reaches it.
  const carded = new Set([...coordinated, ...[...lowers.values()].flat()]);
  const direct = new Map<Leaf, {kind: 'card' | 'direct'; size: Size}>();
  for (const leaf of leaves) if (leaf.to === 'team') {
    const kind = carded.has(leaf.team!) ? 'direct' as const : 'card' as const;
    carded.add(leaf.team!);
    direct.set(leaf, {kind, size: {w: TEAM_WIDTH, h: kind === 'card' ? cardHeight(team(leaf.team!), true, touch, foot) : (touch ? 48 : 46) + (foot === 'state' ? STATED : 0)}});
  }

  // The group: cards whose results pass the same reviews share one way out, and teams with teams below come last.
  const blocks = [...new Set(coordinated.map(key => chainOf(key).join()))].map(id => ({
    chain: chainOf(coordinated.find(key => chainOf(key).join() === id)!),
    keys: coordinated.filter(key => chainOf(key).join() === id).sort((a, b) => Number(lowers.has(a)) - Number(lowers.has(b))),
  })).sort((a, b) => Number(a.keys.some(k => lowers.has(k))) - Number(b.keys.some(k => lowers.has(k)))
    || Number(!a.chain.length) - Number(!b.chain.length)
    || [...a.chain].reverse().join().localeCompare([...b.chain].reverse().join()));
  const cards: Unit[] = [], ways: {c: number; chain: string[]}[] = [];
  let group: {main: number; cross: number; low: number; high: number} | null = null;
  if (coordinated.length) {
    const holes: [number, number][] = [];
    let cursor = GROUP_PAD, end = GROUP_PAD, last: {c: number; reviewed: boolean} | null = null, low = 0, high = 0;
    for (const block of blocks) {
      const reviewed = block.chain.length > 0;
      for (let shift = 0; ;) {
        let at = cursor + shift;
        const placed: Unit[] = [], made: [number, number][] = [];
        let deepest: {c: number; reviewed: boolean} | null = null;
        for (const key of block.keys) {
          const size = {w: TEAM_WIDTH, h: cardHeight(team(key), false, touch, foot)};
          const card: Unit = {key, size, c: at + cross(size) / 2, before: cross(size) / 2, after: cross(size) / 2};
          placed.push(card);
          at += cross(size);
          const under = stack(key, card.c, Math.max(cross(size) / 2, reviewed ? beyond : 0));
          if (under.units.length) {
            made.push([under.from, under.to]);
            const lowest = under.units.at(-1)!;
            deepest = {c: lowest.c, reviewed: chainOf(lowest.key).length > 0};
            at = under.to;
          }
          at += CARD_GAP;
        }
        const first = placed[0]!, final = placed.at(-1)!;
        let c = (first.c - first.before + final.c + final.after) / 2;
        // A way out cannot run, or send back, where teams below stand.
        if ([...holes, ...made].some(([a, b]) => c + (reviewed ? off : 0) + 1 > a && c - 1 < b)) c = first.c;
        const short = reviewed && last?.reviewed ? last.c + beyond + half + 4 - c : 0;
        if (short > 0.5) {shift += short; continue;}
        cards.push(...placed);
        holes.push(...made);
        ways.push({c, chain: block.chain});
        end = final.c + final.after;
        cursor = at;
        last = deepest ?? {c, reviewed};
        if (reviewed) {low = Math.min(low, c - half); high = Math.max(high, c + beyond);}
        break;
      }
    }
    const size = end + GROUP_PAD;
    group = {main: Math.max(...cards.map(c => main(c.size))) + 2 * GROUP_PAD, cross: size, low: Math.min(low, 0),
      high: Math.max(high, size, ...holes.map(h => h[1]))};
  }
  // A second coordinator shows the reviews only when every team of the group passes the same ones.
  const runChain = ways.length === 1 ? ways[0]!.chain : [];

  // Lanes. The lanes of a run to the coordinator share one band, wide enough for its group.
  const lane = (leaf: Leaf) => {
    const dest = leaf.to === 'team' ? cross(direct.get(leaf)!.size) : leaf.to === 'pick' ? cross(SIZE.pick) : cross(SIZE.coordinator);
    const least = Math.max(leaf.way ? cross(SIZE.way) : cross(SIZE.goal), dest) / 2;
    const chain = leaf.to === 'team' ? chainOf(leaf.team!) : leaf.to === 'coordinator' ? runChain : [];
    const room = unit('', {w: 0, h: 0}, chain.length > 0, least);
    if (leaf.to === 'team' && direct.get(leaf)!.kind === 'card') {
      const under = stack(leaf.team!, 0, Math.max(dest / 2, chain.length ? beyond : 0));
      room.after = Math.max(room.after, under.to);
    }
    return {before: room.before + LANE_GAP / 2, size: room.before + room.after + LANE_GAP};
  };
  let at = EDGE;
  const middle = new Map<Run, number>();
  for (let i = 0; i < leaves.length;) {
    const run = runs.find(r => r.first === i), own = run ? leaves.slice(run.first, run.last + 1) : [leaves[i]!];
    let sum = 0;
    for (const leaf of own) {
      const {before, size} = lane(leaf);
      leaf.c = sum + before;
      sum += size;
    }
    const centre = (own[0]!.c + own.at(-1)!.c) / 2;
    let from = 0, to = sum;
    if (run?.primary && group) {
      from = Math.min(0, centre - (group.cross / 2 - group.low) - LANE_GAP / 2);
      to = Math.max(sum, centre + (group.high - group.cross / 2) + LANE_GAP / 2);
    }
    for (const leaf of own) leaf.c += at - from;
    if (run) middle.set(run, centre + at - from);
    at += to - from;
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
  const subs = lowers.size ? column(22, Math.max(...[...lowers.values()].flat().map(key => main(lowerSize(key))))) : null;
  const longest = Math.max(0, ...[...carded].map(key => chainOf(key).length));
  // Going down, the words on the way back stand above the box, so the results join further up.
  const join = vertical ? 26 : 14;
  const reviews = Array.from({length: longest}, () => column(join + 14, main(SIZE.review)));
  const merge = column(28, main(SIZE.merge));
  /** Where every result gathers, before merge. */
  const gather = merge.m - 14;

  // Across and along, turned into x and y only here.
  const rect = (along: number, across: number, w: number, h: number): Rect => vertical ? {x: across, y: along, w: h, h: w} : {x: along, y: across, w, h};
  const box = (kind: FlowBox['kind'], node: string, along: number, c: number, size: Size, way?: string, upper?: string) => {
    // The same through any change of order, so the button on the screen stays the same one.
    const id = kind === 'coordinator' ? `coordinator#${boxes.filter(b => b.kind === kind).length}`
      : kind === 'review' ? `${node}#${boxes.filter(b => b.node === node).length}`
        : kind === 'direct' || kind === 'pick' ? `${kind}@${way ?? 'goal'}` : node;
    boxes.push({id, node, kind, ...(way ? {way} : {}), ...(upper ? {below: upper} : {}), ...rect(along, c - cross(size) / 2, main(size), cross(size))});
  };
  const line = (m1: number, c1: number, m2: number, c2: number, through: number[], more: {subs?: string[] | undefined; back?: string[]} = {}) => {
    if (m1 === m2 && c1 === c2) return;
    const ends = vertical ? {x1: c1, y1: m1, x2: c2, y2: m2} : {x1: m1, y1: c1, x2: m2, y2: c2};
    lines.push({...ends, rows: through, ...(more.subs ? {subs: more.subs} : {}), ...(more.back ? {back: more.back} : {})});
  };
  const along = (from: number, to: number, c: number, through: number[], tag?: string[]) => line(from, c, to, c, through, {subs: tag});
  /** A line across the flow from `from` to every tap, cut where they meet so each piece knows its rows. */
  const trunk = (where: number, from: number, taps: Tap[]) => {
    const cs = [...new Set([from, ...taps.map(t => t.c)])].sort((a, b) => a - b);
    for (let i = 1; i < cs.length; i++) {
      const a = cs[i - 1]!, b = cs[i]!;
      const over = taps.filter(t => b <= from ? t.c <= a : t.c >= b);
      line(where, a, where, b, union(over.map(t => t.rows)), {subs: allSubs(over)});
    }
  };

  const exits: Exit[] = [];
  const exit = (c: number, from: number, chain: string[], through: number[], tag?: string[]) =>
    void exits.push({c, at: from, origin: from, chain, rows: through, marks: [], ...(tag ? {subs: tag} : {})});
  /** The teams below the card of `upper`, on its line at c, and the way down to them. */
  const under = (upper: string, c: number, start: number, size: Size, reviewed: boolean, through: number[]) => {
    const {units} = stack(upper, c, Math.max(cross(size) / 2, reviewed ? beyond : 0));
    if (!units.length) return;
    const bend = start + 12;
    trunk(bend, c + cross(size) / 2, units.map(u => ({c: u.c, rows: through, subs: [u.key]})));
    for (const u of units) {
      along(bend, subs!.m, u.c, through, [u.key]);
      box('card', u.key, subs!.m, u.c, u.size, undefined, upper);
      exit(u.c, subs!.m + main(u.size), chainOf(u.key), through, [u.key]);
    }
  };

  const goalAt = runs.length && root.to === 'coordinator' ? middle.get(runs[0]!)! : root.c;
  box('goal', 'goal', goal.m, goalAt, SIZE.goal);
  /** A directly reached team or an empty destination; `from` is where its line starts. */
  const reach = (leaf: Leaf, from: number) => {
    const where = place!.m + GROUP_PAD;
    along(from, where, leaf.c, [leaf.row]);
    if (leaf.to !== 'team') return box('pick', leaf.way ?? 'goal', where, leaf.c, SIZE.pick, leaf.way);
    const {kind, size} = direct.get(leaf)!;
    box(kind, leaf.team!, where, leaf.c, size, leaf.way);
    exit(leaf.c, where + main(size), chainOf(leaf.team!), [leaf.row]);
    if (kind === 'card') under(leaf.team!, leaf.c, where, size, chainOf(leaf.team!).length > 0, [leaf.row]);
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
      const start = c - group.cross / 2;
      grouped = rect(place!.m, start, group.main, group.cross);
      along(coordinator!.end, place!.m, c, ids);
      for (const card of cards) {
        box('card', card.key, place!.m + GROUP_PAD, start + card.c, card.size);
        under(card.key, start + card.c, place!.m + GROUP_PAD, card.size, chainOf(card.key).length > 0, ids);
      }
      for (const way of ways) exit(start + way.c, place!.m + group.main, way.chain, ids);
    } else exit(c, coordinator!.end, runChain, ids);
  }

  /** The dashed way from each review on this line back to who made the result. */
  const sendBack = (e: Exit) => {
    if (!e.marks.length) return;
    const c = e.c + off, from = e.origin + 6;
    line(from, e.c, from, c, e.rows, {back: e.marks.map(x => x.review)});
    e.marks.forEach((mark, i) => {
      line(i ? e.marks[i - 1]!.mid : from, c, mark.mid, c, e.rows, {back: e.marks.slice(i).map(x => x.review)});
      line(mark.mid, e.c + half, mark.mid, c, e.rows, {back: [mark.review]});
      if (labels.some(l => l.review === mark.review)) return;
      labels.push({review: mark.review, limit: reviewLimit(wiring, mark.review),
        ...(vertical ? {x: c - LABEL.w / 2, y: mark.start - 18, ...LABEL} : {x: mark.mid - LABEL.w / 2, y: c + 2, ...LABEL})});
    });
  };
  // Neighbouring results that pass the same review go into one box; the others run on past it.
  let open = exits.sort((a, b) => a.c - b.c);
  reviews.forEach((column, j) => {
    const at = (e: Exit) => e.chain[e.chain.length - (reviews.length - j)];
    const next: Exit[] = [];
    for (let i = 0; i < open.length;) {
      const node = at(open[i]!);
      let k = i + 1;
      if (node !== undefined) while (k < open.length && at(open[k]!) === node) k++;
      const joined = open.slice(i, k), one = joined.at(-1)!;
      i = k;
      next.push(one);
      if (node === undefined) continue;
      if (joined.length > 1) {
        const where = column.m - join;
        for (const e of joined) {
          along(e.at, where, e.c, e.rows, e.subs);
          sendBack(e);
        }
        trunk(where, one.c, joined.map(e => ({c: e.c, rows: e.rows, subs: e.subs})));
        const tag = allSubs(joined);
        one.rows = union(joined.map(e => e.rows));
        if (tag) one.subs = tag; else delete one.subs;
        // From here on the way back leads to where they joined: to all of them, not to the one whose line goes on.
        one.at = where;
        one.origin = where - 2;
        one.marks = [];
      }
      along(one.at, column.m, one.c, one.rows, one.subs);
      box('review', node, column.m, one.c, SIZE.review);
      one.marks.push({review: node, start: column.m, mid: column.m + main(SIZE.review) / 2});
      one.at = column.end;
    }
    open = next;
  });

  for (const e of open) {
    along(e.at, gather, e.c, e.rows, e.subs);
    sendBack(e);
  }
  const merged = union(open.map(e => e.rows));
  if (open.length) {
    trunk(gather, goalAt, open.map(e => ({c: e.c, rows: e.rows, subs: e.subs})));
    along(gather, merge.m, goalAt, merged);
  }
  box('merge', 'merge', merge.m, goalAt, SIZE.merge);

  const length = merge.end + 4, breadth = Math.max(at, goalAt + cross(SIZE.merge) / 2) + EDGE;
  const shown = new Set(boxes.filter(b => b.kind === 'card' || b.kind === 'review').map(b => b.node));
  return {width: vertical ? breadth : length, height: vertical ? length : breadth, boxes, lines, group: grouped, labels, rows,
    unreached: keys.filter(key => !shown.has(key)),
    unused: wiring.modules.filter(x => x.kind === 'review' ? !shown.has(x.id) : !seen.has(x.id)).map(x => x.id)};
}
