import {appendFile, mkdir, open, readFile, realpath, unlink} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import prices from '../config/prices.json' with {type: 'json'};
import {AGENTS, EFFORTS, validateModelId, type Agent, type Effort} from '../shared/model-settings.mjs';
import {checkedPath} from './pty-token-records.js';

type Row = Record<string, unknown>;
type Usage = Record<'input' | 'cached' | 'cacheWrite' | 'cacheWrite1h' | 'output', number | null>;
type Cost = {usd: number | null; usdSource: 'cli' | 'price-table' | 'unknown'};
export type RunRecord = Usage & Cost & {
  id: string; task: string | null; tenant: string | null; team: string | null; performedBy: string | null;
  agent: Agent | null; model: string | null; effort: Effort | null;
  step: 'implementation' | 'check' | 'review' | null;
  startedAt: string | null; seconds: number | null; toolCalls: number | null;
  result: 'pass' | 'fail' | 'stopped' | 'unknown'; firstPass: boolean | null; rework: number | null;
  tag: string | null; quality: 'complete' | 'partial'; lessons: string[] | null;
};

const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const count = (v: unknown): v is number => positive(v) && Number.isSafeInteger(v);
const timestamp = (v: unknown): v is string => typeof v === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v));
const ref = (kind: string, value: unknown) => typeof value === 'string' && value.startsWith(kind + ':') &&
  /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value.slice(kind.length + 1));
const tags = ['spec-gap', 'selector-regression', 'outside-owns', 'test-fail', 'review-defect', 'qa-fail',
  'timeout', 'permission', 'flaky-check', 'agent-error', 'env'];
const emptyUsage = (): Usage => ({input: null, cached: null, cacheWrite: null, cacheWrite1h: null, output: null});
const unknownCost: Cost = {usd: null, usdSource: 'unknown'};

export function validateRun(value: unknown): asserts value is RunRecord {
  const r = row(value);
  const checks: Record<keyof RunRecord, boolean> = {
    id: ref('run', r.id), task: ref('task', r.task), tenant: ref('tenant', r.tenant),
    team: ref('team', r.team), performedBy: ref('role', r.performedBy),
    agent: AGENTS.some(a => a === r.agent), effort: EFFORTS.some(e => e === r.effort),
    model: typeof r.model === 'string' && validateModelId('claude', r.model).ok,
    step: ['implementation', 'check', 'review'].some(s => s === r.step),
    startedAt: timestamp(r.startedAt), seconds: positive(r.seconds), toolCalls: count(r.toolCalls),
    input: count(r.input), cached: count(r.cached), cacheWrite: count(r.cacheWrite), cacheWrite1h: count(r.cacheWrite1h), output: count(r.output),
    usd: positive(r.usd), usdSource: ['cli', 'price-table', 'unknown'].some(s => s === r.usdSource),
    result: ['pass', 'fail', 'stopped', 'unknown'].some(s => s === r.result),
    firstPass: typeof r.firstPass === 'boolean', rework: count(r.rework),
    tag: r.tag === null || tags.some(tag => tag === r.tag),
    quality: r.quality === 'complete' || r.quality === 'partial',
    lessons: Array.isArray(r.lessons) && r.lessons.every(id => ref('lesson', id)),
  };
  if (Object.keys(r).some(key => !Object.hasOwn(checks, key))) throw new Error('실행 기록에 허용되지 않은 항목이 있습니다.');
  for (const [key, valid] of Object.entries(checks)) {
    if (!Object.hasOwn(r, key) || (!valid && !(r[key] === null && r.quality === 'partial' &&
        !['id', 'usdSource', 'result', 'quality'].includes(key)))) throw new Error(`실행 기록의 ${key} 값이 잘못되었습니다.`);
  }
  const minimum = priceUsage(r.model as string | null, r as Usage, r.startedAt as string | null);
  const usage = r as Usage;
  const upperUsage = r.agent === 'claude' && usage.cacheWrite1h === null
    ? {...usage, cacheWrite1h: usage.cacheWrite} : usage;
  const maximum = priceUsage(r.model as string | null, upperUsage, r.startedAt as string | null, true);
  if ((r.usd === null) !== (r.usdSource === 'unknown') ||
      (r.result === 'stopped' && r.usd === 0) ||
      (count(r.cacheWrite1h) && (r.cacheWrite1h > (count(r.cacheWrite) ? r.cacheWrite : 0) || (r.agent !== 'claude' && r.cacheWrite1h !== 0))) ||
      (r.usdSource === 'price-table' && (!positive(r.usd) || minimum.usd === null || maximum.usd === null ||
        r.usd < minimum.usd - 1e-12 || r.usd > maximum.usd + 1e-12)) ||
      (r.quality === 'complete' && (r.result === 'stopped' || r.result === 'unknown')) ||
      (r.firstPass === true && (r.result !== 'pass' || r.rework))) throw new Error('실행 결과와 비용 또는 품질 표시를 확인하세요.');
}

function claudeMessages(records: Row[]) {
  const messages = new Map<string, Row>();
  for (const entry of records) {
    const msg = row(entry.message ?? entry);
    if (msg.model === '<synthetic>') continue;
    if (typeof msg.id !== 'string' || !msg.id) return [];
    messages.set(msg.id, msg);
  }
  return [...messages.values()];
}

// Claude messages contain per-call usage. The other CLIs report cumulative session snapshots.
export function normalizeUsage(agent: Agent, records: Row[], previous?: Row): Usage {
  if (!records.length) return emptyUsage();
  if (agent === 'claude') {
    const messages = claudeMessages(records).map(msg => {
      const u = row(msg.usage), split = row(u.cache_creation);
      const short = split.ephemeral_5m_input_tokens, long = split.ephemeral_1h_input_tokens;
      const writes = u.cache_creation_input_tokens;
      const oneHour = count(writes) && count(long) && long <= writes && (short === undefined || short === writes - long)
        ? long : count(writes) && count(short) && short <= writes && long === undefined ? writes - short : writes === 0 ? 0 : null;
      return {...u, oneHour} as Row;
    });
    const sum = (field: string) => {
      let total = 0;
      for (const usage of messages.values()) {
        const n = usage[field];
        if (!count(n)) return null;
        total += n;
      }
      return messages.length && count(total) ? total : null;
    };
    return {input: sum('input_tokens'), cached: sum('cache_read_input_tokens'),
      cacheWrite: sum('cache_creation_input_tokens'), cacheWrite1h: sum('oneHour'), output: sum('output_tokens')};
  }
  const last = records[records.length - 1];
  const delta = (field: string) => {
    const end = last[field], start = previous ? previous[field] : 0;
    return count(end) && count(start) && end >= start ? end - start : null;
  };
  const output = delta('output_tokens'), input = delta('input_tokens');
  if (agent === 'antigravity') return {input, cached: delta('cache_read_tokens'), cacheWrite: 0, cacheWrite1h: 0, output};
  const cached = delta('cached_input_tokens'), cacheWrite = delta('cache_write_input_tokens');
  const fresh = input !== null && cached !== null && cacheWrite !== null ? input - cached - cacheWrite : null;
  return {input: count(fresh) ? fresh : null, cached, cacheWrite, cacheWrite1h: 0, output};
}

// Only a single request can establish a long-prompt tier. Aggregates give a lower bound.
export function priceUsage(model: string | null, usage: Usage & {startedAt?: string | null}, startedAt = usage.startedAt ?? null,
  singleCall = false): Cost & {quality?: 'partial'} {
  const key = model?.startsWith('gemini-') ? model.replace(/-(low|medium|high|xhigh)$/, '') : model;
  const {input, cached, cacheWrite, cacheWrite1h, output} = usage;
  if (!key || !Object.hasOwn(prices.models, key) || !count(input) || !count(cached) ||
      !count(cacheWrite) || !count(output)) return {...unknownCost};
  const p = prices.models[key as keyof typeof prices.models];
  if ('validUntil' in p && !((startedAt === null ? Date.now() : Date.parse(startedAt)) < Date.parse(p.validUntil))) return {...unknownCost};
  if (cacheWrite && p.cacheWrite === null) return {...unknownCost};
  const prompt = input + cached + cacheWrite;
  const tier = prices.openaiLongPrompt;
  const longOpenAI = key.startsWith('gpt-') && prompt > tier.above;
  const longClaude = 'above' in p && prompt > p.above;
  const rate = singleCall && longClaude ? p.long : p;
  const hour = cacheWrite1h ?? 0;
  if (!count(hour) || hour > cacheWrite || (hour && !('cacheWrite1h' in rate))) return {...unknownCost};
  const promptCost = input * rate.input + cached * rate.cached + (cacheWrite - hour) * (rate.cacheWrite ?? 0)
    + hour * ('cacheWrite1h' in rate ? rate.cacheWrite1h : 0);
  const amount = promptCost * (singleCall && longOpenAI ? tier.inputMultiplier : 1)
    + output * rate.output * (singleCall && longOpenAI ? tier.outputMultiplier : 1);
  const partial = (!singleCall && (longClaude || longOpenAI)) || (cacheWrite > 0 && cacheWrite1h == null && 'cacheWrite1h' in rate);
  return {usd: amount / prices.perTokens, usdSource: 'price-table', ...(partial ? {quality: 'partial' as const} : {})};
}

// Input must be individual Claude messages or one cumulative snapshot per completed call.
export function priceCalls(agent: Agent, model: string | null, records: Row[], startedAt: string, previous?: Row):
    Cost & {quality?: 'partial'} {
  const calls = agent === 'claude' ? claudeMessages(records) : records;
  if (!calls.length) return {...unknownCost};
  let usd = 0, partial = false;
  for (const call of calls) {
    const usage = normalizeUsage(agent, [call], previous);
    const cost = priceUsage(model, usage, startedAt, true);
    if (cost.usd === null) return {...unknownCost};
    usd += cost.usd;
    partial ||= cost.quality === 'partial';
    previous = call;
  }
  return {usd: Number(usd.toFixed(12)), usdSource: 'price-table', ...(partial ? {quality: 'partial' as const} : {})};
}

// Serialize the duplicate check and append across processes, including simultaneous imports.
async function appendUnique(file: string, records: RunRecord[]) {
  await mkdir(dirname(file), {recursive: true});
  const lock = file + '.lock';
  for (let attempt = 0; ; attempt++) {
    try { await (await open(lock, 'wx')).close(); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt >= 200) throw new Error('실행 기록 잠금을 확인하세요. 다른 작업이 끝난 뒤 다시 시도하세요.');
      await delay(20);
    }
  }
  try {
    const text = await readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const ids = new Set<string>();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { ids.add(JSON.parse(line).id); }
      catch { throw new Error('기존 실행 기록을 읽을 수 없습니다.'); }
    }
    const lines = [];
    for (const record of records) {
      validateRun(record);
      if (ids.has(record.id)) continue;
      ids.add(record.id);
      lines.push(JSON.stringify(record));
    }
    if (lines.length) await appendFile(file, (text && !text.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n');
    return lines.length;
  } finally { await unlink(lock); }
}

export async function appendRun(file: string, record: RunRecord) {
  validateRun(record);
  return appendUnique(file, [structuredClone(record)]);
}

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
  for (const [dir, events] of tasks) {
    if (events.some(e => e.kind === 'direct' || e.kind === 'choice')) continue;
    const summary = parse(await source(root, join(root, dir, 'run', 'summary.json')) || '{}');
    const task = summary.task ?? events.find(e => count(e.task))?.task;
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
