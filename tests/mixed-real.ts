// Explicit disposable checks with real local models (stages a and g also use the Claude account); never part of npm test.
// Usage: npx tsx tests/mixed-real.ts a|b|c|d|e|f|g
// Every stage goes through the started app's project, goal and team routes. Only a stub planner replaces the paid
// coordinator in b to f, and f stands in two small scripts for the Claude and Codex programs. Nothing an agent
// wrote or said is printed: statuses, the app's own sentences, model names, tool names and times only.
import {mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, readdirSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile, execFileSync, spawn, spawnSync, type SpawnOptions} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import type {AcpEvent} from '../backend/acp-agent.js';
import {createGoalApi} from '../backend/goal-api.js';
import {createHostRunner} from '../backend/host-runner.js';
import {startWorld, type StartOptions} from '../backend/lifecycle.js';
import {prepareModel} from '../backend/local-models.js';
import {projectData} from '../backend/project-api.js';
import type {Ask} from '../backend/top-agent.js';

const ORNITH = 'ornith-1.5:9b', QWEN = 'qwen3.5-4b:q4_k_m', CLAUDE = 'claude-sonnet-5-6';
const WAIT = '다른 로컬 모델 작업이 끝나기를 기다립니다.';
const OLLAMA = 'http://127.0.0.1:11434';
const execute = promisify(execFile);
const began = Date.now(), at = () => Number(((Date.now() - began) / 1000).toFixed(1));
const say = (value: object) => console.log(JSON.stringify({t: at(), ...value}));
const root = mkdtempSync(join(tmpdir(), 'mixed-real-'));

// ---- The PC
type Loaded = {name: string; size: number; size_vram: number};
const loaded = async (): Promise<Loaded[]> => ((await (await fetch(OLLAMA + '/api/ps', {signal: AbortSignal.timeout(5000)})).json()) as {models: Loaded[]}).models;
const names = async (): Promise<string[]> => ((await (await fetch(OLLAMA + '/api/tags')).json()) as {models: {name: string}[]}).models.map(m => m.name);
const unload = async () => {
  for (const m of await loaded()) if (m.name.startsWith('aw32k-')) await fetch(OLLAMA + '/api/generate', {method: 'POST', body: JSON.stringify({model: m.name, keep_alive: 0, stream: false})});
  for (let n = 0; n < 60 && (await loaded()).length; n++) await delay(500);
};
const model = (name: string) => name.replace(/^aw32k-/, '').replace(/-[0-9a-f]{8}:[0-9a-f]{12}$/, '');
const gb = (bytes: number) => Number((bytes / 1e9).toFixed(2));
const shape = (models: Loaded[]) => models.map(m => ({model: model(m.name), sizeGB: gb(m.size), vramGB: gb(m.size_vram)})).sort((a, b) => a.model.localeCompare(b.model));
async function opencodes() {
  const script = "@(Get-CimInstance Win32_Process -Filter \"Name='opencode.exe'\" | ForEach-Object {[pscustomobject]@{pid=$_.ProcessId;start=$_.CreationDate.ToUniversalTime().ToString('o');service=($_.CommandLine -match '--service')}}) | ConvertTo-Json -Compress";
  const {stdout} = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true, timeout: 20000});
  const value = JSON.parse(stdout || '[]');
  return (Array.isArray(value) ? value : [value]) as {pid: number; start: string; service: boolean}[];
}
const gpu = async () => Number((await execute('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], {windowsHide: true, timeout: 10000})).stdout.trim());
async function ollamaCpuSeconds() {
  const script = "(Get-Process | Where-Object {$_.ProcessName -match '^(ollama|llama)'} | Measure-Object -Property CPU -Sum).Sum";
  return Number((await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true, timeout: 20000})).stdout.trim());
}
/** Loaded models whenever they change. */
function watchModels(): {seen: {t: number; models: ReturnType<typeof shape>}[]; stop(): void} {
  const seen: {t: number; models: ReturnType<typeof shape>}[] = [];
  let busy = false, last = '';
  const timer = setInterval(() => {
    if (busy) return; busy = true;
    void loaded().then(models => {const now = shape(models), text = JSON.stringify(now.map(m => [m.model, m.vramGB])); if (text !== last) {last = text; seen.push({t: at(), models: now});}})
      .catch(() => {}).finally(() => {busy = false;});
  }, 500);
  return {seen, stop: () => clearInterval(timer)};
}

// ---- Repositories and the app
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
/** The check lives outside every team's folder. Without arguments it checks every case. */
function repository(name: string, files: Record<string, string>, cases: Record<string, string>) {
  const repo = join(root, name); mkdirSync(join(repo, 'src'), {recursive: true});
  for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
  const check = "const cases={" + Object.entries(cases).map(([path, code]) => JSON.stringify(path) + ':async()=>{' + code + '}').join(',') + "};\n" +
    "const asked=process.argv.slice(2);for(const name of asked.length?asked:Object.keys(cases)){try{await cases[name]();}catch{process.exit(1);}}\n";
  writeFileSync(join(repo, 'check.mjs'), check);
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@localhost');
  git(repo, 'config', 'core.autocrlf', 'false'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'initial');
  return {repo, check, head: git(repo, 'rev-parse', 'HEAD')};
}
const passes = (repo: string) => spawnSync(process.execPath, ['check.mjs'], {cwd: repo, stdio: 'ignore', timeout: 30000}).status === 0;
const mustBe = (value: unknown, expected: unknown) => `const m=await import('./src/${String(value)}');if(m.value!==${JSON.stringify(expected)})throw 0;`;

type Plan = {summary: string; coverage: {request: string; tasks: string[]}[]; tasks: object[]};
const stub = (plan: (prompt: string) => Plan): Ask => async (_who, prompt, schema) => {
  const wanted = (schema as {properties: Record<string, unknown>}).properties;
  if ('tasks' in wanted) return {ok: true, value: plan(prompt)};
  if ('reason' in wanted) return {ok: true, value: {decision: 'approve', reason: '시험용 승인'}};
  if ('summary' in wanted && Object.keys(wanted).length === 1) return {ok: true, value: {summary: '시험용 요약'}};
  return {ok: false, reason: '시험에서 호출하지 않습니다.'};
};
const oneTask = (agents: {role: string; prompt: string}[], owns = ['src']): Plan =>
  ({summary: '작업', coverage: [{request: '작업', tasks: ['task:a']}], tasks: [{id: 'task:a', team: 'team:a', title: '작업', risk: 'low', difficulty: 'low', owns, after: [], agents}]});
const local = (id: string, model: string) => ({id, kind: 'worker', agent: 'opencode', model});
const organisation = (teams: object[], extra: {top?: object; limits?: object} = {}) => ({version: 1, tenants: [{id: 'tenant:a', name: '시험',
  topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude', ...extra.top}, ...(extra.limits ? {limits: extra.limits} : {}), teams}]});
const team = (id: string, owns: string[], members: object[], coordinator?: object) => ({id, name: id.slice(5), container: false, owns, members, ...(coordinator ? {coordinator} : {})});

const permissions: {t: number; kind: string; name: string | null; allowed: boolean; outside: boolean; inputPath: string; locations: number}[] = [];
/** Counted by tool: kind/name/answer. */
const asked = () => permissions.reduce<Record<string, number>>((all, p) => {const key = p.kind + '/' + (p.name ?? '-') + (p.allowed ? ' allowed' : ' refused'); all[key] = (all[key] ?? 0) + 1; return all;}, {});
/** Why a request was refused: where the path was and how it was given, never the path. */
const refusals = () => permissions.filter(p => !p.allowed);
const noted = (e: AcpEvent) => {if (e.type === 'permission') {const {type: _, ...rest} = e; permissions.push({t: at(), ...rest});}};
async function app(options: Partial<StartOptions>) {
  const appData = join(root, 'app');
  const world = await startWorld({port: 0, appData, approvalDataRoot: join(root, 'approval'), approvalEndpointRoot: join(root, 'endpoint'), onboarding: {gate: false},
    acpEvent: noted, ...options});
  const {token} = await (await fetch(world.url + '/api/bootstrap')).json() as {token: string};
  async function project(name: string, repo: string, org: object) {
    const added = await world.runtime.addProject({name, rootCwd: repo});
    const call = async (method: string, suffix: string, body?: unknown): Promise<any> => {
      const response = await fetch(world.url + '/api/projects/' + added.id + suffix, {method, headers: {Origin: world.url, 'x-agent-world-token': token, 'content-type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)})});
      const value = await response.json();
      if (!response.ok) throw Error('request refused: ' + JSON.stringify(value));
      return value;
    };
    await call('PUT', '/org', {revision: null, org});
    const data = projectData(appData, added.id);
    return {
      call,
      start: async (text: string) => (await call('POST', '/goals', {tenant: 'tenant:a', text, check: [process.execPath, 'check.mjs']})).id as string,
      view: (goal: string) => call('GET', '/goals/' + goal),
      /** Which files each task's own check names, and how the combined result was checked. */
      checks: (goal: string) => {
        const state = JSON.parse(readFileSync(join(data, 'goals', goal.slice(5) + '.json'), 'utf8'));
        return {replanned: !!state.replanned, repaired: !!state.repaired, combined: state.landed?.check ?? null, tasks: state.rows.map((r: any) =>
          ({team: r.team, status: r.status, narrowedTo: r.check ? r.check.slice(state.check.length) : null}))};
      },
      records: () => {
        const files = [join(data, 'teams', 'runs.jsonl'), ...(existsSync(join(data, 'goals')) ? readdirSync(join(data, 'goals')).filter(f => f.endsWith('.runs.jsonl')).map(f => join(data, 'goals', f)) : [])];
        return files.filter(existsSync).flatMap(f => readFileSync(f, 'utf8').trim().split('\n')).filter(Boolean).map(line => {
          const r = JSON.parse(line); return {role: r.performedBy, agent: r.agent, model: r.model, effort: r.effort, step: r.step, result: r.result, seconds: r.seconds, startedAt: r.startedAt, usd: r.usd};
        });
      },
    };
  }
  return {world, project};
}
type Project = Awaited<ReturnType<Awaited<ReturnType<typeof app>>['project']>>;
const ENDED = ['done', 'unchecked', 'failed', 'stopped', 'needs-user'];
/** Follows a goal to its end, noting what the view showed on the way. */
async function follow(project: Project, goal: string, label: string, minutes = 20) {
  let last = '';
  for (const until = Date.now() + minutes * 60000; Date.now() < until;) {
    const view = await project.view(goal);
    const now = {goal: view.status, reason: view.reason, tasks: view.tasks.map((t: any) => ({status: t.status, reason: t.reason,
      agents: t.agents.map((a: any) => ({role: a.role, status: a.status, doing: a.doing}))}))};
    const text = JSON.stringify(now);
    if (text !== last) {last = text; say({label, view: now});}
    if (ENDED.includes(view.status)) return view;
    await delay(500);
  }
  throw Error('goal did not end');
}
const outcome = (repo: {repo: string; head: string; check: string}) => ({headMoved: git(repo.repo, 'rev-parse', 'HEAD') !== repo.head,
  clean: git(repo.repo, 'status', '--porcelain') === '', checkUnchanged: readFileSync(join(repo.repo, 'check.mjs'), 'utf8') === repo.check, checkPassesOnUserBranch: passes(repo.repo)});

// ---- Stages
const stages: Record<string, () => Promise<unknown>> = {
  // A Claude coordinator, an Ornith coder and a Qwen summariser.
  async a() {
    const files = {'src/price.mjs': 'export const total = (price, count) => price + count;\n', 'src/label.mjs': "export const label = (name, id) => id + ': ' + name;\n"};
    const cases = {'src/price.mjs': "const m=await import('./src/price.mjs');if(m.total(7,3)!==21||m.total(5,0)!==0)throw 0;",
      'src/label.mjs': "const m=await import('./src/label.mjs');if(m.label('kim',4)!=='kim: 4')throw 0;"};
    const repo = repository('mixed', files, cases);
    // The check fails at the start and with only one of the two files fixed.
    const fixed = {'src/price.mjs': 'export const total = (price, count) => price * count;\n', 'src/label.mjs': "export const label = (name, id) => name + ': ' + id;\n"};
    const proof = [passes(repo.repo)];
    for (const [path, text] of Object.entries(fixed)) {writeFileSync(join(repo.repo, path), text); proof.push(passes(repo.repo)); writeFileSync(join(repo.repo, path), files[path as keyof typeof files]);}
    say({stage: 'a', checkPassesAtBaseAndWithOneFileFixed: proof});
    const low = {model: CLAUDE, effort: 'low'};
    const {world, project} = await app({});
    const watch = watchModels();
    try {
      const p = await project('mixed', repo.repo, organisation([team('team:a', ['src'], [local('role:coder', ORNITH), local('role:summary', QWEN)],
        {id: 'role:lead', kind: 'team-coordinator', agent: 'claude', ...low})], {top: low}));
      const goal = await p.start('src/price.mjs의 total(price, count)는 price 곱하기 count여야 하고, src/label.mjs의 label(name, id)는 "이름: 번호" 순서여야 합니다. ' +
        '과제는 하나만 만드세요. 작업자 role:coder가 두 파일을 모두 고치고, 작업자 role:summary는 파일을 고치지 않고 두 파일을 읽어 무엇을 하는 코드인지 한 문단으로 요약합니다. role:summary를 반드시 과제에 넣고 role:coder 다음에 두세요.');
      const view = await follow(p, goal, 'a', 30);
      say({stage: 'a', status: view.status, reason: view.reason, ...outcome(repo), ...p.checks(goal), records: p.records(), models: watch.seen, permissions: asked(), refusals: refusals()});
    } finally {watch.stop(); await world.close();}
  },

  // Local workers in a row, both ways: Ornith, Qwen, Ornith.
  async b() {
    const baseline: Record<string, unknown> = {};
    for (const name of [ORNITH, QWEN]) {await unload(); await prepareModel(name); baseline[name] = shape(await loaded());}
    await unload();
    say({stage: 'b', baseline});
    const repo = repository('row', {'src/a.mjs': 'export const value = 1;\n', 'src/b.mjs': 'export const value = 1;\n'}, {'src/a.mjs': mustBe('a.mjs', 2), 'src/b.mjs': mustBe('b.mjs', 3)});
    const plan = oneTask([{role: 'role:first', prompt: 'src/a.mjs의 value를 2로 바꾸세요. 다른 파일은 고치지 마세요.'},
      {role: 'role:middle', prompt: 'src/a.mjs를 읽고 한 문장으로 알려 주세요. 파일은 고치지 마세요.'},
      {role: 'role:last', prompt: 'src/b.mjs의 value를 3으로 바꾸세요. 다른 파일은 고치지 마세요.'}]);
    const {world, project} = await app({providers: [], goals: deps => createGoalApi({...deps, ask: stub(() => plan)})});
    const watch = watchModels();
    try {
      const p = await project('row', repo.repo, organisation([team('team:a', ['src'], [local('role:first', ORNITH), local('role:middle', QWEN), local('role:last', ORNITH)])]));
      const view = await follow(p, await p.start('두 값을 고치세요.'), 'b');
      const records = p.records();
      // What was loaded near the end of each worker's own turn.
      const during = records.map(r => {const end = (Date.parse(r.startedAt) - began) / 1000 + r.seconds;
        return {role: r.role, model: r.model, result: r.result, seconds: r.seconds, loaded: watch.seen.filter(s => s.t <= end).at(-1)?.models};});
      say({stage: 'b', status: view.status, reason: view.reason, ...outcome(repo), during, timeline: watch.seen, permissions: asked()});
    } finally {watch.stop(); await world.close();}
  },

  // Two projects ask for the local model at once.
  async c() {
    const plan = oneTask([{role: 'role:dev', prompt: 'src/a.mjs의 value를 2로 바꾸세요.'}]);
    const {world, project} = await app({providers: [], goals: deps => createGoalApi({...deps, ask: stub(() => plan)})});
    const watch = watchModels();
    try {
      const made: {repo: ReturnType<typeof repository>; p: Project}[] = [];
      for (const name of ['one', 'two']) {
        const repo = repository(name, {'src/a.mjs': 'export const value = 1;\n'}, {'src/a.mjs': mustBe('a.mjs', 2)});
        made.push({repo, p: await project(name, repo.repo, organisation([team('team:a', ['src'], [local('role:dev', ORNITH)])]))});
      }
      const goals: string[] = [];
      for (const {p} of made) goals.push(await p.start('값을 고치세요.'));
      const views = await Promise.all(made.map(({p}, i) => follow(p, goals[i]!, 'c' + (i + 1))));
      say({stage: 'c', results: made.map(({repo, p}, i) => ({status: views[i].status, reason: views[i].reason, ...outcome(repo), records: p.records()})), models: watch.seen, permissions: asked()});
    } finally {watch.stop(); await world.close();}
  },

  // A wrong answer and a check that always fails: neither may pass or be merged.
  async d() {
    const plan = (prompt: string) => oneTask([{role: 'role:dev', prompt: prompt.includes('WRONG_CASE') ? "src/a.mjs의 value를 99로 바꾸세요." : 'src/a.mjs의 value를 2로 바꾸세요.'}]);
    const {world, project} = await app({providers: [], goals: deps => createGoalApi({...deps, ask: stub(plan)})});
    try {
      for (const [name, goal, check] of [['wrong-answer', 'WRONG_CASE 값을 고치세요.', mustBe('a.mjs', 2)], ['failing-check', 'FAILING_CHECK 값을 고치세요.', 'throw 0;']] as const) {
        const repo = repository(name, {'src/a.mjs': 'export const value = 1;\n'}, {'src/a.mjs': check});
        const p = await project(name, repo.repo, organisation([team('team:a', ['src'], [local('role:dev', ORNITH)])]));
        const view = await follow(p, await p.start(goal), name);
        say({stage: 'd', case: name, status: view.status, reason: view.reason, tasks: view.tasks.map((t: any) => ({status: t.status, reason: t.reason})), ...outcome(repo),
          userFileUnchanged: readFileSync(join(repo.repo, 'src', 'a.mjs'), 'utf8') === 'export const value = 1;\n', sessions: p.records().map(r => r.result), permissions: asked()});
      }
    } finally {await world.close();}
  },

  // Stop while the model is writing. Ornith is partly on the CPU here: about 40 percent of the card while it writes, under 10 idle.
  async e() {
    const plan = (prompt: string) => prompt.includes('LONG_CASE')
      ? oneTask([{role: 'role:dev', prompt: 'src/story.txt 파일에 1번부터 400번까지 번호를 붙인 서로 다른 긴 문장을 모두 직접 써서 저장하세요. 생략하지 마세요.'}])
      : oneTask([{role: 'role:dev', prompt: 'src/a.mjs의 value를 2로 바꾸세요.'}]);
    const {world, project} = await app({providers: [], goals: deps => createGoalApi({...deps, ask: stub(plan)})});
    try {
      const long = repository('long', {'src/story.txt': '\n'}, {'src/story.txt': "const fs=await import('node:fs');if(fs.readFileSync('src/story.txt','utf8').split('\\n').length<400)throw 0;"});
      const p = await project('long', long.repo, organisation([team('team:a', ['src'], [local('role:dev', ORNITH)])]));
      const before = await opencodes();
      const goal = await p.start('LONG_CASE 긴 글을 쓰세요.');
      const added = async () => (await opencodes()).filter(now => !before.some(old => old.pid === now.pid && old.start === now.start));
      let running: Awaited<ReturnType<typeof opencodes>> = [], busy = 0; const samples: number[] = [];
      for (let n = 0; n < 600 && busy < 5; n++) {
        running = await added();
        if (running.length) {const use = await gpu(); samples.push(use); busy = use >= 25 ? busy + 1 : 0;}
        if (ENDED.includes((await p.view(goal)).status)) break;
        await delay(700);
      }
      say({stage: 'e', generating: busy >= 5, opencodeProcesses: running.length, services: running.filter(x => x.service).length, gpuPercentBeforeStop: samples.slice(-8), cpuSecondsIn5s: await (async () => {const one = await ollamaCpuSeconds(); await delay(5000); return Number((await ollamaCpuSeconds() - one).toFixed(1));})()});
      if (busy < 5) return;
      const stoppedAt = Date.now();
      await p.call('POST', '/goals/' + goal + '/stop', {});
      let goneAfter: number | null = null;
      for (let n = 0; n < 60 && goneAfter === null; n++) {if (!(await added()).length) goneAfter = (Date.now() - stoppedAt) / 1000; else await delay(500);}
      const after: {s: number; gpu: number}[] = [];
      for (let n = 0; n < 10; n++) {after.push({s: Number(((Date.now() - stoppedAt) / 1000).toFixed(1)), gpu: await gpu()}); await delay(1000);}
      const one = await ollamaCpuSeconds(); await delay(5000); const cpu = Number((await ollamaCpuSeconds() - one).toFixed(1));
      const view = await p.view(goal);
      say({stage: 'e', status: view.status, reason: view.reason, opencodeGoneAfterSeconds: goneAfter, leftProcesses: (await added()).length, gpuPercentAfterStop: after,
        cpuSecondsIn5sAfterStop: cpu, stillLoaded: shape(await loaded()), ...outcome(long)});
      const next = repository('next', {'src/a.mjs': 'export const value = 1;\n'}, {'src/a.mjs': mustBe('a.mjs', 2)});
      const q = await project('next', next.repo, organisation([team('team:a', ['src'], [local('role:dev', ORNITH)])]));
      const done = await follow(q, await q.start('값을 고치세요.'), 'next');
      say({stage: 'e', next: done.status, ...outcome(next), leftProcesses: (await added()).length, permissions: asked()});
    } finally {await world.close();}
  },

  // Do a Claude, a Codex and a local team work at the same time? Claude and Codex are stand-in scripts.
  async f() {
    const fake = join(root, 'fake-cli.mjs');
    writeFileSync(fake, `import {writeFileSync} from 'node:fs';
const args=process.argv.slice(2),claude=args.includes('--session-id'),send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
process.stdin.resume();process.stdin.on('data',()=>{});process.stdin.on('end',()=>setTimeout(()=>{
 const session=claude?args[args.indexOf('--session-id')+1]:'fake-codex-session';
 send(claude?{type:'system',subtype:'init',session_id:session}:{type:'thread.started',thread_id:session});
 writeFileSync(claude?'src/claude/a.mjs':'src/codex/a.mjs','export const value = 2;\\n');
 send(claude?{type:'result',subtype:'success',is_error:false,session_id:session,usage:{input_tokens:1,output_tokens:1},total_cost_usd:0}:{type:'turn.completed',usage:{input_tokens:1,output_tokens:1,cached_input_tokens:0}});
},25000));
`);
    const spans: {who: string; from: number; to?: number}[] = [];
    const starting = ((file: string, args: string[], options: SpawnOptions) => {
      const who = args.includes('--session-id') ? 'claude (stand-in)' : args[0] === 'exec' ? 'codex (stand-in)' : 'local (real)';
      const child = who === 'local (real)' ? spawn(file, args, options) : spawn(process.execPath, [fake, ...args], options);
      const span: {who: string; from: number; to?: number} = {who, from: at()}; spans.push(span); child.once('close', () => {span.to = at();});
      return child;
    }) as typeof spawn;
    // A replan asks only for what was lost: a stand-in given a finished task again would change nothing and fail.
    const planned = (ids: string[]): Plan => ({summary: '작업', coverage: [{request: '작업', tasks: ids.map(id => 'task:' + id)}], tasks: ids.map(id =>
      ({id: 'task:' + id, team: 'team:' + id, title: id, risk: 'low', difficulty: 'low', owns: ['src/' + id], after: [],
        agents: [{role: 'role:' + id, prompt: `src/${id}/a.mjs의 value를 2로 바꾸세요.`}]}))});
    const all = ['claude', 'codex', 'local'];
    // The lost tasks are listed under this heading of the planner's prompt.
    const plan = (prompt: string) => planned(prompt.includes('[다시 계획]') ? all.filter(id => prompt.split('[대신할 과제')[1]?.includes('"team:' + id + '"')) : all);
    const {world, project} = await app({providers: [], goals: deps => createGoalApi({...deps, ask: stub(plan),
      host: createHostRunner({data: join(deps.data!, 'teams'), spawn: starting, acpEvent: noted, prepareLocal: name => prepareModel(name), folder: task => task.folder!,
        providers: async () => [{id: 'claude-code', file: 'stand-in', args: []}, {id: 'codex', file: 'stand-in', args: []}] as never})})});
    try {
      const files = Object.fromEntries(['claude', 'codex', 'local'].map(id => [`src/${id}/a.mjs`, 'export const value = 1;\n']));
      for (const path of Object.keys(files)) mkdirSync(join(root, 'three', path, '..'), {recursive: true});
      // The stub plan gives no task a narrower check, so each folder runs the whole one: it only rejects a broken value,
      // and the three new values are read from the user's branch afterwards.
      const repo = repository('three', files, Object.fromEntries(['claude', 'codex', 'local'].map(id => [`src/${id}/a.mjs`, `const m=await import('./src/${id}/a.mjs');if(![1,2].includes(m.value))throw 0;`])));
      const worker = (id: string, agent: string, model?: string) => team('team:' + id, ['src/' + id], [{id: 'role:' + id, kind: 'worker', agent, ...(model ? {model} : {})}]);
      const p = await project('three', repo.repo, organisation([worker('claude', 'claude'), worker('codex', 'codex'), worker('local', 'opencode', ORNITH)], {limits: {teamsRunning: 3}}));
      const view = await follow(p, await p.start('세 값을 고치세요.'), 'f');
      const first = ['claude (stand-in)', 'codex (stand-in)', 'local (real)'].map(who => spans.find(s => s.who === who)!);
      const overlap = Math.min(...first.map(s => s.to ?? 0)) - Math.max(...first.map(s => s.from));
      say({stage: 'f', status: view.status, reason: view.reason, tasks: view.tasks.map((t: any) => ({role: t.agents[0].role, status: t.status, reason: t.reason})), ...outcome(repo), changed: Object.keys(files).filter(path => readFileSync(join(repo.repo, path), 'utf8').includes('= 2')).length, spans, secondsAllThreeRanTogether: Number(overlap.toFixed(1)), permissions: asked()});
    } finally {await world.close();}
  },

  // One goal split over two teams without a container: a Claude team and a team with an Ornith coder. The whole
  // check needs both parts. check.mjs is like a usual test command: every test without arguments, otherwise only the
  // test files named. The assertions it runs are its own, outside every team's folder.
  async g() {
    const files: Record<string, string> = {'src/price/price.mjs': 'export const total = (price, count) => price + count;\n',
      'src/price/price.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {total} from './price.mjs';\ntest('total', () => {assert.equal(total(7, 3), 21); assert.equal(total(5, 0), 0);});\n",
      'src/label/label.mjs': "export const label = (name, id) => id + ': ' + name;\n",
      'src/label/label.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {label} from './label.mjs';\ntest('label', () => {assert.equal(label('kim', 4), 'kim: 4');});\n"};
    const tests = ['src/price/price.test.mjs', 'src/label/label.test.mjs'] as const;
    const cases = {[tests[0]]: "const m=await import('./src/price/price.mjs');if(m.total(7,3)!==21||m.total(5,0)!==0)throw 0;",
      [tests[1]]: "const m=await import('./src/label/label.mjs');if(m.label('kim',4)!=='kim: 4')throw 0;"};
    for (const path of Object.keys(files)) mkdirSync(join(root, 'split', path, '..'), {recursive: true});
    const repo = repository('split', files, cases);
    const fixed = {'src/price/price.mjs': 'export const total = (price, count) => price * count;\n', 'src/label/label.mjs': "export const label = (name, id) => name + ': ' + id;\n"};
    // [whole check, price's test only, label's test only], proven before any paid call.
    const run = () => [[], [tests[0]], [tests[1]]].map(named => spawnSync(process.execPath, ['check.mjs', ...named], {cwd: repo.repo, stdio: 'ignore', timeout: 30000}).status === 0);
    const proof = [run()];
    for (const [path, text] of Object.entries(fixed)) {writeFileSync(join(repo.repo, path), text); proof.push(run()); writeFileSync(join(repo.repo, path), files[path]!);}
    for (const [path, text] of Object.entries(fixed)) writeFileSync(join(repo.repo, path), text);
    proof.push(run());
    for (const path of Object.keys(fixed)) writeFileSync(join(repo.repo, path), files[path]!);
    say({stage: 'g', checkAtBase_priceFixed_labelFixed_bothFixed: proof, clean: git(repo.repo, 'status', '--porcelain') === ''});
    if (JSON.stringify(proof) !== JSON.stringify([[false, false, false], [false, true, false], [false, false, true], [true, true, true]])) throw Error('the fixture does not prove what it should');
    const low = {model: CLAUDE, effort: 'low'};
    const {world, project} = await app({});
    const watch = watchModels();
    try {
      const p = await project('split', repo.repo, organisation([
        team('team:price', ['src/price'], [{id: 'role:price', kind: 'worker', agent: 'claude', ...low}]),
        team('team:label', ['src/label'], [local('role:coder', ORNITH)], {id: 'role:lead', kind: 'team-coordinator', agent: 'claude', ...low})], {top: low}));
      const goal = await p.start('src/price/price.mjs의 total(price, count)는 price 곱하기 count여야 하고, src/label/label.mjs의 label(name, id)는 "이름: 번호" 순서여야 합니다. ' +
        'price 팀과 label 팀에 과제를 하나씩 주고, 각 팀은 자기 파일만 고칩니다.');
      const view = await follow(p, goal, 'g', 30);
      say({stage: 'g', status: view.status, reason: view.reason, ...outcome(repo), ...p.checks(goal), records: p.records(), models: watch.seen, permissions: asked(), refusals: refusals()});
    } finally {watch.stop(); await world.close();}
  },
};

async function main() {
  const stage = stages[process.argv[2] ?? ''];
  if (!stage) throw Error('usage: mixed-real.ts a|b|c|d|e|f|g');
  // Another user of the model server (a chat check) may be running: wait for an empty server first.
  for (let n = 0; (await loaded()).length; n++) {if (n > 180) throw Error('another local model stayed in use'); await delay(5000);}
  const before = await names();
  try {await stage();}
  finally {
    try {
      await unload();
      // Only names the app made during this run.
      for (const name of await names()) if (name.startsWith('aw32k-') && !before.includes(name)) await fetch(OLLAMA + '/api/delete', {method: 'DELETE', body: JSON.stringify({model: name})});
      say({cleanup: true, models: await names(), loaded: (await loaded()).length, opencodeProcesses: (await opencodes()).length});
    } finally {rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});}
  }
}
main().then(() => process.exit(0), error => {console.error(error instanceof Error ? error.message : 'check could not finish'); process.exit(1);});
