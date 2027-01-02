// Chat with a model on this PC: straight to Ollama on 127.0.0.1, no tools, no OpenCode. One file per chat in the
// app's own folder. Message text goes to those files and to the local server only: never to a log.
import {randomUUID} from 'node:crypto';
import {lstat, mkdir, readdir, readFile, rename, stat, unlink, writeFile} from 'node:fs/promises';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {join} from 'node:path';
import type {ErrorCode} from '../shared/app-api.js';
import {isConversationUUID, type LocalChatItem, type LocalChatView, type LocalMessage, type LocalModelChoices, type LocalProblem} from '../shared/conversations.js';
import {acquireLocalTurn} from './host-runner.js';
import {ModelError, OLLAMA, type LocalModels} from './local-models.js';
import {tokenEquals} from './token-compare.js';
import {CHAT_RULE} from './top-agent.js';

const FILE_LIMIT = 16 * 2 ** 20, SEND_LIMIT = FILE_LIMIT / 2, TEXT_LIMIT = 100_000, BODY_LIMIT = 512 * 1024;
/** Room left in the context for the answer. */
const ANSWER_ROOM = 4096;
/** A partial answer is written this often, so that a crash does not lose it. */
const SAVE_EVERY = 500, SAVE_AGAIN_MAX = 30_000, IDLE = 300_000;

type Stored = {version: 1; id: string; model: string; customName: string | null; lastUsedAt: string;
  /** The first message the model still gets. */
  from: number; noticeAt: number | null;
  /** Of the last send, so that a repeated request does not send twice. */
  key: string | null;
  /** In pairs: what was asked, then the answer. */
  messages: LocalMessage[]};
type Job = {chat: Stored; answer: LocalMessage; abort: AbortController; phase: 'waiting' | 'loading' | 'answering'};

class ChatError extends Error {constructor(readonly status: number, readonly code: ErrorCode, message: string) {super(message);}}
const busyChat = () => new ChatError(409, 'CONVERSATION_BUSY', '답하는 중인 대화입니다. 끝나거나 중지한 뒤에 다시 하세요.');
const unreadable = () => new ChatError(409, 'READ_ONLY', '이 대화 파일을 읽지 못해 바꾸지 않습니다. 다른 대화는 그대로입니다.');
const absent = () => new ChatError(404, 'NOT_FOUND', '저장된 대화를 찾을 수 없습니다.');
const writeFailed = () => new ChatError(503, 'WRITE_FAILED', '대화를 저장하지 못했습니다. 디스크를 확인하고 다시 시도하세요.');

const text = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= max;
const index = (value: unknown, max: number) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max && (value as number) % 2 === 0;
function valid(value: any, id: string): value is Stored {
  return value?.version === 1 && value.id === id && text(value.model, 200) && (value.customName === null || text(value.customName, 80))
    && typeof value.lastUsedAt === 'string' && Array.isArray(value.messages) && value.messages.length % 2 === 0
    && value.messages.every((m: any, i: number) => m?.role === (i % 2 ? 'assistant' : 'user') && typeof m.text === 'string')
    && index(value.from, value.messages.length) && (value.noticeAt === null || index(value.noticeAt, value.messages.length))
    && (value.key === null || typeof value.key === 'string');
}
const title = (chat: Stored) => Array.from((chat.messages[0]?.text ?? '').replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, ' ').trim()).slice(0, 24).join('') || null;
/** Thinking is never the answer. It comes apart from the content, but some models write it into the content. */
const visible = (raw: string) => {
  const start = raw.trimStart();
  if ('<think>'.startsWith(start)) return '';
  if (!start.startsWith('<think>')) return raw;
  const end = start.indexOf('</think>');
  return end < 0 ? '' : start.slice(end + 8).trimStart();
};
/** High on purpose for most text; what is still too long the server refuses, and then more is left out. */
const estimateText = (content: string) => Math.ceil(Buffer.byteLength(content) / 3) + 8;
const estimate = (message: LocalMessage) => estimateText(message.text);
const systemCost = estimateText(CHAT_RULE);
/** Server tokens per estimated token, by the last answer that has the server's count. */
function ratio(chat: Stored) {
  for (let at = chat.messages.length - 1; at > 0; at -= 2) {
    const {tokens} = chat.messages[at]!;
    if (!tokens?.input) continue;
    const covered = systemCost + chat.messages.slice(Math.min(chat.from, at - 1), at + 1).reduce((sum, m) => sum + estimate(m), 0);
    return Math.min(3, Math.max(0.3, (tokens.input + tokens.output) / covered));
  }
  return 1;
}
const tooLong = /longer than the context length/i;

export interface LocalChatOptions {
  /** A folder of the app's own. */
  dir: string;
  models: Pick<LocalModels, 'view' | 'prepareModel'>;
  // Replaced in tests only.
  ollama?: string; acquire?: typeof acquireLocalTurn; now?: () => Date;
}

export function createLocalChat({dir, models, ollama = OLLAMA, acquire = acquireLocalTurn, now = () => new Date()}: LocalChatOptions) {
  const jobs = new Map<string, Job>(), queues = new Map<string, Promise<unknown>>();
  /** Finished answers the file may not have yet. Read from here until a write works. */
  const unsaved = new Map<string, Stored>();
  let holding = 0, closed = false;
  const file = (id: string) => join(dir, id + '.json');
  /** One thing at a time per chat, reads too, so that nothing reads a file that is about to change. */
  function serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const result = (queues.get(id) ?? Promise.resolve()).then(operation, operation);
    const settled: Promise<void> = result.then(() => {}, () => {}).then(() => {if (queues.get(id) === settled) queues.delete(id);});
    queues.set(id, settled);
    return result;
  }
  async function write(id: string, content: string) {
    const temp = join(dir, `.${id}.${randomUUID()}.tmp`);
    try {
      await mkdir(dir, {recursive: true, mode: 0o700});
      await writeFile(temp, content, {mode: 0o600, flag: 'wx', flush: true});
      // Windows refuses for a moment while another program reads the file.
      for (let attempt = 0; ; attempt++) {
        try {await rename(temp, file(id)); break;}
        catch (error) {
          if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          await new Promise(done => setTimeout(done, 20 * (attempt + 1)));
        }
      }
    } catch {
      await unlink(temp).catch(() => {});
      throw writeFailed();
    }
  }
  /** The text is taken now, and written after what was asked before. */
  const save = (chat: Stored) => {const content = JSON.stringify(chat); return serial(chat.id, () => write(chat.id, content));};
  /** Writes what finish() left, unless a newer write has it already. Inside serial only. */
  async function flush(id: string, chat: Stored) {
    if (unsaved.get(id) !== chat) return;
    await write(id, JSON.stringify(chat));
    unsaved.delete(id);
  }
  /** Another program may hold the file for longer than write() waits: tries again, less and less often. */
  function saveAgain(chat: Stored, wait = SAVE_EVERY) {
    if (closed || unsaved.get(chat.id) !== chat) return;
    setTimeout(() => void serial(chat.id, () => flush(chat.id, chat))
      .catch(() => saveAgain(chat, Math.min(wait * 2, SAVE_AGAIN_MAX))), wait).unref();
  }

  /** Inside serial only. null: no such chat; 'unreadable': leave the file as it is. */
  async function read(id: string): Promise<Stored | 'unreadable' | null> {
    const live = jobs.get(id);
    if (live) return live.chat;
    // A copy: a change that then cannot be written must not stay.
    const kept = unsaved.get(id);
    if (kept) return structuredClone(kept);
    try {
      const info = await lstat(file(id));
      if (!info.isFile() || info.size > FILE_LIMIT) return 'unreadable';
      const value = JSON.parse(await readFile(file(id), 'utf8'));
      if (!valid(value, id)) return 'unreadable';
      // Nobody is writing it any more: the app ended in the middle.
      for (const message of value.messages) if (message.state === 'answering') message.state = message.text ? 'cut' : 'failed';
      return value;
    } catch (error) {return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'unreadable';}
  }
  async function present(id: string): Promise<Stored> {
    const chat = await read(id);
    if (chat === null) throw absent();
    if (chat === 'unreadable') throw unreadable();
    return chat;
  }
  const item = (chat: Stored): LocalChatItem => ({id: chat.id, kind: 'local', customName: chat.customName, title: title(chat),
    lastUsedAt: chat.lastUsedAt, unreadable: false, busy: jobs.has(chat.id)});
  const viewOf = (chat: Stored): LocalChatView => structuredClone({...item(chat), model: chat.model, messages: chat.messages,
    phase: jobs.get(chat.id)?.phase ?? null, noticeAt: chat.noticeAt});

  async function list(): Promise<LocalChatItem[]> {
    let names: string[];
    try {names = await readdir(dir);}
    catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error;}
    const ids = names.flatMap(name => {
      const id = name.slice(0, -5);
      return name.endsWith('.json') && isConversationUUID(id) && id === id.toLowerCase() ? [id] : [];
    });
    const items = await Promise.all(ids.map(id => serial(id, async (): Promise<LocalChatItem[]> => {
      const chat = await read(id);
      if (chat === null) return [];
      if (chat !== 'unreadable') return [item(chat)];
      const changed = await stat(file(id)).then(info => info.mtime.toISOString(), () => null);
      return [{id, kind: 'local', customName: null, title: null, lastUsedAt: changed, unreadable: true, busy: false}];
    })));
    return items.flat().sort((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? ''));
  }
  const get = (id: string) => serial(id, async () => viewOf(await present(id)));

  /** Ends the turn that runs, once. The work behind it writes nothing after this. */
  function finish(job: Job, state: NonNullable<LocalMessage['state']>, extra: Partial<LocalMessage> = {}): Promise<void> {
    if (jobs.get(job.chat.id) !== job) return Promise.resolve();
    Object.assign(job.answer, extra, {state});
    job.chat.lastUsedAt = now().toISOString();
    const chat = structuredClone(job.chat);
    // Before the job goes: what is shown stays, also when the file cannot be written now.
    unsaved.set(chat.id, chat);
    const saved = serial(chat.id, () => flush(chat.id, chat));
    void saved.catch(() => saveAgain(chat));
    // After the save is queued: a reader comes behind it.
    jobs.delete(job.chat.id);
    job.abort.abort();
    return saved;
  }
  /** A broken answer: what came stays, marked as not complete. */
  const broken = (job: Job, problem?: LocalProblem, detail?: string) =>
    finish(job, job.answer.text ? 'cut' : 'failed', {...(problem ? {problem} : {}), ...(detail ? {detail: detail.slice(0, 300)} : {})});
  /** Only a sentence about memory is passed on from the server; others may hold paths. */
  const refusal = (job: Job, status: number, message: string) => status === 404 || /model .*not found/i.test(message) ? broken(job, 'deleted')
    : /memory/i.test(message) ? broken(job, 'memory', message) : broken(job, tooLong.test(message) ? 'too-long' : 'server');
  const reachable = () => fetch(ollama + '/api/version', {redirect: 'error', signal: AbortSignal.timeout(2000)}).then(r => r.ok, () => false);

  async function answer(job: Job) {
    const chat = job.chat, live = () => jobs.get(chat.id) === job;
    let release: (() => void) | undefined, idle: ReturnType<typeof setTimeout> | undefined, later: ReturnType<typeof setTimeout> | undefined;
    // By the clock, not by the next piece: a model may pause for a long time. A save that fails is tried again.
    const saveSoon = () => {later ??= setTimeout(() => {later = undefined; if (live()) void save(chat).catch(() => {if (live()) saveSoon();});}, SAVE_EVERY);};
    try {
      release = await acquire(job.abort.signal);
      holding++;
      if (!live()) return;
      job.phase = 'loading';
      // This cannot be stopped: the turn is held until it returns, even when the user has already stopped.
      const {name, context} = await models.prepareModel(chat.model);
      if (!live()) return;
      const shown = await fetch(ollama + '/api/show', {method: 'POST', redirect: 'error', body: JSON.stringify({model: name}),
        signal: AbortSignal.any([job.abort.signal, AbortSignal.timeout(10_000)])});
      const thinks = !!(await shown.json() as {capabilities?: string[]}).capabilities?.includes('thinking');

      const current = chat.messages.length - 2;
      const turns: number[] = [];
      for (let at = chat.from; at < current; at += 2) if (chat.messages[at + 1]!.text) turns.push(at);
      const scale = ratio(chat), budget = context - Math.min(ANSWER_ROOM, Math.floor(context / 4));
      const cost = (at: number) => (estimate(chat.messages[at]!) + estimate(chat.messages[at + 1]!)) * scale;
      let size = turns.reduce((sum, at) => sum + cost(at), (systemCost + estimate(chat.messages[current]!)) * scale), dropped = 0;
      while (dropped < turns.length && size > budget) size -= cost(turns[dropped++]!);

      const silent = new AbortController();
      const alive = () => {clearTimeout(idle); idle = setTimeout(() => silent.abort(), IDLE);};
      alive();
      let response: Response;
      for (;;) {
        const sent = [...turns.slice(dropped).flatMap(at => [chat.messages[at]!, chat.messages[at + 1]!]), chat.messages[current]!];
        response = await fetch(ollama + '/api/chat', {method: 'POST', redirect: 'error', signal: AbortSignal.any([job.abort.signal, silent.signal]),
          // truncate and shift off: the server must refuse, not silently leave out the start of the conversation.
          body: JSON.stringify({model: name, stream: true, truncate: false, shift: false, ...(thinks ? {think: false} : {}),
            messages: [{role: 'system', content: CHAT_RULE}, ...sent.map(m => ({role: m.role, content: m.text}))]})});
        if (response.ok) break;
        const body = await response.text();
        let message = body;
        try {message = String(JSON.parse(body).error);} catch {}
        if (!tooLong.test(message) || dropped >= turns.length) return void await refusal(job, response.status, message);
        dropped += Math.ceil((turns.length - dropped) / 4);
      }
      if (!live()) return;
      if (dropped) {
        chat.from = turns[dropped] ?? current;
        chat.noticeAt ??= current;
      }
      job.phase = 'answering';
      await save(chat);

      const decoder = new TextDecoder();
      let rest = '', raw = '', last: any;
      const line = (value: string) => {
        if (!value.trim() || last) return;
        const event = JSON.parse(value);
        if (event.error || event.done) last = event;
        raw += event.message?.content ?? '';
        job.answer.text = visible(raw);
      };
      for await (const chunk of response.body!) {
        alive();
        const lines = (rest + decoder.decode(chunk, {stream: true})).split('\n');
        rest = lines.pop()!;
        lines.forEach(line);
        if (!live()) return;
        if (last) break;
        saveSoon();
      }
      line(rest);
      if (last?.error) return void await refusal(job, 200, String(last.error));
      const tokens = Number.isSafeInteger(last?.prompt_eval_count) && Number.isSafeInteger(last?.eval_count)
        ? {tokens: {input: last.prompt_eval_count as number, output: last.eval_count as number}} : {};
      Object.assign(job.answer, tokens);
      if (!last) await broken(job);
      else if (!job.answer.text.trim()) await finish(job, 'failed', {problem: 'empty'});
      else if (last.done_reason === 'stop') await finish(job, 'done');
      else await broken(job, last.done_reason === 'length' ? 'too-long' : undefined);
    } catch (error) {
      if (!live()) return;
      const failed = error instanceof ModelError ? error.code === 'NOT_FOUND' ? broken(job, 'deleted')
        : error.code === 'NO_SPACE' ? broken(job, 'memory', error.message)
        // The general sentence of prepareModel says what our own words say already, and only in Korean.
        : await reachable() ? broken(job, 'prepare', error.code === 'NO_SERVER' ? undefined : error.message) : broken(job, 'off')
        : error instanceof ChatError ? broken(job, 'save')
        : await reachable() ? broken(job) : broken(job, 'off');
      await failed.catch(() => {});
    } finally {
      clearTimeout(idle);
      clearTimeout(later);
      if (release) {holding--; release();}
    }
  }

  /** Saves what was asked before anything else happens, then answers in the background. */
  function send(id: string, input: {model: string; text: string; key: string; create?: boolean}): Promise<LocalChatView> {
    return serial(id, async () => {
      if (closed) throw new ChatError(409, 'BUSY', '앱을 종료하고 있습니다.');
      let chat = await read(id);
      if (chat === 'unreadable') throw unreadable();
      if (chat && chat.key === input.key) return viewOf(chat);
      if (!chat && !input.create) throw absent();
      if (jobs.has(id)) throw busyChat();
      chat ??= {version: 1, id, model: input.model, customName: null, lastUsedAt: '', from: 0, noticeAt: null, key: null, messages: []};
      const reply: LocalMessage = {role: 'assistant', text: '', state: 'answering'};
      Object.assign(chat, {model: input.model, key: input.key, lastUsedAt: now().toISOString()});
      chat.messages.push({role: 'user', text: input.text}, reply);
      const content = JSON.stringify(chat);
      if (Buffer.byteLength(content) > SEND_LIMIT) throw new ChatError(409, 'FILE_LIMIT', '대화가 너무 깁니다. 새 대화를 시작하세요.');
      // Already inside this chat's turn, so written directly.
      await write(id, content);
      unsaved.delete(id);
      const job: Job = {chat, answer: reply, abort: new AbortController(), phase: 'waiting'};
      jobs.set(id, job);
      const view = viewOf(chat);
      void answer(job);
      return view;
    });
  }
  async function stop(id: string) {
    await serial(id, async () => {await present(id);});
    const job = jobs.get(id);
    if (job) await finish(job, 'stopped');
  }
  const setName = (id: string, customName: string | null) => serial(id, async () => {
    const chat = await present(id);
    chat.customName = customName;
    // Taken together with the text: an answer that ends during the write is not in it, and is still written.
    const older = unsaved.get(id);
    await write(id, JSON.stringify(chat));
    if (unsaved.get(id) === older) unsaved.delete(id);
  });
  const remove = (id: string) => serial(id, async () => {
    if (jobs.has(id)) throw busyChat();
    try {await unlink(file(id));}
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ChatError(503, 'WRITE_FAILED', '대화 파일을 지우지 못했습니다. 다시 시도하세요.');
      if (!unsaved.has(id)) throw absent();
    }
    unsaved.delete(id);
    // A write the app did not finish (a crash) left its text beside the file.
    const left = (await readdir(dir)).filter(name => name.startsWith(`.${id}.`) && name.endsWith('.tmp'));
    try {await Promise.all(left.map(name => unlink(join(dir, name))));}
    catch {throw new ChatError(503, 'WRITE_FAILED', '대화의 임시 파일을 지우지 못했습니다. 디스크를 확인하세요.');}
  });
  async function choices(): Promise<LocalModelChoices> {
    const view = await models.view();
    return {server: view.servers.find(s => s.id === 'ollama')!.state,
      models: view.models.filter(m => m.server === 'ollama' && m.installed).map(m => m.id)};
  }

  async function body(req: IncomingMessage, keys: string[]): Promise<Record<string, unknown>> {
    if (!req.headers['content-type']?.startsWith('application/json')) throw new ChatError(415, 'CONTENT_TYPE', 'JSON만 허용합니다.');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_LIMIT) throw new ChatError(413, 'TOO_LARGE', '메시지가 너무 깁니다. 나눠서 보내세요.');
      chunks.push(chunk);
    }
    let value: any;
    try {value = JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {throw new ChatError(400, 'INVALID', 'JSON을 확인하세요.');}
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
      throw new ChatError(400, 'INVALID', '요청 항목을 확인하세요.');
    }
    return value;
  }
  const invalid = () => new ChatError(400, 'INVALID', '요청 항목을 확인하세요.');

  async function request(req: IncomingMessage, res: ServerResponse, path: string, token: string) {
    const match = /^\/api\/local-chats(?:\/([^/]*)(?:\/(send|stop|name|delete))?)?$/.exec(path);
    if (!match && path !== '/api/local-chat-models' && !path.startsWith('/api/local-chats/')) return false;
    const respond = (status: number, value: unknown) => {res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'}); res.end(JSON.stringify(value));};
    try {
      const origin = `http://${req.headers.host}`;
      if (!tokenEquals(req.headers['x-agent-world-token'], token) || req.headers.origin && req.headers.origin !== origin
        || req.method !== 'GET' && req.headers.origin !== origin) throw new ChatError(403, 'FORBIDDEN', '허용되지 않은 요청입니다.');
      if (!match && path !== '/api/local-chat-models') throw new ChatError(404, 'NOT_FOUND', 'API를 찾을 수 없습니다.');
      const raw = match?.[1], action = match?.[2];
      if (req.method !== (action ? 'POST' : 'GET')) throw new ChatError(405, 'METHOD', '허용되지 않은 메서드입니다.');
      // Nothing but a UUID ever becomes part of a file name.
      if (raw !== undefined && !isConversationUUID(raw)) throw new ChatError(400, 'INVALID', '대화 번호를 확인하세요.');
      const id = raw?.toLowerCase();
      if (!match) respond(200, await choices());
      else if (id === undefined) respond(200, {chats: await list()});
      else if (!action) respond(200, await get(id));
      else if (action === 'send') {
        const input = await body(req, ['model', 'text', 'key', 'create']);
        if (!text(input.model, 200) || !text(input.text, TEXT_LIMIT) || !isConversationUUID(input.key)
          || input.create !== undefined && typeof input.create !== 'boolean') throw invalid();
        respond(200, await send(id, input as {model: string; text: string; key: string; create?: boolean}));
      } else if (action === 'name') {
        const {customName} = await body(req, ['customName']);
        const name = typeof customName === 'string' ? customName.trim() || null : customName;
        if (name !== null && (typeof name !== 'string' || name.length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(name))) throw invalid();
        await setName(id, name);
        respond(200, {ok: true});
      } else {
        await body(req, []);
        await (action === 'stop' ? stop(id) : remove(id));
        respond(200, {ok: true});
      }
    } catch (error) {
      const e = error instanceof ChatError ? error : new ChatError(500, 'INTERNAL', '대화 요청을 처리하지 못했습니다.');
      respond(e.status, {error: e.message, code: e.code});
    }
    return true;
  }

  /** Marks running answers as cut. A model that is still loading is not waited for. */
  async function close() {
    closed = true;
    await Promise.all([...jobs.values()].map(job => broken(job).catch(() => {})));
    // One last try for each answer the file does not have.
    await Promise.all([...unsaved].map(([id, chat]) => serial(id, () => flush(id, chat)).catch(() => {})));
    await Promise.all(queues.values());
    // A try that waits on its timer writes nothing after this.
    unsaved.clear();
  }
  return {list, get, send, stop, rename: setName, remove, choices, request, close,
    /** Answers that run or wait, or still hold the local turn. */
    active: () => Math.max(jobs.size, holding),
    /** Resolves when what is written now is on disk. */
    settled: async () => {await Promise.all(queues.values());}};
}
export type LocalChat = ReturnType<typeof createLocalChat>;
