// The flow of the work: editing it, and saving it with the teams without losing any of it.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {AppOrg} from '../shared/app-api.js';
import {validateOrg, type Org} from '../shared/org.mjs';
import {coordinatorTeams, resolvePatch, validatePatch} from '../shared/patch.mjs';
import {addTeam, applyDraft, patchIssues, patchTenant, readDraft, rebase, type Draft} from '../frontend/team/logic.js';
import {addBranch, addClassify, connect, coordinatorTargets, drawn, easyWiring, emptyWiring, isEmpty, removeBranch, removeModule,
  setCoordinatorTeam, setDestination, splitByDifficulty, teamCables, toPatch, withoutTeams, type Wiring} from '../frontend/patch/logic.js';
import {BRANCHES} from '../scripts/classify-eval.mjs';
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

test('the goal and each branch send to one place, and the coordinator default needs nothing saved', () => {
  let wiring = setDestination(emptyWiring(), {node: 'goal'}, 'team:dev');
  wiring = setDestination(wiring, {node: 'goal'}, 'team:docs');
  assert.deepEqual(wiring.cables, [{from: 'goal', to: 'team:docs'}]);
  assert.ok(isEmpty(setDestination(wiring, {node: 'goal'}, 'coordinator')));
  const moved = setDestination(easy(), {node: 'classify:difficulty', out: 'unknown'}, 'team:dev');
  assert.equal(moved.cables.find(c => c.out === 'unknown')!.to, 'team:dev');
  assert.deepEqual(setDestination(moved, {node: 'classify:difficulty', out: 'unknown'}, 'coordinator'), easy());
  // A branch has no default, so its way to the coordinator is saved.
  assert.equal(setDestination(easy(), {node: 'classify:difficulty', out: 'easy'}, 'coordinator').cables.find(c => c.out === 'easy')!.to, 'coordinator');
});

test('the teams the coordinator splits work between: all of them when nothing is saved, never none', () => {
  const teams = ['team:dev', 'team:docs'], tenant = saved().tenants[0]!;
  assert.deepEqual(coordinatorTargets(emptyWiring(), teams), teams);
  const one = setCoordinatorTeam(emptyWiring(), teams, 'team:dev', false);
  assert.deepEqual(one.cables, [{from: 'coordinator', to: 'team:docs'}]);
  assert.deepEqual(coordinatorTeams(resolvePatch(toPatch(one), tenant)), ['team:docs']);
  assert.equal(setCoordinatorTeam(one, teams, 'team:docs', false), one);
  assert.ok(isEmpty(setCoordinatorTeam(one, teams, 'team:dev', true)));
});

test('a new branch goes to the coordinator until another place is chosen', () => {
  const wiring = addBranch(easy(), 'classify:difficulty', '새 갈래');
  assert.equal(wiring.cables.find(c => c.out === 'b1')!.to, 'coordinator');
  assert.deepEqual(validatePatch(toPatch(wiring), saved().tenants[0]!), []);
});

test('splitting by difficulty starts with the measured sentences and keeps the teams of the coordinator', () => {
  const teams = ['team:dev', 'team:docs'], some = setCoordinatorTeam(emptyWiring(), teams, 'team:dev', false);
  const wiring = splitByDifficulty(some, 'team:dev', 'ko'), module = wiring.modules[0]!;
  assert.ok(module.kind === 'classify' && module.by.type === 'model');
  assert.deepEqual(module.branches.map(b => b.hint), BRANCHES.map(b => b.hint));
  assert.equal(module.by.type === 'model' && module.by.model, 'claude-haiku-5-5');
  assert.deepEqual(coordinatorTargets(wiring, teams), ['team:docs']);
  assert.deepEqual(validatePatch(toPatch(wiring), saved().tenants[0]!), []);
  // A saved sorting that the goal no longer leads to comes back with its own words, not the defaults.
  const own = {...module, branches: module.branches.map(b => ({...b, hint: '내가 쓴 설명'}))};
  const cut = setDestination({...wiring, modules: [own]}, {node: 'goal'}, 'coordinator');
  const back = splitByDifficulty(cut, 'team:docs', 'en');
  assert.deepEqual(back.modules, [own]);
  assert.deepEqual([...back.cables].sort((a, b) => (a.out ?? '').localeCompare(b.out ?? '')),
    [...wiring.cables].sort((a, b) => (a.out ?? '').localeCompare(b.out ?? '')));
  const added = addClassify(emptyWiring(), 'ko').modules[0]!;
  assert.deepEqual(added.kind === 'classify' && added.branches.map(b => b.hint), BRANCHES.map(b => b.hint));
});

test('what is drawn matches what would run, and a broken wiring is still drawn', () => {
  const draft = readDraft(saved());
  for (const wiring of [emptyWiring(), easy(), connect(emptyWiring(), {node: 'coordinator'}, 'team:docs')]) {
    assert.deepEqual(drawn(wiring, teamKeys(draft)), resolvePatch(toPatch(wiring), saved().tenants[0]!).cables);
  }
  const broken = removeBranch(addBranch(addClassify(emptyWiring(), 'ko'), 'classify:1', '셋'), 'classify:1', 'b1');
  assert.ok(drawn(broken, teamKeys(draft)).length > 0);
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
      // There are no cables or jacks on the screen to talk about.
      assert.ok(!/케이블|잭|꽂/.test(ko), ko);
      assert.ok(!/cable|jack|plug/i.test(en), en);
      assert.ok(!/\p{Script=Hangul}/u.test(en.replace(/난이도|분류|검토|쉬움|어려움/g, '')), en);
      assert.ok(!en.includes('breaks a rule'), `${issue.path}: ${issue.message}`);
    }
  }
  assert.ok(seen >= cases.length);
});
