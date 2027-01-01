import {randomUUID} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {mkdir, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {configuredTask, createRunner, type Task, type TeamRunner} from './agent-runner.js';
import {createGoalApi, type GoalApi, type ProjectSettings} from './goal-api.js';
import {judgedRuns, landingFolder, type HostRunner} from './coordinator.js';
import {createHostRunner,type Deps as HostDeps} from './host-runner.js';
import {identifier} from './agent-runner-cli.js';
import {readOrg} from './org-store.js';
import {summarizeRuns, validateRun, type RunRecord} from './run-records.js';
import {effectiveLimits, validateOrg} from '../shared/org.mjs';
import {tokenEquals} from './token-compare.js';
import type {GoalStatus} from '../shared/app-api.js';

type Runner = Pick<TeamRunner, 'run' | 'status' | 'stop' | 'model'>;
type State = ReturnType<TeamRunner['status']>;
type Run = {id: string; stopping: boolean; done: Promise<void>; tick?: ReturnType<typeof setInterval>};
type Announce = (id: string, status: string) => void;
class Reply extends Error {constructor(readonly status: number, message: string) {super(message);}}

const file = /^([a-zA-Z0-9][a-zA-Z0-9_-]*)\.json$/;
// Only fixed Korean messages leave the server. Anything with a path or an English system error does not.
const plain = (text: unknown, fallback = '과제 실행에 실패했습니다. 과제와 실행 상태를 확인하세요.') =>
  typeof text === 'string' && /^(?:CPU |Codex )?[가-힣][가-힣A-Za-z0-9 .,?·()-]{0,300}$/.test(text) ? text : fallback;
const taskId = (id: unknown): id is string => typeof id === 'string' && id.startsWith('task:') && identifier(id.slice(5));
const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : null;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key)))
    throw new Reply(400, '요청 항목을 확인하세요.');
  return value as Record<string, unknown>;
}

// teamsRunning is deliberately absent: without an organisation file it would let a caller lift that limit.
function submitted(value: unknown): Task {
  const task = fields(value, ['id', 'tenant', 'team', 'base', 'owns', 'check', 'agents', 'limits', 'size', 'accounts']);
  if (!taskId(task.id) || !Array.isArray(task.agents) || !task.agents.length) throw new Reply(400, '과제와 에이전트 구성을 확인하세요.');
  for (const agent of task.agents) fields(agent, ['role', 'cli', 'model', 'prompt', 'account', 'handoff']);
  for (const [name, keys] of [['limits', ['tokens', 'usd', 'taskMs', 'callMs']], ['size', ['cpus', 'memoryGB']]] as const) {
    if (task[name] === undefined) continue;
    for (const n of Object.values(fields(task[name], [...keys]))) {
      if (n !== null && !(number(n) !== null && (n as number) > 0)) throw new Reply(400, '한도와 크기는 양수로 입력하세요.');
    }
  }
  return task as unknown as Task;
}

// goals: the goal routes share this server's runner. Callers that inject a partial runner get none.
export function createTeamApi({repo, data=join(repo,'data'), admissionData=data, runner: injected, stopWaitMs = 20000, goals: makeGoals = injected ? undefined : createGoalApi,
  host, settings,prepareLocal,acpEvent}: {repo: string; data?:string; admissionData?:string; runner?: Runner; stopWaitMs?: number; goals?: typeof createGoalApi;
  host?: HostRunner; settings?: () => ProjectSettings | undefined;prepareLocal?:HostDeps['prepareLocal'];acpEvent?:HostDeps['acpEvent']}) {
  const tasks = join(data, 'team-tasks'), teams = join(data, 'teams');
  const orgFile = join(data, 'org', 'org.json');
  // One runner per server: it holds the verified patches that the later approval step applies.
  let instance = injected, goals: GoalApi | undefined;
  const runner = () => instance ??= createRunner(repo, {data,admissionData,audit: goals?.audit, judge: goals?.judge});
  // Teams without a container run on this PC, only ever in the folder landing made for the task.
  goals = makeGoals?.({repo,data, runner: () => runner() as TeamRunner, settings, prepareModel: prepareLocal, landingDir: landingFolder(repo, admissionData),
    host: host ?? (injected ? undefined : createHostRunner({data: join(data, 'teams'),prepareLocal,acpEvent, folder: task => {
      if (!task.folder) throw Error('작업 폴더가 없습니다.');
      return task.folder;
    }}))});
  // Keys are lower case because Windows file names ignore case.
  const running = new Map<string, Run>(), failures = new Map<string, {id: string; reason: string}>();
  let announce: Announce = () => {}, closed = false, closing: Promise<void> | undefined;

  const peek = (id: string): State | undefined => {
    try {return runner().status(id);}
    catch (error) {if (missing(error)) return; throw error;}
  };
  const taskFile = (id: string) => join(tasks, id.slice(5) + '.json');
  const saved = async (id: string): Promise<Task | undefined> => {
    try {return JSON.parse(await readFile(taskFile(id), 'utf8'));}
    catch (error) {if (missing(error)) return; throw error;}
  };
  async function keep(task: Task) {
    await mkdir(tasks, {recursive: true, mode: 0o700});
    const temp = taskFile(task.id) + '.' + randomUUID() + '.tmp';
    await writeFile(temp, JSON.stringify(task), {mode: 0o600, flush: true});
    await rename(temp, taskFile(task.id));
  }

  // Built field by field so that prompts, sessions, sandbox names and new runner fields stay inside.
  async function view(id: string) {
    const key = id.toLowerCase(), active = running.get(key), failure = failures.get(key);
    let state: State | undefined, unreadable = false, task: Task | undefined;
    try {state = peek(id);} catch {unreadable = true;}
    try {task = await saved(id);} catch {unreadable = true;}
    if (!state && !task && !active && !failure && !unreadable) return;
    // A failed launch overrides only a missing or unfinished saved state, never a recorded result such as pass.
    const status = active ? 'running' : unreadable || (failure && (!state || state.status === 'running')) ? 'failed' : state?.status ?? 'stopped';
    const reason = active ? (active.stopping ? '정지를 요청했습니다.' : '') : failure?.reason ??
      (unreadable ? '과제 상태를 읽을 수 없습니다.' : state ? state.reason && plain(state.reason, '과제 상태를 확인하세요.') : '시작하지 못한 과제입니다.');
    return {
      id, team: task?.team ?? null, status, reason: reason || null,
      agents: (state?.agents ?? task?.agents ?? []).map((a: Partial<State['agents'][number]>) => ({
        role: a.role, cli: a.cli, model: a.model, account: a.account ?? null, notice: a.notice ? plain(a.notice, '안내를 확인하세요.') : null,
        rates: Object.fromEntries((['five_hour', 'seven_day'] as const).flatMap(window => {
          const rate = a.rates?.[window];
          return rate ? [[window, {utilization: number(rate.utilization), resetsAt: number(rate.resetsAt)}]] : [];
        })),
      })),
      usage: state?.usage ? {tokens: number(state.usage.tokens), usd: number(state.usage.usd), partial: !!state.usage.partial} : null,
    };
  }

  async function list() {
    const known = new Map<string, string>();
    for (const folder of [teams, tasks]) {
      let names: string[] = [];
      try {names = await readdir(folder);} catch (error) {if (!missing(error)) throw error;}
      for (const name of names) {
        const id = 'task:' + (file.exec(name)?.[1] ?? '');
        if (taskId(id)) known.set(id.toLowerCase(), id);
      }
    }
    for (const [key, {id}] of [...failures, ...running]) known.set(key, id);
    return (await Promise.all([...known.values()].sort().map(view))).filter(Boolean);
  }

  // runner.stop only works once the run has saved "running", and run() clears earlier requests. Repeat until it ends.
  function halt(run: Run) {
    run.stopping = true;
    const send = () => {try {runner().stop(run.id);} catch {}};
    send();
    run.tick ??= setInterval(send, 100);
  }

  // Resolves once the run has been started; the run itself continues in the background.
  function launch(id: string, prepare: () => Promise<{task: Task; resume: boolean}>) {
    const key = id.toLowerCase();
    if (closed) throw new Reply(503, '서버를 종료하는 중입니다.');
    if (running.has(key)) throw new Reply(409, '이미 실행 중인 과제입니다.');
    const run: Run = {id, stopping: false, done: Promise.resolve()};
    running.set(key, run);
    const settle = () => {clearInterval(run.tick); running.delete(key);};
    return new Promise<void>((accept, reject) => {
      run.done = (async () => {
        let job: {task: Task; resume: boolean};
        try {
          job = await prepare();
          if (closed || run.stopping) throw new Reply(409, '시작하기 전에 정지했습니다.');
        } catch (error) {
          settle();
          reject(error instanceof Reply ? error : new Reply(400, plain((error as Error)?.message, '과제 설정을 확인하세요.')));
          return;
        }
        failures.delete(key);
        let status = 'failed';
        try {
          const result = runner().run(job.task, job.resume);
          accept();
          announce(id, 'running');
          status = (await result).status;
        } catch (error) {
          failures.set(key, {id, reason: plain((error as Error)?.message)});
          accept();
        }
        settle();
        announce(id, (await view(id).catch(() => undefined))?.status ?? status);
      })();
    });
  }

  // Token and dollar limits come from the organisation file, so nothing paid starts without one.
  async function limited(task: Task) {
    if (!(await readOrg(orgFile)).org) throw new Reply(409, '조직 설정 파일이 없어 실행할 수 없습니다. 팀 한도를 먼저 설정하세요.');
    return configuredTask(repo, task, data);
  }

  async function orgView() {
    const {org, revision} = await readOrg(orgFile);
    return {org, revision,
      limits: Object.fromEntries((org?.tenants ?? []).flatMap(t => t.teams.map(team => [team.id, effectiveLimits(org!, team.id)]))),
      warnings: org ? validateOrg(org).warnings : []};
  }

  // A line that cannot be read is counted, never guessed.
  async function recorded(file: string) {
    let text = '', skipped = 0;
    try {text = await readFile(file, 'utf8');} catch (error) {if (!missing(error)) throw error;}
    const runs: RunRecord[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {const run: unknown = JSON.parse(line); validateRun(run); runs.push(run as RunRecord);}
      catch {skipped++;}
    }
    return {runs, skipped};
  }

  async function roi(params: URLSearchParams) {
    const values = params.getAll('hourlyValue'), hourly = values.length ? Number(values[0]) : undefined;
    if (values.length > 1 || (hourly !== undefined && !(Number.isFinite(hourly) && hourly > 0))) throw new Reply(400, '시간당 가치는 양수로 입력하세요.');
    const team = await recorded(join(teams, 'runs.jsonl')), goals = join(data, 'goals');
    let names: string[] = [];
    try {names = await readdir(goals);} catch (error) {if (!missing(error)) throw error;}
    // Top coordinator calls are kept with their goal. A refused one was already copied into its task.
    const copied = new Set(team.runs.map(r => r.id)), top: RunRecord[] = [];
    let skipped = team.skipped;
    for (const name of names.filter(name => name.endsWith('.runs.jsonl'))) {
      const found = await recorded(join(goals, name));
      skipped += found.skipped;
      top.push(...found.runs.filter(r => !copied.has(r.id.replace('run:goal_', 'run:verdict_'))));
    }
    const saved = await Promise.all(names.filter(name => /^[a-z0-9][a-z0-9-]*\.json$/.test(name))
      .map(name => readFile(join(goals, name), 'utf8').then(text => JSON.parse(text) as unknown).catch(() => null)));
    team.runs = judgedRuns(saved.filter(goal => goal !== null), team.runs);
    const summary = summarizeRuns(team.runs, hourly);
    const usd = Number(top.reduce((sum, r) => sum + (r.usd ?? 0), 0).toFixed(12));
    summary.costCoverage.minimumUsd += usd;
    const successes = summary.success.samples * (summary.success.rate ?? 0);
    const known = [...team.runs, ...top].some(r => r.usd !== null);
    summary.costPerSuccess = successes && known ? summary.costCoverage.minimumUsd / successes : null;
    summary.breakEvenMinutes = summary.costPerSuccess !== null && hourly ? summary.costPerSuccess / hourly * 60 : null;
    const partial = [...team.runs, ...top].some(r => r.usd === null || r.quality !== 'complete');
    return {...summary, partial, coordinator: {calls: top.length, usd, unknown: top.filter(r => r.usd === null).length}, skipped};
  }

  async function route(method: string, path: string, params: URLSearchParams, body: () => Promise<unknown>): Promise<[number, unknown]> {
    const allow = (...methods: string[]) => {if (!methods.includes(method)) throw new Reply(405, '허용되지 않은 메서드');};
    if (path === '/api/roi') {allow('GET'); return [200, await roi(params)];}
    // Changing settings over the web waits for approvals (docs/specs/stage-1.md).
    if (path === '/api/org') {
      allow('GET');
      try {return [200, await orgView()];}
      catch {throw new Reply(409, '설정 파일을 확인하세요.');}
    }
    if (path === '/api/teams') {allow('GET'); return [200, {teams: await list()}];}
    if (path === '/api/teams/start') {
      allow('POST');
      const task = submitted(await body());
      await launch(task.id, async () => {
        if (peek(task.id)) throw new Reply(409, '이미 있는 과제입니다. 재개하세요.');
        const configured = await limited(task);
        await keep(task);
        return {task: configured, resume: false};
      });
      return [202, {id: task.id, status: 'running'}];
    }
    const match = /^\/api\/teams\/([^/]+)(?:\/(resume|stop|model))?$/.exec(path);
    if (!match) throw new Reply(404, 'API를 찾을 수 없습니다.');
    let id = '';
    try {id = decodeURIComponent(match[1]);} catch {}
    if (!taskId(id)) throw new Reply(400, '과제 번호를 확인하세요.');
    const action = match[2];
    allow(action ? 'POST' : 'GET');
    const absent = new Reply(404, '과제를 찾을 수 없습니다.');
    if (!action) {
      const state = await view(id);
      if (!state) throw absent;
      return [200, state];
    }
    const input = fields(await body(), action === 'model' ? ['role', 'model', 'effort', 'context', 'handoff'] : []);
    if (action === 'resume') {
      await launch(id, async () => {
        // The submitted task is kept, so current organisation limits apply again on every resume.
        // Running a passed task again would pay the agents twice and drop the verified changes.
        if (peek(id)?.status === 'pass') throw new Reply(409, '이미 검사를 통과한 과제입니다.');
        const task = await saved(id);
        if (!task) throw new Reply(404, '저장한 과제가 없습니다.');
        return {task: await limited(task), resume: !!peek(id)};
      });
      return [202, {id, status: 'running'}];
    }
    const active = running.get(id.toLowerCase());
    if (action === 'stop') {
      if (active) halt(active);
      else {
        if (!peek(id)) throw absent;
        runner().stop(id);
      }
      announce(id, active ? 'running' : peek(id)!.status);
      return [202, {id}];
    }
    const {role, model, effort, context, handoff} = input;
    if (typeof role !== 'string' || typeof model !== 'string' || (context !== undefined && !(Number.isSafeInteger(context) && (context as number) > 0)) ||
        (handoff !== undefined && handoff !== 'claude' && handoff !== 'codex')) throw new Reply(400, '역할과 모델을 확인하세요.');
    if (!peek(id)) throw active ? new Reply(409, '팀을 준비하는 중입니다. 잠시 뒤 다시 시도하세요.') : absent;
    if (effort !== undefined && typeof effort !== 'string') throw new Reply(400, '노력 값을 확인하세요.');
    try {runner().model(id, role, model, {context: context as number | undefined, cli: handoff, handoff: !!handoff, ...(effort !== undefined ? {effort: effort as string} : {})});}
    catch (error) {throw new Reply(400, plain((error as Error)?.message, '모델을 바꾸지 못했습니다.'));}
    const state = (await view(id))!;
    announce(id, state.status);
    return [200, state];
  }

  return {
    subscribeGoals(listener:(id:string,status:GoalStatus)=>void){goals?.subscribe(listener);},
    async land(goal:string){
      if(!goals)throw Error('합치기를 기다리는 결과가 없습니다.');
      await goals.land(goal);
    },
    // Running, queued, landing or waiting for the user: the folder must stay where it is.
    async busy(){return running.size>0||!!goals?.active();},
    // Live executions in this process only. A task that a goal is running is already counted with its goal.
    activityCount(){const own=goals?.activity();return (own?.goals??0)+[...running.keys()].filter(key=>!own?.tasks.has(key)).length;},
    subscribe(listener: Announce) {announce = listener;},
    async request(req: IncomingMessage, res: ServerResponse, path: string, params: URLSearchParams, token: string) {
      if (goals && await goals.request(req, res, path, token)) return true;
      if (!/^\/api\/(org|roi|teams(\/.*)?)$/.test(path)) return false;
      const respond = (status: number, value: unknown) => {res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'}); res.end(JSON.stringify(value));};
      try {
        if (!tokenEquals(req.headers['x-agent-world-token'], token)) throw new Reply(403, '잘못된 요청 토큰');
        const method = req.method ?? '';
        if (method !== 'GET' && req.headers.origin !== `http://${req.headers.host}`) throw new Reply(403, '허용되지 않은 Origin');
        const [status, value] = await route(method, path, params, async () => {
          if (!req.headers['content-type']?.startsWith('application/json')) throw new Reply(415, 'JSON만 허용');
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of req) {size += chunk.length; if (size > 128 * 1024) throw new Reply(413, '요청 크기 초과'); chunks.push(chunk);}
          try {return JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {throw new Reply(400, '잘못된 JSON');}
        });
        respond(status, value);
      } catch (error) {
        if (error instanceof Reply) respond(error.status, {error: error.message});
        else respond(500, {error: '요청 처리 실패'});
      }
      return true;
    },
    // Stops running teams as Ctrl+C does in scripts/team.mjs, and waits a limited time for their sandboxes to stop.
    close() {
      closed = true;
      return closing ??= (async () => {
        const goalsClosed = goals?.close();
        for (const run of running.values()) halt(run);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.allSettled([...running.values()].map(run => run.done)),
          new Promise<void>(done => {timer = setTimeout(done, stopWaitMs);})]);
        clearTimeout(timer);
        await goalsClosed;
      })();
    },
  };
}
export type TeamApi = ReturnType<typeof createTeamApi>;
