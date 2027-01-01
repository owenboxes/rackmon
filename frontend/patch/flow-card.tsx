// The lower half of the team screen: the map of where work goes, which way round it runs, and "+ 추가".
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {useApp, useWords} from '../core/context.js';
import {readPref, writePref} from '../core/prefs.js';
import {Menu, MenuItem} from '../team/menu.js';
import {Button} from '../ui/index.js';
import {layoutFlow, type FlowBox} from './flow-layout.js';
import {FlowMap, PHONE_MEDIA, useMedia, type FlowTeam} from './flow-map.js';
import type {Wiring} from './logic.js';
import {nodeName, words} from './words.js';

type Direction = 'across' | 'down';
export type AddMenu = {
  /** The team the settings show, which an agent or a coordinator is added to without asking. */
  team: string | undefined;
  /** Who coordinates each team now, for the teams that have someone. */
  coordinators: ReadonlyMap<string, string>;
  /** Why the work cannot be split by difficulty; without it, it can. */
  noSplit: string | undefined;
  /** Why a team cannot have a team below it; undefined when it can. */
  noBelow(team: string): string | undefined;
  /** Why no review can be added; undefined when one can. */
  noReview: string | undefined;
  addTeam(): void; addAgent(team: string): void; addCoordinator(team: string): void; addBelow(team: string): void; split(): void; review(): void;
};

export function FlowCard({wiring, teams, selected, bad, sorter, disabled, add, onSelect, onRemoveModule}: {
  wiring: Wiring; teams: FlowTeam[]; selected: string; bad: ReadonlySet<string>; sorter(module: string): string; disabled: boolean;
  add: AddMenu; onSelect(node: string, box: FlowBox | null, keyboard: boolean): void; onRemoveModule(id: string): void;
}) {
  const t = useWords(words), {lang} = useApp(), phone = useMedia(PHONE_MEDIA);
  const sizes = teams.map(team => ({key: team.key, agents: team.agents.length}));
  const flow = layoutFlow(wiring, sizes, {touch: phone});
  const [picked, setPicked] = useState(() => readPref('flow-direction'));
  // Until the user picks one, what fits is taken, once: a box added later must not turn the map over.
  const [fitting, setFitting] = useState<Direction | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!fitting) setFitting(phone || flow.width + 4 > scroll.current!.clientWidth ? 'down' : 'across');
  }, []);
  const direction: Direction = picked === 'across' || picked === 'down' ? picked : fitting ?? (phone ? 'down' : 'across');
  const name = (node: string) => nodeName(wiring, node, lang, id => teams.find(x => x.key === id)?.name);

  // What is chosen is kept in sight inside the map; the page itself is left where it is.
  useEffect(() => {
    const area = scroll.current!, frame = area.getBoundingClientRect();
    const boxes = [...area.querySelectorAll(`[data-node="${CSS.escape(selected)}"]`)].map(box => box.getBoundingClientRect());
    if (!boxes.length || boxes.some(box => box.left >= frame.left - 1 && box.right <= frame.right + 1)) return;
    const box = boxes[0]!;
    area.scrollLeft += box.left < frame.left ? box.left - frame.left - 8 : box.right - frame.right + 8;
  }, [selected, direction, flow.width]);

  function turn(next: Direction) {
    writePref('flow-direction', next);
    setPicked(next);
  }

  return <section className="tb-flow" aria-labelledby="tb-flow-title">
    <div className="bar tb-flow-head">
      <h2 id="tb-flow-title">{t.flow}</h2>
      <span className="mute sm tb-hint">{t.flowHint}</span>
      <span className="grow" />
      <span className="tb-seg" role="group" aria-label={t.direction}>
        {(['across', 'down'] as const).map(value => <button type="button" key={value} aria-pressed={direction === value}
          onClick={() => turn(value)}>{value === 'across' ? t.across : t.down}</button>)}
      </span>
      <Menu label={t.add} kind="pri" disabled={disabled}>{close => <AddItems add={add} teams={teams} close={close} />}</Menu>
    </div>
    <fieldset className="tb-map" disabled={disabled}>
      <div className="fl-scroll" ref={scroll}>
        <FlowMap wiring={wiring} teams={teams} vertical={direction === 'down'} touch={phone} selected={selected} bad={bad} sorter={sorter}
          onSelect={(box, keyboard) => onSelect(box.kind === 'pick' ? box.way ?? 'goal' : box.node, box, keyboard)} onAddAgent={add.addAgent} />
      </div>
      {flow.unreached.length > 0 && <div className="fl-loose"><span className="note sm">{t.unreached}</span>
        {flow.unreached.map(key => <Button key={key} kind="sec" className="sm" data-node={key} aria-pressed={selected === key}
          onClick={event => onSelect(key, null, event.detail === 0)}>{name(key)}</Button>)}</div>}
      {flow.unused.length > 0 && <div className="fl-loose"><span className="note sm">{t.unused}</span>
        {flow.unused.map(id => <Button key={id} kind="sec" className="sm" onClick={() => onRemoveModule(id)}>{t.removeExtra(name(id))}</Button>)}</div>}
    </fieldset>
  </section>;
}

/** What can be added. A module kind that cannot be used yet is not listed. */
function AddItems({add, teams, close}: {add: AddMenu; teams: FlowTeam[]; close(): void}) {
  const t = useWords(words);
  // Set while it is asked which team an agent, a coordinator or a team below goes to.
  const [asking, setAsking] = useState<'agent' | 'coordinator' | 'below' | null>(null);
  const first = useRef<HTMLDivElement>(null);
  useEffect(() => {if (asking) first.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();}, [asking]);
  const nameOf = (key: string) => teams.find(x => x.key === key)?.name.trim() || t.team;
  const done = (action: () => void) => () => {close(); action();};
  const to = (kind: 'agent' | 'coordinator' | 'below', team: string) =>
    done(() => (kind === 'agent' ? add.addAgent : kind === 'below' ? add.addBelow : add.addCoordinator)(team));
  const lead = (team: string) => {
    const now = add.coordinators.get(team);
    return now === undefined ? undefined : t.takesOver(now);
  };

  if (asking) return <div ref={first}>
    <span className="tb-ask">{t.pickTeam}</span>
    {teams.map(team => {
      const why = asking === 'below' ? add.noBelow(team.key) : undefined;
      return <MenuItem key={team.key} title={nameOf(team.key)} text={asking === 'coordinator' ? lead(team.key) : why} disabled={!!why}
        onClick={to(asking, team.key)} />;
    })}
  </div>;

  const {team} = add, none = !teams.length;
  // With no team chosen, a team below can be added as long as some team can have one.
  const noBelow = none ? t.needsTeam : team ? add.noBelow(team)
    : teams.every(x => add.noBelow(x.key) !== undefined) ? add.noBelow(teams[0]!.key) : undefined;
  return <>
    <MenuItem title={t.addTeam} text={t.addTeamText} onClick={done(add.addTeam)} />
    <MenuItem title={t.addAgentItem} disabled={none} text={none ? t.needsTeam : team ? t.addAgentText(nameOf(team)) : t.asksTeam}
      onClick={team ? to('agent', team) : () => setAsking('agent')} />
    <MenuItem title={t.addLead} disabled={none}
      text={none ? t.needsTeam : team ? [t.addLeadText(nameOf(team)), lead(team)].filter(Boolean).join(' ') : t.asksTeam}
      onClick={team ? to('coordinator', team) : () => setAsking('coordinator')} />
    <MenuItem title={t.addBelow} disabled={noBelow !== undefined} text={noBelow ?? (team ? t.addBelowText(nameOf(team)) : t.asksTeam)}
      onClick={team ? to('below', team) : () => setAsking('below')} />
    <MenuItem title={t.split} disabled={!!add.noSplit} text={add.noSplit ?? t.splitWhy} onClick={done(add.split)} />
    <MenuItem title={t.addReview} disabled={!!add.noReview} text={add.noReview ?? t.addReviewText} onClick={done(add.review)} />
  </>;
}
