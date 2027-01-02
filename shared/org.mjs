import {AGENTS, resolve, validateModelId} from './model-settings.mjs';
import {validatePatch} from './patch.mjs';

export const RELATIONS = Object.freeze(['hasTeam', 'topCoordinator', 'coordinator', 'hasMember', 'owns',
  'performedBy', 'basedOn', 'learnedFrom', 'supersedes', 'partOf', 'dependsOn']);

export function relationsOf(org) {
  const triples = [];
  for (const tenant of org.tenants) {
    triples.push([tenant.id, 'topCoordinator', tenant.topCoordinator.id]);
    for (const team of tenant.teams) {
      triples.push([tenant.id, 'hasTeam', team.id]);
      if (team.coordinator) triples.push([team.id, 'coordinator', team.coordinator.id]);
      for (const role of team.members) triples.push([team.id, 'hasMember', role.id]);
      for (const path of team.owns) triples.push([team.id, 'owns', path]);
    }
  }
  return triples;
}

const kinds = ['top', 'team-coordinator', 'worker', 'advisor'];
export function allowed(kind, agent, context = {}) {
  if (!kinds.includes(kind)) return {ok: false, reason: '알 수 없는 역할 종류입니다.'};
  if (!AGENTS.includes(agent)) return {ok: false, reason: '등록되지 않은 AI입니다.'};
  if (['opencode', 'copilot'].includes(agent) && kind !== 'worker') return {ok: false, reason: '이 AI는 컨테이너 없는 팀의 작업자로만 쓸 수 있습니다.'};
  if (agent === 'antigravity' && kind !== 'top' && kind !== 'advisor' && context.container === true) return {ok: false, reason: 'Antigravity는 컨테이너 없는 팀에서만 쓸 수 있습니다.'};
  if (kind === 'top' || kind === 'advisor') {
    if (agent === 'codex') return {ok: false, reason: 'codex는 실행 도구 검증이 끝나지 않아 아직 이 역할을 맡을 수 없습니다.'};
  } else if (agent === 'antigravity' && context.container !== false) {
    return {ok: false, reason: 'Antigravity는 컨테이너 없는 팀에서만 쓸 수 있습니다.'};
  }
  return {ok: true};
}

const teamLimits = ['agents', 'tokensPerTask', 'usdPerTask', 'rework'];
const humanActions = ['irreversibleDelete', 'externalSend', 'changePermissions',
  'changeLimits', 'releaseLimits', 'direction'];
const topActions = ['newRule', 'deleteTests', 'deploy'];
const levels = ['peer', 'team', 'top', 'human'];
const topKeys = ['high', 'unowned', ...topActions];
const every = level => Object.fromEntries(topKeys.map(key => [key, level]));
const floors = {ownLow: 'peer', ownMid: 'peer', crossTeam: 'team', tenantWide: 'top', installHook: 'team', ...every('top')};
const balanced = {ownLow: 'peer', ownMid: 'team', crossTeam: 'team', tenantWide: 'top', installHook: 'team', ...every('top')};
const presets = {
  strict: {ownLow: 'team', ownMid: 'top', crossTeam: 'top', tenantWide: 'human', installHook: 'human', ...every('human')},
  balanced, autonomous: balanced,
};

const nonempty = value => typeof value === 'string' && value.trim() !== '';
function pathKey(value) {
  if (!nonempty(value) || /^[\\/]|:|\0/.test(value)) return null;
  const parts = value.normalize('NFC').toLowerCase().split(/[\\/]+/).filter(p => p && p !== '.');
  if (!parts.length || parts.some(part => /[. ]$/.test(part))) return null;
  return parts.join('/') + '/';
}

export function validateOrg(value) {
  const errors = [], warnings = [], ids = new Set();
  const error = (path, message) => errors.push({path, message});
  // Older presets saved a text-only adviser in a container team. It cannot receive tasks, but the organisation stays valid.
  const inactiveAdvisor = (kind, agent, context, path) => {
    if (kind === 'advisor' && agent === 'antigravity' && context.container === true) {
      warnings.push({path, message: 'Antigravity는 컨테이너 팀에서 활동하지 않습니다. 변경하거나 제거할 수 있습니다.'});
    }
  };
  function object(obj, path, keys) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      error(path || '$', '객체가 필요합니다.');
      return false;
    }
    for (const key of Object.keys(obj)) {
      if (!keys.includes(key)) error(path ? path + '.' + key : key, '허용되지 않은 항목입니다.');
    }
    return true;
  }
  function each(list, path, check) {
    if (!Array.isArray(list)) error(path, '목록이 필요합니다.');
    else list.forEach((item, i) => check(item, path + '.' + i));
  }
  function id(value, path, kind) {
    if (typeof value !== 'string' || !value.startsWith(kind + ':') || !/^[a-z]+:[\p{L}\p{N}_.-]+$/u.test(value)) {
      error(path + '.id', kind + ':이름 형식의 번호가 필요합니다.');
    } else if (ids.has(value)) error(path + '.id', '이미 사용한 번호입니다.');
    else ids.add(value);
  }
  function role(r, path, positions, context = {}) {
    if (!object(r, path, ['id', 'kind', 'agent', 'fallback', 'name', 'model', 'effort'])) return;
    id(r.id, path, 'role');
    const result = allowed(r.kind, r.agent, context);
    if (!positions.includes(r.kind)) error(path + '.kind', '이 자리에 맞지 않는 역할 종류입니다.');
    else if (!result.ok) error(path + '.agent', result.reason);
    else inactiveAdvisor(r.kind, r.agent, context, path + '.agent');
    if (r.name !== undefined && (!nonempty(r.name) || r.name.length > 80 || /\p{Cc}/u.test(r.name))) {
      error(path + '.name', '에이전트 이름은 제어 문자 없이 80자 이내로 입력하세요.');
    }
    if (AGENTS.includes(r.agent)) chosen(r, path);
    if (r.fallback === undefined) return;
    const seen = new Set();
    each(r.fallback, path + '.fallback', (agent, p) => {
      const choice = ['opencode', 'copilot'].includes(agent) ? {ok: false, reason: '이 AI는 대체 AI로 쓸 수 없습니다.'} : allowed(r.kind, agent, context);
      if (!choice.ok) error(p, choice.reason);
      else if (agent === r.agent) error(p, '현재 AI로 넘길 수 없습니다.');
      else if (seen.has(agent)) error(p, '넘길 AI가 중복되었습니다.');
      else inactiveAdvisor(r.kind, agent, context, p);
      seen.add(agent);
    });
  }
  // The model and effort of a role's own AI, judged by the model settings rules. 'cli' is left out: absent means default.
  function chosen({agent, model, effort}, path) {
    if (model !== undefined && (model === 'cli' || !validateModelId(agent, model).ok)) {
      error(path + '.model', '모델 이름을 확인하세요.');
    } else if (effort !== undefined && resolve({agent, task: {model, effort}}).effortArg !== effort) {
      error(path + '.effort', '이 모델에서 쓸 수 없는 effort입니다.');
    }
  }
  function limits(obj, path, keys) {
    if (obj === undefined || !object(obj, path, keys)) return;
    for (const key of keys) {
      const n = obj[key];
      if (n === undefined || n === null) continue;
      const usd = key === 'usdPerTask';
      if (!(usd ? Number.isFinite(n) : Number.isInteger(n)) || n <= 0) {
        error(path + '.' + key, usd ? '양수 또는 null을 입력하세요.' : '양의 정수 또는 null을 입력하세요.');
      }
    }
  }
  function approvals(obj, path) {
    if (obj === undefined || !object(obj, path, [...Object.keys(balanced), ...humanActions])) return;
    for (const [key, level] of Object.entries(obj)) {
      if (humanActions.includes(key) && level !== 'human') error(path + '.' + key, '사용자 승인보다 낮출 수 없습니다.');
        else if (Object.hasOwn(floors, key)) {
          if (!levels.includes(level)) error(path + '.' + key, '알 수 없는 승인 단계입니다.');
          else if (levels.indexOf(level) < levels.indexOf(floors[key])) {
            error(path + '.' + key, key === 'installHook' ? '팀 코디네이터 승인보다 낮출 수 없습니다.' : key === 'crossTeam'
              ? '관련 팀 코디네이터 모두의 승인이 필요합니다.' : '최상위 승인보다 낮출 수 없습니다.');
          }
        }
    }
  }

  const accounts = new Map();
  function account(a, path) {
    if (!object(a, path, ['id', 'agent', 'label'])) return;
    id(a.id, path, 'account');
    if (!AGENTS.includes(a.agent)) error(path + '.agent', '등록되지 않은 AI입니다.');
    else accounts.set(a.agent, (accounts.get(a.agent) ?? 0) + 1);
    if (!nonempty(a.label) || /[^\s@]@[^\s@]/.test(a.label)) error(path + '.label', '이메일이 없는 별명을 입력하세요.');
  }
  function switches(obj, path) {
    const keys = ['claude', 'codex'];
    if (obj === undefined || !object(obj, path, keys)) return;
    for (const key of keys) {
      if (obj[key] === undefined || obj[key] === false) continue;
      const p = path + '.' + key;
      if (obj[key] !== true) error(p, 'true 또는 false를 입력하세요.');
      else {
        if (!(accounts.get(key) >= 2)) error(p, '같은 AI의 계정이 두 개 이상 필요합니다.');
        warnings.push({path: p, message: '사용량 제한 우회는 OpenAI 약관에서 금지하며 Anthropic 일반 약관에서도 금지로 해석됩니다. 계정 제한 위험이 있습니다.'});
      }
    }
  }
  function tenant(t, path) {
    if (!object(t, path, ['id', 'name', 'preset', 'topCoordinator', 'limits', 'accountSwitch', 'teams', 'patch'])) return;
    id(t.id, path, 'tenant');
    if (!nonempty(t.name)) error(path + '.name', '테넌트 이름이 필요합니다.');
    if (t.preset !== undefined && !Object.keys(presets).includes(t.preset)) error(path + '.preset', '알 수 없는 승인 설정입니다.');
    role(t.topCoordinator, path + '.topCoordinator', ['top']);
    limits(t.limits, path + '.limits', ['teamsRunning']);
    switches(t.accountSwitch, path + '.accountSwitch');
    if (t.patch !== undefined) for (const issue of validatePatch(t.patch, t)) error(path + '.patch' + (issue.path ? '.' + issue.path : ''), issue.message);
    const owners = [];
    each(t.teams, path + '.teams', (team, p) => {
      if (!object(team, p, ['id', 'name', 'owns', 'container', 'coordinator', 'members', 'limits', 'approvals'])) return;
      id(team.id, p, 'team');
      if (!nonempty(team.name)) error(p + '.name', '팀 이름이 필요합니다.');
      if (team.container !== undefined && typeof team.container !== 'boolean') {
        error(p + '.container', 'true 또는 false를 입력하세요.');
      }
      const hasContainer = team.container !== false;
      if (team.coordinator !== undefined) role(team.coordinator, p + '.coordinator', ['team-coordinator'], {container:hasContainer});
      else if (hasContainer) error(p + '.coordinator', '컨테이너를 쓰는 팀에는 코디네이터가 필요합니다.');
      each(team.members, p + '.members', (r, rp) => {role(r, rp, ['worker', 'advisor'], {container:hasContainer});if (hasContainer && ['opencode', 'copilot'].includes(r?.agent)) error(rp + '.agent', '이 AI는 컨테이너 없는 팀에서만 쓸 수 있습니다.');});
      if (!hasContainer && team.coordinator === undefined && Array.isArray(team.members)
          && !team.members.some(r => r && typeof r === 'object' && !Array.isArray(r)
            && r.kind === 'worker' && allowed('worker', r.agent,{container:false}).ok)) {
        error(p + '.members', '코디네이터가 없는 팀에는 파일을 고치는 작업자가 1명 이상 필요합니다.');
      }
      limits(team.limits, p + '.limits', teamLimits);
      approvals(team.approvals, p + '.approvals');
      each(team.owns, p + '.owns', (raw, op) => {
        const key = pathKey(raw);
        if (!key) return error(op, '상대 경로를 입력하세요. 각 경로 요소는 점이나 공백으로 끝날 수 없습니다.');
        if (owners.some(o => o.team !== team && (key.startsWith(o.key) || o.key.startsWith(key)))) {
          error(op, '같은 테넌트의 다른 팀과 담당 경로가 겹칩니다.');
        }
        owners.push({team, key});
      });
    });
  }

  if (object(value, '', ['version', 'accounts', 'tenants'])) {
    if (value.version !== 1) error('version', '설정 버전은 1이어야 합니다.');
    if (value.accounts !== undefined) each(value.accounts, 'accounts', account);
    each(value.tenants, 'tenants', tenant);
  }
  return {ok: !errors.length, errors, warnings};
}

function teamOf(org, id) {
  for (const tenant of org.tenants) {
    const team = tenant.teams.find(t => t.id === id);
    if (team) return {tenant, team};
  }
  return {};
}

export function effectiveLimits(org, teamId) {
  const {tenant, team} = teamOf(org, teamId);
  if (!team) throw new RangeError('등록되지 않은 팀입니다.');
  function limit(value, fallback = null) {
    if (value === undefined) return {state: fallback === null ? 'undecided' : 'default', value: fallback};
    return {state: value === null ? 'released' : 'set', value};
  }
  const result = {teamsRunning: limit(tenant.limits?.teamsRunning, 2)};
  const defaults = {agents: 4, rework: 2};
  for (const key of teamLimits) result[key] = limit(team.limits?.[key], defaults[key]);
  return result;
}

export function requiredApprover(org, change) {
  const {authorTeam, action, risk, reversible, paths} = change;
  const {tenant, team} = teamOf(org, authorTeam);
  const human = {level: 'human', teamIds: []};
  if (!team || reversible !== true || !['low', 'mid', 'high'].includes(risk)
      || !['edit', 'tenantWide', 'installHook', ...topActions].includes(action)
      || !Array.isArray(paths) || (!paths.length && action === 'edit')) return human;
  const affected = new Set([team]);
  let unowned = false;
  for (const path of paths) {
    const key = pathKey(path);
    if (!key) return human;
    const owner = tenant.teams.find(t => t.owns.some(root => {
      const prefix = pathKey(root);
      return prefix && key.startsWith(prefix);
    }));
    if (owner) affected.add(owner);
    else unowned = true;
  }
  const scope = action === 'tenantWide' ? 'tenantWide' : affected.size > 1 ? 'crossTeam'
    : risk === 'low' ? 'ownLow' : 'ownMid';
  const defaults = presets[tenant.preset ?? 'balanced'];
  const keys = [scope];
  if (risk === 'high') keys.push('high');
  if (unowned) keys.push('unowned');
  if (topActions.includes(action) || action === 'installHook') keys.push(action);
  // A hook runs on its own later, so beyond the author's own files it goes to the top.
  let rank = action === 'installHook' && (affected.size > 1 || unowned) ? levels.indexOf('top') : 0;
  for (const key of keys) {
    rank = Math.max(rank, levels.indexOf(floors[key]));
    for (const participant of scope === 'tenantWide' ? tenant.teams : affected) {
      const level = participant.approvals?.[key] ?? defaults?.[key];
      if (!levels.includes(level)) return human;
      rank = Math.max(rank, levels.indexOf(level));
    }
  }
  const level = levels[rank] === 'team' && [...affected].some(t => !t.coordinator) ? 'top' : levels[rank];
  return {level, teamIds: level === 'team' ? [...affected].map(t => t.id) : []};
}
