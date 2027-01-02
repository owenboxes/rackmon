import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {allowed, validateOrg, type Org} from '../shared/org.mjs';
import {validatePatch} from '../shared/patch.mjs';
import {checkPlan} from '../backend/plan.js';
import {applyDraft, check, readDraft} from '../frontend/team/logic.js';
import {readOrg} from '../backend/org-store.js';

const file = 'tests/fixtures/org-default-050.json';
const saved = (): Org => JSON.parse(readFileSync(file, 'utf8'));
const assignment = () => ({summary:'Plan', tasks:[{id:'task:one', team:'team:dev', title:'Edit', risk:'low', difficulty:'low',
  owns:['src/value.mjs'], after:[], agents:[{role:'role:lead',prompt:'Coordinate'},{role:'role:builder',prompt:'Edit'}]}]});

test('0.5.0 default JSON keeps its container adviser as a warning through shared validation and org storage', async () => {
  const org = saved(), before = JSON.stringify(org), verdict = validateOrg(org);
  assert.deepEqual(verdict.errors, []);
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.warnings.map(w => w.path), ['tenants.0.teams.0.members.1.agent']);
  assert.match(verdict.warnings[0]!.message, /컨테이너.*변경.*제거/);
  assert.equal(JSON.stringify(org), before, 'validation never migrates the saved member');
  assert.deepEqual((await readOrg(file)).org, org);
  assert.match(execFileSync(process.execPath, ['scripts/org.mjs','check',file], {encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}), /검사를 통과/);
  assert.ok(allowed('advisor','antigravity',{container:true}).ok);
  org.tenants[0]!.teams[0]!.container = true;
  assert.deepEqual(validateOrg(org).errors, [], 'explicit and implicit container defaults agree');
  assert.equal(validateOrg(org).warnings.length,1);
});

test('0.5.0 team can be loaded, changed and saved without changing or dropping its adviser', () => {
  const org = saved(), draft = readDraft(org);
  assert.deepEqual(check(draft), []);
  draft.teams[0]!.name = 'Renamed';
  draft.teams[0]!.members[0]!.name = 'Lead';
  const next = applyDraft(org,draft);
  assert.deepEqual(next.tenants[0]!.teams[0]!.members, org.tenants[0]!.teams[0]!.members);
  assert.deepEqual(validateOrg(next).errors, []);
  assert.equal(next.tenants[0]!.teams[0]!.container, undefined);
  draft.teams[0]!.members[2]!.name = 'Saved adviser';
  const renamed = applyDraft(org,draft).tenants[0]!.teams[0]!.members[1]!;
  assert.deepEqual(renamed,{...org.tenants[0]!.teams[0]!.members[1]!,name:'Saved adviser'});
  draft.teams[0]!.container = false;
  draft.teams[0]!.container = true;
  assert.deepEqual(check(draft), [], 'turning the container on with an adviser only stays valid');
});

test('container AGY workers, coordinators and their fallbacks stay errors; saved advisers never receive tasks', () => {
  for (const kind of ['worker','team-coordinator'] as const) {
    assert.equal(allowed(kind,'antigravity',{container:true}).ok, false);
    const org = saved(), team = org.tenants[0]!.teams[0]!;
    const role = kind === 'worker' ? team.members[0]! : team.coordinator!;
    role.agent = 'antigravity';
    assert.ok(validateOrg(org).errors.some(e => e.path.endsWith('.agent')));
    assert.ok(check(readDraft(org)).some(e => e.code === 'containerAgent'));
    role.agent = kind === 'worker' ? 'codex' : 'claude'; role.fallback = ['antigravity'];
    assert.ok(validateOrg(org).errors.some(e => e.path.endsWith('.fallback.0')));
  }
  const org = saved(), plan = assignment();
  assert.ok(checkPlan(org,'tenant:main',plan).ok);
  plan.tasks[0]!.agents[1]!.role = 'role:reviewer';
  const rejected = checkPlan(org,'tenant:main',plan);
  assert.ok(!rejected.ok);
  assert.ok(rejected.errors.some(e => e.message.includes('자문')));
  const patch = {version:1 as const,modules:[],cables:[{from:'goal',to:'coordinator'},{from:'coordinator',to:'team:dev'}]};
  assert.deepEqual(validatePatch(patch,org.tenants[0]!), []);
  org.tenants[0]!.patch = patch;
  assert.deepEqual(validateOrg(org).errors, []);
});
