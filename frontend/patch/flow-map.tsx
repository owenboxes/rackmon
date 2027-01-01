// The map of where work goes, drawn from the saved cables. It edits nothing, so a running work can show it too: give it
// the ways that were taken as `passed` (the backend's state.route) and those lines are drawn over, and who is working now
// as `working` to mark those teams and agents. The way down to a team below lights once work is in `reached`, the way
// back from a review once `passed` has {module: the review, branch: 'back'}.
import {useEffect, useMemo, useState} from 'react';
import {useApp, useWords} from '../core/context.js';
import {inDesktop} from '../core/desktop.js';
import {cardParts, layoutFlow, namedAgents, readWay, wayId, type Flow, type FlowBox} from './flow-layout.js';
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
export type Working = {teams?: ReadonlySet<string>; agents?: ReadonlySet<string>; reviews?: ReadonlySet<string>};
export type FlowTeam = {key: string; name: string; agents: readonly {key: string; name: string; coord: boolean}[]};

export function FlowMap({wiring, teams, vertical, touch, selected, onSelect, onAddAgent, passed, reached, working, bad, sorter}: {
  wiring: Wiring; teams: FlowTeam[]; vertical: boolean; touch: boolean;
  /** The node whose boxes are marked; a team drawn twice is marked in both places. */
  selected?: string | undefined;
  /** Without it the map only shows. keyboard: the box was pressed with Enter or Space. */
  onSelect?(box: FlowBox, keyboard: boolean): void;
  onAddAgent?(team: string): void;
  passed?: Passed | undefined;
  /** Teams below that got work. */
  reached?: ReadonlySet<string> | undefined;
  working?: Working | undefined;
  /** Nodes that break a rule. */
  bad?: ReadonlySet<string>;
  /** The AI that sorts or reviews, said under the module's name. */
  sorter?(module: string): string;
}) {
  const t = useWords(words), {lang} = useApp();
  const sizes = teams.map(team => ({key: team.key, agents: team.agents.length}));
  const flow: Flow = useMemo(() => layoutFlow(wiring, sizes, {vertical, touch}), [wiring, JSON.stringify(sizes), vertical, touch]);
  const name = (node: string) => nodeName(wiring, node, lang, id => teams.find(team => team.key === id)?.name);
  const wayName = (id: string) => {
    const {module, branch} = readWay(id)!;
    const found = wiring.modules.find(m => m.id === module);
    if (branch === 'unknown') return t.unknown;
    return (found?.kind === 'classify' && found.branches.find(b => b.id === branch)?.name.trim()) || branch;
  };
  const taken = passed && new Set(passed.map(p => wayId(p.module, p.branch)));
  const lit = flow.rows.map(ways => !!taken && ways.every(way => taken.has(way)));
  const drawnOver = (line: Flow['lines'][number]) => line.back ? line.back.some(id => taken?.has(wayId(id, 'back')))
    : line.subs ? line.subs.some(id => reached?.has(id)) : line.rows.some(r => lit[r]);
  const shares = (node: string) => flow.boxes.some(b => b.below === node);

  function text(box: FlowBox): {title: string; note?: string; label: string} {
    if (box.kind === 'way') return {title: wayName(box.node), label: t.waySettings(wayName(box.node))};
    if (box.kind === 'pick') return {title: t.choose, label: box.way ? `${wayName(box.way)}: ${t.choose}` : t.choose};
    if (box.kind === 'direct') {
      const title = name(box.node), from = box.way ? wayName(box.way) : t.goal;
      return shares(box.node) ? {title, note: t.sharesBelow, label: t.sharedSettings(from, title)}
        : {title, note: t.direct, label: t.directSettings(from, title)};
    }
    const title = name(box.node);
    const note = box.kind === 'classify' || box.kind === 'review' ? sorter?.(box.node)
      : box.kind === 'coordinator' ? t.splits : box.kind === 'merge' ? t.checked : undefined;
    return {title, ...(note ? {note} : {}), label: t.boxSettings(title)};
  }

  const part = cardParts(touch);
  function card(box: FlowBox) {
    const team = teams.find(x => x.key === box.node)!, on = selected === box.node, named = namedAgents(team.agents.length);
    const title = name(box.node), Name = onSelect ? 'button' : 'div';
    return <div key={box.id} className={`fl-box card${on ? ' on' : ''}${bad?.has(box.node) ? ' bad' : ''}${working?.teams?.has(box.node) ? ' working' : ''}`}
      data-box={box.id} data-node={box.node} role="group" aria-label={title}
      style={{left: box.x, top: box.y, width: box.w, height: box.h, paddingTop: part.pad, paddingBottom: part.pad}}>
      <Name className="fl-card-name" title={title} style={{height: part.head}}
        {...(onSelect ? {type: 'button' as const, 'aria-label': t.boxSettings(title), 'aria-pressed': on,
          onClick: (event: React.MouseEvent) => onSelect(box, event.detail === 0)} : {})}>
        <span className="fl-title">{title}</span>
      </Name>
      {(box.way || box.below) && <span className="fl-note" style={{height: part.note}}>
        {box.below ? t.belowOf(name(box.below)) : shares(box.node) ? t.sharesBelow : t.direct}</span>}
      {team.agents.slice(0, named).map(agent => <span key={agent.key} className={`fl-agent${working?.agents?.has(agent.key) ? ' working' : ''}`}
        style={{height: part.line}} title={agent.coord ? `${agent.name} · ${t.coordinator}` : agent.name}>
        {agent.coord && <span aria-hidden="true">◆ </span>}{agent.name}{agent.coord && <span className="hidden-text"> ({t.coordinator})</span>}</span>)}
      {team.agents.length > named && <span className="fl-agent more" style={{height: part.line}}>{t.moreAgents(team.agents.length - named)}</span>}
      {onAddAgent && <button type="button" className="fl-card-add" style={{height: part.plus}} aria-label={t.addAgentTo(title)}
        onClick={() => onAddAgent(box.node)}>{t.plusAgent}</button>}
    </div>;
  }

  const Box = onSelect ? 'button' : 'div';
  return <div className="fl-map" role="group" aria-label={t.map} data-direction={vertical ? 'down' : 'across'} style={{width: flow.width, height: flow.height}}>
    <svg width={flow.width} height={flow.height} aria-hidden="true">
      {flow.group && <rect className="fl-group" x={flow.group.x} y={flow.group.y} width={flow.group.w} height={flow.group.h} rx={8} />}
      {flow.lines.map((line, i) => <line key={i} className={`fl-line${line.back ? ' back' : ''}${drawnOver(line) ? ' passed' : ''}`}
        x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} />)}
    </svg>
    {flow.labels.map(words => <span key={words.review} className="fl-words"
      style={{left: words.x, top: words.y, width: words.w, height: words.h}}><span>{t.sentBack(words.limit)}</span></span>)}
    {flow.boxes.map(box => {
      if (box.kind === 'card') return card(box);
      const {title, note, label} = text(box), on = selected === box.node;
      // A team that works directly on a piece of work is marked on that way too.
      const busy = box.kind === 'direct' && working?.teams?.has(box.node) || box.kind === 'review' && working?.reviews?.has(box.node);
      return <Box key={box.id} className={`fl-box ${box.kind}${on ? ' on' : ''}${bad?.has(box.node) ? ' bad' : ''}${busy ? ' working' : ''}`}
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
