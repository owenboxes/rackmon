// What the work screen shows, built from the goal's tasks. The organisation only adds names and the coordinator tag.
import {usesContainer, type AgentStatus, type AgentView, type AppOrg, type GoalStatus, type GoalView, type OrderView, type TaskChanges, type TaskStatus, type TaskView} from '../../shared/app-api.js';
import type {Agent} from '../../shared/model-settings.mjs';
import type {StatusKind} from '../core/format.js';
import type {FlowTeam, Working} from '../patch/flow-map.js';
import type {Wiring} from '../patch/logic.js';

export type GraphTeam = {id: string; name: string; container: boolean; coordinator: string | null; open: TaskView[]; done: TaskView[]};
export type Graph = {top: {id: string | null; agent: Agent | null}; teams: GraphTeam[]};

/** Finished tasks fold into one line. Failed, stopped and waiting ones stay in sight. */
const finished = (status: TaskStatus) => status === 'applied' || status === 'unchecked';

const tenantWith = (org: AppOrg | null, ids: readonly string[]) => org?.tenants.find(t => t.teams.some(x => ids.includes(x.id))) ?? org?.tenants[0];

export function graph(goal: GoalView, org: AppOrg | null): Graph {
  const ids = [...new Set(goal.tasks.map(t => t.team))];
  const tenant = tenantWith(org, ids);
  const order = tenant?.teams.map(t => t.id) ?? [], place = (id: string) => (order.indexOf(id) + 1) || order.length + 1;
  return {top: {id: tenant?.topCoordinator.id ?? null, agent: tenant?.topCoordinator.agent ?? null},
    teams: ids.sort((a, b) => place(a) - place(b)).map(id => {
      const team = tenant?.teams.find(t => t.id === id), tasks = goal.tasks.filter(t => t.team === id);
      return {id, name: team?.name ?? id.slice(5), container: tasks[0]!.container, coordinator: team?.coordinator?.id ?? null,
        open: tasks.filter(t => !finished(t.status)), done: tasks.filter(t => finished(t.status))};
    })};
}

// ---- The flow map

/** The cables the goal started with, without the ones the map fills in by itself. A goal from before they were saved gets
 *  the default wiring. */
export const flowWiring = (goal: GoalView): Wiring => !goal.wiring ? {modules: [], cables: []}
  : {modules: goal.wiring.modules, cables: goal.wiring.cables.map(({normal, ...cable}) => cable)};

export type MapTeam = FlowTeam & {container: boolean; coordinator: string | null};
/** The teams of the goal's wiring (of now, without one) and every team that has a task, also one removed since. */
export function mapTeams(goal: GoalView, org: AppOrg | null, label: (role: string) => string): MapTeam[] {
  const used = goal.tasks.map(t => t.team), tenant = tenantWith(org, goal.wiring?.teams ?? used);
  const ids = [...new Set([...goal.wiring?.teams ?? tenant?.teams.map(t => t.id) ?? [], ...used])];
  return ids.map(id => {
    const team = tenant?.teams.find(t => t.id === id), tasks = goal.tasks.filter(t => t.team === id);
    const coordinator = team?.coordinator?.id ?? null;
    // Who is in the team now, and whoever else a task of this goal was given to.
    const roles = [...new Set([...team ? [...team.coordinator ? [team.coordinator] : [], ...team.members].map(r => r.id) : [],
      ...tasks.flatMap(t => t.agents.map(a => a.role))])];
    return {key: id, name: team?.name ?? id.slice(5), coordinator, container: tasks[0]?.container ?? (team ? usesContainer(team) : true),
      agents: roles.map(role => ({key: role, name: label(role), coord: role === coordinator}))};
  });
}

/** Who works now. A split task reads as running while its parts do anything, so it never counts by itself. */
export function working(goal: GoalView): Working {
  const running = goal.tasks.filter(t => t.status === 'running' && !t.parts);
  return {teams: new Set(running.map(t => t.team)),
    agents: new Set(running.flatMap(t => t.agents.filter(a => a.status === 'working').map(a => a.role)))};
}

const URGENT: readonly TaskStatus[] = ['needs-user', 'failed', 'blocked', 'paused', 'waiting', 'stopped'];
/** The state a team's tasks ask the user to look at, the most urgent first. */
export const attention = (tasks: readonly TaskView[]): TaskStatus | null =>
  URGENT.find(status => tasks.some(t => t.status === status && !t.parts)) ?? null;

/** The box chosen before the user picks one: the team that works, else the one that needs the user, else the last one. */
export function defaultNode(goal: GoalView, order: readonly string[]): string {
  // A split task ran nothing; only when there is nothing else does its team stand for the work.
  const own = goal.tasks.filter(t => !t.parts), tasks = own.length ? own : goal.tasks;
  const first = (status: TaskStatus) => order.find(id => tasks.some(t => t.team === id && t.status === status));
  const time = (task: TaskView) => task.endedAt ?? task.startedAt ?? '';
  const latest = tasks.reduce((best, task) => time(task) > best ? time(task) : best, '');
  // Without times, or with the same one, the later team on the map is the last.
  return first('running') ?? first('needs-user') ??
    [...order].reverse().find(id => tasks.some(t => t.team === id && time(t) === latest)) ?? 'coordinator';
}

/** The names the user gave, by role id. A role without one is labelled from its id. */
export const roleNames = (org: AppOrg | null): Map<string, string> => new Map((org?.tenants ?? [])
  .flatMap(t => [t.topCoordinator, ...t.teams.flatMap(x => [...(x.coordinator ? [x.coordinator] : []), ...x.members])])
  .flatMap(r => r.name ? [[r.id, r.name]] : []));

/** The server may keep an order with another task of the same role, or with the goal. */
export const ordersFor = (goal: GoalView, role: string): OrderView[] =>
  [...goal.orders, ...goal.tasks.flatMap(t => t.orders)].filter(o => o.role === role).sort((a, b) => a.at.localeCompare(b.at));

/** Sentences of backend/coordinator.ts for an order it keeps and hands over later. A test holds them to the server's. */
const LATER = ['다음 차례에 전달합니다.', '다음에 부를 때 전달합니다.'];
export const isQueued = (reason: string | null) => reason !== null && LATER.includes(reason);
/** held: the work is stopped or paused, and resuming it hands the order over. */
export const orderState = (order: Pick<OrderView, 'delivered' | 'reason'>, goal: GoalStatus): 'delivered' | 'queued' | 'held' | 'undelivered' =>
  order.delivered ? 'delivered' : !isQueued(order.reason) ? 'undelivered' : isActive(goal) ? 'queued' : goal === 'stopped' ? 'held' : 'undelivered';

export function agentKind(status: AgentStatus, task: TaskStatus): StatusKind {
  if (status === 'working') return 'work';
  if (status === 'waiting') return 'wait';
  if (status === 'failed') return 'fail';
  // An agent that finished its part is not success until the task is applied.
  if (status === 'done') return task === 'applied' ? 'done' : task === 'unchecked' ? 'wait' : 'idle';
  return 'idle';
}

export const isActive = (status: GoalStatus) => ['planning', 'queued', 'running', 'waiting', 'needs-user', 'landing'].includes(status);
export const canChangeModel = (status: TaskStatus) => status === 'running' || status === 'waiting' || status === 'paused';
/** A decision is for the result on screen only, including host teams that requested approval. */
export const canDecide = (task: TaskView, changes: Pick<TaskChanges, 'hash'> | undefined) =>
  (task.container || !!task.approval) && task.status === 'needs-user' && !!task.hash && changes?.hash === task.hash;

/** CLI-only commands are read only for a non-coordinator Claude worker on a running containerless task. */
export const canUseCliCommands = (task: Pick<TaskView, 'container' | 'status'>, agent: Pick<AgentView, 'role' | 'cli'>, coordinator: string | null) =>
  agent.cli === 'claude' && agent.role !== coordinator && !task.container && task.status === 'running';

export type CommandOrderState = 'queued' | 'running' | 'done' | 'failed' | 'not-run';
export function commandOrderState(order: Pick<OrderView, 'delivered' | 'reason' | 'result'>, goal: GoalStatus): CommandOrderState {
  if (order.result) return order.result.ok ? 'done' : 'failed';
  if (order.delivered) return isActive(goal) ? 'running' : 'not-run';
  if (isQueued(order.reason)) return isActive(goal) ? 'queued' : 'not-run';
  return 'failed';
}

/** Short command results (up to 3 lines) are shown immediately without folding. */
export const isShortResult = (text: string) => text.trim().replace(/\r\n/g, '\n').split('\n').length <= 3;
