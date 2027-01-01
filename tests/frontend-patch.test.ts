// The back of the team rack: editing the wiring, and saving it with the teams without losing any of it.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {AppOrg} from '../shared/app-api.js';
import {validateOrg, type Org} from '../shared/org.mjs';
import {coordinatorTeams, resolvePatch, validatePatch} from '../shared/patch.mjs';
import {addTeam, applyDraft, patchIssues, patchTenant, readDraft, rebase, type Draft} from '../frontend/team/logic.js';
import {addBranch, addClassify, connect, disconnect, drawn, easyWiring, emptyWiring, isEmpty, removeBranch, removeModule,
  targets, teamCables, toPatch, unreached, withoutTeams, type Jack, type Wiring} from '../frontend/patch/logic.js';
import {explain} from '../frontend/patch/words.js';

const saved = (patch?: Wiring): AppOrg => ({version: 1, tenants: [{id: 'tenant:main', name: '메인',
  topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, teams: ['dev', 'docs'].map(name => (
    {id: 'team:' + name, name, owns: [name], container: false, members: [{id: 'role:' + name, kind: 'worker' as const, agent: 'claude' as const}]})),
  ...(patch ? {patch: toPatch(patch)} : {})}]});
const easy = () => easyWiring('team:dev', 'ko');
const valid = (org: AppOrg) => assert.deepEqual(validateOrg(org as Org).errors, []);
const teamKeys = (draft: Draft) => draft.teams.map(t => t.key);

test('an ordinary team save keeps the wiring as it was', () => {
  const org = saved(easy()), draft = readDraft(org);
  draft.teams[0]!.name = '새 이름';
  const next = applyDraft(org, draft);
  assert.deepEqual(next.tenants[0]!.patch, org.tenants[0]!.patch);
  valid(next);
  // Without wiring no key appears, and clearing the wiring removes it.
  assert.ok(!('patch' in applyDraft(saved(), readDraft(saved())).tenants[0]!));
  assert.ok(!('patch' in applyDraft(org, {...draft, patch: emptyWiring()}).tenants[0]!));
});

test('a cable to a team that has no number yet gets the number made on saving', () => {
  const org = saved();
  let draft = addTeam(readDraft(org), 'ko');
  const added = draft.teams.at(-1)!;
  assert.equal(added.id, null);
  const wiring = easyWiring(added.key, 'ko');
  assert.deepEqual(validatePatch(toPatch(wiring), patchTenant(draft)), []);
  draft = {...draft, patch: wiring};
  assert.deepEqual(patchIssues(draft), []);
  const next = applyDraft(org, draft), tenant = next.tenants[0]!, made = tenant.teams.at(-1)!;
  assert.equal(tenant.patch!.cables.find(c => c.out === 'easy')!.to, made.id);
  assert.ok(!JSON.stringify(tenant.patch).includes(added.key));
  valid(next);
});

test('removing a team names its cables and takes only them', () => {
  const wiring = connect(easy(), {node: 'coordinator'}, 'team:docs');
  assert.deepEqual(teamCables(wiring, ['team:dev']).map(c => c.to), ['team:dev']);
  assert.equal(teamCables(wiring, ['team:dev', 'team:docs']).length, 2);
  const left = withoutTeams(wiring, ['team:dev']);
  assert.equal(left.cables.length, wiring.cables.length - 1);
  assert.equal(left.modules, wiring.modules);
  // The easy branch has no normal cable, so it must be plugged again before saving.
  const draft = readDraft(saved());
  draft.teams = draft.teams.slice(1);
  assert.deepEqual(patchIssues({...draft, patch: left}).map(i => i.path), ['modules.0.branches.0']);
});

test('a newer save is merged: wiring I did not touch follows it, mine stays, a cable to a lost team is reported', () => {
  const original = readDraft(saved()), latest = readDraft(saved(easy()));
  assert.deepEqual(rebase(original, original, latest).patch, latest.patch);
  const mine = {...original, patch: connect(emptyWiring(), {node: 'coordinator'}, 'team:docs')};
  assert.deepEqual(rebase(original, mine, latest).patch, mine.patch);
  const lost = rebase(original, mine, {...original, teams: original.teams.slice(0, 1)});
  assert.equal(lost.patch.cables.length, 1);
  assert.ok(patchIssues(lost).some(i => i.path === 'cables.0.to'));
});

test('what is drawn matches what would run, and a broken wiring is still drawn', () => {
  const draft = readDraft(saved());
  for (const wiring of [emptyWiring(), easy(), connect(emptyWiring(), {node: 'coordinator'}, 'team:docs')]) {
    assert.deepEqual(drawn(wiring, teamKeys(draft)), resolvePatch(toPatch(wiring), saved().tenants[0]!).cables);
  }
  const broken = removeBranch(addBranch(addClassify(emptyWiring(), 'ko'), 'classify:1', '셋'), 'classify:1', 'b1');
  assert.ok(drawn(broken, teamKeys(draft)).length > 0);
});

test('one output holds one cable, the coordinator holds one per team', () => {
  let wiring = connect(emptyWiring(), {node: 'goal'}, 'team:dev');
  wiring = connect(wiring, {node: 'goal'}, 'team:docs');
  assert.deepEqual(wiring.cables, [{from: 'goal', to: 'team:docs'}]);
  wiring = connect(connect(emptyWiring(), {node: 'coordinator'}, 'team:dev'), {node: 'coordinator'}, 'team:docs');
  assert.equal(wiring.cables.length, 2);
  assert.equal(connect(wiring, {node: 'coordinator'}, 'team:docs').cables.length, 2);
  assert.deepEqual(coordinatorTeams(resolvePatch(toPatch(wiring), saved().tenants[0]!)), ['team:dev', 'team:docs']);
  assert.equal(disconnect(wiring, 0).cables.length, 1);
  // A team that gets no work is not an error, so the screen says it.
  assert.deepEqual(unreached(disconnect(wiring, 0), ['team:dev', 'team:docs']), ['team:dev']);
});

test('only jacks the rules allow light up, from either end', () => {
  const draft = readDraft(saved()), tenant = patchTenant(draft);
  const wiring = addClassify(addClassify(emptyWiring(), 'ko'), 'ko');
  const names = (list: Jack[]) => list.map(j => j.node + (j.out ? '/' + j.out : '')).sort();
  assert.deepEqual(names(targets(wiring, tenant, {node: 'goal', side: 'out'})),
    ['classify:1', 'classify:2', 'team:dev', 'team:docs']);
  assert.deepEqual(names(targets(wiring, tenant, {node: 'coordinator', side: 'out'})), ['team:dev', 'team:docs']);
  // A result goes to merge only, and it is there already.
  assert.deepEqual(names(targets(wiring, tenant, {node: 'team:dev', side: 'out'})), []);
  const chained = connect(wiring, {node: 'classify:1', out: 'b1'}, 'classify:2');
  assert.ok(!names(targets(chained, tenant, {node: 'classify:2', out: 'b1', side: 'out'})).includes('classify:1'), 'no way back');
  assert.ok(!names(targets(chained, tenant, {node: 'classify:1', side: 'in'})).some(n => n.startsWith('classify:2')));
  assert.deepEqual(names(targets(wiring, tenant, {node: 'team:dev', side: 'in'})),
    ['classify:1/b1', 'classify:1/b2', 'classify:1/unknown', 'classify:2/b1', 'classify:2/b2', 'classify:2/unknown', 'coordinator', 'goal']);
});

test('the preset for easy work is valid at once, and its module can be removed', () => {
  assert.deepEqual(validatePatch(toPatch(easy()), saved().tenants[0]!), []);
  assert.equal(easy().cables.find(c => c.out === 'hard')!.to, 'coordinator');
  assert.ok(!easy().cables.some(c => c.out === 'unknown'), 'unknown stays on its normal, the coordinator');
  assert.ok(isEmpty(removeModule(easy(), easy().modules[0]!.id)));
});

test('every rule the screen can break reads in both languages with names instead of numbers', () => {
  const draft = readDraft(saved()), names = (id: string) => ({'team:dev': '개발', 'team:docs': '문서'})[id];
  const classify = (change: Record<string, unknown>) => ({modules: [{...easy().modules[0]!, ...change}], cables: easy().cables}) as Wiring;
  const review = {id: 'review:1', kind: 'review' as const, name: '검토', agent: 'claude' as const};
  const cases: Wiring[] = [
    addClassify(emptyWiring(), 'ko'),
    classify({name: ''}),
    classify({branches: []}),
    classify({by: {type: 'rule', rules: [{branch: 'easy', words: ['x'.repeat(81)]}]}}),
    classify({by: {type: 'model', agent: 'claude', model: 'no spaces'}}),
    {modules: [review], cables: [{from: 'team:dev', to: 'review:1'}]},
    {modules: [], cables: [{from: 'goal', to: 'team:gone'}, {from: 'goal', to: 'merge'}]},
    {modules: [], cables: [{from: 'coordinator', to: 'team:dev'}, {from: 'coordinator', to: 'team:dev'}]},
    connect(connect(addClassify(addClassify(emptyWiring(), 'ko'), 'ko'), {node: 'classify:1', out: 'b1'}, 'classify:2'), {node: 'classify:2', out: 'b1'}, 'classify:1'),
  ];
  let seen = 0;
  for (const wiring of cases) {
    const issues = patchIssues({...draft, patch: wiring});
    assert.ok(issues.length > 0);
    for (const issue of issues) {
      seen++;
      const ko = explain(issue, wiring, 'ko', names), en = explain(issue, wiring, 'en', id => id);
      assert.ok(!/classify:\d|review:\d|team:dev/.test(ko), ko);
      assert.ok(!/\p{Script=Hangul}/u.test(en.replace(/난이도|분류|검토|쉬움|어려움/g, '')), en);
      assert.ok(!en.includes('breaks a rule'), `${issue.path}: ${issue.message}`);
    }
  }
  assert.ok(seen >= cases.length);
});
