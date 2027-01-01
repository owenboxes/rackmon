// Kept independent of org and model-settings: this module also runs in the browser.
import {DEFAULT_MODELS} from './default-models.mjs';

// AIs that can be asked for one answer without tools: classifiers, reviewers and the lead of a team with teams below it.
const toolFree = ['claude', 'antigravity', 'opencode'];
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const copy = v => JSON.parse(JSON.stringify(v));
const key = c => JSON.stringify([typeof c.from === 'string' ? c.from : null, typeof c.out === 'string' ? c.out : '']);

// [name, version] of what would run under a model's name; null when the name does not say.
function ran(agent, model) {
  const id = String(!model || model === 'cli' ? DEFAULT_MODELS[agent] : model).toLowerCase();
  if (agent === 'claude') {
    const found = /^(?:claude-)?(fable|opus|sonnet|haiku)(?:-(\d{1,2}(?:-\d{1,2})?))?(?:-\d{8})?(?:\[[^\]]*\])?$/.exec(id);
    return found && [found[1], found[2]];
  }
  // Antigravity's suffix is the effort. What runs under its orchestrator is not said.
  if (agent === 'antigravity') return id.includes('orchestrator') ? null : [id.replace(/-(low|medium|high|xhigh|max)$/, '')];
  if (agent === 'opencode') {
    const name = id.replace(/^ollama\//, '');
    return [name.slice(name.lastIndexOf('/') + 1).includes(':') ? name : name + ':latest'];
  }
  return [id];
}

/** Whether two model names of one AI may run the same model. No name means the app's model for that AI. A Claude alias
 *  is whatever version is current, so it is every version of its family. What cannot be told counts as the same. */
export function sameModel(agent, a, b) {
  const x = ran(agent, a), y = ran(agent, b);
  return !x || !y || x[0] === y[0] && (!x[1] || !y[1] || x[1] === y[1]);
}

function expand(patch, teams) {
  const cables = copy(patch.cables).map(c => ({...c, normal: false}));
  const plugged = new Set(cables.map(key));
  function normal(from, out, destinations) {
    if (plugged.has(key({from, out}))) return;
    for (const to of destinations) cables.push({from, ...(out === undefined ? {} : {out}), to, normal: true});
  }
  normal('goal', undefined, ['coordinator']);
  // A team below another one gets its work from that team only.
  const below = new Set(patch.cables.filter(c => c.out === 'sub' && teams.includes(c.from)).map(c => c.to));
  normal('coordinator', undefined, teams.filter(t => !below.has(t)));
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
  function chosen(v, path, kind) {
    if (!toolFree.includes(v.agent)) error(path + '.agent', `${kind} AI는 claude, antigravity, opencode 중에서 고르세요.`);
    if (v.model !== undefined && (typeof v.model !== 'string' || /\p{Cc}/u.test(v.model) || v.model === 'cli' || !(v.agent === 'opencode'
      ? /^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}(?::[A-Za-z0-9._-]+)?$/.test(v.model) && !v.model.includes('..') && !/cloud$/i.test(v.model)
      : /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v.model)))) error(path + '.model', '쓸 수 있는 모델 이름을 입력하거나 항목을 지우세요.');
    if (v.effort !== undefined && (!efforts.includes(v.effort) || (v.agent === 'codex' && !['low', 'medium', 'high'].includes(v.effort)) || v.agent === 'opencode')) error(path + '.effort', '이 AI에서 쓸 수 있는 effort를 고르거나 항목을 지우세요.');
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
    if (m.kind === 'review') return chosen(m, p, '검토');
    const branches = new Set();
    list(m.branches, p + '.branches', 8, (b, bp) => {
      if (!object(b, bp, ['id', 'name', 'hint'])) return;
      if (typeof b.id !== 'string' || b.id.length > 80 || /\p{Cc}/u.test(b.id) || !/^[\p{L}\p{N}_.-]+$/u.test(b.id) || b.id === 'unknown' || branches.has(b.id)) error(bp + '.id', '갈래 번호는 80자 이내로 겹치지 않게 쓰세요. unknown은 쓸 수 없습니다.');
      branches.add(b.id); text(b.name, bp + '.name', 80); text(b.hint, bp + '.hint', 500, true);
    }, 1);
    if (!object(m.by, p + '.by', m.by?.type === 'rule' ? ['type', 'rules'] : ['type', 'agent', 'model', 'effort'])) return;
    if (m.by.type === 'model') chosen(m.by, p + '.by', '분류');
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
    const source = nodes.get(c.from), back = source === 'review' && c.out === 'back', below = source === 'team' && c.out === 'sub';
    // Work sent back always goes to whoever made it, so that end names no team.
    const target = back && c.to === 'maker' ? 'maker' : nodes.get(c.to);
    if (!source) error(p + '.from', '있는 모듈이나 팀의 번호를 출발점으로 고르세요.');
    if (!target) error(p + '.to', '있는 모듈이나 팀의 번호를 도착점으로 고르세요.');
    const m = Array.isArray(patch.modules) && patch.modules.find(m => record(m) && m.id === c.from);
    if (source === 'classify' ? !(c.out === 'unknown' || (Array.isArray(m.branches) && m.branches.some(b => record(b) && b.id === c.out)))
      : source === 'review' ? !['pass', 'back'].includes(c.out) : c.out !== undefined && !below) error(p + '.out', '이 모듈에 있는 출력 잭을 고르세요. 출력이 하나면 out을 지우세요.');
    const many = source === 'coordinator' || below;
    if (outputs.has(key(c)) && !many) error(p, '한 출력 잭에는 케이블 하나만 꽂으세요.');
    if (many && patch.cables.slice(0, Number(p.split('.').pop())).some(prev => record(prev) && prev.from === c.from && prev.out === c.out && prev.to === c.to)) error(p, '같은 팀으로 가는 케이블은 하나만 남기세요.');
    outputs.add(key(c));
    if (back && (!Number.isInteger(c.limit) || c.limit < 1 || c.limit > 5)) error(p + '.limit', '돌려보낼 횟수를 1~5 사이의 정수로 입력하세요.');
    if (!back && c.limit !== undefined) error(p + '.limit', '횟수 한도는 검토의 back 케이블에만 쓰세요.');
    if (source && target) {
      const work = ['goal', 'classify', 'coordinator'].includes(source) || below;
      if (back) {if (target !== 'maker') error(p + '.to', '돌려보냄 잭은 결과를 만든 팀(maker)에 연결하세요.');}
      else if (work ? !['classify', 'coordinator', 'team'].includes(target) : !['review', 'merge'].includes(target)) error(p + '.to', '일 잭은 일 입력에, 결과 잭은 검토나 합치기에 연결하세요.');
      if (source === 'merge') error(p + '.from', '합치기에는 출력 잭이 없습니다. 이 케이블을 빼세요.');
      if (source === 'coordinator' && target !== 'team') error(p + '.to', '코디네이터의 출력은 팀으로 연결하세요.');
      if (below && target !== 'team') error(p + '.to', '아래 팀 잭은 팀에 연결하세요.');
      // A team with teams below it also has their folders.
      const owns = id => [id, ...patch.cables.filter(s => record(s) && s.from === id && s.out === 'sub').map(s => s.to)]
        .some(team => tenant.teams.find(t => t.id === team)?.owns.some(v => typeof v === 'string' && v.trim()));
      if (work && source !== 'coordinator' && target === 'team' && !owns(c.to)) error(p + '.to', '바로 일을 받는 팀에 담당 폴더를 하나 이상 정하세요.');
    }
  });
  // Shape errors must not reach graph traversal.
  if (errors.length) return errors;
  const resolved = expand(patch, tenant.teams.map(t => t.id));
  const wired = new Set(resolved.cables.map(key));
  patch.modules.forEach((m, i) => {
    if (m.kind === 'classify') m.branches.forEach((b, j) => {
      if (!wired.has(key({from: m.id, out: b.id}))) error(`modules.${i}.branches.${j}`, '이 갈래에는 기본 연결이 없습니다. 케이블을 꽂으세요.');
    });
    else if (!wired.has(key({from: m.id, out: 'back'}))) error(`modules.${i}`, '돌려보냄 잭에는 기본 연결이 없습니다. 횟수 한도가 있는 케이블을 꽂으세요.');
  });
  // One level of teams below a team, each with one team above it and no other source of work.
  const subs = patch.cables.flatMap((c, i) => c.out === 'sub' && nodes.get(c.from) === 'team' ? [{...c, i}] : []);
  const above = new Set(subs.map(c => c.from)), below = new Set(subs.map(c => c.to));
  for (const c of subs) {
    if (c.to === c.from) error(`cables.${c.i}`, '팀은 자기 자신을 아래 팀으로 둘 수 없습니다.');
    else if (above.has(c.to)) error(`cables.${c.i}`, '팀 아래의 팀은 한 단계까지만 둘 수 있습니다.');
    if (subs.some(o => o.i < c.i && o.to === c.to && o.from !== c.from)) error(`cables.${c.i}`, '아래 팀은 위 팀을 하나만 둘 수 있습니다.');
    const lead = tenant.teams.find(t => t.id === c.from).coordinator;
    if (!record(lead) || !toolFree.includes(lead.agent)) error(`cables.${c.i}`, '위 팀에는 claude, antigravity, opencode 중 하나를 쓰는 코디네이터가 있어야 합니다.');
  }
  patch.cables.forEach((c, i) => {
    if (!subs.some(s => s.i === i) && below.has(c.to)) error(`cables.${i}`, '아래 팀은 위 팀에서만 일을 받습니다. 이 케이블을 빼세요.');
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
  // Where results go: the way down to a team below is not a way for the upper team's result.
  const forward = resolved.cables.filter(c => !(c.out === 'sub' && nodes.get(c.from) === 'team'));
  for (const id of [...tenant.teams.map(t => t.id), ...patch.modules.map(m => m.id)]) {
    if (reached.has(id) && !walk(forward, id).has('merge')) error('cables', `${id}에서 합치기에 닿을 수 없습니다. 끝을 합치기로 연결하세요.`);
  }
  // A result is never reviewed by the model that made it. All producing roles count, also through another review.
  patch.modules.forEach((m, i) => {
    if (m.kind !== 'review') return;
    const seen = new Set(), clashes = [];
    for (const team of tenant.teams) if (walk(forward, team.id).has(m.id)) for (const role of [team.coordinator, ...team.members]) {
      // The screen's draft lists its coordinator among the members too.
      if (!record(role) || seen.has(role) || role.agent !== m.agent || !sameModel(m.agent, role.model, m.model)) continue;
      seen.add(role);
      clashes.push({team: team.id, role});
    }
    if (clashes.length) errors.push({path: `modules.${i}.agent`, clashes,
      message: '결과를 만든 팀과 다른 AI 또는 다른 모델의 검토자를 고르세요. 모델이 비어 있으면 앱의 기본 모델로 봅니다.'});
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
  const reached = walk(resolved.cables.filter(record), 'goal');
  return resolved.teams.filter(id => reached.has(id));
}

export function coordinatorTeams(resolved) {
  if (!record(resolved) || resolved.errors || !Array.isArray(resolved.cables) || !Array.isArray(resolved.teams)) return [];
  return resolved.teams.filter(id => resolved.cables.some(c => record(c) && c.from === 'coordinator' && c.to === id));
}

/** The teams a team splits its work among, besides itself. */
export function subTeams(resolved, team) {
  if (!record(resolved) || !Array.isArray(resolved.cables) || !resolved.teams?.includes(team)) return [];
  return resolved.cables.filter(c => c.from === team && c.out === 'sub').map(c => c.to);
}

/** The reviews a team's result passes on the way to merge, in order, each with the limit of its way back. */
export function reviewsOf(resolved, team) {
  const found = [];
  if (!record(resolved) || !Array.isArray(resolved.cables) || !Array.isArray(resolved.modules)) return found;
  for (let from = team, out; ; out = 'pass') {
    const to = resolved.cables.find(c => c.from === from && c.out === out)?.to;
    const module = resolved.modules.find(m => m.id === to && m.kind === 'review');
    if (!module || found.some(m => m.id === module.id)) return found;
    found.push({...module, limit: resolved.cables.find(c => c.from === module.id && c.out === 'back')?.limit ?? 0});
    from = module.id;
  }
}
