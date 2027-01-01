// The flow map, checked by its coordinates: no line crosses or covers another, none runs over a box.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {addClassify, connect, emptyWiring, type Wiring} from '../frontend/patch/logic.js';
import {layoutFlow, wayId, type Flow, type FlowLine, type Rect} from '../frontend/patch/flow-layout.js';

const teamsOf = (n: number) => Array.from({length: n}, (_, i) => 'team:t' + i);
/** goal → one classifier with these destinations, the last one being "not sure". */
function sorted(destinations: (string | null)[], unknown = 'coordinator'): Wiring {
  const branches = destinations.map((_, i) => ({id: 'b' + (i + 1), name: '갈래 ' + (i + 1), hint: ''}));
  return {modules: [{id: 'classify:1', kind: 'classify', name: '분류', branches, by: {type: 'rule', rules: []}}], cables: [
    {from: 'goal', to: 'classify:1'},
    ...destinations.flatMap((to, i) => to === null ? [] : [{from: 'classify:1', out: 'b' + (i + 1), to}]),
    ...(unknown === 'coordinator' ? [] : [{from: 'classify:1', out: 'unknown', to: unknown}]),
  ]};
}
const PATTERNS: Record<string, (i: number, teams: string[]) => string | null> = {
  'all to the coordinator': () => 'coordinator',
  'all to one team': (_, teams) => teams[0]!,
  'mixed': (i, teams) => i % 2 ? 'coordinator' : teams[(i / 2) % teams.length]!,
  'mixed with an empty one': (i, teams) => [teams.at(-1)!, null, 'coordinator', teams[0]!][i % 4]!,
};
const SHAPES = [{narrow: false, touch: false}, {narrow: true, touch: true}, {narrow: true, touch: false}, {narrow: false, touch: true}];

const horizontal = (l: FlowLine) => l.y1 === l.y2;
const span = (a: number, b: number) => [Math.min(a, b), Math.max(a, b)] as const;
/** The length two stretches share. */
const shared = (a: readonly [number, number], b: readonly [number, number]) => Math.min(a[1], b[1]) - Math.max(a[0], b[0]);
const inside = (v: number, [a, b]: readonly [number, number]) => v > a && v < b;
const xs = (l: FlowLine) => span(l.x1, l.x2), ys = (l: FlowLine) => span(l.y1, l.y2);
const covers = (l: FlowLine, x: number, y: number) => horizontal(l) ? y === l.y1 && x >= xs(l)[0] && x <= xs(l)[1]
  : x === l.x1 && y >= ys(l)[0] && y <= ys(l)[1];
const over = (a: Rect, b: Rect) => shared([a.x, a.x + a.w], [b.x, b.x + b.w]) > 0 && shared([a.y, a.y + a.h], [b.y, b.y + b.h]) > 0;

function sound(flow: Flow, label: string) {
  const {lines, boxes, group} = flow;
  const at = (l: FlowLine) => `${l.x1},${l.y1}-${l.x2},${l.y2}`;
  for (const l of lines) {
    assert.ok(l.x1 === l.x2 || l.y1 === l.y2, `${label}: slanted ${at(l)}`);
    for (const r of [...boxes, ...(group ? [group] : [])]) {
      const through = horizontal(l) ? inside(l.y1, [r.y, r.y + r.h]) && shared(xs(l), [r.x, r.x + r.w]) > 0
        : inside(l.x1, [r.x, r.x + r.w]) && shared(ys(l), [r.y, r.y + r.h]) > 0;
      assert.ok(!through, `${label}: ${at(l)} runs over ${JSON.stringify(r)}`);
    }
  }
  lines.forEach((a, i) => lines.slice(i + 1).forEach(b => {
    if (horizontal(a) === horizontal(b)) {
      const same = horizontal(a) ? a.y1 === b.y1 : a.x1 === b.x1;
      assert.ok(!same || shared(horizontal(a) ? xs(a) : ys(a), horizontal(a) ? xs(b) : ys(b)) <= 0, `${label}: ${at(a)} lies on ${at(b)}`);
    } else {
      const [h, v] = horizontal(a) ? [a, b] : [b, a];
      assert.ok(!(inside(v.x1, xs(h)) && inside(h.y1, ys(v))), `${label}: ${at(a)} crosses ${at(b)}`);
    }
  }));
  // Lines that touch belong to one way: everything meeting at a point is joined through rows it shares.
  for (const l of lines) for (const [x, y] of [[l.x1, l.y1], [l.x2, l.y2]] as const) {
    const meeting = lines.filter(m => covers(m, x, y));
    const joined = new Set([l]);
    for (const a of joined) for (const b of meeting) if (a.rows.some(r => b.rows.includes(r))) joined.add(b);
    assert.equal(joined.size, meeting.length, `${label}: unrelated lines meet at ${x},${y}`);
    // And no end hangs in the air.
    const onBox = [...boxes, ...(group ? [group] : [])].some(r => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
    assert.ok(onBox || meeting.length > 1, `${label}: a loose end at ${x},${y}`);
  }
  boxes.forEach((a, i) => {
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= flow.width && a.y + a.h <= flow.height, `${label}: ${a.id} outside the map`);
    boxes.slice(i + 1).forEach(b => assert.ok(!over(a, b), `${label}: ${a.id} covers ${b.id}`));
    if (group && a.kind !== 'chip') assert.ok(!over(a, group), `${label}: ${a.id} covers the group`);
  });
  assert.equal(new Set(boxes.map(b => b.id)).size, boxes.length, `${label}: box ids repeat`);
}
/** Rows that end at one place follow each other. */
function neighbours(flow: Flow, wiring: Wiring, label: string) {
  const ends = flow.rows.map(ways => {
    const [, module, branch] = ways.at(-1)!.split('|');
    return wiring.cables.find(c => c.from === module && c.out === branch)?.to ?? (branch === 'unknown' ? 'coordinator' : 'none');
  });
  const groups = ends.filter((end, i) => end !== ends[i - 1]);
  assert.equal(groups.length, new Set(groups).size, `${label}: ${ends.join(' ')}`);
}

for (const count of [1, 4, 8]) for (const ways of [2, 4]) for (const [pattern, destination] of Object.entries(PATTERNS)) {
  test(`${count} teams, ${ways} branches, ${pattern}: nothing overlaps`, () => {
    const teams = teamsOf(count);
    const wiring = sorted(Array.from({length: ways}, (_, i) => destination(i, teams)));
    for (const shape of SHAPES) {
      const label = JSON.stringify(shape), flow = layoutFlow(wiring, teams, shape);
      sound(flow, label);
      neighbours(flow, wiring, label);
      assert.equal(flow.boxes.filter(b => b.kind === 'way').length, ways + 1, label);
      assert.deepEqual(flow.unused, [], label);
    }
  });
}

const without = (flow: Flow, kind: string) => flow.boxes.filter(b => b.kind === kind).map(b => b.node);

test('with no classifier: goal, coordinator, one group of teams, merge, result, and no line per team', () => {
  for (const count of [0, 1, 4, 8]) for (const shape of SHAPES) {
    const teams = teamsOf(count), flow = layoutFlow(emptyWiring(), teams, shape);
    sound(flow, `${count} ${JSON.stringify(shape)}`);
    assert.deepEqual(without(flow, 'chip'), teams);
    assert.deepEqual(without(flow, 'coordinator'), ['coordinator']);
    assert.deepEqual([without(flow, 'way'), without(flow, 'classify'), without(flow, 'team'), flow.unreached], [[], [], [], []]);
    // The lines do not grow with the teams.
    assert.equal(flow.lines.length, layoutFlow(emptyWiring(), teamsOf(Math.min(count, 1)), shape).lines.length);
  }
});

test('other saved wirings are drawn too: straight to a team, a coordinator with some teams, sorting twice', () => {
  const teams = teamsOf(3);
  const direct: Wiring = {modules: [], cables: [{from: 'goal', to: 'team:t1'}]};
  const some = connect(connect(emptyWiring(), {node: 'coordinator'}, 'team:t0'), {node: 'coordinator'}, 'team:t2');
  let twice = addClassify(addClassify(sorted(['team:t0', 'classify:2'], 'team:t1'), 'ko'), 'ko');
  twice = {modules: twice.modules.slice(0, 2), cables: [...twice.cables,
    {from: 'classify:2', out: 'b1', to: 'coordinator'}, {from: 'classify:2', out: 'b2', to: 'team:t0'}]};
  const orphan = {...some, modules: sorted([]).modules};
  for (const shape of SHAPES) {
    const label = JSON.stringify(shape);
    const a = layoutFlow(direct, teams, shape);
    sound(a, label);
    assert.deepEqual([without(a, 'team'), without(a, 'coordinator'), without(a, 'chip'), a.unreached],
      [['team:t1'], [], [], ['team:t0', 'team:t2']]);
    const b = layoutFlow(some, teams, shape);
    sound(b, label);
    assert.deepEqual([without(b, 'chip'), b.unreached], [['team:t0', 'team:t2'], ['team:t1']]);
    const c = layoutFlow(twice, teams, shape);
    sound(c, label);
    assert.deepEqual(without(c, 'classify'), ['classify:1', 'classify:2']);
    assert.ok(c.rows.some(ways => ways.length === 2), label);
    const d = layoutFlow(orphan, teams, shape);
    sound(d, label);
    assert.deepEqual(d.unused, ['classify:1']);
    // Two classifiers that send to each other are drawn once each.
    const round = {modules: twice.modules, cables: [...twice.cables.filter(x => x.from !== 'classify:2'),
      {from: 'classify:2', out: 'b1', to: 'classify:1'}]};
    sound(layoutFlow(round, teams, shape), label);
  }
});

test('a team that takes work directly and is also in the group appears twice, and rows say what runs over each line', () => {
  const teams = teamsOf(2), wiring = sorted(['team:t1', 'coordinator']);
  const flow = layoutFlow(wiring, teams, {});
  assert.deepEqual(flow.boxes.filter(b => b.node === 'team:t1').map(b => b.kind), ['team', 'chip']);
  assert.deepEqual(flow.rows, [[wayId('classify:1', 'b1')], [wayId('classify:1', 'b2')], [wayId('classify:1', 'unknown')]]);
  // The first line out of the goal carries every row, the one into the direct team only its own.
  assert.deepEqual([...flow.lines.find(l => l.x1 === flow.boxes[0]!.x + flow.boxes[0]!.w)!.rows].sort(), [0, 1, 2]);
  const team = flow.boxes.find(b => b.kind === 'team')!;
  assert.deepEqual(flow.lines.filter(l => l.x2 === team.x && l.y2 === team.y + team.h / 2).map(l => l.rows), [[0]]);
});

test('the wide map is narrow enough to stand beside the panel in a 1280px window', () => {
  assert.ok(layoutFlow(sorted(['team:t0', 'coordinator']), teamsOf(2), {}).width <= 690);
  assert.ok(layoutFlow(sorted(['team:t0', 'coordinator']), teamsOf(2), {narrow: true}).width <= 340);
});
