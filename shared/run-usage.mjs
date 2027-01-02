import {readFileSync} from 'node:fs';
import {appendFile, mkdir, open, readFile, unlink} from 'node:fs/promises';
import {dirname} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {AGENTS, EFFORTS, validateModelId} from './model-settings.mjs';

const prices = JSON.parse(readFileSync(new URL('../config/prices.json', import.meta.url), 'utf8'));
export const row = (v) => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
export const positive = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
export const count = (v) => positive(v) && Number.isSafeInteger(v);
export const timestamp = (v) => typeof v === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v));
const ref = (kind, value) => typeof value === 'string' && value.startsWith(kind + ':') &&
  /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value.slice(kind.length + 1));
export const tags = Object.freeze(['spec-gap', 'selector-regression', 'outside-owns', 'test-fail', 'review-defect', 'qa-fail',
  'timeout', 'permission', 'flaky-check', 'agent-error', 'env']);
export const emptyUsage = () => ({input: null, cached: null, cacheWrite: null, cacheWrite1h: null, output: null});
export const unknownCost = Object.freeze({usd: null, usdSource: 'unknown'});

export function validateRun(value) {
  const r = row(value);
  const checks = {
    id: ref('run', r.id), task: ref('task', r.task), tenant: ref('tenant', r.tenant),
    team: ref('team', r.team), performedBy: ref('role', r.performedBy),
    agent: AGENTS.some(a => a === r.agent), effort: EFFORTS.some(e => e === r.effort),
    model: typeof r.model === 'string' && validateModelId(r.agent === 'opencode' ? 'opencode' : 'claude', r.model).ok,
    step: ['implementation', 'check', 'review'].some(s => s === r.step),
    startedAt: timestamp(r.startedAt), seconds: positive(r.seconds), toolCalls: count(r.toolCalls),
    input: count(r.input), cached: count(r.cached), cacheWrite: count(r.cacheWrite), cacheWrite1h: count(r.cacheWrite1h), output: count(r.output),
    usd: positive(r.usd), usdSource: ['cli', 'price-table', 'unknown', 'local'].some(s => s === r.usdSource),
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
  const minimum = priceUsage(r.model, r, r.startedAt);
  const upperUsage = r.agent === 'claude' && r.cacheWrite1h === null
    ? {...r, cacheWrite1h: r.cacheWrite} : r;
  const maximum = priceUsage(r.model, upperUsage, r.startedAt, true);
  if ((r.usd === null) !== (r.usdSource === 'unknown') ||
      (['stopped', 'fail'].includes(r.result) && r.usd === 0 && r.usdSource !== 'local' && totalTokens(r) !== 0) ||
      (r.usdSource === 'local' && (r.agent !== 'opencode' || !validateModelId('opencode', r.model).ok || r.usd !== 0)) ||
      (r.agent === 'copilot' && (r.usd !== null || r.usdSource !== 'unknown')) ||
      (count(r.cacheWrite1h) && (r.cacheWrite1h > (count(r.cacheWrite) ? r.cacheWrite : 0) || (r.agent !== 'claude' && r.cacheWrite1h !== 0))) ||
      (r.usdSource === 'price-table' && (!positive(r.usd) || minimum.usd === null || maximum.usd === null ||
        r.usd < minimum.usd - 1e-12 || r.usd > maximum.usd + 1e-12)) ||
      (r.quality === 'complete' && (r.result === 'stopped' || r.result === 'unknown')) ||
      (r.firstPass === true && (r.result !== 'pass' || r.rework))) throw new Error('실행 결과와 비용 또는 품질 표시를 확인하세요.');
}

function claudeMessages(records) {
  const messages = new Map();
  for (const entry of records) {
    const msg = row(entry.message ?? entry);
    if (msg.model === '<synthetic>') continue;
    if (typeof msg.id !== 'string' || !msg.id) return [];
    messages.set(msg.id, msg);
  }
  return [...messages.values()];
}

// Claude messages contain per-call usage. The other CLIs report cumulative session snapshots.
export function normalizeUsage(agent, records, previous) {
  if (!records.length) return emptyUsage();
  if (agent === 'claude') {
    const messages = claudeMessages(records).map(msg => {
      const u = row(msg.usage), split = row(u.cache_creation);
      const short = split.ephemeral_5m_input_tokens, long = split.ephemeral_1h_input_tokens;
      const writes = u.cache_creation_input_tokens;
      const oneHour = count(writes) && count(long) && long <= writes && (short === undefined || short === writes - long)
        ? long : count(writes) && count(short) && short <= writes && long === undefined ? writes - short : writes === 0 ? 0 : null;
      return {...u, oneHour};
    });
    const sum = (field) => {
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
  const delta = (field) => {
    const end = last[field], start = previous ? previous[field] : 0;
    return count(end) && count(start) && end >= start ? end - start : null;
  };
  const output = delta('output_tokens'), input = delta('input_tokens');
  if (agent === 'antigravity') return {input, cached: delta('cache_read_tokens'), cacheWrite: 0, cacheWrite1h: 0, output};
  const cached = delta('cached_input_tokens'), cacheWrite = delta('cache_write_input_tokens');
  const fresh = input !== null && cached !== null && cacheWrite !== null ? input - cached - cacheWrite : null;
  return {input: count(fresh) ? fresh : null, cached, cacheWrite, cacheWrite1h: 0, output};
}

// One-hour writes are already included in cacheWrite.
export function totalTokens({input, cached, cacheWrite, output}) {
  if (![input, cached, cacheWrite, output].every(count)) return null;
  const total = input + cached + cacheWrite + output;
  return count(total) ? total : null;
}

// Only a single request can establish a long-prompt tier. Aggregates give a lower bound.
export function priceUsage(model, usage, startedAt = usage.startedAt ?? null, singleCall = false) {
  const key = model?.startsWith('gemini-') ? model.replace(/-(low|medium|high|xhigh)$/, '') : model;
  const {input, cached, cacheWrite, cacheWrite1h, output} = usage;
  if (!key || !Object.hasOwn(prices.models, key) || !count(input) || !count(cached) ||
      !count(cacheWrite) || !count(output)) return {...unknownCost};
  const p = prices.models[key];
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
  return {usd: amount / prices.perTokens, usdSource: 'price-table', ...(partial ? {quality: 'partial'} : {})};
}

// Input must be individual Claude messages or one cumulative snapshot per completed call.
export function priceCalls(agent, model, records, startedAt, previous) {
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
  return {usd: Number(usd.toFixed(12)), usdSource: 'price-table', ...(partial ? {quality: 'partial'} : {})};
}

// Serialize the duplicate check and append across processes, including simultaneous imports.
export async function appendUnique(file, records) {
  await mkdir(dirname(file), {recursive: true});
  const lock = file + '.lock';
  for (let attempt = 0; ; attempt++) {
    try { await (await open(lock, 'wx')).close(); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt >= 200) throw new Error('실행 기록 잠금을 확인하세요. 다른 작업이 끝난 뒤 다시 시도하세요.');
      await delay(20);
    }
  }
  try {
    const text = await readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const ids = new Set();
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

export async function appendRun(file, record) {
  validateRun(record);
  return appendUnique(file, [structuredClone(record)]);
}
