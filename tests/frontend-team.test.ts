// Team builder rules: presets, saving without losing fields, and the same verdicts as the server's validation.
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {type AppOrg} from '../shared/app-api.js';
import {AGENTS, CATALOG, EFFORTS} from '../shared/model-settings.mjs';
import {validateOrg} from '../shared/org.mjs';
import {identifier} from '../backend/agent-runner-cli.js';
import type {TeamRunner} from '../backend/agent-runner.js';
import {createGoalApi} from '../backend/goal-api.js';
import {saveOrg} from '../backend/org-store.js';
import type {Ask} from '../backend/top-agent.js';
import {checkOrg} from './fakes/app-api.js';
import {addMember, addTeam, addTeamCoordinator, applyDraft, canUseExtraAgent, check, DEFAULT_GOAL_MODELS, defaultLocalModel, effortsFor, isAdvisor, isCodingTeam, isExtraAgent,
  localModelRow, memoryGB, parseFolders, pickableLocalModels, presetDraft, PRESETS, readDraft, rebase, roleLabel, setAgent, setCoordinator, setModel, withAgent,
  type Draft} from '../frontend/team/logic.js';
import {aiLetter} from '../frontend/core/ai.js';
import {words as teamWords} from '../frontend/team/words.js';
import type {ModelRow, ModelsView} from '../shared/models.js';

const top = (agent: Draft['top']['agent'] = 'claude'): Draft['top'] => ({agent, name: '', model: '', effort: ''});
const bare: Draft['patch'] = {modules: [], cables: []};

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
    const draft = {top: top(), patch: bare, teams: presetDraft(name, lang)};
    assert.deepEqual(check(draft), [], name);
    const org = applyDraft(null, draft);
    assert.deepEqual(checkOrg(org), [], name);
    for (const team of org.tenants[0]!.teams) {
      assert.ok(identifier(team.id.slice(5)), team.id);
      for (const role of [...(team.coordinator ? [team.coordinator] : []), ...team.members]) {
        assert.ok(identifier(role.id.slice(5)), role.id);
        // No stored name, so a preset reads in whichever language the screen is in.
        assert.deepEqual(Object.keys(role).sort(), ['agent', 'id', 'kind']);
      }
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
  assert.deepEqual(codes({top: top('codex'), patch: bare, teams: []}), ['topAgent', 'noTeam']);
  // Names are free text, in Korean too, within the server's limits.
  web.members[0]!.name = '  검토 담당 (2차)  ';
  assert.deepEqual(codes({top: top(), patch: bare, teams: [web]}), []);
  for (const name of ['x'.repeat(81), 'a\tb']) {
    web.members[0]!.name = name;
    assert.deepEqual(codes({top: top(), patch: bare, teams: [web]}), ['badName'], name);
    assert.deepEqual(codes({top: {...top(), name}, patch: bare, teams: [{...web, members: web.members.map(m => ({...m, name: ''}))}]}), ['badName']);
  }
});

test('a host team without a coordinator needs a Claude or Codex worker, not only advisors', () => {
  const org = saved(), docs = org.tenants[0]!.teams[1]!;
  docs.members = [{id: 'role:docs-1', kind: 'advisor', agent: 'claude'}];
  assert.ok(checkOrg(org).length, 'the server refuses it');
  const draft = readDraft(org);
  assert.deepEqual(codes(draft), ['noWorker']);
  draft.teams[1] = setAgent(draft.teams[1]!, 'role:docs-1', 'antigravity');
  assert.deepEqual(codes(draft), ['noWorker']);
  // Another AI makes a worker again, and going back keeps the saved advisor.
  draft.teams[1] = setAgent(draft.teams[1]!, 'role:docs-1', 'codex');
  assert.deepEqual(codes(draft), []);
  assert.deepEqual(checkOrg(applyDraft(org, draft)), []);
  draft.teams[1] = setAgent(draft.teams[1]!, 'role:docs-1', 'claude');
  assert.deepEqual(codes(draft), ['noWorker']);
});

test('new teams and agents get unique ids and a free folder', () => {
  let draft = readDraft(saved());
  draft = addTeam(addTeam(draft, 'ko'), 'ko');
  draft.teams[0] = addMember(addMember(draft.teams[0]!, draft.teams), draft.teams);
  assert.deepEqual(codes(draft), []);
  // The label shown before saving is the one shown after it.
  const labels = (d: Draft) => d.teams.flatMap(t => t.members.map(m => roleLabel(m.id ?? 'role:' + m.slug, 'ko'))).sort();
  assert.deepEqual(labels(readDraft(applyDraft(saved(), draft))), labels(draft));
  const org = applyDraft(saved(), draft), teams = org.tenants[0]!.teams;
  assert.deepEqual(checkOrg(org), []);
  assert.deepEqual(teams.slice(2).map(t => t.owns), [['src'], ['frontend']]);
  const ids = org.tenants[0]!.teams.flatMap(t => [t.id, ...[t.coordinator, ...t.members].flatMap(r => r ? [r.id.toLowerCase()] : [])]);
  assert.equal(new Set(ids).size, ids.length);
});

test('a new team is one the coordinator gives work to, also where its teams are listed by name', () => {
  const draft = readDraft(saved());
  assert.deepEqual(addTeam(draft, 'ko').patch.cables, [], 'without cables the coordinator already gives to every team');
  const listed = {...draft, patch: {modules: [], cables: [{from: 'coordinator', to: 'team:web'}]}};
  const next = addTeam(listed, 'ko');
  assert.deepEqual(next.patch.cables, [{from: 'coordinator', to: 'team:web'}, {from: 'coordinator', to: next.teams.at(-1)!.key}]);
  assert.deepEqual(checkOrg(applyDraft(saved(), next)), []);
});

test('a new team coordinator takes over: it leads the list, and whoever led stays as a worker', () => {
  const draft = readDraft(saved());
  draft.teams[0] = addTeamCoordinator(draft.teams[0]!, draft.teams);
  assert.deepEqual(draft.teams[0].members.map(m => [m.slug, m.coord]), [['lead', true], ['web-lead', false], ['web-1', false], ['web-2', false]]);
  // A second one anywhere gets its own name and id.
  draft.teams[1] = addTeamCoordinator(draft.teams[1]!, draft.teams);
  assert.equal(draft.teams[1].members[0]!.slug, 'lead-2');
  const org = applyDraft(saved(), draft), teams = org.tenants[0]!.teams;
  assert.deepEqual(checkOrg(org), []);
  assert.deepEqual([teams[0]!.coordinator!.id, teams[1]!.coordinator!.id], ['role:lead', 'role:lead-2']);
  assert.deepEqual(teams[0]!.members.map(m => [m.id, m.kind]), [['role:web-lead', 'worker'], ['role:web-1', 'worker'], ['role:web-2', 'advisor']]);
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
  assert.deepEqual([0, 1, 2, 3].map(memoryGB), [0, 10, 14, 18]);
});

const dressed = (): AppOrg => {
  const org = saved(), tenant = org.tenants[0]!, web = tenant.teams[0]!;
  Object.assign(tenant.topCoordinator, {name: '총괄', model: 'claude-fable-5-2', effort: 'max'});
  Object.assign(web.coordinator!, {name: '화면 대장', model: 'claude-sonnet-5-5', effort: 'high'});
  Object.assign(web.members[0]!, {name: 'Builder', model: 'gpt-6-astra', effort: 'low'});
  Object.assign(web.members[1]!, {name: '검토', model: 'claude-haiku-5-5', effort: 'low'});
  return org;
};
const webOf = (org: AppOrg) => org.tenants[0]!.teams[0]!;

test('stored names, models and efforts survive reading and saving untouched', () => {
  const org = dressed(), next = applyDraft(org, readDraft(org));
  assert.deepEqual(checkOrg(org), []);
  assert.deepEqual(next, org);
  assert.equal(next.tenants[0]!.topCoordinator, org.tenants[0]!.topCoordinator);
});

test('the chosen name, model and effort are saved, and choosing the default removes them', () => {
  const org = saved(), draft = readDraft(org), web = draft.teams[0]!;
  draft.top = {...draft.top, name: ' 총괄 ', model: 'claude-fable-5-2', effort: 'high'};
  web.members[1] = {...web.members[1]!, name: '구현 담당', model: 'gpt-6-astra'};
  const next = applyDraft(org, draft), made = webOf(next).members[0]!;
  assert.deepEqual(checkOrg(next), []);
  assert.deepEqual([made.name, made.model, 'effort' in made], ['구현 담당', 'gpt-6-astra', false]);
  assert.deepEqual(next.tenants[0]!.topCoordinator, {...org.tenants[0]!.topCoordinator, name: '총괄', model: 'claude-fable-5-2', effort: 'high'});

  const back = readDraft(dressed());
  back.top = {...back.top, name: '  ', model: '', effort: ''};
  back.teams[0]!.members[1] = {...back.teams[0]!.members[1]!, name: '', model: '', effort: ''};
  const plain = applyDraft(dressed(), back);
  assert.deepEqual(plain.tenants[0]!.topCoordinator, saved().tenants[0]!.topCoordinator);
  assert.deepEqual(webOf(plain).members[0], saved().tenants[0]!.teams[0]!.members[0]);
});

test('changing the AI drops the model and effort but keeps the name', () => {
  const org = dressed(), draft = readDraft(org);
  draft.top = withAgent(draft.top, 'antigravity');
  draft.teams[0] = setAgent(draft.teams[0]!, 'role:web-1', 'claude');
  const next = applyDraft(org, draft), made = webOf(next).members[0]!;
  assert.deepEqual(checkOrg(next), []);
  assert.deepEqual([made.name, made.agent, 'model' in made, 'effort' in made], ['Builder', 'claude', false, false]);
  const lead = next.tenants[0]!.topCoordinator;
  assert.deepEqual([lead.name, lead.agent, 'model' in lead, 'effort' in lead], ['총괄', 'antigravity', false, false]);
  // Picking the same AI again is not a change.
  assert.equal(withAgent(readDraft(org).top, 'claude').model, 'claude-fable-5-2');
});

test('the effort offered for a model is exactly what the server accepts', () => {
  for (const agent of AGENTS) {
    const models = ['', 'some-other-model', ...CATALOG.filter(c => c.provider === agent && c.modelId !== 'cli').map(c => c.modelId)];
    for (const model of models) for (const effort of EFFORTS) {
      const org = saved(), role = webOf(org).members[0]!;
      webOf(org).members[0] = {id: role.id, kind: agent === 'antigravity' ? 'advisor' : 'worker', agent, effort, ...(model ? {model} : {})};
      assert.equal(effortsFor(CATALOG, agent, model).includes(effort), validateOrg(org).ok, `${agent} ${model} ${effort}`);
    }
  }
  // A new model keeps the effort only when it can.
  const choice = {agent: 'codex' as const, model: 'gpt-6-astra', effort: 'high' as const};
  assert.equal(setModel(choice, 'gpt-6-sol', CATALOG).effort, 'high');
  assert.equal(setModel({agent: 'claude', model: '', effort: 'max'}, 'claude-next-9', CATALOG).effort, '');
  // A catalogue that did not load is no reason to lose what is stored.
  assert.equal(setModel(choice, 'gpt-6-sol', []).effort, 'high');
});

test('a newer save and my edit of the same agent keep both, with AI, model and effort as one', () => {
  const original = readDraft(dressed()), mine = structuredClone(original), latest = dressed(), theirs = webOf(latest);
  mine.teams[0]!.members[1] = {...mine.teams[0]!.members[1]!, model: 'gpt-6-sol'};
  mine.teams[0] = setAgent(mine.teams[0]!, 'role:web-2', 'antigravity');
  mine.top = {...mine.top, name: '내 총괄'};
  theirs.members[0]!.name = '남이 바꾼 이름';
  Object.assign(theirs.members[1]!, {model: 'claude-opus-5-5', name: '남의 검토'});
  latest.tenants[0]!.topCoordinator.model = 'claude-opus-5-5';
  const next = applyDraft(latest, rebase(original, mine, readDraft(latest))), web = webOf(next);
  assert.deepEqual(checkOrg(next), []);
  assert.deepEqual([web.members[0]!.name, web.members[0]!.model], ['남이 바꾼 이름', 'gpt-6-sol']);
  assert.deepEqual([web.members[1]!.name, web.members[1]!.agent, web.members[1]!.model], ['남의 검토', 'antigravity', undefined]);
  assert.deepEqual([next.tenants[0]!.topCoordinator.name, next.tenants[0]!.topCoordinator.model], ['내 총괄', 'claude-opus-5-5']);
});

// frontend/team/logic.ts copies the models a goal run uses; this runs a goal without model settings and compares.
test('DEFAULT_GOAL_MODELS are the models backend/goal-api.ts hands out', {timeout: 30_000}, async (t: TestContext) => {
  const repo = await mkdtemp(join(tmpdir(), 'aw-models-')), used: Record<string, Set<string>> = {};
  const note = (cli: string, model: string) => (used[cli] ??= new Set()).add(model);
  await saveOrg(join(repo, 'data', 'org', 'org.json'), {version: 1, tenants: [{id: 'tenant:main', name: '메인',
    topCoordinator: {id: 'role:top', kind: 'top', agent: 'antigravity'}, teams: [{id: 'team:web', name: '화면', owns: ['web'],
      coordinator: {id: 'role:lead', kind: 'team-coordinator', agent: 'claude'}, members: [{id: 'role:dev', kind: 'worker', agent: 'codex'}]}]}]}, null);
  const ask: Ask = async (who, _, schema) => {
    note(who.cli, who.model);
    const planning = 'tasks' in (schema as {properties: object}).properties;
    return planning ? {ok: true, value: {summary: '계획', coverage: [{request: '목표', tasks: ['task:a']}], tasks: [{id: 'task:a', team: 'team:web',
      title: '과제', risk: 'low', difficulty: 'low', owns: ['web/a.ts'], after: [],
      agents: [{role: 'role:lead', prompt: '읽기'}, {role: 'role:dev', prompt: '쓰기'}]}]}} : {ok: false, reason: '없음'};
  };
  let ran = false;
  const runner = {
    status() {throw Object.assign(Error('missing'), {code: 'ENOENT'});},
    async run(task: {agents: {cli: string; model: string}[]}) {
      for (const agent of task.agents) note(agent.cli, agent.model);
      ran = true;
      return {status: 'fail', reason: '멈춤', usage: {tokens: 0, usd: 0, knownUsd: 0, partial: false}};
    },
    stop() {},
  } as unknown as TeamRunner;
  // A goal opens a line in the project's repository, so the folder has to be one.
  const git = (...args: string[]) => execFileSync('git', args, {cwd: repo, stdio: 'ignore', windowsHide: true});
  git('init', '-q');
  // The app commits as the user of this repository; a build machine has no name of its own.
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@localhost');
  git('commit', '-q', '--allow-empty', '-m', 'start');
  const landingDir = await mkdtemp(join(tmpdir(), 'aw-models-landing-'));
  const goals = createGoalApi({repo, runner: () => runner, ask, landingDir});
  const server = createServer((req, res) => void goals.request(req, res, req.url!, 'token'));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    await goals.close();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    for (const dir of [repo, landingDir]) await rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 50});
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const made = await fetch(url + '/api/goals', {method: 'POST', headers: {'X-Agent-World-Token': 'token', Origin: url, 'Content-Type': 'application/json'},
    body: JSON.stringify({tenant: 'tenant:main', text: '기능을 만들어 주세요', check: ['node', '--test']})});
  assert.equal(made.status, 202, await made.clone().text());
  for (let i = 0; i < 500 && !ran; i++) await delay(10);
  assert.ok(ran, 'the task never reached the runner');
  assert.deepEqual(Object.fromEntries(Object.entries(used).map(([cli, models]) => [cli, [...models]])),
    Object.fromEntries((['claude','codex','antigravity'] as const).map(agent => [agent, [DEFAULT_GOAL_MODELS[agent]]])));
});

test('team dictionary has matching Korean and English keys and omits always-visible extra agent lines', () => {
  assert.deepEqual(Object.keys(teamWords.en).sort(), Object.keys(teamWords.ko).sort());
  for (const removed of ['extraTopOnly', 'extraContainerOnly', 'extraCoordOnly', 'extraAdvisorOnly', 'extraWorkerOnly']) {
    assert.equal(removed in teamWords.ko, false, removed);
  }
});

test('aiLetter maps Claude C, Codex X, Antigravity A, OpenCode O, Copilot Co', () => {
  assert.equal(aiLetter('claude', 'Claude'), 'C');
  assert.equal(aiLetter('claude-code', 'Claude'), 'C');
  assert.equal(aiLetter('codex', 'Codex'), 'X');
  assert.equal(aiLetter('antigravity', 'Antigravity'), 'A');
  assert.equal(aiLetter('opencode', 'OpenCode'), 'O');
  assert.equal(aiLetter('copilot', 'Copilot'), 'Co');
});

test('OpenCode and Copilot rules: worker-only in containerless teams, container switch blocks saving', () => {
  assert.equal(isExtraAgent('opencode'), true);
  assert.equal(isExtraAgent('copilot'), true);
  assert.equal(isExtraAgent('claude'), false);

  const org = saved(), draft = readDraft(org);
  const web = draft.teams[0]!, docs = draft.teams[1]!;
  // Container team members cannot use extra agents; advisor cannot either.
  assert.equal(canUseExtraAgent(web, web.members[0]!), false);
  assert.equal(canUseExtraAgent(web, web.members[1]!), false);
  assert.equal(isAdvisor(web.members[2]!), true);
  assert.equal(canUseExtraAgent({...web, container: false}, web.members[2]!), false);
  // Containerless worker CAN use extra agents.
  assert.equal(canUseExtraAgent(docs, docs.members[0]!), true);

  // Set docs worker to OpenCode with a local model: valid and saves cleanly.
  draft.teams[1] = setAgent(docs, 'role:docs-1', 'opencode');
  draft.teams[1]!.members[0]!.model = 'ornith-1.5:9b';
  assert.deepEqual(check(draft), []);
  const savedOpenCode = applyDraft(org, draft);
  assert.deepEqual(checkOrg(savedOpenCode), []);
  assert.deepEqual(savedOpenCode.tenants[0]!.teams[1]!.members[0],
    {id: 'role:docs-1', kind: 'worker', agent: 'opencode', model: 'ornith-1.5:9b'});
  // OpenCode cannot be switched on as coordinator.
  assert.equal(setCoordinator(draft.teams[1]!, 'role:docs-1', true).members[0]!.coord, false);

  // Switching container ON with OpenCode member flags containerAgent and blocks saving.
  draft.teams[1]!.container = true;
  assert.ok(codes(draft).includes('containerAgent'));
  assert.ok(checkOrg(applyDraft(org, draft)).length > 0);

  // Switching to Copilot in a containerless team saves with no model or effort.
  draft.teams[1]!.container = false;
  draft.teams[1] = setAgent(draft.teams[1]!, 'role:docs-1', 'copilot');
  assert.deepEqual(check(draft), []);
  const savedCopilot = applyDraft(org, draft);
  assert.deepEqual(checkOrg(savedCopilot), []);
  assert.deepEqual(savedCopilot.tenants[0]!.teams[1]!.members[0], {id: 'role:docs-1', kind: 'worker', agent: 'copilot'});

  // Top coordinator cannot be OpenCode or Copilot.
  assert.ok(codes({...draft, top: top('opencode')}).includes('topAgent'));
  assert.ok(codes({...draft, top: top('copilot')}).includes('topAgent'));
});

test('pickableLocalModels filters to installed Ollama models with tools, and isCodingTeam separates docs from code', () => {
  const mk = (over: Partial<ModelRow>): ModelRow => ({
    id: 'm:1', server: 'ollama', info: null,
    installed: {bytes: 1e9, vision: false, tools: true, context: 32768},
    fit: 'good', needBytes: 2e9, usedBy: [], download: null, testing: false, testError: null, measured: null, ...over,
  });
  const view: ModelsView = {
    pc: {gpu: null, memory: 16e9, diskFree: 100e9}, servers: [], recommended: [],
    models: [
      mk({id: 'granite4.2:3b', info: {coding: {passed: 2, runs: 6}} as never}),
      mk({id: 'ornith-1.5:9b', info: {coding: {passed: 6, runs: 6}} as never}),
      mk({id: 'no-tools:7b', installed: {bytes: 1e9, vision: false, tools: false, context: 32768}}),
      mk({id: 'not-installed:7b', installed: null}),
      mk({id: 'downloading:7b', download: {state: 'running', done: 1, total: 2, secondsLeft: 5, reason: null}}),
      mk({id: 'lm/model', server: 'lmstudio'}),
    ],
  };
  const pickable = pickableLocalModels(view);
  assert.deepEqual(pickable.map(m => m.id), ['granite4.2:3b', 'ornith-1.5:9b']);
  assert.equal(defaultLocalModel(pickable), 'ornith-1.5:9b');
  assert.equal(defaultLocalModel([pickable[0]!]), 'granite4.2:3b');
  assert.equal(localModelRow(view, 'GRANITE4.2:3B')?.id, 'granite4.2:3b');

  assert.equal(isCodingTeam({name: '개발 팀', folders: 'src\ntests'}), true);
  assert.equal(isCodingTeam({name: 'web', folders: 'web'}), true);
  assert.equal(isCodingTeam({name: '조사 팀', folders: 'docs'}), false);
  assert.equal(isCodingTeam({name: 'docs', folders: 'docs'}), false);
  assert.equal(isCodingTeam({name: '코딩 팀', folders: 'docs'}), true);
});
