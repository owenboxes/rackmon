// A button with a list under it. Escape or a press outside closes it, and the focus goes back to the button.
import {useEffect, useId, useRef, useState, type ReactNode} from 'react';

export function Menu({label, kind, disabled, children}: {
  label: string; kind: 'pri' | 'sec'; disabled?: boolean;
  /** The buttons of the list; close shuts it after one of them has done its work. */
  children(close: () => void): ReactNode;
}) {
  const [open, setOpen] = useState(false), id = useId();
  const root = useRef<HTMLSpanElement>(null), trigger = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
    const outside = (event: PointerEvent) => {if (!root.current?.contains(event.target as Node)) close();};
    addEventListener('pointerdown', outside);
    return () => removeEventListener('pointerdown', outside);
  }, [open]);

  return <span className="tb-menu" ref={root}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !open) return;
      event.stopPropagation();
      close();
      trigger.current?.focus();
    }}
    onBlur={event => {if (event.relatedTarget && !root.current?.contains(event.relatedTarget as Node)) close();}}>
    <button type="button" ref={trigger} className={kind} disabled={disabled} aria-haspopup="true" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(!open)}>{label}</button>
    {/* The button has the focus back before the item does its work, so a dialog it opens can return it there. */}
    {open && <div className="tb-list" id={id} ref={list} role="group" aria-label={label}>{children(() => {trigger.current?.focus(); close();})}</div>}
  </span>;
}

export function MenuItem({title, text, pressed, disabled, onClick}: {title: string; text?: string | undefined; pressed?: boolean; disabled?: boolean; onClick(): void}) {
  // The explanation describes the item; its name is the title alone.
  const name = useId(), about = useId();
  return <button type="button" aria-labelledby={name} {...(text ? {'aria-describedby': about} : {})}
    {...(pressed === undefined ? {} : {'aria-pressed': pressed})} disabled={disabled} onClick={onClick}>
    <span id={name}>{title}</span>{text && <small id={about}>{text}</small>}
  </button>;
}
