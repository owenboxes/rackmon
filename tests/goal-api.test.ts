import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createWorldServer} from '../backend/server.js';
import {createTeamApi} from '../backend/team-api.js';
import {createGoalApi} from '../backend/goal-api.js';
import {narrowedCheck, type HostRunner, type RunState} from '../backend/coordinator.js';
import {appendRun, emptyUsage} from '../shared/run-usage.mjs';
import {mkdirSync, writeFileSync} from 'node:fs';
import {saveOrg} from '../backend/org-store.js';
import {WorldStore} from '../backend/store.js';
import type {TeamRunner} from '../backend/agent-runner.js';
import type {Ask} from '../backend/top-agent.js';
import {tempRepo} from './fakes/goal-repo.js';

const team = (name: string, agent: string) => ({id: 'team:' + name, name, owns: ['src/' + name],
  coordinator: {id: `role:${name}-lead`, kind: 'team-coordinator', agent},
  members: [{id: `role:${name}-dev`, kind: 'worker', agent}]});
const organisation = () => ({version: 1, tenants: [{id: 'tenant:main', name: '메인', topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'},
  limits: {teamsRunning: 2}, teams: [team('price', 'claude'), team('report', 'codex')]}]});
const work = (name: string, check?: string[]) => ({id: 'task:' + name, team: 'team:' + name, title: name + ' 작업', risk: 'high', difficulty: 'low',
  owns: [`src/${name}/index.mjs`], after: [], ...(check ? {check} : {}),
  agents: [{role: `role:${name}-lead`, prompt: 'SECRET-PROMPT'}, {role: `role:${name}-dev`, prompt: 'SECRET-PROMPT'}]});

type Options = {
  tasks?: unknown[]; verdict?: (prompt: string) => {decision: string; reason: string};
  script?: (id: string, resume: boolean) => Record<string, unknown> | Promise<Record<string, unknown>>;
  audit?: unknown; files?: (id: string) => string[]; host?: HostRunner; command?: () => Promise<boolean>;
};
// Refuses what TeamRunner refuses: wrong resume flags, repeated or unchecked applies, an unknown pause.
function fakes(options: Options) {
  const states = new Map<string, any>(), runs: {task: any; resume: boolean}[] = [], applied: string[] = [], decisions: string[] = [];
  const asked: {role: string; cli: string; model: string; prompt: string; properties: string[]}[] = [];
  const patches = new Map<string, {base: string; rows: [string, string, string][]}>(), orders: string[] = [];
  const runner = {
    patch(id: string) {return structuredClone(patches.get(id)!);},
    async order(id: string, role: string, text: string) {orders.push(`${role} ${text}`); return true;},
    model(id: string, role: string, model: string) {orders.push(`model ${role} ${model}`);},
    status(id: string) {
      if (!states.has(id)) throw Object.assign(Error('missing'), {code: 'ENOENT'});
      return structuredClone(states.get(id));
    },
    async run(task: any, resume = false) {
      const previous = states.get(task.id);
      if (resume !== !!previous) throw Error('같은 과제와 팀으로 재개하세요.');
      runs.push({task, resume});
      states.set(task.id, {...previous, status: 'running'});
      const state = {status: 'pass', hash: 'f'.repeat(63) + runs.length, usage: {tokens: 100, usd: 0.1, knownUsd: 0.1, partial: false},
        ...previous?.audits ? {audits: previous.audits} : {}, ...await options.script?.(task.id, resume)};
      states.set(task.id, state);
      patches.set(task.id, {base: task.base, rows: [[task.owns[0], '100644', Buffer.from(task.id + '\n').toString('base64')]]});
      return structuredClone(state);
    },
    stop() {},
    async apply(id: string, hash: string) {
      const state = states.get(id);
      if (state?.status !== 'pass' || state.hash !== hash || state.applied) throw Error('검사와 승인이 끝난 변경분을 찾지 못했습니다.');
      state.applied = true; applied.push(id);
    },
    async checkApplied() {return {status: 'pass' as const};},
    changes(id: string) {
      if (states.get(id)?.status !== 'pass') throw Error('검사를 통과한 변경분이 없습니다.');
      const files = options.files?.(id) ?? [`src/${id.split('_').at(-1)}/index.mjs`];
      return {hash: states.get(id).hash, files, diff: files.map(file => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+b\n`).join('')};
    },
    recordAudit(id: string, decision: string) {
      const entry = states.get(id).audits.filter((a: any) => a.paused).at(-1);
      entry.decision = decision; decisions.push(decision);
    },
  } as unknown as TeamRunner;
  const ask: Ask = async (who, prompt, schema) => {
    // Refuses what the real CLI refuses.
    if (['oneOf', 'anyOf', 'allOf'].some(key => key in schema)) return {ok: false, reason: '스키마를 거부했습니다.'};
    const properties = Object.keys((schema as {properties: object}).properties);
    asked.push({...who, prompt, properties});
    const usage = {input: 10, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 5, usd: 0.01};
    if (properties.includes('tasks')) return {ok: true, value: {summary: '계획', tasks: options.tasks ?? [work('price'), work('report')],
      coverage: [{request: '목표', tasks: (options.tasks ?? [work('price'), work('report')]).map((t: any) => t.id)}]}, usage};
    if (properties.includes('instruction')) return options.audit === undefined ? {ok: false, reason: '없음'} : {ok: true, value: options.audit, usage};
    if (properties.includes('decision')) return {ok: true, value: options.verdict?.(prompt) ?? {decision: 'approve', reason: '좋습니다.'}, usage};
    if (properties.includes('summary')) return {ok: true, value: {summary: '요약입니다.'}, usage};
    return {ok: true, value: {skip: '새 교훈이 없습니다.'}, usage};
  };
  return {runner, ask, states, runs, applied, decisions, asked, orders};
}

async function fixture(t: TestContext, options: Options = {}) {
  const git = tempRepo(t, {'src/price/index.mjs': 'export const price = 1;\n', 'src/report/index.mjs': 'export const report = 1;\n',
    'test/price.test.mjs': '\n'}), {repo} = git, fake = fakes(options);
  await saveOrg(join(repo, 'data', 'org', 'org.json'), organisation(), null);
  await writeFile(join(repo, 'data', 'model-settings.json'), JSON.stringify({version: 1, agents: {claude: {model: 'claude-haiku-5-5'}, codex: {model: 'gpt-6-luna'}}}));
  const open = async () => {
    const teams = createTeamApi({repo, runner: fake.runner, host: options.host,
      goals: deps => createGoalApi({...deps, ask: fake.ask, landing: git.landing, ...(options.command ? {command: options.command} : {})})});
    const events: string[] = [];
    teams.subscribeGoals((id, status) => events.push(`${id} ${status}`));
    const server = createWorldServer({store: new WorldStore(), teams});
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    const {token} = await (await fetch(url + '/api/bootstrap')).json();
    const headers = {'X-Agent-World-Token': token as string, Origin: url, 'Content-Type': 'application/json'};
    const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const response = await fetch(url + path, {method, headers: {...headers, ...extra}, ...(body === undefined ? {} : {body: JSON.stringify(body)})});
      const text = await response.text();
      assert.ok(!text.includes('SECRET'), text);
      return {status: response.status, body: JSON.parse(text)};
    };
    const close = async () => {await teams.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r()));};
    return {call, close, events, teams};
  };
  let app = await open();
  // Registered after the repository's own cleanup, so it runs first.
  t.after(() => app.close());
  const call = (...args: Parameters<typeof app.call>) => app.call(...args);
  const settled = async (id: string, want: string) => {
    for (let i = 0; i < 6000; i++) {
      const {body} = await call('GET', `/api/goals/${id}`);
      if (body.status === want) return body;
      await delay(10);
    }
    assert.fail(`${want}: ${JSON.stringify((await call('GET', `/api/goals/${id}`)).body)}`);
  };
  const start = async (extra = {}) => {
    const created = await call('POST', '/api/goals', {tenant: 'tenant:main', text: '기능을 만들어 주세요', check: ['node', '--test'], ...extra});
    assert.equal(created.status, 202, JSON.stringify(created.body));
    return created.body.id as string;
  };
  return {...git, fake, call, settled, start, app: () => app, restart: async () => {await app.close(); app = await open();}};
}

test('a per-task check can only narrow the goal check to files', () => {
  const narrow = (value: unknown) => narrowedCheck(value, ['node', '--test'], ['test/price.test.mjs'], ['src/price']);
  assert.equal(narrow(undefined), undefined);
  assert.equal(narrow([]), undefined);
  assert.deepEqual(narrow(['node', '--test', 'test/price.test.mjs']), ['node', '--test', 'test/price.test.mjs']);
  assert.deepEqual(narrow(['node', '--test', 'src/price/new.test.mjs']), ['node', '--test', 'src/price/new.test.mjs']);
  for (const bad of ['node --test', ['true'], ['node'], ['node', '--test', '--help'], ['node', '--test', 'src/price/../x'], ['sh', '-c', 'exit 0']])
    assert.throws(() => narrow(bad), /check/);
});
test('B092 preparation stages reach task APIs without a reason and disappear after completion or stop',async t=>{
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);
  const f=await fixture(t,{tasks:[work('price')],script:async()=>{await gate;return {};}});
  try{const id=await f.start();for(let i=0;i<1000&&!f.fake.runs.length;i++)await delay(10);const live=f.fake.states.get(f.fake.runs[0].task.id);
    for(const stage of [1,2,3]){live.preparing=stage;const {body}=await f.call('GET',`/api/goals/${id}`);assert.equal(body.tasks[0].status,'running');assert.equal(body.tasks[0].preparing,stage);assert.equal(body.tasks[0].reason,null);assert.equal(body.reason,null);}
    delete live.preparing;let shown=await f.call('GET',`/api/goals/${id}`);assert.equal('preparing' in shown.body.tasks[0],false);
    for(const status of ['pass','failed','stopped','waiting','paused']){live.status=status;live.preparing=3;shown=await f.call('GET',`/api/goals/${id}`);assert.equal('preparing' in shown.body.tasks[0],false);}
    live.status='running';live.preparing=2;await f.call('POST',`/api/goals/${id}/stop`,{});shown=await f.call('GET',`/api/goals/${id}`);assert.equal(shown.body.tasks[0].status,'stopped');assert.equal('preparing' in shown.body.tasks[0],false);assert.equal(shown.body.tasks[0].reason,null);
  }finally{release();}
});

for(const status of ['failed','stopped'])test(`B092 ${status} retains its existing reason without preparing`,async t=>{
  const reason=status==='failed'?'도구 준비를 마치지 못했습니다.':'정지 요청을 받았습니다.';
  const f=await fixture(t,{tasks:[work('price')],script:async()=>({status,reason,preparing:2})});
  const id=await f.start(),goal=await f.settled(id,status);
  assert.equal(goal.tasks[0].reason,reason);assert.equal('preparing' in goal.tasks[0],false);
});

test('commands route returns an empty container list and rejects command orders without history',async t=>{
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);
  const f=await fixture(t,{tasks:[work('price')],script:async()=>{await gate;return {};}});
  try{const id=await f.start();for(let i=0;i<1000&&!f.fake.runs.length;i++)await delay(10);assert.equal(f.fake.runs.length,1);
    const task=f.fake.runs[0].task.id;
    assert.deepEqual(await f.call('GET',`/api/goals/${id}/tasks/${task}/commands`),{status:200,body:{commands:[]}});
    const result=await f.call('POST',`/api/goals/${id}/orders`,{role:'role:price-dev',text:'/context',command:{name:'context',args:''}});
    assert.equal(result.status,200);assert.equal(result.body.delivered,false);assert.notEqual(result.body.reason,'다음 차례에 전달합니다.');
    assert.deepEqual((await f.call('GET',`/api/goals/${id}`)).body.tasks[0].orders,[]);
  }finally{release();}
});
test('C52 goal API forwards container inventory and coordinator command metadata without text steering',async t=>{
  let release!:()=>void;const gate=new Promise<void>(r=>release=r),received:unknown[]=[];
  const f=await fixture(t,{tasks:[work('price')],script:async()=>{await gate;return {};}});
  f.fake.runner.commands=(_id,role)=>role==='role:price-dev'?[{name:'project-only',about:'custom',hint:'',kind:'custom'}]:[{name:'context',about:'context',hint:'',kind:'builtin'}];
  f.fake.runner.command=(id,role,command,_update)=>{received.push({id,role,command});return {delivered:false,reason:'다음 차례에 전달합니다.'};};
  try{const id=await f.start();for(let i=0;i<1000&&!f.fake.runs.length;i++)await delay(10);const task=f.fake.runs[0].task.id;
    const listed=await f.call('GET',`/api/goals/${id}/tasks/${task}/commands`);assert.equal(listed.status,200);assert.equal(listed.body.commands[0].name,'context');
    const denied=await f.call('POST',`/api/goals/${id}/orders`,{role:'role:price-dev',text:'/context',command:{name:'context',args:''}});assert.equal(denied.body.delivered,false);assert.notEqual(denied.body.reason,'다음 차례에 전달합니다.');
    const sent=await f.call('POST',`/api/goals/${id}/orders`,{role:'role:price-lead',text:'display-only',command:{name:'context',args:''}});assert.equal(sent.status,200);assert.equal(sent.body.reason,'다음 차례에 전달합니다.');assert.deepEqual(received,[{id:task,role:'role:price-lead',command:{name:'context',args:''}}]);assert.deepEqual(f.fake.orders,[]);
  }finally{release();}
});

test('0.5.0 saved default container team starts a goal and never assigns its Antigravity adviser', async t => {
  const task = {id:'task:dev',team:'team:dev',title:'Edit',risk:'low',difficulty:'low',owns:['src/value.mjs'],after:[],
    agents:[{role:'role:lead',prompt:'Coordinate'},{role:'role:builder',prompt:'Edit'}]};
  const f = await fixture(t,{tasks:[task],files:()=>['src/value.mjs']});
  const json = await readFile('tests/fixtures/org-default-050.json','utf8');
  await writeFile(join(f.repo,'data/org/org.json'),json);
  const id = await f.start(), result = await f.settled(id,'done');
  assert.equal(result.status,'done');
  const loaded = await f.call('GET','/api/org');
  assert.equal(loaded.status,200);
  assert.deepEqual(loaded.body.org,JSON.parse(json));
  assert.equal(loaded.body.warnings.length,1);
  const changed = structuredClone(loaded.body.org); changed.tenants[0].teams[0].name = 'Renamed';
  assert.equal((await f.call('PUT','/api/org',{org:changed,revision:loaded.body.revision})).status,200);
  assert.equal(f.fake.runs.length,1);
  assert.deepEqual(f.fake.runs[0]!.task.agents.map((a: {role:string})=>a.role),['role:lead','role:builder']);
  assert.ok(f.fake.asked.filter(who=>who.role==='role:reviewer').every(who=>who.properties.includes('decision')),
    'the existing text-only peer approval is unchanged; the adviser is never assigned a task');
  assert.deepEqual((await f.call('GET','/api/org')).body.org.tenants[0].teams[0].members,JSON.parse(json).tenants[0].teams[0].members);
});

test('goal view exposes the saved wiring and rule route', async t => {
  const f = await fixture(t, {tasks: [work('price')]});
  const org: any = organisation();
  org.tenants[0].patch = {version: 1, modules: [{id: 'classify:test', kind: 'classify', name: '길 고르기',
    branches: [{id: 'work', name: '개발', hint: ''}], by: {type: 'rule', rules: [{branch: 'work', words: ['기능']}]}}],
    cables: [{from: 'goal', to: 'classify:test'}, {from: 'classify:test', out: 'work', to: 'coordinator'}, {from: 'coordinator', to: 'team:price'}]};
  await writeFile(join(f.repo, 'data/org/org.json'), JSON.stringify(org));
  const id = await f.start(), result = await f.settled(id, 'done');
  assert.equal(result.wiring.cables[0].to, 'classify:test');
  assert.deepEqual(result.route.map((r: any) => [r.module, r.branch, r.to]), [['classify:test', 'work', 'coordinator']]);
  assert.ok(result.route[0].reason);
  assert.equal(f.fake.asked.filter(a => a.properties.includes('tasks')).length, 1);
  assert.equal(f.fake.runs.length, 1);
});

test('goal routes need the token, the app origin, JSON and known fields', async t => {
  const f = await fixture(t);
  const body = {tenant: 'tenant:main', text: '기능', check: ['node', '--test']};
  for (const [method, path] of [['GET', '/api/goals'], ['POST', '/api/goals'], ['PUT', '/api/org'], ['POST', '/api/goals/goal:x/stop']]) {
    assert.equal((await f.call(method, path, method === 'GET' ? undefined : body, {'X-Agent-World-Token': 'wrong'})).status, 403, path);
    if (method !== 'GET') assert.equal((await f.call(method, path, body, {Origin: 'http://evil.test'})).status, 403, path);
  }
  assert.equal((await f.call('POST', '/api/goals', body, {'Content-Type': 'text/plain'})).status, 415);
  assert.equal((await f.call('POST', '/api/goals', {...body, base: f.base})).status, 400);
  assert.equal((await f.call('POST', '/api/goals', {...body, check: []})).status, 400);
  assert.equal((await f.call('POST', '/api/goals', {...body, check: 'npm test'})).status, 400);
  const missing = await f.call('GET', '/api/goals/goal:none');
  assert.deepEqual([missing.status, missing.body.code], [404, 'NOT_FOUND']);
  assert.equal((await f.call('DELETE', '/api/goals')).status, 405);
  assert.equal(f.fake.asked.length, 0, 'nothing was paid for');
});

test('the organisation is changed only with the current revision and a valid shape', async t => {
  const f = await fixture(t);
  const current = (await f.call('GET', '/api/org')).body;
  assert.equal((await f.call('PUT', '/api/org', {org: {version: 1}, revision: current.revision})).status, 400);
  const changed = structuredClone(current.org);
  changed.tenants[0].name = '새 이름';
  const saved = await f.call('PUT', '/api/org', {org: changed, revision: current.revision});
  assert.equal(saved.status, 200);
  assert.notEqual(saved.body.revision, current.revision);
  assert.equal((await f.call('PUT', '/api/org', {org: changed, revision: current.revision})).status, 409);
});

test('a goal runs to applied results with the configured models, approvals and costs', async t => {
  const f = await fixture(t, {tasks: [work('price', ['node', '--test', 'test/price.test.mjs']), work('report')]});
  const id = await f.start();
  const goal = await f.settled(id, 'done');
  assert.equal(goal.text, '기능을 만들어 주세요');
  assert.equal(goal.summary, '요약입니다.');
  assert.equal(goal.question, null);
  const task = goal.tasks[0];
  assert.deepEqual(Object.keys(task).sort(), ['after', 'agents', 'approval', 'audits', 'container', 'endedAt', 'hash', 'id', 'orders',
    'queued', 'reason', 'risk', 'sessionContinued', 'startedAt', 'status', 'team', 'title']);
  assert.deepEqual(task.agents.map((a: any) => [a.status, a.doing]), [['done', null], ['done', null]]);
  assert.equal(f.read('src/price/index.mjs'), task.id + '\n');
  for (let i = 0; i < 500 && !f.app().events.includes(`${id} done`); i++) await delay(10);
  assert.ok(f.app().events.includes(`${id} done`), 'the change is announced');
  assert.equal(task.status, 'applied');
  assert.deepEqual(task.approval, {status: 'approved', level: 'top', by: 'role:top', reason: '좋습니다.'});
  assert.deepEqual(task.agents.map((a: any) => a.model), ['claude-haiku-5-5', 'claude-haiku-5-5']);
  assert.ok(Date.parse(task.endedAt) >= Date.parse(task.startedAt));
  assert.ok(f.fake.asked.every(a => a.model === 'claude-haiku-5-5'), 'planning, approval and summary use the project model');
  // one plan, two approvals and one summary, plus both teams
  assert.equal(goal.cost.tokens, 4 * 15 + 200);
  assert.equal(goal.cost.usd, 0.24);
  assert.equal(goal.cost.partial, false);
  // The two teams run at once, so nothing here depends on which one came first.
  assert.deepEqual(Object.fromEntries(f.fake.runs.map(r => [r.task.team, r.task.check.join(' ')])),
    {'team:price': 'node --test test/price.test.mjs', 'team:report': 'node --test'});
  assert.ok(f.fake.asked.some(a => a.properties.includes('decision') && /node --test test\/price\.test\.mjs/.test(a.prompt)));
  assert.match(f.fake.runs[0].task.agents[0].prompt, /git commit/);
  assert.equal((await f.call('GET', '/api/goals')).body.goals.length, 1);
  assert.equal((await f.call('POST', `/api/goals/${id}/resume`, {})).status, 409);
  assert.equal((await readFile(join(f.repo, 'data', 'approvals.jsonl'), 'utf8')).trim().split('\n').length, 2);
});

test('a result sent to the user waits for a decision bound to the shown hash', async t => {
  const f = await fixture(t, {tasks: [work('price')], verdict: () => ({decision: 'ask-user', reason: '방향을 확인해 주세요.'})});
  const id = await f.start();
  const waiting = await f.settled(id, 'needs-user');
  const task = waiting.tasks[0];
  assert.deepEqual([task.status, task.approval.status, waiting.question, f.fake.applied.length], ['needs-user', 'needs-user', null, 0]);
  assert.equal((await f.call('POST', `/api/goals/${id}/answer`, {text: '승인'})).status, 409);
  const decide = (decision: string, hash: string) => f.call('POST', `/api/goals/${id}/tasks/${task.id}/decision`, {decision, hash});
  const stale = await decide('approve', 'e'.repeat(64));
  assert.deepEqual([stale.status, stale.body.code], [409, 'HASH_MISMATCH']);
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  assert.equal((await decide('yes', task.hash)).status, 400);
  assert.equal(f.fake.applied.length, 0);
  assert.equal((await decide('approve', task.hash)).status, 202);
  const done = await f.settled(id, 'done');
  assert.deepEqual([done.tasks[0].status, done.tasks[0].approval.by, done.tasks[0].approval.level], ['applied', 'user', 'human']);
});

test('a change to the app data folder is never approved', async t => {
  const f = await fixture(t, {tasks: [work('price')], files: () => ['data/org/org.json']});
  const goal = await f.settled(await f.start(), 'failed');
  assert.equal(f.fake.applied.length, 0);
  assert.ok(!f.fake.asked.some(a => a.properties.includes('decision') && !a.properties.includes('instruction')));
  assert.notEqual(goal.tasks[0].status, 'applied');
});

test('a limit stop leaves the other team running, resumes on request and survives a restart', async t => {
  let limited = true, release = () => {};
  const hold = new Promise<void>(resolve => {release = resolve;});
  const f = await fixture(t, {script: async id => {
    if (id.endsWith('_report')) {await hold; return {};}
    return limited ? {status: 'stopped', reason: '한도에 도달했습니다. 한도를 올릴까요?', hash: undefined} : {sessionContinued: true};
  }});
  const id = await f.start();
  const seen = async () => (await f.call('GET', `/api/goals/${id}`)).body;
  for (let i = 0; i < 1500 && (await seen()).tasks.map((x: any) => x.status).join() !== 'stopped,running'; i++) await delay(10);
  const half = await seen();
  assert.deepEqual([half.status, half.tasks.map((x: any) => x.status)], ['running', ['stopped', 'running']]);
  limited = false;
  assert.equal((await f.call('POST', `/api/goals/${id}/resume`, {})).status, 202);
  release();
  const done = await f.settled(id, 'done');
  assert.equal(done.tasks[0].sessionContinued, true);
  assert.deepEqual(f.fake.runs.map(r => [r.task.team, r.resume].join(' ')).sort(),
    ['team:price false', 'team:price true', 'team:report false']);
  await f.restart();
  assert.equal((await f.call('GET', `/api/goals/${id}`)).body.status, 'done');
});

test('after a restart an unfinished goal is shown stopped and runs again only on resume', async t => {
  let fail = true;
  const f = await fixture(t, {tasks: [work('price')], script: () => fail
    ? {status: 'stopped', reason: '한도에 도달했습니다. 한도를 올릴까요?', hash: undefined} : {}});
  const id = await f.start();
  await f.settled(id, 'stopped');
  await f.restart();
  await delay(50);
  assert.equal((await f.call('GET', `/api/goals/${id}`)).body.status, 'stopped');
  assert.equal(f.fake.runs.length, 1);
  fail = false;
  assert.equal((await f.call('POST', `/api/goals/${id}/resume`, {})).status, 202);
  await f.settled(id, 'done');
});

const paused = {status: 'paused', hash: undefined, reason: '일시 정지',
  audits: [{severity: 'pause', kind: 'waste', reason: '같은 명령을 되풀이했습니다.', at: 't', paused: true}]};

test('N1 D-040 routes worker decisions to their lead, Codex sandbox answers, and failed answers to top once', async t => {
  const f = await fixture(t, {audit: {decision: 'continue'}});
  const api = createGoalApi({repo: f.repo, runner: () => f.fake.runner, ask: f.fake.ask});
  const facts = {severity: 'pause' as const, kind: 'waste' as const, rule: 'repeat', reason: '반복', at: 't',
    metrics: {repeatCount: 8, noProgressMinutes: 6, tokens: 1234}};
  const task = {id: 'task:probe', team: 'team:price', tenant: 'tenant:main', base: f.base, owns: ['src/price'], check: ['node','--test'], agents: []};
  const signal = new AbortController().signal;
  assert.equal((await api.judge({task, role: 'role:price-dev', facts, signal})).by, 'role:price-lead');
  assert.ok(f.fake.asked.at(-1)!.prompt.includes('"repeatCount":8,"noProgressMinutes":6,"tokens":1234'));
  assert.equal((await api.judge({task, role: 'role:price-lead', facts, signal})).by, 'role:top');
  task.team = 'team:report';
  const before = f.fake.asked.length;
  assert.equal((await api.judge({task, role: 'role:report-dev', facts, signal, askTeam: async () => ({decision: 'stop'})})).by, 'role:report-lead');
  assert.equal(f.fake.asked.length, before);
  const fallback = await api.judge({task, role: 'role:report-dev', facts, signal, askTeam: async () => undefined});
  assert.equal(fallback.by, 'role:top');
  assert.ok(fallback.fallback);
  assert.equal(f.fake.asked.length, before+1);
  await api.close();
});

test('an audit pause asks the top coordinator once and continues the same task', async t => {
  const f = await fixture(t, {tasks: [work('price')], audit: {decision: 'change', instruction: '한 번만 실행하세요.'},
    script: (_, resume) => resume ? {} : structuredClone(paused)});
  const goal = await f.settled(await f.start(), 'done');
  assert.deepEqual(f.fake.decisions, ['지시 수정: 한 번만 실행하세요.']);
  assert.deepEqual(goal.tasks[0].audits, [{severity: 'pause', reason: '같은 명령을 되풀이했습니다.', decision: '지시 수정: 한 번만 실행하세요.', paused: true,
    agent: null, at: 't', nudged: false, delivered: null, running: null, decidedBy: null, fallback: null}]);
  assert.equal(f.fake.runs[1].resume, true);
  assert.match(f.fake.runs[1].task.followUp, /한 번만 실행하세요/);
  assert.equal(f.fake.asked.filter(a => a.properties.includes('instruction')).length, 1);
});

test('an unusable audit answer stops the task and never marks it done', async t => {
  const f = await fixture(t, {tasks: [work('price')], audit: {decision: 'maybe'}, script: () => structuredClone(paused)});
  const goal = await f.settled(await f.start(), 'failed');
  assert.equal(f.fake.decisions[0], '중단');
  assert.equal(f.fake.applied.length, 0);
  assert.ok(goal.tasks.every((x: any) => x.status !== 'applied'));
});

test('a rejected result is not a success in the run records and keeps its cost', async t => {
  const f = await fixture(t, {tasks: [work('price')], verdict: () => ({decision: 'reject', reason: '틀렸습니다.'})});
  await f.settled(await f.start(), 'failed');
  const rows = (await readFile(join(f.repo, 'data', 'teams', 'runs.jsonl'), 'utf8')).trim().split('\n').map((line: string) => JSON.parse(line));
  assert.ok(rows.length >= 2);
  for (const row of rows) assert.deepEqual([row.step, row.result, row.tag, row.firstPass, row.usd, row.model, row.team],
    ['review', 'fail', 'review-defect', false, 0.01, 'claude-haiku-5-5', 'team:price']);
  const {summarizeRuns} = await import('../backend/run-records.js');
  assert.equal(summarizeRuns(rows).success.rate, 0, 'no rejected task counts as a success');
  assert.ok(summarizeRuns(rows).costCoverage.minimumUsd > 0);
});

test('the approval log names the chosen model and the ROI counts every top call once, as the goal does', async t => {
  for (const verdict of ['approve', 'reject']) {
    const f = await fixture(t, {tasks: [work('price')], verdict: () => ({decision: verdict, reason: '확인했습니다.'})});
    const goal = await f.settled(await f.start(), verdict === 'approve' ? 'done' : 'failed');
    const logged = (await readFile(join(f.repo, 'data', 'approvals.jsonl'), 'utf8')).trim().split('\n').map((line: string) => JSON.parse(line));
    assert.deepEqual([...new Set(logged.map((row: any) => row.model))], ['claude-haiku-5-5']);
    const {body: roi} = await f.call('GET', '/api/roi');
    // The fake runner writes no team records, so what the goal spent beyond its task runs is all the ROI can hold.
    const tasks = new Set(f.fake.runs.map(run => run.task.id)).size;
    assert.equal(Number((goal.cost.usd - 0.1 * tasks).toFixed(9)), Number(roi.costCoverage.minimumUsd.toFixed(9)));
    assert.equal(roi.samples, verdict === 'approve' ? 0 : tasks, 'a top call is not a task');
  }
});

const verdicts = async (repo: string) => (await readFile(join(repo, 'data', 'teams', 'runs.jsonl'), 'utf8').catch(() => ''))
  .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.step === 'review');

test('a stop decided after an audit pause and a rejection by the user are recorded as failures', async t => {
  const audited = await fixture(t, {tasks: [work('price')], audit: {decision: 'stop'}, script: () => structuredClone(paused)});
  await audited.settled(await audited.start(), 'failed');
  const stopped = await verdicts(audited.repo);
  assert.ok(stopped.length);
  assert.ok(stopped.every(row => row.result === 'fail' && row.usd === 0.01), 'the deciding call and its cost');

  const f = await fixture(t, {tasks: [work('price')], verdict: () => ({decision: 'ask-user', reason: '방향을 확인해 주세요.'})});
  const id = await f.start(), waiting = await f.settled(id, 'needs-user');
  assert.deepEqual(await verdicts(f.repo), [], 'waiting for the user is not a failure');
  await f.call('POST', `/api/goals/${id}/tasks/${waiting.tasks[0].id}/decision`, {decision: 'reject', hash: waiting.tasks[0].hash});
  await f.settled(id, 'needs-user');
  assert.deepEqual((await verdicts(f.repo)).map(row => [row.result, row.agent, row.usd]), [['fail', null, null]], 'no call, no invented cost');
});

test('without a check command the result is unchecked, never applied, and counts as not verified', async t => {
  const f = await fixture(t, {tasks: [work('price')]});
  const created = await f.call('POST', '/api/goals', {tenant: 'tenant:main', text: '기능을 만들어 주세요'});
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const goal = await f.settled(created.body.id, 'unchecked');
  assert.deepEqual([goal.tasks[0].status, f.fake.runs[0].task.check], ['unchecked', []]);
  assert.match(f.fake.asked.find(a => a.properties.includes('decision'))!.prompt, /검사 없음/);
  assert.equal((await f.call('GET', '/api/roi')).body.success.rate ?? 0, 0);
});

test('orders, model changes and the diff of a running work go through the API', async t => {
  let release = () => {};
  const hold = new Promise<void>(resolve => {release = resolve;});
  const f = await fixture(t, {tasks: [work('price')], script: async () => {await hold; return {};}});
  const id = await f.start();
  for (let i = 0; i < 1500 && !f.fake.runs.length; i++) await delay(10);
  const task = f.fake.runs[0].task.id, path = `/api/goals/${id}`;
  assert.deepEqual((await f.call('GET', `${path}/tasks/${task}/changes`)).body, {hash: null, files: [], diff: '', truncated: false});
  const sent = await f.call('POST', `${path}/orders`, {role: 'role:price-dev', text: '색을 바꿔 주세요'});
  assert.deepEqual([sent.status, sent.body], [200, {delivered: true}]);
  assert.equal((await f.call('POST', `${path}/orders`, {role: 'role:nobody', text: '무엇'})).status, 400);
  assert.equal((await f.call('POST', `${path}/tasks/${task}/model`, {role: 'role:price-dev', model: 'claude-fable-5-2'})).status, 202);
  assert.ok(f.fake.orders.includes('model role:price-dev claude-fable-5-2'));
  assert.equal((await f.call('GET', path)).body.tasks[0].orders[0].delivered, true);
  release();
  await f.settled(id, 'done');
  const shown = (await f.call('GET', `${path}/tasks/${task}/changes`)).body;
  assert.deepEqual([shown.files, shown.truncated], [['src/price/index.mjs'], false]);
  assert.match(shown.diff, /^diff --git/);
  const late = await f.call('POST', `${path}/orders`, {role: 'role:price-dev', text: '더'});
  assert.deepEqual([late.status, late.body.code], [409, 'NOT_RUNNING']);
});

test('the land action keeps the result while a changed file is unsaved', async t => {
  let edit = () => {};
  const f = await fixture(t, {tasks: [work('price')], script: () => {edit(); return {};}});
  edit = () => f.write('src/price/index.mjs', 'typed by the user\n');
  const id = await f.start();
  const held = await f.settled(id, 'needs-user');
  assert.deepEqual(held.hold, {code: 'unsaved-files', files: ['src/price/index.mjs']});
  assert.equal(held.tasks[0].status, 'checked', 'merged into the work but not applied');
  assert.equal(await f.app().teams.busy(), true);
  await assert.rejects(f.app().teams.land(id), (error: any) => error.code === 'UNSAVED_FILES' && error.status === 409);
  f.git('checkout', '--', 'src/price/index.mjs');
  await f.app().teams.land(id);
  await f.settled(id, 'done');
  assert.equal(await f.app().teams.busy(), false);
  await assert.rejects(f.app().teams.land(id), (error: any) => error.code === 'NOT_HELD');
});

// A host runner as F6 behaves: members have a process number only while their CLI runs, and every session that
// ends is recorded as a pass.
function hostFake(end: () => Promise<Partial<RunState>>) {
  const states = new Map<string, RunState>(), runs: {id: string; resume: boolean}[] = [];
  let data = '';
  const host: HostRunner = {
    status(id) {
      const state = states.get(id);
      if (!state) throw Object.assign(Error('missing'), {code: 'ENOENT'});
      return structuredClone(state);
    },
    async run(task, resume = false) {
      runs.push({id: task.id, resume});
      mkdirSync(join(task.folder!, 'src', 'price'), {recursive: true});
      writeFileSync(join(task.folder!, 'src', 'price', 'index.mjs'), `by ${task.id}\n`);
      states.set(task.id, {status: 'running', agents: [{role: 'role:price-dev', cli: 'claude', model: 'claude-haiku-5-5', pid: 4321} as never]});
      const state: RunState = {status: 'pass', usage: {tokens: 5, usd: 0.01}, ...await end()};
      states.set(task.id, state);
      await appendRun(join(data, 'teams', 'runs.jsonl'), {...emptyUsage(), id: 'run:host_' + runs.length, task: task.id, tenant: 'tenant:main',
        team: 'team:price', performedBy: 'role:price-dev', agent: 'claude', model: 'claude-haiku-5-5', effort: null, step: 'implementation',
        startedAt: new Date().toISOString(), seconds: 1, toolCalls: null, result: 'pass', firstPass: null, rework: 0, tag: null,
        quality: 'partial', lessons: null, usd: null, usdSource: 'unknown'});
      return state;
    },
    stop() {},
  };
  return {host, runs, record: (repo: string) => {data = join(repo, 'data');}};
}
const onHost = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const current = (await f.call('GET', '/api/org')).body;
  current.org.tenants[0].teams[0].container = false;
  assert.equal((await f.call('PUT', '/api/org', {org: current.org, revision: current.revision})).status, 200);
};

test('a host agent shows as working, and its usage limit stops the goal instead of starting it again', async t => {
  let release = (_: Partial<RunState>) => {}, limited = true;
  const fake = hostFake(() => limited ? new Promise(resolve => {release = resolve;}) : Promise.resolve({}));
  const f = await fixture(t, {tasks: [work('price')], host: fake.host, command: async () => true});
  fake.record(f.repo);
  await onHost(f);
  const id = await f.start();
  const dev = async () => (await f.call('GET', `/api/goals/${id}`)).body.tasks[0]?.agents.find((a: any) => a.role === 'role:price-dev');
  for (let i = 0; i < 1500 && (await dev())?.status !== 'working'; i++) await delay(10);
  assert.equal((await dev()).status, 'working');
  assert.ok(!JSON.stringify((await f.call('GET', `/api/goals/${id}`)).body).includes('4321'), 'the process number stays inside');
  release({status: 'waiting', reason: 'AI 사용 한도에 도달했습니다. 나중에 재개하세요.'});
  const stopped = await f.settled(id, 'stopped');
  assert.deepEqual(stopped.limit, {resetsAt: null});
  assert.equal(fake.runs.length, 1);
  // A model changed now starts a new session under a new number, and the old one is not counted twice.
  const task = stopped.tasks[0].id;
  assert.equal((await f.call('POST', `/api/goals/${id}/tasks/${task}/model`, {role: 'role:price-dev', model: 'claude-fable-5-2'})).status, 202);
  limited = false;
  assert.equal((await f.call('POST', `/api/goals/${id}/resume`, {})).status, 202);
  const done = await f.settled(id, 'done');
  assert.deepEqual([fake.runs.length, fake.runs[1]!.resume, fake.runs[1]!.id !== task], [2, false, true]);
  // One plan and one summary, and the two sessions.
  assert.equal(done.cost.tokens, 2 * 15 + 10);
});

test('host sessions count as successes only after the check passed', async t => {
  for (const [check, passes, rate] of [[['node', '--test'], true, 1], [['node', '--test'], false, 0], [undefined, true, null]] as const) {
    const fake = hostFake(async () => ({}));
    const f = await fixture(t, {tasks: [work('price')], host: fake.host, command: async () => passes});
    fake.record(f.repo);
    await onHost(f);
    const created = await f.call('POST', '/api/goals', {tenant: 'tenant:main', text: '기능을 만들어 주세요', ...(check ? {check} : {})});
    await f.settled(created.body.id, !check ? 'unchecked' : passes ? 'done' : 'failed');
    const roi = (await f.call('GET', '/api/roi')).body;
    assert.equal(roi.success.rate, rate, JSON.stringify([check, passes, roi.success]));
  }
});
