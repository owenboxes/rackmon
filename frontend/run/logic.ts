// What the graph shows, built from the goal's tasks. The organisation only adds names and the coordinator tag.
import type {AgentStatus, AppOrg, GoalStatus, GoalView, OrderView, TaskChanges, TaskStatus, TaskView} from '../../shared/app-api.js';
import type {Agent} from '../../shared/model-settings.mjs';
import type {StatusKind} from '../core/format.js';

export type GraphTeam = {id: string; name: string; container: boolean; coordinator: string | null; open: TaskView[]; done: TaskView[]};
export type Graph = {top: {id: string | null; agent: Agent | null}; teams: GraphTeam[]};

/** Finished tasks fold into one line. Failed, stopped and waiting ones stay in sight. */
const finished = (status: TaskStatus) => status === 'applied' || status === 'unchecked';

export function graph(goal: GoalView, org: AppOrg | null): Graph {
  const ids = [...new Set(goal.tasks.map(t => t.team))];
  const tenant = org?.tenants.find(t => t.teams.some(x => ids.includes(x.id))) ?? org?.tenants[0];
  const order = tenant?.teams.map(t => t.id) ?? [], place = (id: string) => (order.indexOf(id) + 1) || order.length + 1;
  return {top: {id: tenant?.topCoordinator.id ?? null, agent: tenant?.topCoordinator.agent ?? null},
    teams: ids.sort((a, b) => place(a) - place(b)).map(id => {
      const team = tenant?.teams.find(t => t.id === id), tasks = goal.tasks.filter(t => t.team === id);
      return {id, name: team?.name ?? id.slice(5), container: tasks[0]!.container, coordinator: team?.coordinator?.id ?? null,
        open: tasks.filter(t => !finished(t.status)), done: tasks.filter(t => finished(t.status))};
    })};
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
