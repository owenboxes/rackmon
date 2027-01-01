// Chat without a project runs on the desk chat: a desk is prepared, started, then messages are sent to its run.
import type {ConversationHistory, ConversationItem} from '../../shared/conversations.js';
import type {ChatItem, Desk, ProviderId, RuntimeSnapshot} from '../../shared/workplace.js';
import type {Client} from '../core/client.js';

/** The server runs this many at once today; above it the longest-idle chat is closed (its record stays). */
const OPEN_LIMIT = 8;

// Unsent text survives going to another chat and back.
export const drafts = new Map<string, string>();

export type Block = {code: boolean; text: string};
/** AI text is shown as text. Only fenced code gets its own box; an open fence runs to the end. */
export function splitBlocks(text: string): Block[] {
  const blocks: Block[] = [], lines: string[] = [];
  let code = false;
  const push = () => {
    const joined = lines.splice(0).join('\n');
    if (joined.trim()) blocks.push({code, text: code ? joined : joined.replace(/^\n+|\n+$/g, '')});
  };
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {push(); code = !code;}
    else lines.push(line);
  }
  push();
  return blocks;
}

/** A readable name; callers add IDs only to resolve collisions. */
export const modelLabel = (entry: {modelId: string; label: string}, cliDefault: string, lang: 'ko' | 'en' = 'ko') =>
  entry.modelId === 'cli' ? cliDefault : entry.label.split(' · ')[0]!.replace(' (별칭)', lang === 'ko' ? ' (항상 최신)' : ' (always latest)');

type Said = Extract<ChatItem, {text: string}>;
const said = (items: ChatItem[]) => items.filter((i): i is Said => i.role === 'user' || i.role === 'assistant');
// A live item may be cut at 4096 bytes, so a long one matches the start of the saved text.
const same = (a: Said, b: Said) => a.role === b.role && (a.text === b.text
  || Math.min(a.text.length, b.text.length) >= 1000 && (a.text.startsWith(b.text) || b.text.startsWith(a.text)));
/** History read while a run is open ends with what the run already shows. Returns the part before it. */
export function trimOverlap(history: ChatItem[], live: ChatItem[]): ChatItem[] {
  const old = said(history), now = said(live);
  // A run longer than a page: all of the page is on screen already.
  if (old.length <= now.length && now.some((_, at) => at + old.length <= now.length && old.every((item, i) => same(item, now[at + i]!)))) return [];
  for (let k = Math.min(old.length, now.length); k > 0; k--)
    if (now.slice(0, k).every((item, i) => same(old[old.length - k + i]!, item))) return old.slice(0, -k);
  return old;
}
export function historyItems(history: Extract<ConversationHistory, {status: 'ok'}>): ChatItem[] {
  return history.sections.flatMap(section => section.entries)
    .flatMap(entry => (entry.kind === 'user' || entry.kind === 'assistant') && entry.text ? [{role: entry.kind, text: entry.text}] : []);
}

const openChat = (desk: Desk) => desk.chat?.state === 'running';
const hasCli = (snapshot: RuntimeSnapshot, desk: Desk) =>
  snapshot.terminals.some(t => t.deskId === desk.id && t.state === 'running' && t.kind !== 'chat');
/** Open chats that are not answering, the longest idle first. */
function idleChats(snapshot: RuntimeSnapshot, lastUsed: Map<string, string>) {
  const used = (desk: Desk) => (desk.conversationId && lastUsed.get(desk.conversationId))
    || snapshot.terminals.find(t => t.id === desk.terminalId)?.createdAt || '';
  return snapshot.desks.filter(d => openChat(d) && !d.chat!.busy).sort((a, b) => used(a).localeCompare(used(b)));
}
/** A personal desk for a new chat: an unused one, a closed one, else the longest idle. Never a busy one. */
export function chooseDesk(snapshot: RuntimeSnapshot, lastUsed: Map<string, string>): number | null {
  const personal = (desk: Desk) => !desk.header && !desk.projectId && !hasCli(snapshot, desk);
  const free = snapshot.desks.filter(d => personal(d) && !openChat(d));
  return (free.find(d => !d.provider) ?? free[0] ?? idleChats(snapshot, lastUsed).find(personal))?.id ?? null;
}

export type Session = {deskId: number; runId: string};
export class ChatProblem extends Error {
  constructor(readonly reason: 'noDesk' | 'deskBusy') {super(reason);}
}
/** The real server names a personal run's terminal after the run, and reserves a new run id for the desk once it stops. */
export const sessionDesk = (snapshot: RuntimeSnapshot, session: Session) =>
  snapshot.desks.find(d => d.id === session.deskId && d.chat && (d.chat.runId === session.runId || d.terminalId === session.runId));
/** The chats with a question or a plan waiting, among those the chat screen can open. */
export const waitingChats = (snapshot: RuntimeSnapshot | null) => snapshot?.desks.filter(d => !d.header && !d.projectId
  && d.chat?.state === 'running' && snapshot.approvals?.some(a => a.terminalId === d.terminalId)) ?? [];
export const newKey = () => crypto.randomUUID();

type Target = {provider: ProviderId; conversation: ConversationItem | null; lastUsed: Map<string, string>};
const closing = (snapshot: RuntimeSnapshot, deskId: number) =>
  snapshot.terminals.some(t => t.deskId === deskId && t.state === 'running' && t.kind === 'chat');
/** A stopped chat's process takes a moment to end, and until then the server keeps the desk. */
export async function settled(api: Client, deskId: number): Promise<RuntimeSnapshot> {
  for (let attempt = 0; ; attempt++) {
    const snapshot = await api.call('GET /api/workplace');
    const desk = snapshot.desks.find(d => d.id === deskId);
    if (!closing(snapshot, deskId) || desk && openChat(desk) || attempt >= 50) return snapshot;
    await new Promise(done => setTimeout(done, 100));
  }
}
export async function stopChat(api: Client, desk: Desk) {
  await api.call('POST /api/workplace/desk-chat/stop', {request: {deskId: desk.id, runId: desk.chat!.runId}});
  await settled(api, desk.id);
}

async function openRun(api: Client, {provider, conversation, lastUsed}: Target): Promise<Session> {
  let snapshot = await api.call('GET /api/workplace');
  const deskId = conversation ? conversation.deskId : chooseDesk(snapshot, lastUsed);
  let desk = snapshot.desks.find(d => d.id === deskId);
  if (!desk) throw new ChatProblem('noDesk');
  if (hasCli(snapshot, desk) || openChat(desk) && desk.chat!.busy) throw new ChatProblem('deskBusy');
  if (openChat(desk)) await stopChat(api, desk);
  snapshot = await settled(api, desk.id);
  desk = snapshot.desks.find(d => d.id === deskId)!;
  const {runId} = await api.call('POST /api/workplace/desk-chat/prepare', {request: {deskId: desk.id, provider,
    cwd: conversation?.cwd ?? snapshot.defaultCwd, key: newKey(), expected: {provider: desk.provider ?? null,
      cwd: desk.projectCwd ?? null, projectId: desk.projectId ?? null, terminalId: desk.terminalId ?? null, runId: desk.chat?.runId ?? null}}});
  const start = () => api.call('POST /api/workplace/desk-chat/start',
    {request: {deskId: desk.id, runId, key: newKey(), ...(conversation ? {conversationId: conversation.id} : {})}});
  try {await start();}
  catch (error) {
    const now = await api.call('GET /api/workplace');
    const oldest = idleChats(now, lastUsed).find(d => !d.header && !d.projectId);
    if (now.terminals.filter(t => t.state === 'running').length < OPEN_LIMIT || !oldest) throw error;
    await stopChat(api, oldest);
    await start();
  }
  return {deskId: desk.id, runId};
}

/** One per chat view. It keeps the key of a failed send, so trying again cannot send twice. */
export function createSender(api: Client) {
  let last: {runId: string; text: string; key: string} | undefined;
  return async function send(input: Target & {session: Session | null; text: string; opened: (session: Session) => void}) {
    const snapshot = await api.call('GET /api/workplace');
    const {conversation} = input;
    const running = input.session ? sessionDesk(snapshot, input.session)
      : conversation ? snapshot.desks.find(d => d.conversationId === conversation.id) : undefined;
    const session = running && openChat(running) ? {deskId: running.id, runId: running.chat!.runId} : await openRun(api, input);
    input.opened(session);
    const key = last?.runId === session.runId && last.text === input.text ? last.key : newKey();
    last = {runId: session.runId, text: input.text, key};
    await api.call('POST /api/workplace/desk-chat/send', {request: {...session, text: input.text, key}});
    last = undefined;
  };
}

/** Why an AI cannot be chosen. An unknown sign-in state is not a refusal. */
export function blockedBy(provider: {available: boolean}, status: string | undefined): 'missing' | 'signedOut' | null {
  if (!provider.available || status === 'unavailable') return 'missing';
  return status === 'loggedOut' ? 'signedOut' : null;
}

/** The server keeps only the newest items of a run. Returns those of the earlier list that have since been dropped. */
export function droppedFront(before: ChatItem[], now: ChatItem[]): ChatItem[] {
  const key = (item: ChatItem) => JSON.stringify(item), kept = now.map(key);
  // Only the last reply can still change: it grows while it streams, and a long one is cut. A note may follow it.
  const last = before.map(item => item.role).lastIndexOf('assistant');
  const changed = (old: ChatItem, next: ChatItem | undefined) => old.role === 'assistant' && next?.role === 'assistant'
    && (next.text.startsWith(old.text) || old.text.startsWith(next.text) || old.text.endsWith(next.text));
  let from = 0;
  while (from < before.length && !before.slice(from).every((item, i) => key(item) === kept[i] || from + i === last && changed(item, now[i]))) from++;
  return before.slice(0, from);
}
