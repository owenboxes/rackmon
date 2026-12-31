import type {GoalView, TaskView} from '../../shared/app-api.js';

export function level(usage: number | null | undefined, limit: number | null | undefined): number | null {
  return usage == null || !Number.isFinite(usage) || usage < 0 || limit == null || !Number.isFinite(limit) || limit <= 0
    ? null : Math.min(1, usage / limit);
}
export function waitingFor(task: TaskView, goal: GoalView, names: Map<string, string>): string[] {
  return task.after.flatMap(id => {
    const dependency = goal.tasks.find(t => t.id === id);
    return dependency?.status === 'applied' ? [] : [dependency ? `${names.get(dependency.team) ?? dependency.team} · ${dependency.title}` : id];
  });
}
