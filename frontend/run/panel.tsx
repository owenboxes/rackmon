// The picked session: what it does, its task, the orders already sent, a new order, the model and the details.
import {useEffect, useId, useRef, useState, type ReactNode} from 'react';
import type {AgentView, CliCommand, GoalView, OrderView, QueueInfo, TaskView} from '../../shared/app-api.js';
import type {ModelSettingsView} from '../../shared/workplace.js';
import {modelLabel} from '../chat/logic.js';
import {errorText} from '../core/client.js';
import {useApp, useResource, useWords} from '../core/context.js';
import {statusKind, type StatusKind} from '../core/format.js';
import {agentWords, common, goalWords, taskWords} from '../i18n/common.js';
import {CommandTextarea, commandWords, useCommandBox, type CliRunMeta} from '../ui/command-box.js';
import {cliCommandsToList, commandIn, hasSlashCommandName, isEntry, type Command} from '../ui/commands.js';
import {Button, Confirm, Failed, Status, Time} from '../ui/index.js';
import {agentKind, canChangeModel, canDecide, canUseCliCommands, commandOrderState, isActive, isQueued, isShortResult, orderState, ordersFor, type GraphTeam} from './logic.js';
import {Markdown} from './markdown.js';
import {queueWords, taskReason, words} from './words.js';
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
  const {lang} = useApp(), t = useWords(words), agents = useWords(agentWords), tasks = useWords(taskWords), queued = useQueueText();
  const coordinator = agent.role === team.coordinator;
  const after = task.after.map(id => goal.tasks.find(x => x.id === id)?.title ?? id);
  const risk = {low: t.riskLow, mid: t.riskMid, high: t.riskHigh}[task.risk];
  const reason = taskReason(task, lang);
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
      {reason && <div className="note sm prewrap">{reason}</div>}
      {task.queued && <div className="note sm">{t.queued}: {queued(task.queued)}</div>}
      {after.length > 0 && <div className="mute sm rn-name">{t.after}: {after.join(', ')}</div>}
    </div>

    <Orders orders={ordersFor(goal, agent.role)} status={goal.status} />
    <OrderBox key={agent.role} projectId={projectId} goal={goal} reload={reload} role={agent.role}
      task={task} agent={agent} coordinator={coordinator}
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
    {orders.map((o, i) => o.command
      ? <CommandOrderItem key={`${o.at}:${i}`} order={o} status={status} />
      : <li key={`${o.at}:${i}`}>
        <div className="prewrap">{o.text}</div>
        <div className={'sm ' + (orderState(o, status) === 'undelivered' ? 'note' : 'mute')}>{{delivered: t.delivered, queued: t.later, held: t.onResume,
          // A sentence about a next turn is not shown once there is none.
          undelivered: t.undelivered + (o.reason && !isQueued(o.reason) ? ': ' + o.reason : '')}[orderState(o, status)]}
          {' · '}<Time at={o.at} /></div>
      </li>)}
  </ul></>;
}

function CommandOrderItem({order, status}: {order: OrderView; status: GoalView['status']}) {
  const t = useWords(words), state = commandOrderState(order, status), bodyId = useId();
  const cmd = order.command!;
  const resultText = (order.result?.text ?? (state === 'failed' && order.reason && !isQueued(order.reason) ? order.reason : '')).trim();
  const short = !resultText || isShortResult(resultText);
  const [open, setOpen] = useState(false);
  const kind: StatusKind = state === 'running' ? 'work' : state === 'queued' ? 'wait' : state === 'failed' ? 'fail' : state === 'done' ? 'done' : 'idle';
  const label = {queued: t.cmdQueued, running: t.cmdRunning, done: t.cmdDone, failed: t.cmdFailed, 'not-run': t.cmdNotRun}[state];
  return <li className={'rn-cmd-order' + (state === 'failed' ? ' rn-cmd-fail-item' : '')}>
    <div className="rn-cmd-line">
      <span className="rn-cmd-name">/{cmd.name}</span>
      {cmd.args && <span className="rn-cmd-args">{cmd.args}</span>}
    </div>
    <div className="rn-cmd-meta sm">
      <Status kind={kind}>{label}</Status>
      <span className="mute">{' · '}<Time at={order.at} /></span>
    </div>
    {resultText && (short
      ? <div className={'rn-cmd-result sm' + (state === 'failed' ? ' rn-cmd-fail' : '')}><Markdown text={resultText} /></div>
      : <div className="rn-cmd-fold">
        <button type="button" className="rn-cmd-toggle sm" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
          {open ? t.hideResult : t.showResult}
        </button>
        {open && <div id={bodyId} className={'rn-cmd-result sm' + (state === 'failed' ? ' rn-cmd-fail' : '')}><Markdown text={resultText} /></div>}
      </div>)}
  </li>;
}

function useCliCommands(projectId: string, goalId: string, taskId: string | undefined, enabled: boolean) {
  const {api} = useApp();
  const key = enabled && taskId ? `${projectId}:${goalId}:${taskId}` : '';
  const [retryTick, setRetryTick] = useState(0);
  const [state, setState] = useState<{key: string; status: 'loading' | 'ready' | 'error'; commands: Command[]}>({key: '', status: 'loading', commands: []});
  const turn = useRef(0);
  useEffect(() => {
    if (!key || !taskId) return;
    const myTurn = ++turn.current;
    setState(old => old.key === key && old.status === 'ready' ? old : {key, status: 'loading', commands: []});
    let gone = false;
    void api.call('GET /api/projects/:id/goals/:goal/tasks/:task/commands', {params: {id: projectId, goal: goalId, task: taskId}})
      .then(answer => {
        if (!gone && turn.current === myTurn) setState({key, status: 'ready', commands: cliCommandsToList(answer.commands)});
      })
      .catch(() => {
        if (!gone && turn.current === myTurn) setState({key, status: 'error', commands: []});
      });
    return () => {gone = true;};
  }, [api, key, projectId, goalId, taskId, retryTick]);
  if (!key) return {status: 'idle' as const, commands: [] as Command[], retry: () => {}};
  const current = state.key === key ? state : {key, status: 'loading' as const, commands: [] as Command[]};
  return {status: current.status, commands: current.commands, retry: () => setRetryTick(n => n + 1)};
}

function OrderBox({projectId, goal, reload, role, note, task, agent, coordinator}:
  Shared & {role: string; note: string; task?: TaskView; agent?: AgentView; coordinator?: boolean}) {
  const {api, lang, navigate} = useApp(), t = useWords(words), cmdWords = useWords(commandWords), {busy, error, run} = useAction();
  const typedKey = `order:${goal.id}:${role}`;
  const [text, setText] = useTyped(typedKey);
  const [said, setSaid] = useState<{ok: boolean; text: string} | null>(null);
  const [stopping, setStopping] = useState(false);

  const isClaude = agent?.cli === 'claude';
  const canCli = !!(task && agent && canUseCliCommands(task, agent, coordinator ? agent.role : null));
  const cli = useCliCommands(projectId, goal.id, task?.id, canCli);

  const unknownNote = (draft: string): string | null => {
    if (!isClaude || !hasSlashCommandName(draft)) return null;
    if (canCli && cli.status === 'loading') return t.cliLoading;
    if (canCli && cli.status === 'error') return t.cliNotLoaded;
    return t.cliUnavailable;
  };

  async function sendCli(command: CliCommand, meta: CliRunMeta) {
    if (busy) return;
    if (meta.multiline) return setSaid({ok: false, text: t.cliOneLine});
    const value = command.args ? `/${command.name} ${command.args}` : `/${command.name}`;
    const keepOther = meta.fromPanel && !!meta.raw && !isEntry(meta.raw, box.list, lang);
    if (!keepOther && typed.get(typedKey) !== value) setText(value);
    setSaid(null);
    await run(async () => {
      const answer = await api.call('POST /api/projects/:id/goals/:goal/orders',
        {params: {id: projectId, goal: goal.id}, request: {role, text: value, command}});
      if (!answer.delivered && !isQueued(answer.reason)) setSaid({ok: false, text: t.notSent(answer.reason)});
      else {
        if (!keepOther && typed.get(typedKey) === value) setText('');
        setSaid({ok: true, text: answer.delivered ? t.sent : t.cmdKept});
      }
      await reload();
    });
  }

  const box = useCommandBox({place: 'work', can: ['team', ...(isActive(goal.status) ? ['stop'] as const : [])], shown: true, room: 1100,
    draft: text, setDraft: value => {setSaid(null); setText(value);},
    extra: canCli ? cli.commands : undefined,
    cli: canCli ? {label: t.claudeOnly, status: cli.status, retry: cli.retry} : undefined,
    runCli: (command, meta) => {void sendCli(command, meta);},
    unknownNote,
    run: command => command === 'stop' ? setStopping(true) : navigate({view: 'build', project: projectId})});
  async function stop() {
    await api.call('POST /api/projects/:id/goals/:goal/stop', {params: {id: projectId, goal: goal.id}, request: {}});
    await reload();
  }
  async function send() {
    if (busy) return;
    // A "/" command is handled here: RackMon commands never reach the agent; CLI commands send with command payload.
    const found = commandIn(text, box.list);
    if (found === 'unavailable') return setSaid({ok: false, text: cmdWords.unavailable});
    if (box.take(text)) return;
    const unknown = unknownNote(text);
    if (unknown) return setSaid({ok: false, text: unknown});
    const value = text;
    if (!value.trim()) return setSaid({ok: false, text: t.emptyOrder});
    setSaid(null);
    await run(async () => {
      const answer = await api.call('POST /api/projects/:id/goals/:goal/orders',
        {params: {id: projectId, goal: goal.id}, request: {role, text: value}});
      if (!answer.delivered && !isQueued(answer.reason)) setSaid({ok: false, text: t.notSent(answer.reason)});
      else {
        // The server has it, so sending it again would double it. Text typed while sending stays.
        if (typed.get(typedKey) === value) setText('');
        setSaid({ok: true, text: answer.delivered ? t.sent : goal.status === 'stopped' ? t.keptStopped : t.kept});
      }
      await reload();
    });
  }
  return <div className="stack rn-order">
    <CommandTextarea box={box} rows={3} maxLength={4000} aria-label={t.order} placeholder={t.orderHint} value={text}
      onChange={event => {setSaid(null); setText(event.target.value);}}
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          void send();
        }
      }} />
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
