// The picked session: what it does, its task, the orders already sent, a new order, the model and the details.
import {useEffect, useState, type ReactNode} from 'react';
import type {AgentView, GoalView, OrderView, QueueInfo, TaskView} from '../../shared/app-api.js';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {modelLabel} from '../chat/logic.js';
import {errorText} from '../core/client.js';
import {useApp, useResource, useWords} from '../core/context.js';
import {statusKind} from '../core/format.js';
import {agentWords, common, goalWords, taskWords} from '../i18n/common.js';
import {CommandTextarea, useCommandBox} from '../ui/command-box.js';
import {Button, Confirm, Failed, Status, Time} from '../ui/index.js';
import {agentKind, canChangeModel, canDecide, isActive, isQueued, orderState, ordersFor, type GraphTeam} from './logic.js';
import {queueWords, words} from './words.js';
import {AiSettings,type AiChoice} from '../ui/ai-settings.js';

export type Catalog = ModelSettingsView['catalog'] | undefined;
export const modelName = (catalog: Catalog, agent: AgentView, lang: 'ko' | 'en' = 'ko') => {
  const entry = catalog?.find(c => c.provider === agent.cli && c.modelId === agent.model);
  return entry ? modelLabel(entry, agent.model, lang) : agent.model;
};
export function useQueueText() {
  const {lang} = useApp(), codes = useWords(queueWords);
  return (queued: QueueInfo) => (lang === 'ko' ? queued.message : codes[queued.code] ?? queued.message)
    + (queued.files.length ? ` (${queued.files.join(', ')})` : '');
}

/** Runs one request at a time and keeps its failure on screen. */
export function useAction() {
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>(null);
  async function run(request: () => Promise<unknown>) {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {await request(); return true;}
    catch (failure) {setError(failure); return false;}
    finally {setBusy(false);}
  }
  return {busy, error, run};
}

// Typed text survives picking another session, another screen and live updates.
export const typed = new Map<string, string>();
export function useTyped(key: string) {
  const [, redraw] = useState(0);
  return [typed.get(key) ?? '', (value: string) => {if (value) typed.set(key, value); else typed.delete(key); redraw(n => n + 1);}] as const;
}

type Shared = {projectId: string; goal: GoalView; reload(): Promise<unknown>};
/** What a role is called on this screen. */
export type Label = (role: string) => string;

export function TopPanel({projectId, goal, reload, role, agent, controls}: Shared & {role: string | null; agent: string; controls?: ReactNode}) {
  const t = useWords(words), status = useWords(goalWords);
  return <>
    <div className="rn-phead">
      <div className="rn-phead-main">
        <h2 className="rn-name">{t.top}</h2>
        {agent && <div className="mute sm">{agent}</div>}
      </div>
      {controls}
    </div>
    <div><Status kind={statusKind(goal.status)}>{status[goal.status]}</Status></div>
    <div className="rn-card">
      <h3>{t.asked}</h3>
      <div className="prewrap rn-long">{goal.text}</div>
    </div>
    {role && <><Orders orders={ordersFor(goal, role)} status={goal.status} />
      <OrderBox key={role} projectId={projectId} goal={goal} reload={reload} role={role} note={t.toTop} /></>}
  </>;
}

export function AgentPanel({projectId, goal, reload, label, task, agent, team, catalog, details, setDetails, controls}:
  Shared & {label: Label; task: TaskView; agent: AgentView; team: GraphTeam; catalog: Catalog; details: boolean; setDetails(open: boolean): void; controls?: ReactNode}) {
  const t = useWords(words), agents = useWords(agentWords), tasks = useWords(taskWords), queued = useQueueText();
  const coordinator = agent.role === team.coordinator;
  const after = task.after.map(id => goal.tasks.find(x => x.id === id)?.title ?? id);
  const risk = {low: t.riskLow, mid: t.riskMid, high: t.riskHigh}[task.risk];
  return <>
    <div className="rn-phead">
      <div className="bar grow rn-phead-main"><h2 className="grow rn-name">{label(agent.role)}</h2>{coordinator && <span className="rn-tag">{t.coordinator}</span>}</div>
      {controls}
    </div>
    <div><Status kind={agentKind(agent.status, task.status)}>{agents[agent.status]}</Status></div>
    {agent.doing ? <div className="prewrap">{agent.doing}</div> : agent.status === 'idle' && <div className="mute">{t.idle}</div>}

    <div className="rn-card">
      <h3>{t.task}</h3>
      <div className="rn-name"><b>{task.title}</b></div>
      <div className="bar"><Status kind={statusKind(task.status)}>{tasks[task.status]}</Status>
        <span className="mute sm">{risk} · {team.container ? t.container : t.host}</span></div>
      {task.reason && <div className="note sm prewrap">{task.reason}</div>}
      {task.queued && <div className="note sm">{t.queued}: {queued(task.queued)}</div>}
      {after.length > 0 && <div className="mute sm rn-name">{t.after}: {after.join(', ')}</div>}
    </div>

    <Orders orders={ordersFor(goal, agent.role)} status={goal.status} />
    <OrderBox key={agent.role} projectId={projectId} goal={goal} reload={reload} role={agent.role}
      note={!coordinator && (team.coordinator || team.container) ? t.toPair : t.toAgent} />
    <ModelBox projectId={projectId} goal={goal} reload={reload} task={task} agent={agent} name={label(agent.role)} catalog={catalog} />
    <div><Button kind="sec" aria-expanded={details} onClick={() => setDetails(!details)}>{t.details}</Button></div>
    {details && <Details projectId={projectId} goal={goal} reload={reload} label={label} task={task} />}
  </>;
}

function Orders({orders, status}: {orders: OrderView[]; status: GoalView['status']}) {
  const t = useWords(words);
  if (!orders.length) return null;
  return <><h3>{t.orders}</h3><ul className="rn-orders">
    {orders.map((o, i) => <li key={i}>
      <div className="prewrap">{o.text}</div>
      <div className={'sm ' + (orderState(o, status) === 'undelivered' ? 'note' : 'mute')}>{{delivered: t.delivered, queued: t.later, held: t.onResume,
        // A sentence about a next turn is not shown once there is none.
        undelivered: t.undelivered + (o.reason && !isQueued(o.reason) ? ': ' + o.reason : '')}[orderState(o, status)]}
        {' · '}<Time at={o.at} /></div>
    </li>)}
  </ul></>;
}

function OrderBox({projectId, goal, reload, role, note}: Shared & {role: string; note: string}) {
  const {api, navigate} = useApp(), t = useWords(words), {busy, error, run} = useAction();
  const [text, setText] = useTyped(`order:${goal.id}:${role}`);
  const [said, setSaid] = useState<{ok: boolean; text: string} | null>(null);
  const [stopping, setStopping] = useState(false);
  const box = useCommandBox({place: 'work', can: ['team', ...(isActive(goal.status) ? ['stop'] as const : [])], shown: true, room: 1100,
    draft: text, setDraft: value => {setSaid(null); setText(value);},
    run: command => command === 'stop' ? setStopping(true) : navigate({view: 'build', project: projectId})});
  async function stop() {
    await api.call('POST /api/projects/:id/goals/:goal/stop', {params: {id: projectId, goal: goal.id}, request: {}});
    await reload();
  }
  async function send() {
    // A "/" command is never sent to an agent.
    if (box.take(text) || busy) return;
    const value = text;
    if (!value.trim()) return setSaid({ok: false, text: t.emptyOrder});
    setSaid(null);
    await run(async () => {
      const answer = await api.call('POST /api/projects/:id/goals/:goal/orders',
        {params: {id: projectId, goal: goal.id}, request: {role, text: value}});
      if (!answer.delivered && !isQueued(answer.reason)) setSaid({ok: false, text: t.notSent(answer.reason)});
      else {
        // The server has it, so sending it again would double it. Text typed while sending stays.
        if (typed.get(`order:${goal.id}:${role}`) === value) setText('');
        setSaid({ok: true, text: answer.delivered ? t.sent : goal.status === 'stopped' ? t.keptStopped : t.kept});
      }
      await reload();
    });
  }
  return <div className="stack">
    <CommandTextarea box={box} rows={3} maxLength={4000} aria-label={t.order} placeholder={t.orderHint} value={text}
      onChange={event => {setSaid(null); setText(event.target.value);}} />
    <div className="bar"><span className="mute sm grow">{note}</span>
      <Button kind="pri" disabled={busy} onClick={() => void send()}>{busy ? t.sending : t.send}</Button></div>
    <div role="status" className={'sm ' + (said?.ok ? 'mute' : 'note')}>{said?.text}</div>
    {error !== null && <div><Failed error={error} /><div className="mute sm">{t.keep}</div></div>}
    {stopping && <Confirm title={t.stopTitle} body={t.stopBody} action={t.stop} run={stop} onClose={() => setStopping(false)} />}
  </div>;
}

function ModelBox({projectId, goal, reload, task, agent, name, catalog}: Shared & {task: TaskView; agent: AgentView; name:string; catalog: Catalog}) {
  const {api,lang} = useApp(), t = useWords(words);
  const [sent, setSent] = useState(false);
  const value = {agent:agent.cli, model:agent.model, effort:agent.effort ?? ''}, can = canChangeModel(task.status);
  const change = async (next:AiChoice<typeof agent.cli>) => {
    setSent(false);
      await api.call('POST /api/projects/:id/goals/:goal/tasks/:task/model',
        {params: {id: projectId, goal: goal.id, task: task.id}, request: {role: agent.role, model: next.model, effort: next.effort}});
      setSent(true);
      await reload();
  };
  return <div className="stack">
    <div className="rn-model">
      <AiSettings choice={value} name={name} agents={[{value:agent.cli,label:agent.cli==='claude'?'Claude':agent.cli==='codex'?'Codex':agent.cli}]}
        catalog={catalog??[]} agentLocked={lang==='ko'?'이 과제의 에이전트는 고정되어 있습니다.':'This task keeps its agent.'}
        modelLocked={!can?t.modelLater:undefined} onApply={change} />
    </div>
    {!can && <span className="mute sm">{t.modelLater}</span>}
    <div role="status" className="mute sm">{sent && t.modelSent}</div>
  </div>;
}

function Details({projectId, goal, reload, label, task}: Shared & {label: Label; task: TaskView}) {
  const {api, lang} = useApp(), t = useWords(words), shared = useWords(common), {busy, error, run} = useAction();
  const changes = useResource(`changes:${projectId}:${goal.id}:${task.id}`,
    () => api.call('GET /api/projects/:id/goals/:goal/tasks/:task/changes', {params: {id: projectId, goal: goal.id, task: task.id}}),
    event => event.type === 'goal' && event.project === projectId && event.goal === goal.id);
  useEffect(() => {void changes.reload();}, [task.hash, task.status]);
  const data = changes.data, stale = !!data && !!task.hash && data.hash !== task.hash, can = canDecide(task, data);
  const severity: Record<string, string> = {note: t.note, pause: t.pause, stop: t.halt};
  const decide = (decision: 'approve' | 'reject') => void run(async () => {
    try {
      await api.call('POST /api/projects/:id/goals/:goal/tasks/:task/decision',
        {params: {id: projectId, goal: goal.id, task: task.id}, request: {decision, hash: data!.hash!}});
    } finally {
      await reload();
      await changes.reload();
    }
  });
  return <div className="stack">
    <h3>{t.files}</h3>
    {changes.error !== undefined && <Failed error={changes.error} retry={() => void changes.reload()} />}
    {changes.loading && <div className="mute sm" role="status">{shared.loading}</div>}
    {stale && <div className="note sm" role="status">{t.newResult}</div>}
    {data && (data.files.length ? <>
      <ul className="rn-files">{data.files.map(file => <li key={file}>{file}</li>)}</ul>
      {data.truncated && <div role="alert" className="note sm">{t.truncated}</div>}
      <pre className="rn-diff" tabIndex={0} aria-label={t.files}>{data.diff}</pre>
    </> : <div className="mute sm">{t.noChanges}</div>)}

    <h3>{t.audits}</h3>
    {task.audits.length ? <ul className="rn-orders">{task.audits.map((a, i) => <li key={i} className="sm">
      <b>{severity[a.severity] ?? a.severity}</b>{a.agent && ` · ${label(a.agent)}`}
      <div className="prewrap">{a.reason}</div>
      <div className="mute">{[a.decision, a.nudged ? (a.delivered === false ? t.notNudged : t.nudged) : null, a.fallback].filter(Boolean).join(' · ')}</div>
    </li>)}</ul> : <div className="mute sm">{t.noAudits}</div>}

    {(task.container || task.approval) && <>
      <h3>{t.approval}</h3>
      {task.approval ? <div className="sm">
        <b>{({approved: t.approved, rejected: t.rejected, 'needs-user': t.needsUser} as Record<string, string>)[task.approval.status] ?? task.approval.status}</b>
        <div className="prewrap">{task.approval.reason}</div>
        {task.approval.status !== 'needs-user' && <div className="mute">{t.by(task.approval.by === 'user' ? t.user : task.approval.by === 'program' ? t.program : label(task.approval.by))}</div>}
      </div> : <div className="mute sm">{t.noApproval}</div>}
      {task.status === 'needs-user' && <>
        <div className="bar">
          <Button kind="pri" disabled={!can || busy} onClick={() => decide('approve')}>{t.approve}</Button>
          <Button kind="sec" disabled={!can || busy} onClick={() => decide('reject')}>{t.reject}</Button>
        </div>
        {!can && <div className="mute sm">{t.seeFirst}</div>}
      </>}
    </>}
    {error !== null && <div role="alert" className="err sm">{errorText(error, lang)}</div>}
  </div>;
}
