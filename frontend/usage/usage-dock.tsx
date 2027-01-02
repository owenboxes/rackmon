// Usage left, per AI: this PC's, and on click a card with every account. The AIs are whatever the server lists.
// place: 'list' is one row per AI in the left list, 'bar' icons side by side in the title bar while the list is shut.
import {useId, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject} from 'react';
import {createPortal} from 'react-dom';
import type {AccountLimit, AccountView, AiUsage} from '../../shared/app-api.js';
import type {ProviderId} from '../../shared/workplace.js';
import {useApp, useWords} from '../core/context.js';
import {relativeTime} from '../core/format.js';
import {useUsage, type Usage} from './data.js';
import {Glyph} from './glyph.js';
import {clockText, copilotEntry, dateText, fit, isMonthly, left, level, lowest, monthlyState, readTime, shown} from './logic.js';
import {useLogos} from './logos.js';
import {words} from './words.js';

const OLD = 600_000;

/** The AIs to show. Until the server answers, those the app already knows of, all unknown. */
export function useEntries(usage: Usage): AiUsage[] {
  const {snapshot} = useApp();
  const base = usage.read?.view.ais ?? (snapshot?.providers ?? []).map(({id, name}) => ({id, name, accounts: []}));
  const copilot = !base.some(ai => ai.id === 'copilot') ? copilotEntry(usage.read?.view.copilot) : null;
  return copilot ? [...base, copilot] : base;
}

/** One login of an AI in words and numbers, shared by the dock and the card. view is absent for an AI without any. */
export function useAccount(now: number) {
  const {auth, lang} = useApp(), t = useWords(words);
  return (ai: AiUsage, view: AccountView | undefined) => {
    const number = view?.number ?? 1;
    // Only the sign-in state says signed out, and it speaks for this PC alone.
    const off = number === 1 && auth.status[ai.id as ProviderId] === 'loggedOut';
    const limit = shown(view, now);
    const monthly = isMonthly(limit) ? monthlyState(limit.monthly, now) : null;
    const five = off ? null : monthly
      ? (monthly.kind === 'unlimited' ? 100 : monthly.kind === 'percent' ? (monthly.over ? 0 : monthly.percent) : null)
      : left(limit.fivehour, now);
    const week = off ? null : monthly
      ? (monthly.kind === 'unlimited' ? 100 : monthly.kind === 'percent' ? (monthly.over ? 0 : monthly.percent) : null)
      : left(limit.weekly, now);
    const readable = !off && !!view?.limits.some(l => lowest(l, now) !== Infinity);
    const account = number === 1 ? t.thisPc : t.account(number);
    // What the dots show, in words. Before the first answer nothing is listed, so nothing is claimed.
    const other = ai.accounts.find(a => a.inUse && a.number !== number);
    const count = [other ? t.using(other.number === 1 ? t.thisPc : t.account(other.number)) : '',
      ai.accounts.length ? t.accounts(ai.accounts.length) : ''];
    const group = (l: AccountLimit) => l.name ?? (l.rest ? t.other : '');
    const amounts = (l: AccountLimit) => {
      if (isMonthly(l)) {
        const state = monthlyState(l.monthly, now);
        if (state.kind === 'unlimited') return t.unlimitedWindow(t.monthly);
        if (state.kind === 'percent') return state.over ? t.usedUpWindow(t.monthly) : t.percent(t.monthly, state.percent);
        return t.unknownWindow(t.monthly);
      }
      return ([['fivehour', t.fivehour], ['weekly', t.weekly]] as const).map(([key, window]) => {
        const percent = left(l[key], now);
        return percent === null ? t.unknownWindow(window) : t.percent(window, percent);
      }).join(', ');
    };
    const until = view?.blockedUntil;
    const blocked = until === undefined || (until !== null && Date.parse(until) <= now) ? ''
      : until === null ? t.blocked : t.blockedUntil(clockText(until, now, lang));
    const ago = (at: number) => t.readAgo(relativeTime(at, now, lang));
    const oldest = readTime(limit), old = readable && oldest !== null && now - oldest >= OLD;
    // The shown limit comes first.
    const amountsOfAll = view && readable
      ? [limit, ...view.limits.filter(l => l !== limit)].map(l => `${group(l)} ${amounts(l)}`.trim()).join('. ') : t.unknownUsage;
    const spoken = off ? t.signedOut : [amountsOfAll, blocked, view?.inUse ? t.inUse : '', old ? ago(oldest) : ''].filter(Boolean).join(', ');
    const resets = monthly
      ? (monthly.kind !== 'unknown' ? monthly.resetsAt : null)
      : (five !== null && limit.fivehour && 'usedPercent' in limit.fivehour ? limit.fivehour.resetsAt : null);
    const resetLabel = resets ? (monthly ? dateText(resets, lang) : clockText(resets, now, lang)) : null;
    const value = off ? t.signedOut : !readable ? t.unknownUsage
      : monthly ? (monthly.kind === 'unlimited' ? t.unlimited : monthly.kind === 'percent' ? (monthly.over ? t.usedUp : monthly.percent + '%') : t.unknownUsage)
      : (five === null ? t.unknownWindow(t.fivehour) : five + '%');
    return {off, five, week, account, group, amounts, blocked, ago,
      label: [view ? `${ai.name}, ${account}: ${spoken}` : `${ai.name}: ${spoken}`, ...count].filter(Boolean).join(', '),
      // The short texts of a row in the left list.
      value,
      note: off ? '' : blocked || (resetLabel ? t.refills(resetLabel) : ''),
      age: old ? relativeTime(oldest, now, lang) : '',
      // For the order when not everything fits: blocked has nothing left, unknown comes last.
      least: off ? Infinity : blocked ? 0 : lowest(limit, now)};
  };
}

const thisPc = (ai: AiUsage) => ai.accounts.find(a => a.number === 1) ?? ai.accounts[0];
const MORE = '+';

export function UsageDock({place}: {place: 'list' | 'bar'}) {
  const {api} = useApp(), t = useWords(words);
  const usage = useUsage(api), describe = useAccount(usage.now), ais = useEntries(usage), logos = useLogos(api);
  const [open, setOpen] = useState<{anchor: HTMLButtonElement; key: string} | null>(null);
  const dock = useRef<HTMLDivElement>(null), card = useId();
  const {rows, hidden} = fit(ais.map(ai => ({ai, d: describe(ai, thisPc(ai))})), row => row.d.least);
  const button = (key: string) => ({type: 'button' as const, className: 'usage-btn', 'aria-haspopup': 'dialog' as const,
    'aria-expanded': open?.key === key, 'aria-controls': open?.key === key ? card : undefined,
    onClick: (event: MouseEvent<HTMLButtonElement>) => setOpen({anchor: event.currentTarget, key})});

  return <div ref={dock} className={'usage-dock usage-' + place} role="group" aria-label={t.title}>
    {rows.map(({ai, d}) => <button key={ai.id} {...button(ai.id)} data-usage={ai.id} data-blocked={d.blocked && !d.off ? '' : undefined}
      aria-label={d.label} title={d.label}>
      <Glyph id={ai.id} name={ai.name} logo={logos.get(ai.id)} five={d.five} week={d.week} accounts={ai.accounts}
        off={d.off} blocked={!!d.blocked} size={place === 'list' ? 34 : 30} />
      {place === 'list' && <>
        <span className="usage-who"><span className="usage-title">{ai.name}</span>
          {d.note && <span className="usage-note">{d.note}</span>}</span>
        <span className="usage-value-text"><span className="usage-text">{d.value}</span>
          {d.age && <span className="usage-age">{d.age}</span>}</span>
      </>}
    </button>)}
    {hidden > 0 && <button {...button(MORE)} data-more aria-label={t.showAll(hidden)} title={t.showAll(hidden)}>
      {place === 'list' ? <span className="usage-all">{t.showAll(hidden)}</span> : '+' + hidden}
    </button>}
    {open && <Card id={card} anchor={open.anchor} dock={dock} place={place} ais={ais} usage={usage} onClose={() => setOpen(null)} />}
  </div>;
}

/** The same card without a row that opened it, in the middle of the window: /usage. */
export function UsageCard({onClose}: {onClose(): void}) {
  const {api} = useApp(), usage = useUsage(api), ais = useEntries(usage), id = useId();
  return <Card id={id} ais={ais} usage={usage} onClose={onClose} />;
}

function Card({id, anchor, dock, place, ais, usage, onClose}: {id: string; anchor?: HTMLButtonElement; dock?: RefObject<HTMLDivElement | null>;
  place?: 'list' | 'bar'; ais: AiUsage[]; usage: Usage; onClose(): void}) {
  const {api, lang} = useApp(), t = useWords(words), describe = useAccount(usage.now), logos = useLogos(api);
  const dialog = useRef<HTMLDialogElement>(null), outside = useRef(false), heading = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    // The row that opened it can leave the first four while the card is open.
    // Without one, the dialog gives the focus back by itself.
    return () => {element.close(); (anchor?.isConnected ? anchor : dock?.current?.querySelector('button'))?.focus();};
  }, []);
  // Above the list's rows, or below the title bar button. A phone's style sheet ignores this and uses the full width.
  useLayoutEffect(() => {
    const move = () => {
      const element = dialog.current!, size = element.getBoundingClientRect();
      const from = (place === 'list' ? dock!.current! : anchor?.isConnected ? anchor : dock?.current)?.getBoundingClientRect();
      const x = from ? from.left : (innerWidth - size.width) / 2;
      const y = !from ? (innerHeight - size.height) / 2 : place === 'list' ? from.top - size.height - 8 : from.bottom + 8;
      element.style.setProperty('--usage-x', Math.max(8, Math.min(x, innerWidth - size.width - 8)) + 'px');
      element.style.setProperty('--usage-y', Math.max(8, Math.min(y, innerHeight - size.height - 8)) + 'px');
    };
    move();
    addEventListener('resize', move);
    return () => removeEventListener('resize', move);
  });
  const beyond = (event: MouseEvent<HTMLDialogElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return event.target === event.currentTarget &&
      (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
  };

  // Events stop here: a portal would otherwise pass them on to whatever holds the dock.
  return createPortal(<dialog ref={dialog} id={id} className="usage-card" aria-labelledby={heading}
    onCancel={event => {event.preventDefault(); onClose();}}
    onKeyDown={event => {event.stopPropagation(); if (event.key === 'Escape') {event.preventDefault(); onClose();}}}
    onMouseDown={event => {outside.current = beyond(event);}}
    onClick={event => {event.stopPropagation(); if (outside.current && beyond(event)) onClose();}}>
    <div className="usage-head"><h3 id={heading}>{t.title}</h3>
      {usage.read && <span className="mute">{relativeTime(usage.read.at, usage.now, lang)}</span>}
      <button type="button" className="usage-close" onClick={onClose}>{t.close}</button></div>
    {usage.error !== undefined && <p role="status" className="usage-failed note">{t.failed}</p>}
    <ul>{ais.flatMap(ai => (ai.accounts.length ? ai.accounts : [undefined]).map(view => {
      const d = describe(ai, view), number = view?.number ?? 1;
      return <li className="usage-row" key={ai.id + number} data-usage={ai.id} data-account={number}>
        <Glyph id={ai.id} name={ai.name} logo={logos.get(ai.id)} five={d.five} week={d.week} off={d.off} blocked={!!d.blocked} size={34} />
        <div className="usage-name"><span>{view ? `${ai.name} · ${d.account}` : ai.name}</span>{view?.inUse && <em>{t.inUse}</em>}</div>
        <div className="usage-lines">
          {d.off ? <div>{t.signedOut}</div> : !view?.limits.length ? <div>{t.unknownUsage}</div>
            : view.limits.map(limit => <Lines key={d.group(limit)} limit={limit} now={usage.now}
              title={d.group(limit)} amounts={d.amounts(limit)} ago={d.ago} />)}
          {d.blocked && !d.off && <div className="err">{d.blocked}</div>}
        </div>
      </li>;
    }))}</ul>
  </dialog>, document.body);
}

function Lines({title, amounts, limit, now, ago}: {title: string; amounts: string; limit: AccountLimit; now: number; ago(at: number): string}) {
  const {lang} = useApp(), t = useWords(words);
  const at = readTime(limit);
  if (isMonthly(limit)) {
    const state = monthlyState(limit.monthly, now);
    const reset = state.kind !== 'unknown' && state.resetsAt ? t.resetDate(t.monthly, dateText(state.resetsAt, lang)) : null;
    const ran = limit.monthly !== null && state.kind === 'unknown';
    return <div className="usage-limit">
      <div>{title && <b>{title} </b>}{at === null ? t.never : amounts}</div>
      {reset && <div>{reset}</div>}
      {ran && <div>{t.expired}</div>}
      {at !== null && <div className="usage-read">{ago(at)}</div>}
    </div>;
  }
  const numbers = [left(limit.fivehour, now), left(limit.weekly, now)];
  const resets = ([['fivehour', t.fivehour], ['weekly', t.weekly]] as const).flatMap(([key, name], i) => {
    const window = limit[key], percent = numbers[i];
    // The 5-hour reset always; the weekly one once it runs low.
    if (percent === null || percent === undefined || (key === 'weekly' && level(percent) === 'normal')) return [];
    return window && 'usedPercent' in window && window.resetsAt ? [t.reset(name, clockText(window.resetsAt, now, lang))] : [];
  });
  const ran = [limit.fivehour, limit.weekly].some((w, i) => w !== null && numbers[i] === null);
  return <div className="usage-limit">
    <div>{title && <b>{title} </b>}{at === null ? t.never : amounts}</div>
    {resets.map(line => <div key={line}>{line}</div>)}
    {ran && <div>{t.expired}</div>}
    {at !== null && <div className="usage-read">{ago(at)}</div>}
  </div>;
}
