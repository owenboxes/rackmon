import test from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {readImports} from '../backend/import-graph.js';
import {next, relation, writesShared, type Input, type Ref, type ScheduledTask, type Work} from '../backend/schedule.js';

const graph = readImports(new Map(Object.entries({
  'package.json': '{}', 'core/base.ts': '', 'core/other.ts': '', 'app/a.ts': "import '../lib/b'", 'lib/b.ts': '',
  'app/c.ts': '', 'x/1.ts': "import '../core/base'", 'x/2.ts': "import '../core/base'", 'x/3.ts': "import '../core/base'",
  'docs/readme.md': '',
})));

type Spec = Partial<ScheduledTask> & {id: string};
const task = (t: Spec): ScheduledTask => ({team: t.id, owns: [`own/${t.id}`], after: [], container: false, ...t});
const work = (id: string, order: number, ...tasks: Spec[]): Work => ({id, order, tasks: tasks.map(task)});
const run = (works: Work[], rest: Partial<Input> = {}) =>
  next({works, running: [], free: {memory: 2, teams: null}, graph, ...rest});
const names = (refs: readonly Ref[]) => refs.map(r => `${r.work}/${r.task}`);
const why = (result: ReturnType<typeof next>, id: string) => {
  const row = result.waiting.find(w => `${w.work}/${w.task}` === id);
  if (!row) return undefined;
  const {reason} = row;
  if (reason.kind === 'dependency') return `dependency:${reason.on.join(',')}`;
  return 'with' in reason && reason.with ? `${reason.kind}:${reason.with.work}/${reason.with.task}` : reason.kind;
};

test('relation: same, shared, linked, free', () => {
  assert.equal(relation(['app/'], ['APP/a.ts'], graph), 'same');
  assert.equal(relation(['new/File.ts'], ['New'], graph), 'same');
  assert.equal(relation(['app/a.ts'], ['app/ab.ts'], graph), 'free');
  assert.equal(relation(['core/base.ts'], ['app/c.ts'], graph), 'shared');
  assert.equal(relation(['app/c.ts'], ['core'], graph), 'shared', 'a folder that holds a shared file');
  assert.equal(relation(['yarn.lock'], ['app/c.ts'], graph), 'shared', 'not created yet');
  assert.equal(relation(['core/other.ts'], ['app/c.ts'], graph), 'free');
  assert.equal(relation(['app/a.ts'], ['lib'], graph), 'linked');
  assert.equal(relation(['Lib/B.ts'], ['app/a.ts'], graph), 'linked', 'both directions');
  assert.equal(relation(['app/c.ts'], ['lib/b.ts'], graph), 'free');
  assert.equal(relation(['package.json'], ['package.json'], graph), 'same', 'same wins over shared');
  assert.ok(writesShared(['package.json'], graph));
  assert.ok(!writesShared(['docs/'], graph));
});

test('a nested manifest is an ordinary file', () => {
  const mono = readImports(new Map(['package.json', 'packages/x/package.json', 'packages/y/package.json',
    'tests/fixtures/app/package.json'].map(path => [path, '{}'])));
  assert.equal(relation(['packages/x/'], ['packages/y/'], mono), 'free');
  assert.equal(relation(['packages/new/package.json'], ['packages/x/package.json'], mono), 'free');
  assert.ok(!writesShared(['tests/'], mono));
  const works = [work('w', 1, {id: 'x', owns: ['packages/x/']}, {id: 'y', owns: ['packages/y/']}, {id: 't', owns: ['tests/']})];
  assert.deepEqual(names(run(works, {graph: mono}).start), ['w/x', 'w/y', 'w/t']);
});

test('dependencies inside a work, then longest chain first', () => {
  const works = [work('w', 1, {id: 'short'}, {id: 'a'}, {id: 'b', after: ['a']}, {id: 'c', after: ['b']})];
  const first = run(works, {cap: 1});
  assert.deepEqual(names(first.start), ['w/a']);
  assert.equal(why(first, 'w/b'), 'dependency:a');
  assert.equal(why(first, 'w/short'), 'cap');
  const done = [work('w', 1, {id: 'short'}, {id: 'a', done: true}, {id: 'b', after: ['a']}, {id: 'c', after: ['b', 'gone']})];
  assert.deepEqual(names(run(done).start), ['w/b', 'w/short']);
  assert.equal(why(run(done), 'w/c'), 'dependency:b,gone');
});

test('equal chains go by submission order, then plan order', () => {
  const works = [work('late', 2, {id: 'l'}), work('early', 1, {id: 'e1'}, {id: 'e2'})];
  assert.deepEqual(names(run(works, {cap: 2}).start), ['early/e1', 'early/e2']);
  const long = [works[1]!, work('late', 2, {id: 'l'}, {id: 'm', after: ['l']})];
  assert.deepEqual(names(run(long, {cap: 1}).start), ['late/l'], 'a longer chain takes a free slot first');
});

test('cap counts running tasks and defaults to 4', () => {
  const works = [work('w', 1, {id: 'a'}, {id: 'b'}, {id: 'c'}, {id: 'd'}, {id: 'e'})];
  assert.equal(run(works).start.length, 4);
  const busy = run(works, {running: [{work: 'w', task: 'a'}]});
  assert.equal(busy.start.length, 3);
  assert.equal(why(busy, 'w/e'), 'cap');
});

test('containers need a memory slot, host tasks do not; team setting limits all', () => {
  const works = [work('w', 1, {id: 'a', container: true}, {id: 'b', container: true}, {id: 'c'})];
  const result = run(works, {free: {memory: 1, teams: null}});
  assert.deepEqual(names(result.start), ['w/a', 'w/c']);
  assert.equal(why(result, 'w/b'), 'memory');
  const limited = run(works, {free: {memory: 5, teams: 1}});
  assert.deepEqual(names(limited.start), ['w/a']);
  assert.equal(why(limited, 'w/c'), 'team');
  assert.deepEqual(run(works, {free: {memory: NaN, teams: NaN}}).start, [], 'an unreadable limit allows nothing');
  assert.deepEqual(run(works, {cap: NaN}).start, []);
});

test('one task per team inside one work, not across works', () => {
  const works = [work('w', 1, {id: 'a', team: 't'}, {id: 'b', team: 't'}), work('v', 2, {id: 'c', team: 't'})];
  const result = run(works);
  assert.deepEqual(names(result.start), ['w/a', 'v/c']);
  assert.equal(why(result, 'w/b'), 'team:w/a');
});

test('same files wait, also inside one work after a replan', () => {
  const works = [work('w', 1, {id: 'a', owns: ['src/']}, {id: 'b', owns: ['SRC/x.ts']})];
  assert.equal(why(run(works), 'w/b'), 'same:w/a');
});

test('a later work waits for a pending task of an earlier work, never the other way', () => {
  const works = [
    work('one', 1, {id: 'base'}, {id: 'edit', after: ['base'], owns: ['app/c.ts']}),
    work('two', 2, {id: 'x', owns: ['app/c.ts']}, {id: 'y', after: ['x']}, {id: 'z', after: ['y']}, {id: 'free'}),
  ];
  const result = run(works);
  assert.deepEqual(names(result.start), ['one/base', 'two/free']);
  assert.equal(why(result, 'two/x'), 'same:one/edit');
});

test('a held task keeps its files from later works but takes no slot', () => {
  const works = [work('one', 1, {id: 'a', owns: ['app/c.ts'], held: true}), work('two', 2, {id: 'b', owns: ['app/c.ts']}, {id: 'c'})];
  const result = run(works, {cap: 1});
  assert.deepEqual(names(result.start), ['two/c']);
  assert.equal(why(result, 'two/b'), 'same:one/a');
  assert.equal(why(result, 'one/a'), undefined);
});

test('a held task keeps its files from its own work too', () => {
  const works = [work('w', 1,
    {id: 'asked', owns: ['app/'], held: true},
    {id: 'same', owns: ['app/c.ts']},
    {id: 'then', owns: ['app/c.ts'], after: ['asked']},
    {id: 'other'},
  )];
  const result = run(works);
  assert.deepEqual(names(result.start), ['w/other']);
  assert.equal(why(result, 'w/same'), 'same:w/asked');
  assert.equal(why(result, 'w/then'), 'dependency:asked');
  // A held task that itself waits for the other one has no files to keep yet; holding would never end.
  const before = [work('w', 1, {id: 'first', owns: ['app/c.ts']}, {id: 'mid', after: ['first']},
    {id: 'asked', owns: ['app/c.ts'], after: ['mid'], held: true})];
  assert.deepEqual(names(run(before).start), ['w/first']);
});

test('an earlier task waits only for a later task that already runs', () => {
  // A replan added `redo` to the earlier work while `busy` of the later work was running on the file.
  const works = [
    work('one', 1, {id: 'redo', owns: ['app/c.ts']}, {id: 'other'}),
    work('two', 2, {id: 'busy', owns: ['app/c.ts']}, {id: 'queued', owns: ['app/c.ts'], after: []}),
  ];
  const result = run(works, {running: [{work: 'two', task: 'busy'}]});
  assert.deepEqual(names(result.start), ['one/other']);
  assert.equal(why(result, 'one/redo'), 'same:two/busy');
  assert.equal(why(result, 'two/queued'), 'same:one/redo', 'nothing new overtakes the earlier task');
  const after = [works[0]!, work('two', 2, {id: 'busy', owns: ['app/c.ts'], done: true}, {id: 'queued', owns: ['app/c.ts']})];
  assert.deepEqual(names(run(after).start), ['one/redo', 'one/other']);
});

test('a shared file task runs alone and first in its project', () => {
  const works = [work('w', 1, {id: 'long'}, {id: 'next', after: ['long']}, {id: 'dep', owns: ['package.json']})];
  const first = run(works);
  assert.deepEqual(names(first.start), ['w/dep'], 'before a longer chain of the same work');
  assert.equal(why(first, 'w/long'), 'shared:w/dep');
  const busy = run(works, {running: [{work: 'w', task: 'dep'}]});
  assert.deepEqual(busy.start, []);
  assert.equal(why(busy, 'w/long'), 'shared:w/dep');
  const waiting = run(works, {running: [{work: 'w', task: 'long'}]});
  assert.deepEqual(waiting.start, []);
  assert.equal(why(waiting, 'w/dep'), 'shared:w/long');
});

test('two shared tasks take turns', () => {
  const works = [work('w', 1, {id: 'a', owns: ['package.json']}, {id: 'b', owns: ['package.json']})];
  const result = run(works);
  assert.deepEqual(names(result.start), ['w/a']);
  assert.equal(why(result, 'w/b'), 'same:w/a');
});

test('a later shared task holds its own and later works, never an earlier one', () => {
  const works = [
    work('one', 1, {id: 'a'}, {id: 'b', after: ['a']}),
    work('two', 2, {id: 'dep', owns: ['package.json']}, {id: 'x', after: ['dep']}, {id: 'y', after: ['x']}, {id: 'n'}),
    work('three', 3, {id: 'c'}),
  ];
  const result = run(works);
  assert.deepEqual(names(result.start), ['one/a'], 'the earlier work goes first although its chain is shorter');
  assert.equal(why(result, 'two/dep'), 'shared:one/a');
  assert.equal(why(result, 'two/n'), 'shared:two/dep');
  assert.equal(why(result, 'three/c'), 'shared:two/dep');
  const later = run(works, {running: [{work: 'one', task: 'a'}]});
  assert.deepEqual(later.start, [], 'no newcomer overtakes the waiting shared task');
});

test('a shared task blocked by memory with nothing running does not stall host tasks', () => {
  const works = [work('w', 1, {id: 'dep', owns: ['package.json'], container: true}, {id: 'h'})];
  const result = run(works, {free: {memory: 0, teams: null}});
  assert.deepEqual(names(result.start), ['w/h']);
  assert.equal(why(result, 'w/dep'), 'memory');
});

test('an unknown running task is refused rather than ignored', () => {
  assert.throws(() => run([work('w', 1, {id: 'a'})], {running: [{work: 'w', task: 'zz'}]}), /실행 중인 과제/);
});

// --- simulation ---

const OWNS = ['app/a.ts', 'app/c.ts', 'APP/', 'lib/b.ts', 'lib', 'core/base.ts', 'core', 'package.json', 'docs', 'new/x.ts', 'new', 'z/q.ts'];
// An independent reading of the fixture above, so that the checks do not rely on relation().
const SHARED_OWNS = new Set(['core/base.ts', 'core', 'package.json']);
const clash = (a: readonly string[], b: readonly string[]) => a.some(x => b.some(y => {
  const p = x.toLowerCase().replace(/\/$/, ''), q = y.toLowerCase().replace(/\/$/, '');
  return p === q || p.startsWith(q + '/') || q.startsWith(p + '/');
}));
const alone = (t: ScheduledTask) => t.owns.some(own => SHARED_OWNS.has(own));

const rawTask = fc.record({
  owns: fc.uniqueArray(fc.constantFrom(...OWNS), {minLength: 1, maxLength: 2}),
  team: fc.constantFrom('t1', 't2', 't3'),
  container: fc.boolean(),
  deps: fc.array(fc.nat(5), {maxLength: 2}),
  // The turn at which a replan or a new goal brings the task in.
  delay: fc.oneof({weight: 3, arbitrary: fc.constant(0)}, {weight: 1, arbitrary: fc.nat(6)}),
});
const scenario = fc.record({
  works: fc.array(fc.array(rawTask, {minLength: 1, maxLength: 6}), {minLength: 1, maxLength: 4}),
  cap: fc.integer({min: 1, max: 5}),
  memory: fc.integer({min: 1, max: 3}),
  teams: fc.option(fc.integer({min: 1, max: 4}), {nil: null}),
  finishes: fc.array(fc.nat(30), {minLength: 1, maxLength: 20}),
});

test('simulated works always finish and never break a rule', () => {
  fc.assert(fc.property(scenario, ({works: raw, cap, memory, teams, finishes}) => {
    const all = raw.map((tasks, w) => {
      let arrival = 0;
      return tasks.map((t, i) => {
        arrival += t.delay;
        const after = i ? [...new Set(t.deps.map(d => `k${d % i}`))] : [];
        return {arrival, task: {id: `k${i}`, team: t.team, owns: t.owns, container: t.container, after} as ScheduledTask, w};
      });
    });
    const done = new Set<string>(), total = all.flat().length, last = Math.max(...all.flat().map(t => t.arrival));
    let running: Ref[] = [];
    const key = (r: Ref) => `${r.work}/${r.task}`;
    for (let turn = 0; done.size < total; turn++) {
      assert.ok(turn <= total * 2 + last + 2, 'every task finishes');
      const works: Work[] = all.map((tasks, w) => ({id: `w${w}`, order: w,
        tasks: tasks.filter(t => t.arrival <= turn).map(t => ({...t.task, done: done.has(`w${w}/${t.task.id}`)}))}))
        .filter(w => w.tasks.length);
      const find = (r: Ref) => works.find(w => w.id === r.work)!.tasks.find(t => t.id === r.task)!;
      const containers = running.filter(r => find(r).container).length;
      const input: Input = {works, running, graph, cap,
        free: {memory: memory - containers, teams: teams === null ? null : teams - running.length}};
      const result = next(input);
      assert.deepEqual(next(structuredClone(input)), result, 'same input, same output');
      assert.deepEqual(next({...input, works: works.slice().reverse()}), result, 'array order of works does not matter');

      const now = [...running, ...result.start];
      assert.equal(new Set(now.map(key)).size, now.length);
      assert.ok(now.length <= cap, 'cap');
      assert.ok(now.filter(r => find(r).container).length <= memory, 'memory');
      if (teams !== null) assert.ok(now.length <= teams, 'team setting');
      for (const [i, a] of now.entries()) for (const b of now.slice(i + 1)) {
        assert.ok(!clash(find(a).owns, find(b).owns), 'no overlap in files');
        assert.ok(!alone(find(a)) && !alone(find(b)), 'a shared writer runs alone');
        if (a.work === b.work) assert.notEqual(find(a).team, find(b).team, 'one task per team in a work');
      }
      for (const r of result.start) {
        const t = find(r);
        assert.ok(!t.done && t.after.every(dep => done.has(`${r.work}/${dep}`)), 'dependencies');
        const order = Number(r.work.slice(1));
        for (const w of works) if (w.order < order) for (const other of w.tasks)
          assert.ok(other.done || !clash(t.owns, other.owns), 'no pending task of an earlier work on these files');
      }
      // While a ready shared writer waits for running tasks, nothing new starts in its own or a later work.
      for (const w of works) for (const t of w.tasks) {
        const ready = !t.done && alone(t) && t.after.every(dep => done.has(`${w.id}/${dep}`)) &&
          !works.some(o => o.order < w.order && o.tasks.some(other => !other.done && clash(t.owns, other.owns)));
        if (!ready || !running.length || now.some(r => r.work === w.id && r.task === t.id)) continue;
        for (const r of result.start) assert.ok(Number(r.work.slice(1)) < w.order, 'nothing overtakes a waiting shared writer');
      }
      const earlier = new Set(running.map(key));
      for (const w of result.waiting) {
        const reason = w.reason;
        if ((reason.kind === 'same' || reason.kind === 'shared') && Number(reason.with.work.slice(1)) > Number(w.work.slice(1)))
          assert.ok(earlier.has(key(reason.with)), 'an earlier work waits for a later one only while it already runs');
      }
      const open = works.flatMap(w => w.tasks.filter(t => !t.done).map(t => `${w.id}/${t.id}`));
      assert.deepEqual([...now, ...result.waiting].map(key).sort(), open.sort(), 'every open task is running or has a reason');
      if (open.length) assert.ok(now.length, 'never stuck');

      const choice = finishes[turn % finishes.length]!;
      const ended = new Set(now.filter((_, i) => i === choice % now.length || (choice >> i) % 2 === 1).map(key));
      for (const id of ended) done.add(id);
      running = now.filter(r => !ended.has(key(r)));
    }
  }), {numRuns: 500});
});
