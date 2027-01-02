// Local open models through Ollama (and LM Studio, read only): what is installed, what fits, download, delete, test
// (docs/specs/more-agents.md 2.2, 2.3). Nothing here installs or starts a server: setup.ts does, and only when the user
// asks for it (docs/specs/setup.md). Only 127.0.0.1 is talked to for the models.
import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, readFile, rename, statfs, writeFile} from 'node:fs/promises';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {freemem, homedir, totalmem} from 'node:os';
import {dirname, join} from 'node:path';
import {MODEL_CATALOG} from '../shared/model-catalog.js';
import type {DownloadView, Fit, Measured, ModelRow, ModelsView, ModelUse} from '../shared/models.js';
import type {ErrorCode} from '../shared/app-api.js';
import {tokenEquals} from './token-compare.js';
import {parseVmStat, searchFolders} from './platform.js';

export const OLLAMA = 'http://127.0.0.1:11434', LMSTUDIO = 'http://127.0.0.1:1234', HUGGING_FACE = 'https://huggingface.co';
const CONTEXT = 32768;
/** Beside the file itself: memory of a 32K context, and a reserve. */
const CONTEXT_BYTES = 2e9, RESERVE = 5e8;
/** Loaded size at 32K measured by us (FEASIBILITY E-35). Better than the estimate, worse than a test on this PC. */
const LOADED: Record<string, number> = {'granite4.2:3b': 5e9, 'ornith-1.5:9b': 7.4e9};
/** Normal memory left for the system, and disk left after a download. */
const SYSTEM_MEMORY = 4e9, DISK_RESERVE = 3e9;

export class ModelError extends Error {constructor(readonly status: number, readonly code: ErrorCode, message: string) {super(message);}}
export type Gpu = NonNullable<ModelsView['pc']['gpu']>;
type Command = (file: string, args: string[]) => Promise<string>;
const command: Command = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, {timeout: 5000, windowsHide: true}, (error, out) => error ? reject(error) : resolve(String(out)));
});
async function readMacGpu(run: Command): Promise<Gpu | null> {
  try {
    const [chip, memory, displays] = await Promise.all([run('/usr/sbin/sysctl', ['-n', 'machdep.cpu.brand_string']),
      run('/usr/sbin/sysctl', ['-n', 'hw.memsize']), run('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'])]);
    const display = JSON.parse(displays).SPDisplaysDataType?.[0];
    if (!/^Apple\b/i.test(chip.trim())) return typeof display?.sppci_model === 'string'
      ? {name: display.sppci_model, total: 0, free: 0} : null;
    const bytes = Number(memory);
    if (!Number.isFinite(bytes) || bytes <= 0) return null;
    const wired = Number(await run('/usr/sbin/sysctl', ['-n', 'iogpu.wired_limit_mb']).catch(() => '0'));
    const total = Number.isFinite(wired) && wired > 0 ? wired * 1048576 : bytes * (bytes <= 36 * 1073741824 ? 2 / 3 : 3 / 4);
    const cores = Number(display?.sppci_cores);
    return {name: chip.trim(), total, free: total, shared: true, ...(Number.isInteger(cores) && cores > 0 ? {cores} : {})};
  } catch {return null;}
}

// ---- Names
const NAME = /^(?:(?:hf\.co|huggingface\.co)\/[a-z0-9][\w.-]*\/|[a-z0-9][\w-]*\/)?[a-z0-9][\w.-]*(?::[a-z0-9][\w.-]*)?$/i;
const canonical = (name: string) => name.slice(name.lastIndexOf('/') + 1).includes(':') ? name : name + ':latest';
const keyOf = (name: string) => canonical(name).toLowerCase();
/** Cloud models run on someone else's computer: they would send the user's text outside. */
const cloud = (name: string) => {const [base, tag] = keyOf(name).split(/:(?=[^/]*$)/) as [string, string]; return tag === 'cloud' || tag.endsWith('-cloud') || base.endsWith('-cloud');};
/** Our 32K copies: aw32k-<base>-<hash>:<digest of the base>. */
const derived = (name: string) => keyOf(name).startsWith('aw32k-');
const prefixOf = (name: string) => `aw32k-${keyOf(name).replace(/[^a-z0-9._-]+/g, '-').slice(0, 50)}-${createHash('sha256').update(keyOf(name)).digest('hex').slice(0, 8)}:`;

function checked(value: unknown): string {
  if (typeof value !== 'string' || value.length > 200 || value.includes('..') || !NAME.test(value)) throw new ModelError(400, 'INVALID', '모델 이름을 확인하세요.');
  if (cloud(value)) throw new ModelError(400, 'INVALID', '클라우드 모델은 내용이 컴퓨터 밖으로 나가므로 쓸 수 없습니다.');
  if (derived(value)) throw new ModelError(400, 'INVALID', '앱이 내부에서 쓰는 이름입니다.');
  // Ollama lists its own library without the prefix.
  return canonical(value.replace(/^library\//i, ''));
}

// ---- The local server
type Tag = {name: string; size: number; digest: string; remote_model?: string; remote_host?: string};
type Loaded = {name: string; size?: number; size_vram?: number; context_length?: number};
type Shown = {capabilities: string[]; context: number | null; numCtx: number | null; remote: boolean};
type Call = {body?: unknown; method?: string; timeout?: number; signal?: AbortSignal};
class Refused extends Error {constructor(readonly status: number, message: string) {super(message);}}
const noServer = () => new ModelError(409, 'NO_SERVER', 'Ollama에 연결할 수 없습니다. Ollama를 켜고 다시 시도하세요.');

async function call(base: string, path: string, {body, method, timeout = 5000, signal}: Call = {}): Promise<any> {
  const limit = AbortSignal.timeout(timeout);
  const response = await fetch(base + path, {method: method ?? (body === undefined ? 'GET' : 'POST'), redirect: 'error',
    signal: signal ? AbortSignal.any([signal, limit]) : limit, ...(body === undefined ? {} : {body: JSON.stringify(body)})});
  const text = await response.text();
  if (!response.ok) throw new Refused(response.status, text.slice(0, 300));
  return text ? JSON.parse(text) : {};
}
const tagsOf = async (base: string): Promise<Tag[]> => {
  try {return ((await call(base, '/api/tags')).models ?? []).filter((m: Tag) => typeof m?.name === 'string');}
  catch {throw noServer();}
};
const loadedOf = async (base: string): Promise<Loaded[]> => (await call(base, '/api/ps', {timeout: 3000})).models ?? [];
const remoteTag = (tag: Tag) => !!(tag.remote_model || tag.remote_host);
async function show(base: string, model: string): Promise<Shown> {
  const value = await call(base, '/api/show', {body: {model}, timeout: 10_000});
  const context = Object.entries(value.model_info ?? {}).find(([k]) => k.endsWith('.context_length'))?.[1];
  const numCtx = /^num_ctx\s+(\d+)/m.exec(value.parameters ?? '')?.[1];
  return {capabilities: value.capabilities ?? [], context: typeof context === 'number' ? context : null,
    numCtx: numCtx ? Number(numCtx) : null, remote: !!(value.remote_model || value.remote_host)};
}
/** The loaded size at 32K: measured on this PC, else by us, else estimated. */
const loadSize = (key: string, bytes: number, measured?: number | null) => measured || (LOADED[key] ?? bytes + CONTEXT_BYTES);
/** macOS reports only untouched pages as free, so there vm_stat is read; unread is null and nothing is refused. */
const freeNow = (platform: NodeJS.Platform): number | Promise<number | null> => platform !== 'darwin' ? freemem() : new Promise(done => {
  execFile('/usr/bin/vm_stat', [], {timeout: 3000, env: {LC_ALL: 'C'}}, (error, out) => done(error ? null : parseVmStat(String(out))));
});
type Room = {gpu?: () => Promise<Gpu | null>; freeMemory?: () => number | null | Promise<number | null>; platform?: NodeJS.Platform};
/** The rating is by all of the memory, so that it stays put. A load is by what is free now; a loaded model gives its memory back. */
async function requireRoom(size: number, loaded: Loaded[], {gpu = readGpu, platform = process.platform, freeMemory = () => freeNow(platform)}: Room) {
  const free = await freeMemory();
  if (free === null) return;
  // On macOS graphics memory is the memory of the PC, so a loaded model gives its whole size back there.
  const shared = platform === 'darwin', card = shared ? null : await gpu();
  const held = loaded.reduce((sum, m) => sum + (m.size_vram ?? 0), 0), heldBeside = loaded.reduce((sum, m) => sum + Math.max(0, (m.size ?? 0) - (shared ? 0 : m.size_vram ?? 0)), 0);
  const short = size - (card ? Math.min(card.total, card.free + held) : 0) - free - heldBeside;
  if (short > 0) throw new ModelError(409, 'NO_SPACE', `메모리가 약 ${(Math.ceil(short / 1e8) / 10).toFixed(1)}GB 부족합니다. 다른 프로그램을 닫고 다시 시도하세요.`);
}
const remoteRefused = () => new ModelError(400, 'INVALID', '외부 서버에서 도는 모델은 쓸 수 없습니다.');

const preparing = new Map<string, Promise<{name: string; context: number}>>();
/** Makes (once) and loads a name with a 32K context from a downloaded model, without downloading again.
 * context is what the server reports for the loaded model. */
export function prepareModel(model: string, {ollama = OLLAMA, signal, measured, ...room}:
  Room & {ollama?: string; signal?: AbortSignal; measured?: {digest: string; size: number | null}} = {}) {
  const make = async () => {
    const name = checked(model), tags = await tagsOf(ollama);
    const base = tags.find(tag => keyOf(tag.name) === keyOf(name));
    if (!base) throw new ModelError(404, 'NOT_FOUND', '내려받지 않은 모델입니다.');
    if (remoteTag(base)) throw remoteRefused();
    const info = await show(ollama, base.name);
    if (info.remote) throw remoteRefused();
    const prefix = prefixOf(base.name), made = prefix + base.digest.replace(/^sha256:/, '').slice(0, 12);
    const loaded = await loadedOf(ollama);
    if (!loaded.some(m => keyOf(m.name) === made)) {
      await requireRoom(loadSize(keyOf(base.name), base.size, measured?.digest === base.digest ? measured.size : null), loaded, room);
    }
    if (!tags.some(tag => keyOf(tag.name) === made)) {
      await call(ollama, '/api/create', {body: {model: made, from: base.name, stream: false,
        parameters: {num_ctx: Math.min(CONTEXT, info.context ?? CONTEXT)}}, timeout: 120_000, signal});
    }
    // An empty request loads the model, so that the length below is the real one and not only the setting.
    await call(ollama, '/api/generate', {body: {model: made, stream: false}, timeout: 300_000, signal});
    const context = (await loadedOf(ollama)).find(m => keyOf(m.name) === made)?.context_length ?? (await show(ollama, made)).numCtx;
    if (!context) throw new ModelError(409, 'NO_SERVER', '모델의 실제 길이를 읽지 못했습니다.');
    // Copies of an older download of the same model.
    for (const tag of tags) if (keyOf(tag.name).startsWith(prefix) && keyOf(tag.name) !== made) {
      await call(ollama, '/api/delete', {method: 'DELETE', body: {model: tag.name}}).catch(() => {});
    }
    return {name: made, context};
  };
  const id = ollama + ' ' + keyOf(String(model));
  let running = preparing.get(id);
  // Server errors are English and may hold paths; only our own sentences go on.
  if (!running) preparing.set(id, running = make().catch(error => {
    throw error instanceof ModelError ? error : new ModelError(409, 'NO_SERVER', '모델을 준비하지 못했습니다. Ollama와 남은 메모리를 확인하고 다시 시도하세요.');
  }).finally(() => preparing.delete(id)));
  return running;
}

// ---- This PC
const found = (paths: (string | undefined)[]) => paths.some(path => path !== undefined && existsSync(path));
function installedServer(id: 'ollama' | 'lmstudio') {
  const local = process.env.LOCALAPPDATA, under = (...parts: string[]) => local ? join(local, 'Programs', ...parts) : undefined;
  const apps = (name: string) => ['/Applications/' + name, join(homedir(), 'Applications', name)];
  if (id === 'lmstudio') return found([under('LM Studio', 'LM Studio.exe'), under('lm-studio', 'LM Studio.exe'), ...apps('LM Studio.app'), join(homedir(), '.lmstudio')]);
  const file = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  return found([under('Ollama', 'ollama.exe'), ...apps('Ollama.app'), ...searchFolders().map(dir => join(dir, file))]);
}
const readGpu = () => new Promise<Gpu | null>(done => {
  execFile('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'], {timeout: 5000, windowsHide: true}, (error, out) => {
    const cards = error ? [] : out.split('\n').flatMap(line => {
      const [name, total, free] = line.split(',').map(part => part.trim());
      return name && Number(total) > 0 && Number(free) >= 0 ? [{name, total: Number(total) * 1048576, free: Number(free) * 1048576}] : [];
    });
    done(cards.sort((a, b) => b.free - a.free)[0] ?? null);
  });
});
async function freeDisk(): Promise<number | null> {
  let dir = process.env.OLLAMA_MODELS || join(homedir(), '.ollama', 'models');
  for (;;) {
    try {const s = await statfs(dir); return s.bavail * s.bsize;}
    catch {if (dirname(dir) === dir) return null; dir = dirname(dir);}
  }
}

// ---- Fit and recommendations
export function fitOf(need: number | null, gpu: {free: number; shared?: true} | null, memory: number): Fit {
  if (need === null) return 'unknown';
  const spare = Math.max(0, memory - SYSTEM_MEMORY);
  if (!gpu) return need <= spare ? 'slow' : 'hard';
  if (need <= gpu.free) return 'good';
  if (gpu.shared) return 'hard';
  if (need > gpu.free + spare) return 'hard';
  return need <= gpu.free * 1.5 ? 'fair' : 'slow';
}
const RANK: Record<Fit, number> = {good: 0, fair: 1, slow: 2, hard: 3, unknown: 4};
export function recommend(rows: ModelRow[], hasGpu: boolean): ModelsView['recommended'] {
  return (['chat', 'summary', 'coding'] as ModelUse[]).map(use => {
    const passRate = (row: ModelRow) => use === 'coding' && row.info!.coding ? row.info!.coding.passed / row.info!.coding.runs : 0;
    const best = rows.filter(row => row.server === 'ollama' && row.info?.use === use && row.fit !== 'hard' && row.fit !== 'unknown'
      && !(use === 'coding' && (row.info.coding && row.info.coding.passed * 2 < row.info.coding.runs || row.installed && !row.installed.tools)))
      .sort((a, b) => RANK[a.fit] - RANK[b.fit] || passRate(b) - passRate(a))[0];
    if (!best) return {use, model: null, why: {ko: '이 컴퓨터에 맞는 모델이 없습니다.', en: 'No listed model fits this computer.'}};
    const fit = best.fit === 'good' ? {ko: '그래픽 메모리에 모두 들어갑니다', en: 'fits entirely in graphics memory'}
      : best.fit === 'fair' ? {ko: '일부만 일반 메모리를 씁니다', en: 'uses only a little normal memory'}
      : hasGpu ? {ko: '많은 부분이 일반 메모리에 올라가 느립니다', en: 'is slow because much of it uses normal memory'}
      : {ko: '그래픽 카드가 없어 느립니다', en: 'is slow without a graphics card'};
    const test = use === 'coding' ? best.info!.coding : null;
    return {use, model: best.id, why: test
      ? {ko: `우리 코딩 시험 ${test.runs}번 중 ${test.passed}번을 통과했고, ${fit.ko}.`, en: `Passed ${test.passed} of ${test.runs} of our coding runs and ${fit.en}.`}
      : {ko: fit.ko + '.', en: 'It ' + fit.en + '.'}};
  });
}

// ---- The test
const tool = (name: string, props: string[]) => ({type: 'function', function: {name, description: name.replace('_', ' '),
  parameters: {type: 'object', properties: Object.fromEntries(props.map(p => [p, {type: 'string'}])), required: props}}});
const TOOLS = [tool('read_file', ['path']), tool('write_file', ['path', 'content']), tool('run_test', ['name'])];
const CASES: [question: string, want: string | null, ok: (args: any) => boolean][] = [
  ['src/app.ts 파일을 읽어줘', 'read_file', a => a.path === 'src/app.ts'],
  ['note.txt에 beta 라고만 써줘', 'write_file', a => a.path === 'note.txt' && String(a.content).trim() === 'beta'],
  ['login 테스트를 실행해줘', 'run_test', a => /login/i.test(String(a.name))],
  ['Read README.md', 'read_file', a => a.path === 'README.md'],
  ['1 더하기 1은? 도구 없이 답해', null, () => true],
];

// ---- The service
export interface LocalModelOptions {
  /** A folder of the app's own for the records below. */
  data: string;
  /** The org.json of every project, with the project's name. */
  organisations?: () => {project: string; file: string}[];
  /** How many tasks run now. */
  busy?: () => number;
  // Replaced in tests only.
  ollama?: string; lmstudio?: string; huggingFace?: string | null;
  gpu?: () => Promise<Gpu | null>; memory?: () => number; freeMemory?: () => number | null; diskFree?: () => Promise<number | null>;
  installed?: (server: 'ollama' | 'lmstudio') => boolean;
  platform?: NodeJS.Platform;
  command?: Command;
}
type Saved = {name: string; state: DownloadView['state']; done: number; total: number | null; reason: string | null};
type State = {downloads: Record<string, Saved>; measured: Record<string, {digest: string; size: number | null; view: Measured}>};
type Likes = {checkedAt: number; likes: Record<string, {count: number; readAt: string}>};
type Active = {key: string; record: Saved; secondsLeft: number | null; abort: AbortController; done: Promise<void>};

const short = <T>(ms: number, read: () => Promise<T>) => {
  let at = 0, value: Promise<T> | undefined;
  return () => {if (!value || Date.now() - at > ms) {at = Date.now(); value = read();} return value;};
};
const reasonOf = (error: string) => /not exist|not found|invalid model/i.test(error) ? '그런 이름의 모델이 없습니다. 이름을 확인하세요.'
  : /no space|disk full|not enough space/i.test(error) ? '디스크 자리가 부족합니다.'
  : /newer version|412/i.test(error) ? 'Ollama를 업데이트해야 받을 수 있는 모델입니다.'
  : '내려받지 못했습니다. 인터넷 연결과 Ollama를 확인하고 다시 시도하세요.';
const listed = (key: string) => MODEL_CATALOG.find(m => keyOf(m.id) === key);

export function createLocalModels(options: LocalModelOptions) {
  const {data, ollama = OLLAMA, lmstudio = LMSTUDIO, memory = totalmem, organisations = () => [], busy = () => 0,
    installed = installedServer, huggingFace = HUGGING_FACE} = options;
  const room: Room = {gpu: options.gpu, freeMemory: options.freeMemory, platform: options.platform};
  const gpu = short(3000, options.gpu ?? (() => (options.platform ?? process.platform) === 'darwin' ? readMacGpu(options.command ?? command) : readGpu())), disk = options.diskFree ?? freeDisk;
  const stateFile = join(data, 'state.json'), likesFile = join(data, 'likes.json');
  const closing = new AbortController(), deleting = new Set<string>(), testErrors = new Map<string, string>();
  const shows = new Map<string, Shown>();
  let active: Active | undefined, testing: {key: string; done: Promise<void>} | undefined, closed: Promise<void> | undefined;
  let refreshing: Promise<void> | undefined, writes = Promise.resolve();

  const readJson = async <T>(file: string, fallback: T): Promise<T> => {
    try {return {...fallback, ...JSON.parse(await readFile(file, 'utf8'))};} catch {return fallback;}
  };
  const writeJson = (file: string, value: unknown) => writes = writes.then(async () => {
    await mkdir(data, {recursive: true, mode: 0o700});
    const temp = file + '.' + randomUUID() + '.tmp';
    await writeFile(temp, JSON.stringify(value), {mode: 0o600, flush: true});
    await rename(temp, file);
  }).catch(() => {});
  let loading: Promise<State> | undefined;
  const state = () => loading ??= readJson<State>(stateFile, {downloads: {}, measured: {}}).then(saved => {
    // The pull ends with the connection that asked for it, so a download still marked running has stopped.
    for (const record of Object.values(saved.downloads)) if (record.state === 'running') record.state = 'stopped';
    return saved;
  });
  const keep = async () => writeJson(stateFile, await state());

  // ---- Reading
  async function described(tag: Tag) {
    let value = shows.get(tag.digest + tag.name);
    if (!value) {
      try {shows.set(tag.digest + tag.name, value = await show(ollama, tag.name));} catch {}
    }
    return value;
  }
  /** Downloaded models of this PC: our copies, cloud and remote ones are left out. */
  async function local(tags: Tag[]) {
    const rows = await Promise.all(tags.filter(t => !derived(t.name) && !cloud(t.name) && !remoteTag(t))
      .map(async tag => ({tag, info: await described(tag)})));
    return rows.filter(row => !row.info?.remote);
  }
  async function ollamaServer() {
    try {
      const {version} = await call(ollama, '/api/version', {timeout: 2000});
      const [tags, loaded] = await Promise.all([tagsOf(ollama), loadedOf(ollama).catch(() => [] as Loaded[])]);
      return {state: 'ready' as const, version: typeof version === 'string' ? version : null, models: await local(tags), loaded};
    } catch {return {state: installed('ollama') ? 'stopped' as const : 'missing' as const, version: null, models: [], loaded: [] as Loaded[]};}
  }
  async function lmServer() {
    try {
      const {models} = await call(lmstudio, '/api/v1/models', {timeout: 2000});
      if (!Array.isArray(models)) throw Error();
      return {state: 'ready' as const, models: models.filter(m => m?.type === 'llm' && typeof m.key === 'string' && !cloud(m.key))};
    } catch {return {state: installed('lmstudio') ? 'stopped' as const : 'missing' as const, models: []};}
  }
  /** unread: some organisation could not be read, so nobody knows whether it uses a model. */
  const organisationRoles = async () => {
    const roles: {model: string; project: string; team: string}[] = [];
    let unread = false;
    await Promise.all(organisations().map(async ({project, file}) => {
      try {
        const org = JSON.parse(await readFile(file, 'utf8'));
        for (const tenant of org.tenants) for (const team of tenant.teams) for (const role of [team.coordinator, ...team.members]) {
          if (typeof role?.model === 'string') roles.push({model: keyOf(role.model.replace(/^ollama\//, '')), project, team: String(team.name)});
        }
      } catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unread = true;}
    }));
    return {roles, unread};
  };
  const cachedRoles = short(3000, organisationRoles);
  const usersOf = (roles: Awaited<ReturnType<typeof organisationRoles>>['roles'], key: string) =>
    [...new Map(roles.filter(r => r.model === key).map(r => [r.project + '\n' + r.team, {project: r.project, team: r.team}])).values()];

  async function view(): Promise<ModelsView> {
    const [saved, server, lm, card, diskFree, {roles}, likes] = await Promise.all([state(), ollamaServer(), lmServer(), gpu(), disk(),
      cachedRoles(), readJson<Likes>(likesFile, {checkedAt: 0, likes: {}})]);
    // Memory held by a model that is loaded now is given back when another one is loaded.
    const held = server.loaded.reduce((sum, m) => sum + (m.size_vram ?? 0), 0);
    const pcGpu = card && {...card, free: Math.min(card.total, card.free + held)};
    const have = new Map(server.models.map(m => [keyOf(m.tag.name), m]));
    const row = (id: string): ModelRow => {
      const key = keyOf(id), info = listed(key) ?? null, model = have.get(key);
      const record = active?.key === key ? active.record : saved.downloads[key];
      const download = record && !(model && record.state === 'stopped') ? {state: record.state, done: record.done, total: record.total,
        secondsLeft: active?.key === key ? active.secondsLeft : null, reason: record.reason} : null;
      const measured = model && saved.measured[key]?.digest === model.tag.digest ? saved.measured[key] : undefined;
      const bytes = model?.tag.size ?? info?.bytes ?? record?.total ?? null;
      const needBytes = bytes === null ? null : loadSize(key, bytes, measured?.size) + RESERVE;
      const liked = info && likes.likes[info.huggingFace];
      return {id: model?.tag.name ?? info?.id ?? record?.name ?? id, server: 'ollama', info: info && liked ? {...info, likes: liked} : info,
        installed: model ? {bytes: model.tag.size, vision: !!model.info?.capabilities.includes('vision'),
          tools: !!model.info?.capabilities.includes('tools'), context: model.info?.context ?? null} : null,
        fit: fitOf(needBytes, pcGpu?.total ? pcGpu : null, memory()), needBytes, usedBy: usersOf(roles, key), download,
        testing: testing?.key === key, testError: testErrors.get(key) ?? null, measured: measured?.view ?? null};
    };
    const keys = new Set(MODEL_CATALOG.map(m => keyOf(m.id)));
    const extra = [...have.keys(), ...Object.keys(saved.downloads), ...(active ? [active.key] : [])].filter(key => !keys.has(key));
    const rows = [...MODEL_CATALOG.map(m => row(m.id)),
      ...[...new Set(extra)].sort().map(key => row(have.get(key)?.tag.name ?? (active?.key === key ? active.record : saved.downloads[key])!.name))];
    const others: ModelRow[] = lm.models.map(m => {
      const needBytes = m.size_bytes > 0 ? m.size_bytes + CONTEXT_BYTES + RESERVE : null;
      return {id: m.key, server: 'lmstudio', info: null, installed: {bytes: m.size_bytes ?? 0, vision: !!m.capabilities?.vision,
        tools: !!m.capabilities?.trained_for_tool_use, context: m.max_context_length ?? null},
        fit: fitOf(needBytes, pcGpu?.total ? pcGpu : null, memory()), needBytes, usedBy: [], download: null, testing: false, testError: null, measured: null};
    });
    return {pc: {gpu: pcGpu, memory: memory(), diskFree},
      servers: [{id: 'ollama', state: server.state, version: server.version}, {id: 'lmstudio', state: lm.state, version: null}],
      recommended: recommend(rows, !!pcGpu?.total), models: [...rows, ...others]};
  }

  // Anonymous, at most once a day, and only after the screen asked. Nothing about this PC is sent.
  function refreshLikes() {
    if (!huggingFace || closing.signal.aborted) return;
    refreshing ??= (async () => {
      const saved = await readJson<Likes>(likesFile, {checkedAt: 0, likes: {}});
      if (Date.now() - saved.checkedAt < 86_400_000) return;
      saved.checkedAt = Date.now();
      await writeJson(likesFile, saved);
      for (const {huggingFace: repo} of MODEL_CATALOG) {
        try {
          const response = await fetch(`${huggingFace}/api/models/${repo}`, {signal: AbortSignal.any([closing.signal, AbortSignal.timeout(10_000)])});
          const count = response.ok ? (await response.json() as {likes?: unknown}).likes : undefined;
          if (Number.isSafeInteger(count) && (count as number) >= 0) saved.likes[repo] = {count: count as number, readAt: new Date().toISOString().slice(0, 10)};
        } catch {}
        if (closing.signal.aborted) return;
      }
      await writeJson(likesFile, saved);
    })().finally(() => {refreshing = undefined;});
  }

  // ---- Download
  async function pull(job: Active, startFree: number | null, existed: boolean) {
    const record = job.record, idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, success = false, reason: string | null = null;
    const alive = () => {clearTimeout(timer); timer = setTimeout(() => idle.abort(), 300_000);};
    const layers = new Map<string, {total: number; completed: number; first: number}>();
    let samples: [number, number][] = [];
    const line = (text: string) => {
      if (!text.trim()) return;
      const event = JSON.parse(text);
      if (event.error) throw new Refused(200, String(event.error));
      if (event.status === 'success') success = true;
      if (typeof event.digest !== 'string' || !(event.total > 0)) return;
      const completed = Number(event.completed) || 0, known = layers.get(event.digest);
      layers.set(event.digest, {total: event.total, completed, first: known?.first ?? completed});
      const all = [...layers.values()];
      // A new part, or one resumed from disk, would look like a burst of speed.
      if (!known || known.completed === 0) samples = [];
      record.done = all.reduce((sum, l) => sum + l.completed, 0);
      record.total = Math.max(listed(job.key)?.bytes ?? 0, all.reduce((sum, l) => sum + l.total, 0));
      // What this attempt still has to write, against the room before it started.
      if (!known && startFree !== null && all.reduce((sum, l) => sum + l.total - l.first, 0) + DISK_RESERVE > startFree) {
        throw new Refused(200, 'no space');
      }
      const now = Date.now();
      samples = [...samples.filter(([at]) => now - at < 15_000), [now, record.done]];
      const [at, done] = samples[0]!, rate = now - at >= 1000 ? (record.done - done) / (now - at) * 1000 : 0;
      job.secondsLeft = rate > 0 ? Math.ceil((record.total - record.done) / rate) : null;
    };
    try {
      alive();
      const response = await fetch(ollama + '/api/pull', {method: 'POST', redirect: 'error',
        body: JSON.stringify({model: record.name, stream: true}), signal: AbortSignal.any([job.abort.signal, idle.signal])});
      if (!response.ok) throw new Refused(response.status, (await response.text()).slice(0, 300));
      const decoder = new TextDecoder();
      let rest = '';
      for await (const chunk of response.body!) {
        alive();
        const lines = (rest + decoder.decode(chunk, {stream: true})).split('\n');
        rest = lines.pop()!;
        if (rest.length > 65_536) throw Error('line too long');
        lines.forEach(line);
      }
      line(rest);
      if (!success) throw Error('ended early');
      // Only the server's own list says that it is installed.
      const tag = (await tagsOf(ollama)).find(t => keyOf(t.name) === job.key);
      if (!tag) throw Error('not listed');
      if (remoteTag(tag) || (await show(ollama, tag.name)).remote) {
        if (!existed) await call(ollama, '/api/delete', {method: 'DELETE', body: {model: tag.name}}).catch(() => {});
        reason = '외부 서버에서 도는 모델은 쓸 수 없습니다.';
      }
    } catch (error) {
      reason = job.abort.signal.aborted ? null : reasonOf(error instanceof Refused ? error.message : '');
      success = false;
    } finally {clearTimeout(timer); job.abort.abort();}
    const saved = await state();
    if (success && !reason) delete saved.downloads[job.key];
    else saved.downloads[job.key] = {...record, state: reason ? 'failed' : 'stopped', reason};
    await keep();
    active = undefined;
  }

  async function download(model: unknown) {
    const name = checked(model), key = keyOf(name);
    if (active) {
      if (active.key === key) return;
      throw new ModelError(409, 'BUSY', `${active.record.name}을(를) 받는 중입니다. 끝나거나 멈춘 뒤에 받으세요.`);
    }
    if (deleting.has(key)) throw new ModelError(409, 'BUSY', '지우는 중인 모델입니다.');
    // Claimed before the first wait, so that two requests cannot both start.
    const job: Active = {key, record: {name: listed(key)?.id ?? name, state: 'running', done: 0, total: listed(key)?.bytes ?? null, reason: null},
      secondsLeft: null, abort: new AbortController(), done: Promise.resolve()};
    active = job;
    let ready!: () => void, refuse!: (error: unknown) => void;
    const started = new Promise<void>((accept, reject) => {ready = accept; refuse = reject;});
    job.done = (async () => {
      let free: number | null, existed: boolean;
      try {
        const saved = await state(), before = saved.downloads[key];
        if (before) Object.assign(job.record, {done: before.done, total: before.total ?? job.record.total});
        existed = (await tagsOf(ollama)).some(t => keyOf(t.name) === key);
        free = await disk();
        const left = Math.max(0, (job.record.total ?? 0) - job.record.done);
        // Partial files are sparse: nothing is set aside for the rest, so a continued download needs its room too.
        if (free !== null && free < left + DISK_RESERVE) throw new ModelError(409, 'NO_SPACE', '디스크 자리가 부족합니다. 자리를 비운 뒤 다시 받으세요.');
        if (job.abort.signal.aborted) throw new ModelError(409, 'BUSY', '시작하기 전에 멈췄습니다.');
        saved.downloads[key] = job.record;
        await keep();
      } catch (error) {active = undefined; refuse(error); return;}
      ready();
      await pull(job, free, existed);
    })();
    await started;
  }

  async function stop(model: unknown) {
    const key = keyOf(checked(model));
    if (active?.key === key) {
      const job = active;
      job.abort.abort();
      await job.done;
      return;
    }
    if ((await state()).downloads[key]?.state !== 'stopped') throw new ModelError(404, 'NOT_FOUND', '받고 있는 모델이 아닙니다.');
  }

  // ---- Test
  async function measure(name: string, key: string) {
    const signal = closing.signal;
    let made: string | undefined;
    try {
      const prepared = await prepareModel(name, {ollama, signal, ...room, measured: (await state()).measured[key]});
      made = prepared.name;
      const tag = (await tagsOf(ollama)).find(t => keyOf(t.name) === key)!;
      const {capabilities} = await show(ollama, tag.name);
      const chat = (content: string, extra: object, predict: number) => call(ollama, '/api/chat', {timeout: 300_000, signal,
        body: {model: made, stream: false, ...(capabilities.includes('thinking') ? {think: false} : {}),
          options: {temperature: 0, num_predict: predict}, messages: [{role: 'user', content}], ...extra}});
      const speed = await chat('작은 프로그램을 시험하는 방법을 한국어로 다섯 문장으로 설명해 줘.', {}, 120);
      if (!(speed.eval_count > 0 && speed.eval_duration > 0)) throw Error('no speed');
      const loaded = (await loadedOf(ollama)).find(m => keyOf(m.name) === made);
      let passed = 0;
      if (capabilities.includes('tools')) for (const [question, want, ok] of CASES) {
        const {message} = await chat(question, {tools: TOOLS}, 300);
        const calls = message?.tool_calls ?? [];
        if (want === null ? !calls.length && /2/.test(message?.content ?? '')
          : calls.length === 1 && calls[0].function?.name === want && ok(calls[0].function.arguments ?? {})) passed++;
      }
      (await state()).measured[key] = {digest: tag.digest, size: loaded?.size ?? null, view: {at: new Date().toISOString(),
        tokensPerSecond: Math.round(speed.eval_count / (speed.eval_duration / 1e9) * 10) / 10,
        gpuPercent: loaded?.size ? Math.round((loaded.size_vram ?? 0) / loaded.size * 100) : null,
        context: prepared.context, tools: {passed, of: CASES.length}}};
      await keep();
    } catch (error) {
      if (!signal.aborted) testErrors.set(key, error instanceof ModelError ? error.message : '시험 실행에 실패했습니다. Ollama와 남은 메모리를 확인하고 다시 시도하세요.');
    } finally {
      if (made) await call(ollama, '/api/generate', {body: {model: made, keep_alive: 0, stream: false}}).catch(() => {});
    }
  }

  /** A team turn cannot be seen directly: tasks are running, and a team uses the model or our copy of it is loaded. */
  async function inUse(key: string) {
    const {roles, unread} = await organisationRoles();
    const users = usersOf(roles, key), loaded = await loadedOf(ollama).catch(() => [] as Loaded[]);
    const turn = busy() > 0 && (unread || users.length > 0 || loaded.some(m => keyOf(m.name).startsWith(prefixOf(key))));
    return {users, unread, turn};
  }
  const turnRunning = () => new ModelError(409, 'BUSY', '팀이 작업 중이라 지금은 할 수 없습니다. 작업이 끝난 뒤에 다시 시도하세요.');
  async function present(key: string) {
    const found = (await local(await tagsOf(ollama))).find(m => keyOf(m.tag.name) === key);
    if (!found) throw new ModelError(404, 'NOT_FOUND', '내려받지 않은 모델입니다.');
    return found.tag;
  }

  async function test(model: unknown) {
    const name = checked(model), key = keyOf(name);
    const tag = await present(key), {turn} = await inUse(key);
    if (turn) throw turnRunning();
    /** False: this model is being tested already. */
    const clear = () => {
      if (testing && testing.key !== key) throw new ModelError(409, 'BUSY', '다른 모델을 시험하는 중입니다.');
      if (deleting.has(key) || active?.key === key) throw new ModelError(409, 'BUSY', '받거나 지우는 중인 모델입니다.');
      return !testing;
    };
    if (!clear()) return;
    const loaded = await loadedOf(ollama).catch(() => [] as Loaded[]), before = (await state()).measured[key];
    if (!loaded.some(m => keyOf(m.name).startsWith(prefixOf(key)))) {
      await requireRoom(loadSize(key, tag.size, before?.digest === tag.digest ? before.size : null), loaded, room);
    }
    // Again, after the waits.
    if (!clear()) return;
    testErrors.delete(key);
    testing = {key, done: measure(tag.name, key).finally(() => {testing = undefined;})};
  }

  async function remove(model: unknown, confirmed: boolean) {
    const name = checked(model), key = keyOf(name);
    if (active?.key === key) throw new ModelError(409, 'BUSY', '받는 중인 모델입니다. 먼저 멈추세요.');
    if (testing?.key === key) throw new ModelError(409, 'BUSY', '시험 중인 모델입니다. 끝난 뒤에 지우세요.');
    if (deleting.has(key)) throw new ModelError(409, 'BUSY', '지우는 중인 모델입니다.');
    if (preparing.has(ollama + ' ' + key)) throw new ModelError(409, 'BUSY', '모델을 준비하는 중입니다. 잠시 뒤에 지우세요.');
    deleting.add(key);
    try {
      const tags = await tagsOf(ollama), saved = await state();
      const tag = (await local(tags)).find(m => keyOf(m.tag.name) === key)?.tag;
      if (!tag) {
        // Only the record of a stopped or failed download is left.
        if (!saved.downloads[key]) throw new ModelError(404, 'NOT_FOUND', '내려받지 않은 모델입니다.');
        delete saved.downloads[key];
        await keep();
        return;
      }
      const {users, unread, turn} = await inUse(key);
      if (turn) throw turnRunning();
      if (!confirmed && users.length) throw new ModelError(409, 'IN_USE',
        `이 모델을 쓰는 팀이 있습니다: ${users.map(u => `${u.project} · ${u.team}`).join(', ').slice(0, 300)}. 그래도 지울까요?`);
      if (!confirmed && unread) throw new ModelError(409, 'IN_USE', '팀 설정을 읽지 못해 쓰는 팀이 있는지 알 수 없습니다. 그래도 지울까요?');
      for (const copy of tags.filter(t => keyOf(t.name).startsWith(prefixOf(key)))) {
        await call(ollama, '/api/delete', {method: 'DELETE', body: {model: copy.name}});
      }
      await call(ollama, '/api/delete', {method: 'DELETE', body: {model: tag.name}});
      delete saved.downloads[key];
      delete saved.measured[key];
      testErrors.delete(key);
      await keep();
    } catch (error) {
      if (error instanceof ModelError) throw error;
      throw new ModelError(409, 'NO_SERVER', '모델을 지우지 못했습니다. Ollama를 확인하고 다시 시도하세요.');
    } finally {deleting.delete(key);}
  }

  // ---- Routes
  const ACTIONS: Record<string, (body: Record<string, unknown>) => Promise<void>> = {
    '/api/models/download': b => download(b.model), '/api/models/download/stop': b => stop(b.model),
    '/api/models/test': b => test(b.model), '/api/models/delete': b => remove(b.model, b.confirmed === true),
  };
  async function request(req: IncomingMessage, res: ServerResponse, path: string, token: string) {
    if (path !== '/api/models' && !path.startsWith('/api/models/')) return false;
    const respond = (status: number, value: unknown) => {res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'}); res.end(JSON.stringify(value));};
    try {
      const origin = `http://${req.headers.host}`;
      if (!tokenEquals(req.headers['x-agent-world-token'], token) || req.headers.origin && req.headers.origin !== origin
        || req.method !== 'GET' && req.headers.origin !== origin) throw new ModelError(403, 'FORBIDDEN', '허용되지 않은 요청입니다.');
      if (closed) throw new ModelError(409, 'BUSY', '앱을 종료하고 있습니다.');
      const action = Object.hasOwn(ACTIONS, path) ? ACTIONS[path] : undefined;
      if (!action && path !== '/api/models') throw new ModelError(404, 'NOT_FOUND', 'API를 찾을 수 없습니다.');
      if (req.method !== (action ? 'POST' : 'GET')) throw new ModelError(405, 'METHOD', '허용되지 않은 메서드입니다.');
      if (!action) {
        const value = await view();
        refreshLikes();
        respond(200, value);
        return true;
      }
      if (!req.headers['content-type']?.startsWith('application/json')) throw new ModelError(415, 'CONTENT_TYPE', 'JSON만 허용합니다.');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4096) throw new ModelError(413, 'TOO_LARGE', '요청 크기를 줄이세요.');
        chunks.push(chunk);
      }
      let body: any;
      try {body = JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {throw new ModelError(400, 'INVALID', 'JSON을 확인하세요.');}
      const allowed = path === '/api/models/delete' ? ['model', 'confirmed'] : ['model'];
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !allowed.includes(k))
        || body.confirmed !== undefined && typeof body.confirmed !== 'boolean') throw new ModelError(400, 'INVALID', '요청 항목을 확인하세요.');
      await action(body);
      respond(200, {ok: true});
    } catch (error) {
      const e = error instanceof ModelError ? error : new ModelError(500, 'INTERNAL', '모델 요청을 처리하지 못했습니다.');
      respond(e.status, {error: e.message, code: e.code});
    }
    return true;
  }

  function close() {
    return closed ??= (async () => {
      closing.abort();
      active?.abort.abort();
      await Promise.all([active?.done, testing?.done, refreshing]);
      await writes;
    })();
  }

  return {view, download, stop, test, remove, request, close,
    prepareModel: async (model: string) => {
      const key = keyOf(String(model)), measured = (await state()).measured[key];
      if (deleting.has(key)) throw new ModelError(409, 'BUSY', '지우는 중인 모델입니다.');
      return prepareModel(model, {ollama, ...room, measured});
    },
    /** Resolves when the download, test and likes running now have ended. */
    settled: async () => {await Promise.all([active?.done, testing?.done, refreshing]); await writes;}};
}
export type LocalModels = ReturnType<typeof createLocalModels>;
