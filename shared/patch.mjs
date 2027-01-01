// Kept independent of org and model-settings: this module also runs in the browser.
export const REVIEW_ENABLED = false;
const agents = ['claude', 'codex', 'antigravity', 'opencode', 'copilot'];
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const copy = v => JSON.parse(JSON.stringify(v));
const key = c => JSON.stringify([typeof c.from === 'string' ? c.from : null, typeof c.out === 'string' ? c.out : '']);

function expand(patch, teams) {
  const cables = copy(patch.cables).map(c => ({...c, normal: false}));
  const plugged = new Set(cables.map(key));
  function normal(from, out, destinations) {
    if (plugged.has(key({from, out}))) return;
    for (const to of destinations) cables.push({from, ...(out === undefined ? {} : {out}), to, normal: true});
  }
  normal('goal', undefined, ['coordinator']);
  normal('coordinator', undefined, teams);
  for (const team of teams) normal(team, undefined, ['merge']);
  for (const m of patch.modules) normal(m.id, m.kind === 'classify' ? 'unknown' : 'pass', [m.kind === 'classify' ? 'coordinator' : 'merge']);
  return {version: 1, modules: copy(patch.modules), teams: [...teams], cables};
}

export function validatePatch(patch, tenant) {
  const errors = [];
  const error = (path, message) => errors.push({path, message});
  function object(v, path, keys) {
    if (!record(v)) {error(path, '객체로 입력하세요.'); return false;}
    for (const k of Object.keys(v)) if (!keys.includes(k)) error(path ? path + '.' + k : k, '모르는 항목입니다. 이 항목을 지우세요.');
    return true;
  }
  function list(v, path, max, check, min = 0) {
    if (!Array.isArray(v)) return error(path, '목록으로 입력하세요.');
    if (v.length < min || v.length > max) error(path, `${min}개 이상 ${max}개 이하로 입력하세요.`);
    Array.from(v.slice(0, max)).forEach((item, i) => check(item, path + '.' + i));
  }
  function text(v, path, max, empty = false) {
    if (typeof v !== 'string' || (!empty && !v.trim()) || v.length > max || /\p{Cc}/u.test(v)) error(path, `제어 문자 없이 ${max}자 이내의 ${empty ? '글' : '빈칸이 아닌 글'}을 입력하세요.`);
  }
  function identity(v, path, prefix) {
    if (typeof v !== 'string' || v.length > 80 || /\p{Cc}/u.test(v) || !new RegExp('^' + prefix + ':[\\p{L}\\p{N}_.-]+$', 'u').test(v)) error(path, prefix + ':이름 형식으로 80자 이내의 번호를 입력하세요.');
  }
  function chosen(v, path, classify = false) {
    if (!(classify ? ['claude', 'antigravity', 'opencode'] : agents).includes(v.agent)) error(path + '.agent', classify ? '분류 AI는 claude, antigravity, opencode 중에서 고르세요.' : '등록된 AI 종류를 고르세요.');
    if (v.model !== undefined && (typeof v.model !== 'string' || /\p{Cc}/u.test(v.model) || v.model === 'cli' || !(v.agent === 'opencode'
      ? /^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}(?::[A-Za-z0-9._-]+)?$/.test(v.model) && !v.model.includes('..') && !/cloud$/i.test(v.model)
      : /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v.model)))) error(path + '.model', '쓸 수 있는 모델 이름을 입력하거나 항목을 지우세요.');
    if (v.effort !== undefined && (!efforts.includes(v.effort) || (v.agent === 'codex' && !['low', 'medium', 'high'].includes(v.effort)) || ['opencode', 'copilot'].includes(v.agent))) error(path + '.effort', '이 AI에서 쓸 수 있는 effort를 고르거나 항목을 지우세요.');
  }
  if (!record(tenant) || !Array.isArray(tenant.teams) || Array.from(tenant.teams).some(t => !record(t) || typeof t.id !== 'string' || !Array.isArray(t.owns) || !Array.isArray(t.members))) {
    error('', '팀 번호, 담당 폴더, 역할 목록이 있는 테넌트를 먼저 설정하세요.');
    return errors;
  }
  if (!object(patch, '', ['version', 'modules', 'cables'])) return errors;
  if (patch.version !== 1) error('version', '배선 버전을 1로 바꾸세요.');
  const nodes = new Map([['goal', 'goal'], ['coordinator', 'coordinator'], ['merge', 'merge'], ...tenant.teams.map(t => [t.id, 'team'])]);
  list(patch.modules, 'modules', 8, (m, p) => {
    if (!object(m, p, m?.kind === 'classify' ? ['id', 'kind', 'name', 'branches', 'by'] : ['id', 'kind', 'name', 'agent', 'model', 'effort'])) return;
    if (!['classify', 'review'].includes(m.kind)) {error(p + '.kind', '모듈 종류를 classify 또는 review로 바꾸세요.'); return;}
    identity(m.id, p + '.id', m.kind);
    if (nodes.has(m.id)) error(p + '.id', '번호가 겹칩니다. 다른 번호를 쓰세요.');
    nodes.set(m.id, m.kind);
    text(m.name, p + '.name', 80);
    if (m.kind === 'review') {
      chosen(m, p);
      if (!REVIEW_ENABLED) error(p, '검토 모듈은 아직 쓸 수 없습니다. 검토 모듈과 연결을 빼세요.');
      return;
    }
    const branches = new Set();
    list(m.branches, p + '.branches', 8, (b, bp) => {
      if (!object(b, bp, ['id', 'name', 'hint'])) return;
      if (typeof b.id !== 'string' || b.id.length > 80 || /\p{Cc}/u.test(b.id) || !/^[\p{L}\p{N}_.-]+$/u.test(b.id) || b.id === 'unknown' || branches.has(b.id)) error(bp + '.id', '갈래 번호는 80자 이내로 겹치지 않게 쓰세요. unknown은 쓸 수 없습니다.');
      branches.add(b.id); text(b.name, bp + '.name', 80); text(b.hint, bp + '.hint', 500, true);
    }, 1);
    if (!object(m.by, p + '.by', m.by?.type === 'rule' ? ['type', 'rules'] : ['type', 'agent', 'model', 'effort'])) return;
    if (m.by.type === 'model') chosen(m.by, p + '.by', true);
    else if (m.by.type === 'rule') list(m.by.rules, p + '.by.rules', 64, (r, rp) => {
      if (!object(r, rp, ['branch', 'words'])) return;
      if (!branches.has(r.branch)) error(rp + '.branch', '이 분류에 있는 갈래 번호를 고르세요.');
      list(r.words, rp + '.words', 32, (w, wp) => text(w, wp, 80), 1);
    });
    else error(p + '.by.type', '분류 방법을 rule 또는 model로 바꾸세요.');
  });
  const outputs = new Set();
  list(patch.cables, 'cables', 256, (c, p) => {
    if (!object(c, p, ['from', 'out', 'to', 'limit'])) return;
    const source = nodes.get(c.from), target = nodes.get(c.to);
    if (!source) error(p + '.from', '있는 모듈이나 팀의 번호를 출발점으로 고르세요.');
    if (!target) error(p + '.to', '있는 모듈이나 팀의 번호를 도착점으로 고르세요.');
    const m = Array.isArray(patch.modules) && patch.modules.find(m => record(m) && m.id === c.from);
    if (source === 'classify' ? !(c.out === 'unknown' || (Array.isArray(m.branches) && m.branches.some(b => record(b) && b.id === c.out)))
      : source === 'review' ? !['pass', 'back'].includes(c.out) : c.out !== undefined) error(p + '.out', '이 모듈에 있는 출력 잭을 고르세요. 출력이 하나면 out을 지우세요.');
    if (outputs.has(key(c)) && source !== 'coordinator') error(p, '한 출력 잭에는 케이블 하나만 꽂으세요.');
    if (source === 'coordinator' && patch.cables.slice(0, Number(p.split('.').pop())).some(prev => record(prev) && prev.from === c.from && prev.to === c.to)) error(p, '같은 팀으로 가는 케이블은 하나만 남기세요.');
    outputs.add(key(c));
    const back = source === 'review' && c.out === 'back';
    if (back && (!Number.isInteger(c.limit) || c.limit < 1 || c.limit > 5)) error(p + '.limit', '돌려보낼 횟수를 1~5 사이의 정수로 입력하세요.');
    if (!back && c.limit !== undefined) error(p + '.limit', '횟수 한도는 검토의 back 케이블에만 쓰세요.');
    if (source && target) {
      const work = ['goal', 'classify', 'coordinator'].includes(source) || back;
      if (work ? !['classify', 'coordinator', 'team'].includes(target) : !['review', 'merge'].includes(target)) error(p + '.to', '일 잭은 일 입력에, 결과 잭은 검토나 합치기에 연결하세요.');
      if (source === 'merge') error(p + '.from', '합치기에는 출력 잭이 없습니다. 이 케이블을 빼세요.');
      if (source === 'coordinator' && target !== 'team') error(p + '.to', '코디네이터의 출력은 팀으로 연결하세요.');
      if (work && source !== 'coordinator' && target === 'team' && !tenant.teams.find(t => t.id === c.to).owns.some(v => typeof v === 'string' && v.trim())) error(p + '.to', '바로 일을 받는 팀에 담당 폴더를 하나 이상 정하세요.');
    }
  });
  // Shape errors must not reach graph traversal.
  if (errors.some(e => !e.message.includes('아직 쓸 수 없습니다'))) return errors;
  const resolved = expand(patch, tenant.teams.map(t => t.id));
  const wired = new Set(resolved.cables.map(key));
  patch.modules.forEach((m, i) => {
    if (m.kind === 'classify') m.branches.forEach((b, j) => {
      if (!wired.has(key({from: m.id, out: b.id}))) error(`modules.${i}.branches.${j}`, '이 갈래에는 기본 연결이 없습니다. 케이블을 꽂으세요.');
    });
    else if (!wired.has(key({from: m.id, out: 'back'}))) error(`modules.${i}`, '돌려보냄 잭에는 기본 연결이 없습니다. 횟수 한도가 있는 케이블을 꽂으세요.');
  });
  const work = resolved.cables.filter(c => ['goal', 'classify', 'coordinator'].includes(nodes.get(c.from)));
  const visiting = new Set(), done = new Set();
  function cycle(id) {
    if (visiting.has(id)) return true;
    if (done.has(id)) return false;
    visiting.add(id);
    if (work.some(c => c.from === id && cycle(c.to))) return true;
    visiting.delete(id); done.add(id); return false;
  }
  if ([...nodes.keys()].some(cycle)) error('cables', '일의 길이 한 바퀴 돌아옵니다. 순환하는 케이블을 빼세요.');
  const reached = walk(resolved.cables, 'goal');
  patch.modules.forEach((m, i) => {
    if (!reached.has(m.id)) error(`modules.${i}`, `${m.id}에 아무것도 오지 않습니다. 연결하거나 모듈을 빼세요.`);
  });
  const forward = resolved.cables.filter(c => c.out !== 'back');
  for (const id of [...tenant.teams.map(t => t.id), ...patch.modules.map(m => m.id)]) {
    if (reached.has(id) && !walk(forward, id).has('merge')) error('cables', `${id}에서 합치기에 닿을 수 없습니다. 끝을 합치기로 연결하세요.`);
  }
  // Compare all producing roles, including results that pass through another review.
  patch.modules.forEach((m, i) => {
    if (m.kind !== 'review') return;
    for (const team of tenant.teams) if (walk(resolved.cables.filter(c => c.out !== 'back'), team.id).has(m.id)) {
      if ([team.coordinator, ...team.members].some(r => record(r) && r.agent === m.agent && (!r.model || !m.model || r.model === m.model))) error(`modules.${i}.agent`, '결과를 만든 팀과 다른 AI 또는 다른 모델의 검토자를 고르세요. 모델이 비어 있으면 같은 AI로 봅니다.');
    }
  });
  return errors;
}

function walk(cables, start) {
  const seen = new Set([start]), queue = [start];
  for (let i = 0; i < queue.length; i++) for (const c of cables) if (c.from === queue[i] && !seen.has(c.to)) {seen.add(c.to); queue.push(c.to);}
  return seen;
}

export function resolvePatch(patch, tenant) {
  const value = patch === undefined ? {version: 1, modules: [], cables: []} : patch;
  const errors = validatePatch(value, tenant);
  if (errors.length) return {version: 1, modules: [], teams: [], cables: [], errors};
  return expand(value, tenant.teams.map(t => t.id));
}

export function reachableTeams(resolved) {
  if (!record(resolved) || resolved.errors || !Array.isArray(resolved.cables) || !Array.isArray(resolved.teams)) return [];
  const reached = walk(resolved.cables.filter(c => record(c) && c.out !== 'back'), 'goal');
  return resolved.teams.filter(id => reached.has(id));
}

export function coordinatorTeams(resolved) {
  if (!record(resolved) || resolved.errors || !Array.isArray(resolved.cables) || !Array.isArray(resolved.teams)) return [];
  return resolved.teams.filter(id => resolved.cables.some(c => record(c) && c.from === 'coordinator' && c.to === id));
}
