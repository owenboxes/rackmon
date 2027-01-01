import test from 'node:test';
import assert from 'node:assert/strict';
import {checkPlan, type Plan, type PlanTask} from '../backend/plan.js';
import {effectiveLimits, type Org} from '../shared/org.mjs';

function makeOrg(teamsRunning: number | null = 2): Org {
  return {
    version: 1,
    tenants: [
      {
        id: 'tenant:main',
        name: '메인',
        preset: 'balanced',
        topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'},
        limits: {teamsRunning},
        teams: [
          {
            id: 'team:web',
            name: '웹',
            owns: ['src/web/'],
            coordinator: {id: 'role:web-lead', kind: 'team-coordinator', agent: 'codex'},
            members: [
              {id: 'role:web-1', kind: 'worker', agent: 'claude'},
              {id: 'role:web-2', kind: 'worker', agent: 'claude'},
              {id: 'role:web-3', kind: 'worker', agent: 'claude'},
              {id: 'role:web-adv', kind: 'advisor', agent: 'claude'},
            ],
            limits: {agents: 2},
          },
          {
            id: 'team:api',
            name: 'API',
            owns: ['src/api/'],
            coordinator: {id: 'role:api-lead', kind: 'team-coordinator', agent: 'codex'},
            members: [
              {id: 'role:api-1', kind: 'worker', agent: 'claude'},
              {id: 'role:api-2', kind: 'worker', agent: 'claude'},
              {id: 'role:api-3', kind: 'worker', agent: 'claude'},
              {id: 'role:api-4', kind: 'worker', agent: 'claude'},
              {id: 'role:api-5', kind: 'worker', agent: 'claude'},
            ],
            limits: {agents: null},
          },
          {
            id: 'team:docs',
            name: '문서',
            owns: ['docs/'],
            coordinator: {id: 'role:docs-lead', kind: 'team-coordinator', agent: 'codex'},
            members: [
              {id: 'role:docs-1', kind: 'worker', agent: 'claude'},
              {id: 'role:docs-2', kind: 'worker', agent: 'claude'},
              {id: 'role:docs-3', kind: 'worker', agent: 'claude'},
              {id: 'role:docs-4', kind: 'worker', agent: 'claude'},
              {id: 'role:docs-5', kind: 'worker', agent: 'claude'},
            ],
          },
          {
            id: 'team:ops',
            name: '운영',
            owns: ['ops/'],
            coordinator: {id: 'role:ops-lead', kind: 'team-coordinator', agent: 'codex'},
            members: [{id: 'role:ops-1', kind: 'worker', agent: 'claude'}],
            limits: {agents: 1},
          },
        ],
      },
      {
        id: 'tenant:other',
        name: '다른 테넌트',
        preset: 'balanced',
        topCoordinator: {id: 'role:other-top', kind: 'top', agent: 'claude'},
        teams: [
          {
            id: 'team:other',
            name: '외부팀',
            owns: ['other/'],
            coordinator: {id: 'role:other-lead', kind: 'team-coordinator', agent: 'codex'},
            members: [{id: 'role:other-1', kind: 'worker', agent: 'claude'}],
          },
        ],
      },
    ],
  };
}

function makeTask(over: Partial<PlanTask> = {}): PlanTask {
  return {
    id: 'task:web-1',
    team: 'team:web',
    title: '웹 페이지 구현',
    risk: 'low',
    difficulty: 'mid',
    owns: ['src/web/app.ts'],
    after: [],
    agents: [
      {role: 'role:web-lead', prompt: '작업을 조율하세요.'},
      {role: 'role:web-1', prompt: '화면을 구현하세요.'},
    ],
    ...over,
  };
}

function makePlan(tasks: PlanTask[] = [makeTask()], summary = '목표 분할 계획'): Plan {
  return {summary, tasks};
}

function expectOk(res: ReturnType<typeof checkPlan>): {plan: Plan; waves: string[][]} {
  assert.equal(res.ok, true);
  if (!res.ok) assert.fail('expected ok result');
  return {plan: res.plan, waves: res.waves};
}

function expectFail(res: ReturnType<typeof checkPlan>): {path: string; message: string}[] {
  assert.equal(res.ok, false);
  if (res.ok) assert.fail('expected error result');
  assert.ok(res.errors.length > 0);
  return res.errors;
}

test('accepts a valid plan and refuses an empty task list', () => {
  const org = makeOrg();
  const res = expectOk(checkPlan(org, 'tenant:main', makePlan()));
  assert.equal(res.plan.tasks.length, 1);
  assert.deepEqual(res.waves, [['task:web-1']]);

  const empty = expectFail(checkPlan(org, 'tenant:main', makePlan([])));
  assert.ok(empty.some(e => e.path === 'tasks'));
});

test('rule 1: rejects bad shapes, unknown fields, empty strings, length caps, collects all errors without leaking values or throwing', () => {
  const org = makeOrg();
  for (const bad of [null, undefined, 42, 'text', true, [], new Date()]) {
    expectFail(checkPlan(org, 'tenant:main', bad));
  }
  const hostile = Object.defineProperty({}, 'summary', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  expectFail(checkPlan(org, 'tenant:main', hostile));

  const secret = 'UNTRUSTED_MARKER_999';
  const badPlan = {
    summary: '   ',
    [secret]: 1,
    tasks: [
      {
        ...makeTask({
          id: secret,
          team: secret,
          title: '가'.repeat(201),
          risk: secret as 'low',
          difficulty: 'huge' as 'high',
          owns: [`/${secret}`],
          after: [secret],
          agents: [
            {role: 'role:web-lead', prompt: '나'.repeat(20001), [secret]: true} as unknown as {
              role: string;
              prompt: string;
            },
          ],
        }),
        extraField: secret,
      },
    ],
  };
  const errors = expectFail(checkPlan(org, 'tenant:main', badPlan));
  const paths = new Set(errors.map(e => e.path));
  assert.ok(paths.has(secret));
  assert.ok(paths.has('summary'));
  assert.ok(paths.has('tasks.0.extraField'));
  assert.ok(paths.has('tasks.0.id'));
  assert.ok(paths.has('tasks.0.team'));
  assert.ok(paths.has('tasks.0.title'));
  assert.ok(paths.has('tasks.0.risk'));
  assert.ok(paths.has('tasks.0.difficulty'));
  assert.ok(paths.has('tasks.0.owns.0'));
  assert.ok(paths.has('tasks.0.after.0'));
  assert.ok(paths.has('tasks.0.agents.0.prompt'));
  assert.ok(paths.has(`tasks.0.agents.0.${secret}`));
  for (const e of errors) {
    assert.ok(!e.message.includes(secret), `message leaked untrusted value: ${e.message}`);
    assert.match(e.message, /[가-힣]/);
  }

  // Exact boundary lengths pass (title 200, prompt 20000, 20 tasks).
  const ok20 = Array.from({length: 20}, (_, i) =>
    makeTask({
      id: `task:t-${i}`,
      title: 'a'.repeat(200),
      owns: [`src/web/f-${i}.ts`],
      agents: [{role: 'role:web-lead', prompt: 'b'.repeat(20000)}],
    }),
  );
  expectOk(checkPlan(org, 'tenant:main', makePlan(ok20)));

  // 21 tasks fail.
  const tooMany = [
    ...ok20,
    makeTask({id: 'task:t-20', owns: ['src/web/f-20.ts'], agents: [{role: 'role:web-lead', prompt: 'ok'}]}),
  ];
  const overErrors = expectFail(checkPlan(org, 'tenant:main', makePlan(tooMany)));
  assert.ok(overErrors.some(e => e.path === 'tasks'));
});

test('rule 2: validates task id format, uniqueness, and tenant team membership', () => {
  const org = makeOrg();
  const maxId = `task:a${'0'.repeat(40)}`;
  expectOk(checkPlan(org, 'tenant:main', makePlan([makeTask({id: maxId})])));

  for (const badId of ['task:', 'task:-a', 'task:Upper', 'task:a_b', 'job:a', `task:a${'0'.repeat(41)}`]) {
    const errs = expectFail(checkPlan(org, 'tenant:main', makePlan([makeTask({id: badId})])));
    assert.ok(errs.some(e => e.path === 'tasks.0.id'));
  }

  const dup = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([makeTask({id: 'task:same', owns: ['src/web/a.ts']}), makeTask({id: 'task:same', owns: ['src/web/b.ts']})]),
    ),
  );
  assert.ok(dup.some(e => e.path === 'tasks.1.id'));

  const wrongTenantTeam = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({
          team: 'team:other',
          owns: ['other/a.ts'],
          agents: [{role: 'role:other-lead', prompt: 'ok'}],
        }),
      ]),
    ),
  );
  assert.ok(wrongTenantTeam.some(e => e.path === 'tasks.0.team'));

  const missingTenant = expectFail(checkPlan(org, 'tenant:missing', makePlan([])));
  assert.ok(missingTenant.some(e => e.path === ''));
});

test('rule 3: enforces agent count, uniqueness, coordinator first, team members, no advisor, and effectiveLimits', () => {
  const org = makeOrg();

  // 0 agents
  assert.ok(expectFail(checkPlan(org, 'tenant:main', makePlan([makeTask({agents: []})]))).some(e => e.path === 'tasks.0.agents'));

  // First must be coordinator
  const noCoord = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([makeTask({agents: [{role: 'role:web-1', prompt: 'a'}, {role: 'role:web-lead', prompt: 'b'}]})]),
    ),
  );
  assert.ok(noCoord.some(e => e.path === 'tasks.0.agents.0.role'));

  // Duplicate role
  const dupRole = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({
          agents: [
            {role: 'role:web-lead', prompt: 'a'},
            {role: 'role:web-1', prompt: 'b'},
            {role: 'role:web-1', prompt: 'c'},
          ],
        }),
      ]),
    ),
  );
  assert.ok(dupRole.some(e => e.path === 'tasks.0.agents.2.role'));

  // Non-member role
  const foreignRole = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({
          agents: [
            {role: 'role:web-lead', prompt: 'a'},
            {role: 'role:api-1', prompt: 'b'},
          ],
        }),
      ]),
    ),
  );
  assert.ok(foreignRole.some(e => e.path === 'tasks.0.agents.1.role'));

  // Advisor refused
  const advisor = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({
          agents: [
            {role: 'role:web-lead', prompt: 'a'},
            {role: 'role:web-adv', prompt: 'b'},
          ],
        }),
      ]),
    ),
  );
  assert.ok(advisor.some(e => e.path === 'tasks.0.agents.1.role'));

  // Team limit (web.limits.agents = 2 => coordinator + 2 ok, +3 fails)
  expectOk(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({
          agents: [
            {role: 'role:web-lead', prompt: 'a'},
            {role: 'role:web-1', prompt: 'b'},
            {role: 'role:web-2', prompt: 'c'},
          ],
        }),
      ]),
    ),
  );
  const overTeamLimit = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({
          agents: [
            {role: 'role:web-lead', prompt: 'a'},
            {role: 'role:web-1', prompt: 'b'},
            {role: 'role:web-2', prompt: 'c'},
            {role: 'role:web-3', prompt: 'd'},
          ],
        }),
      ]),
    ),
  );
  assert.ok(overTeamLimit.some(e => e.path === 'tasks.0.agents'));

  // Unlimited team (api.limits.agents = null): 5 total ok, 6 total fails
  const apiAgents5 = [
    {role: 'role:api-lead', prompt: 'a'},
    {role: 'role:api-1', prompt: 'b'},
    {role: 'role:api-2', prompt: 'c'},
    {role: 'role:api-3', prompt: 'd'},
    {role: 'role:api-4', prompt: 'e'},
  ];
  expectOk(checkPlan(org, 'tenant:main', makePlan([makeTask({team: 'team:api', owns: ['src/api/a.ts'], agents: apiAgents5})])));
  const apiOver5 = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({
          team: 'team:api',
          owns: ['src/api/a.ts'],
          agents: [...apiAgents5, {role: 'role:api-5', prompt: 'f'}],
        }),
      ]),
    ),
  );
  assert.ok(apiOver5.some(e => e.path === 'tasks.0.agents'));

  // Preset default via effectiveLimits (team:docs has no explicit limits)
  const defaultSubLimit = effectiveLimits(org, 'team:docs').agents.value;
  if (defaultSubLimit !== null && defaultSubLimit < 4) {
    const atLimit = [
      {role: 'role:docs-lead', prompt: 'a'},
      ...Array.from({length: defaultSubLimit}, (_, i) => ({role: `role:docs-${i + 1}`, prompt: 'w'})),
    ];
    expectOk(checkPlan(org, 'tenant:main', makePlan([makeTask({team: 'team:docs', owns: ['docs/a.md'], agents: atLimit})])));
    const aboveLimit = [...atLimit, {role: `role:docs-${defaultSubLimit + 1}`, prompt: 'w'}];
    expectFail(checkPlan(org, 'tenant:main', makePlan([makeTask({team: 'team:docs', owns: ['docs/a.md'], agents: aboveLimit})])));
  }
});

test('rule 4: validates owns count, path safety, whole-segment and case-insensitive team ownership', () => {
  const org = makeOrg();

  // Count boundaries: 0 fails, 50 passes, 51 fails
  expectFail(checkPlan(org, 'tenant:main', makePlan([makeTask({owns: []})])));
  const owns50 = Array.from({length: 50}, (_, i) => `src/web/f-${i}.ts`);
  expectOk(checkPlan(org, 'tenant:main', makePlan([makeTask({owns: owns50})])));
  expectFail(checkPlan(org, 'tenant:main', makePlan([makeTask({owns: [...owns50, 'src/web/f-50.ts']})])));

  // Equal, trailing slash, nested, and case-insensitive paths pass
  expectOk(checkPlan(org, 'tenant:main', makePlan([makeTask({owns: ['src/web', 'src/web/', 'SRC/Web/Sub/App.ts']})])));

  // Bad paths and out-of-team paths fail
  const badPaths = [
    '..',
    '.',
    'src/web/../api/a.ts',
    'src/web/./a.ts',
    'src/web//a.ts',
    'src/web//',
    'src\\web\\a.ts',
    'C:/src/web/a.ts',
    'c:src/web/a.ts',
    '/src/web/a.ts',
    'src/web/a\nb.ts',
    'src/web/a\x00b.ts',
    'src/web/*',
    'src/web/?.ts',
    'src/web/[a].ts',
    'src/web/{a,b}.ts',
    'src/web2/a.ts',
    'src',
    'src/api/a.ts',
  ];
  for (const p of badPaths) {
    const errs = expectFail(checkPlan(org, 'tenant:main', makePlan([makeTask({owns: [p]})])));
    assert.ok(errs.some(e => e.path === 'tasks.0.owns.0'), `expected error for path ${JSON.stringify(p)}`);
  }
});

test('rule 5: rejects missing deps, self-dependency, and cycles; allows diamond DAG', () => {
  const org = makeOrg();

  const missing = expectFail(checkPlan(org, 'tenant:main', makePlan([makeTask({after: ['task:nope']})])));
  assert.ok(missing.some(e => e.path === 'tasks.0.after.0'));

  const selfDep = expectFail(checkPlan(org, 'tenant:main', makePlan([makeTask({id: 'task:a', after: ['task:a']})])));
  assert.ok(selfDep.some(e => e.path === 'tasks.0.after.0'));

  const cycle = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({id: 'task:a', owns: ['src/web/a.ts'], after: ['task:c']}),
        makeTask({id: 'task:b', owns: ['src/web/b.ts'], after: ['task:a']}),
        makeTask({id: 'task:c', owns: ['src/web/c.ts'], after: ['task:b']}),
      ]),
    ),
  );
  assert.ok(cycle.some(e => e.path.endsWith('.after')));

  // Diamond DAG is valid
  expectOk(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({id: 'task:a', owns: ['src/web/a.ts'], after: []}),
        makeTask({id: 'task:b', owns: ['src/web/b.ts'], after: ['task:a']}),
        makeTask({
          id: 'task:c',
          team: 'team:api',
          owns: ['src/api/c.ts'],
          after: ['task:a'],
          agents: [{role: 'role:api-lead', prompt: 'ok'}],
        }),
        makeTask({id: 'task:d', owns: ['src/web/d.ts'], after: ['task:b', 'task:c']}),
      ]),
    ),
  );
});

test('rule 6: requires direct or indirect dependency for overlapping owns (case-insensitive)', () => {
  const org = makeOrg();

  // Same file (case-insensitive) without dependency fails
  const sameFail = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({id: 'task:a', owns: ['src/web/App.ts']}),
        makeTask({id: 'task:b', owns: ['src/web/app.ts']}),
      ]),
    ),
  );
  assert.ok(sameFail.some(e => e.path === 'tasks.1.owns'));

  // Parent/child without dependency fails
  const nestedFail = expectFail(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({id: 'task:a', owns: ['src/web/sub']}),
        makeTask({id: 'task:b', owns: ['src/web/sub/page.ts']}),
      ]),
    ),
  );
  assert.ok(nestedFail.some(e => e.path === 'tasks.1.owns'));

  // Direct dependency allows overlap
  expectOk(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({id: 'task:a', owns: ['src/web/sub']}),
        makeTask({id: 'task:b', owns: ['src/web/sub/page.ts'], after: ['task:a']}),
      ]),
    ),
  );

  // Indirect dependency (c -> b -> a) allows overlap between c and a
  expectOk(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({id: 'task:a', owns: ['src/web/shared']}),
        makeTask({
          id: 'task:b',
          team: 'team:api',
          owns: ['src/api/x.ts'],
          after: ['task:a'],
          agents: [{role: 'role:api-lead', prompt: 'ok'}],
        }),
        makeTask({id: 'task:c', owns: ['src/web/SHARED/util.ts'], after: ['task:b']}),
      ]),
    ),
  );

  // Sibling prefix (not whole path part) is not an overlap
  expectOk(
    checkPlan(
      org,
      'tenant:main',
      makePlan([
        makeTask({id: 'task:a', owns: ['src/web/app']}),
        makeTask({id: 'task:b', owns: ['src/web/app2']}),
      ]),
    ),
  );
});

test('rule 7: groups waves by dependencies, one team per wave, teamsRunning cap, plan order, and cascades moved tasks', () => {
  const apiTask = (id: string, owns: string, after: string[] = []) =>
    makeTask({id, team: 'team:api', owns: [owns], after, agents: [{role: 'role:api-lead', prompt: 'ok'}]});
  const docsTask = (id: string, owns: string, after: string[] = []) =>
    makeTask({id, team: 'team:docs', owns: [owns], after, agents: [{role: 'role:docs-lead', prompt: 'ok'}]});
  const opsTask = (id: string, owns: string, after: string[] = []) =>
    makeTask({id, team: 'team:ops', owns: [owns], after, agents: [{role: 'role:ops-lead', prompt: 'ok'}]});

  // Out-of-order dependency placement
  const depOrder = expectOk(
    checkPlan(
      makeOrg(null),
      'tenant:main',
      makePlan([apiTask('task:b', 'src/api/b.ts', ['task:a']), makeTask({id: 'task:a', owns: ['src/web/a.ts']})]),
    ),
  );
  assert.deepEqual(depOrder.waves, [['task:a'], ['task:b']]);

  // Same team moves to later wave and its dependent cascades too
  const sameTeam = expectOk(
    checkPlan(
      makeOrg(null),
      'tenant:main',
      makePlan([
        makeTask({id: 'task:w1', owns: ['src/web/1.ts']}),
        makeTask({id: 'task:w2', owns: ['src/web/2.ts']}),
        apiTask('task:a1', 'src/api/1.ts', ['task:w2']),
        docsTask('task:d1', 'docs/1.md'),
      ]),
    ),
  );
  assert.deepEqual(sameTeam.waves, [['task:w1', 'task:d1'], ['task:w2'], ['task:a1']]);

  // teamsRunning = 2 caps each wave, preserves plan order, and cascades dependents of moved tasks
  const capped = expectOk(
    checkPlan(
      makeOrg(2),
      'tenant:main',
      makePlan([
        makeTask({id: 'task:t1', owns: ['src/web/1.ts']}),
        apiTask('task:t2', 'src/api/1.ts'),
        docsTask('task:t3', 'docs/1.md'),
        opsTask('task:t4', 'ops/1.yml', ['task:t3']),
        makeTask({id: 'task:t5', owns: ['src/web/2.ts'], after: ['task:t1']}),
      ]),
    ),
  );
  assert.deepEqual(capped.waves, [['task:t1', 'task:t2'], ['task:t3', 'task:t5'], ['task:t4']]);

  // teamsRunning = null allows all distinct-team ready tasks in one wave in plan order
  const unlimited = expectOk(
    checkPlan(
      makeOrg(null),
      'tenant:main',
      makePlan([
        makeTask({id: 'task:1', owns: ['src/web/1.ts']}),
        apiTask('task:2', 'src/api/1.ts'),
        docsTask('task:3', 'docs/1.md'),
        opsTask('task:4', 'ops/1.yml'),
      ]),
    ),
  );
  assert.deepEqual(unlimited.waves, [['task:1', 'task:2', 'task:3', 'task:4']]);
});

test('coordinator-less team allows one or more worker members without a coordinator first and counts members only against limits', () => {
  const org = makeOrg(null);
  org.tenants[0].teams.push(
    {
      id: 'team:host',
      name: '호스트',
      owns: ['host/'],
      container: false,
      members: [
        {id: 'role:host-1', kind: 'worker', agent: 'claude'},
        {id: 'role:host-2', kind: 'worker', agent: 'codex'},
        {id: 'role:host-3', kind: 'worker', agent: 'claude'},
        {id: 'role:host-adv', kind: 'advisor', agent: 'antigravity'},
      ],
      limits: {agents: 2},
    },
    {
      id: 'team:host-open',
      name: '무제한호스트',
      owns: ['open/'],
      container: false,
      members: [
        {id: 'role:open-1', kind: 'worker', agent: 'claude'},
        {id: 'role:open-2', kind: 'worker', agent: 'codex'},
        {id: 'role:open-3', kind: 'worker', agent: 'claude'},
        {id: 'role:open-4', kind: 'worker', agent: 'codex'},
        {id: 'role:open-5', kind: 'worker', agent: 'claude'},
        {id: 'role:open-6', kind: 'worker', agent: 'codex'},
      ],
      limits: {agents: null},
    },
    {
      id: 'team:host-led',
      name: '코디호스트',
      owns: ['led/'],
      container: false,
      coordinator: {id: 'role:led-lead', kind: 'team-coordinator', agent: 'claude'},
      members: [
        {id: 'role:led-1', kind: 'worker', agent: 'claude'},
        {id: 'role:led-2', kind: 'worker', agent: 'codex'},
        {id: 'role:led-3', kind: 'worker', agent: 'claude'},
      ],
      limits: {agents: 2},
    },
  );

  // Byte-identical result for existing container fixture with explicit container: true
  const legacyOrg = makeOrg();
  const explicitOrg = structuredClone(legacyOrg);
  for (const team of explicitOrg.tenants[0].teams) team.container = true;
  assert.equal(
    JSON.stringify(checkPlan(legacyOrg, 'tenant:main', makePlan())),
    JSON.stringify(checkPlan(explicitOrg, 'tenant:main', makePlan())),
  );

  const hostTask = (agents: {role: string; prompt: string}[]) =>
    makeTask({id: 'task:host-1', team: 'team:host', owns: ['host/a.ts'], agents});

  // 1 member and 2 members (at limit = 2) succeed
  expectOk(checkPlan(org, 'tenant:main', makePlan([hostTask([{role: 'role:host-1', prompt: '작업'}])])));
  expectOk(checkPlan(org, 'tenant:main', makePlan([hostTask([
    {role: 'role:host-2', prompt: '둘째'},
    {role: 'role:host-1', prompt: '첫째'},
  ])])));

  // 3 members exceed limits.agents = 2 (no coordinator offset)
  const overMemberLimit = expectFail(checkPlan(org, 'tenant:main', makePlan([hostTask([
    {role: 'role:host-1', prompt: 'a'},
    {role: 'role:host-2', prompt: 'b'},
    {role: 'role:host-3', prompt: 'c'},
  ])])));
  assert.ok(overMemberLimit.some(e => e.path === 'tasks.0.agents'));

  // 0 agents rejected
  const emptyAgents = expectFail(checkPlan(org, 'tenant:main', makePlan([hostTask([])])));
  assert.ok(emptyAgents.some(e => e.path === 'tasks.0.agents'));

  // Advisor at index 0 or later is rejected
  const advisorFirst = expectFail(checkPlan(org, 'tenant:main', makePlan([hostTask([{role: 'role:host-adv', prompt: '조언'}])])));
  assert.ok(advisorFirst.some(e => e.path === 'tasks.0.agents.0.role'));
  const advisorSecond = expectFail(checkPlan(org, 'tenant:main', makePlan([hostTask([
    {role: 'role:host-1', prompt: '작업'},
    {role: 'role:host-adv', prompt: '조언'},
  ])])));
  assert.ok(advisorSecond.some(e => e.path === 'tasks.0.agents.1.role'));

  // Foreign role at index 0 is rejected
  const foreignFirst = expectFail(checkPlan(org, 'tenant:main', makePlan([hostTask([{role: 'role:web-lead', prompt: '외부'}])])));
  assert.ok(foreignFirst.some(e => e.path === 'tasks.0.agents.0.role'));

  // Duplicate member role is rejected
  const dupHost = expectFail(checkPlan(org, 'tenant:main', makePlan([hostTask([
    {role: 'role:host-1', prompt: 'a'},
    {role: 'role:host-1', prompt: 'b'},
  ])])));
  assert.ok(dupHost.some(e => e.path === 'tasks.0.agents.1.role'));

  // Released limit (agents: null) still enforces hard cap of 5
  const open5 = Array.from({length: 5}, (_, i) => ({role: `role:open-${i + 1}`, prompt: 'w'}));
  expectOk(checkPlan(org, 'tenant:main', makePlan([
    makeTask({id: 'task:open-1', team: 'team:host-open', owns: ['open/a.ts'], agents: open5}),
  ])));
  const open6 = expectFail(checkPlan(org, 'tenant:main', makePlan([
    makeTask({id: 'task:open-1', team: 'team:host-open', owns: ['open/a.ts'], agents: [...open5, {role: 'role:open-6', prompt: 'w'}]}),
  ])));
  assert.ok(open6.some(e => e.path === 'tasks.0.agents'));

  // Host team WITH a coordinator keeps coordinator-first rule and member-only count (coordinator + 2 ok, +3 fails)
  const ledTask = (agents: {role: string; prompt: string}[]) =>
    makeTask({id: 'task:led-1', team: 'team:host-led', owns: ['led/a.ts'], agents});
  expectOk(checkPlan(org, 'tenant:main', makePlan([ledTask([
    {role: 'role:led-lead', prompt: '조율'},
    {role: 'role:led-1', prompt: 'a'},
    {role: 'role:led-2', prompt: 'b'},
  ])])));
  const ledNoCoord = expectFail(checkPlan(org, 'tenant:main', makePlan([ledTask([{role: 'role:led-1', prompt: 'a'}])])));
  assert.ok(ledNoCoord.some(e => e.path === 'tasks.0.agents.0.role'));
  const ledOver = expectFail(checkPlan(org, 'tenant:main', makePlan([ledTask([
    {role: 'role:led-lead', prompt: '조율'},
    {role: 'role:led-1', prompt: 'a'},
    {role: 'role:led-2', prompt: 'b'},
    {role: 'role:led-3', prompt: 'c'},
  ])])));
  assert.ok(ledOver.some(e => e.path === 'tasks.0.agents'));

  // Mixed plan with container team and coordinator-less host team runs in one wave
  const mixed = expectOk(checkPlan(org, 'tenant:main', makePlan([
    makeTask({id: 'task:web-1', owns: ['src/web/a.ts']}),
    hostTask([{role: 'role:host-1', prompt: '호스트 작업'}]),
  ])));
  assert.deepEqual(mixed.waves, [['task:web-1', 'task:host-1']]);
});

test('a Korean folder written composed or decomposed is one folder in a plan', () => {
  const composed = 'src/web/한글'.normalize('NFC'), decomposed = composed.normalize('NFD');
  assert.notEqual(composed, decomposed);
  for (const [first, second] of [[composed, decomposed], [decomposed, composed]]) {
    const org = makeOrg();
    org.tenants[0].teams[0].owns = [first];
    expectOk(checkPlan(org, 'tenant:main', makePlan([makeTask({owns: [second + '/a.ts']})])));
    const errors = expectFail(checkPlan(org, 'tenant:main', makePlan([
      makeTask({id: 'task:one', owns: [first]}), makeTask({id: 'task:two', owns: [second + '/a.ts']})])));
    assert.ok(errors.some(e => e.path === 'tasks.1.owns' && e.message.includes('겹칩니다')));
  }
});
