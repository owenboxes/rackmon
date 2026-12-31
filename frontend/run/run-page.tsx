// What really runs for one work: the top coordinator, then teams and their agents, and the picked session.
import {useEffect, useRef, useState} from 'react';
import type {GoalView, TaskView} from '../../shared/app-api.js';
import {useApp, useLoad, useResource, useWords} from '../core/context.js';
import {statusKind} from '../core/format.js';
import {agentWords, common, goalWords, taskWords} from '../i18n/common.js';
import {repeatsStatus} from '../project/logic.js';
import {AGENT_NAMES, roleLabel} from '../team/logic.js';
import {Tree} from '../team/tree.js';
import {Button, Failed, Money, Status, Time} from '../ui/index.js';
import {agentKind, graph, isActive, roleNames, type Graph, type GraphTeam} from './logic.js';
import {AgentPanel, modelName, TopPanel, useAction, useQueueText, useTyped, typed, type Catalog, type Label} from './panel.js';
import {words} from './words.js';

/** task null is the top coordinator. */
type Picked = {task: string | null; role: string} | null;
/** The real server announces only goal status changes, so progress is read again while the work goes on. */
const REFRESH = 3000;

export function RunPage({projectId, goalId}: {projectId: string; goalId: string}) {
  const {api, navigate} = useApp(), t = useWords(words), shared = useWords(common);
  const goal = useResource(`goal:${projectId}:${goalId}`,
    () => api.call('GET /api/projects/:id/goals/:goal', {params: {id: projectId, goal: goalId}}),
    event => event.type === 'goal' && event.project === projectId && event.goal === goalId);
  const org = useResource('org:' + projectId, async () => (await api.call('GET /api/projects/:id/org', {params: {id: projectId}})).org,
    event => event.type === 'org' && event.project === projectId);
  const projects = useResource('projects', async () => (await api.call('GET /api/projects')).projects, event => event.type === 'project');
  const name = projects.data?.find(p => p.id === projectId)?.name ?? t.unknownProject;
  const active = !!goal.data && isActive(goal.data.status), {reload} = goal;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void reload(), REFRESH);
    return () => clearInterval(timer);
  }, [active, reload]);

  return <section data-screen="run" data-project={projectId} data-goal={goalId}>
    <div className="tm-crumb"><Button onClick={() => navigate({view: 'project', project: projectId})} title={name}>{name}</Button>
      /<span>{goal.data?.text ?? t.work}</span></div>
    {goal.error !== undefined && <Failed error={goal.error} retry={() => void reload()} />}
    {org.error !== undefined && <Failed error={org.error} retry={() => void org.reload()} />}
    {goal.loading && <div className="mute sm" role="status">{shared.loading}</div>}
    {goal.data && <Work projectId={projectId} goal={goal.data} view={graph(goal.data, org.data ?? null)} names={roleNames(org.data ?? null)}
      reload={reload} />}
  </section>;
}

function Work({projectId, goal, view, names, reload}:
  {projectId: string; goal: GoalView; view: Graph; names: Map<string, string>; reload(): Promise<unknown>}) {
  const {api, lang, navigate} = useApp(), t = useWords(words), status = useWords(goalWords), queued = useQueueText();
  const catalog = useLoad('models', () => api.call('GET /api/workplace/model-settings')).data?.catalog;
  const [picked, setPicked] = useState<Picked>(null), [details, setDetails] = useState(false);
  const panel = useRef<HTMLElement>(null), action = useAction();
  const params = {id: projectId, goal: goal.id};
  const pick = (next: Picked, open = false) => {
    setPicked(next);
    setDetails(open);
    // Below the graph on a narrow window, so it is brought into view; live updates never scroll.
    if (matchMedia('(max-width: 1000px)').matches) requestAnimationFrame(() => panel.current?.scrollIntoView({block: 'nearest'}));
  };
  const control = (route: 'POST /api/projects/:id/goals/:goal/stop' | 'POST /api/projects/:id/goals/:goal/resume') =>
    void action.run(async () => {await api.call(route, {params, request: {}}); await reload();});

  const task = picked?.task ? goal.tasks.find(x => x.id === picked.task) : undefined;
  const agent = task?.agents.find(a => a.role === picked!.role);
  const team = task && view.teams.find(x => x.id === task.team);
  const shared = {projectId, goal, reload};
  const label: Label = id => names.get(id) ?? (id === view.top.id ? t.top : roleLabel(id, lang));
  const topText = [view.top.id && names.get(view.top.id), view.top.agent && AGENT_NAMES[view.top.agent]].filter(Boolean).join(' · ');

  return <>
    <div className="bar">
      <h1 className="grow rn-title" title={goal.text}>{goal.text}</h1>
      <Status kind={statusKind(goal.status)}>{status[goal.status]}</Status>
      {isActive(goal.status) && <Button kind="sec" disabled={action.busy} onClick={() => control('POST /api/projects/:id/goals/:goal/stop')}>{t.stop}</Button>}
      {goal.status === 'stopped' && <Button kind="pri" disabled={action.busy} onClick={() => control('POST /api/projects/:id/goals/:goal/resume')}>{t.resume}</Button>}
      <Button kind="sec" onClick={() => navigate({view: 'build', project: projectId})}>{t.setUp}</Button>
    </div>
    <div className="mute sm">{t.usage}: <Money usd={goal.cost.usd} partial={goal.cost.partial} /></div>
    {action.error !== null && <Failed error={action.error} />}

    {goal.limit && <div className="note" role="status">{goal.status === 'stopped' ? t.limitStop : t.limitWait}
      {goal.limit.resetsAt !== null && <> · {t.resets} <Time at={goal.limit.resetsAt} /></>}</div>}
    {goal.queued && <div className="note" role="status">{queued(goal.queued)}</div>}
    {goal.reason && !repeatsStatus(goal.reason, status[goal.status]) && <div className={'prewrap ' + (goal.status === 'failed' ? 'err' : 'note')}>{goal.reason}</div>}
    {goal.status === 'failed' && <div className="bar"><span>{t.failedNext}</span>
      <Button kind="sec" onClick={() => navigate({view: 'project', project: projectId})}>{t.toProject}</Button></div>}
    {goal.status === 'unchecked' && <div className="note">{t.uncheckedNext}</div>}
    {goal.status === 'stopped' && !goal.limit && <div className="mute sm">{t.stoppedNext}</div>}
    {goal.summary && <div><b>{t.result}</b> <span className="prewrap">{goal.summary}</span></div>}

    <Waiting {...shared} view={view} pick={pick} />

    <div className="rn-cols">
      <div className="rn-graph">
        <Tree label={t.graph} top={
          <button type="button" className="tm-node tm-topnode rn-node" aria-pressed={!!picked && picked.task === null}
            onClick={() => pick({task: null, role: view.top.id ?? ''})}>
            <b>{t.top}</b>
            {topText && <span className="mute sm">{topText}</span>}
            <Status kind={statusKind(goal.status)}>{status[goal.status]}</Status>
          </button>}
          teams={view.teams.map(x => ({key: x.id, node: <TeamBox team={x} label={label} catalog={catalog} picked={picked} pick={pick} />}))} />
        {!view.teams.length && <div className="mute sm rn-center">{t.noTasks}</div>}
      </div>
      <aside className="rn-panel" ref={panel} aria-label={!picked ? t.work : picked.task === null ? t.top : label(picked.role)}>
        {picked && picked.task === null
          ? <TopPanel {...shared} role={view.top.id} agent={topText} />
          : task && agent && team
            ? <AgentPanel key={`${task.id} ${agent.role}`} {...shared} label={label} task={task} agent={agent} team={team} catalog={catalog}
                details={details} setDetails={setDetails} />
            : <p className="mute">{t.pick}</p>}
      </aside>
    </div>
  </>;
}

/** What waits for the user: a question, approvals and a held result. */
function Waiting({projectId, goal, reload, view, pick}: {projectId: string; goal: GoalView; reload(): Promise<unknown>; view: Graph;
  pick(next: Picked, open?: boolean): void}) {
  const {api} = useApp(), t = useWords(words), answering = useAction(), landing = useAction();
  const [answer, setAnswer] = useTyped(`answer:${goal.id}`);
  const waiting = goal.tasks.filter(x => x.status === 'needs-user');
  if (!goal.question && !waiting.length && !goal.hold) return null;
  const send = () => void answering.run(async () => {
    const value = answer;
    await api.call('POST /api/projects/:id/goals/:goal/answer', {params: {id: projectId, goal: goal.id}, request: {text: value}});
    if (typed.get(`answer:${goal.id}`) === value) setAnswer('');
    await reload();
  });
  const land = () => void landing.run(async () => {
    await api.call('POST /api/projects/:id/git', {params: {id: projectId}, request: {action: 'land', goal: goal.id}});
    await reload();
  });
  const open = (task: TaskView) => {
    const role = task.agents[0]?.role;
    if (role) pick({task: task.id, role}, true);
  };
  return <div className="ask" role="group" aria-label={t.check}>
    <h2>{t.check}</h2>
    {goal.question && <div className="stack">
      <b className="prewrap">{goal.question}</b>
      <textarea rows={2} maxLength={4000} aria-label={t.answerHint} placeholder={t.answerHint} value={answer}
        onChange={event => setAnswer(event.target.value)} />
      <div className="bar"><Button kind="pri" disabled={answering.busy || !answer.trim()} onClick={send}>{t.answer}</Button></div>
      {answering.error !== null && <div><Failed error={answering.error} /><div className="mute sm">{t.keep}</div></div>}
    </div>}
    {waiting.map(task => <div key={task.id} className="bar rn-waiting">
      <span className="grow rn-name">{t.needsYou(task.title)}{view.teams.find(x => x.id === task.team) && task.reason
        && <span className="mute sm"> {task.reason}</span>}</span>
      <Button kind="sec" onClick={() => open(task)}>{task.container ? t.decide : t.look}</Button>
    </div>)}
    {goal.hold && <div className="stack">
      <span>{t.held}</span>
      <ul className="rn-files">{goal.hold.files.map(file => <li key={file}>{file}</li>)}</ul>
      <div className="bar"><Button kind="pri" disabled={landing.busy} onClick={land}>{t.land}</Button></div>
      {landing.error !== null && <Failed error={landing.error} />}
    </div>}
  </div>;
}

function TeamBox({team, label, catalog, picked, pick}:
  {team: GraphTeam; label: Label; catalog: Catalog; picked: Picked; pick(next: Picked): void}) {
  const t = useWords(words), [shown, setShown] = useState(false);
  // The picked session is never folded away.
  const open = shown || team.done.some(x => x.id === picked?.task);
  const unchecked = team.done.filter(x => x.status === 'unchecked').length, applied = team.done.length - unchecked;
  return <div className={'tm-box' + (team.container ? ' on' : '')} role="group" aria-label={team.name}>
    <div className="tm-head"><b className="tm-grow">{team.name}</b><span className="mute sm">{team.container ? t.container : t.host}</span></div>
    {team.open.map(task => <TaskBlock key={task.id} task={task} team={team} label={label} catalog={catalog} picked={picked} pick={pick} />)}
    {team.done.length > 0 && <Button className="rn-done sm" aria-expanded={open} onClick={() => setShown(!open)}>
      <span className={'dot ' + (unchecked ? 'wait' : 'done')} aria-hidden="true" />
      {[t.finished(team.done.length), applied && t.finishedApplied(applied), unchecked && t.finishedUnchecked(unchecked)].filter(Boolean).join(' · ')}
    </Button>}
    {open && team.done.map(task => <TaskBlock key={task.id} task={task} team={team} label={label} catalog={catalog} picked={picked} pick={pick} />)}
  </div>;
}

function TaskBlock({task, team, label, catalog, picked, pick}:
  {task: TaskView; team: GraphTeam; label: Label; catalog: Catalog; picked: Picked; pick(next: Picked): void}) {
  const t = useWords(words), tasks = useWords(taskWords), agents = useWords(agentWords), queued = useQueueText();
  // Tasks that have not started take one line per agent, so a long queue stays readable.
  const waiting = task.status === 'pending' || task.status === 'queued' || task.status === 'blocked';
  return <div className="rn-task" role="group" aria-label={task.title}>
    <div className="tm-head"><span className="tm-grow rn-clamp" title={task.title}>{task.title}</span>
      <Status kind={statusKind(task.status)}>{tasks[task.status]}</Status></div>
    {task.queued ? <span className="note sm">{queued(task.queued)}</span>
      : task.reason && <span className="note sm rn-clamp" title={task.reason}>{task.reason}</span>}
    {task.agents.map(agent => <button type="button" key={agent.role} className="tm-node rn-node"
      aria-pressed={picked?.task === task.id && picked.role === agent.role} onClick={() => pick({task: task.id, role: agent.role})}>
      <span className="tm-head"><b className="tm-grow">{label(agent.role)}</b>
        {agent.role === team.coordinator && <span className="rn-tag">{t.coordinator}</span>}</span>
      {!waiting && <>
        <span className="mute sm">{modelName(catalog, agent)}</span>
        <span><Status kind={agentKind(agent.status, task.status)}>{agents[agent.status]}</Status></span>
        {agent.doing && <span className="sm rn-clamp">{agent.doing}</span>}
      </>}
    </button>)}
  </div>;
}
