// The back of the team rack: one unit per module, jacks on its sides and the cables between them. Work comes in and
// leaves on the left, results on the right. A cable is dragged from jack to jack, or picked from a list.
import {useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode} from 'react';
import type {Classify, PatchIssue} from '../../shared/patch.mjs';
import {useApp, useWords} from '../core/context.js';
import {parseFolders, patchTenant, type Draft} from '../team/logic.js';
import {Button, Confirm, Modal, Select} from '../ui/index.js';
import {ClassifySettings, type Models} from './classify-settings.js';
import {connect, disconnect, drawn, easyWiring, emptyWiring, isEmpty, jackId, removeModule, routes, targets, unreached,
  type Drawn, type Jack, type Point, type Wiring} from './logic.js';
import {cableName, explain, nodeName, outName, words} from './words.js';

type Places = {width: number; height: number; at: Record<string, Point>};
const cableKey = (c: Drawn) => `${c.from}|${c.out ?? ''}|${c.to}`;

/** Where every jack's middle is, measured by offsets so the turn animation does not move it. */
function measure(rack: HTMLElement): Places {
  const at: Places['at'] = {};
  for (const jack of rack.querySelectorAll<HTMLElement>('[data-jack]')) {
    let x = jack.offsetWidth / 2, y = jack.offsetHeight / 2;
    for (let node: HTMLElement | null = jack; node && node !== rack; node = node.offsetParent as HTMLElement | null) {
      x += node.offsetLeft;
      y += node.offsetTop;
    }
    at[jack.dataset.jack!] = {x: Math.round(x), y: Math.round(y)};
  }
  return {width: rack.clientWidth, height: rack.clientHeight, at};
}

/** Classifiers one after another read downwards. */
function inOrder(wiring: Wiring) {
  const depth = (id: string, seen: Set<string>): number => seen.has(id) ? 0 : Math.max(0, ...wiring.cables
    .filter(c => c.to === id && c.from.startsWith('classify:')).map(c => 1 + depth(c.from, new Set([...seen, id]))));
  return [...wiring.modules].sort((a, b) => depth(a.id, new Set()) - depth(b.id, new Set()));
}

export function PatchBoard({draft, disabled, issues, models, onChange}: {
  draft: Draft; disabled: boolean; issues: PatchIssue[]; models: Models; onChange(next: Wiring): void;
}) {
  const {lang} = useApp(), t = useWords(words);
  const wiring = draft.patch, keys = draft.teams.map(team => team.key), tenant = patchTenant(draft);
  const cables = drawn(wiring, keys), idle = new Set(unreached(wiring, keys));
  const teamName = (id: string) => draft.teams.find(team => team.key === id)?.name;
  const name = (id: string) => nodeName(wiring, id, lang, teamName);
  const title = (c: Drawn) => (c.normal ? t.normalCable : t.cable)(cableName(wiring, c, lang, teamName));

  const rack = useRef<HTMLDivElement>(null);
  const [places, setPlaces] = useState<Places>({width: 0, height: 0, at: {}});
  const remeasure = () => {
    if (!rack.current) return;
    const next = measure(rack.current);
    setPlaces(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
  };
  useLayoutEffect(remeasure);
  useEffect(() => {
    const watch = new ResizeObserver(remeasure);
    watch.observe(rack.current!);
    void document.fonts.ready.then(remeasure);
    return () => watch.disconnect();
  }, []);

  const [picked, setPicked] = useState<Jack | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [preset, setPreset] = useState<'plain' | 'easy' | null>(null);
  const change = (next: Wiring) => {if (!disabled) {setSelected(null); onChange(next);}};
  const link = (a: Jack, b: Jack) => {
    const [from, to] = a.side === 'out' ? [a, b] : [b, a];
    change(connect(wiring, from, to.node));
  };
  const unplug = (c: Drawn) => change(disconnect(wiring, wiring.cables.findIndex(x => x.from === c.from && (x.out ?? '') === (c.out ?? '') && x.to === c.to)));

  // ---- Dragging
  const press = useRef<{jack: Jack; x: number; y: number; moved: boolean} | null>(null), dragged = useRef(false);
  const [drag, setDrag] = useState<{jack: Jack; x: number; y: number} | null>(null);
  const lit = new Set(drag ? targets(wiring, tenant, drag.jack).map(jackId) : []);
  const drop = () => {press.current = null; setDrag(null);};
  useEffect(() => {
    if (!drag) return;
    const escape = (event: KeyboardEvent) => {if (event.key === 'Escape') {event.preventDefault(); event.stopPropagation(); drop();}};
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [drag !== null]);
  const handlers = (jack: Jack) => ({
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      dragged.current = false;
      if (disabled || event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      press.current = {jack, x: event.clientX, y: event.clientY, moved: false};
    },
    onPointerMove(event: PointerEvent) {
      const start = press.current;
      if (!start || !start.moved && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return;
      start.moved = dragged.current = true;
      const box = rack.current!.getBoundingClientRect();
      setDrag({jack: start.jack, x: event.clientX - box.left, y: event.clientY - box.top});
    },
    onPointerUp(event: PointerEvent) {
      const start = press.current;
      drop();
      if (!start?.moved) return;
      const id = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-jack]')?.dataset.jack;
      const end = targets(wiring, tenant, start.jack).find(j => jackId(j) === id);
      if (end) link(start.jack, end);
    },
    onPointerCancel: drop,
    // A drag ends in a click too; a key press has no detail and always opens.
    onClick: (event: {detail: number}) => {if (!disabled && (event.detail === 0 || !dragged.current)) setPicked(jack);},
  });

  // ---- Jacks
  const cablesAt = (jack: Jack) => cables.filter(c => jack.side === 'out'
    ? c.from === jack.node && (c.out ?? '') === (jack.out ?? '') : c.to === jack.node);
  const kindOf = (jack: Jack) => jack.side === 'out' ? draft.teams.some(x => x.key === jack.node) ? 'result' : 'work'
    : jack.node === 'merge' ? 'result' : 'work';
  const portName = (jack: Jack) => kindOf(jack) === 'work'
    ? jack.side === 'in' ? t.workIn : t.workOut : jack.side === 'in' ? t.resultIn : t.resultOut;
  const jackName = (jack: Jack) => `${outName(wiring, jack.node, jack.out, lang, teamName)} ${portName(jack)}`;
  const other = (jack: Jack, c: Drawn) => jack.side === 'out' ? name(c.to) : outName(wiring, c.from, c.out, lang, teamName);
  const spoken = (jack: Jack) => {
    const list = cablesAt(jack).map(c => other(jack, c) + (c.normal ? ` (${t.normalKind})` : ''));
    return `${jackName(jack)}: ${list.join(', ') || t.empty}`;
  };
  function jack(value: Jack, label: ReactNode) {
    const id = jackId(value), here = cablesAt(value);
    const state = here.some(c => !c.normal) ? ' plugged' : here.length ? ' normal' : '';
    const dragging = !drag ? '' : jackId(drag.jack) === id ? ' from' : lit.has(id) ? ' lit' : ' dim';
    const button = <button type="button" className={`pt-jack ${kindOf(value)}${state}${dragging}`} data-jack={id}
      aria-label={spoken(value)} title={spoken(value)} aria-haspopup="dialog" {...handlers(value)}><span aria-hidden="true" /></button>;
    const text = <span className="pt-label" aria-hidden="true">{label}</span>;
    return <div className={'pt-port ' + (kindOf(value) === 'work' ? 'left' : 'right')}>
      {kindOf(value) === 'work' ? <>{button}{text}</> : <>{text}{button}</>}
    </div>;
  }

  // ---- What is wrong, said on the unit it is about
  const unitOf = (issue: PatchIssue) => {
    const [area, n] = issue.path.split('.');
    if (area === 'modules') return wiring.modules[Number(n)]?.id;
    if (area === 'cables' && n !== undefined) return wiring.cables[Number(n)]?.from;
    return /^(.+?)(?:에서 합치기에|에 아무것도)/.exec(issue.message)?.[1];
  };
  const units = new Set(['goal', 'coordinator', 'merge', ...keys, ...wiring.modules.map(m => m.id)]);
  const problem = (issue: PatchIssue, i: number) => {
    const [area, n] = issue.path.split('.'), index = area === 'cables' && n !== undefined ? Number(n) : null;
    const text = explain(issue, wiring, lang, teamName);
    return <div className="pt-problem" key={i}><span role="alert" className="err sm">{text}</span>
      {index !== null && <Button kind="sec" className="sm" aria-label={`${t.removeCable}: ${text}`}
        onClick={() => change(disconnect(wiring, index))}>{t.removeCable}</Button>}
    </div>;
  };
  const problemsOf = (id: string) => issues.filter(issue => unitOf(issue) === id);
  const unit = (id: string, sub: string, body: ReactNode, extra?: ReactNode) =>
    <div key={id} className={'pt-unit' + (problemsOf(id).length ? ' bad' : '')} role="group" aria-label={name(id)}>
      <div className="pt-title"><b>{name(id)}</b>{sub && sub !== name(id) && <span className="mute sm">{sub}</span>}{extra}</div>
      {body}
      {problemsOf(id).map(problem)}
    </div>;

  // ---- Cables
  // Normals first, so the plugged cables are painted over them.
  const shown = [...cables].sort((a, b) => Number(b.normal) - Number(a.normal)).flatMap(c => {
    const a = places.at[jackId({node: c.from, out: c.out, side: 'out'})], b = places.at[jackId({node: c.to, side: 'in'})];
    // The default links that share an end run as one line, so many teams stay readable.
    const bus = !c.normal ? undefined : c.from === 'coordinator' ? 'coordinator' : c.to === 'merge' ? 'merge' : undefined;
    if (!a || !b) return [];
    // A bus is drawn from its shared end, so the dashes of its lines fall on each other.
    return [{c, a: bus === 'merge' ? b : a, b: bus === 'merge' ? a : b, right: a.x > places.width / 2, bus}];
  });
  const paths = routes(shown, places.width);
  const badCables = new Set(issues.flatMap(issue => {
    const [area, n] = issue.path.split('.'), c = area === 'cables' && n !== undefined ? wiring.cables[Number(n)] : undefined;
    return c ? [`${c.from}|${c.out ?? ''}|${c.to}`] : [];
  }));
  const chosen = shown.find(x => cableKey(x.c) === selected)?.c;
  const start = drag && places.at[jackId(drag.jack)];

  // ---- Presets
  const able = draft.teams.filter(team => parseFolders(team.folders).length);
  const isEasy = able.some(team => JSON.stringify(easyWiring(team.key, lang)) === JSON.stringify(wiring));
  const [easyTeam, setEasyTeam] = useState('');
  const target = able.find(team => team.key === easyTeam) ?? able[0];
  const pickPlain = () => {if (!isEmpty(wiring)) setPreset('plain');};
  const pickEasy = () => {
    if (isEmpty(wiring) && able.length === 1) change(easyWiring(able[0]!.key, lang));
    else setPreset('easy');
  };

  const module = wiring.modules.find((m): m is Classify => m.id === opened && m.kind === 'classify');
  const loose = issues.filter(issue => !units.has(unitOf(issue) ?? ''));

  return <div className="pt-board">
    <div className="tm-presets" role="group" aria-label={t.presets}>
      <button type="button" aria-pressed={isEmpty(wiring)} disabled={disabled} onClick={pickPlain}><b>{t.plain}</b><span className="mute sm">{t.plainText}</span></button>
      <button type="button" aria-pressed={isEasy} disabled={disabled || !able.length} title={able.length ? undefined : t.easyNeedsFolder}
        onClick={pickEasy}><b>{t.easy}</b><span className="mute sm">{t.easyText}</span></button>
    </div>
    <div className="pt-legend mute sm" role="note" aria-label={t.legend}>
      <span><i className="pt-key work" />{t.work}</span><span><i className="pt-key result" />{t.result}</span>
      <span><i className="pt-line-key plugged" />{t.cableKind}</span><span><i className="pt-line-key" />{t.normalKind}</span>
    </div>
    <fieldset className="tm-set" disabled={disabled}>
      <div className={'pt-rack' + (drag ? ' dragging' : '')} ref={rack} role="group" aria-label={t.back}>
        {unit('goal', t.goalText, jack({node: 'goal', side: 'out'}, t.workOut))}
        {inOrder(wiring).map(m => m.kind !== 'classify'
          ? unit(m.id, t.review, <Button kind="sec" className="sm pt-more" onClick={() => change(removeModule(wiring, m.id))}>{t.removeModule}</Button>)
          : unit(m.id, t.classify, <>
              {jack({node: m.id, side: 'in'}, t.workIn)}
              {[...m.branches, {id: 'unknown', name: t.unknown}].map(b => <div key={b.id} className="pt-out">
                {jack({node: m.id, out: b.id, side: 'out'}, <>{b.name}<span className="mute"> → {
                  cablesAt({node: m.id, out: b.id, side: 'out'}).map(c => name(c.to)).join(', ') || t.empty}</span></>)}
              </div>)}
            </>, <Button kind="sec" className="sm pt-settings" aria-label={t.settingsOf(name(m.id))} aria-haspopup="dialog"
              onClick={() => setOpened(m.id)}>{t.settings}</Button>))}
        {unit('coordinator', t.coordinatorText, <>
          {jack({node: 'coordinator', side: 'in'}, t.workIn)}
          {jack({node: 'coordinator', side: 'out'}, t.workOut)}
          {wiring.cables.some(c => c.from === 'coordinator') && <span className="mute sm">{t.plugged}</span>}
        </>)}
        {draft.teams.map(team => unit(team.key, parseFolders(team.folders).length ? t.owns(parseFolders(team.folders).join(', ')) : '', <>
          <div className="pt-pair">{jack({node: team.key, side: 'in'}, t.workIn)}{jack({node: team.key, side: 'out'}, t.resultOut)}</div>
          {idle.has(team.key) && <span className="note sm">{t.noWork}</span>}
        </>))}
        {unit('merge', t.mergeText, jack({node: 'merge', side: 'in'}, t.resultIn))}
        <svg className="pt-cables" width={places.width} height={places.height} role="group" aria-label={t.cables}>
          {shown.map(({c}, i) => {
            const key = cableKey(c), pick = () => setSelected(key);
            const kind = (c.normal ? ' normal' : ' plugged') + (key === selected ? ' chosen' : '') + (badCables.has(key) ? ' bad' : '');
            return <g key={key} className={'pt-cable' + kind} data-cable={key} aria-label={title(c)} role={c.normal ? 'img' : 'button'}
              tabIndex={c.normal || disabled ? undefined : 0} onClick={pick} onKeyDown={event => {
                if (c.normal) return;
                if (event.key === 'Enter' || event.key === ' ') {event.preventDefault(); pick();}
                else if (event.key === 'Delete' || event.key === 'Backspace') {event.preventDefault(); unplug(c);}
              }}>
              <title>{title(c)}</title>
              <path className="pt-hit" d={paths[i]} /><path className="pt-wire" d={paths[i]} />
            </g>;
          })}
          {drag && start && <path className="pt-drag" aria-hidden="true" d={`M${start.x} ${start.y}L${drag.x} ${drag.y}`} />}
        </svg>
      </div>
    </fieldset>
    <div role="status">
      {chosen && <div className="bar pt-chosen"><span className="grow">{title(chosen)}</span>
        {chosen.normal ? <span className="mute sm">{t.normalNote}</span>
          : <Button kind="sec" disabled={disabled} onClick={() => unplug(chosen)}>{t.removeCable}</Button>}
      </div>}
    </div>
    {loose.length > 0 && <div className="pt-loose"><b className="sm">{t.issues}</b>{loose.map(problem)}</div>}

    {picked && <Modal title={jackName(picked)} onClose={() => setPicked(null)}>
      <div className="pt-pick" onKeyDown={event => {if (event.key === 'Escape') {event.preventDefault(); setPicked(null);}}}>
        {cablesAt(picked).length > 0 && <><b className="sm">{t.connected}</b>
          {cablesAt(picked).map(c => <div className="bar" key={cableKey(c)}><span className="grow">{other(picked, c)}</span>
            {c.normal ? <span className="mute sm">{t.normalKind}</span>
              : <Button kind="sec" aria-label={`${t.removeCable}: ${other(picked, c)}`} onClick={() => {unplug(c); setPicked(null);}}>{t.removeCable}</Button>}
          </div>)}</>}
        <b className="sm">{t.connectTo}</b>
        {targets(wiring, tenant, picked).map(end => <Button kind="sec" key={jackId(end)}
          onClick={() => {link(picked, end); setPicked(null);}}>{outName(wiring, end.node, end.out, lang, teamName)}</Button>)}
        {targets(wiring, tenant, picked).length === 0 && <span className="mute sm">{t.noTargets}</span>}
        <div className="bar"><span className="sp" /><Button onClick={() => setPicked(null)}>{t.done}</Button></div>
      </div>
    </Modal>}

    {module && <ClassifySettings wiring={wiring} module={module} models={models}
      issues={problemsOf(module.id).map(issue => explain(issue, wiring, lang, teamName))}
      onChange={change} onRemove={() => {change(removeModule(wiring, module.id)); setOpened(null);}} onClose={() => setOpened(null)} />}

    {preset === 'plain' && <Confirm title={t.plainTitle} action={t.apply} body={t.replaceBody} onClose={() => setPreset(null)}
      run={async () => change(emptyWiring())} />}
    {preset === 'easy' && target && <Confirm title={t.easyTitle} action={t.apply} onClose={() => setPreset(null)}
      run={async () => change(easyWiring(target.key, lang))} body={<span className="tm-lines">
        {!isEmpty(wiring) && <span>{t.replaceBody}</span>}
        <span>{t.easyTeam}</span>
        <Select label={t.easyTeam} value={target.key} options={able.map(team => ({value: team.key, label: name(team.key)}))} onChange={setEasyTeam} />
      </span>} />}
  </div>;
}
