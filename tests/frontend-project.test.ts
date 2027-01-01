import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type {AppOrg, GoalView, ProjectInfo, Roi, TaskView} from '../shared/app-api.js';
import {ApiFailure, createClient} from '../frontend/core/client.js';
import {
  applyApprovalPreset,
  applyLimitDraft,
  canStartGoal,
  folderLabel,
  formatCommandLine,
  goalProgress,
  goalReason,
  limitSummary,
  parseCommandLine,
  pendingDecisions,
  readLimitDraft,
  roiTotal,
  topModelLabel,
} from '../frontend/project/logic.js';
import {words} from '../frontend/project/words.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

const sampleOrg = (): AppOrg => ({
  version: 1,
  accounts: [{id: 'account:a1', agent: 'claude', label: 'work'}],
  tenants: [{
    id: 'tenant:main',
    name: '메인',
    preset: 'balanced',
    topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'},
    limits: {teamsRunning: 4},
    teams: [
      {
        id: 'team:web',
        name: 'web',
        owns: ['web'],
        container: true,
        coordinator: {id: 'role:web-lead', kind: 'team-coordinator', agent: 'claude'},
        members: [{id: 'role:web-1', kind: 'worker', agent: 'codex'}],
        limits: {agents: 3, usdPerTask: 10, rework: 2},
        approvals: {ownLow: 'team'},
      },
      {
        id: 'team:docs',
        name: 'docs',
        owns: ['docs'],
        container: false,
        members: [{id: 'role:docs-1', kind: 'worker', agent: 'claude'}],
      },
    ],
  }],
});

const sampleProject = (extra: Partial<ProjectInfo> = {}): ProjectInfo => ({
  id: 'p1',
  name: '쇼핑몰',
  rootCwd: 'C:/fake/shop',
  pinned: false,
  git: {state: 'ready', branch: 'main', dirty: false},
  instructions: '',
  setup: null,
  check: null,
  suggestedCheck: ['npm', 'test'],
  team: {teams: 2, agents: 3, containerTeams: 1},
  ...extra,
});

const sampleTask = (extra: Partial<TaskView> & {container?: boolean} = {}): TaskView => {
  const base = {
    id: 'task:t1', team: 'team:web', title: '결제', risk: 'mid' as const, status: 'needs-user' as const,
    after: [], reason: null, startedAt: null, endedAt: null, agents: [], orders: [], hash: 'abc123',
    audits: [], sessionContinued: null, queued: null,
  };
  if (extra.container === false) return {...base, ...extra, container: false, approval: null};
  return {...base, approval: {status: 'needs-user', level: 'human', by: 'program', reason: '확인 필요'}, ...extra, container: true};
};

const sampleGoal = (extra: Partial<GoalView> = {}): GoalView => ({
  id: 'goal:g1', status: 'running', text: '결제 추가', question: null, summary: null, reason: null,
  cost: {usd: 0, tokens: 0, partial: false}, tasks: [], queued: null, hold: null, orders: [], limit: null,
  ...extra,
});

test('project dictionary has matching Korean and English keys', () => {
  assert.deepEqual(Object.keys(words.en).sort(), Object.keys(words.ko).sort());
});

test('command line parser handles quotes, escapes, Windows paths and rejects unparseable input', () => {
  assert.deepEqual(parseCommandLine(''), {ok: true, args: []});
  assert.deepEqual(parseCommandLine('   '), {ok: true, args: []});
  assert.deepEqual(parseCommandLine('npm test'), {ok: true, args: ['npm', 'test']});
  assert.deepEqual(parseCommandLine('node "my script.mjs" --flag=\'a b\''), {ok: true, args: ['node', 'my script.mjs', '--flag=a b']});
  assert.deepEqual(parseCommandLine('node scripts\\check.mjs --dir "C:\\my work\\app"'), {
    ok: true, args: ['node', 'scripts\\check.mjs', '--dir', 'C:\\my work\\app'],
  });
  assert.deepEqual(parseCommandLine('echo "say \\"hi\\""'), {ok: true, args: ['echo', 'say "hi"']});
  assert.deepEqual(parseCommandLine('echo hello\\ world'), {ok: true, args: ['echo', 'hello world']});

  assert.deepEqual(parseCommandLine('npm "test'), {ok: false, reason: 'unclosed-quote'});
  assert.deepEqual(parseCommandLine("npm 'test"), {ok: false, reason: 'unclosed-quote'});
  assert.deepEqual(parseCommandLine('npm test \\'), {ok: false, reason: 'trailing-escape'});
  assert.deepEqual(parseCommandLine('npm ""'), {ok: false, reason: 'empty-arg'});
  assert.deepEqual(parseCommandLine('npm "   "'), {ok: false, reason: 'empty-arg'});
  assert.deepEqual(parseCommandLine('npm test\nrm -rf /'), {ok: false, reason: 'invalid-char'});
  assert.deepEqual(parseCommandLine(Array.from({length: 33}, (_, i) => 'a' + i).join(' ')), {ok: false, reason: 'too-many'});
  assert.deepEqual(parseCommandLine('a'.repeat(1001)), {ok: false, reason: 'arg-too-long'});

  // Round-trip formatting for valid commands
  const cases = [
    ['npm', 'test'],
    ['node', 'my script.mjs', '--msg', 'say "hi"'],
    ['node', 'C:\\my work\\check.mjs'],
    ['pytest', '-k', "a'b c"],
  ];
  for (const args of cases) {
    assert.deepEqual(parseCommandLine(formatCommandLine(args)), {ok: true, args});
  }
  assert.equal(formatCommandLine(null), '');
  assert.equal(formatCommandLine([]), '');
});

test('limits expose all teams and patch only edited fields', () => {
  const org = sampleOrg();
  const initial = readLimitDraft(org);
  assert.deepEqual(Object.keys(initial.teams), ['team:web', 'team:docs']);
  assert.equal(initial.teamsRunning, '4');
  assert.equal(initial.teams['team:web']!.usdPerTask, '10');
  assert.equal(initial.teams['team:web']!.tokensPerTask, '');

  // Editing only usdPerTask preserves agents, rework, approvals, accounts, preset, host team, etc.
  const edited = {
    teamsRunning: '4',
    teams: {'team:web': {usdPerTask: '15.5', tokensPerTask: ''}},
  };
  const applied = applyLimitDraft(org, initial, edited);
  assert.equal(applied.ok, true);
  if (!applied.ok) return;
  assert.equal(applied.changed, true);
  assert.equal(applied.org.tenants[0]!.teams[0]!.limits!.usdPerTask, 15.5);
  assert.equal(applied.org.tenants[0]!.teams[0]!.limits!.agents, 3);
  assert.equal(applied.org.tenants[0]!.teams[0]!.limits!.rework, 2);
  assert.deepEqual(applied.org.tenants[0]!.teams[0]!.approvals, {ownLow: 'team'});
  assert.deepEqual(applied.org.accounts, org.accounts);
  assert.equal(applied.org.tenants[0]!.teams[1]!.limits, undefined);

  // Applying the same edit onto a concurrently updated org keeps the server's concurrent change on another field!
  const newer = sampleOrg();
  newer.tenants[0]!.preset = 'strict';
  newer.tenants[0]!.limits = {teamsRunning: 3};
  const merged = applyLimitDraft(newer, initial, edited);
  assert.equal(merged.ok, true);
  if (!merged.ok) return;
  assert.equal(merged.org.tenants[0]!.preset, 'strict');
  assert.equal(merged.org.tenants[0]!.limits!.teamsRunning, 3);
  assert.equal(merged.org.tenants[0]!.teams[0]!.limits!.usdPerTask, 15.5);

  // Clearing a previously set field deletes only that field
  const cleared = applyLimitDraft(org, initial, {
    teamsRunning: '4',
    teams: {'team:web': {usdPerTask: '', tokensPerTask: ''}},
  });
  assert.equal(cleared.ok, true);
  if (!cleared.ok) return;
  assert.equal('usdPerTask' in (cleared.org.tenants[0]!.teams[0]!.limits ?? {}), false);
  assert.equal(cleared.org.tenants[0]!.teams[0]!.limits!.agents, 3);

  // Invalid numbers are rejected
  assert.equal(applyLimitDraft(org, initial, {teamsRunning: '1.5', teams: initial.teams}).ok, false);
  assert.equal(applyLimitDraft(org, initial, {teamsRunning: '0', teams: initial.teams}).ok, false);
  assert.equal(applyLimitDraft(org, initial, {teamsRunning: '4', teams: {'team:web': {usdPerTask: '-2', tokensPerTask: ''}}}).ok, false);
  assert.equal(applyLimitDraft(org, initial, {teamsRunning: '4', teams: {'team:web': {usdPerTask: '10', tokensPerTask: '50.5'}}}).ok, false);
});

test('approval preset patch keeps the rest of org untouched', () => {
  const org = sampleOrg();
  const next = applyApprovalPreset(org, 'strict');
  assert.equal(next.tenants[0]!.preset, 'strict');
  assert.deepEqual(next.tenants[0]!.teams, org.tenants[0]!.teams);
  assert.deepEqual(next.tenants[0]!.limits, org.tenants[0]!.limits);
  assert.deepEqual(next.accounts, org.accounts);
  // Original is not mutated
  assert.equal(org.tenants[0]!.preset, 'balanced');
});

test('pendingDecisions collects questions, container approvals and holds, never host approvals', () => {
  const goals: GoalView[] = [
    sampleGoal({id: 'goal:ask', status: 'needs-user', question: '어느 방식?'}),
    sampleGoal({id: 'goal:app', status: 'needs-user', tasks: [sampleTask({id: 'task:p1', container: true})]}),
    sampleGoal({id: 'goal:host', status: 'needs-user', tasks: [sampleTask({id: 'task:h1', container: false})]}),
    sampleGoal({id: 'goal:held', status: 'needs-user', hold: {code: 'unsaved-files', files: ['a.ts']}}),
    sampleGoal({id: 'goal:done', status: 'done'}),
  ];
  const items = pendingDecisions(goals);
  assert.deepEqual(items.map(i => [i.kind, i.goal.id]), [
    ['question', 'goal:ask'],
    ['approval', 'goal:app'],
    ['hold', 'goal:held'],
  ]);
});

test('canStartGoal blocks missing folder, missing team and a folder without git for every team, but never a dirty folder', () => {
  const org = sampleOrg();
  assert.deepEqual(canStartGoal(sampleProject(), org), {ok: true});
  assert.deepEqual(canStartGoal(sampleProject({git: {state: 'ready', branch: 'main', dirty: true}}), org), {ok: true});
  assert.deepEqual(canStartGoal(sampleProject({git: {state: 'missing'}}), org), {ok: false, reason: 'missing-folder'});
  assert.deepEqual(canStartGoal(sampleProject({team: {teams: 0, agents: 0, containerTeams: 0}}), null), {ok: false, reason: 'no-team'});
  assert.deepEqual(canStartGoal(sampleProject({git: {state: 'none'}}), org), {ok: false, reason: 'not-git'});
  // The server refuses host teams without a commit too.
  const hostOrg: AppOrg = {
    version: 1,
    tenants: [{...org.tenants[0]!, teams: [org.tenants[0]!.teams[1]!]}],
  };
  for (const state of ['none', 'empty'] as const)
    assert.deepEqual(canStartGoal(sampleProject({git: {state}, team: {teams: 1, agents: 1, containerTeams: 0}}), hostOrg), {ok: false, reason: 'not-git'});
});

test('progress never counts unchecked as done and reasons stay concise', () => {
  assert.equal(goalProgress(sampleGoal({tasks: []})), null);
  assert.deepEqual(goalProgress(sampleGoal({
    status: 'unchecked',
    tasks: [sampleTask({status: 'unchecked', container: false})],
  })), {done: 0, total: 1, percent: 0});
  assert.deepEqual(goalProgress(sampleGoal({
    status: 'done',
    tasks: [sampleTask({status: 'applied'}), sampleTask({status: 'applied'})],
  })), {done: 2, total: 2, percent: 100});

  const now = Date.parse('2026-01-05T12:00:00.000Z');
  assert.equal(goalReason(sampleGoal({
    status: 'queued',
    queued: {code: 'same-files', message: '같은 파일을 고치고 있습니다.', goal: 'goal:g0', task: 'task:t0', files: ['a.ts']},
  }), '대기', 'ko', now), '같은 파일을 고치고 있습니다.');
  assert.match(goalReason(sampleGoal({
    status: 'waiting',
    reason: '한도 대기 중',
    limit: {resetsAt: now + 3600_000},
  }), '기다리는 중', 'ko', now) ?? '', /한도 대기 중/);
  assert.equal(goalReason(sampleGoal({
    status: 'unchecked',
    reason: '끝남, 검사 안 함',
    tasks: [sampleTask({status: 'unchecked', container: false, reason: '검사 명령이 없습니다.'})],
  }), '끝남, 검사 안 함', 'ko', now), '검사 명령이 없습니다.');
  assert.equal(goalReason(sampleGoal({
    status: 'unchecked',
    reason: '끝남, 검사 안 함',
    tasks: [sampleTask({status: 'unchecked', container: false, reason: '검사 명령이 없습니다.'})],
  }), 'Finished, not checked', 'en', now), '검사 명령이 없습니다.');
  assert.equal(goalReason(sampleGoal({status: 'done', summary: '완료'}), '완료', 'ko', now), null);
  // Waiting reasons from the server are shown as they are, including local-model turns during a running goal.
  assert.equal(goalReason(sampleGoal({
    status: 'running',
    tasks: [sampleTask({status: 'running', container: false, reason: '다른 로컬 모델 작업이 끝나기를 기다립니다.'})],
  }), '진행 중', 'ko', now), '다른 로컬 모델 작업이 끝나기를 기다립니다.');
  assert.equal(goalReason(sampleGoal({
    status: 'waiting',
    reason: '다른 로컬 모델 작업이 끝나기를 기다립니다.',
  }), 'Waiting', 'en', now), '다른 로컬 모델 작업이 끝나기를 기다립니다.');
});

test('display helpers format folder, model, limits summary and roi totals', () => {
  assert.equal(folderLabel('C:/fake/shop'), 'shop');
  assert.equal(folderLabel('C:\\work\\online-store\\'), 'online-store');
  assert.equal(folderLabel('/'), '/');

  const org = sampleOrg();
  assert.equal(topModelLabel(org, {
    available: true, file: 'app-data', policy: {version: 1}, catalog: [
      {provider: 'claude', modelId: 'claude-opus-5-5', label: 'Opus 5.5 · claude-opus-5-5', efforts: null, source: ''},
    ], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], workTypes: ['unknown'], defaultByWorkType: {} as never,
    next: {claude: {model: 'claude-opus-5-5'} as never, codex: {model: 'gpt-6.1-sol'} as never, antigravity: {model: 'cli'} as never, header: {} as never},
  }, 'CLI 기본 모델'), 'Opus 5.5');
  assert.equal(topModelLabel(null, undefined, 'CLI 기본 모델'), null);
  // The top coordinator's own model wins over the app-wide one.
  const chosen = structuredClone(org);
  chosen.tenants[0]!.topCoordinator.model = 'claude-fable-5-2';
  assert.equal(topModelLabel(chosen, {policy: {version: 1, agents: {claude: {model: 'claude-haiku-5-5'}}}, next: {claude: {model: 'claude-haiku-5-5'}},
    catalog: [{provider: 'claude', modelId: 'claude-fable-5-2', label: 'Fable 5.2 · claude-fable-5-2', efforts: null, source: ''}]} as never, '기본'), 'Fable 5.2');

  const labels = {
    none: '미설정', usageOnly: '사용량만 기록', perTaskUsd: (v: string) => `작업당 ${v}`,
    perTaskTokens: (v: string) => `작업당 ${v} 토큰`, teamsRunning: (n: number) => `동시 팀 ${n}개`, perTeam: '팀별 설정',
  };
  assert.equal(limitSummary(org, labels), '팀별 설정');
  const hostOnly: AppOrg = {version: 1, tenants: [{...org.tenants[0]!, teams: [org.tenants[0]!.teams[1]!]}]};
  assert.equal(limitSummary(hostOnly, labels), '동시 팀 4개');
  assert.equal(limitSummary(null, labels), '미설정');

  const roi: Roi = {
    samples: 2, success: {samples: 2, rate: 1}, firstPass: {samples: 2, rate: 1},
    costCoverage: {complete: 1, partial: 1, unknown: 0, minimumUsd: 1.5}, costPerSuccess: 0.75,
    seconds: '기록 부족', usd: '기록 부족', costLabel: '', breakEvenMinutes: null,
    difficulty: {low: {} as never, medium: {} as never, high: {} as never},
    partial: false, coordinator: {calls: 1, usd: 0.25, unknown: 0}, skipped: 0,
  };
  assert.deepEqual(roiTotal(roi), {usd: 1.75, partial: true});
});

async function fake(t: TestContext, scenario: Scenario) {
  const server = await startFakeApi({scenario, replyMs: 5});
  t.after(() => server.close());
  return {api: createClient({base: server.url, headers: {origin: server.url}})};
}

test('org conflict leaves edited fields ready to merge onto reloaded org', async t => {
  const {api} = await fake(t, 'working');
  const first = await api.call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}});
  assert.ok(first.org);
  const initial = readLimitDraft(first.org);

  // Someone else updates the preset concurrently
  const other = applyApprovalPreset(first.org, 'strict');
  await api.call('PUT /api/projects/:id/org', {params: {id: FAKE_PROJECT}, request: {org: other, revision: first.revision}});

  // Our stale save fails with ORG_CONFLICT
  const edited = {teamsRunning: initial.teamsRunning, teams: {'team:web': {usdPerTask: '12', tokensPerTask: ''}}};
  const attempt = applyLimitDraft(first.org, initial, edited);
  assert.equal(attempt.ok, true);
  if (!attempt.ok) return;
  const conflict = await api.call('PUT /api/projects/:id/org', {
    params: {id: FAKE_PROJECT}, request: {org: attempt.org, revision: first.revision},
  }).then(() => assert.fail(), (e: unknown) => e as ApiFailure);
  assert.equal(conflict.code, 'ORG_CONFLICT');

  // Reloading and re-applying only our edit keeps both changes
  const reloaded = await api.call('GET /api/projects/:id/org', {params: {id: FAKE_PROJECT}});
  const retry = applyLimitDraft(reloaded.org!, initial, edited);
  assert.equal(retry.ok, true);
  if (!retry.ok) return;
  const saved = await api.call('PUT /api/projects/:id/org', {
    params: {id: FAKE_PROJECT}, request: {org: retry.org, revision: reloaded.revision},
  });
  assert.equal(saved.org.tenants[0]!.preset, 'strict');
  assert.equal(saved.org.tenants[0]!.teams[0]!.limits!.usdPerTask, 12);
});
