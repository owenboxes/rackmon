// Unit tests for the Models screen: route, words parity, pure logic, safety invariants, and fake server routes.
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import type {CatalogModel, ModelRow, ModelsView} from '../shared/models.js';
import {ApiFailure, createClient} from '../frontend/core/client.js';
import {parseRoute, routeHash} from '../frontend/core/route.js';
import {
  canCustomDownload, downloadPercent, effectiveBytes, effectiveContext, effectiveTools, effectiveVision,
  failedMostCoding, filterAndSort, formatBytes, formatContext, formatCount, formatDurationLeft, formatLikes,
  formatReleaseShort, formatYearMonth, gpuSummary, isDownloaded, memoryBreakdown, needsPolling, ollamaState,
} from '../frontend/models/logic.js';
import {OLLAMA_DOWNLOAD_URL, words} from '../frontend/models/words.js';
import {startFakeApi, type Scenario} from './fakes/app-api.js';

const gib = (n: number) => Math.round(n * 1024 ** 3);
const info = (over: Partial<CatalogModel> = {}): CatalogModel => ({
  id: 'm:1', use: 'chat', maker: 'Maker', summary: {ko: '요약', en: 'Summary'}, vision: false,
  released: {date: '2026-08-19', basis: 'announced'}, parameters: {ko: '90억', en: '9B'},
  korean: null, tools: true, context: 131072, bytes: gib(4.5), license: {name: 'MIT', note: null},
  scores: [], downloads: {count: 480_200, readAt: '2027-01-01'}, likes: {count: 630, readAt: '2027-01-01'},
  huggingFace: 'm/1', sources: [], checkedAt: '2027-01-01', coding: null, ...over,
});
const row = (over: Partial<ModelRow> = {}): ModelRow => ({
  id: 'm:1', server: 'ollama', info: info(), installed: null, fit: 'good', needBytes: gib(6),
  usedBy: [], download: null, testing: false, testError: null, measured: null, ...over,
});

test('models route round-trips cleanly', () => {
  assert.equal(routeHash({view: 'models'}), '#models');
  assert.deepEqual(parseRoute('#models'), {view: 'models'});
  assert.deepEqual(parseRoute('#/models'), {view: 'models'});
});

test('Korean and English dictionaries have identical keys and official Ollama URL', () => {
  assert.deepEqual(Object.keys(words.en).sort(), Object.keys(words.ko).sort());
  assert.equal(OLLAMA_DOWNLOAD_URL, 'https://ollama.com/download');
});

test('column header labels and explanatory tooltips exist in both Korean and English', () => {
  const required = [
    'colModel', 'colUse', 'colInput', 'colReleased', 'colSize', 'colPopularity', 'colFit',
    'colDownloadsShort', 'colLikesShort',
    'colSizeTip', 'colPopularityTip', 'colFitTip',
  ] as const;
  for (const lang of ['ko', 'en'] as const) {
    const dict = words[lang] as Record<string, unknown>;
    for (const key of required) {
      assert.equal(typeof dict[key], 'string', `${lang}.${key} is a string`);
      assert.ok((dict[key] as string).trim().length > 0, `${lang}.${key} is non-empty`);
    }
  }
});

test('unfinished, stopped, or failed download NEVER counts as downloaded', () => {
  const installed = {bytes: gib(4), vision: false, tools: true, context: 32768};
  assert.equal(isDownloaded(row({installed: null, download: null})), false);
  assert.equal(isDownloaded(row({installed, download: null})), true);
  // Even if installed were somehow populated alongside a download state, download state wins.
  for (const state of ['running', 'stopped', 'failed'] as const) {
    const d = {state, done: gib(2), total: gib(4), secondsLeft: state === 'running' ? 10 : null, reason: state === 'failed' ? 'disk error' : null};
    assert.equal(isDownloaded(row({installed: null, download: d})), false, state);
    assert.equal(isDownloaded(row({installed, download: d})), false, `stale installed + ${state}`);
  }
});

test('server installed metadata wins over catalog info', () => {
  const m = row({
    info: info({vision: false, tools: false, bytes: gib(5), context: 131072}),
    installed: {bytes: gib(5.4), vision: true, tools: true, context: 32768},
  });
  assert.equal(effectiveVision(m), true);
  assert.equal(effectiveTools(m), true);
  assert.equal(effectiveBytes(m), gib(5.4));
  assert.equal(effectiveContext(m), 32768);

  const fallback = row({info: info({vision: true, tools: null, bytes: gib(5), context: 262144}), installed: null});
  assert.equal(effectiveVision(fallback), true);
  assert.equal(effectiveTools(fallback), null);
  assert.equal(effectiveBytes(fallback), gib(5));
  assert.equal(effectiveContext(fallback), 262144);

  const bare = row({info: null, installed: null});
  assert.equal(effectiveVision(bare), null);
  assert.equal(effectiveTools(bare), null);
  assert.equal(effectiveBytes(bare), null);
  assert.equal(effectiveContext(bare), null);
});

test('coding failure warning triggers only when model failed more than half of coding runs', () => {
  assert.equal(failedMostCoding(row({info: info({coding: {passed: 2, runs: 6}})})), true);
  assert.equal(failedMostCoding(row({info: info({coding: {passed: 0, runs: 4}})})), true);
  assert.equal(failedMostCoding(row({info: info({coding: {passed: 3, runs: 6}})})), false);
  assert.equal(failedMostCoding(row({info: info({coding: {passed: 6, runs: 6}})})), false);
  assert.equal(failedMostCoding(row({info: info({coding: null})})), false);
  assert.equal(failedMostCoding(row({info: null})), false);
});

test('polling is active ONLY while running a download or testing', () => {
  const view = (models: ModelRow[]): ModelsView => ({pc: {gpu: null, memory: gib(16), diskFree: gib(100)}, servers: [], recommended: [], models});
  assert.equal(needsPolling(undefined), false);
  assert.equal(needsPolling(view([row()])), false);
  assert.equal(needsPolling(view([row({download: {state: 'stopped', done: 10, total: 100, secondsLeft: null, reason: null}})])), false);
  assert.equal(needsPolling(view([row({download: {state: 'failed', done: 10, total: 100, secondsLeft: null, reason: 'err'}})])), false);
  assert.equal(needsPolling(view([row({download: {state: 'running', done: 10, total: 100, secondsLeft: 5, reason: null}})])), true);
  assert.equal(needsPolling(view([row({testing: true})])), true);
});

test('ollamaState reports ready, stopped, missing, or unknown accurately', () => {
  const view = (servers: ModelsView['servers']): ModelsView => ({pc: {gpu: null, memory: 0, diskFree: null}, servers, recommended: [], models: []});
  assert.equal(ollamaState(view([])), 'unknown');
  assert.equal(ollamaState(view([{id: 'ollama', state: 'ready', version: '0.12'}])), 'ready');
  assert.equal(ollamaState(view([{id: 'ollama', state: 'stopped', version: null}])), 'stopped');
  assert.equal(ollamaState(view([{id: 'ollama', state: 'missing', version: null}])), 'missing');
  assert.equal(ollamaState(view([{id: 'lmstudio', state: 'ready', version: '0.3'}])), 'missing');
});

test('filter and sort handle search, use, vision, fit order, downloads, likes (null last), newest, and custom names', () => {
  const list = [
    row({id: 'unknown:1b', fit: 'unknown', info: info({id: 'unknown:1b', use: 'chat', maker: 'X', vision: false, released: {date: '2025-01-01', basis: 'announced'}, downloads: {count: 0, readAt: '2027-01-01'}, likes: {count: 0, readAt: '2027-01-01'}})}),
    row({id: 'slow:20b', fit: 'slow', info: info({id: 'slow:20b', use: 'coding', maker: 'OpenAI', vision: false, released: {date: '2025-08-05', basis: 'announced'}, downloads: {count: 17_300_000, readAt: '2027-01-01'}, likes: {count: 5409, readAt: '2027-01-01'}})}),
    row({id: 'good:3b', fit: 'good', info: info({id: 'good:3b', use: 'summary', maker: 'IBM', vision: false, released: {date: '2026-08-25', basis: 'announced'}, downloads: {count: 480_200, readAt: '2027-01-01'}, likes: {count: 155, readAt: '2027-01-01'}})}),
    row({id: 'fair:9b', fit: 'fair', info: info({id: 'fair:9b', use: 'chat', maker: 'Alibaba (Qwen)', vision: true, released: {date: '2026-10-01', basis: 'registered'}, downloads: {count: 32_900_000, readAt: '2027-01-01'}, likes: {count: 21734, readAt: '2027-01-01'}})}),
    row({id: 'hard:120b', fit: 'hard', info: info({id: 'hard:120b', use: 'coding', maker: 'OpenAI', vision: false, released: {date: '2025-08-05', basis: 'announced'}, downloads: null, likes: null})}),
  ];
  assert.deepEqual(filterAndSort(list, {query: '', use: 'all', vision: false, sort: 'fit'}).map(m => m.id), ['good:3b', 'fair:9b', 'slow:20b', 'hard:120b', 'unknown:1b']);
  assert.deepEqual(filterAndSort(list, {query: '', use: 'all', vision: false, sort: 'downloads'}).map(m => m.id), ['fair:9b', 'slow:20b', 'good:3b', 'unknown:1b', 'hard:120b']);
  assert.deepEqual(filterAndSort(list, {query: '', use: 'all', vision: false, sort: 'likes'}).map(m => m.id), ['fair:9b', 'slow:20b', 'good:3b', 'unknown:1b', 'hard:120b']);
  assert.deepEqual(filterAndSort(list, {query: '', use: 'all', vision: false, sort: 'newest'}).map(m => m.id), ['fair:9b', 'good:3b', 'slow:20b', 'hard:120b', 'unknown:1b']);
  assert.deepEqual(filterAndSort(list, {query: '', use: 'coding', vision: false, sort: 'fit'}).map(m => m.id), ['slow:20b', 'hard:120b']);
  assert.deepEqual(filterAndSort(list, {query: '', use: 'all', vision: true, sort: 'fit'}).map(m => m.id), ['fair:9b']);
  assert.deepEqual(filterAndSort(list, {query: 'alibaba', use: 'all', vision: false, sort: 'fit'}).map(m => m.id), ['fair:9b']);
  assert.equal(canCustomDownload(list, '  '), null);
  assert.equal(canCustomDownload(list, 'fair:9b'), null);
  assert.equal(canCustomDownload(list, 'FAIR:9B'), null);
  assert.equal(canCustomDownload(list, 'llama3.2:3b'), 'llama3.2:3b');
});

test('memoryBreakdown covers fits entirely, split, does not fit, no card, and no data', () => {
  const pcWithGpu: ModelsView['pc'] = {gpu: {name: 'GPU', total: gib(8), free: gib(7.7)}, memory: gib(31), diskFree: gib(100)};
  const pcNoGpu: ModelsView['pc'] = {gpu: null, memory: gib(31), diskFree: gib(100)};

  // Fits entirely in graphics memory: normal memory rest is 0.
  const fitAll = memoryBreakdown({needBytes: gib(4), fit: 'good'}, pcWithGpu)!;
  assert.deepEqual([fitAll.total, fitAll.gpu?.used, fitAll.ramUsed, fitAll.hard], [gib(4), gib(4), 0, false]);

  // Split across GPU and normal memory (9GB total -> 7.7GB GPU + 1.3GB RAM).
  const split = memoryBreakdown({needBytes: gib(9), fit: 'fair'}, pcWithGpu)!;
  assert.equal(split.gpu?.used, gib(7.7));
  assert.equal(formatBytes(split.ramUsed, 'x'), '1.3GB');
  assert.equal(split.hard, false);

  // Does not fit (fit 'hard').
  const hard = memoryBreakdown({needBytes: gib(66.8), fit: 'hard'}, pcWithGpu)!;
  assert.equal(hard.hard, true);
  assert.equal(hard.gpu?.used, gib(7.7));
  assert.ok(hard.ramUsed > 0);

  // No graphics card read: gpu null, everything under normal memory.
  const noGpu = memoryBreakdown({needBytes: gib(7.4), fit: 'slow'}, pcNoGpu)!;
  assert.deepEqual([noGpu.gpu, noGpu.ramUsed, noGpu.ramTotal, noGpu.hard], [null, gib(7.4), gib(31), false]);

  // No data: needBytes null.
  assert.equal(memoryBreakdown({needBytes: null, fit: 'unknown'}, pcWithGpu), null);
});

test('gpuSummary formats shared memory (with and without cores), discrete GPU, Intel Mac, and CPU-only in ko/en', () => {
  const sharedWithCores: ModelsView['pc']['gpu'] = {name: 'Apple M4 Pro', total: gib(24), free: gib(24), shared: true, cores: 20};
  const sharedNoCores: ModelsView['pc']['gpu'] = {name: 'Apple M4', total: gib(24), free: gib(24), shared: true};
  const discrete: ModelsView['pc']['gpu'] = {name: 'RTX 5060 Laptop', total: gib(8), free: gib(6)};
  const intelMac: ModelsView['pc']['gpu'] = {name: 'Intel Iris Plus', total: 0, free: 0};

  assert.equal(gpuSummary(sharedWithCores, words.ko), 'Apple M4 Pro · GPU 20코어 · 메모리 공유');
  assert.equal(gpuSummary(sharedWithCores, words.en), 'Apple M4 Pro · 20-core GPU · Shared memory');
  assert.equal(gpuSummary(sharedNoCores, words.ko), 'Apple M4 · 메모리 공유');
  assert.equal(gpuSummary(sharedNoCores, words.en), 'Apple M4 · Shared memory');

  assert.equal(gpuSummary(discrete, words.ko), 'RTX 5060 Laptop · 8GB 중 6GB 비어 있음');
  assert.equal(gpuSummary(discrete, words.en), 'RTX 5060 Laptop · 6GB free of 8GB');
  assert.equal(gpuSummary(intelMac, words.ko), 'Intel Iris Plus');
  assert.equal(gpuSummary(intelMac, words.en), 'Intel Iris Plus');
  assert.equal(gpuSummary(null, words.ko), '알 수 없음');
  assert.equal(gpuSummary(null, words.en), 'Unknown');
});

test('memoryBreakdown does not split or double-count shared memory', () => {
  const pcShared: ModelsView['pc'] = {
    gpu: {name: 'Apple M4 Pro', total: gib(24), free: gib(24), shared: true, cores: 20},
    memory: gib(36),
    diskFree: gib(200),
  };

  const fitsShared = memoryBreakdown({needBytes: gib(7.4), fit: 'good'}, pcShared)!;
  assert.equal(fitsShared.shared, true);
  assert.equal(fitsShared.total, gib(7.4));
  assert.equal(fitsShared.gpu?.used, gib(7.4));
  assert.equal(fitsShared.gpu?.free, gib(24));
  assert.equal(fitsShared.ramUsed, 0);
  assert.equal(fitsShared.ramTotal, gib(36));
  assert.equal(fitsShared.hard, false);

  // Even when needBytes exceeds the GPU limit, shared memory is never split into separate RAM.
  const hardShared = memoryBreakdown({needBytes: gib(30), fit: 'hard'}, pcShared)!;
  assert.equal(hardShared.shared, true);
  assert.equal(hardShared.total, gib(30));
  assert.equal(hardShared.gpu?.used, gib(30));
  assert.equal(hardShared.ramUsed, 0);
  assert.equal(hardShared.ramTotal, gib(36));
  assert.equal(hardShared.hard, true);

  // Non-shared GPUs and CPU-only keep shared: false.
  const discrete = memoryBreakdown({needBytes: gib(9), fit: 'fair'}, {gpu: {name: 'GPU', total: gib(8), free: gib(7.7)}, memory: gib(31), diskFree: gib(100)})!;
  assert.equal(discrete.shared, false);
  const cpuOnly = memoryBreakdown({needBytes: gib(7.4), fit: 'slow'}, {gpu: null, memory: gib(16), diskFree: gib(100)})!;
  assert.equal(cpuOnly.shared, false);
});

test('formatting helpers format bytes, counts, dates, context, durations, and percentages', () => {
  assert.equal(formatBytes(0, '자료 없음'), '0GB');
  assert.equal(formatBytes(gib(2.2), '자료 없음'), '2.2GB');
  assert.equal(formatBytes(gib(8), '자료 없음'), '8GB');
  assert.equal(formatBytes(512 * 1024 ** 2, '자료 없음'), '512MB');
  assert.equal(formatBytes(null, '자료 없음'), '자료 없음');
  assert.equal(formatCount(480_200, 'ko'), '48만');
  assert.equal(formatCount(32_900_000, 'ko'), '3,290만');
  assert.equal(formatCount(150_000_000, 'ko'), '1.5억');
  assert.equal(formatCount(630, 'ko'), '630');
  assert.equal(formatCount(480_200, 'en'), '480K');
  assert.equal(formatCount(32_900_000, 'en'), '32.9M');
  assert.equal(formatLikes(630, 'ko'), '630');
  assert.equal(formatLikes(2647, 'ko'), '2,647');
  assert.equal(formatLikes(21734, 'ko'), '2.2만');
  assert.equal(formatLikes(21734, 'en'), '21.7K');
  assert.equal(formatYearMonth('2026-08-19'), '2026.08');
  assert.equal(formatYearMonth('2026-02'), '2026.02');
  assert.equal(formatReleaseShort({date: '2026-08-19', basis: 'announced'}, 'ko'), '2026.08 출시');
  assert.equal(formatReleaseShort({date: '2026-08-19', basis: 'announced'}, 'en'), 'Released Aug 2026');
  assert.equal(formatReleaseShort({date: '2026-10-23', basis: 'registered'}, 'ko'), '2026.10 등록');
  assert.equal(formatReleaseShort({date: '2026-10-23', basis: 'registered'}, 'en'), 'Listed Oct 2026');
  assert.equal(formatContext(131072), '128K');
  assert.equal(formatContext(262144), '256K');
  assert.equal(formatContext(32768), '32K');
  assert.equal(formatDurationLeft(45, 'ko'), '45초 남음');
  assert.equal(formatDurationLeft(130, 'ko'), '2분 10초 남음');
  assert.equal(formatDurationLeft(3700, 'en'), '1h 2m left');
  assert.equal(formatDurationLeft(null, 'ko'), null);
  assert.equal(downloadPercent({state: 'running', done: 999, total: 1000, secondsLeft: 1, reason: null}), 99);
  assert.equal(downloadPercent({state: 'running', done: 50, total: null, secondsLeft: null, reason: null}), null);
});

async function fake(t: TestContext, scenario: Scenario) {
  const server = await startFakeApi({scenario, replyMs: 40});
  t.after(() => server.close());
  return {server, api: createClient({base: server.url, headers: {origin: server.url}})};
}

test('fake server model routes support download, stop, resume, test, cloud refusal, and 409 IN_USE delete', async t => {
  const {api} = await fake(t, 'working');
  const first = await api.call('GET /api/models');
  assert.equal(first.servers.find(s => s.id === 'ollama')?.state, 'ready');
  assert.ok(first.models.some(m => m.server === 'lmstudio'));

  // Cloud models are refused.
  const cloudErr = await api.call('POST /api/models/download', {request: {model: 'qwen3:cloud'}}).then(() => assert.fail(), e => e as ApiFailure);
  assert.equal(cloudErr.code, 'INVALID');

  // Download, stop, continue until complete.
  await api.call('POST /api/models/download', {request: {model: 'qwen3.5:9b'}});
  let rowNow = (await api.call('GET /api/models')).models.find(m => m.id === 'qwen3.5:9b')!;
  assert.equal(rowNow.download?.state, 'running');
  await api.call('POST /api/models/download/stop', {request: {model: 'qwen3.5:9b'}});
  rowNow = (await api.call('GET /api/models')).models.find(m => m.id === 'qwen3.5:9b')!;
  assert.equal(rowNow.download?.state, 'stopped');
  assert.equal(isDownloaded(rowNow), false);
  await api.call('POST /api/models/download', {request: {model: 'qwen3.5:9b'}});
  for (let i = 0; i < 40; i++) {
    rowNow = (await api.call('GET /api/models')).models.find(m => m.id === 'qwen3.5:9b')!;
    if (isDownloaded(rowNow)) break;
    await delay(30);
  }
  assert.equal(isDownloaded(rowNow), true);

  // Test installed model.
  await api.call('POST /api/models/test', {request: {model: 'qwen3.5:9b'}});
  for (let i = 0; i < 40; i++) {
    rowNow = (await api.call('GET /api/models')).models.find(m => m.id === 'qwen3.5:9b')!;
    if (!rowNow.testing && rowNow.measured) break;
    await delay(30);
  }
  assert.ok(rowNow.measured && rowNow.measured.tokensPerSecond > 0);

  // Delete model in use: 409 IN_USE until confirmed: true.
  const inUse = await api.call('POST /api/models/delete', {request: {model: 'ornith-1.5:9b'}}).then(() => assert.fail(), e => e as ApiFailure);
  assert.deepEqual([inUse.status, inUse.code], [409, 'IN_USE']);
  await api.call('POST /api/models/delete', {request: {model: 'ornith-1.5:9b', confirmed: true}});
  assert.equal((await api.call('GET /api/models')).models.find(m => m.id === 'ornith-1.5:9b')!.installed, null);
});
