// What the box chosen on the map holds: a team's tasks and agents, why a way was taken, its reviews or what was asked.
import {useState} from 'react';
import type {GoalView, OrgView, ReviewView, TaskView} from '../../shared/app-api.js';
import {aiLetter} from '../core/ai.js';
import {useApp, useWords} from '../core/context.js';
import {statusKind} from '../core/format.js';
import {agentWords, taskWords} from '../i18n/common.js';
import {readWay} from '../patch/flow-layout.js';
import {nodeName, words as patchWords} from '../patch/words.js';
import {AGENT_NAMES} from '../team/logic.js';
import {words as teamWords} from '../team/words.js';
import {Button, Status} from '../ui/index.js';
import {agentKind, flowWiring, type MapTeam} from './logic.js';
import {modelName, useQueueText, type Catalog, type Label} from './panel.js';
import {waitingFor} from './rack.js';
import {taskReason, words} from './words.js';

export type Session = {task: string; role: string};
type Shared = {goal: GoalView; teams: MapTeam[]; label: Label; catalog: Catalog; session: Session | null;
  /** details: with the changes and the decision shown. */
  open(session: Session, details?: boolean): void; choose(node: string, keyboard: boolean): void};

const teamName = (teams: MapTeam[], id: string) => teams.find(x => x.key === id)?.name ?? id.slice(5);
/** Finished tasks fold into one line. Failed, stopped and waiting ones stay in sight. */
const finished = (task: TaskView) => task.status === 'applied' || task.status === 'unchecked';

export function TeamDetail({team, limits, ...shared}: Shared & {team: MapTeam; limits: OrgView['limits'][string] | undefined}) {
  const t = useWords(words), teamText = useWords(teamWords), [shown, setShown] = useState(false);
  const own = shared.goal.tasks.filter(x => x.team === team.key), done = own.filter(finished);
  // The picked session is never folded away.
  const unfolded = shown || done.some(x => x.id === shared.session?.task);
  const unchecked = done.filter(x => x.status === 'unchecked').length, applied = done.length - unchecked;
  return <section className="rn-team" aria-label={team.name}>
    <div className="tm-head"><h2 className="tm-grow rn-name">{team.name}</h2><span className="mute sm">{team.container ? t.container : t.host}</span></div>
    {!team.container && <span className="note sm">{teamText.hostNote}</span>}
    {!own.length && shared.goal.tasks.length > 0 && <div className="mute sm">{t.noTeamTasks}</div>}
    {!own.length && team.agents.length > 0 && <div className="mute sm rn-name">{t.members}: {team.agents.map(a => a.name).join(', ')}</div>}
    <div className="rn-team-tasks">
      {own.filter(x => !finished(x)).map(task => <TaskBlock key={task.id} {...shared} task={task} coordinator={team.coordinator} />)}
      {done.length > 0 && <Button className="rn-done sm" aria-expanded={unfolded} onClick={() => setShown(!unfolded)}>
        <span className={'dot ' + (unchecked ? 'wait' : 'done')} aria-hidden="true" />
        {[t.finished(done.length), applied && t.finishedApplied(applied), unchecked && t.finishedUnchecked(unchecked)].filter(Boolean).join(' · ')}
      </Button>}
      {unfolded && done.map(task => <TaskBlock key={task.id} {...shared} task={task} coordinator={team.coordinator} />)}
    </div>
    <div className="tm-limits">{(limits?.usdPerTask?.value != null || limits?.tokensPerTask?.value != null) && <>
      <b>{t.taskLimits}</b>{limits.usdPerTask?.value != null && <span>{t.cost} ${limits.usdPerTask.value}</span>}
      {limits.tokensPerTask?.value != null && <span>{t.tokens} {limits.tokensPerTask.value}</span>}</>}</div>
  </section>;
}

function TaskBlock({task, coordinator, goal, teams, label, catalog, session, open, choose}: Shared & {task: TaskView; coordinator: string | null}) {
  const {lang} = useApp(), t = useWords(words), tasks = useWords(taskWords), agents = useWords(agentWords), queued = useQueueText();
  // Tasks that have not started take one line per agent, so a long queue stays readable.
  const waiting = task.status === 'pending' || task.status === 'queued' || task.status === 'blocked';
  const dependencies = waitingFor(task, goal, new Map(teams.map(x => [x.key, x.name])));
  const parent = task.parent ? goal.tasks.find(x => x.id === task.parent) : undefined;
  const parts = (task.parts ?? []).flatMap(id => goal.tasks.filter(x => x.id === id));
  const reason = taskReason(task, lang);
  return <div className="rn-task" role="group" aria-label={task.title}>
    <div className="tm-head"><span className="tm-grow rn-clamp" title={task.title}>{task.title}</span>
      <Status kind={statusKind(task.status)}>{tasks[task.status]}</Status></div>
    {parent && <button type="button" className="rn-link" onClick={event => choose(parent.team, event.detail === 0)}>
      {t.splitFrom(`${teamName(teams, parent.team)} · ${parent.title}`)}</button>}
    {parts.length > 0 && <div className="rn-parts"><span className="mute sm">{t.splitInto(parts.length)}</span>
      {parts.map(part => <button type="button" key={part.id} className="rn-link" onClick={event => choose(part.team, event.detail === 0)}>
        {teamName(teams, part.team)} · {part.title} <Status kind={statusKind(part.status)}>{tasks[part.status]}</Status></button>)}
    </div>}
    {task.queued ? <span className="note sm">{queued(task.queued)}</span>
      : reason && <span className="note sm rn-clamp" title={reason}>{reason}</span>}
    {(waiting || task.status === 'waiting') && dependencies.length > 0 &&
      <span className="mute sm">{t.waitingFor}: {dependencies.join(', ')}</span>}
    {task.reviews && <Reviews reviews={task.reviews} />}
    {task.status === 'needs-user' && task.agents[0] && <div className="rn-waiting"><Button kind="sec"
      onClick={() => open({task: task.id, role: task.agents[0]!.role}, true)}>{t.resultCheck} · {task.title}</Button></div>}
    <div className="rn-members">{task.agents.map(agent => <button type="button" key={agent.role} className="rn-node"
      aria-pressed={session?.task === task.id && session.role === agent.role} onClick={() => open({task: task.id, role: agent.role})}>
      <span className="tm-ai" aria-hidden="true">{aiLetter(agent.cli, AGENT_NAMES[agent.cli])}</span>
      <span className="rn-agent">
        <span className="tm-head"><b className="tm-grow">{label(agent.role)}</b>
          {agent.role === coordinator && <span className="rn-tag">{t.coordinator}</span>}</span>
        {!waiting && <>
          <span className="mute sm" title={agent.model}>{modelName(catalog, agent, lang)}</span>
          <span><Status kind={agentKind(agent.status, task.status)}>{agents[agent.status]}</Status></span>
          {agent.doing && <span className="sm rn-clamp">{agent.doing}</span>}
        </>}
      </span>
    </button>)}</div>
  </div>;
}

/** A passed review is not a success yet: the checks and the merge come after it. */
function Reviews({reviews}: {reviews: ReviewView[]}) {
  const t = useWords(words);
  return <ul className="rn-reviews">{reviews.map((review, i) => <li key={i}>
    <div className="tm-head"><b className="tm-grow sm">{t.reviewRound(review.round)}</b>
      <Status kind={review.decision === 'pass' ? 'idle' : 'wait'}>{review.decision === 'pass' ? t.reviewPassed : t.reviewBack}</Status></div>
    <div className="mute sm">{review.name} · {AGENT_NAMES[review.agent]}</div>
    <div className="sm prewrap">{review.reason}</div>
  </li>)}</ul>;
}

/** The goal, merge and module boxes, and the ways of a classifier, which show their classifier. */
export function NodeDetail({node, goal, teams}: {node: string; goal: GoalView; teams: MapTeam[]}) {
  const {lang} = useApp(), t = useWords(words), patch = useWords(patchWords), tasks = useWords(taskWords);
  const wiring = flowWiring(goal), name = (id: string) => nodeName(wiring, id, lang, key => teams.find(x => x.key === key)?.name);
  const step = (entry: NonNullable<GoalView['route']>[number]) =>
    `${entry.branch === 'unknown' ? patch.unknown : entry.branchName} → ${name(entry.to)}`;
  const id = readWay(node)?.module ?? node, module = wiring.modules.find(m => m.id === id), title = name(id);

  let body;
  if (id === 'goal') body = <>
    <div className="prewrap rn-long">{goal.text}</div>
    {!!goal.route?.length && <><h3>{t.wayTaken}</h3><ul className="rn-orders">{goal.route.map((entry, i) => <li key={i}>
      <b>{entry.name}</b> {step(entry)}<div className="sm prewrap">{entry.reason}</div></li>)}</ul></>}
  </>;
  else if (module?.kind === 'review') {
    const reviewed = goal.tasks.flatMap(task => {
      const reviews = task.reviews?.filter(r => r.module === id);
      return reviews?.length ? [{task, reviews}] : [];
    });
    body = reviewed.length ? reviewed.map(({task, reviews}) => <div key={task.id} className="rn-task" role="group" aria-label={task.title}>
      <div className="rn-name"><b>{teamName(teams, task.team)} · {task.title}</b></div><Reviews reviews={reviews} /></div>)
      : <div className="mute sm">{t.noReviews}</div>;
  } else if (module) {
    const entry = goal.route?.find(x => x.module === id);
    body = entry ? <><b>{step(entry)}</b><div className="prewrap">{entry.reason}</div></> : <div className="mute sm">{t.notPassed}</div>;
  } else {
    // A task that was split has no result of its own to merge.
    const results = goal.tasks.filter(x => !x.parts);
    body = <>
      <div className="mute sm">{t.mergeText}</div>
      <ul className="rn-orders">{results.map(task => <li key={task.id}><div className="tm-head">
        <span className="tm-grow rn-name">{task.title}</span><Status kind={statusKind(task.status)}>{tasks[task.status]}</Status></div></li>)}</ul>
    </>;
  }
  return <section className="rn-info" aria-label={title}><h2 className="rn-name">{title}</h2>{body}</section>;
}
