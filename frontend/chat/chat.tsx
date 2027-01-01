// Chat without a project or a folder. The server's default folder is used.
// A chat with a model on this PC is another view (local.tsx); Chat picks one of the two.
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {ChatItem, ProviderId} from '../../shared/workplace.js';
import {AI_NAMES} from '../core/auth.js';
import {ApiFailure, errorText} from '../core/client.js';
import {useApp, useLoad, useWords} from '../core/context.js';
import {readPref, writePref} from '../core/prefs.js';
import {SignIn} from '../settings/sign-in.js';
import {Button, Failed, Select} from '../ui/index.js';
import type {LocalModelChoices} from '../../shared/conversations.js';
import {common} from '../i18n/common.js';
import {ApprovalCard} from './approval.js';
import {LocalChat} from './local.js';
import {blockedBy, ChatProblem, createSender, drafts, droppedFront, historyItems, sessionDesk, trimOverlap, type Session} from './logic.js';
import {Messages} from './messages.js';
import {words} from './words.js';
import {ModelEffort, type Choice} from '../ui/model-effort.js';

type Past = {items: ChatItem[]; cursor: string | null; state: 'ok' | 'loading' | 'unsupported' | 'unreadable'; error?: unknown};
const MODEL_AGENT = {'claude-code': 'claude', codex: 'codex', antigravity: 'antigravity'} as const;

export function Chat({conversation: id}: {conversation: string | undefined}) {
  const {api, chats, route} = useApp(), shared = useWords(common);
  const [opened] = useState(id);
  const choices = useLoad('local-models', () => api.call('GET /api/local-chat-models'));
  // This view stays while another screen shows: a model downloaded or deleted there appears on the way back.
  const onScreen = route.view === 'chat', left = useRef(false);
  useEffect(() => {
    if (!onScreen) left.current = true;
    else if (left.current) void choices.reload();
  }, [onScreen]);
  // The model of this PC chosen for new chats; empty: a cloud AI. Kept until the user picks otherwise,
  // so that a message meant to stay on this PC never goes out because Ollama was off.
  const [local, setLocal] = useState(() => readPref('local-model') ?? '');
  const choose = (model: string) => {writePref('local-model', model); setLocal(model);};
  // Decided once for a saved chat, so that the view is not swapped under a running one.
  const kind = useRef<'cli' | 'local'>(undefined);
  if (opened && !kind.current) {
    const item = chats.items?.find(c => c.id === opened);
    if (item || chats.items || chats.error !== undefined) kind.current = item?.kind === 'local' ? 'local' : 'cli';
  }
  if (opened && !kind.current) return <div className="chat talking"><div className="mute sm" role="status">{shared.loading}</div></div>;
  return (opened ? kind.current === 'local' : !!local)
    ? <LocalChat conversation={id} choices={choices} model={local} onModel={choose} />
    : <CliChat conversation={id} choices={choices.data} onLocal={choose} />;
}

function CliChat({conversation: id, choices, onLocal}:
  {conversation: string | undefined; choices: LocalModelChoices | undefined; onLocal(model: string): void}) {
  const {api, lang, snapshot, chats, auth, adoptChat, navigate} = useApp(), t = useWords(words), shared = useWords(common);
  const [opened] = useState(id);
  const [session, setSession] = useState<Session | null>(null), [skipRun, setSkipRun] = useState<string>();
  const [past, setPast] = useState<Past>({items: [], cursor: null, state: opened ? 'loading' : 'ok'});
  const [draft, setDraft] = useState(() => drafts.get(opened ?? 'new') ?? '');
  const [sending, setSending] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState(() => readPref('provider') as ProviderId | null);
  const sender = useRef<ReturnType<typeof createSender>>(null);
  sender.current ??= createSender(api);
  const root = useRef<HTMLDivElement>(null), stick = useRef(true), latest = useRef(snapshot);
  latest.current = snapshot;
  const latestId = useRef(id);
  latestId.current = id;
  const before = useRef<{runId: string; items: ChatItem[]}>(null);

  const found = chats.items?.find(c => c.id === id);
  const conversation = found && found.kind !== 'local' ? found : null;
  const desk = !snapshot ? undefined : session ? sessionDesk(snapshot, session)
    : id ? snapshot.desks.find(d => d.conversationId === id && d.chat) : undefined;
  const chat = desk?.chat && desk.chat.runId !== skipRun ? desk.chat : undefined;
  const items = [...past.items, ...(chat?.items ?? [])];
  const running = chat?.state === 'running', answering = running && chat.busy;

  async function loadHistory(cursor?: string, restarts = 0) {
    setPast(old => ({...old, state: 'loading', error: undefined}));
    try {
      const history = await api.call('GET /api/workplace/conversations/:conversation/history',
        {params: {conversation: opened!}, request: cursor ? {cursor} : {}});
      // The record changed while reading: start again, but not for ever while it is still being written.
      if (history.status === 'changed') {
        if (restarts < 2) return void loadHistory(undefined, restarts + 1);
        throw new ApiFailure(history.message, undefined, 409);
      }
      const now = latest.current, open = now?.desks.find(d => d.conversationId === opened)?.chat?.items ?? [];
      const found = historyItems(history), older = history.done ? null : history.cursor;
      const unsupported = history.sections.length > 0 && history.sections.every(s => s.state === 'unsupported');
      const unreadable = history.sections.some(s => s.state === 'unreadable' || s.state === 'not-found');
      setPast(old => ({cursor: older, state: unsupported ? 'unsupported' : unreadable ? 'unreadable' : 'ok',
        items: cursor ? [...trimOverlap(found, [...old.items, ...open]), ...old.items] : trimOverlap(found, open)}));
    } catch (error) {setPast(old => ({...old, state: 'ok', error}));}
  }
  // Items the server dropped from a long run stay on screen.
  useLayoutEffect(() => {
    const earlier = before.current;
    before.current = chat ? {runId: chat.runId, items: chat.items} : null;
    if (!chat || earlier?.runId !== chat.runId) return;
    const dropped = droppedFront(earlier.items, chat.items);
    if (dropped.length) setPast(old => ({...old, items: [...old.items, ...dropped]}));
  }, [chat?.runId, snapshot]);
  const ready = !!snapshot;
  useEffect(() => {if (opened && ready) void loadHistory();}, [ready]);

  // A new chat gets its saved conversation from the server; the address follows.
  useEffect(() => {
    if (id || !session || !desk?.conversationId) return;
    const unsent = drafts.get('new');
    if (unsent !== undefined) drafts.set(desk.conversationId, unsent);
    drafts.delete('new');
    adoptChat(desk.conversationId);
  }, [id, session, desk?.conversationId]);

  useEffect(() => {
    const main = root.current!.closest('main')!;
    const scrolled = () => {stick.current = main.scrollHeight - main.scrollTop - main.clientHeight < 80;};
    main.addEventListener('scroll', scrolled);
    return () => main.removeEventListener('scroll', scrolled);
  }, []);
  const approvals = snapshot?.approvals?.filter(a => desk?.terminalId === a.terminalId) ?? [];
  useLayoutEffect(() => {
    const main = root.current!.closest('main')!;
    if (stick.current && items.length && !root.current!.closest('[hidden]')) main.scrollTop = main.scrollHeight;
  }, [items.length, answering, approvals.length, snapshot]);

  const providers = snapshot?.providers ?? [];
  const blocked = (p: typeof providers[number]) => blockedBy(p, auth.status[p.id]);
  const usable = providers.filter(p => !blocked(p)).map(p => p.id);
  const fixed = conversation?.provider ?? (session ? desk?.provider : undefined);
  const provider: ProviderId = fixed ?? (picked && usable.includes(picked) ? picked : usable[0] ?? picked ?? 'claude-code');
  const chosenUsable = usable.includes(provider);

  const settings = useLoad('models', () => api.call('GET /api/workplace/model-settings'));
  const agent = MODEL_AGENT[provider];
  const model = settings.data?.policy.agents?.[agent]?.model ?? settings.data?.next[agent].model ?? 'cli';
  async function chooseModel(value: Choice) {
    setProblem(null);
    try {await api.call('POST /api/workplace/model-settings', {request: {kind: 'agent', agent, model: value.model, effort: (value.effort || 'cli') as 'cli'}});}
    catch (error) {setProblem(errorText(error, lang));}
    await settings.reload();
  }

  const type = (value: string) => {drafts.set(id ?? 'new', value); setDraft(value);};
  const waiting = !!id && !conversation;
  const gone = waiting && chats.items !== undefined && !session;
  const canSend = !!snapshot && !!draft.trim() && !sending && !answering && chosenUsable && (!id || !!conversation) && past.state !== 'loading';

  async function send() {
    if (!canSend) return;
    const text = draft;
    setSending(true);
    setProblem(null);
    stick.current = true;
    // Another view of the same chat must not offer the text again while it is on its way.
    drafts.delete(id ?? 'new');
    if (!running) {
      // The next run starts empty, so what is on screen is kept here.
      setPast(old => ({...old, items}));
      setSkipRun(desk?.chat?.runId);
      setSession(null);
    }
    try {
      await sender.current!({provider, conversation, session: running ? session : null, text, opened: setSession,
        lastUsed: new Map(chats.items?.map(c => [c.id, c.lastUsedAt ?? '']))});
      // Text typed while sending stays.
      setDraft(now => now === text ? '' : now);
      await chats.reload();
    } catch (error) {
      const key = latestId.current ?? 'new';
      if (!drafts.has(key)) drafts.set(key, text);
      setProblem(error instanceof ChatProblem ? t[error.reason] : errorText(error, lang));
    } finally {setSending(false);}
  }
  async function stop() {
    setProblem(null);
    try {await api.call('POST /api/workplace/desk-chat/stop', {request: {deskId: desk!.id, runId: chat!.runId}});}
    catch (error) {setProblem(errorText(error, lang));}
  }

  const empty = !items.length && !opened && !session;
  return <div ref={root} className={empty ? 'chat' : 'chat talking'}>
    {empty && <h1>{t.greeting}</h1>}
    {past.cursor && <Button kind="sec" disabled={past.state === 'loading'} onClick={() => void loadHistory(past.cursor!)}>{t.older}</Button>}
    {past.state === 'loading' && <div className="mute sm" role="status">{shared.loading}</div>}
    {past.error !== undefined && <Failed error={past.error} retry={() => void loadHistory()} />}
    {past.state === 'unsupported' && <div className="mute sm">{t.noHistory}</div>}
    {past.state === 'unreadable' && <div className="note sm">{t.unreadable}</div>}
    {gone && <div role="alert" className="err">{t.gone}</div>}
    <div className="chat-log" aria-live="polite"><Messages items={items} /></div>
    {approvals.map(request => <ApprovalCard key={request.id} request={request} />)}
    {desk?.terminalId && snapshot?.approvalNotices?.[desk.terminalId] && <div className="mute sm">{snapshot.approvalNotices[desk.terminalId]}</div>}
    {answering && <div className="mute sm" role="status">{t.answering}</div>}
    {chat?.state === 'stopped' && chat.reason && <div className={chat.failure ? 'err sm' : 'mute sm'} role="status">{chat.reason}</div>}
    <div className="composer">
      {problem && <div role="alert" className="err sm">{problem}</div>}
      <div className="comp">
        <textarea rows={2} aria-label={t.message} placeholder={t.placeholder} value={draft} onChange={event => type(event.target.value)}
          onKeyDown={event => {
            // Enter that ends a Korean syllable being composed must not send.
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {event.preventDefault(); void send();}
          }} />
        <div className="bar">
          <div className="two">
            <Select label={t.ai} value={provider} disabled={!!fixed || sending} title={fixed ? t.fixedAi : undefined}
              onChange={value => {setPicked(value as ProviderId); writePref('provider', value);}}
              options={providers.map(p => {
                const why = blocked(p);
                return {value: p.id, label: AI_NAMES[p.id] + (why ? ` (${t[why]})` : ''), disabled: !!why};
              })} />
            <ModelEffort label={t.model} agent={agent} model={model}
              defaultModel={settings.data?.next[agent].model}
              defaultEffort={settings.data?.policy.agents?.[agent]?.effort === undefined ? settings.data?.next[agent].effortArg ?? undefined : undefined}
              effort={settings.data?.policy.agents?.[agent]?.effort ?? ''} catalog={settings.data?.catalog ?? []}
              disabled={sending} cloudDisabled={!settings.data?.available} title={t.modelHint} onChange={value => {
                if (value.model.startsWith('local:')) onLocal(value.model.slice(6)); else void chooseModel(value);
              }}>
              {!id && !session && !sending && !!choices?.models.length && <optgroup label={t.localModels}>
                {choices.models.map(name => <option key={name} value={'local:'+name}>{name}</option>)}
              </optgroup>}
            </ModelEffort>
          </div>
          <span className="sp" />
          {answering ? <Button kind="sec" onClick={() => void stop()}>{t.stop}</Button>
            : <Button kind="pri" disabled={!canSend} onClick={() => void send()}>{sending ? t.sending : t.send}</Button>}
        </div>
      </div>
      {settings.error !== undefined && <Failed error={settings.error} retry={() => void settings.reload()} />}
      {!id && !session && choices?.models.length === 0 && <div className="mute sm">
        <a href="#models" onClick={event => {event.preventDefault(); navigate({view: 'models'});}}>{t.getModels}</a></div>}
      {providers.map(p => {
        const why = blocked(p);
        return why && <div key={p.id} className="blocked sm">
          <span className="mute">{why === 'missing' ? t.missingWhy(AI_NAMES[p.id]) : t.signedOutWhy(AI_NAMES[p.id])}</span>
          {why === 'signedOut' && <SignIn provider={p.id} />}
        </div>;
      })}
    </div>
  </div>;
}
