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
  const flow = layoutFlow(wiring, teams.map(x => ({key: x.key, agents: x.agents.length})), {touch: phone});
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
  // Said in words beside the map: teams that need a look, and teams with work that the map does not draw.
  const noted = teams.flatMap(team => {
    const own = goal.tasks.filter(x => x.team === team.key);
    const status = attention(own) ?? (flow.unreached.includes(team.key) ? own.at(-1)?.status : undefined);
    return status ? [{team, status}] : [];
  });

  // The map marks a working team's direct box too; after a way to the coordinator the work is not on it (run.css).
  const coordinated = goal.route?.at(-1)?.to === 'coordinator';
  return <section className="rn-graph" aria-labelledby="rn-flow-title" data-coordinated={coordinated || undefined}>
    <div className="bar">
      <h2 id="rn-flow-title" className="grow">{patch.flow}</h2>
      <span className="tb-seg" role="group" aria-label={patch.direction}>
        {(['across', 'down'] as const).map(value => <button type="button" key={value} aria-pressed={direction === value}
          onClick={() => turn(value)}>{value === 'across' ? patch.across : patch.down}</button>)}
      </span>
    </div>
    <div className="fl-scroll" ref={scroll}>
      <FlowMap wiring={wiring} teams={teams} vertical={direction === 'down'} touch={phone} selected={selected}
        // Without a record of the way, no line is lit; an empty record would light the default ones.
        passed={goal.route} working={isActive(goal.status) ? working(goal) : undefined}
        onSelect={(box, keyboard) => onSelect(box.kind === 'pick' ? box.way ?? 'goal' : box.node, keyboard)} />
    </div>
    {noted.length > 0 && <div className="rn-chips" role="group" aria-label={t.teamStates}>
      {noted.map(({team, status}) => <Button key={team.key} kind="sec" className="sm" aria-pressed={selected === team.key}
        onClick={event => onSelect(team.key, event.detail === 0)}>
        <span className="rn-name">{team.name}</span> <Status kind={statusKind(status)}>{tasks[status]}</Status></Button>)}
    </div>}
  </section>;
}
