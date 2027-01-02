// A text box with "/" commands: the menu over it, what a chosen command does, and the panel's way to it.
import {Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject, type TextareaHTMLAttributes} from 'react';
import {createPortal} from 'react-dom';
import type {CliCommand} from '../../shared/app-api.js';
import {useApp, useWords} from '../core/context.js';
import {dict} from '../i18n/dict.js';
import {common} from '../i18n/common.js';
import {carry} from '../project/logic.js';
import {UsageCard} from '../usage/usage-dock.js';
import {COMMANDS, commandIn, commandParts, commandsFor, isEntry, matchCommands, restOf, type Command, type CommandId, type Place} from './commands.js';
import {addSource, announce, focusSource, type CliSourceState, type Source} from './command-store.js';
import {Button, Modal} from './index.js';

export const commandWords = dict({
  title: '명령어', list: '명령어 목록', unavailable: '지금은 쓸 수 없는 명령어예요.',
  common: '어디서나', screen: '이 화면', cli: 'CLI 전용', chat: 'Chat', work: 'Work',
  cliFailed: '목록을 읽지 못했어요.', cliRetry: '다시 읽기',
  hint: '입력칸 맨 앞에 /를 적으면 지금 쓸 수 있는 명령어가 나와요. 명령어는 AI에게 보내지 않아요.',
}, {
  title: 'Commands', list: 'Command list', unavailable: 'This command cannot be used right now.',
  common: 'Everywhere', screen: 'This screen', cli: 'This CLI only', chat: 'Chat', work: 'Work',
  cliFailed: 'Could not load commands.', cliRetry: 'Reload',
  hint: 'Type / first in a text box to see what can run now. Commands are not sent to the AI.',
});

/** /work: the text goes to the goal box of the project worked on last, or waits for the next one opened. */
export function useToWork() {
  const {navigate, projects, lastWork} = useApp();
  return (text: string) => {
    if (text.trim()) carry(text);
    const last = 'project' in lastWork ? lastWork.project : undefined, list = projects.items ?? [];
    const project = list.some(p => p.id === last) ? last : list.length === 1 ? list[0]!.id : undefined;
    navigate(project ? {view: 'project', project} : {view: 'work'});
  };
}

/** Set by /new: the fresh chat takes the focus. */
let focusNext = false;

export type CliRunMeta = {fromPanel: boolean; multiline: boolean; raw: string};

const isAlreadyFilled = (command: Command, text: string) => {
  if (!command.cliName) return false;
  const typed = commandParts(text);
  return !!typed && typed.spaced && typed.name === command.cliName.toLowerCase();
};

export function useCommandBox({place, can, draft, setDraft, run, shown, room, extra, cli, runCli, unknownNote}: {
  place: Place; can: readonly CommandId[]; draft: string;
  setDraft(value: string): void; run(id: CommandId, text: string): void; shown: boolean; room: number;
  extra?: readonly Command[]; cli?: CliSourceState;
  runCli?: (command: CliCommand, meta: CliRunMeta) => void;
  unknownNote?: (draft: string) => string | null;
}) {
  const {lang, navigate} = useApp();
  const base = commandsFor(place, can);
  const list: readonly Command[] = extra?.length ? [...base, ...extra] : base;
  const area = useRef<HTMLTextAreaElement>(null);
  const caretTarget = useRef<string | null>(null);
  const [dialog, setDialog] = useState<'usage' | 'help' | null>(null);
  const [key] = useState(() => ({}));

  function act(command: Command, text: string) {
    if (command.group === 'cli') return;
    const id = command.id as CommandId;
    if (id === 'models' || id === 'settings') return navigate({view: id});
    // A dialog gives the focus back to where it was.
    if (id === 'usage' || id === 'help' || id === 'stop') area.current?.focus();
    if (id === 'usage' || id === 'help') return setDialog(id);
    if (id === 'new') focusNext = true;
    run(id, text);
  }
  function fillCli(command: Command) {
    const value = `/${command.cliName!} `;
    caretTarget.current = value;
    setDraft(value);
    area.current?.focus();
  }
  /** Chosen in the menu, or typed whole: RackMon commands clear draft; CLI commands fill or send per hint rule. */
  function enter(command: Command, text: string, raw = draft) {
    if (command.group === 'cli') {
      const filled = isAlreadyFilled(command, raw);
      if (command.hint && !filled) return fillCli(command);
      const typed = commandParts(raw);
      const args = filled ? (typed?.rest ?? '') : '';
      const multiline = filled ? !!typed?.multiline : false;
      runCli?.({name: command.cliName!, args}, {fromPanel: false, multiline, raw});
      return;
    }
    setDraft('');
    act(command, text);
  }
  /** Clicked in the panel. Only a bare command being typed goes; whatever else is written stays, and /work takes it along. */
  function choose(command: Command) {
    if (command.group === 'cli') {
      const filled = isAlreadyFilled(command, draft);
      if (command.hint && !filled) return fillCli(command);
      const typed = commandParts(draft);
      const args = filled ? (typed?.rest ?? '') : '';
      const multiline = filled ? !!typed?.multiline : false;
      runCli?.({name: command.cliName!, args}, {fromPanel: true, multiline, raw: draft});
      return;
    }
    const spent = isEntry(draft, list, lang) && !restOf(draft), found = commandIn(draft, list);
    const typed = found && found !== 'unavailable' && found.command.id === command.id ? found.rest : spent ? '' : draft;
    if (spent || command.takesText) setDraft('');
    act(command, command.takesText ? typed : '');
  }
  /** true: the draft was a command. It ran, or cannot run now; either way nothing else is to be sent. */
  function take(text: string) {
    const found = commandIn(text, list);
    if (!found) return false;
    if (found === 'unavailable') return true;
    if (found.command.group === 'cli') {
      const typed = commandParts(text);
      runCli?.({name: found.command.cliName!, args: found.rest}, {fromPanel: false, multiline: !!typed?.multiline, raw: text});
      return true;
    }
    enter(found.command, found.rest, text);
    return true;
  }

  const source = useRef<Source>(null);
  source.current = {room, list, cli, choose};
  useEffect(() => {if (shown) return addSource(key, () => source.current!);}, [shown]);
  useEffect(() => {if (shown) announce();});

  return {list, area, caretTarget, shown, key, take, enter, cli, unknownNote,
    dialogs: shown && (dialog === 'usage' ? <UsageCard onClose={() => setDialog(null)} />
      : dialog === 'help' && <Help onClose={() => setDialog(null)} />)};
}
export type CommandBox = ReturnType<typeof useCommandBox>;

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value'> & {box: CommandBox; value: string};
/** A textarea that stays a combobox: its menu opens only while it holds a command. */
export function CommandTextarea({box, value, onChange, onKeyDown, onFocus, onBlur, ...props}: Props) {
  const {lang} = useApp(), t = useWords(commandWords), id = useId();
  const [focused, setFocused] = useState(false), [at, setAt] = useState(0), [closed, setClosed] = useState<string>();
  const matches = matchCommands(value, box.list, lang);
  const unavailable = !matches.length && commandIn(value, box.list) === 'unavailable';
  const unknown = !matches.length && !unavailable ? (box.unknownNote?.(value) ?? null) : null;
  const cliError = box.cli?.status === 'error';
  const shown = focused && box.shown && closed !== value && (matches.length > 0 || unavailable || !!unknown);
  const open = shown && matches.length > 0, active = Math.max(0, Math.min(at, matches.length - 1));
  useLayoutEffect(() => {
    setAt(0);
    if (box.caretTarget.current !== null && box.caretTarget.current === value) {
      const pos = value.length;
      box.caretTarget.current = null;
      const el = box.area.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    }
  }, [value]);
  useEffect(() => {
    if (!focusNext || !box.shown) return;
    focusNext = false;
    box.area.current?.focus();
  }, [box.shown]);
  const pick = (command: Command) => box.enter(command, restOf(value), value);

  function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
    // A Korean syllable still being composed keeps its keys. Safari says so only by the key code.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (open) {
      const plain = !event.shiftKey && !event.altKey;
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && plain && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        return setAt((active + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
      }
      // With Ctrl or ⌘ too: the key that starts a work must not start one whose text is a command.
      if (plain && (event.key === 'Enter' || event.key === 'Tab' && !event.ctrlKey && !event.metaKey)) {
        event.preventDefault();
        const picked = matches[active]!;
        if (event.key === 'Tab' && picked.group === 'cli' && picked.hint && isAlreadyFilled(picked, value)) {
          return setClosed(value);
        }
        return pick(picked);
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        return setClosed(value);
      }
    }
    onKeyDown?.(event);
  }

  return <>
    <textarea {...props} ref={box.area} value={value} role="combobox" aria-autocomplete="list" aria-expanded={open}
      aria-controls={open ? id : undefined} aria-activedescendant={open ? id + active : undefined}
      // A closed dialog gives the focus back while React is drawing, and no focus event arrives; typing tells it too.
      onChange={event => {setFocused(true); setClosed(undefined); onChange?.(event);}} onKeyDown={keys}
      onFocus={event => {setFocused(true); focusSource(box.key); onFocus?.(event);}}
      onBlur={event => {setFocused(false); onBlur?.(event);}} />
    {shown && <Popup area={box.area} active={active}>
      <ul id={id} role="listbox" aria-label={t.list} hidden={!open}>{matches.map((command, i) => {
        const prev = matches[i - 1];
        const header = command.group === 'cli' && prev?.group !== 'cli'
          ? (box.cli?.label ?? t.cli)
          : command.group !== 'cli' && prev?.group === 'cli'
            ? t.title : null;
        return <Fragment key={command.id}>
          {header && <li role="presentation" className="cmd-menu-group">{header}</li>}
          <li id={id + i} role="option" aria-selected={i === active} onMouseMove={() => setAt(i)} onClick={() => pick(command)}>
            <span className="cmd-name">/{command.name[lang]}</span>
            {command.hint && <span className="cmd-hint mute sm" title={command.hint}>{command.hint}</span>}
            <span className="cmd-about mute sm" title={command.about[lang] || undefined}>{command.about[lang]}</span>
          </li>
        </Fragment>;
      })}</ul>
      {unavailable && <div role="status" className="cmd-none mute sm">{t.unavailable}</div>}
      {unknown && <div role="status" className="cmd-none mute sm">{unknown}</div>}
      {cliError && (open || !!unknown) && <div className="cmd-menu-err">
        <div className="cmd-menu-group">{box.cli!.label}</div>
        <div className="bar">
          <span role="status" className="mute sm grow">{t.cliFailed}</span>
          {box.cli?.retry && <button type="button" className="sec sm" onClick={() => box.cli?.retry?.()}>{t.cliRetry}</button>}
        </div>
      </div>}
    </Popup>}
    {box.dialogs}
  </>;
}

/** Above the box; below it only where there is no room above. Outside the screen, so nothing cuts it off. */
function Popup({area, active, children}: {area: RefObject<HTMLTextAreaElement | null>; active: number; children: React.ReactNode}) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const place = () => {
      const field = area.current, element = popup.current;
      if (!field || !element) return;
      const frame = (field.closest('.comp, .prj-comp') ?? field).getBoundingClientRect();
      const width = Math.min(420, innerWidth - 16, Math.max(frame.width, 280));
      element.style.width = width + 'px';
      element.style.left = Math.max(8, Math.min(frame.left, innerWidth - width - 8)) + 'px';
      const above = frame.top - 14, below = innerHeight - frame.bottom - 14;
      const up = above >= Math.min(element.scrollHeight + 2, 200) || above >= below;
      element.style.top = up ? '' : frame.bottom + 6 + 'px';
      element.style.bottom = up ? innerHeight - frame.top + 6 + 'px' : '';
      element.style.maxHeight = Math.max(0, up ? above : below) + 'px';
    };
    place();
    addEventListener('resize', place);
    addEventListener('scroll', place, true);
    return () => {removeEventListener('resize', place); removeEventListener('scroll', place, true);};
  });
  useEffect(() => {popup.current?.querySelector('[aria-selected=true]')?.scrollIntoView({block: 'nearest'});}, [active]);
  // A press here must not take the focus from the textarea.
  return createPortal(<div ref={popup} className="cmd-menu" onMouseDown={event => event.preventDefault()}>{children}</div>, document.body);
}

/** /help: every command, whether it can run here or not, by where it works. */
function Help({onClose}: {onClose(): void}) {
  const {lang} = useApp(), t = useWords(commandWords), shared = useWords(common), other = lang === 'ko' ? 'en' : 'ko';
  const groups = [[t.common, COMMANDS.filter(c => !c.place)], [t.chat, COMMANDS.filter(c => c.place === 'chat')],
    [t.work, COMMANDS.filter(c => c.place === 'work')]] as const;
  return <Modal title={t.title} onClose={onClose}>
    <div className="cmd-help">{groups.map(([name, list]) => <section key={name}>
      <h3>{name}</h3>
      <ul>{list.map(command => <li key={command.name.en}>
        <span className="cmd-name">/{command.name[lang]}</span><span className="mute sm">/{command.name[other]}</span>
        <span className="sm">{command.about[lang]}</span>
      </li>)}</ul>
    </section>)}</div>
    <p className="mute sm">{t.hint}</p>
    <div className="bar"><span className="sp" /><Button kind="sec" onClick={onClose}>{shared.close}</Button></div>
  </Modal>;
}
