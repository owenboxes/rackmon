// The commands kept in sight at the right of the screens that have a command box. Where the window is too narrow for
// it beside the content, it folds by itself and opens over the content; that does not change the remembered choice.
import {useEffect, useRef, useState, type MouseEvent} from 'react';
import {useApp, useWords} from '../core/context.js';
import {commandWords} from './command-box.js';
import {keep, useKept, useSource} from './command-store.js';
import {Icon} from './icons.js';

/** As wide as the style sheet makes it. */
const PANEL = 232;

/** side: the width the left list takes; null on a phone. screen: what is on view, to close an opened panel on leaving it. */
export function useCommandPanel(side: number | null, screen: string) {
  const source = useSource(), kept = useKept();
  const [width, setWidth] = useState(() => innerWidth), [over, setOver] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const read = () => setWidth(innerWidth);
    addEventListener('resize', read);
    return () => removeEventListener('resize', read);
  }, []);
  const narrow = side === null || !source || width - side < source.room + PANEL;
  useEffect(() => {setOver(false);}, [screen, narrow]);
  return {
    source, narrow, opener,
    open: !!source && (narrow ? over : kept),
    close: () => setOver(false),
    toggle: (event: MouseEvent<HTMLButtonElement>) => {
      opener.current = event.currentTarget;
      if (narrow) setOver(!over); else keep(!kept);
    },
  };
}
export type CommandPanelState = ReturnType<typeof useCommandPanel>;

export function CommandToggle({panel}: {panel: CommandPanelState}) {
  const t = useWords(commandWords);
  if (!panel.source) return null;
  return <button type="button" className="aw-ib aw-cmd-toggle" aria-label={t.title} title={t.title} aria-expanded={panel.open}
    onClick={panel.toggle}><Icon name="commands" /></button>;
}

export function CommandPanel({panel}: {panel: CommandPanelState}) {
  const {lang} = useApp(), t = useWords(commandWords), {source, narrow, open} = panel;
  const aside = useRef<HTMLElement>(null), over = open && narrow;
  useEffect(() => {
    if (!over) return;
    aside.current?.querySelector('button')?.focus();
    // Before the other listeners of Escape (the phone's sheet and list), which leave a handled key alone.
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      panel.close();
      panel.opener.current?.focus();
    };
    const press = (event: PointerEvent) => {
      const at = event.target as HTMLElement;
      if (!aside.current?.contains(at) && !at.closest('.aw-cmd-toggle')) panel.close();
    };
    addEventListener('keydown', key, true);
    addEventListener('pointerdown', press, true);
    return () => {removeEventListener('keydown', key, true); removeEventListener('pointerdown', press, true);};
  }, [over]);
  if (!open || !source) return null;
  const groups = (['common', 'screen', 'cli'] as const).map(group => {
    const list = source.list.filter(command => command.group === group);
    const failed = group === 'cli' && source.cli?.status === 'error';
    const label = group === 'cli' ? (source.cli?.label ?? t.cli) : t[group];
    return {group, label, list, failed};
  }).filter(g => g.list.length > 0 || g.failed);
  return <aside ref={aside} className={over ? 'cmd-panel over' : 'cmd-panel'} aria-label={t.title}>
    <h2>{t.title}</h2>
    {groups.map(({group, label, list, failed}) => <div key={group} className="cmd-group">
      <h3>{label}</h3>
      {list.map(command => <button type="button" key={command.id} onClick={() => {panel.close(); source.choose(command);}}>
        <span className="cmd-head">
          <span className="cmd-name">/{command.name[lang]}</span>
          {command.hint && <span className="cmd-hint mute sm" title={command.hint}>{command.hint}</span>}
        </span>
        {command.about[lang] && <span className="cmd-about mute sm" title={command.about[lang]}>{command.about[lang]}</span>}
      </button>)}
      {failed && <div className="cmd-panel-err">
        <span role="status" className="mute sm">{t.cliFailed}</span>
        {source.cli?.retry && <button type="button" className="sec sm cmd-retry" onClick={() => source.cli?.retry?.()}>{t.cliRetry}</button>}
      </div>}
    </div>)}
  </aside>;
}
