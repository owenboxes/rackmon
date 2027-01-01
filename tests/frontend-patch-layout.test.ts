// The flow map, checked by its coordinates: no line crosses or covers another, none runs over a box.
// Every case is drawn both ways, left to right and top to bottom, with teams of different sizes.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {addClassify, addReview, connect, drawn, emptyWiring, lowerOf, reviewChains, splitByDifficulty, type Wiring} from '../frontend/patch/logic.js';
import {layoutFlow, wayId, type Flow, type FlowLine, type Rect, type TeamCard} from '../frontend/patch/flow-layout.js';

/** Teams of 0 to 7 agents, so that cards of different heights stand side by side. */
const teamsOf = (n: number): TeamCard[] => Array.from({length: n}, (_, i) => ({key: 'team:t' + i, agents: [2, 1, 6, 4, 7, 0, 3, 5][i % 8]!}));
const keys = (teams: TeamCard[]) => teams.map(t => t.key);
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
// foot: what closes a card, the team screen's "+ agent" or, on a map that only shows, a line for the team's state.
const SHAPES = [false, true].flatMap(vertical => [false, true].flatMap(touch => (['add', 'state'] as const).map(foot => ({vertical, touch, foot}))));

const horizontal = (l: FlowLine) => l.y1 === l.y2;
const span = (a: number, b: number) => [Math.min(a, b), Math.max(a, b)] as const;
/** The length two stretches share. */
const shared = (a: readonly [number, number], b: readonly [number, number]) => Math.min(a[1], b[1]) - Math.max(a[0], b[0]);
const inside = (v: number, [a, b]: readonly [number, number]) => v > a && v < b;
const xs = (l: FlowLine) => span(l.x1, l.x2), ys = (l: FlowLine) => span(l.y1, l.y2);
const covers = (l: FlowLine, x: number, y: number) => horizontal(l) ? y === l.y1 && x >= xs(l)[0] && x <= xs(l)[1]
  : x === l.x1 && y >= ys(l)[0] && y <= ys(l)[1];
const over = (a: Rect, b: Rect) => shared([a.x, a.x + a.w], [b.x, b.x + b.w]) > 0 && shared([a.y, a.y + a.h], [b.y, b.y + b.h]) > 0;
const within = (a: Rect, b: Rect) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;

function sound(flow: Flow, label: string, touch = false) {
  const {lines, boxes, group} = flow;
  const at = (l: FlowLine) => `${l.x1},${l.y1}-${l.x2},${l.y2}`;
  for (const l of lines) {
    assert.ok(l.x1 === l.x2 || l.y1 === l.y2, `${label}: slanted ${at(l)}`);
    for (const r of [...boxes, ...(group ? [group] : [])]) {
      const through = horizontal(l) ? inside(l.y1, [r.y, r.y + r.h]) && shared(xs(l), [r.x, r.x + r.w]) > 0
        : inside(l.x1, [r.x, r.x + r.w]) && shared(ys(l), [r.y, r.y + r.h]) > 0;
      // The way to a team below starts inside the group, at the card of the team above it.
      assert.ok(!through || r === group && !!l.subs, `${label}: ${at(l)} runs over ${JSON.stringify(r)}`);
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
    // Only the cards of the coordinator's teams stand in its group, and they stand wholly in it.
    if (group && over(a, group)) assert.ok(a.kind === 'card' && within(a, group), `${label}: ${a.id} covers the group`);
    // A finger finds every box.
    if (touch) assert.ok(a.w >= 44 && a.h >= 44, `${label}: ${a.id} is ${a.w}x${a.h}`);
  });
  assert.equal(new Set(boxes.map(b => b.id)).size, boxes.length, `${label}: box ids repeat`);
  // The words on the way back lie on nothing else.
  flow.labels.forEach((words, i) => {
    assert.ok(words.x >= 0 && words.y >= 0 && words.x + words.w <= flow.width && words.y + words.h <= flow.height, `${label}: words outside the map`);
    for (const r of [...boxes, ...(group ? [group] : []), ...flow.labels.slice(i + 1)]) assert.ok(!over(words, r), `${label}: words over ${JSON.stringify(r)}`);
    for (const l of lines) {
      if (l.back?.includes(words.review)) continue;
      const through = horizontal(l) ? inside(l.y1, [words.y, words.y + words.h]) && shared(xs(l), [words.x, words.x + words.w]) > 0
        : inside(l.x1, [words.x, words.x + words.w]) && shared(ys(l), [words.y, words.y + words.h]) > 0;
      assert.ok(!through, `${label}: ${at(l)} through the words of ${words.review}`);
    }
  });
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
  test(`${count} teams, ${ways} branches, ${pattern}: nothing overlaps, either way round`, () => {
    const teams = teamsOf(count);
    const wiring = sorted(Array.from({length: ways}, (_, i) => destination(i, keys(teams))));
    for (const shape of SHAPES) {
      const label = JSON.stringify(shape), flow = layoutFlow(wiring, teams, shape);
      sound(flow, label, shape.touch);
      neighbours(flow, wiring, label);
      assert.equal(flow.boxes.filter(b => b.kind === 'way').length, ways + 1, label);
      assert.deepEqual(flow.unused, [], label);
      // A team work comes to shows its agents once: on a card, however else it is reached.
      const cards = flow.boxes.filter(b => b.kind === 'card').map(b => b.node);
      assert.equal(new Set(cards).size, cards.length, label);
      for (const box of flow.boxes.filter(b => b.kind === 'direct')) assert.ok(cards.includes(box.node), `${label}: ${box.node} has no card`);
    }
  });
}

const without = (flow: Flow, kind: string) => flow.boxes.filter(b => b.kind === kind).map(b => b.node);

test('with no classifier: goal, coordinator, one group of team cards, merge, and no line per team', () => {
  for (const count of [0, 1, 4, 8]) for (const shape of SHAPES) {
    const teams = teamsOf(count), flow = layoutFlow(emptyWiring(), teams, shape);
    sound(flow, `${count} ${JSON.stringify(shape)}`, shape.touch);
    assert.deepEqual(without(flow, 'card'), keys(teams));
    assert.deepEqual(without(flow, 'coordinator'), ['coordinator']);
    assert.deepEqual([without(flow, 'way'), without(flow, 'classify'), without(flow, 'direct'), flow.unreached], [[], [], [], []]);
    // The lines do not grow with the teams.
    assert.equal(flow.lines.length, layoutFlow(emptyWiring(), teamsOf(Math.min(count, 1)), shape).lines.length);
  }
});

test('a card grows with its agents up to four lines, and the map runs the way it is asked to', () => {
  const card = (agents: number, touch = false) => layoutFlow(emptyWiring(), [{key: 'team:a', agents}], {touch}).boxes.find(b => b.kind === 'card')!;
  assert.ok(card(1).h < card(2).h && card(2).h < card(4).h);
  assert.equal(card(5).h, card(4).h);
  assert.equal(card(20).h, card(4).h);
  assert.ok(card(2, true).h > card(2).h);
  // Without "+ agent" a card keeps only the line for the state, on a phone a good deal less than a button.
  const shown = (touch: boolean) => layoutFlow(emptyWiring(), [{key: 'team:a', agents: 2}], {touch, foot: 'state'}).boxes.find(b => b.kind === 'card')!;
  assert.deepEqual([card(2).h - shown(false).h, card(2, true).h - shown(true).h], [4, 26]);
  // A "one person, direct" box has no button to give up: it grows where it may say the state under its two lines.
  const direct = (foot: 'add' | 'state') => layoutFlow(splitByDifficulty(emptyWiring(), 'team:t0', 'ko'), teamsOf(1), {foot}).boxes.find(b => b.kind === 'direct')!.h;
  assert.deepEqual([direct('add'), direct('state')], [46, 54]);
  const teams = teamsOf(3), across = layoutFlow(emptyWiring(), teams), down = layoutFlow(emptyWiring(), teams, {vertical: true});
  const order = (flow: Flow, axis: 'x' | 'y') => ['goal', 'coordinator', 'merge'].map(kind => flow.boxes.find(b => b.kind === kind)![axis]);
  assert.deepEqual(order(across, 'x'), [...order(across, 'x')].sort((a, b) => a - b));
  assert.deepEqual(order(down, 'y'), [...order(down, 'y')].sort((a, b) => a - b));
  // Side by side going down, under each other going across.
  assert.equal(new Set(down.boxes.filter(b => b.kind === 'card').map(b => b.y)).size, 1);
  assert.equal(new Set(across.boxes.filter(b => b.kind === 'card').map(b => b.x)).size, 1);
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
    sound(a, label, shape.touch);
    // Reached only directly, a team still stands as a card with its agents.
    assert.deepEqual([without(a, 'card'), without(a, 'coordinator'), without(a, 'direct'), a.unreached],
      [['team:t1'], [], [], ['team:t0', 'team:t2']]);
    const b = layoutFlow(some, teams, shape);
    sound(b, label, shape.touch);
    assert.deepEqual([without(b, 'card'), b.unreached], [['team:t0', 'team:t2'], ['team:t1']]);
    const c = layoutFlow(twice, teams, shape);
    sound(c, label, shape.touch);
    assert.deepEqual(without(c, 'classify'), ['classify:1', 'classify:2']);
    assert.ok(c.rows.some(ways => ways.length === 2), label);
    const d = layoutFlow(orphan, teams, shape);
    sound(d, label, shape.touch);
    assert.deepEqual(d.unused, ['classify:1']);
    // Two classifiers that send to each other are drawn once each.
    const round = {modules: twice.modules, cables: [...twice.cables.filter(x => x.from !== 'classify:2'),
      {from: 'classify:2', out: 'b1', to: 'classify:1'}]};
    sound(layoutFlow(round, teams, shape), label, shape.touch);
  }
});

test('a team that takes work directly and is also in the group appears twice, and rows say what runs over each line', () => {
  const teams = teamsOf(2), wiring = sorted(['team:t1', 'coordinator']);
  const flow = layoutFlow(wiring, teams);
  assert.deepEqual(flow.boxes.filter(b => b.node === 'team:t1').map(b => b.kind), ['direct', 'card']);
  assert.deepEqual(flow.rows, [[wayId('classify:1', 'b1')], [wayId('classify:1', 'b2')], [wayId('classify:1', 'unknown')]]);
  // The first line out of the goal carries every row, the one into the direct team only its own.
  assert.deepEqual([...flow.lines.find(l => l.x1 === flow.boxes[0]!.x + flow.boxes[0]!.w)!.rows].sort(), [0, 1, 2]);
  const team = flow.boxes.find(b => b.kind === 'direct')!;
  assert.deepEqual(flow.lines.filter(l => l.x2 === team.x && l.y2 === team.y + team.h / 2).map(l => l.rows), [[0]]);
});

// ---- Reviews before merge and teams below a team
const LOWERS = ['team:s0', 'team:s1', 'team:s2'];
/** count teams, then lowers teams below the first of them, or shared out between the first and the last. */
function family(count: number, lowers: number, apart: boolean, base: Wiring): {teams: TeamCard[]; wiring: Wiring} {
  const top = teamsOf(count), below = LOWERS.slice(0, lowers).map((key, i) => ({key, agents: [2, 0, 5][i]!}));
  const cables = below.map((t, i) => ({from: top[apart && i % 2 ? count - 1 : 0]!.key, out: 'sub', to: t.key}));
  return {teams: [...top, ...below], wiring: {modules: base.modules, cables: [...base.cables, ...cables]}};
}
const REVIEW = {name: '검토', agent: 'antigravity' as const};
type Where = (top: string[], lower: string[]) => string[][];
/** Which teams each added review looks at, in the order they are added. */
const REVIEWS: Record<string, Where> = {
  'none': () => [],
  'one of all': (top, lower) => [[...top, ...lower]],
  'one of the first': top => [[top[0]!]],
  'one of the last': top => [[top.at(-1)!]],
  'two of all': (top, lower) => [[...top, ...lower], [...top, ...lower]],
  'two apart': top => [[top[0]!], [top.at(-1)!]],
  'one of a team below': (_, lower) => lower.length ? [[lower.at(-1)!]] : [],
};
const STARTS: Record<string, (top: string[]) => Wiring> = {
  'the coordinator': () => emptyWiring(),
  'split by difficulty': top => splitByDifficulty(emptyWiring(), top[0]!, 'ko'),
  'three ways': top => sorted([top.at(-1)!, 'coordinator', top[0]!], 'coordinator'),
};

type Point = {m: number; c: number};
/** The reviews met on the solid lines from these points on, following the flow as far as merge. */
function follow(flow: Flow, vertical: boolean, starts: Point[], label: string): string[] {
  const turn = (r: Rect) => vertical ? {m: r.y, c: r.x, main: r.h, cross: r.w} : {m: r.x, c: r.y, main: r.w, cross: r.h};
  const solid = flow.lines.filter(l => !l.back).map(l => vertical ? {m1: l.y1, c1: l.x1, m2: l.y2, c2: l.x2} : {m1: l.x1, c1: l.y1, m2: l.x2, c2: l.y2});
  const ends = [...solid.flatMap(l => [{m: l.m1, c: l.c1}, {m: l.m2, c: l.c2}]), ...starts];
  const merge = turn(flow.boxes.find(b => b.kind === 'merge')!), reviews = flow.boxes.filter(b => b.kind === 'review');
  const met: string[] = [], seen = new Set<string>(), queue = [...starts];
  let arrived = false;
  while (queue.length) {
    const p = queue.shift()!;
    if (seen.has(p.m + ',' + p.c)) continue;
    seen.add(p.m + ',' + p.c);
    if (p.m === merge.m && p.c >= merge.c && p.c <= merge.c + merge.cross) arrived = true;
    for (const box of reviews) {
      const r = turn(box);
      if (p.m === r.m && p.c > r.c && p.c < r.c + r.cross) {met.push(box.node); queue.push({m: r.m + r.main, c: p.c});}
    }
    for (const l of solid) {
      // Along the flow only forwards; across it, either way.
      if (l.c1 === l.c2 && p.c === l.c1 && p.m >= Math.min(l.m1, l.m2) && p.m < Math.max(l.m1, l.m2)) {
        const next = ends.filter(e => e.c === p.c && e.m > p.m && e.m <= Math.max(l.m1, l.m2)).sort((a, b) => a.m - b.m)[0];
        if (next) queue.push(next);
      }
      if (l.m1 === l.m2 && p.m === l.m1 && p.c >= Math.min(l.c1, l.c2) && p.c <= Math.max(l.c1, l.c2)) {
        for (const e of ends) if (e.m === p.m && e.c >= Math.min(l.c1, l.c2) && e.c <= Math.max(l.c1, l.c2)) queue.push(e);
      }
    }
  }
  assert.ok(arrived, `${label}: a result does not reach merge`);
  return met.sort();
}
/** Where lines leave the end side of a box or the group. */
function leaving(flow: Flow, vertical: boolean, r: Rect): Point[] {
  const end = vertical ? r.y + r.h : r.x + r.w, [from, to] = vertical ? [r.x, r.x + r.w] : [r.y, r.y + r.h];
  return flow.lines.filter(l => !l.back).flatMap(l => vertical ? (l.x1 === l.x2 && l.y1 === end && l.x1 > from && l.x1 < to ? [{m: end, c: l.x1}] : [])
    : (l.y1 === l.y2 && l.x1 === end && l.y1 > from && l.y1 < to ? [{m: end, c: l.y1}] : []));
}

for (const count of [1, 4, 8]) for (const [reviews, where] of Object.entries(REVIEWS)) for (const [start, wire] of Object.entries(STARTS)) {
  test(`${count} teams, reviews ${reviews}, ${start}, with no, one and three teams below: every result takes its own way`, () => {
    for (const [lowers, apart] of [[0, false], [1, false], [3, false], [3, true]] as const) {
      const top = teamsOf(count).map(t => t.key);
      const made = family(count, lowers, apart, wire(top)), keys = made.teams.map(t => t.key), lower = LOWERS.slice(0, lowers);
      let wiring = made.wiring;
      for (const targets of where(top, lower)) wiring = addReview(wiring, keys, targets, REVIEW).wiring;
      const chains = reviewChains(wiring, keys), above = lowerOf(wiring);
      for (const shape of SHAPES) {
        const label = `${lowers}${apart ? ' apart' : ''} ${JSON.stringify(shape)}`, flow = layoutFlow(wiring, made.teams, shape);
        sound(flow, label, shape.touch);
        assert.deepEqual([flow.unreached, flow.unused], [[], []], label);
        const card = (key: string) => flow.boxes.filter(b => b.kind === 'card' && b.node === key);
        for (const key of keys) assert.equal(card(key).length, 1, `${label}: ${key}`);
        const chain = (key: string) => [...chains.get(key)!].sort();
        // A team below stands one step further along the flow than its team, to one side, outside the group.
        for (const [key, upper] of above) {
          const [a, b] = [card(upper)[0]!, card(key)[0]!];
          assert.equal(b.below, upper, label);
          assert.ok(shape.vertical ? b.y >= a.y + a.h && b.x > a.x : b.x >= a.x + a.w && b.y > a.y, `${label}: ${key} is not below ${upper}`);
          if (flow.group) assert.ok(!over(b, flow.group), `${label}: ${key} stands in the group`);
          assert.ok(flow.lines.some(l => l.subs?.includes(key)), `${label}: no line to ${key}`);
        }
        // Cards outside the group, and teams reached directly, each have one way out, through their own reviews.
        const grouped = flow.boxes.filter(b => b.kind === 'card' && flow.group && over(b, flow.group));
        for (const box of flow.boxes.filter(b => b.kind === 'direct' || b.kind === 'card' && !grouped.includes(b))) {
          const out = leaving(flow, shape.vertical, box);
          assert.equal(out.length, 1, `${label}: ${box.id} has ${out.length} ways out`);
          assert.deepEqual(follow(flow, shape.vertical, out, label), chain(box.node), `${label}: ${box.id}`);
        }
        if (flow.group) {
          const out = leaving(flow, shape.vertical, flow.group);
          assert.deepEqual([...new Set(out.map(p => follow(flow, shape.vertical, [p], label).join()))].sort(),
            [...new Set(grouped.map(b => chain(b.node).join()))].sort(), `${label}: the ways out of the group`);
        }
        // Each review that looks at something has its dashed way back and says the limit once.
        const used = [...new Set([...chains.values()].flat())].sort();
        assert.deepEqual(flow.labels.map(l => l.review).sort(), used, label);
        assert.ok(flow.labels.every(l => l.limit === 2), label);
        for (const box of flow.boxes.filter(b => b.kind === 'review')) {
          assert.ok(flow.lines.some(l => l.back?.includes(box.node)), `${label}: ${box.id} sends nothing back`);
        }
      }
    }
  });
}

test('one review that every result passes is drawn once, and reviews nothing comes to are left out of the flow', () => {
  const teams = teamsOf(3), keys3 = keys(teams);
  const all = addReview(splitByDifficulty(emptyWiring(), keys3[0]!, 'ko'), keys3, keys3, REVIEW).wiring;
  for (const shape of SHAPES) {
    const flow = layoutFlow(all, teams, shape);
    assert.equal(flow.boxes.filter(b => b.kind === 'review').length, 1);
    const [review, merge] = ['review', 'merge'].map(kind => flow.boxes.find(b => b.kind === kind)!);
    assert.ok(shape.vertical ? review!.y + review!.h < merge!.y : review!.x + review!.w < merge!.x);
  }
  const idle: Wiring = {modules: all.modules, cables: drawn(emptyWiring(), keys3).filter(() => false)};
  assert.deepEqual(layoutFlow(idle, teams).unused, ['classify:difficulty', 'review:1']);
});
