// Team builder rules: presets, saving without losing fields, and the same verdicts as the server's validation.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {type AppOrg} from '../shared/app-api.js';
import {DEFAULT_MODELS} from '../shared/model-settings.mjs';
import {identifier} from '../backend/agent-runner-cli.js';
import {checkOrg} from './fakes/app-api.js';
import {addMember, addTeam, applyDraft, check, DEFAULT_GOAL_MODELS, memoryGB, parseFolders, presetDraft, PRESETS, readDraft, rebase,
  roleLabel, setAgent, setCoordinator, type Draft} from '../frontend/team/logic.js';

const saved = (): AppOrg => ({version: 1, accounts: [{id: 'account:a', agent: 'claude', label: '하나'}], tenants: [{
  id: 'tenant:main', name: '메인', preset: 'strict', topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude', fallback: ['antigravity']},
  limits: {teamsRunning: 3}, teams: [
    {id: 'team:web', name: '화면', owns: ['web', 'web-assets'], limits: {usdPerTask: 2, rework: null}, approvals: {ownLow: 'team'},
      coordinator: {id: 'role:web-lead', kind: 'team-coordinator', agent: 'claude', fallback: ['codex']},
      members: [{id: 'role:web-1', kind: 'worker', agent: 'codex'}, {id: 'role:web-2', kind: 'advisor', agent: 'claude'}]},
    {id: 'team:docs', name: '글', owns: ['docs'], container: false, members: [{id: 'role:docs-1', kind: 'worker', agent: 'claude'}]},
  ]}, {id: 'tenant:other', name: '다른', topCoordinator: {id: 'role:other-top', kind: 'top', agent: 'claude'}, teams: []}]});

const codes = (draft: Draft) => check(draft).map(issue => issue.code);

test('reading and saving without an edit changes nothing', () => {
  const org = saved();
  assert.deepEqual(applyDraft(org, readDraft(org)), org);
  assert.deepEqual(codes(readDraft(org)), []);
});

test('every preset saves as a valid organisation with ids the runner accepts, in both languages', () => {
  for (const name of PRESETS) for (const lang of ['ko', 'en'] as const) {
    const draft = {top: 'claude' as const, teams: presetDraft(name, lang)};
    assert.deepEqual(check(draft), [], name);
    const org = applyDraft(null, draft);
    assert.deepEqual(checkOrg(org), [], name);
    for (const team of org.tenants[0]!.teams) {
      assert.ok(identifier(team.id.slice(5)), team.id);
      for (const role of [...(team.coordinator ? [team.coordinator] : []), ...team.members]) assert.ok(identifier(role.id.slice(5)), role.id);
      assert.equal(team.container === false, name === 'write');
    }
    // Saving again what was just saved keeps every id.
    assert.deepEqual(applyDraft(org, readDraft(org)), org);
  }
});

test('edits keep limits, approvals, fallbacks and the other tenant', () => {
  const org = saved(), draft = readDraft(org);
  draft.teams[0]!.name = '새 이름';
  draft.teams[0] = setCoordinator(draft.teams[0]!, draft.teams[0]!.members[1]!.key, true);
  const next = applyDraft(org, draft), web = next.tenants[0]!.teams[0]!;
  assert.deepEqual(next.accounts, org.accounts);
  assert.deepEqual(next.tenants[1], org.tenants[1]);
  assert.equal(next.tenants[0]!.preset, 'strict');
  assert.deepEqual([web.name, web.limits, web.approvals], ['새 이름', {usdPerTask: 2, rework: null}, {ownLow: 'team'}]);
  assert.deepEqual(web.coordinator, {id: 'role:web-1', kind: 'team-coordinator', agent: 'codex'});
  assert.deepEqual(web.members.map(r => [r.id, r.kind]), [['role:web-lead', 'worker'], ['role:web-2', 'advisor']]);
  assert.deepEqual(web.members[0]!.fallback, ['codex']);
  assert.ok(!('container' in web), 'a team saved before the switch existed stays without the key');
  assert.deepEqual(checkOrg(next), []);
});

test('changing the AI fixes the kind, the coordinator switch and fallbacks that became impossible', () => {
  const org = saved(), draft = readDraft(org);
  draft.teams[0] = setAgent(draft.teams[0]!, draft.teams[0]!.members[0]!.key, 'codex');
  let lead = applyDraft(org, draft).tenants[0]!.teams[0]!.coordinator!;
  assert.deepEqual([lead.agent, lead.fallback], ['codex', []]);
  draft.teams[0] = setAgent(draft.teams[0]!, draft.teams[0]!.members[0]!.key, 'antigravity');
  assert.equal(draft.teams[0]!.members[0]!.coord, false);
  assert.ok(codes(draft).includes('noCoordinator'));
  lead = applyDraft(org, draft).tenants[0]!.teams[0]!.members[0]! as never;
  assert.deepEqual([lead.id, lead.kind], ['role:web-lead', 'advisor']);
  // Antigravity cannot be switched on as coordinator.
  assert.equal(setCoordinator(draft.teams[0]!, draft.teams[0]!.members[0]!.key, true).members[0]!.coord, false);
});

test('the rules are reported where they break', () => {
  const draft = readDraft(saved()), [web, docs] = draft.teams as [Draft['teams'][number], Draft['teams'][number]];
  docs.folders = 'WEB/sub';
  assert.deepEqual(check(draft).filter(i => i.code === 'overlap').map(i => i.at).sort(), [web.key, docs.key].sort());
  docs.folders = 'web-docs';
  assert.deepEqual(codes(draft), []);
  for (const bad of ['.', '..', '/abs', 'C:/x', 'a/../b', 'src/*', 'name.', 'a//b']) {
    docs.folders = bad;
    assert.deepEqual(codes(draft), ['badFolder'], bad);
  }
  docs.folders = '  ';
  assert.deepEqual(codes(draft), ['noFolder']);
  assert.deepEqual(parseFolders(' docs\\guide/ \n\nsrc'), ['docs/guide', 'src']);
  docs.folders = 'docs';
  docs.name = ' ';
  docs.members = [];
  assert.deepEqual(codes(draft), ['teamName', 'noAgent']);
  assert.deepEqual(codes({top: 'codex', teams: []}), ['topAgent', 'noTeam']);
  const fresh = addMember(web);
  fresh.members.at(-1)!.slug = '검토';
  assert.deepEqual(codes({top: 'claude', teams: [fresh]}), ['agentName']);
});

test('new teams and agents get unique ids and a free folder', () => {
  let draft = readDraft(saved());
  draft = addTeam(addTeam(draft, 'ko'), 'ko');
  draft.teams[0] = addMember(addMember(draft.teams[0]!));
  assert.deepEqual(codes(draft), []);
  const org = applyDraft(saved(), draft), teams = org.tenants[0]!.teams;
  assert.deepEqual(checkOrg(org), []);
  assert.deepEqual(teams.slice(2).map(t => t.owns), [['src'], ['frontend']]);
  const ids = org.tenants[0]!.teams.flatMap(t => [t.id, ...[t.coordinator, ...t.members].flatMap(r => r ? [r.id.toLowerCase()] : [])]);
  assert.equal(new Set(ids).size, ids.length);
});

test('rebasing on a newer save keeps my edits and takes what I did not touch', () => {
  const org = saved(), original = readDraft(org), mine = structuredClone(original);
  mine.teams[0]!.name = '내 이름';
  const latest = saved(), tenant = latest.tenants[0]!;
  tenant.topCoordinator.agent = 'antigravity';
  tenant.topCoordinator.fallback = ['claude'];
  tenant.teams[0]!.limits = {usdPerTask: 9};
  tenant.teams[1]!.name = '남의 이름';
  tenant.teams.push({id: 'team:new', name: '새로', owns: ['extra'], members: [{id: 'role:new-1', kind: 'worker', agent: 'claude'}]});
  const merged = rebase(original, mine, readDraft(latest)), next = applyDraft(latest, merged).tenants[0]!;
  assert.deepEqual(next.teams.map(t => t.name), ['내 이름', '남의 이름', '새로']);
  assert.deepEqual(next.teams[0]!.limits, {usdPerTask: 9});
  assert.equal(next.topCoordinator.agent, 'antigravity');
  const removed = {...original, teams: [original.teams[0]!]};
  assert.deepEqual(rebase(original, removed, readDraft(latest)).teams.map(t => t.id), ['team:web', 'team:new']);
});

test('rebasing merges a team we both edited, field by field and member by member', () => {
  const original = readDraft(saved()), mine = structuredClone(original), latest = saved(), web = latest.tenants[0]!.teams[0]!;
  mine.teams[0]!.name = '내 이름';
  mine.teams[0] = setAgent(mine.teams[0]!, 'role:web-2', 'antigravity');
  web.owns = ['web', 'web-new'];
  web.members = [{id: 'role:web-1', kind: 'worker', agent: 'claude'}, web.members[1]!, {id: 'role:web-9', kind: 'worker', agent: 'codex'}];
  const merged = applyDraft(latest, rebase(original, mine, readDraft(latest))).tenants[0]!.teams[0]!;
  assert.deepEqual([merged.name, merged.owns], ['내 이름', ['web', 'web-new']]);
  assert.deepEqual(merged.members.map(r => [r.id, r.agent]), [['role:web-1', 'claude'], ['role:web-2', 'antigravity'], ['role:web-9', 'codex']]);
});

test('names, models and the memory hint', () => {
  assert.equal(roleLabel('role:builder', 'ko'), '구현');
  assert.equal(roleLabel('role:screen-lead-2', 'en'), 'Screen lead 2');
  assert.equal(roleLabel('role:web-1', 'ko'), 'web-1');
  assert.deepEqual(DEFAULT_GOAL_MODELS, {...DEFAULT_MODELS});
  assert.deepEqual([0, 1, 2, 3].map(memoryGB), [0, 10, 14, 18]);
});
