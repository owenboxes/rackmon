// A real temporary git repository and a container runner that writes real patches. No model and no sandbox.
import type {TestContext} from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import type {GoalRunner, GoalTask, RunState} from '../../backend/coordinator.js';
import {Landing} from '../../backend/landing.js';

export function tempRepo(t: TestContext, files: Record<string, string> = {'README.md': 'readme\n'}) {
  const root = mkdtempSync(join(tmpdir(), 'aw-goal-')), repo = join(root, 'repo'), landingDir = join(root, 'landing');
  mkdirSync(repo);
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 50}));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args],
    {cwd: repo, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), {recursive: true});
    writeFileSync(join(repo, path), text);
  };
  const read = (path: string) => readFileSync(join(repo, path), 'utf8');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'tester');
  git('config', 'user.email', 'tester@localhost');
  git('config', 'core.autocrlf', 'false');
  write('.gitignore', 'data/\n');
  for (const [path, text] of Object.entries(files)) write(path, text);
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  const landing = new Landing({repo, dir: landingDir, project: 'test'});
  return {root, repo, landingDir, landing, git, write, read, base: git('rev-parse', 'HEAD')};
}

export type Script = (task: GoalTask, resume: boolean) => Partial<RunState> | Promise<Partial<RunState>>;
export type Writes = (task: GoalTask) => Record<string, string>;
export type Verify = (base: string) => {status: 'pass' | 'waiting' | 'failed'; reason?: string} |
  Promise<{status: 'pass' | 'waiting' | 'failed'; reason?: string}>;

// Refuses what TeamRunner refuses: wrong resume flags, repeated or unchecked applies, a patch of another hash.
export function fakeRunner(script: Script = () => ({}), verify: Verify = () => ({status: 'pass'}),
  writes: Writes = task => ({[task.owns[0]!]: `${task.id}\n`})) {
  const states = new Map<string, RunState>(), patches = new Map<string, {base: string; rows: [string, string, string][]}>();
  const applied: string[] = [], stopped: string[] = [], events: string[] = [], verified: string[] = [];
  const runs: {task: GoalTask; resume: boolean}[] = [], orders: string[] = [];
  let checked = 0;
  const runner: GoalRunner = {
    status(id) {
      const state = states.get(id);
      if (!state) throw Object.assign(Error('없음'), {code: 'ENOENT'});
      return structuredClone(state);
    },
    async run(task, resume = false) {
      const previous = states.get(task.id);
      if (resume && !previous) throw Error('같은 과제와 팀으로 재개하세요.');
      if (!resume && previous) throw Error('이미 시작한 과제입니다. 재개하세요.');
      if (previous?.applied) throw Error('이미 변경분을 적용한 과제입니다.');
      runs.push({task, resume});
      events.push('run ' + task.id);
      states.set(task.id, {status: 'running'});
      const state: RunState = {status: 'pass', hash: 'hash-' + ++checked, usage: {tokens: 100, usd: 0.1}, ...await script(task, resume)};
      states.set(task.id, state);
      patches.set(task.id, {base: task.base, rows: Object.entries(writes(task)).map(([path, text]) =>
        [path, '100644', Buffer.from(text).toString('base64')])});
      events.push('ran ' + task.id);
      return structuredClone(state);
    },
    stop(id) {stopped.push(id);},
    patch(id, hash) {
      const state = states.get(id);
      if (state?.status !== 'pass' || state.hash !== hash) throw Error('검사와 승인이 끝난 변경분을 찾지 못했습니다.');
      return structuredClone(patches.get(id)!);
    },
    async apply(id, hash) {
      const state = states.get(id);
      if (!state || state.status !== 'pass' || state.hash !== hash || state.applied) throw Error('검사와 승인이 끝난 변경분을 찾지 못했습니다.');
      state.applied = true;
      applied.push(id);
      events.push('apply ' + id);
    },
    async checkApplied(task) {verified.push(task.base); return verify(task.base);},
    async order(id, role, text) {orders.push(`${id} ${role} ${text}`); return true;},
  };
  return {runner, states, patches, applied, stopped, events, runs, verified, orders};
}
