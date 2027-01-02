// What really runs for one work: what needs the user, the flow map, what the chosen box holds and the opened session.
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {GoalView, TaskView, OrgView} from '../../shared/app-api.js';
import {inDesktop} from '../core/desktop.js';
import {useApp, useLoad, useResource, useWords} from '../core/context.js';
import {statusKind} from '../core/format.js';
import {common, goalWords} from '../i18n/common.js';
import {repeatsStatus} from '../project/logic.js';
import {AGENT_NAMES, roleLabel} from '../team/logic.js';
import {Button, Failed, Money, Select, Status, Time} from '../ui/index.js';
import {NodeDetail, TeamDetail, type Session} from './detail.js';
import {defaultNode, graph, isActive, mapTeams, roleNames, type Graph} from './logic.js';
import {RunMap} from './map.js';
import {AgentPanel, TopPanel, useAction, useQueueText, useTyped, typed, type Label} from './panel.js';
import {words} from './words.js';

/** The real server announces only goal status changes, so progress is read again while the work goes on. */
const REFRESH = 3000;
const PHONE_MEDIA = '(max-width: 779px), (max-height: 500px)';
// The desktop app keeps its desktop layout down to its smallest window (app.tsx does the same).
const onPhone = () => !inDesktop() && typeof matchMedia === 'function' && matchMedia(PHONE_MEDIA).matches;

/** Scrolls just enough to show the top of what the user chose. Live updates never call it. */
function reveal(element: HTMLElement | null, height: number) {
  const main = element?.closest('main');
  if (!element || !main) return;
  const box = element.getBoundingClientRect(), top = main.getBoundingClientRect().top;
  const move = box.top < top ? box.top - top - 8 : Math.max(0, Math.min(box.height, height) - (innerHeight - box.top));
  main.scrollTop += move;
}

const Icon = ({path}: {path: string}) =>
  <svg viewBox="0 0 16 16" aria-hidden="true" className="rn-ico"><path d={path} /></svg>;

export function RunPage({projectId, goalId}: {projectId: string; goalId: string}) {
  const {api, navigate} = useApp(), t = useWords(words), shared = useWords(common);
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

  return <section data-screen="run" data-project={projectId} data-goal={goalId} data-expanded={expanded ? 'true' : undefined}>
    <div className="tm-crumb"><Button onClick={() => navigate({view: 'project', project: projectId})} title={name}>{name}</Button>
      /<span>{goal.data?.text ?? t.work}</span></div>
    {goal.error !== undefined && <Failed error={goal.error} retry={() => void reload()} />}
    {org.error !== undefined && <Failed error={org.error} retry={() => void org.reload()} />}
    {goal.loading && <div className="mute sm" role="status">{shared.loading}</div>}
    {goal.data && <Work key={goal.data.id} projectId={projectId} goal={goal.data} view={graph(goal.data, org.data?.org ?? null)}
      org={org.data} orgRead={!org.loading} reload={reload} expanded={expanded} setExpanded={setExpanded} />}
  </section>;
}

function Work({projectId, goal, view, reload, org, orgRead, expanded, setExpanded}:
  {projectId: string; goal: GoalView; view: Graph; org: OrgView | undefined; orgRead: boolean; reload(): Promise<unknown>;
    expanded: boolean; setExpanded(open: boolean): void}) {
  const {api, lang, navigate} = useApp(), t = useWords(words), status = useWords(goalWords), queued = useQueueText();
  const catalog = useLoad('models', () => api.call('GET /api/workplace/model-settings')).data?.catalog;
  /** chosen: the box the user picked. Until then the map follows the work. */
  const [chosen, setChosen] = useState<string | null>(null), [session, setSession] = useState<Session | null>(null);
  const [details, setDetails] = useState(false);
  const panel = useRef<HTMLElement>(null), detail = useRef<HTMLDivElement>(null), action = useAction();
  const savedScroll = useRef(0), wasExpanded = useRef(false);
  const expandBtn = useRef<HTMLButtonElement>(null), backBtn = useRef<HTMLButtonElement>(null);
  const params = {id: projectId, goal: goal.id};

  const names = roleNames(org?.org ?? null);
  const label: Label = id => names.get(id) ?? (id === view.top.id ? t.top : roleLabel(id, lang));
  const teams = mapTeams(goal, org?.org ?? null, label);
  const known = (node: string) => !node.startsWith('team:') || teams.some(x => x.key === node);
  const node = chosen !== null && known(chosen) ? chosen : defaultNode(goal, teams.map(x => x.key));
  const chosenTeam = teams.find(x => x.key === node);

  const task = session ? goal.tasks.find(x => x.id === session.task) : undefined;
  const agent = task?.agents.find(a => a.role === session!.role);
  const team = task && view.teams.find(x => x.id === task.team);
  const hasPanel = !!(task && agent && team);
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

  const choose = (next: string, keyboard: boolean) => {
    // Another box has another content, so the session of the one before is closed. What was typed in it is kept.
    if (next !== node) {setSession(null); setExpanded(false);}
    setChosen(next);
    requestAnimationFrame(() => {
      if (keyboard) detail.current?.focus({preventScroll: true});
      reveal(detail.current, 220);
    });
  };
  const open = (next: Session, withDetails = false) => {
    const found = goal.tasks.find(x => x.id === next.task);
    if (found) setChosen(found.team);
    setSession(next);
    setDetails(withDetails);
    // The phone shows the session over the screen (app.tsx).
    if (!onPhone()) requestAnimationFrame(() => {
      // Narrower, the panel is under the chosen box: as much of it as fits is brought up.
      if (matchMedia('(max-width: 1000px)').matches) panel.current?.scrollIntoView({block: 'nearest'});
      else reveal(panel.current, 420);
    });
  };
  /** Working inside the chosen box keeps it there. */
  const keep = () => {if (chosen === null) setChosen(node);};
  const expand = () => {
    const main = panel.current?.closest('main');
    if (main) savedScroll.current = main.scrollTop;
    wasExpanded.current = true;
    setExpanded(true);
  };
  const shrink = () => setExpanded(false);
  const closePanel = () => {setExpanded(false); setSession(null);};
  const control = (route: 'POST /api/projects/:id/goals/:goal/stop' | 'POST /api/projects/:id/goals/:goal/resume') =>
    void action.run(async () => {await api.call(route, {params, request: {}}); await reload();});

  const shared = {projectId, goal, reload};
  const preparing = goal.status === 'running' ? goal.tasks.find(x => x.status === 'running' && x.preparing)?.preparing : undefined;
  const bannerReason = goal.reason ?? (preparing ? t.preparing(preparing) : null);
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
        <Status kind={statusKind(goal.status)}>{status[goal.status]}</Status>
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
      </div> : bannerReason && !repeatsStatus(bannerReason, status[goal.status]) && <div className="rn-banner rn-warn note prewrap">{bannerReason}</div>}
      {goal.status === 'unchecked' && <div className="rn-banner rn-warn note">{t.uncheckedNext}</div>}
      {goal.status === 'stopped' && !goal.limit && <div className="mute sm">{t.stoppedNext}</div>}
      {goal.summary && <div className="rn-banner"><b>{t.result}</b> <span className="prewrap">{goal.summary}</span></div>}
    </div>

    <Waiting {...shared} view={view} open={open} />

    {/* Drawn once the team settings are read, so the direction that fits is taken from the whole map. */}
    {orgRead && <RunMap goal={goal} teams={teams} selected={node} onSelect={choose} />}

    <div className={'rn-cols' + (hasPanel ? ' rn-open' : '')}>
      <div className="rn-detail" ref={detail} tabIndex={-1} onClickCapture={keep} onFocusCapture={event => {if (event.target !== detail.current) keep();}}>
        {!goal.tasks.length && <div className="mute sm">{t.noTasks}</div>}
        {node === 'coordinator'
          ? <section className="rn-top" aria-label={t.top}><TopPanel {...shared} role={view.top.id} agent={topText} /></section>
          : chosenTeam
            ? <TeamDetail key={chosenTeam.key} team={chosenTeam} limits={org?.limits[chosenTeam.key]} goal={goal} teams={teams} label={label}
                catalog={catalog} session={session} open={open} choose={choose} />
            : <NodeDetail node={node} goal={goal} teams={teams} />}
      </div>
      {hasPanel && <aside className="rn-panel" ref={panel} aria-label={label(session!.role)}>
        {task!.agents.length > 1 && <Select label={t.session} value={session!.role}
          options={task!.agents.map(a => ({value: a.role, label: `${label(a.role)} · ${AGENT_NAMES[a.cli]}`}))}
          onChange={role => open({task: task!.id, role})} />}
        {isExpanded && <div className="rn-expand-bar">
          <button type="button" ref={backBtn} className="rn-back" onClick={shrink}>
            <Icon path="M9.5 4 5.5 8l4 4" /><span>{t.backToGraph}</span>
          </button>
          <button type="button" className="rn-ib" aria-label={t.closePanel} title={t.closePanel} onClick={closePanel}>
            <Icon path="m4 4 8 8M12 4l-8 8" />
          </button>
        </div>}
        <AgentPanel key={`${task!.id} ${agent!.role}`} {...shared} label={label} task={task!} agent={agent!} team={team!} catalog={catalog}
          details={details} setDetails={setDetails} controls={controls} />
      </aside>}
    </div>
  </>;
}

/** What waits for the user: a question, approvals and a held result. */
function Waiting({projectId, goal, reload, view, open}: {projectId: string; goal: GoalView; reload(): Promise<unknown>; view: Graph;
  open(next: Session, details?: boolean): void}) {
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
  const look = (task: TaskView) => {
    const role = task.agents[0]?.role;
    if (role) open({task: task.id, role}, true);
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
      <Button kind="sec" onClick={() => look(task)}>{task.approval ? t.decide : t.look}</Button>
    </div>)}
    {goal.hold && <div className="stack">
      <span>{t.held}</span>
      <ul className="rn-files">{goal.hold.files.map(file => <li key={file}>{file}</li>)}</ul>
      <div className="bar"><Button kind="pri" disabled={landing.busy} onClick={land}>{t.land}</Button></div>
      {landing.error !== null && <Failed error={landing.error} />}
    </div>}
  </div>;
}
