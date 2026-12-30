import {readFile, realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {EFFORTS, validateModelId} from '../shared/model-settings.mjs';
import {validateRun, appendUnique, count, emptyUsage, positive, priceUsage, row, tags, timestamp, unknownCost,
  type Row, type RunRecord} from '../shared/run-usage.mjs';
import {checkedPath} from './pty-token-records.js';

export {appendRun, normalizeUsage, priceCalls, priceUsage, totalTokens, validateRun,
  type RunRecord} from '../shared/run-usage.mjs';

async function source(root: string, path: string) {
  try {
    await checkedPath(root, path);
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return '';
    throw new Error('Supervisor 기록 경로와 읽기 권한을 확인하세요.');
  }
}

function parse(text: string): Row {
  try { return row(JSON.parse(text)); }
  catch { throw new Error('Supervisor 기록의 JSON 형식을 확인하세요.'); }
}

function outcome(action: unknown, status: unknown): RunRecord['result'] {
  if (action === 'approved') return 'pass';
  if (action === 'stopped' || status === 'STOPPED' || status === 'TIMED_OUT') return 'stopped';
  if (action === 'closed' || action === 'failed' || status === 'FAIL' || status === 'FAILED') return 'fail';
  return 'unknown';
}

export async function importSupervisor(folder: string, file: string) {
  const root = await realpath(folder);
  const tasks = new Map<string, Row[]>();
  for (const line of (await source(root, join(root, 'tasks.jsonl'))).split('\n')) {
    if (!line.trim()) continue;
    const event = parse(line);
    const dir = event.dir;
    if (typeof dir !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(dir)) continue;
    const events = tasks.get(dir) ?? [];
    events.push(event);
    tasks.set(dir, events);
  }
  const runs: RunRecord[] = [];
  const native = new Set<string>();
  for (const line of (await source(root, join(root, 'runs.jsonl'))).split('\n')) {
    if (!line.trim()) continue;
    const turn: unknown = parse(line);
    validateRun(turn);
    runs.push(turn);
    if (turn.task) native.add(turn.task);
  }
  for (const [dir, events] of tasks) {
    if (events.some(e => e.kind === 'direct' || e.kind === 'choice')) continue;
    const summary = parse(await source(root, join(root, dir, 'run', 'summary.json')) || '{}');
    const task = summary.task ?? events.find(e => count(e.task))?.task;
    if (native.has(`task:${task}`)) continue;
    const action = events.filter(e => ['approved', 'closed', 'stopped', 'failed'].includes(String(e.action))).at(-1)?.action;
    const attempts = events.filter(e => ['new', 'run', 'verify', 'rework', 'recheck', 'recover'].includes(String(e.action)));
    if (!attempts.length && !action && !Object.keys(summary).length) continue;
    const latest = attempts.at(-1);
    const result = outcome(action, summary.status ?? latest?.status);
    const seconds = summary.seconds ?? latest?.seconds;
    const rework = count(summary.rework) ? summary.rework : null;
    const retried = events.some(e => e.action === 'rework' || e.action === 'review' &&
      (Number(e.critical) > 0 || Number(e.important) > 0));
    const started = events.find(e => e.action === 'started')?.at;
    const tokens = row(summary.tokens), launch = row(summary.launch);
    // Historical summaries aggregate retries by provider. Never split totals across invented attempts.
    const providers = ['codex', 'agy'].filter(key => {
      const u = row(tokens[key]);
      return launch[key] || [u.input, u.cached, u.output].some(n => count(n) && n > 0);
    });
    const base = {
      task: count(task) ? 'task:' + task : null, tenant: null, team: null, performedBy: null,
      tag: null, quality: 'partial' as const, lessons: null,
    };
    for (const [index, event] of attempts.slice(0, -1).entries()) {
      const prior = outcome(event.action, event.status);
      runs.push({...base, id: `run:supervisor-${dir}-attempt-${index + 1}`,
        agent: null, model: null, effort: null, step: null, startedAt: null,
        seconds: positive(event.seconds) ? event.seconds : null, toolCalls: null,
        ...emptyUsage(), ...unknownCost, result: prior, firstPass: prior === 'fail' ? false : null, rework: null});
    }
    for (const [index, key] of (providers.length ? providers : ['unknown']).entries()) {
      const agent = key === 'agy' ? 'antigravity' : key === 'codex' ? 'codex' : null;
      const settings = row(launch[key]), u = row(tokens[key]);
      const model = typeof settings.modelArg === 'string' && validateModelId(agent, settings.modelArg).ok ? settings.modelArg : null;
      const usage = [u.input, u.cached, u.output, u.cacheWrite].some(n => count(n) && n > 0)
        ? {input: count(u.input) ? u.input : null, cached: count(u.cached) ? u.cached : null,
          cacheWrite: count(u.cacheWrite) ? u.cacheWrite : null, cacheWrite1h: count(u.cacheWrite) ? 0 : null,
          output: count(u.output) ? u.output : null}
        : emptyUsage();
      // The duration and final verdict belong to the task, not separately to its QA provider.
      runs.push({...base, id: `run:supervisor-${dir}-${key}`, agent, model,
        effort: EFFORTS.find(e => e === settings.effortArg) ?? null,
        step: key === 'codex' ? 'implementation' : key === 'agy' && providers.includes('codex') ? 'check' : null,
        startedAt: !index && timestamp(started) ? started : null, seconds: !index && positive(seconds) ? seconds : null,
        toolCalls: !index && count(summary.toolCalls) ? summary.toolCalls : null,
        ...usage, ...priceUsage(model, usage, timestamp(started) ? started : null), result: index ? 'unknown' : result, rework: index ? null : rework,
        firstPass: index ? null : result === 'fail' ? false : result !== 'pass' ? null : retried ? false : rework === null ? null : rework === 0,
        tag: tags.find(tag => tag === summary.tag) ?? null,
      });
    }
  }
  return appendUnique(file, runs);
}

function distribution(values: number[]) {
  if (values.length < 20) return '기록 부족' as const;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return {median: values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2,
    min: values[0], max: values[values.length - 1]};
}

function taskTotals(runs: RunRecord[]) {
  const grouped = new Map<string | symbol, RunRecord[]>();
  for (const run of runs) {
    const key = run.task ?? Symbol();
    const group = grouped.get(key) ?? [];
    group.push(run);
    grouped.set(key, group);
  }
  return [...grouped.values()].map(group => {
    // Append order is execution order. Later unjudged QA work does not replace the last verdict.
    const final = group.filter(r => r.result === 'pass' || r.result === 'fail').at(-1);
    const passed = final?.result === 'pass';
    const retried = group.some(r => r.result === 'fail' || r.firstPass === false || (r.rework ?? 0) > 0);
    const firstPass = retried ? false : group.some(r => r.firstPass === true) ? true : null;
    const priced = group.filter(r => r.usd !== null);
    const minimumUsd = priced.reduce((sum, r) => sum + r.usd!, 0);
    const complete = priced.length === group.length && group.every(r => r.quality === 'complete');
    const sum = (key: 'toolCalls' | 'seconds') => group.every(r => r[key] !== null)
      ? group.reduce((total, r) => total + r[key]!, 0) : null;
    return {known: !!final, passed, firstPass, minimumUsd,
      cost: complete ? 'complete' : priced.length ? 'partial' : 'unknown',
      seconds: sum('seconds'), toolCalls: sum('toolCalls')};
  });
}

function stats(tasks: ReturnType<typeof taskTotals>) {
  const known = tasks.filter(t => t.known);
  const first = known.filter(t => t.firstPass !== null);
  const passed = known.filter(t => t.passed).length;
  const complete = known.filter(t => t.cost === 'complete');
  const minimumUsd = known.reduce((total, t) => total + t.minimumUsd, 0);
  return {
    samples: tasks.length,
    success: {samples: known.length, rate: known.length ? passed / known.length : null},
    firstPass: {samples: first.length, rate: first.length ? first.filter(t => t.firstPass).length / first.length : null},
    costCoverage: {complete: complete.length, partial: known.filter(t => t.cost === 'partial').length,
      unknown: known.filter(t => t.cost === 'unknown').length, minimumUsd},
    costPerSuccess: passed && complete.length === known.length ? minimumUsd / passed : null,
    seconds: distribution(tasks.map(t => t.seconds).filter(positive)),
    usd: distribution(complete.map(t => t.minimumUsd)),
  };
}

export function summarizeRuns(runs: RunRecord[], hourlyValue?: number) {
  const tasks = taskTotals(runs);
  const all = stats(tasks);
  return {
    ...all, costLabel: 'API 정가로 환산한 값',
    breakEvenMinutes: all.costPerSuccess !== null && positive(hourlyValue) && hourlyValue > 0
      ? all.costPerSuccess / hourlyValue * 60 : null,
    // 10 and 30 tool calls are arbitrary starting points for retrospective grouping.
    difficulty: {
      low: stats(tasks.filter(t => t.toolCalls !== null && t.toolCalls < 10)),
      medium: stats(tasks.filter(t => t.toolCalls !== null && t.toolCalls >= 10 && t.toolCalls < 30)),
      high: stats(tasks.filter(t => t.toolCalls !== null && t.toolCalls >= 30)),
    },
  };
}
