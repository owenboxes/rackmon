// Which tasks of one project may run at the same time, and which start now (spec 3.3 parts 2 and 3).
//
// Waiting never goes in a circle. A task waits for: its dependencies (inside its work, acyclic by the plan
// check), tasks that already run (they end without waiting for anything), and tasks of its own or an earlier
// work. So no chain of waits leads from an earlier work to a later one and back. With nothing running, the
// earliest unfinished work always has a task that may start, given a free slot. Every finite set of works
// therefore finishes. Held tasks wait for the user and are outside this promise.
import {isManifest, type ImportGraph} from './import-graph.js';

export type Relation = 'same' | 'shared' | 'linked' | 'free';
export type Ref = {work: string; task: string};
export type ScheduledTask = {
  id: string; team: string; owns: readonly string[]; after: readonly string[]; container: boolean;
  done?: boolean;
  held?: boolean; // cannot start now (a question or approval is open) but, once its dependencies are done, has its files
};
// order: submission order, smaller is earlier. Remove a failed or stopped work once none of its tasks run, or it
// holds later ones. In a continuing work, leave out failed, blocked and replaced tasks too: they would keep
// their files or start again. Leave out or replan their dependents: an `after` that is never done waits forever.
export type Work = {id: string; order: number; tasks: readonly ScheduledTask[]};
export type Reason =
  | {kind: 'dependency'; on: string[]}
  | {kind: 'same' | 'shared'; with: Ref}
  | {kind: 'team'; with?: Ref} // with: the same team is busy in this work; without: the team setting is used up
  | {kind: 'memory'}
  | {kind: 'cap'};
export type Input = {
  works: readonly Work[];
  running: readonly Ref[];
  // Slots left next to what already runs: container tasks for memory, any task for teams (null: no setting).
  free: {memory: number; teams: number | null};
  graph: ImportGraph;
  cap?: number; // most tasks running at once, running ones included
};
export type Result = {start: Ref[]; waiting: (Ref & {reason: Reason})[]};

const DEFAULT_CAP = 4;

type Footprint = {paths: string[]; shared: boolean; files: Set<string>; imports: Set<string>};

const normal = (path: string) => path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '').toLowerCase();
const inside = (path: string, folder: string) => path === folder || path.startsWith(folder + '/');

// What a set of owned files and folders touches. The entries need not exist yet.
function footprints(graph: ImportGraph): (owns: readonly string[]) => Footprint {
  const files = graph.files.map(path => [normal(path), path] as const);
  const shared = graph.shared.map(normal);
  return owns => {
    const paths = owns.map(normal);
    const covered = files.filter(([path]) => paths.some(own => inside(path, own)));
    return {
      paths,
      shared: paths.some(isManifest) || shared.some(path => paths.some(own => inside(path, own))),
      files: new Set(covered.map(([path]) => path)),
      imports: new Set(covered.flatMap(([, path]) => (graph.imports.get(path) ?? []).map(normal))),
    };
  };
}

const overlaps = (a: Footprint, b: Footprint) => a.paths.some(x => b.paths.some(y => inside(x, y) || inside(y, x)));
const touches = (a: Footprint, b: Footprint) => [...a.imports].some(path => b.files.has(path));

export function relation(a: readonly string[], b: readonly string[], graph: ImportGraph): Relation {
  const of = footprints(graph), x = of(a), y = of(b);
  if (overlaps(x, y)) return 'same';
  if (x.shared || y.shared) return 'shared';
  return touches(x, y) || touches(y, x) ? 'linked' : 'free';
}

// Two tasks on one shared file are 'same', yet each still has to run alone.
export const writesShared = (owns: readonly string[], graph: ImportGraph) => footprints(graph)(owns).shared;

type Item = {ref: Ref; task: ScheduledTask; work: number; index: number; chain: number; running: boolean; files: Footprint};

const key = (ref: Ref) => JSON.stringify([ref.work, ref.task]);

export function next({works, running, free, graph, cap = DEFAULT_CAP}: Input): Result {
  const of = footprints(graph);
  const active = new Set(running.map(key));
  const sorted = works.slice().sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const items: Item[] = [];
  for (const [work, {id, tasks}] of sorted.entries()) {
    // Length of the longest line of unfinished tasks that starts here.
    const length = new Map<string, number>(), seen = new Set<string>();
    const chain = (task: string): number => {
      const known = length.get(task);
      if (known !== undefined || seen.has(task)) return known ?? 0;
      seen.add(task);
      let longest = 0;
      for (const t of tasks) if (!t.done && t.after.includes(task)) longest = Math.max(longest, chain(t.id));
      length.set(task, longest + 1);
      return longest + 1;
    };
    for (const [index, task] of tasks.entries()) {
      const ref = {work: id, task: task.id}, busy = active.has(key(ref));
      if (task.done && !busy) continue;
      items.push({ref, task, work, index, chain: chain(task.id), running: busy, files: of(task.owns)});
    }
  }
  const current = items.filter(i => i.running);
  // Forgetting a running task would free its files and its slot.
  if (current.length !== active.size) throw new Error('실행 중인 과제를 작업 목록에서 찾지 못했습니다.');

  const start: Item[] = [];
  const reasons = new Map<Item, Reason>();
  // What never changes within this call: dependencies, and the claim on the same files by earlier works and by
  // held tasks of the same work.
  const done = sorted.map(w => new Set(w.tasks.filter(t => t.done).map(t => t.id)));
  const unmet = (i: Item) => i.task.after.filter(id => !done[i.work]!.has(id));
  // Only a held task whose dependencies are done: it waits for the user alone, so this wait cannot go in a circle.
  const kept = items.filter(i => i.task.held && !i.running && !unmet(i).length);
  const open = items.filter(i => {
    if (i.running) return false;
    const on = unmet(i);
    if (on.length) {reasons.set(i, {kind: 'dependency', on}); return false;}
    const before = items.find(o => o.work < i.work && overlaps(o.files, i.files));
    if (before) {reasons.set(i, {kind: 'same', with: before.ref}); return false;}
    if (i.task.held) return false;
    const mate = kept.find(o => o.work === i.work && overlaps(o.files, i.files));
    if (mate) reasons.set(i, {kind: 'same', with: mate.ref});
    return !mate;
  });

  // One task per team inside a work, then the total, the team setting and memory. Written so that a
  // limit that is not a number allows nothing.
  const limited = (i: Item): Reason | null => {
    const mate = [...current, ...start].find(o => o.work === i.work && o.task.team === i.task.team);
    if (mate) return {kind: 'team', with: mate.ref};
    if (!(current.length + start.length < cap)) return {kind: 'cap'};
    if (free.teams !== null && !(start.length < free.teams)) return {kind: 'team'};
    if (i.task.container && !(start.filter(o => o.task.container).length < free.memory)) return {kind: 'memory'};
    return null;
  };

  const priority = (a: Item, b: Item) => b.chain - a.chain || a.work - b.work || a.index - b.index;
  // The shared-file task that goes next: from the earliest work. While it waits for running tasks, nothing new
  // in its own or a later work starts. When nothing runs and there is no slot for it at all, it holds nobody.
  const first = open.filter(i => i.files.shared && (current.length > 0 || !limited(i)))
    .sort((a, b) => a.work - b.work || priority(a, b))[0];
  // Earlier works are tried before it, so it never takes the place of one of their tasks.
  const group = (i: Item) => !first || i.work < first.work ? 0 : i === first ? 1 : 2;

  for (const i of open.slice().sort((a, b) => group(a) - group(b) || priority(a, b))) {
    let reason: Reason | null = null;
    if (group(i) === 2) reason = {kind: overlaps(i.files, first!.files) ? 'same' : 'shared', with: first!.ref};
    else {
      for (const other of [...current, ...start]) {
        const same = overlaps(i.files, other.files);
        if (!same && !i.files.shared && !other.files.shared) continue;
        reason = {kind: same ? 'same' : 'shared', with: other.ref};
        break;
      }
      reason ??= limited(i);
    }
    if (reason) reasons.set(i, reason);
    else start.push(i);
  }

  return {
    start: start.map(i => i.ref),
    waiting: items.flatMap(i => reasons.has(i) ? [{...i.ref, reason: reasons.get(i)!}] : []),
  };
}
