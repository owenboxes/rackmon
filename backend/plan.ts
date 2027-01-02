import {effectiveLimits, type Org, type Team} from '../shared/org.mjs';

export type PlanTask = {
  id: string;
  team: string;
  title: string;
  risk: 'low' | 'mid' | 'high';
  difficulty: 'low' | 'mid' | 'high';
  owns: string[];
  after: string[];
  agents: {role: string; prompt: string}[];
};

export type Plan = {summary: string; tasks: PlanTask[]};

type PlanError = {path: string; message: string};
type Level = 'low' | 'mid' | 'high';

const PLAN_KEYS = ['summary', 'tasks'] as const;
const TASK_KEYS = ['id', 'team', 'title', 'risk', 'difficulty', 'owns', 'after', 'agents'] as const;
const AGENT_KEYS = ['role', 'prompt'] as const;
const TASK_ID_RE = /^task:[a-z0-9][a-z0-9-]{0,40}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const GLOB_RE = /[*?[\]{}]/;
const DRIVE_RE = /^[a-zA-Z]:/;
const MAX_TASKS = 20;
const MAX_TITLE = 200;
const MAX_PROMPT = 20000;
const MAX_AGENTS = 5;
const MAX_OWNS = 50;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isLevel(v: unknown): v is Level {
  return v === 'low' || v === 'mid' || v === 'high';
}

/** The one form paths are compared in: Windows and macOS ignore case, and macOS may report a Korean name decomposed.
 *  For comparing only; a file is opened by the path as it was written. */
export const comparable = (path: string) => path.normalize('NFC').toLowerCase();

// Normalizes a validated relative path into lowercase segments for Windows-safe comparison.
function parsePath(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  if (raw.startsWith('/') || raw.includes('\\') || DRIVE_RE.test(raw)) return null;
  if (CONTROL_RE.test(raw) || GLOB_RE.test(raw)) return null;
  const trimmed = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (trimmed.length === 0) return null;
  const parts = trimmed.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return null;
    out.push(comparable(part));
  }
  return out;
}

function isInside(child: readonly string[], parent: readonly string[]): boolean {
  if (child.length < parent.length) return false;
  for (let i = 0; i < parent.length; i++) {
    if (child[i] !== parent[i]) return false;
  }
  return true;
}

function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  return isInside(a, b) || isInside(b, a);
}

function buildWaves(tasks: readonly PlanTask[], maxTeams: number | null): string[][] {
  const done = new Set<string>();
  let remaining = tasks.slice();
  const waves: string[][] = [];
  while (remaining.length > 0) {
    const wave: string[] = [];
    const usedTeams = new Set<string>();
    const next: PlanTask[] = [];
    for (const task of remaining) {
      const ready = task.after.every(dep => done.has(dep));
      const fits = maxTeams === null || wave.length < maxTeams;
      if (ready && fits && !usedTeams.has(task.team)) {
        wave.push(task.id);
        usedTeams.add(task.team);
      } else {
        next.push(task);
      }
    }
    for (const id of wave) done.add(id);
    waves.push(wave);
    remaining = next;
  }
  return waves;
}

interface TaskMeta {
  index: number;
  id: string | null;
  rawId: string | null;
  owns: string[][];
  afterRaw: {index: number; id: string}[];
  deps: string[];
}

export function checkPlan(
  org: Org,
  tenantId: string,
  value: unknown,
): {ok: true; plan: Plan; waves: string[][]} | {ok: false; errors: PlanError[]} {
  const errors: PlanError[] = [];
  const error = (path: string, message: string): void => {
    errors.push({path, message});
  };
  const checkObject = (v: unknown, path: string, allowedKeys: readonly string[]): v is Record<string, unknown> => {
    if (!isPlainObject(v)) {
      error(path, '객체가 필요합니다.');
      return false;
    }
    for (const key of Object.keys(v)) {
      if (!allowedKeys.includes(key)) {
        error(path ? `${path}.${key}` : key, '허용되지 않은 항목입니다.');
      }
    }
    return true;
  };

  try {
    const tenants = Array.isArray(org?.tenants) ? org.tenants : [];
    const tenant = tenants.find(t => t.id === tenantId);
    const teamMap = new Map<string, Team>();
    const teamOwnsMap = new Map<string, string[][]>();
    if (!tenant) {
      error('', '테넌트를 찾을 수 없습니다.');
    } else {
      for (const team of tenant.teams) {
        teamMap.set(team.id, team);
        const parsed: string[][] = [];
        for (const raw of team.owns) {
          const p = parsePath(raw);
          if (p) parsed.push(p);
        }
        teamOwnsMap.set(team.id, parsed);
      }
    }

    if (!checkObject(value, '', PLAN_KEYS)) return {ok: false, errors};

    const summary = isNonEmptyString(value.summary) ? value.summary : null;
    if (summary === null) error('summary', '요약이 필요합니다.');

    if (!Array.isArray(value.tasks)) {
      error('tasks', '작업 목록이 필요합니다.');
      return {ok: false, errors};
    }
    if (value.tasks.length === 0) error('tasks', '작업이 1개 이상 필요합니다.');
    if (value.tasks.length > MAX_TASKS) {
      error('tasks', '작업은 최대 20개까지 가능합니다.');
    }

    const seenIds = new Set<string>();
    const metas: TaskMeta[] = [];
    const cleanTasks: PlanTask[] = [];

    for (let i = 0; i < value.tasks.length; i++) {
      const tp = `tasks.${i}`;
      const rawTask: unknown = value.tasks[i];
      if (!checkObject(rawTask, tp, TASK_KEYS)) continue;

      const rawId = typeof rawTask.id === 'string' ? rawTask.id : null;
      let validId: string | null = null;
      if (rawId === null || !TASK_ID_RE.test(rawId)) {
        error(`${tp}.id`, '작업 번호 형식이 올바르지 않습니다.');
      } else if (seenIds.has(rawId)) {
        error(`${tp}.id`, '작업 번호가 중복되었습니다.');
      } else {
        seenIds.add(rawId);
        validId = rawId;
      }

      let team: Team | null = null;
      if (!isNonEmptyString(rawTask.team)) {
        error(`${tp}.team`, '팀 번호가 필요합니다.');
      } else {
        const found = teamMap.get(rawTask.team);
        if (!found) error(`${tp}.team`, '이 테넌트에 속한 팀이 아닙니다.');
        else team = found;
      }

      let title = '';
      if (!isNonEmptyString(rawTask.title)) {
        error(`${tp}.title`, '작업 제목이 필요합니다.');
      } else if (rawTask.title.length > MAX_TITLE) {
        error(`${tp}.title`, '작업 제목은 200자를 넘을 수 없습니다.');
      } else {
        title = rawTask.title;
      }

      const risk: Level = isLevel(rawTask.risk) ? rawTask.risk : 'low';
      if (!isLevel(rawTask.risk)) error(`${tp}.risk`, '위험도는 low, mid, high 중 하나여야 합니다.');

      const difficulty: Level = isLevel(rawTask.difficulty) ? rawTask.difficulty : 'low';
      if (!isLevel(rawTask.difficulty)) error(`${tp}.difficulty`, '난이도는 low, mid, high 중 하나여야 합니다.');

      const ownsStrings: string[] = [];
      const parsedOwns: string[][] = [];
      if (!Array.isArray(rawTask.owns)) {
        error(`${tp}.owns`, '담당 경로 목록이 필요합니다.');
      } else {
        if (rawTask.owns.length < 1) error(`${tp}.owns`, '담당 경로는 1개 이상이어야 합니다.');
        if (rawTask.owns.length > MAX_OWNS) error(`${tp}.owns`, '담당 경로는 최대 50개까지 가능합니다.');
        const teamOwns = team ? (teamOwnsMap.get(team.id) ?? []) : [];
        for (let j = 0; j < rawTask.owns.length; j++) {
          const op = `${tp}.owns.${j}`;
          const rawOwn: unknown = rawTask.owns[j];
          const parsed = parsePath(rawOwn);
          if (!parsed || typeof rawOwn !== 'string') {
            error(op, '올바른 상대 경로가 아닙니다.');
          } else {
            ownsStrings.push(rawOwn);
            parsedOwns.push(parsed);
            if (team && !teamOwns.some(base => isInside(parsed, base))) {
              error(op, '팀의 담당 경로 안에 있어야 합니다.');
            }
          }
        }
      }

      const afterStrings: string[] = [];
      const afterRaw: {index: number; id: string}[] = [];
      if (!Array.isArray(rawTask.after)) {
        error(`${tp}.after`, '선행 작업 목록이 필요합니다.');
      } else {
        for (let j = 0; j < rawTask.after.length; j++) {
          const dep: unknown = rawTask.after[j];
          if (!isNonEmptyString(dep)) {
            error(`${tp}.after.${j}`, '선행 작업 번호가 필요합니다.');
          } else {
            afterStrings.push(dep);
            afterRaw.push({index: j, id: dep});
          }
        }
      }

      const cleanAgents: {role: string; prompt: string}[] = [];
      if (!Array.isArray(rawTask.agents)) {
        error(`${tp}.agents`, '에이전트 목록이 필요합니다.');
      } else {
        if (rawTask.agents.length < 1) error(`${tp}.agents`, '에이전트는 1명 이상이어야 합니다.');
        if (rawTask.agents.length > MAX_AGENTS) error(`${tp}.agents`, '에이전트는 최대 5명까지 가능합니다.');
        if (team) {
          const subLimit = effectiveLimits(org, team.id).agents.value;
          const memberCount = team.coordinator ? rawTask.agents.length - 1 : rawTask.agents.length;
          if (subLimit !== null && memberCount > subLimit) {
            error(`${tp}.agents`, '팀의 에이전트 수 제한을 넘었습니다.');
          }
        }
        const seenRoles = new Set<string>();
        const memberById = new Map(team ? team.members.map(m => [m.id, m] as const) : []);
        for (let j = 0; j < rawTask.agents.length; j++) {
          const ap = `${tp}.agents.${j}`;
          const rawAgent: unknown = rawTask.agents[j];
          if (!checkObject(rawAgent, ap, AGENT_KEYS)) continue;

          let role = '';
          if (!isNonEmptyString(rawAgent.role)) {
            error(`${ap}.role`, '역할 번호가 필요합니다.');
          } else {
            role = rawAgent.role;
            const duplicate = seenRoles.has(role);
            if (duplicate) error(`${ap}.role`, '역할이 중복되었습니다.');
            else seenRoles.add(role);

            if (team && !duplicate) {
              const configured=role===team.coordinator?.id?team.coordinator:memberById.get(role);
              if(team.container!==false&&configured?.agent==='antigravity')error(`${ap}.role`,'Antigravity는 컨테이너 없는 팀에서만 쓸 수 있습니다.');
              if (j === 0 && team.coordinator) {
                if (role !== team.coordinator.id) {
                  error(`${ap}.role`, '첫 번째 에이전트는 팀 코디네이터여야 합니다.');
                }
              } else {
                const member = memberById.get(role);
                if (!member) error(`${ap}.role`, '해당 팀의 구성원이 아닙니다.');
                else if (member.kind === 'advisor') error(`${ap}.role`, '자문 역할은 작업에 배정할 수 없습니다.');
              }
            }
          }

          let prompt = '';
          if (!isNonEmptyString(rawAgent.prompt)) {
            error(`${ap}.prompt`, '지시 내용이 필요합니다.');
          } else if (rawAgent.prompt.length > MAX_PROMPT) {
            error(`${ap}.prompt`, '지시 내용은 20000자를 넘을 수 없습니다.');
          } else {
            prompt = rawAgent.prompt;
          }

          cleanAgents.push({role, prompt});
        }
      }

      metas.push({index: i, id: validId, rawId, owns: parsedOwns, afterRaw, deps: []});
      if (validId && team) {
        cleanTasks.push({
          id: validId,
          team: team.id,
          title,
          risk,
          difficulty,
          owns: ownsStrings,
          after: afterStrings,
          agents: cleanAgents,
        });
      }
    }

    const byId = new Map<string, TaskMeta>();
    for (const meta of metas) {
      if (meta.id !== null) byId.set(meta.id, meta);
    }

    // Rule 5: check dependency targets and detect cycles iteratively.
    for (const meta of metas) {
      for (const {index: j, id: dep} of meta.afterRaw) {
        if (meta.rawId !== null && dep === meta.rawId) {
          error(`tasks.${meta.index}.after.${j}`, '자기 자신을 선행 작업으로 둘 수 없습니다.');
        } else if (!byId.has(dep)) {
          error(`tasks.${meta.index}.after.${j}`, '존재하지 않는 작업 번호입니다.');
        } else if (!meta.deps.includes(dep)) {
          meta.deps.push(dep);
        }
      }
    }

    const visitState = new Map<string, number>();
    for (const meta of byId.values()) {
      const startId = meta.id;
      if (startId === null || visitState.get(startId)) continue;
      const stack: {id: string; next: number}[] = [{id: startId, next: 0}];
      visitState.set(startId, 1);
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (!top) break;
        const node = byId.get(top.id);
        if (!node) {
          stack.pop();
          continue;
        }
        if (top.next < node.deps.length) {
          const dep = node.deps[top.next++];
          if (dep === undefined) continue;
          const st = visitState.get(dep) ?? 0;
          if (st === 1) {
            error(`tasks.${node.index}.after`, '작업 의존성에 순환이 있습니다.');
          } else if (st === 0) {
            visitState.set(dep, 1);
            stack.push({id: dep, next: 0});
          }
        } else {
          visitState.set(top.id, 2);
          stack.pop();
        }
      }
    }

    // Rule 6: overlapping owns require direct or indirect dependency.
    const reachCache = new Map<string, Set<string>>();
    const reaches = (fromId: string, targetId: string): boolean => {
      let seen = reachCache.get(fromId);
      if (!seen) {
        seen = new Set<string>();
        const queue = [...(byId.get(fromId)?.deps ?? [])];
        for (let q = 0; q < queue.length; q++) {
          const cur = queue[q];
          if (cur === undefined || seen.has(cur)) continue;
          seen.add(cur);
          const node = byId.get(cur);
          if (node) {
            for (const dep of node.deps) {
              if (!seen.has(dep)) queue.push(dep);
            }
          }
        }
        reachCache.set(fromId, seen);
      }
      return seen.has(targetId);
    };

    for (let i = 0; i < metas.length; i++) {
      const a = metas[i];
      if (!a || a.owns.length === 0) continue;
      for (let j = i + 1; j < metas.length; j++) {
        const b = metas[j];
        if (!b || b.owns.length === 0) continue;
        const overlap = a.owns.some(pa => b.owns.some(pb => pathsOverlap(pa, pb)));
        if (!overlap) continue;
        const linked = a.id !== null && b.id !== null && (reaches(a.id, b.id) || reaches(b.id, a.id));
        if (!linked) {
          error(`tasks.${b.index}.owns`, '의존 관계 없는 다른 작업과 담당 경로가 겹칩니다.');
        }
      }
    }

    let maxTeams: number | null = null;
    const firstTask = cleanTasks[0];
    if (errors.length === 0 && firstTask) {
      maxTeams = effectiveLimits(org, firstTask.team).teamsRunning.value;
      if (maxTeams !== null && (!Number.isInteger(maxTeams) || maxTeams < 1)) {
        error('', '동시 실행 팀 수 제한이 올바르지 않습니다.');
      }
    }

    if (errors.length > 0 || summary === null) return {ok: false, errors};
    return {ok: true, plan: {summary, tasks: cleanTasks}, waves: buildWaves(cleanTasks, maxTeams)};
  } catch {
    error('', '계획 형식이 올바르지 않습니다.');
    return {ok: false, errors};
  }
}
