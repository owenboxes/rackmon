// The flow of the work: editing it, and saving it with the teams without losing any of it.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import type {AppOrg} from '../shared/app-api.js';
import {validateOrg, type Org} from '../shared/org.mjs';
import {coordinatorTeams, resolvePatch, sameModel, validatePatch} from '../shared/patch.mjs';
import {CATALOG} from '../shared/model-settings.mjs';
import {addTeam, addTeamBelow, applyDraft, patchIssues, patchTenant, pickReviewer, presetDraft, PRESETS, readDraft, rebase, upperRefusal,
  type Draft} from '../frontend/team/logic.js';
import {addBranch, addClassify, addReview, connect, coordinatorTargets, drawn, easyWiring, emptyWiring, isEmpty, lowerOf, removeBranch, removeModule,
  reviewChains, reviewerCandidates, reviewLimit, setCoordinatorTeam, setDestination, setReviewLimit, setReviewTeam, setUpper, splitByDifficulty, teamCables, toPatch,
  withoutTeams, type Wiring} from '../frontend/patch/logic.js';
import {BRANCHES} from '../scripts/classify-eval.mjs';
import {explain} from '../frontend/patch/words.js';

const saved = (patch?: Wiring): AppOrg => ({version: 1, tenants: [{id: 'tenant:main', name: '메인',
  topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, teams: ['dev', 'docs'].map(name => (
    {id: 'team:' + name, name, owns: [name], container: false, members: [{id: 'role:' + name, kind: 'worker' as const, agent: 'claude' as const}]})),
  ...(patch ? {patch: toPatch(patch)} : {})}]});
const easy = () => easyWiring('team:dev', 'ko');
const valid = (org: AppOrg) => assert.deepEqual(validateOrg(org as Org).errors, []);
const teamKeys = (draft: Draft) => draft.teams.map(t => t.key);
const legacyBase = () => readDraft(JSON.parse(readFileSync('tests/fixtures/org-default-050.json','utf8'))).teams;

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

// ---- Review and teams below a team (P4)
const NAMES = ['dev', 'docs', 'api'];
const T = NAMES.map(n => 'team:' + n);
/** Three teams, each led by Claude on the default model. */
const led = (patch?: Wiring): AppOrg => ({version: 1, tenants: [{id: 'tenant:main', name: '메인',
  topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, teams: NAMES.map(name => (
    {id: 'team:' + name, name, owns: [name], container: false, coordinator: {id: `role:${name}-lead`, kind: 'team-coordinator' as const, agent: 'claude' as const},
      members: [{id: 'role:' + name, kind: 'worker' as const, agent: 'codex' as const}]})),
  ...(patch ? {patch: toPatch(patch)} : {})}]});
const REVIEWER = {name: '검토', agent: 'antigravity' as const};
const runs = (wiring: Wiring) => assert.deepEqual(validatePatch(toPatch(wiring), patchTenant(readDraft(led()))), []);
const chainsOf = (wiring: Wiring) => Object.fromEntries(reviewChains(wiring, T));
const review = (wiring: Wiring, targets: string[]) => addReview(wiring, T, targets, REVIEWER).wiring;
const under = (wiring: Wiring, team: string, upper: string | null) => setUpper(wiring, T, team, upper);
const sorted = (list: {from: string; out?: string; to: string}[]) => list.map(c => `${c.from}${c.out ? '.' + c.out : ''}>${c.to}`).sort();

test('a review of one team stands between it and merge, and sends work back twice at most unless set', () => {
  const {wiring, id} = addReview(emptyWiring(), T, ['team:dev'], REVIEWER);
  runs(wiring);
  assert.equal(id, 'review:1');
  assert.deepEqual(wiring.cables, [{from: 'team:dev', to: 'review:1'}, {from: 'review:1', out: 'back', to: 'maker', limit: 2}]);
  assert.deepEqual(chainsOf(wiring), {'team:dev': ['review:1'], 'team:docs': [], 'team:api': []});
  assert.equal(reviewLimit(setReviewLimit(wiring, id, 5), id), 5);
  // A second one of the same team comes first, so the other teams of the earlier one are left as they were.
  const both = review(review(emptyWiring(), ['team:dev', 'team:docs']), ['team:dev']);
  runs(both);
  assert.deepEqual(chainsOf(both), {'team:dev': ['review:2', 'review:1'], 'team:docs': ['review:1'], 'team:api': []});
});

test('a review of every team goes after what each already passes', () => {
  const all = review(emptyWiring(), T);
  runs(all);
  assert.deepEqual(Object.values(chainsOf(all)), [['review:1'], ['review:1'], ['review:1']]);
  // Teams that pass different reviews get the new one at their end.
  const mixed = review(review(emptyWiring(), ['team:dev']), T);
  runs(mixed);
  assert.deepEqual(chainsOf(mixed), {'team:dev': ['review:1', 'review:2'], 'team:docs': ['review:2'], 'team:api': ['review:2']});
});

test('removing a review closes the gap it leaves, in the middle of two as well', () => {
  const two = review(review(emptyWiring(), T), T);
  assert.deepEqual(chainsOf(two)['team:dev'], ['review:1', 'review:2']);
  const first = removeModule(two, 'review:1'), second = removeModule(two, 'review:2');
  runs(first);
  runs(second);
  assert.deepEqual(Object.values(chainsOf(first)), [['review:2'], ['review:2'], ['review:2']]);
  assert.deepEqual(Object.values(chainsOf(second)), [['review:1'], ['review:1'], ['review:1']]);
  assert.ok(isEmpty(removeModule(first, 'review:2')));
});

test('whose results a review looks at is set team by team; what one way out cannot say is refused', () => {
  const one = review(emptyWiring(), ['team:dev']);
  const two = setReviewTeam(one, T, 'review:1', 'team:docs', true)!;
  runs(two);
  assert.deepEqual(chainsOf(two), {'team:dev': ['review:1'], 'team:docs': ['review:1'], 'team:api': []});
  assert.deepEqual(chainsOf(setReviewTeam(two, T, 'review:1', 'team:dev', false)!), {'team:dev': [], 'team:docs': ['review:1'], 'team:api': []});
  // Both go through review 2 and then 1. Taking 1 from one of them alone would need two ways out of review 2.
  const chained = review(review(emptyWiring(), ['team:dev', 'team:docs']), ['team:dev', 'team:docs']);
  assert.deepEqual(chainsOf(chained)['team:docs'], ['review:1', 'review:2']);
  assert.equal(setReviewTeam(chained, T, 'review:2', 'team:docs', false), null);
});

test('a team moved below another takes its work from there only, and gets its place back', () => {
  const moved = under(emptyWiring(), 'team:docs', 'team:dev');
  runs(moved);
  assert.deepEqual(moved.cables, [{from: 'team:dev', out: 'sub', to: 'team:docs'}]);
  assert.deepEqual([...lowerOf(moved)], [['team:docs', 'team:dev']]);
  assert.deepEqual(coordinatorTargets(moved, T), ['team:dev', 'team:api']);
  // A second one does not replace the first.
  assert.equal(lowerOf(under(moved, 'team:api', 'team:dev')).size, 2);
  // What led to it leads to the team above it, and no branch is left without a place.
  const split = setDestination(splitByDifficulty(emptyWiring(), 'team:docs', 'ko'), {node: 'classify:difficulty', out: 'unknown'}, 'team:docs');
  const below = under(split, 'team:docs', 'team:dev');
  runs(below);
  assert.deepEqual(below.cables.filter(c => c.to === 'team:docs'), [{from: 'team:dev', out: 'sub', to: 'team:docs'}]);
  assert.equal(below.cables.find(c => c.out === 'easy')!.to, 'team:dev');
  // The coordinator listed only this one: it does not go back to every team.
  const listed: Wiring = {modules: [], cables: [{from: 'coordinator', to: 'team:docs'}]};
  assert.deepEqual(coordinatorTargets(under(listed, 'team:docs', 'team:dev'), T), ['team:dev']);
  // Out again: a coordinator with listed teams gives it work too.
  const some: Wiring = {modules: [], cables: [{from: 'coordinator', to: 'team:dev'}, {from: 'team:dev', out: 'sub', to: 'team:docs'}]};
  assert.deepEqual(coordinatorTargets(under(some, 'team:docs', null), T), ['team:dev', 'team:docs']);
  assert.ok(isEmpty(under(moved, 'team:docs', null)));
  // All the teams the coordinator can give work to, listed, is the same as nothing saved.
  assert.ok(!setCoordinatorTeam(setCoordinatorTeam(moved, T, 'team:api', false), T, 'team:api', true).cables.some(c => c.from === 'coordinator'));
});

test('taking a team away leaves no review without work and no team below without a place', () => {
  const one = review(emptyWiring(), ['team:dev']);
  assert.ok(isEmpty(withoutTeams(one, ['team:dev'])));
  const chained = review(review(emptyWiring(), ['team:dev']), ['team:dev']);
  assert.ok(isEmpty(withoutTeams(chained, ['team:dev'])));
  const shared = review(emptyWiring(), ['team:dev', 'team:docs']);
  assert.equal(withoutTeams(shared, ['team:dev']).modules, shared.modules);
  // The upper team goes: its lower team takes its place in the coordinator's list.
  const family: Wiring = {modules: [], cables: [{from: 'coordinator', to: 'team:dev'}, {from: 'coordinator', to: 'team:api'},
    {from: 'team:dev', out: 'sub', to: 'team:docs'}]};
  const left = withoutTeams(family, ['team:dev']);
  assert.deepEqual(sorted(left.cables), ['coordinator>team:api', 'coordinator>team:docs']);
  assert.ok(isEmpty(withoutTeams(under(emptyWiring(), 'team:docs', 'team:dev'), ['team:dev'])));
});

test('review and teams below are drawn as they would run, also from the wiring a run carries', () => {
  const both = review(under(emptyWiring(), 'team:docs', 'team:dev'), ['team:docs', 'team:api']);
  const split = under(review(splitByDifficulty(emptyWiring(), 'team:dev', 'ko'), T), 'team:api', 'team:dev');
  for (const wiring of [both, split, review(review(emptyWiring(), T), ['team:api'])]) {
    runs(wiring);
    const resolved = resolvePatch(toPatch(wiring), led().tenants[0]!);
    assert.deepEqual(sorted(drawn(wiring, T)), sorted(resolved.cables));
    assert.deepEqual(sorted(drawn({modules: resolved.modules, cables: resolved.cables}, T)), sorted(resolved.cables));
  }
});

test('saving keeps review and the teams below, with the numbers new teams get', () => {
  const org = led();
  let draft = addTeamBelow(readDraft(org), 'team:dev', 'ko');
  const added = draft.teams.at(-1)!;
  assert.equal(lowerOf(draft.patch).get(added.key), 'team:dev');
  assert.ok(added.members.some(m => m.coord));
  draft = {...draft, patch: addReview(draft.patch, teamKeys(draft), [added.key], REVIEWER).wiring};
  assert.deepEqual(patchIssues(draft), []);
  const next = applyDraft(org, draft), made = next.tenants[0]!.teams.at(-1)!;
  valid(next);
  assert.ok(!JSON.stringify(next.tenants[0]!.patch).includes(added.key));
  const again = readDraft(next);
  assert.equal(lowerOf(again.patch).get(made.id), 'team:dev');
  assert.deepEqual(reviewChains(again.patch, teamKeys(again)).get(made.id), ['review:1']);
  assert.deepEqual(applyDraft(next, again), next);
});

test('a team can be above only with a Claude coordinator, and only one level deep', () => {
  const draft = readDraft(led());
  assert.equal(upperRefusal(draft, 'team:dev'), null);
  const codex = {...draft, teams: draft.teams.map(t => ({...t, members: t.members.map(m => m.coord ? {...m, agent: 'codex' as const} : m)}))};
  assert.equal(upperRefusal(codex, 'team:dev'), 'lead');
  const without = {...draft, teams: draft.teams.map(t => ({...t, members: t.members.map(m => ({...m, coord: false}))}))};
  assert.equal(upperRefusal(without, 'team:dev'), 'lead');
  const moved = {...draft, patch: under(emptyWiring(), 'team:docs', 'team:dev')};
  assert.equal(upperRefusal(moved, 'team:docs'), 'depth', 'a team below cannot have teams below');
  assert.equal(upperRefusal(moved, 'team:api', 'team:dev'), 'depth', 'a team with teams below cannot move below');
});

test('the reviewer first chosen is another AI than the teams use, one the rules take', () => {
  const candidates = [{agent: 'antigravity' as const, model: ''}, {agent: 'claude' as const, model: ''}, {agent: 'opencode' as const, model: 'qwen3.5:9b'}];
  const draft = readDraft(led());
  assert.deepEqual(pickReviewer(draft, T, candidates), candidates[0]);
  // The saved 0.5.0 standard setup uses all three AIs, which leaves the model of this PC.
  const base = {...draft, teams: legacyBase(), patch: emptyWiring()};
  assert.deepEqual(pickReviewer(base, base.teams.map(t => t.key), candidates), candidates[2]);
  assert.equal(pickReviewer(base, base.teams.map(t => t.key), candidates.slice(0, 2)), null);
});

/** The reviewer the screen starts with for these teams, and whether the rules take it. */
function firstReviewer(teams: Draft['teams'], more: Partial<Parameters<typeof reviewerCandidates>[0]> = {}) {
  const draft = {...readDraft(led()), teams, patch: emptyWiring()}, keys = teamKeys(draft);
  const found = pickReviewer(draft, keys, reviewerCandidates({used: teams.flatMap(t => t.members), catalog: CATALOG, local: ['qwen3.5:9b'], ...more}))!;
  const {wiring} = addReview(draft.patch, keys, keys, {name: '검토', agent: found.agent, ...(found.model ? {model: found.model} : {})});
  assert.deepEqual(patchIssues({...draft, patch: wiring}), []);
  return `${found.agent} ${found.model}`.trim();
}

test('every preset gets a reviewer: an AI it does not use, or else another named model of one it does', () => {
  assert.deepEqual(Object.fromEntries(PRESETS.map(preset => [preset, firstReviewer(presetDraft(preset, 'ko'))])),
    {solo: 'antigravity', base: 'antigravity', web: 'antigravity', write: 'claude claude-sonnet-5-6', own: 'antigravity'});
});

test('the reviewer first chosen avoids what the teams run, and a model of this PC comes last', () => {
  const base = legacyBase();
  const offered = reviewerCandidates({used: base.flatMap(t => t.members), catalog: CATALOG, local: ['qwen3.5:9b']});
  // A bare alias names no model, and Haiku is the last of Claude's.
  assert.ok(!offered.some(c => c.agent === 'claude' && !c.model.startsWith('claude-')));
  assert.deepEqual(offered.filter(c => c.agent === 'claude').map(c => c.model),
    ['claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5']);
  assert.deepEqual(offered.at(-1), {agent: 'opencode', model: 'qwen3.5:9b'});
  assert.equal(offered.filter(c => c.agent === 'opencode').length, 1);
  // A team on Sonnet is reviewed by the current Opus.
  const onSonnet = legacyBase();
  onSonnet[0]!.members[0]!.model = 'claude-sonnet-5-6';
  onSonnet[0]!.members[1] = {...onSonnet[0]!.members[1]!, agent: 'claude', model: 'claude-sonnet-5-6'};
  assert.equal(firstReviewer(onSonnet), 'claude claude-opus-5-6');
  // The user's default for Claude is what a member without a model really runs, so Sonnet would be refused at work.
  assert.equal(firstReviewer(base, {running: {claude: {model: 'claude-sonnet-5-6'}}}), 'claude claude-opus-5-5');
  // Without Claude, another model of Antigravity; its effort variants are the same model.
  const noClaude = reviewerCandidates({used: base.flatMap(t => t.members), catalog: CATALOG, local: ['qwen3.5:9b']}).filter(c => c.agent !== 'claude');
  assert.ok(!sameModel('antigravity', noClaude[0]!.model, undefined));
  assert.deepEqual(noClaude[0], {agent: 'antigravity', model: 'gemini-4-carbon-medium'});
});

test('every rule of review and teams below reads in both languages with names', () => {
  const draft = readDraft(led()), names = (id: string) => ({'team:dev': '개발', 'team:docs': '문서', 'team:api': '서버'})[id];
  const module = (more: object = {}) => ({id: 'review:1', kind: 'review' as const, name: '검토', agent: 'antigravity' as const, ...more});
  const reviewed = (more: object = {}, limit = 2, back = 'maker'): Wiring => ({modules: [module(more)],
    cables: [{from: 'team:dev', to: 'review:1'}, {from: 'review:1', out: 'back', to: back, limit}]});
  const sub = (from: string, to: string) => ({from, out: 'sub', to});
  const cases: Wiring[] = [
    reviewed({agent: 'codex'}),
    reviewed({agent: 'claude'}),
    reviewed({}, 9),
    reviewed({}, 2, 'team:dev'),
    {modules: [module()], cables: [{from: 'team:dev', to: 'review:1'}]},
    {modules: [module()], cables: [{from: 'review:1', out: 'back', to: 'maker', limit: 2}]},
    {modules: [], cables: [sub('team:dev', 'merge')]},
    {modules: [], cables: [sub('team:dev', 'team:dev')]},
    {modules: [], cables: [sub('team:dev', 'team:docs'), sub('team:docs', 'team:api')]},
    {modules: [], cables: [sub('team:dev', 'team:api'), sub('team:docs', 'team:api')]},
    {modules: [], cables: [sub('team:dev', 'team:docs'), {from: 'coordinator', to: 'team:docs'}]},
  ];
  const codexLead = {...draft, teams: draft.teams.map(t => ({...t, members: t.members.map(m => m.coord ? {...m, agent: 'codex' as const} : m)}))};
  for (const [on, wiring] of [...cases.map(w => [draft, w] as const), [codexLead, under(emptyWiring(), 'team:docs', 'team:dev')] as const]) {
    const issues = patchIssues({...on, patch: wiring});
    assert.ok(issues.length > 0, JSON.stringify(wiring));
    for (const issue of issues) {
      const ko = explain(issue, wiring, 'ko', names), en = explain(issue, wiring, 'en', id => id);
      assert.ok(!/review:\d|team:(dev|docs|api)/.test(ko), ko);
      assert.ok(!/케이블|잭|꽂|maker|없는 모듈/.test(ko), ko);
      assert.ok(!/cable|jack|plug|maker|missing module/i.test(en), en);
      assert.ok(!/\p{Script=Hangul}/u.test(en.replace(/검토|개발|문서|서버/g, '')), en);
      assert.ok(!en.includes('breaks a rule'), `${issue.path}: ${issue.message}`);
    }
  }
});
