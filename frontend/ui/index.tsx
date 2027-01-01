// The few pieces every screen uses. All are native controls, so the keyboard works without extra code.
import {createElement, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type FormEvent, type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {useApp, useWords} from '../core/context.js';
import {errorText} from '../core/client.js';
import {folderBridge} from '../core/desktop.js';
import {money, relativeTime, type StatusKind} from '../core/format.js';
import {common} from '../i18n/common.js';

export function Button({kind = 'plain', className = '', ...props}: ButtonHTMLAttributes<HTMLButtonElement> & {kind?: 'pri' | 'sec' | 'plain'}) {
  return <button type="button" {...props} className={`${kind === 'plain' ? '' : kind} ${className}`.trim() || undefined} />;
}
export function Switch({label, checked, onChange, disabled}: {label: ReactNode; checked: boolean; onChange(value: boolean): void; disabled?: boolean}) {
  return <label className="sw"><input type="checkbox" role="switch" checked={checked} disabled={disabled}
    onChange={event => onChange(event.target.checked)} />{label}</label>;
}
/** Opens the folder dialog of the desktop app, and is absent without it. picked is not called after Cancel. */
export function FolderButton({start, picked, failed: broke, kind = 'sec'}:
  {start?: string; picked(folder: string): void; failed?(): void; kind?: 'pri' | 'sec'}) {
  const bridge = folderBridge(), words = useWords(common), [failed, setFailed] = useState(false);
  // The button stays enabled while the dialog is open: a disabled button would lose the focus.
  const button = useRef<HTMLButtonElement>(null), open = useRef(false), latest = useRef(picked);
  latest.current = picked;
  if (!bridge) return null;
  async function pick() {
    if (open.current) return;
    open.current = true;
    setFailed(false);
    try {
      const folder = await bridge!.pickFolder(start ? {start} : {});
      if (folder !== null && button.current) latest.current(folder);
    } catch {setFailed(true); broke?.();}
    finally {
      open.current = false;
      button.current?.focus();
    }
  }
  return <div className="bar">
    <button type="button" className={kind} ref={button} onClick={() => void pick()}>{words.chooseFolder}</button>
    {failed && <span role="alert" className="err sm">{words.pickFailed}</span>}
  </div>;
}
export type Option = {value: string; label: string; disabled?: boolean; title?: string};
export function Select({label, value, options, onChange, disabled, title, children, prefix}:
  {label: string; value: string; options: Option[]; onChange(value: string): void; disabled?: boolean; title?: string; children?: ReactNode; prefix?: string}) {
  const select = <select aria-label={label} title={title} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
    <button type="button" className="select-face">{createElement('selectedcontent')}</button>
    {options.map(o => <option key={o.value} value={o.value} title={o.title} disabled={o.disabled}>{o.label}</option>)}{children}</select>;
  return prefix ? <label className="select-prefix" data-disabled={disabled || undefined}><span className="select-prefix-name" aria-hidden="true">{prefix}</span>{select}</label> : select;
}
/** A row whose body opens in place. */
export function EditRow({label, summary, action, children}: {label: ReactNode; summary?: ReactNode; action?: string; children: ReactNode}) {
  const [open, setOpen] = useState(false), words = useWords(common), body = useId();
  return <div>
    <div className="row"><div className="grow">{label} <span className="mute sm">{summary}</span></div>
      <Button aria-expanded={open} aria-controls={body} onClick={() => setOpen(!open)}>{open ? words.close : action ?? words.edit}</Button></div>
    {open && <div className="edit" id={body}>{children}</div>}
  </div>;
}
export const Status = ({kind, children}: {kind: StatusKind; children: ReactNode}) => <span className={'st ' + kind}>{children}</span>;
export const Empty = ({children}: {children: ReactNode}) => <div className="row mute">{children}</div>;
export function Failed({error, retry}: {error: unknown; retry?: () => void}) {
  const {lang} = useApp(), words = useWords(common);
  return <div role="alert" className="failed"><span className="err">{errorText(error, lang)}</span>
    {retry && <Button kind="sec" onClick={retry}>{words.retry}</Button>}</div>;
}
export function Time({at}: {at: string | number}) {
  const {lang} = useApp();
  if (Number.isNaN(new Date(at).getTime())) return null;
  return <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString(lang)}>{relativeTime(at, Date.now(), lang)}</time>;
}
/** partial: the real cost is at least this. */
export function Money({usd, partial}: {usd: number; partial?: boolean}) {
  const words = useWords(common);
  return <span>{partial ? words.atLeast(money(usd)) : money(usd)}</span>;
}

export function Modal({title, onClose, children}: {title: string; onClose(): void; children: ReactNode}) {
  const dialog = useRef<HTMLDialogElement>(null), heading = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  // Outside the screen that opened it, so that screen's styles do not reach in.
  return createPortal(<dialog ref={dialog} aria-labelledby={heading} onCancel={event => {event.preventDefault(); onClose();}}>
    <h2 id={heading}>{title}</h2>{children}</dialog>, document.body);
}
/** A form that stays filled and shows why when its action fails. */
export function Form({submit, onDone, onCancel, label, disabled, children}:
  {submit(): Promise<unknown>; onDone(): void; onCancel(): void; label: string; disabled?: boolean; children?: ReactNode}) {
  const {lang} = useApp(), words = useWords(common);
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>(null);
  async function run(event: FormEvent) {
    event.preventDefault();
    if (busy || disabled) return;
    setBusy(true);
    setError(null);
    try {await submit(); onDone();}
    catch (failure) {setError(failure); setBusy(false);}
  }
  return <form className="stack" onSubmit={run} onKeyDown={event => {if (event.key === 'Escape') {event.preventDefault(); event.stopPropagation(); onCancel();}}}>
    {children}
    {error !== null && <div role="alert" className="err sm">{errorText(error, lang)}</div>}
    <div className="bar"><span className="sp" /><Button onClick={onCancel}>{words.cancel}</Button>
      <button type="submit" className="pri" disabled={busy || disabled}>{label}</button></div>
  </form>;
}
export function Confirm({title, body, action, run, onClose}:
  {title: string; body: ReactNode; action: string; run(): Promise<unknown>; onClose(): void}) {
  return <Modal title={title} onClose={onClose}><Form submit={run} onDone={onClose} onCancel={onClose} label={action}>
    <p className="mute">{body}</p></Form></Modal>;
}
/** A list row with its own rare actions behind one button. */
/** Something here waits for the user: a warn-coloured dot, and the word for screen readers. */
export const Waiting = ({word}: {word: string}) => <span className="aw-wait"><span className="dot wait" aria-hidden="true" /><span className="hidden-text">{word}</span></span>;
export function RowMenu({name, icon, current, waiting, open, actions, children}: {name: string; icon?: ReactNode; current?: boolean; waiting?: string; open(): void;
  actions: {label: string; run(): void}[]; children?: ReactNode}) {
  const [shown, setShown] = useState(false), words = useWords(common);
  return <div className="item" onKeyDown={event => {if (event.key === 'Escape' && shown) {event.preventDefault(); event.stopPropagation(); setShown(false);}}}>
    <div className="bar tight"><button type="button" className={'grow' + (current ? ' cur' : '')} aria-current={current ? 'page' : undefined}
      title={name} onClick={open}>{icon}<span className="aw-label">{name}</span>{waiting && <Waiting word={waiting} />}</button>
      <button type="button" className="more" aria-expanded={shown} aria-label={words.menu(name)} onClick={() => setShown(!shown)}>⋯</button></div>
    {shown && <div className="actions">{actions.map(a => <Button key={a.label} className="sm" onClick={() => {setShown(false); a.run();}}>{a.label}</Button>)}</div>}
    {children}
  </div>;
}
/** Renaming in place: Enter saves, Escape leaves it as it was. */
export function InlineName({label, value, save, onClose}: {label: string; value: string; save(value: string): Promise<unknown>; onClose(): void}) {
  const [text, setText] = useState(value), words = useWords(common);
  return <Form submit={() => save(text)} onDone={onClose} onCancel={onClose} label={words.save}>
    <input autoFocus aria-label={label} maxLength={80} value={text} onChange={event => setText(event.target.value)} />
  </Form>;
}
