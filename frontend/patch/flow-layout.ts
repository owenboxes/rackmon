// Where every box and line of the flow map goes, left to right or, on a phone, top to bottom. Each branch gets a row of
// its own and lines only run across or down, so none crosses another or runs over a box.
import type {Classify} from '../../shared/patch.mjs';
import {drawn, type Wiring} from './logic.js';

export type Rect = {x: number; y: number; w: number; h: number};
export type FlowBox = Rect & {
  id: string;
  /** What the box stands for: goal, merge, result, coordinator, a module id, a team key or a way id. */
  node: string;
  kind: 'goal' | 'classify' | 'way' | 'coordinator' | 'team' | 'chip' | 'pick' | 'merge' | 'result';
  /** The way on whose row a direct team or an empty destination sits. */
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

export const wayId = (module: string, branch: string) => `way|${module}|${branch}`;
export function readWay(id: string): {module: string; branch: string} | null {
  const [head, module, branch] = id.split('|');
  return head === 'way' && module && branch ? {module, branch} : null;
}

type Leaf = {to: 'coordinator' | 'team' | 'pick'; team?: string; row: number; y: number};
type Sort = {to: 'classify'; module: string; items: {way: string; dest: Dest; y: number}[]; y: number};
type Dest = Leaf | Sort;
type Run = {first: number; last: number; primary: boolean};
type Tap = {y: number; rows: number[]};

const rowsOf = (dest: Dest): number[] => dest.to === 'classify' ? dest.items.flatMap(i => rowsOf(i.dest)) : [dest.row];
const depthOf = (dest: Dest): number => dest.to === 'classify' ? 1 + Math.max(...dest.items.map(i => depthOf(i.dest))) : 0;

/** The tree of the work from the goal on. Branches to one place end up next to each other. */
function tree(wiring: Wiring, teams: string[]) {
  const cables = drawn(wiring, teams), seen = new Set<string>();
  const target = (from: string, out?: string) => cables.find(c => c.from === from && (c.out ?? '') === (out ?? ''))?.to;
  const rank = (dest: Dest) => dest.to === 'team' ? teams.indexOf(dest.team!) : teams.length + {classify: 0, pick: 1, coordinator: 2}[dest.to];
  function resolve(to: string | undefined): Dest {
    const leaf = (kind: Leaf['to'], team?: string): Leaf => ({to: kind, ...(team ? {team} : {}), row: 0, y: 0});
    if (to === 'coordinator') return leaf('coordinator');
    if (to !== undefined && teams.includes(to)) return leaf('team', to);
    const module = wiring.modules.find((m): m is Classify => m.id === to && m.kind === 'classify');
    // A classifier reached a second time is not drawn again: that row waits for another destination.
    if (!module || seen.has(module.id)) return leaf('pick');
    seen.add(module.id);
    const items = [...module.branches.map(b => b.id), 'unknown']
      .map(branch => ({way: wayId(module.id, branch), dest: resolve(target(module.id, branch)), y: 0}));
    return {to: 'classify', module: module.id, items: [...items].sort((a, b) => rank(a.dest) - rank(b.dest)), y: 0};
  }
  const root = resolve(target('goal'));
  const leaves: Leaf[] = [], rows: string[][] = [];
  (function walk(dest: Dest, ways: string[]) {
    if (dest.to === 'classify') return void dest.items.forEach(item => walk(item.dest, [...ways, item.way]));
    dest.row = rows.length;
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

class Canvas {
  boxes: FlowBox[] = [];
  lines: FlowLine[] = [];
  group: Rect | null = null;
  box(kind: FlowBox['kind'], node: string, x: number, y: number, w: number, h: number, way?: string): FlowBox {
    // The same through any change of order, so the button on the screen stays the same one.
    const id = kind === 'way' ? node : kind === 'coordinator' ? `coordinator#${this.boxes.filter(b => b.kind === kind).length}`
      : way ? `${kind}@${way}` : kind === 'chip' || kind === 'pick' ? `${kind}@${node}` : node;
    const box: FlowBox = {id, node, kind, x, y: y - h / 2, w, h, ...(way ? {way} : {})};
    this.boxes.push(box);
    return box;
  }
  line(x1: number, y1: number, x2: number, y2: number, rows: number[]) {
    if (x1 !== x2 || y1 !== y2) this.lines.push({x1, y1, x2, y2, rows});
  }
  across = (from: number, to: number, y: number, rows: number[]) => this.line(from, y, to, y, rows);
  down = (x: number, from: number, to: number, rows: number[]) => this.line(x, from, x, to, rows);
  /** A vertical line from `at` to every tap, cut where they meet so each piece knows its rows. */
  trunk(x: number, at: number, taps: Tap[]) {
    const ys = [...new Set([at, ...taps.map(t => t.y)])].sort((a, b) => a - b);
    for (let i = 1; i < ys.length; i++) {
      const from = ys[i - 1]!, to = ys[i]!;
      this.down(x, from, to, taps.filter(t => to <= at ? t.y <= from : t.y >= to).flatMap(t => t.rows));
    }
  }
}

const ROW = 60;
const chips = (touch: boolean) => touch ? {h: 44, step: 48} : {h: 26, step: 30};
const groupHeight = (count: number, touch: boolean) => count ? 12 + count * chips(touch).step - (chips(touch).step - chips(touch).h) : 0;

function putGroup(canvas: Canvas, teams: string[], x: number, top: number, w: number, touch: boolean): Rect {
  const chip = chips(touch);
  canvas.group = {x, y: top, w, h: groupHeight(teams.length, touch)};
  teams.forEach((team, i) => canvas.box('chip', team, x + 6, top + 6 + chip.h / 2 + i * chip.step, w - 12, chip.h));
  return canvas.group;
}

function wide(wiring: Wiring, teams: string[], touch: boolean) {
  const {root, leaves, rows, runs, coordinated, seen} = tree(wiring, teams);
  const canvas = new Canvas(), all = rows.map((_, i) => i), depth = depthOf(root);
  // Rows, top to bottom. A run of rows to the coordinator shares one band, tall enough for its group.
  let top = 8;
  const middle = new Map<Run, number>();
  for (let i = 0; i < leaves.length;) {
    const run = runs.find(r => r.first === i), count = run ? run.last - run.first + 1 : 1;
    const height = Math.max(count * ROW, run?.primary ? groupHeight(coordinated.length, touch) + 12 : 0);
    for (let n = 0; n < count; n++) leaves[i + n]!.y = top + (height - count * ROW) / 2 + n * ROW + ROW / 2;
    if (run) middle.set(run, (leaves[run.first]!.y + leaves[run.last]!.y) / 2);
    top += height;
    i += count;
  }
  (function centre(dest: Dest): number {
    if (dest.to !== 'classify') return dest.y;
    for (const item of dest.items) item.y = centre(item.dest);
    return dest.y = (dest.items[0]!.y + dest.items.at(-1)!.y) / 2;
  })(root);

  // Columns, left to right.
  let x = 4;
  const column = (gap: number, w: number) => {const at = {x: x + gap, w, right: x + gap + w}; x = at.right; return at;};
  const goal = column(0, 50);
  const sorting = Array.from({length: depth}, () => ({sort: column(16, 84), way: column(24, 88)}));
  const coordinator = runs.length ? column(24, 96) : null;
  const place = column(coordinator ? 18 : 24, 104);
  const merge = column(24, 76), result = column(16, 54);

  const goalY = runs.length && root.to === 'coordinator' ? middle.get(runs[0]!)! : root.y;
  canvas.box('goal', 'goal', goal.x, goalY, goal.w, 44);
  const taps: Tap[] = [];
  const team = (leaf: Leaf, way?: string) => {
    canvas.box(leaf.to === 'team' ? 'team' : 'pick', leaf.team ?? way ?? 'goal', place.x, leaf.y, place.w, leaf.to === 'team' ? 48 : 44, way);
    if (leaf.to !== 'team') return;
    canvas.across(place.right, merge.x - 12, leaf.y, [leaf.row]);
    taps.push({y: leaf.y, rows: [leaf.row]});
  };
  (function draw(dest: Dest, level: number) {
    if (dest.to !== 'classify') return;
    const at = sorting[level]!, trunk = at.sort.right + 12;
    canvas.box('classify', dest.module, at.sort.x, dest.y, at.sort.w, 48);
    canvas.across(at.sort.right, trunk, dest.y, rowsOf(dest));
    canvas.trunk(trunk, dest.y, dest.items.map(i => ({y: i.y, rows: rowsOf(i.dest)})));
    for (const item of dest.items) {
      const next = item.dest;
      canvas.across(trunk, at.way.x, item.y, rowsOf(next));
      canvas.box('way', item.way, at.way.x, item.y, at.way.w, 44);
      if (next.to === 'classify') {
        canvas.across(at.way.right, sorting[level + 1]!.sort.x, item.y, rowsOf(next));
        draw(next, level + 1);
      } else if (next.to === 'coordinator') canvas.across(at.way.right, coordinator!.x - 12, item.y, [next.row]);
      else {
        canvas.across(at.way.right, place.x, item.y, [next.row]);
        team(next, item.way);
      }
    }
  })(root, 0);
  if (root.to === 'classify') canvas.across(goal.right, sorting[0]!.sort.x, goalY, all);
  else if (root.to !== 'coordinator') {
    canvas.across(goal.right, place.x, goalY, all);
    team(root);
  }

  for (const run of runs) {
    const y = middle.get(run)!, own = leaves.slice(run.first, run.last + 1), ids = own.map(l => l.row);
    canvas.box('coordinator', 'coordinator', coordinator!.x, y, coordinator!.w, 48);
    if (root.to === 'coordinator') canvas.across(goal.right, coordinator!.x, y, ids);
    else {
      canvas.trunk(coordinator!.x - 12, y, own.map(l => ({y: l.y, rows: [l.row]})));
      canvas.across(coordinator!.x - 12, coordinator!.x, y, ids);
    }
    if (run.primary && coordinated.length) {
      putGroup(canvas, coordinated, place.x, y - groupHeight(coordinated.length, touch) / 2, place.w, touch);
      canvas.across(coordinator!.right, place.x, y, ids);
      canvas.across(place.right, merge.x - 12, y, ids);
    } else canvas.across(coordinator!.right, merge.x - 12, y, ids);
    taps.push({y, rows: ids});
  }

  canvas.box('merge', 'merge', merge.x, goalY, merge.w, 48);
  canvas.box('result', 'result', result.x, goalY, result.w, 44);
  const merged = taps.flatMap(t => t.rows);
  if (taps.length) {
    canvas.trunk(merge.x - 12, goalY, taps);
    canvas.across(merge.x - 12, merge.x, goalY, merged);
  }
  canvas.across(merge.right, result.x, goalY, merged);
  return {canvas, rows, seen, coordinated, width: result.right + 4, height: Math.max(top, goalY + 24) + 8};
}

/** No classifier on a phone: one column, each step under the last. */
function stack(wiring: Wiring, teams: string[], touch: boolean) {
  const {root, rows, runs, coordinated, seen} = tree(wiring, teams);
  const canvas = new Canvas(), cx = 160, ids = rows.map((_, i) => i);
  let y = 8;
  const put = (kind: FlowBox['kind'], node: string, w: number, h: number) => {
    const box = canvas.box(kind, node, cx - w / 2, y + h / 2, w, h);
    y += h;
    return box;
  };
  const step = (gap: number, through: number[]) => {canvas.down(cx, y, y + gap, through); y += gap;};
  put('goal', 'goal', 120, 44);
  step(24, ids);
  const merges = root.to === 'coordinator' || root.to === 'team';
  if (root.to === 'coordinator') {
    put('coordinator', 'coordinator', 168, 48);
    if (runs.length && coordinated.length) {
      step(20, ids);
      y += putGroup(canvas, coordinated, cx - 92, y, 184, touch).h;
    }
  } else put(root.to === 'team' ? 'team' : 'pick', (root as Leaf).team ?? 'goal', 168, 48);
  if (merges) step(24, ids); else y += 24;
  put('merge', 'merge', 120, 48);
  step(20, merges ? ids : []);
  put('result', 'result', 80, 44);
  return {canvas, rows, seen, coordinated, width: cx * 2, height: y + 8};
}

/** A classifier on a phone: rows under each other, the branches hanging from a line on the left. */
function narrow(wiring: Wiring, teams: string[], touch: boolean) {
  const {root, rows, runs, coordinated, leaves, seen} = tree(wiring, teams);
  if (root.to !== 'classify') return stack(wiring, teams, touch);
  const canvas = new Canvas(), depth = depthOf(root), all = rows.map((_, i) => i);
  const join = 24 + 18 * (depth - 1) + 128 + 14, place = join + 14, right = place + 132 + 14, width = right + 6, cx = width / 2;
  const taps: Tap[] = [];
  let next = 8 + 44 + 24, clear = 0;
  /** The next row's middle; a row with something in the right column starts under the group. */
  const row = (beside: boolean) => {
    if (beside) next = Math.max(next, clear);
    const y = next + ROW / 2;
    next += ROW;
    return y;
  };
  const team = (leaf: Leaf, way: string) => {
    canvas.box(leaf.to === 'team' ? 'team' : 'pick', leaf.team ?? way, place, leaf.y, 132, leaf.to === 'team' ? 48 : 44, way);
    if (leaf.to !== 'team') return;
    canvas.across(place + 132, right, leaf.y, [leaf.row]);
    taps.push({y: leaf.y, rows: [leaf.row]});
  };
  canvas.box('goal', 'goal', cx - 60, 8 + 22, 120, 44);
  const first = row(false);
  canvas.down(cx, 8 + 44, first - 24, all);

  (function draw(sort: Sort, level: number, x: number) {
    const trunk = 10 + 18 * level;
    canvas.box('classify', sort.module, x, sort.y, 128, 48);
    canvas.across(trunk, x, sort.y, rowsOf(sort));
    for (const item of sort.items) {
      const dest = item.dest, left = 24 + 18 * level, ids = rowsOf(dest);
      item.y = row(dest.to === 'team' || dest.to === 'pick');
      canvas.across(trunk, left, item.y, ids);
      canvas.box('way', item.way, left, item.y, 128, 44);
      if (dest.to === 'classify') {
        dest.y = row(false);
        canvas.down(left + 18 + 64, item.y + 22, dest.y - 24, ids);
        draw(dest, level + 1, left + 18);
        continue;
      }
      dest.y = item.y;
      if (dest.to === 'coordinator') {
        canvas.across(left + 128, join, item.y, ids);
        const run = runs.find(r => r.primary && r.first === dest.row);
        // The group hangs under the coordinator, which sits on the first row of its run.
        if (run && coordinated.length) clear = item.y + 24 + 16 + groupHeight(coordinated.length, touch) + 8;
      } else {
        canvas.across(left + 128, place, item.y, ids);
        team(dest, item.way);
      }
    }
    canvas.trunk(trunk, sort.y, sort.items.map(i => ({y: i.y, rows: rowsOf(i.dest)})));
  })(Object.assign(root, {y: first}), 0, cx - 64);

  for (const run of runs) {
    const own = leaves.slice(run.first, run.last + 1), ids = own.map(l => l.row), y = own[0]!.y;
    canvas.box('coordinator', 'coordinator', place, y, 132, 48);
    canvas.trunk(join, y, own.map(l => ({y: l.y, rows: [l.row]})));
    canvas.across(join, place, y, ids);
    if (run.primary && coordinated.length) {
      const group = putGroup(canvas, coordinated, place, y + 24 + 16, 132, touch), mid = group.y + group.h / 2;
      canvas.down(place + 66, y + 24, group.y, ids);
      canvas.across(place + 132, right, mid, ids);
      taps.push({y: mid, rows: ids});
    } else {
      canvas.across(place + 132, right, y, ids);
      taps.push({y, rows: ids});
    }
  }

  const mergeY = Math.max(next, clear) + ROW / 2, merged = taps.flatMap(t => t.rows);
  canvas.box('merge', 'merge', cx - 60, mergeY, 120, 48);
  if (taps.length) {
    canvas.trunk(right, mergeY, taps);
    canvas.across(cx + 60, right, mergeY, merged);
  }
  canvas.down(cx, mergeY + 24, mergeY + 44, merged);
  canvas.box('result', 'result', cx - 40, mergeY + 66, 80, 44);
  return {canvas, rows, seen, coordinated, width, height: mergeY + 96};
}

export function layoutFlow(wiring: Wiring, teams: string[], {narrow: tall = false, touch = false} = {}): Flow {
  const {canvas, rows, seen, coordinated, width, height} = (tall ? narrow : wide)(wiring, teams, touch);
  const shown = new Set([...coordinated, ...canvas.boxes.filter(b => b.kind === 'team').map(b => b.node)]);
  return {width, height, boxes: canvas.boxes, lines: canvas.lines, group: canvas.group, rows,
    unreached: teams.filter(t => !shown.has(t)), unused: wiring.modules.filter(m => !seen.has(m.id)).map(m => m.id)};
}
