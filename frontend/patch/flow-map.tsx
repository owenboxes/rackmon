// The map of where work goes, drawn from the saved cables. It edits nothing, so a running work can show it too: give it
// the ways that were taken as `passed` (the backend's state.route) and those lines are drawn over.
import {useEffect, useMemo, useState} from 'react';
import {useApp, useWords} from '../core/context.js';
import {inDesktop} from '../core/desktop.js';
import {layoutFlow, readWay, wayId, type Flow, type FlowBox} from './flow-layout.js';
import type {Wiring} from './logic.js';
import {nodeName, words} from './words.js';

export function useMedia(query: string): boolean {
  const matches = () => !inDesktop() && typeof matchMedia === 'function' && matchMedia(query).matches;
  const [value, setValue] = useState(matches);
  useEffect(() => {
    if (inDesktop() || typeof matchMedia !== 'function') return;
    const list = matchMedia(query), update = () => setValue(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return value;
}
/** app.tsx's phone layout, where base.css makes every button at least 44px. */
export const PHONE_MEDIA = '(max-width: 779px), (max-height: 500px)';

export type Passed = readonly {module: string; branch: string}[];
export type FlowTeam = {key: string; name: string};

export function FlowMap({wiring, teams, selected, onSelect, passed, bad, sorter}: {
  wiring: Wiring; teams: FlowTeam[];
  /** The node whose boxes are marked; a team drawn twice is marked in both places. */
  selected?: string | undefined;
  /** Without it the map only shows. keyboard: the box was pressed with Enter or Space. */
  onSelect?(box: FlowBox, keyboard: boolean): void;
  passed?: Passed | undefined;
  /** Nodes that break a rule. */
  bad?: ReadonlySet<string>;
  /** What sorts, said under the module's name. */
  sorter?(module: string): string;
}) {
  const t = useWords(words), {lang} = useApp();
  const narrow = useMedia('(max-width: 779px)'), touch = useMedia(PHONE_MEDIA);
  const keys = teams.map(team => team.key);
  const flow: Flow = useMemo(() => layoutFlow(wiring, keys, {narrow, touch}), [wiring, keys.join(), narrow, touch]);
  const name = (node: string) => nodeName(wiring, node, lang, id => teams.find(team => team.key === id)?.name);
  const wayName = (id: string) => {
    const {module, branch} = readWay(id)!;
    const found = wiring.modules.find(m => m.id === module);
    if (branch === 'unknown') return t.unknown;
    return (found?.kind === 'classify' && found.branches.find(b => b.id === branch)?.name.trim()) || branch;
  };
  const taken = passed && new Set(passed.map(p => wayId(p.module, p.branch)));
  const lit = flow.rows.map(ways => !!taken && ways.every(way => taken.has(way)));

  function text(box: FlowBox): {title: string; note?: string; label: string} {
    if (box.kind === 'way') return {title: wayName(box.node), label: t.waySettings(wayName(box.node))};
    if (box.kind === 'pick') return {title: t.choose, label: box.way ? `${wayName(box.way)}: ${t.choose}` : t.choose};
    if (box.kind === 'team') {
      const title = name(box.node);
      return {title, note: t.direct, label: t.directSettings(box.way ? wayName(box.way) : t.goal, title)};
    }
    if (box.kind === 'chip') return {title: name(box.node), label: t.chipSettings(name(box.node))};
    const title = box.kind === 'result' ? t.result : name(box.node);
    const note = box.kind === 'classify' ? sorter?.(box.node) : box.kind === 'coordinator' ? t.splits : box.kind === 'merge' ? t.checked : undefined;
    return {title, ...(note ? {note} : {}), label: t.boxSettings(title)};
  }

  const Box = onSelect ? 'button' : 'div';
  return <div className="fl-map" role="group" aria-label={t.map} style={{width: flow.width, height: flow.height}}>
    <svg width={flow.width} height={flow.height} aria-hidden="true">
      {flow.group && <rect className="fl-group" x={flow.group.x} y={flow.group.y} width={flow.group.w} height={flow.group.h} rx={8} />}
      {flow.lines.map((line, i) => <line key={i} className={line.rows.some(r => lit[r]) ? 'fl-line passed' : 'fl-line'}
        x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} />)}
    </svg>
    {flow.boxes.map(box => {
      const {title, note, label} = text(box), on = selected === box.node;
      return <Box key={box.id} className={`fl-box ${box.kind}${on ? ' on' : ''}${bad?.has(box.node) ? ' bad' : ''}`}
        data-box={box.id} data-node={box.node} title={title}
        {...(onSelect ? {type: 'button' as const, 'aria-label': label, 'aria-pressed': on,
          onClick: (event: React.MouseEvent) => onSelect(box, event.detail === 0)} : {})}
        // The size is the layout's: a smallest height of a button would make boxes run over lines.
        style={{left: box.x, top: box.y, width: box.w, height: box.h, minWidth: 0, minHeight: 0}}>
        <span className="fl-title">{title}</span>{note && <span className="fl-note">{note}</span>}
      </Box>;
    })}
  </div>;
}
