// A chat with a model on this PC. The server owns the answer: it goes on when this view is left, and is read
// again every moment while it runs.
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {LocalChatView, LocalMessage, LocalModelChoices, LocalProblem} from '../../shared/conversations.js';
import {errorText} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import {writePref} from '../core/prefs.js';
import {Button, Failed} from '../ui/index.js';
import {CommandTextarea, useCommandBox, useToWork} from '../ui/command-box.js';
import type {CommandId} from '../ui/commands.js';
import {common} from '../i18n/common.js';
import {drafts} from './logic.js';
import {Messages} from './messages.js';
import {WorkHintCard} from './work-hint.js';
import {words} from './words.js';
import {ChatAiSettings} from './ai-choice.js';
import {parseWorkHint} from '../../shared/work-hint.js';

const POLL = 300;
const PROBLEMS = {off: 'off', deleted: 'deleted', memory: 'memory', prepare: 'prepare', 'too-long': 'tooLong', server: 'serverError',
  empty: 'emptyAnswer', save: 'saveFailed'} as const satisfies Record<LocalProblem, string>;

function Answer({message, isLast, busy, conversationId}: {message: LocalMessage; isLast: boolean; busy: boolean; conversationId: string}) {
  const t = useWords(words);
  const streaming = message.state === 'answering';
  const mark = message.state === 'stopped' ? t.answerStopped : message.state === 'cut' ? t.answerCut
    : message.state === 'failed' ? t.answerFailed : null;
  const hint = isLast && !busy && message.state === 'done' ? parseWorkHint(message.text).hint : null;
  return <>
    {message.text && <Messages items={[{role: 'assistant', text: message.text}]} streaming={streaming} />}
    {mark && <div className={message.state === 'stopped' ? 'mute sm' : 'err sm'} role="status">
      {mark}{message.problem && ' ' + t[PROBLEMS[message.problem]]}{message.detail && <div className="prewrap">{message.detail}</div>}</div>}
    {message.tokens && <div className="mute sm">{t.localTokens(message.tokens.input, message.tokens.output)}</div>}
    {hint && <WorkHintCard hint={hint} conversationId={conversationId} />}
  </>;
}

export function LocalChat({conversation, choices, model: chosen, onModel}: {conversation: string | undefined;
  choices: {data: LocalModelChoices | undefined; error: unknown; reload(): Promise<void>}; model: string; onModel(model: string): void}) {
  const {api, lang, chats, adoptChat, newChat, route} = useApp(), t = useWords(words), shared = useWords(common);
  const toWork = useToWork();
  const [opened] = useState(conversation);
  const [fresh] = useState(() => crypto.randomUUID());
  const id = conversation ?? fresh, draftKey = opened ?? 'new';
  const [view, setView] = useState<LocalChatView | null>(null), [loadError, setLoadError] = useState<unknown>();
  const [draft, setDraft] = useState(() => drafts.get(draftKey) ?? '');
  const [sending, setSending] = useState(false), [problem, setProblem] = useState<string | null>(null), [tick, setTick] = useState(0);
  const [picked, setPicked] = useState<string>();
  const last = useRef<{text: string; key: string}>(undefined);
  const root = useRef<HTMLDivElement>(null), stick = useRef(true);
  const item = chats.items?.find(c => c.id === conversation);
  const broken = item?.kind === 'local' && item.unreadable;

  const installed = choices.data?.models ?? [];
  // A new chat takes the first model here when the chosen one is gone. A saved chat never changes models unasked.
  const wanted = picked ?? view?.model ?? chosen;
  const model = conversation || !choices.data || installed.includes(wanted) ? wanted : installed[0] ?? wanted;

  const read = () => api.call('GET /api/local-chats/:id', {params: {id}});
  async function load() {
    setLoadError(undefined);
    try {setView(await read());} catch (error) {setLoadError(error);}
  }
  useEffect(() => {if (opened && !broken) void load();}, []);
  // The address follows a new chat. An effect, so that a view already left does not pull the user back.
  useEffect(() => {if (!conversation && view) adoptChat(view.id);}, [conversation, view?.id]);
  useEffect(() => {
    if (!view?.busy) return;
    let gone = false;
    const timer = setTimeout(async () => {
      try {
        const next = await read();
        if (gone) return;
        setView(next);
        // The title and the order in the list.
        if (!next.busy) void chats.reload();
      } catch {if (!gone) setTick(n => n + 1);}
    }, POLL);
    return () => {gone = true; clearTimeout(timer);};
  }, [view, tick]);
  useEffect(() => {
    const main = root.current!.closest('main')!;
    const scrolled = () => {stick.current = main.scrollHeight - main.scrollTop - main.clientHeight < 80;};
    main.addEventListener('scroll', scrolled);
    return () => main.removeEventListener('scroll', scrolled);
  }, []);
  useLayoutEffect(() => {
    const main = root.current!.closest('main')!;
    if (stick.current && view && !root.current!.closest('[hidden]')) main.scrollTop = main.scrollHeight;
  }, [view]);

  const type = (value: string) => {drafts.set(conversation ?? 'new', value); setDraft(value);};
  const busy = !!view?.busy;
  const canSend = !!draft.trim() && !sending && !busy && installed.includes(model) && !broken && (!opened || !!view);

  const box = useCommandBox({place: 'chat', shown: route.view === 'chat', room: 640, draft, setDraft: type, run: runCommand,
    can: ['new', ...(sending ? [] : ['model'] as const), ...(busy ? ['stop'] as const : []), 'work']});
  function runCommand(command: CommandId, text: string) {
    if (command === 'new') newChat();
    else if (command === 'stop') void stop();
    else if (command === 'work') toWork(text);
    else if (command === 'model') root.current!.querySelector<HTMLButtonElement>('.ai-settings-trigger')!.click();
  }

  async function send() {
    // A "/" command is never sent to a model.
    if (box.take(draft) || !canSend) return;
    const text = draft, key = last.current?.text === text ? last.current.key : crypto.randomUUID();
    last.current = {text, key};
    setSending(true);
    setProblem(null);
    stick.current = true;
    try {
      setView(await api.call('POST /api/local-chats/:id/send', {params: {id}, request: {model, text, key, ...(conversation ? {} : {create: true})}}));
      last.current = undefined;
      drafts.delete(conversation ?? 'new');
      // Text typed while sending stays.
      setDraft(now => now === text ? '' : now);
      await chats.reload();
    } catch (error) {setProblem(errorText(error, lang));}
    finally {setSending(false);}
  }
  async function stop() {
    setProblem(null);
    try {
      await api.call('POST /api/local-chats/:id/stop', {params: {id}, request: {}});
      setView(await read());
      await chats.reload();
    } catch (error) {setProblem(errorText(error, lang));}
  }
  function chooseAi(value: string) {
    if (value === 'local') return;
    writePref('provider', value);
    onModel('');
  }

  const empty = !opened && !view;
  return <div ref={root} className={empty ? 'chat' : 'chat talking'}>
    {empty && <h1>{t.greeting}</h1>}
    {opened && !view && !broken && loadError === undefined && <div className="mute sm" role="status">{shared.loading}</div>}
    {broken && <div role="alert" className="err">{t.unreadableWhy}</div>}
    {loadError !== undefined && <Failed error={loadError} retry={() => void load()} />}
    <div className="chat-log" aria-live="polite">
      {view?.messages.map((message, i) => <div key={i} className="turn">
        {view.noticeAt === i && <div className="mute sm note-line">{t.trimmed}</div>}
        {message.role === 'user' ? <Messages items={[{role: 'user', text: message.text}]} />
          : <Answer message={message} isLast={i === view.messages.length - 1} busy={busy} conversationId={view.id} />}
      </div>)}
    </div>
    {busy && <div className="mute sm" role="status">
      {view.phase === 'waiting' ? t.waitingTurn : view.phase === 'loading' ? t.loadingModel : t.answering}</div>}
    <div className="composer">
      {problem && <div role="alert" className="err sm">{problem}</div>}
      <div className="comp">
        <CommandTextarea box={box} rows={2} aria-label={t.message} placeholder={t.placeholder} value={draft} onChange={event => type(event.target.value)}
          onKeyDown={event => {
            // Enter that ends a Korean syllable being composed must not send.
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {event.preventDefault(); void send();}
          }} />
        <div className="bar">
          <div className="two">
            <ChatAiSettings localModel={model} localModels={installed.includes(model)?installed:[model,...installed].filter(Boolean)} disabled={sending}
              noModels={!!choices.data && installed.length === 0}
              agentLocked={conversation?t.fixedAi:undefined} modelLocked={busy?t.answering:undefined} onProvider={chooseAi}
              onLocal={name=>{setPicked(name);if(!conversation)onModel(name);}} />
          </div>
          <span className="sp" />
          {busy ? <Button kind="sec" onClick={() => void stop()}>{t.stop}</Button>
            : <Button kind="pri" disabled={!canSend} onClick={() => void send()}>{sending ? t.sending : t.send}</Button>}
        </div>
      </div>
      {choices.error !== undefined && <Failed error={choices.error} retry={() => void choices.reload()} />}
      {choices.data && (choices.data.server !== 'ready' || !installed.includes(model)) && <div className="blocked sm">
        <span className="mute">{choices.data.server !== 'ready' ? t.off : installed.length ? t.deleted : t.noLocal}</span>
        <Button kind="sec" onClick={() => void choices.reload()}>{shared.retry}</Button>
      </div>}
      {empty && <div className="mute sm local-only">{t.localOnly}</div>}
    </div>
  </div>;
}
