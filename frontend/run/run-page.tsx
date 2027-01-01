// What really runs for one work: the top coordinator, then teams and their agents, and the picked session.
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {GoalView, TaskView, OrgView} from '../../shared/app-api.js';
import {inDesktop} from '../core/desktop.js';
import {useApp, useLoad, useResource, useWords} from '../core/context.js';
import {statusKind} from '../core/format.js';
import {agentWords, common, goalWords, taskWords} from '../i18n/common.js';
import {repeatsStatus} from '../project/logic.js';
import {AGENT_NAMES, roleLabel} from '../team/logic.js';
import {aiLetter} from '../core/ai.js';
import {Tree} from '../team/tree.js';
import {words as teamWords} from '../team/words.js';
import {useTeamView, ViewSwitch} from '../team/view-switch.js';
import {waitingFor} from './rack.js';
import {Button, Failed, Money, Select, Status, Time} from '../ui/index.js';
import {agentKind, graph, isActive, roleNames, type Graph, type GraphTeam} from './logic.js';
import {AgentPanel, modelName, TopPanel, useAction, useQueueText, useTyped, typed, type Catalog, type Label} from './panel.js';
import {words} from './words.js';

/** task null is the top coordinator. */
type Picked = {task: string | null; role: string} | null;
/** The real server announces only goal status changes, so progress is read again while the work goes on. */
const REFRESH = 3000;
const PHONE_MEDIA = '(max-width: 779px), (max-height: 500px)';
// The desktop app keeps its desktop layout down to its smallest window (app.tsx does the same).
const onPhone = () => !inDesktop() && typeof matchMedia === 'function' && matchMedia(PHONE_MEDIA).matches;

const Icon = ({path}: {path: string}) =>
  <svg viewBox="0 0 16 16" aria-hidden="true" className="rn-ico"><path d={path} /></svg>;

export function RunPage({projectId, goalId}: {projectId: string; goalId: string}) {
  const {api, navigate} = useApp(), t = useWords(words), shared = useWords(common);
  const [layout, setLayout] = useTeamView();
  const [expanded, setExpanded] = useState(false);
  const goal = useResource(`goal:${projectId}:${goalId}`,
    () => api.call('GET /api/projects/:id/goals/:goal', {params: {id: projectId, goal: goalId}}),
    event => event.type === 'goal' && event.project === projectId && event.goal === goalId);
  const org = useResource('org:' + projectId, () => api.call('GET /api/projects/:id/org', {params: {id: projectId}}),
    event => event.type === 'org' && event.project === projectId);
  const projects = useResource('projects', async () => (await api.call('GET /api/projects')).projects, event => event.type === 'project');
  const name = projects.data?.find(p => p.id === projectId)?.name ?? t.unknownProject;
  const active = !!goal.data && isActive(goal.data.status), {reload} = goal;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void reload(), REFRESH);
    return () => clearInterval(timer);
  }, [active, reload]);

  return <section data-screen="run" data-layout={layout} data-project={projectId} data-goal={goalId} data-expanded={expanded ? 'true' : undefined}>
    <div className="tm-crumb"><Button onClick={() => navigate({view: 'project', project: projectId})} title={name}>{name}</Button>
      /<span>{goal.data?.text ?? t.work}</span></div>
    {goal.error !== undefined && <Failed error={goal.error} retry={() => void reload()} />}
    {org.error !== undefined && <Failed error={org.error} retry={() => void org.reload()} />}
    {goal.loading && <div className="mute sm" role="status">{shared.loading}</div>}
    {goal.data && <Work projectId={projectId} goal={goal.data} view={graph(goal.data, org.data?.org ?? null)} names={roleNames(org.data?.org ?? null)}
      rack={layout === 'rack'} org={org.data} viewSwitch={<ViewSwitch view={layout} setView={setLayout} />} reload={reload} expanded={expanded} setExpanded={setExpanded} />}
  </section>;
}

function Work({projectId, goal, view, names, reload, org, viewSwitch, rack, expanded, setExpanded}:
  {rack: boolean; org: OrgView | undefined; viewSwitch: React.ReactNode; projectId: string; goal: GoalView; view: Graph; names: Map<string, string>; reload(): Promise<unknown>;
    expanded: boolean; setExpanded(open: boolean): void}) {
  const {api, lang, navigate} = useApp(), t = useWords(words), status = useWords(goalWords), queued = useQueueText();
  const catalog = useLoad('models', () => api.call('GET /api/workplace/model-settings')).data?.catalog;
  const [picked, setPicked] = useState<Picked>(null), [details, setDetails] = useState(false);
  const panel = useRef<HTMLElement>(null), action = useAction();
  const savedScroll = useRef(0), savedGraph = useRef(0), wasExpanded = useRef(false);
  const expandBtn = useRef<HTMLButtonElement>(null), backBtn = useRef<HTMLButtonElement>(null);
  const params = {id: projectId, goal: goal.id};

  const task = picked?.task ? goal.tasks.find(x => x.id === picked.task) : undefined;
  const agent = task?.agents.find(a => a.role === picked!.role);
  const team = task && view.teams.find(x => x.id === task.team);
  const showTop = !!picked && picked.task === null;
  const showAgent = !!(task && agent && team);
  const hasPanel = showTop || showAgent;
  const isExpanded = expanded && hasPanel;

  useEffect(() => {if (expanded && !hasPanel) setExpanded(false);}, [expanded, hasPanel, setExpanded]);

  useLayoutEffect(() => {
    const main = panel.current?.closest('main') ?? document.querySelector<HTMLElement>('main.main');
    if (isExpanded) {
      if (main) main.scrollTop = 0;
      backBtn.current?.focus();
    } else if (wasExpanded.current) {
      wasExpanded.current = false;
      if (main) main.scrollTop = savedScroll.current;
      // On a tall window the graph scrolls by itself beside the panel (run.css).
      const graph = main?.querySelector('.rn-graph');
      if (graph) graph.scrollTop = savedGraph.current;
      if (hasPanel) expandBtn.current?.focus();
    }
  }, [isExpanded]);

  useEffect(() => {
    if (!isExpanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (onPhone()) return;
      event.preventDefault();
      setExpanded(false);
    };
    addEventListener('keydown', onKeyDown);
    return () => removeEventListener('keydown', onKeyDown);
  }, [isExpanded, setExpanded]);

  const pick = (next: Picked, open = false) => {
    setPicked(next);
    setDetails(open);
    // Below the graph on a narrow desktop window, so it is brought into view; live updates never scroll.
    if (typeof matchMedia === 'function' && matchMedia('(max-width: 1000px)').matches && !onPhone())
      requestAnimationFrame(() => panel.current?.scrollIntoView({block: 'nearest'}));
  };
  const expand = () => {
    const main = panel.current?.closest('main');
    if (main) savedScroll.current = main.scrollTop;
    savedGraph.current = main?.querySelector('.rn-graph')?.scrollTop ?? 0;
    wasExpanded.current = true;
    setExpanded(true);
  };
  const shrink = () => setExpanded(false);
  const closePanel = () => {setExpanded(false); setPicked(null);};
  const control = (route: 'POST /api/projects/:id/goals/:goal/stop' | 'POST /api/projects/:id/goals/:goal/resume') =>
    void action.run(async () => {await api.call(route, {params, request: {}}); await reload();});

  const shared = {projectId, goal, reload};
  const label: Label = id => names.get(id) ?? (id === view.top.id ? t.top : roleLabel(id, lang));
  const topText = [view.top.id && names.get(view.top.id), view.top.agent && AGENT_NAMES[view.top.agent]].filter(Boolean).join(' · ');
  const controls = !isExpanded ? <div className="rn-panel-acts">
    <button type="button" ref={expandBtn} className="rn-ib" aria-label={t.expand} title={t.expand} onClick={expand}>
      <Icon path="M9.5 3H13v3.5M6.5 13H3V9.5M13 3 9 7M3 13l4-4" />
    </button>
    <button type="button" className="rn-ib" aria-label={t.closePanel} title={t.closePanel} onClick={closePanel}>
      <Icon path="m4 4 8 8M12 4l-8 8" />
    </button>
  </div> : undefined;

  return <>
    <div className="rn-head">
      <div className="bar">
        <h1 className="grow rn-title" title={goal.text}>{goal.text}</h1>
        <Status kind={statusKind(goal.status)}>{status[goal.status]}</Status>{viewSwitch}
        {isActive(goal.status) && <Button kind="sec" disabled={action.busy} onClick={() => control('POST /api/projects/:id/goals/:goal/stop')}>{t.stop}</Button>}
        {goal.status === 'stopped' && <Button kind="pri" disabled={action.busy} onClick={() => control('POST /api/projects/:id/goals/:goal/resume')}>{t.resume}</Button>}
        <Button kind="sec" onClick={() => navigate({view: 'build', project: projectId})}>{t.setUp}</Button>
      </div>
      <div className="mute sm">{t.usage}: <Money usd={goal.cost.usd} partial={goal.cost.partial} /></div>
    </div>
    {action.error !== null && <Failed error={action.error} />}

    <div className="rn-banners">
      {goal.limit && <div className="rn-banner rn-warn note" role="status">{goal.status === 'stopped' ? t.limitStop : t.limitWait}
        {goal.limit.resetsAt !== null && <> · {t.resets} <Time at={goal.limit.resetsAt} /></>}</div>}
      {goal.queued && <div className="rn-banner rn-warn note" role="status">{queued(goal.queued)}</div>}
      {goal.status === 'failed' ? <div className="rn-banner rn-bad stack">
        {goal.reason && !repeatsStatus(goal.reason, status[goal.status]) && <div className="err prewrap">{goal.reason}</div>}
        <div className="bar"><span className="grow">{t.failedNext}</span>
          <Button kind="sec" onClick={() => navigate({view: 'project', project: projectId})}>{t.toProject}</Button></div>
      </div> : goal.reason && !repeatsStatus(goal.reason, status[goal.status]) && <div className="rn-banner rn-warn note prewrap">{goal.reason}</div>}
      {goal.status === 'unchecked' && <div className="rn-banner rn-warn note">{t.uncheckedNext}</div>}
      {goal.status === 'stopped' && !goal.limit && <div className="mute sm">{t.stoppedNext}</div>}
      {goal.summary && <div className="rn-banner"><b>{t.result}</b> <span className="prewrap">{goal.summary}</span></div>}
    </div>

    <Waiting {...shared} view={view} pick={pick} />

    <div className={'rn-cols' + (hasPanel ? ' rn-open' : '')}>
      <div className="rn-graph">
        <Tree label={t.graph} top={
          <button type="button" className="tm-node tm-topnode rn-node" aria-pressed={showTop}
            onClick={() => pick({task: null, role: view.top.id ?? ''})}>
            <b>{t.top}</b>
            {topText && <span className="mute sm">{topText}</span>}
            <Status kind={statusKind(goal.status)}>{status[goal.status]}</Status>
            {Number.isFinite(goal.cost.usd) && <span className="rn-top-cost mute sm">{t.cost}: <Money usd={goal.cost.usd} partial={goal.cost.partial} /></span>}
          </button>}
          teams={view.teams.map(x => ({key: x.id, node: <TeamBox rack={rack} team={x} goal={goal} view={view} limits={org?.limits[x.id]} label={label} catalog={catalog} picked={picked} pick={pick} />}))} />
        {!view.teams.length && <div className="mute sm rn-center">{t.noTasks}</div>}
      </div>
      {hasPanel && <aside className="rn-panel" ref={panel} aria-label={showTop ? t.top : label(picked!.role)}>
        {showAgent && task!.agents.length > 1 && <Select label={t.session} value={picked!.role}
          options={task!.agents.map(a => ({value: a.role, label: `${label(a.role)} · ${AGENT_NAMES[a.cli]}`}))}
          onChange={role => pick({task: task!.id, role})} />}
        {isExpanded && <div className="rn-expand-bar">
          <button type="button" ref={backBtn} className="rn-back" onClick={shrink}>
            <Icon path="M9.5 4 5.5 8l4 4" /><span>{t.backToGraph}</span>
          </button>
          <button type="button" className="rn-ib" aria-label={t.closePanel} title={t.closePanel} onClick={closePanel}>
            <Icon path="m4 4 8 8M12 4l-8 8" />
          </button>
        </div>}
        {showTop
          ? <TopPanel {...shared} role={view.top.id} agent={topText} controls={controls} />
          : <AgentPanel key={`${task!.id} ${agent!.role}`} {...shared} label={label} task={task!} agent={agent!} team={team!} catalog={catalog}
              details={details} setDetails={setDetails} controls={controls} />}
      </aside>}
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
      <Button kind="sec" onClick={() => open(task)}>{task.approval ? t.decide : t.look}</Button>
    </div>)}
    {goal.hold && <div className="stack">
      <span>{t.held}</span>
      <ul className="rn-files">{goal.hold.files.map(file => <li key={file}>{file}</li>)}</ul>
      <div className="bar"><Button kind="pri" disabled={landing.busy} onClick={land}>{t.land}</Button></div>
      {landing.error !== null && <Failed error={landing.error} />}
    </div>}
  </div>;
}

function TeamBox({team, goal, view, limits, label, catalog, picked, pick, rack}:
  {rack: boolean; team: GraphTeam; goal: GoalView; view: Graph; limits: OrgView['limits'][string] | undefined; label: Label; catalog: Catalog; picked: Picked; pick(next: Picked, open?: boolean): void}) {
  const t = useWords(words), teams = useWords(teamWords), [shown, setShown] = useState(false);
  // The picked session is never folded away.
  const open = shown || team.done.some(x => x.id === picked?.task);
  const unchecked = team.done.filter(x => x.status === 'unchecked').length, applied = team.done.length - unchecked;
  return <div className={'tm-box' + (team.container ? ' on' : '')} role="group" aria-label={team.name}>
    <div className="tm-team-info"><div className="tm-head"><b className="tm-grow">{team.name}</b><span className="mute sm">{team.container ? t.container : t.host}</span></div>
    {!team.container && <span className="note sm">{teams.hostNote}</span>}
    </div><div className="rn-team-tasks">{team.open.map(task => <TaskBlock rack={rack} key={task.id} task={task} goal={goal} view={view} team={team} label={label} catalog={catalog} picked={picked} pick={pick} />)}
    {team.done.length > 0 && <Button className="rn-done sm" aria-expanded={open} onClick={() => setShown(!open)}>
      <span className={'dot ' + (unchecked ? 'wait' : 'done')} aria-hidden="true" />
      {[t.finished(team.done.length), applied && t.finishedApplied(applied), unchecked && t.finishedUnchecked(unchecked)].filter(Boolean).join(' · ')}
    </Button>}
    {(rack || open) && team.done.map(task => <TaskBlock rack={rack} key={task.id} task={task} goal={goal} view={view} team={team} label={label} catalog={catalog} picked={picked} pick={pick} />)}
    </div><div className="tm-limits">{(limits?.usdPerTask?.value != null || limits?.tokensPerTask?.value != null) && <>
      <b>{t.taskLimits}</b>{limits?.usdPerTask?.value != null && <span>{t.cost} ${limits.usdPerTask.value}</span>}
      {limits?.tokensPerTask?.value != null && <span>{t.tokens} {limits.tokensPerTask.value}</span>}</>}</div>
  </div>;
}

function TaskBlock({task, goal, view, team, label, catalog, picked, pick, rack}:
  {rack: boolean; task: TaskView; goal: GoalView; view: Graph; team: GraphTeam; label: Label; catalog: Catalog; picked: Picked; pick(next: Picked, open?: boolean): void}) {
  const {lang} = useApp(), t = useWords(words), tasks = useWords(taskWords), agents = useWords(agentWords), queued = useQueueText();
  // Tasks that have not started take one line per agent, so a long queue stays readable.
  const waiting = task.status === 'pending' || task.status === 'queued' || task.status === 'blocked';
  const dependencies = waitingFor(task, goal, new Map(view.teams.map(t => [t.id, t.name])));
  const compact = rack && task.status !== 'running' && task.status !== 'needs-user' && task.agents.length > 0;
  if (compact) return <div className="rn-task" role="group" aria-label={task.title} data-compact="true">
    <button type="button" className="rn-task-brief" onClick={() => pick({task: task.id, role: task.agents[0]!.role})}>
      <span className="rn-clamp" title={task.title}>{task.title}</span><Status kind={statusKind(task.status)}>{tasks[task.status]}</Status>
    </button></div>;
  return <div className="rn-task" role="group" aria-label={task.title}>
    <div className="rn-task-full">
    <div className="tm-head"><span className="tm-grow rn-clamp" title={task.title}>{task.title}</span>
      <Status kind={statusKind(task.status)}>{tasks[task.status]}</Status></div>
    {task.queued ? <span className="note sm">{queued(task.queued)}</span>
      : task.reason && <span className="note sm rn-clamp" title={task.reason}>{task.reason}</span>}
    {(waiting || task.status === 'waiting') && dependencies.length > 0 &&
      <span className="rn-dependencies mute sm">{t.waitingFor}: {dependencies.join(', ')}</span>}
    {task.status === 'needs-user' && task.agents[0] && <Button className="rn-rack-decision" kind="sec"
      onClick={() => pick({task: task.id, role: task.agents[0]!.role}, true)}>{t.resultCheck} · {task.title}</Button>}
    <div className="tm-members">{task.agents.map(agent => <button type="button" key={agent.role} className="tm-node rn-node"
      aria-pressed={picked?.task === task.id && picked.role === agent.role} onClick={() => pick({task: task.id, role: agent.role})}>
      <span className="tm-ai" aria-hidden="true">{aiLetter(agent.cli, AGENT_NAMES[agent.cli])}</span>
      <span className="tm-head"><b className="tm-grow">{label(agent.role)}</b>
        {agent.role === team.coordinator && <span className="rn-tag">{t.coordinator}</span>}</span>
      {!waiting && <>
        <span className="rn-slot-model mute sm" title={agent.model}>{modelName(catalog, agent, lang)}</span>
        <span className="rn-slot-state"><Status kind={agentKind(agent.status, task.status)}>{agents[agent.status]}</Status></span>
        {agent.doing && <span className="rn-slot-activity sm rn-clamp">{agent.doing}</span>}
      </>}
    </button>)}</div></div>
  </div>;
}
