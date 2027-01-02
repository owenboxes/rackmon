import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import fc from 'fast-check';
import {AGENTS} from '../shared/model-settings.mjs';
import {allowed, effectiveLimits, RELATIONS, relationsOf, requiredApprover, validateOrg,
  type Org, type Change} from '../shared/org.mjs';

const example = (): Org => JSON.parse(readFileSync('config/org.example.json', 'utf8'));

test('tenant patch is validated at the patch path and leaves relations unchanged', () => {
  const org = example(), triples = relationsOf(org);
  org.tenants[0].patch = {version: 1, modules: [], cables: []};
  assert.deepEqual(validateOrg(org), {ok: true, errors: [], warnings: []});
  assert.deepEqual(relationsOf(org), triples);
  org.tenants[0].patch.cables.push({from: 'goal', to: 'team:missing'});
  assert.ok(validateOrg(org).errors.some(e => e.path === 'tenants.0.patch.cables.0.to'));
  (org.tenants[0] as any).patch = null;
  assert.ok(validateOrg(org).errors.some(e => e.path === 'tenants.0.patch'));
});
function fixture() {
  const org = example();
  org.tenants[0].teams.push({
    id: 'team:api', name: 'API', owns: ['src/web-api'],
    coordinator: {id: 'role:api', kind: 'team-coordinator', agent: 'claude'}, members: [],
  });
  return org;
}

test('example and relation triples', () => {
  const org = example();
  assert.deepEqual(validateOrg(org), {ok: true, errors: [], warnings: []});
  assert.deepEqual(RELATIONS, ['hasTeam', 'topCoordinator', 'coordinator', 'hasMember', 'owns',
    'performedBy', 'basedOn', 'learnedFrom', 'supersedes', 'partOf', 'dependsOn']);
  assert.deepEqual(relationsOf(org), [
    ['tenant:demo', 'topCoordinator', 'role:demo-top'],
    ['tenant:demo', 'hasTeam', 'team:web'],
    ['team:web', 'coordinator', 'role:web-lead'],
    ['team:web', 'hasMember', 'role:web-dev'],
    ['team:web', 'owns', 'src/web/'],
  ]);
});

test('allowed covers all agents and roles', () => {
  for (const kind of ['top', 'advisor', 'team-coordinator', 'worker']) {
    for (const agent of AGENTS) {
      const result = allowed(kind, agent);
      const pc = kind === 'top' || kind === 'advisor';
      const acp=agent==='opencode'||agent==='copilot';
      assert.equal(result.ok, acp?kind==='worker':agent !== (pc ? 'codex' : 'antigravity'));
      if (!result.ok && pc) assert.match(result.reason, acp?/컨테이너/:/검증/);
    }
  }
  assert.equal(allowed('constructor', 'claude').ok, false);
  assert.equal(allowed('worker', 'other').ok, false);
});

const human = ['irreversibleDelete', 'externalSend', 'changePermissions',
  'changeLimits', 'releaseLimits', 'direction'] as const;
const topKeys = ['high', 'unowned', 'newRule', 'deleteTests', 'deploy'] as const;
const t = 'tenants.0', a = t + '.teams.0', m = a + '.members.0';
const faults: [string, unknown][] = [
  ['version', 2], ['accounts', null], ['accounts.0', 3], ['accounts.1.id', 'account:codex-1'],
  ['accounts.0.label', ''], ['accounts.0.id', 1], ['accounts.0.id', 'account:bad name'],
  ['accounts.0.agent', 'x'], ['accounts.0.label', '별명 ' + ['a', 'example.invalid'].join('@')],
  ['accounts.0.email', ''], ['accounts.0.login', true], ['accounts.0.id', 'role:x'],
  ['tenants', {}], [t, []], [t+'.id', 'tenant:'], [t+'.name', ' '], [t+'.preset', 'other'],
  [t+'.topCoordinator', undefined], [t+'.topCoordinator.kind', 'worker'], [t+'.topCoordinator.agent', 'codex'],
  [t+'.teams', 3], [a, null], [a+'.id', 'team:bad:id'], [a+'.name', 1],
  [a+'.coordinator', undefined], [a+'.coordinator.kind', 'worker'], [a+'.coordinator.agent', 'antigravity'],
  [a+'.coordinator.fallback', ['antigravity']], [a+'.members', false], [m, null],
  [m+'.kind', 'other'], [m+'.kind', 'top'], [m+'.id', 'role:demo-top'], [m+'.agent', 'antigravity'],
  [m+'.agent', 'unknown'], [m+'.fallback', 'codex'], [m+'.fallback', ['claude']], [m+'.fallback', ['codex','codex']],
  [m+'.fallback', ['antigravity']], [t+'.topCoordinator.fallback', ['codex']],
  [t+'.accountSwitch.antigravity', false], [t+'.accountSwitch.claude', true],
  [t+'.accountSwitch.codex', 1], [t+'.accountSwitch', []],
  [a+'.owns', null], ...['', '.', '/a', 'C:\\a', '\\\\server\\a', 'a/../b', '..', 1].map(
    (v): [string, unknown] => [a+'.owns.0', v]),
  [t+'.teams.1.owns.0', 'SRC\\Web\\file'], [t+'.teams.1.owns.0', 'src'], [t+'.teams.1.owns.0', './src/web'],
  [t+'.limits.teamsRunning', 0], [t+'.limits.agents', 1], [a+'.limits.teamsRunning', 2],
  [a+'.limits.fiveHours', 1], [a+'.limits.weekly', 2], [a+'.limits.agents', 1.1],
  [a+'.limits.tokensPerTask', '1'], [a+'.limits.rework', -1], [a+'.limits.usdPerTask', Infinity],
  [a+'.limits.usdPerTask', 0], [a+'.limits', false], [a+'.approvals', null],
  [a+'.approvals.ownLow', 'other'], [a+'.approvals.unknown', 'human'],
  ...human.map((key): [string, unknown] => [a+'.approvals.'+key, 'top']),
  ...topKeys.map((key): [string, unknown] => [a+'.approvals.'+key, 'team']),
  [a+'.approvals.installHook', 'peer'],
  ...['', 'accounts.0.', t+'.', a+'.', m+'.', a+'.limits.', a+'.approvals.', t+'.accountSwitch.']
    .map((prefix): [string, unknown] => [prefix+'__proto__', true]),
];

test('each single fault is rejected at its own location with a Korean reason', () => {
  assert.equal(validateOrg(fixture()).ok, true);
  for (const [path, value] of faults) {
    const org = fixture();
    const keys = path.split('.');
    const key = keys.pop()!;
    const parent = keys.reduce<any>((obj, k) => obj[k], org);
    if (value === undefined) delete parent[key];
    else Object.defineProperty(parent, key, {value, enumerable: true});
    const result = validateOrg(org);
    assert.equal(result.ok, false, path);
    assert.equal(result.errors.length, 1, path);
    const expected = Array.isArray(value) && path.endsWith('.fallback') ? path+'.'+(value.length-1) : path;
    assert.equal(result.errors[0].path, expected);
    assert.match(result.errors[0].message, /[가-힣]/);
  }
});

test('collects independent errors and never throws for JSON', () => {
  assert.equal(validateOrg(null).ok, false);
  assert.equal(validateOrg({version: 0, tenants: null, extra: 0}).errors.length, 3);
  fc.assert(fc.property(fc.jsonValue(), value => {
    for (const input of [value, {version: 1, tenants: [value], accounts: [value]},
      {version: 1, tenants: [{teams: [{members: [value], owns: [value], coordinator: value}]}]},
      {version: 1, tenants: [{teams: [{container: value, members: [value], owns: [value]}]}]}]) {
      const result = validateOrg(input);
      assert.equal(result.ok, !result.errors.length);
    }
  }));
});

test('ownership is tenant-local while identifiers are global', () => {
  const org = fixture();
  const other = structuredClone(org.tenants[0]);
  other.id = 'tenant:two';
  other.topCoordinator.id = 'role:two';
  other.teams = [{...other.teams[1], id: 'team:two',
    coordinator: {...other.teams[1].coordinator!, id: 'role:two-lead'}}];
  org.tenants.push(other);
  assert.equal(validateOrg(org).ok, true);
  other.id = org.tenants[0].id;
  other.teams[0].id = 'team:web';
  assert.deepEqual(validateOrg(org).errors.map(e => e.path), ['tenants.1.id', 'tenants.1.teams.0.id']);
});

test('account switch requires two matching accounts and warns about terms', () => {
  const org = example();
  org.tenants[0].accountSwitch = {codex: true};
  org.tenants[0].teams[0].container=false;
  org.tenants[0].teams[0].members.push({kind: 'advisor', id: 'role:a', agent: 'antigravity', fallback: ['claude']});
  const result = validateOrg(org);
  assert.equal(result.ok, true);
  assert.match(result.warnings[0].message, /약관.*계정 제한/);
  org.accounts!.pop();
  assert.equal(validateOrg(org).ok, false);
});

test('effective limits distinguish set, released, undecided and default', () => {
  const org = fixture();
  const limits = effectiveLimits(org, 'team:web');
  assert.deepEqual(limits.usdPerTask, {state: 'released', value: null});
  assert.deepEqual(limits.teamsRunning, {state: 'set', value: 2});
  org.tenants[0].teams[0].limits = {usdPerTask: 0.01};
  delete org.tenants[0].limits;
  assert.equal(validateOrg(org).ok, true);
  const absent = {state: 'undecided', value: null};
  assert.deepEqual(effectiveLimits(org, 'team:api'), {
    teamsRunning: {state: 'default', value: 2}, agents: {state: 'default', value: 4},
    tokensPerTask: absent, usdPerTask: absent,
    rework: {state: 'default', value: 2},
  });
  org.tenants[0].limits = {teamsRunning: null};
  org.tenants[0].teams[0].limits = {agents: null};
  const released = effectiveLimits(org, 'team:web');
  assert.deepEqual(released.teamsRunning, {state: 'released', value: null});
  assert.deepEqual(released.agents, {state: 'released', value: null});
});

const change: Change = {authorTeam: 'team:web', action: 'edit', risk: 'low', reversible: true, paths: ['SRC\\web\\a']};
const cross = {paths: [...change.paths, 'src/web-api/b']};
test('all 15 approval cells and all affected coordinators', () => {
  const org = fixture();
  const cases: Partial<Change>[] = [{}, {risk: 'mid'}, cross, {action: 'tenantWide'}, {risk: 'high'}];
  for (const preset of ['strict', 'balanced', 'autonomous'] as const) {
    org.tenants[0].preset = preset;
    const results = cases.map(c => requiredApprover(org, {...change, ...c}));
    assert.deepEqual(results.map(r => r.level), preset === 'strict'
      ? ['team','top','top','human','human'] : ['peer','team','team','top','top']);
    const special: Partial<Change>[] = [{risk: 'high'}, {paths: ['other/file']}, {action: 'newRule'},
      {action: 'deleteTests'}, {action: 'deploy'}];
    for (const c of special) assert.equal(requiredApprover(org, {...change, ...c}).level, preset === 'strict' ? 'human' : 'top');
    for (const action of human) assert.equal(requiredApprover(org, {...change, action}).level, 'human');
    if (preset !== 'strict') assert.deepEqual(results[2].teamIds, ['team:web','team:api']);
  }
});

test('scope comes from ownership and overrides respect human floors', () => {
  const org = fixture();
  const team = org.tenants[0].teams[0];
  team.approvals = {ownLow: 'top', ownMid: 'peer', crossTeam: 'human'};
  assert.equal(validateOrg(org).ok, true);
  const level = (c: Partial<Change>) => requiredApprover(org, {...change, ...c}).level;
  assert.equal(level({}), 'top');
  assert.equal(level({risk: 'mid'}), 'peer');
  assert.equal(level({paths: ['src/web-api/file']}), 'human');
  assert.equal(level({risk: 'high', paths: ['src/web/a', 'src/web-api/b']}), 'human');
  for (const action of human) assert.equal(level({action}), 'human');
  for (const paths of [['src/web/../a'], [], ['/abs'], ['src/web/a', 'C:/x'], [1 as unknown as string]]) {
    assert.equal(level({paths}), 'human');
  }
  for (const paths of [['src/web2'], ['src/web/a', 'unknown']]) assert.equal(level({paths}), 'top');
  assert.equal(level({authorTeam: 'team:missing'}), 'human');
  assert.equal(level({action: 'unknown' as Change['action']}), 'human');
  assert.equal(level({risk: 'unknown' as Change['risk']}), 'human');
  delete team.approvals;
  delete org.tenants[0].preset;
  assert.equal(level({}), 'peer');
  assert.equal(level({...cross, risk: 'mid'}), 'team');
  assert.equal(level({action: 'tenantWide', paths: []}), 'top');
  assert.equal(level({action: 'tenantWide', paths: ['unknown']}), 'top');
  assert.equal(level({...cross, reversible: false}), 'human');
});

test('every preset and scope requires explicit reversibility', () => {
  const org = fixture();
  for (const preset of ['balanced', 'strict', 'autonomous'] as const) {
    org.tenants[0].preset = preset;
    for (const scope of [{}, cross, {action: 'tenantWide' as const}]) {
      const {reversible, ...rest} = {...change, ...scope};
      for (const input of [rest, {...rest, reversible: false}, {...rest, reversible: 1}]) {
        assert.equal(requiredApprover(org, input as Change).level, 'human');
      }
    }
  }
});

for (const [key, level, floor] of [
  ['crossTeam', 'peer', 'team'], ['tenantWide', 'peer', 'top'], ['tenantWide', 'team', 'top'],
] as const) {
  test(`reject and clamp ${key} override of ${level}`, () => {
    const org = fixture();
    for (const team of org.tenants[0].teams) team.approvals = {[key]: level};
    const input = key === 'crossTeam' ? {...change, ...cross} : {...change, action: 'tenantWide' as const};
    assert.equal(requiredApprover(org, input).level, floor);
    assert.deepEqual(validateOrg(org).errors.map(e => e.path),
      [0, 1].map(i => `tenants.0.teams.${i}.approvals.${key}`));
  });
}

test('the strictest affected team decides, including preset defaults', () => {
  const org = fixture();
  const [author, other] = org.tenants[0].teams;
  author.approvals = {crossTeam: 'team'};
  other.approvals = {crossTeam: 'human', tenantWide: 'human'};
  assert.equal(validateOrg(org).ok, true);
  assert.equal(requiredApprover(org, {...change, ...cross}).level, 'human');
  assert.equal(requiredApprover(org, change).level, 'peer');
  assert.equal(requiredApprover(org, {...change, action: 'tenantWide', paths: []}).level, 'human');
  org.tenants[0].preset = 'strict';
  delete other.approvals;
  assert.equal(requiredApprover(org, {...change, ...cross}).level, 'top');
  other.approvals = {crossTeam: 'team'};
  assert.equal(requiredApprover(org, {...change, ...cross}).level, 'team');
});

test('reject Windows path segments ending in dots or spaces', () => {
  const org = fixture();
  for (const suffix of ['.', ' ', '. ']) {
    org.tenants[0].teams[1].owns = ['src/web' + suffix + '/'];
    assert.deepEqual(validateOrg(org).errors.map(e => e.path), ['tenants.0.teams.1.owns.0']);
    for (const path of ['src/web/file' + suffix, 'src/web/sub' + suffix + '\\file']) {
      assert.equal(requiredApprover(org, {...change, paths: [path]}).level, 'human');
    }
  }
});

test('a team file that already says human for the newly adjustable keys stays valid and stricter', () => {
  const org = fixture();
  const keys = Object.fromEntries(topKeys.map(key => [key, 'human' as const]));
  org.tenants[0].teams[0].approvals = keys;
  assert.equal(validateOrg(org).ok, true);
  const cases: Partial<Change>[] = [{risk: 'high'}, {paths: ['other']}, {action: 'newRule'},
    {action: 'deleteTests'}, {action: 'deploy'}];
  for (const c of cases) assert.equal(requiredApprover(org, {...change, ...c}).level, 'human');
  org.tenants[0].preset = 'strict';
  org.tenants[0].teams[0].approvals = {high: 'top'};
  assert.equal(validateOrg(org).ok, true);
  assert.equal(requiredApprover(org, {...change, risk: 'high'}).level, 'top');
});

test('installHook needs the own coordinator, the top beyond own files, and the user when strict', () => {
  const org = fixture();
  const hook: Change = {...change, action: 'installHook'};
  assert.deepEqual(requiredApprover(org, hook), {level: 'team', teamIds: ['team:web']});
  for (const paths of [['src/web/a', 'src/web-api/b'], ['src/web-api/b'], ['other']]) {
    assert.equal(requiredApprover(org, {...hook, paths}).level, 'top');
  }
  assert.equal(requiredApprover(org, {...hook, risk: 'high'}).level, 'top');
  assert.equal(requiredApprover(org, {...hook, reversible: false}).level, 'human');
  for (const level of ['top', 'human'] as const) {
    org.tenants[0].teams[0].approvals = {installHook: level};
    assert.equal(validateOrg(org).ok, true);
    assert.equal(requiredApprover(org, hook).level, level);
  }
  delete org.tenants[0].teams[0].approvals;
  org.tenants[0].preset = 'strict';
  assert.equal(requiredApprover(org, hook).level, 'human');
});

test('missing container matches container: true byte-for-byte on existing fixtures', () => {
  const legacy = example();
  const explicit = structuredClone(legacy);
  explicit.tenants[0].teams[0].container = true;
  assert.equal(JSON.stringify(validateOrg(legacy)), JSON.stringify(validateOrg(explicit)));
  assert.equal(JSON.stringify(relationsOf(legacy)), JSON.stringify(relationsOf(explicit)));
  assert.equal(JSON.stringify(effectiveLimits(legacy, 'team:web')), JSON.stringify(effectiveLimits(explicit, 'team:web')));
  for (const c of [change, {...change, risk: 'mid' as const}, {...change, action: 'installHook' as const}]) {
    assert.equal(JSON.stringify(requiredApprover(legacy, c)), JSON.stringify(requiredApprover(explicit, c)));
  }
});

test('container flag and optional coordinator rules and refusals', () => {
  const hostOrg = (teamPatch: Record<string, unknown> = {}): Org => {
    const org = example();
    org.tenants[0].teams.push({
      id: 'team:host', name: '호스트', owns: ['docs/'], container: false,
      members: [{id: 'role:host-dev', kind: 'worker', agent: 'claude'}],
      ...teamPatch,
    });
    return org;
  };

  // Valid host teams: without coordinator (claude or codex worker, optional antigravity advisor) and with coordinator.
  assert.deepEqual(validateOrg(hostOrg()), {ok: true, errors: [], warnings: []});
  assert.deepEqual(validateOrg(hostOrg({
    members: [{id: 'role:host-codex', kind: 'worker', agent: 'codex'}],
  })), {ok: true, errors: [], warnings: []});
  assert.deepEqual(validateOrg(hostOrg({
    members: [
      {id: 'role:host-dev', kind: 'worker', agent: 'claude'},
      {id: 'role:host-adv', kind: 'advisor', agent: 'antigravity'},
    ],
  })), {ok: true, errors: [], warnings: []});
  assert.deepEqual(validateOrg(hostOrg({
    coordinator: {id: 'role:host-lead', kind: 'team-coordinator', agent: 'codex'},
    members: [],
  })), {ok: true, errors: [], warnings: []});

  // Non-boolean container is rejected at its own path.
  for (const bad of [null, 0, 1, 'false', 'true', {}, []]) {
    const org = example();
    (org.tenants[0].teams[0] as unknown as Record<string, unknown>).container = bad;
    const res = validateOrg(org);
    assert.equal(res.ok, false, String(bad));
    assert.deepEqual(res.errors.map(e => e.path), ['tenants.0.teams.0.container']);
    assert.match(res.errors[0].message, /[가-힣]/);
  }

  // Container team (explicit true or omitted) requires coordinator.
  for (const container of [undefined, true]) {
    const org = example();
    if (container !== undefined) org.tenants[0].teams[0].container = container;
    delete org.tenants[0].teams[0].coordinator;
    const res = validateOrg(org);
    assert.equal(res.ok, false);
    assert.deepEqual(res.errors.map(e => e.path), ['tenants.0.teams.0.coordinator']);
    assert.match(res.errors[0].message, /[가-힣]/);
  }

  // Host team coordinator, when present, follows the same rules (no null, no antigravity, must be team-coordinator).
  for (const [coordinator, expectedPath] of [
    [null, 'tenants.0.teams.1.coordinator'],
    [{id: 'role:host-lead', kind: 'worker', agent: 'claude'}, 'tenants.0.teams.1.coordinator.kind'],
  ] as const) {
    const res = validateOrg(hostOrg({coordinator}));
    assert.equal(res.ok, false);
    assert.deepEqual(res.errors.map(e => e.path), [expectedPath]);
    assert.match(res.errors[0].message, /[가-힣]/);
  }

  // Host team without coordinator requires at least one claude or codex worker; advisors alone or empty fail.
  for (const members of [
    [],
    [{id: 'role:host-adv', kind: 'advisor', agent: 'antigravity'}],
    [{id: 'role:host-adv', kind: 'advisor', agent: 'claude'}],
  ]) {
    const res = validateOrg(hostOrg({members}));
    assert.equal(res.ok, false);
    assert.deepEqual(res.errors.map(e => e.path), ['tenants.0.teams.1.members']);
    assert.match(res.errors[0].message, /[가-힣]/);
  }
  const agyWorker = validateOrg(hostOrg({
    members: [{id: 'role:host-w', kind: 'worker', agent: 'antigravity'}],
  }));
  assert.equal(agyWorker.ok, true);
});

test('relationsOf omits coordinator triple only when a team has no coordinator', () => {
  const org = example();
  org.tenants[0].teams.push({
    id: 'team:host', name: '호스트', owns: ['docs/'], container: false,
    members: [
      {id: 'role:host-dev', kind: 'worker', agent: 'claude'},
      {id: 'role:host-adv', kind: 'advisor', agent: 'antigravity'},
    ],
  });
  assert.deepEqual(relationsOf(org), [
    ['tenant:demo', 'topCoordinator', 'role:demo-top'],
    ['tenant:demo', 'hasTeam', 'team:web'],
    ['team:web', 'coordinator', 'role:web-lead'],
    ['team:web', 'hasMember', 'role:web-dev'],
    ['team:web', 'owns', 'src/web/'],
    ['tenant:demo', 'hasTeam', 'team:host'],
    ['team:host', 'hasMember', 'role:host-dev'],
    ['team:host', 'hasMember', 'role:host-adv'],
    ['team:host', 'owns', 'docs/'],
  ]);
});

test('requiredApprover promotes team level to top whenever an affected team has no coordinator', () => {
  const org = example();
  org.tenants[0].teams.push({
    id: 'team:host', name: '호스트', owns: ['docs/'], container: false,
    members: [{id: 'role:host-dev', kind: 'worker', agent: 'claude'}],
  });
  org.tenants[0].teams.push({
    id: 'team:host-led', name: '호스트리드', owns: ['notes/'], container: false,
    coordinator: {id: 'role:notes-lead', kind: 'team-coordinator', agent: 'claude'},
    members: [],
  });

  const hostEdit: Change = {authorTeam: 'team:host', action: 'edit', risk: 'low', reversible: true, paths: ['docs/a.md']};
  // peer stays peer under balanced
  assert.deepEqual(requiredApprover(org, hostEdit), {level: 'peer', teamIds: []});
  // ownMid (balanced -> team) promotes to top
  assert.deepEqual(requiredApprover(org, {...hostEdit, risk: 'mid'}), {level: 'top', teamIds: []});
  // installHook on own files (balanced -> team) promotes to top
  assert.deepEqual(requiredApprover(org, {...hostEdit, action: 'installHook'}), {level: 'top', teamIds: []});
  // cross-team from coordinator-less team promotes to top
  assert.deepEqual(requiredApprover(org, {...hostEdit, paths: ['docs/a.md', 'src/web/a.ts']}), {level: 'top', teamIds: []});
  // cross-team from container team touching coordinator-less team also promotes to top
  assert.deepEqual(requiredApprover(org, {...change, paths: ['src/web/a.ts', 'docs/a.md']}), {level: 'top', teamIds: []});
  // host team WITH a coordinator keeps team level
  assert.deepEqual(
    requiredApprover(org, {authorTeam: 'team:host-led', action: 'edit', risk: 'mid', reversible: true, paths: ['notes/a.md']}),
    {level: 'team', teamIds: ['team:host-led']},
  );
  // strict ownLow (normally team) promotes to top; human/high stay safe
  org.tenants[0].preset = 'strict';
  assert.deepEqual(requiredApprover(org, hostEdit), {level: 'top', teamIds: []});
  assert.deepEqual(requiredApprover(org, {...hostEdit, risk: 'high'}), {level: 'human', teamIds: []});
  assert.deepEqual(requiredApprover(org, {...hostEdit, reversible: false}), {level: 'human', teamIds: []});
});

// F10-2: a role may carry the name the user gave it and the model chosen for it.
const roleAt = (org: Org) => org.tenants[0].teams[0].members[0]!;
function withRole(patch: Record<string, unknown>) {
  const org = example();
  Object.assign(roleAt(org), patch);
  return validateOrg(org);
}

test('every kind of role takes an optional name, model and effort', () => {
  const org = example(), tenant = org.tenants[0], team = tenant.teams[0]!;
  Object.assign(tenant.topCoordinator, {name: '총괄', model: 'claude-fable-5-2', effort: 'max'});
  Object.assign(team.coordinator!, {name: 'Lead', model: 'claude-sonnet-5-5'});
  Object.assign(roleAt(org), {agent: 'codex', effort: 'high'});
  delete roleAt(org).fallback;
  team.container=false;
  team.members.push({id: 'role:adv', kind: 'advisor', agent: 'antigravity', model: 'gemini-pro-orchestrator', effort: 'low'});
  assert.deepEqual(validateOrg(org).errors, []);
  // Without the fields nothing is added: an older file is read as it was.
  const old = example(), before = JSON.stringify(old);
  assert.deepEqual(validateOrg(old).errors, []);
  assert.equal(JSON.stringify(old), before);
});

test('a role name is a short text without control characters', () => {
  for (const name of ['구현 담당', 'x'.repeat(80), 'a <b> "c"']) assert.equal(withRole({name}).ok, true, name);
  for (const name of ['', '   ', 'x'.repeat(81), 'a\nb', 'a\tb', 'a\u007f', 'a\u0085', null, 5, ['a']])
    assert.deepEqual(withRole({name}).errors.map(e => e.path), ['tenants.0.teams.0.members.0.name'], String(name));
});

test('a role model and effort follow the model settings rules of its own AI', () => {
  const paths = (patch: Record<string, unknown>) => withRole(patch).errors.map(e => e.path.split('.').at(-1));
  // A well formed id outside the catalogue is allowed, as in the model settings.
  assert.deepEqual(paths({agent: 'claude', model: 'claude-next-9'}), []);
  for (const model of ['cli', 'bad id', '', 'x'.repeat(65), null, 3]) assert.deepEqual(paths({model}), ['model'], String(model));
  const efforts: [string, string | undefined, unknown, boolean][] = [
    ['claude', undefined, 'max', true], ['claude', 'claude-opus-5-5', 'low', true], ['codex', undefined, 'high', true],
    ['codex', undefined, 'xhigh', true], ['codex', 'gpt-6-luna', 'max', true],
    ['codex', 'gpt-5.6-sol', 'max', false], ['codex', undefined, 'ultra', false],
    // An unknown model has no confirmed effort support.
    ['claude', 'claude-next-9', 'low', false],
    ['claude', undefined, 'cli', false], ['claude', undefined, 'huge', false], ['claude', undefined, null, false], ['claude', undefined, 1, false],
  ];
  for (const [agent, model, effort, ok] of efforts) {
    const patch = {agent, effort, ...(model ? {model} : {}), fallback: undefined};
    assert.deepEqual(paths(patch), ok ? [] : ['effort'], `${agent} ${model} ${effort}`);
  }
  // Antigravity takes the effort from the model name, so a separate one would be ignored.
  const advisor = (model: string | undefined, effort: string) => {
    const source=example();source.tenants[0].teams[0].container=false;
    Object.assign(roleAt(source),{agent:'antigravity',kind:'advisor',fallback:undefined,effort,...(model?{model}:{})});
    return validateOrg(source).errors.map(e=>e.path.split('.').at(-1));
  };
  assert.deepEqual(advisor(undefined, 'medium'), ['effort']);
  assert.deepEqual(advisor('gemini-4-neon-high', 'high'), ['effort']);
  assert.deepEqual(advisor('gemini-pro-orchestrator', 'high'), []);
});

test('role field errors are plain Korean sentences that do not repeat the value', () => {
  const issues = withRole({name: 'secret\nname', model: 'secret model', agent: 'claude'}).errors
    .concat(withRole({effort: 'secret'}).errors);
  assert.equal(issues.length, 3);
  // What backend/goal-api.ts lets through to the screen.
  for (const {message} of issues) {
    assert.match(message, /^[가-힣][가-힣A-Za-z0-9 .,?·()-]{0,300}$/);
    assert.ok(!message.includes('secret'), message);
  }
});

test('a Korean folder written composed or decomposed is one folder for overlap and ownership', () => {
  const composed = 'src/한글'.normalize('NFC'), decomposed = composed.normalize('NFD');
  assert.notEqual(composed, decomposed);
  for (const [first, second] of [[composed, decomposed], [decomposed, composed]]) {
    const org = fixture();
    org.tenants[0].teams[0].owns = [first];
    org.tenants[0].teams[1].owns = [second];
    assert.ok(validateOrg(org).errors.some(e => e.path === 'tenants.0.teams.1.owns.0' && e.message.includes('겹칩니다')));
    org.tenants[0].teams[1].owns = ['src/web-api'];
    org.tenants[0].teams[0].approvals = {ownLow: 'top'};
    assert.equal(requiredApprover(org, {...change, paths: [second + '/a.ts']}).level,
      requiredApprover(org, {...change, paths: [first + '/a.ts']}).level);
    assert.equal(requiredApprover(org, {...change, paths: [second + '/a.ts']}).level, 'top');
    assert.deepEqual(requiredApprover(org, {...change, paths: [second + '/a.ts']}).teamIds,
      requiredApprover(org, {...change, paths: [first + '/a.ts']}).teamIds);
  }
});
