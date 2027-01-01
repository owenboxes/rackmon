// The team screen's flow map (D-075), showing the way this work took and who works now.
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {GoalView} from '../../shared/app-api.js';
import {useWords} from '../core/context.js';
import {statusKind} from '../core/format.js';
import {readPref, writePref} from '../core/prefs.js';
import {taskWords} from '../i18n/common.js';
import {layoutFlow} from '../patch/flow-layout.js';
import {FlowMap, PHONE_MEDIA, useMedia} from '../patch/flow-map.js';
import {words as patchWords} from '../patch/words.js';
import {Button, Status} from '../ui/index.js';
import {attention, flowWiring, isActive, working, type MapTeam} from './logic.js';
import {words} from './words.js';

type Direction = 'across' | 'down';

export function RunMap({goal, teams, selected, onSelect}:
  {goal: GoalView; teams: MapTeam[]; selected: string; onSelect(node: string, keyboard: boolean): void}) {
  const t = useWords(words), patch = useWords(patchWords), tasks = useWords(taskWords), phone = useMedia(PHONE_MEDIA);
  const wiring = flowWiring(goal);
  const flow = layoutFlow(wiring, teams.map(x => ({key: x.key, agents: x.agents.length})), {touch: phone, foot: 'state'});
  // The direction is the team screen's: one preference, and what fits until the user picks one.
  const [picked, setPicked] = useState(() => readPref('flow-direction'));
  const [fitting, setFitting] = useState<Direction | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!fitting) setFitting(phone || flow.width + 4 > scroll.current!.clientWidth ? 'down' : 'across');
  }, []);
  const direction: Direction = picked === 'across' || picked === 'down' ? picked : fitting ?? (phone ? 'down' : 'across');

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
  // A team's box says what it asks the user to look at, else that it works.
  const now = isActive(goal.status) ? working(goal) : undefined;
  const state = (team: string) => {
    const status = attention(goal.tasks.filter(x => x.team === team)) ?? (now?.teams?.has(team) ? 'running' as const : null);
    return status ? {kind: statusKind(status), text: tasks[status]} : undefined;
  };
  // A team with work that the map does not draw (one removed from the settings) says it under the map.
  const noted = flow.unreached.flatMap(key => {
    const own = goal.tasks.filter(x => x.team === key), status = attention(own) ?? own.at(-1)?.status;
    return status ? [{team: teams.find(x => x.key === key)!, status}] : [];
  });
  // A result that was sent back took the way back too.
  const back = goal.tasks.flatMap(x => x.reviews ?? []).filter(r => r.decision === 'back').map(r => ({module: r.module, branch: 'back'}));
  const passed = goal.route || back.length ? [...goal.route ?? [], ...back] : undefined;

  return <section className="rn-graph" aria-labelledby="rn-flow-title">
    <div className="bar">
      <h2 id="rn-flow-title" className="grow">{patch.flow}</h2>
      <span className="tb-seg" role="group" aria-label={patch.direction}>
        {(['across', 'down'] as const).map(value => <button type="button" key={value} aria-pressed={direction === value}
          onClick={() => turn(value)}>{value === 'across' ? patch.across : patch.down}</button>)}
      </span>
    </div>
    <div className="fl-scroll" ref={scroll}>
      <FlowMap wiring={wiring} teams={teams} vertical={direction === 'down'} touch={phone} selected={selected}
        // The backend does not say whether a review is going on now, so no review box is drawn as busy.
        passed={passed} reached={new Set(goal.tasks.map(x => x.team))} working={now} state={state}
        onSelect={(box, keyboard) => onSelect(box.kind === 'pick' ? box.way ?? 'goal' : box.node, keyboard)} />
    </div>
    {noted.length > 0 && <div className="rn-chips" role="group" aria-label={t.teamStates}>
      {noted.map(({team, status}) => <Button key={team.key} kind="sec" className="sm" aria-pressed={selected === team.key}
        onClick={event => onSelect(team.key, event.detail === 0)}>
        <span className="rn-name">{team.name}</span> <Status kind={statusKind(status)}>{tasks[status]}</Status></Button>)}
    </div>}
  </section>;
}
