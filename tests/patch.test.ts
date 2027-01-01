import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {validatePatch, resolvePatch, reachableTeams, coordinatorTeams, type Patch} from '../shared/patch.mjs';
import type {Tenant} from '../shared/org.mjs';

const tenant = (): Tenant => ({id: 'tenant:t', name: '시험', topCoordinator: {id: 'role:t', kind: 'top', agent: 'claude'},
  teams: ['a', 'b'].map(id => ({id: 'team:' + id, name: id, owns: ['src/' + id],
    members: [{id: 'role:' + id, kind: 'worker', agent: 'codex', model: 'gpt-6.1-sol'}], container: false}))});
const patch = (): Patch => ({version: 1, modules: [{id: 'classify:c', kind: 'classify', name: '분류',
  branches: [{id: 'easy', name: '쉬움', hint: '작은 일'}], by: {type: 'rule', rules: [{branch: 'easy', words: ['간단']}]}}],
  cables: [{from: 'goal', to: 'classify:c'}, {from: 'classify:c', out: 'easy', to: 'team:a'}]});
const paths = (p: unknown, t = tenant()) => validatePatch(p, t).map(e => e.path);

test('normals, explicit overrides, reachable teams and JSON execution snapshot', () => {
  assert.deepEqual(validatePatch(patch(), tenant()), []);
  const defaults = resolvePatch(undefined, tenant());
  assert.deepEqual(defaults.cables, [
    {from: 'goal', to: 'coordinator', normal: true},
    {from: 'coordinator', to: 'team:a', normal: true}, {from: 'coordinator', to: 'team:b', normal: true},
    {from: 'team:a', to: 'merge', normal: true}, {from: 'team:b', to: 'merge', normal: true}]);
  assert.deepEqual(reachableTeams(defaults), ['team:a', 'team:b']);
  const p = patch(); p.cables.push({from: 'coordinator', to: 'team:b'});
  const resolved = resolvePatch(p, tenant());
  assert.deepEqual(coordinatorTeams(resolved), ['team:b']);
  assert.deepEqual(reachableTeams(resolved), ['team:a', 'team:b']);
  assert.deepEqual(JSON.parse(JSON.stringify(resolved)), resolved);
  assert.deepEqual(reachableTeams(JSON.parse(JSON.stringify(resolved))), reachableTeams(resolved));
  assert.deepEqual(resolved.modules, p.modules);
  p.modules[0].name = '변경'; assert.equal(resolved.modules[0].name, '분류');
  assert.equal(resolved.cables.find(c => c.from === 'classify:c' && c.out === 'unknown')?.normal, true);
  const optional: Patch = {version: 1, modules: [], cables: [{from: 'goal', to: 'team:a', out: undefined, limit: undefined}]};
  const saved = resolvePatch(optional, tenant());
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved);
});

test('each malformed field is rejected, with actionable Korean errors', () => {
  const faults: [string, unknown][] = [ ['version', 2], ['extra', true], ['modules', null], ['cables', {}],
    ['modules.0', null], ['modules.0.extra', 1], ['modules.0.kind', 'merge'], ['modules.0.id', 'goal'],
    ['modules.0.name', ''], ['modules.0.name', 'a'.repeat(81)], ['modules.0.branches', []],
    ['modules.0.branches.0.id', 'unknown'], ['modules.0.branches.0.name', ''], ['modules.0.branches.0.hint', null],
    ['modules.0.branches.0.hint', 'a'.repeat(501)], ['modules.0.by', null], ['modules.0.by.type', 'other'],
    ['modules.0.by.rules', null], ['modules.0.by.rules.0.branch', 'missing'], ['modules.0.by.rules.0.words', []],
    ['modules.0.by.rules.0.words.0', ''], ['modules.0.by.rules.0.words.0', 'a'.repeat(81)],
    ['cables.0', []], ['cables.0.extra', true], ['cables.0.from', 'missing'], ['cables.0.to', 'team:missing'],
    ['cables.0.to', 'merge'], ['cables.0.out', 'x'], ['cables.0.limit', 1], ['cables.1.out', 'missing'] ];
  for (const [path, value] of faults) {
    const p: any = patch(), keys = path.split('.'), key = keys.pop()!;
    keys.reduce((o, k) => o[k], p)[key] = value;
    const errors = validatePatch(p, tenant());
    assert.ok(errors.some(e => e.path === path), path + ': ' + JSON.stringify(errors));
    assert.ok(errors.every(e => /[가-힣]/.test(e.message)));
  }
});

test('bounded collections and duplicate identifiers', () => {
  const p: any = patch(); p.modules.push(structuredClone(p.modules[0]));
  assert.ok(paths(p).includes('modules.1.id'));
  p.modules = Array.from({length: 9}, (_, i) => ({...structuredClone(p.modules[0]), id: 'classify:c' + i}));
  assert.ok(paths(p).includes('modules'));
  for (const [key, count] of [['branches', 9], ['rules', 65], ['words', 33]] as const) {
    const q: any = patch(), m = q.modules[0];
    if (key === 'branches') m.branches = Array.from({length: count}, (_, i) => ({id: 'b'+i, name: '분류', hint: ''}));
    if (key === 'rules') m.by.rules = Array.from({length: count}, () => ({branch: 'easy', words: ['a']}));
    if (key === 'words') m.by.rules[0].words = Array(count).fill('a');
    assert.ok(validatePatch(q, tenant()).length, key);
  }
  const q: any = patch(); q.modules[0].branches.push({...q.modules[0].branches[0]});
  assert.ok(paths(q).includes('modules.0.branches.1.id'));
  q.cables = Array(257).fill({from: 'goal', to: 'coordinator'}); assert.ok(paths(q).includes('cables'));
});

test('empty branch, duplicate output, cycles, unreachable module, missing direct ownership', () => {
  const p = patch(); p.cables.pop(); assert.ok(paths(p).includes('modules.0.branches.0'));
  p.cables.push({from: 'classify:c', out: 'easy', to: 'classify:c'}); assert.ok(paths(p).includes('cables'));
  const q = patch(); q.cables.push({from: 'goal', to: 'coordinator'}); assert.ok(paths(q).includes('cables.2'));
  const r = patch(); r.cables.shift(); assert.ok(paths(r).includes('modules.0'));
  const t = tenant(); t.teams[0].owns = []; assert.ok(paths(patch(), t).includes('cables.1.to'));
  assert.deepEqual(validatePatch({version: 1, modules: [], cables: []}, t), []);
  const s = patch(); s.cables.push({from: 'classify:c', out: 'unknown', to: 'team:b'});
  assert.deepEqual(validatePatch(s, tenant()), []);
  s.cables[1].to = 'coordinator'; assert.deepEqual(validatePatch(s, tenant()), []);
});

test('model classification permits only tool-free AI, checks model and effort', () => {
  for (const agent of ['claude', 'antigravity', 'opencode'] as const) {
    const p: any = patch(); p.modules[0].by = {type: 'model', agent};
    assert.deepEqual(validatePatch(p, tenant()), []);
  }
  for (const by of [{type: 'model', agent: 'codex'}, {type: 'model', agent: 'copilot'},
    {type: 'model', agent: 'claude', model: '../bad'}, {type: 'model', agent: 'claude', effort: 'cli'}]) {
    const p: any = patch(); p.modules[0].by = by; assert.ok(validatePatch(p, tenant()).length);
  }
});

test('review validates identity, AI, result jacks and bounded back edges', () => {
  const p: any = {version: 1, modules: [{id: 'review:r', kind: 'review', name: '검토', agent: 'claude'}],
    cables: [{from: 'team:a', to: 'review:r'}, {from: 'review:r', out: 'back', to: 'maker', limit: 2}]};
  assert.deepEqual(validatePatch(p, tenant()), []);
  for (const limit of [undefined, 0, 6, 1.5, '2']) {
    p.cables[1].limit = limit; assert.ok(paths(p).includes('cables.1.limit'), String(limit));
  }
  for (const limit of [1, 5]) {p.cables[1].limit = limit; assert.deepEqual(validatePatch(p, tenant()), []);}
  // Only an AI that can answer without tools may review.
  for (const agent of ['codex', 'copilot']) {p.modules[0].agent = agent; p.modules[0].model = 'other'; assert.ok(paths(p).includes('modules.0.agent'), agent);}
  p.modules[0] = {id: 'review:r', kind: 'review', name: '검토', agent: 'antigravity'};
  assert.deepEqual(validatePatch(p, tenant()), []);
  // The way back goes to whoever made the result, never to a named team, and nothing else goes there.
  for (const to of ['team:a', 'team:b', 'merge', 'coordinator']) {p.cables[1].to = to; assert.ok(paths(p).includes('cables.1.to'), to);}
  p.cables[1].to = 'maker'; p.cables[0].to = 'maker'; assert.ok(paths(p).includes('cables.0.to'));
  p.cables[0].to = 'review:r';
  assert.ok(paths({...p, cables: [{from: 'goal', to: 'maker'}, ...p.cables]}).includes('cables.0.to'));
  p.cables.pop(); assert.ok(paths(p).includes('modules.0'), 'a review needs its way back');
});

test('broken JSON never throws and cannot silently resolve to default wiring', () => {
  fc.assert(fc.property(fc.jsonValue(), value => {
    assert.doesNotThrow(() => validatePatch(value, tenant()));
  }), {numRuns: 200});
  for (const value of [null, [], 1, 'bad', {}, {version: 1, modules: [null], cables: [false]}]) {
    assert.ok(validatePatch(value, tenant()).length);
    const result = resolvePatch(value as unknown as Patch, tenant());
    assert.ok(result.errors?.length);
  }
  assert.ok(validatePatch(patch(), null).length);
});

test('all collection boundaries pass, and classifier-to-classifier cycles fail', () => {
  const p: any = patch();
  p.modules = Array.from({length: 8}, (_, i) => ({...structuredClone(p.modules[0]), id: 'classify:c'+i}));
  p.cables = [{from: 'goal', to: 'classify:c0'}];
  p.modules.forEach((m: any, i: number) => {
    m.branches = Array.from({length: 8}, (_, j) => ({id: 'b'+j, name: 'n'.repeat(80), hint: 'h'.repeat(500)}));
    m.by.rules = Array.from({length: 64}, () => ({branch: 'b0', words: Array(32).fill('w'.repeat(80))}));
    for (const b of m.branches) p.cables.push({from: m.id, out: b.id, to: i === 7 ? 'team:a' : 'classify:c'+(i+1)});
  });
  assert.deepEqual(validatePatch(p, tenant()), []);
  p.cables.find((c: any) => c.from === 'classify:c7').to = 'classify:c0';
  assert.ok(paths(p).includes('cables'));
});

test('coordinator output overrides are a subset, while direct routes may omit coordinator', () => {
  const p: Patch = {version: 1, modules: [], cables: [{from: 'coordinator', to: 'team:b'}]};
  assert.deepEqual(validatePatch(p, tenant()), []);
  assert.deepEqual(reachableTeams(resolvePatch(p, tenant())), ['team:b']);
  p.cables = [{from: 'goal', to: 'team:a'}];
  assert.deepEqual(validatePatch(p, tenant()), []);
  assert.deepEqual(reachableTeams(resolvePatch(p, tenant())), ['team:a']);
  const q: any = patch(); q.modules[0].by = {type: 'model', agent: 'opencode', model: 'ornith-1.5:9b'};
  assert.deepEqual(validatePatch(q, tenant()), []);
});

test('review compares every role, either unspecified model, and rejects result paths without merge', () => {
  const p: any = {version: 1, modules: [{id: 'review:r', kind: 'review', name: '검토', agent: 'claude', model: 'sonnet'}],
    cables: [{from: 'team:a', to: 'review:r'}, {from: 'review:r', out: 'back', to: 'maker', limit: 1}]};
  const t = tenant(); t.teams[0].members.push({id: 'role:advisor', kind: 'advisor', agent: 'claude'});
  assert.ok(paths(p, t).includes('modules.0.agent'));
  t.teams[0].members[1].model = 'opus'; assert.deepEqual(validatePatch(p, t), []);
  delete p.modules[0].model; assert.ok(paths(p, t).includes('modules.0.agent'));
  p.modules[0].agent = 'antigravity';
  p.cables.push({from: 'review:r', out: 'pass', to: 'review:r'});
  assert.ok(paths(p, t).includes('cables'));
  for (const [field, value] of [['agent', 'bad'], ['model', 'bad\n'], ['effort', 'cli'], ['extra', true]] as const) {
    const q = patch() as any; q.modules[0].by = {type: 'model', agent: 'claude', [field]: value};
    assert.ok(validatePatch(q, t).length);
  }
});

test('browser module has no node imports and malformed non-JSON fields cannot throw', async () => {
  const {readFile} = await import('node:fs/promises');
  const source = await readFile('shared/patch.mjs', 'utf8');
  assert.doesNotMatch(source, /\bimport\s*(?:\(|[{'*])/);
  const browser = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  assert.deepEqual(browser.resolvePatch(patch(), tenant()), resolvePatch(patch(), tenant()));
  for (const value of [undefined, NaN, BigInt(1), Symbol('x'), () => {}, new Array(2)]) {
    const p: any = patch(); p.cables[0].from = value;
    assert.doesNotThrow(() => validatePatch(p, tenant()));
    assert.ok(validatePatch(p, tenant()).length);
  }
  const p: any = patch(); p.modules = new Array(1); assert.ok(validatePatch(p, tenant()).length);
  assert.ok(validatePatch(patch(), {...tenant(), teams: new Array(1)}).length);
});
