// A chat with a model on this PC. The server owns the answer: it goes on when this view is left, and is read
// again every moment while it runs.
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {LocalChatView, LocalMessage, LocalModelChoices, LocalProblem} from '../../shared/conversations.js';
import type {ProviderId} from '../../shared/workplace.js';
import {AI_NAMES} from '../core/auth.js';
import {errorText} from '../core/client.js';
import {useApp, useWords} from '../core/context.js';
import {writePref} from '../core/prefs.js';
import {Button, Failed, Select} from '../ui/index.js';
import {common} from '../i18n/common.js';
import {blockedBy, drafts} from './logic.js';
import {Messages} from './messages.js';
import {words} from './words.js';

const POLL = 300;
const HERE = 'local:';

/** The model list, with the models of this PC in a group of their own. */
export function ModelSelect({value, title, cloud = [], cloudDisabled, local, disabled, onCloud, onLocal}: {value: string; title?: string;
  cloud?: {value: string; label: string}[]; cloudDisabled?: boolean; local: string[]; disabled?: boolean;
  onCloud?(value: string): void; onLocal(model: string): void}) {
  const t = useWords(words);
  return <select aria-label={t.model} title={title} value={value} disabled={disabled || cloudDisabled && !local.length}
    onChange={event => {
      const next = event.target.value;
      if (next.startsWith(HERE)) onLocal(next.slice(HERE.length)); else onCloud?.(next);
    }}>
    {cloud.map(o => <option key={o.value} value={o.value} disabled={cloudDisabled}>{o.label}</option>)}
    {local.length > 0 && <optgroup label={t.localModels}>
      {local.map(name => <option key={name} value={HERE + name}>{name}</option>)}</optgroup>}
  </select>;
}

const PROBLEMS = {off: 'off', deleted: 'deleted', memory: 'memory', prepare: 'prepare', 'too-long': 'tooLong', server: 'serverError',
  empty: 'emptyAnswer', save: 'saveFailed'} as const satisfies Record<LocalProblem, string>;

function Answer({message}: {message: LocalMessage}) {
  const t = useWords(words);
  const mark = message.state === 'stopped' ? t.answerStopped : message.state === 'cut' ? t.answerCut
    : message.state === 'failed' ? t.answerFailed : null;
  return <>
    {message.text && <Messages items={[{role: 'assistant', text: message.text}]} />}
    {mark && <div className={message.state === 'stopped' ? 'mute sm' : 'err sm'} role="status">
      {mark}{message.problem && ' ' + t[PROBLEMS[message.problem]]}{message.detail && <div className="prewrap">{message.detail}</div>}</div>}
    {message.tokens && <div className="mute sm">{t.localTokens(message.tokens.input, message.tokens.output)}</div>}
  </>;
}

export function LocalChat({conversation, choices, model: chosen, onModel}: {conversation: string | undefined;
  choices: {data: LocalModelChoices | undefined; error: unknown; reload(): Promise<void>}; model: string; onModel(model: string): void}) {
  const {api, lang, snapshot, auth, chats, adoptChat, navigate} = useApp(), t = useWords(words), shared = useWords(common);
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

  async function send() {
    if (!canSend) return;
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

  const providers = snapshot?.providers ?? [];
  const empty = !opened && !view;
  return <div ref={root} className={empty ? 'chat' : 'chat talking'}>
    {empty && <h1>{t.greeting}</h1>}
    {opened && !view && !broken && loadError === undefined && <div className="mute sm" role="status">{shared.loading}</div>}
    {broken && <div role="alert" className="err">{t.unreadableWhy}</div>}
    {loadError !== undefined && <Failed error={loadError} retry={() => void load()} />}
    <div className="chat-log" aria-live="polite">
      {view?.messages.map((message, i) => <div key={i} className="turn">
        {view.noticeAt === i && <div className="mute sm note-line">{t.trimmed}</div>}
        {message.role === 'user' ? <Messages items={[{role: 'user', text: message.text}]} /> : <Answer message={message} />}
      </div>)}
    </div>
    {busy && <div className="mute sm" role="status">
      {view.phase === 'waiting' ? t.waitingTurn : view.phase === 'loading' ? t.loadingModel : t.answering}</div>}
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
            <Select label={t.ai} value="local" disabled={!!conversation || sending} title={conversation ? t.fixedAi : undefined}
              onChange={chooseAi} options={[{value: 'local', label: t.thisPc}, ...providers.map(p => {
                const why = blockedBy(p, auth.status[p.id]);
                return {value: p.id as ProviderId, label: AI_NAMES[p.id] + (why ? ` (${t[why]})` : ''), disabled: !!why};
              })]} />
            <ModelSelect value={HERE + model} local={installed.includes(model) ? installed : [model, ...installed].filter(Boolean)}
              disabled={sending || busy} onLocal={name => {setPicked(name); if (!conversation) onModel(name);}} />
          </div>
          <span className="sp" />
          {busy ? <Button kind="sec" onClick={() => void stop()}>{t.stop}</Button>
            : <Button kind="pri" disabled={!canSend} onClick={() => void send()}>{sending ? t.sending : t.send}</Button>}
        </div>
      </div>
      {choices.error !== undefined && <Failed error={choices.error} retry={() => void choices.reload()} />}
      {choices.data && (choices.data.server !== 'ready' || !installed.includes(model)) && <div className="blocked sm">
        <span className="mute">{choices.data.server !== 'ready' ? t.off : installed.length ? t.deleted : t.noLocal}</span>
        <a href="#models" onClick={event => {event.preventDefault(); navigate({view: 'models'});}}>{t.getModels}</a>
        <Button kind="sec" onClick={() => void choices.reload()}>{shared.retry}</Button>
      </div>}
      {empty && <div className="mute sm local-only">{t.localOnly}</div>}
    </div>
  </div>;
}
