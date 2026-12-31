import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {validateOrg, effectiveLimits, type Org} from '../shared/org.mjs';
import {validatePolicy} from '../shared/model-settings.mjs';
import {appendRun, summarizeRuns, validateRun, type RunRecord} from '../backend/run-records.js';
import {tokenEquals} from '../backend/token-compare.js';
// @ts-expect-error Plain ESM CLI module without declaration file.
import * as acceptance from '../scripts/mvp-acceptance.mjs';

interface TestResult {
  id: string;
  status: 'pass' | 'fail' | 'not-verified';
  summary: string;
  facts: Record<string, unknown>;
}
interface RunReport {
  dryRun: boolean;
  exitCode: number;
  copyDir: string | null;
  kept: boolean;
  timedOut: boolean;
  results: Record<string, TestResult>;
  lines: string[];
}
interface ServerHandle {
  url: string;
  stop: () => Promise<void>;
  kill: () => Promise<void>;
}
type RunAcceptance = (options: {
  only?: string[];
  keep?: boolean;
  yes?: boolean;
  timeoutMs?: number;
  pollMs?: number;
  fixtureDir?: string;
  serverFactory?: (copyDir: string) => Promise<ServerHandle>;
  log?: (line: string) => void;
}) => Promise<RunReport>;

const runAcceptance: RunAcceptance = acceptance.runAcceptance;
const FIXTURE_DIR = resolve('tests/fixtures/mvp-project');
const SCRIPT_PATH = resolve('scripts/mvp-acceptance.mjs');

const FIXED_PRICE = `export function subtotal(items) {
  return items.reduce((sum, item) => sum + item.unitPrice * item.qty, 0);
}

export function applyDiscount(amount, percent) {
  if (amount < 0 || percent < 0 || percent > 100) throw new RangeError('invalid input');
  return Math.round(amount * (1 - percent / 100));
}
`;

const FIXED_REPORT = `import {subtotal} from '../price/index.mjs';

export function totalAmount(items) {
  return subtotal(items);
}

export function summarizeOrder(items, currency = 'KRW') {
  const itemCount = items.reduce((sum, item) => sum + item.qty, 0);
  const total = subtotal(items);
  return {itemCount, total, text: \`\${itemCount} items: \${total} \${currency}\`};
}
`;

interface FakeTask {
  id: string;
  team: string;
  title: string;
  risk: 'low' | 'mid' | 'high';
  status: string;
  after: string[];
  startedAt: string | null;
  endedAt: string | null;
  agents: {role: string; cli: string; model: string}[];
  hash: string | null;
  approval: {status: string; level: string; by: string; reason: string} | null;
  audits: {severity: string; reason: string; decision: string | null; nudged?: boolean; delivered?: boolean; running?: boolean; agent?: string}[];
}
interface FakeGoal {
  id: string;
  kind: 'primary' | 'a4' | 'a9';
  status: string;
  text: string;
  question: string | null;
  summary: string | null;
  cost: {usd: number; tokens: number; partial: boolean};
  tasks: FakeTask[];
  step: number;
}
interface Scenario {
  skipCodeFix?: boolean;
  sequentialOverlap?: boolean;
  omitWorkerRun?: boolean;
  a4DepNotBlocked?: boolean;
  a5SelfApprove?: boolean;
  a6NewSessionOnResume?: boolean;
  a6NoOrgPut?: boolean;
  a6NoSessionFile?: boolean;
  a7RerunFinishedTask?: boolean;
  a8WrongRoi?: boolean;
  topCalls?: 'counted' | 'omitted';
  a9NoAudit?: boolean;
  stallPrimary?: boolean;
}

function makeRunRecord(overrides: Partial<RunRecord> & {id: string; task: string; team: string; performedBy: string; agent: 'claude' | 'codex'; model: string}): RunRecord {
  const input = overrides.input ?? 1000;
  const output = overrides.output ?? 500;
  // Both claude-haiku-5-5 and gpt-6-luna cost $0.1/M input, $0.5/M output.
  const usd = overrides.usd !== undefined ? overrides.usd : Number(((input * 0.1 + output * 0.5) / 1_000_000).toFixed(12));
  return {
    id: overrides.id,
    task: overrides.task,
    tenant: 'tenant:mvp',
    team: overrides.team,
    performedBy: overrides.performedBy,
    agent: overrides.agent,
    model: overrides.model,
    effort: 'low',
    step: 'implementation',
    startedAt: overrides.startedAt ?? new Date().toISOString(),
    seconds: overrides.seconds ?? 2.5,
    toolCalls: overrides.toolCalls ?? 3,
    input,
    cached: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output,
    usd,
    usdSource: usd === null ? 'unknown' : 'price-table',
    result: overrides.result ?? 'pass',
    firstPass: overrides.result === 'fail' ? false : true,
    rework: 0,
    tag: null,
    quality: overrides.quality ?? 'complete',
    lessons: [],
  };
}

function createFakeServerFactory(scenario: Scenario = {}) {
  const stats = {starts: 0, stops: 0, kills: 0, stoppedGoals: [] as string[], stoppedTeams: [] as string[], tokens: [] as string[]};

  const factory = async (copyDir: string): Promise<ServerHandle> => {
    stats.starts++;
    const token = randomBytes(24).toString('hex');
    stats.tokens.push(token);
    const orgFile = join(copyDir, 'data', 'org', 'org.json');
    const stateFile = join(copyDir, 'data', 'fake-goals.json');
    const teamsDir = join(copyDir, 'data', 'teams');
    const runsFile = join(teamsDir, 'runs.jsonl');

    const loadGoals = async (): Promise<Record<string, FakeGoal>> => {
      try {return JSON.parse(await readFile(stateFile, 'utf8'));}
      catch {return {};}
    };
    const saveGoals = async (goals: Record<string, FakeGoal>) => {
      await mkdir(join(copyDir, 'data'), {recursive: true});
      await writeFile(stateFile, JSON.stringify(goals, null, 2));
    };
    const readOrgState = async () => {
      const bytes = await readFile(orgFile);
      return {org: JSON.parse(bytes.toString('utf8')) as Org, revision: createHash('sha256').update(bytes).digest('hex')};
    };
    const writeTeamSession = async (taskId: string, session: string) => {
      if (scenario.a6NoSessionFile) return;
      await mkdir(teamsDir, {recursive: true});
      await writeFile(join(teamsDir, taskId.slice(5) + '.json'), JSON.stringify({
        status: 'stopped',
        agents: [
          {role: 'role:price-lead', cli: 'claude', model: 'claude-haiku-5-5', session},
          {role: 'role:price-dev', cli: 'claude', model: 'claude-haiku-5-5', session: session + '-w'},
        ],
      }));
    };
    const appendTaskRuns = async (task: FakeTask, result: 'pass' | 'fail', sessionTag: string) => {
      await mkdir(teamsDir, {recursive: true});
      const agents = scenario.omitWorkerRun ? task.agents.slice(0, 1) : task.agents;
      for (const a of agents) {
        const rec = makeRunRecord({
          id: `run:${sessionTag}_${a.role.slice(5)}_${randomUUID().slice(0, 8)}`,
          task: task.id,
          team: task.team,
          performedBy: a.role,
          agent: a.cli as 'claude' | 'codex',
          model: a.model,
          result,
          startedAt: task.startedAt ?? new Date().toISOString(),
        });
        await appendRun(runsFile, rec);
      }
    };
    const recalcCost = async (goal: FakeGoal) => {
      let text = '';
      try {text = await readFile(runsFile, 'utf8');} catch {}
      const ids = new Set(goal.tasks.map(t => t.id));
      let usd = 0, tokens = 0;
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const r = JSON.parse(line) as RunRecord;
        if (r.task && ids.has(r.task)) {
          usd += r.usd ?? 0;
          tokens += (r.input ?? 0) + (r.cached ?? 0) + (r.cacheWrite ?? 0) + (r.output ?? 0);
        }
      }
      goal.cost = {usd: Number(usd.toFixed(12)), tokens, partial: false};
    };

    const readJson = async (req: IncomingMessage) => {
      if (!req.headers['content-type']?.startsWith('application/json')) throw Object.assign(Error('JSON만 허용'), {status: 415});
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      try {return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
      catch {throw Object.assign(Error('잘못된 JSON'), {status: 400});}
    };

    const advanceA9 = async (goal: FakeGoal) => {
      const task = goal.tasks[0];
      if (!task || goal.status === 'done' || goal.status === 'stopped') return;
      if (goal.step === 0) {
        goal.step = 1;
        task.status = 'running';
        if (!scenario.a9NoAudit) {
          task.audits = [{severity: 'pause', reason: '같은 명령을 반복 실행함', decision: null,
            nudged: true, delivered: true, running: true, agent: 'role:price-lead'}];
        }
      } else if (goal.step === 1) {
        goal.step = 2;
        task.status = 'applied';
        task.endedAt = new Date(Date.parse(task.startedAt!) + 1500).toISOString();
        task.hash = createHash('sha256').update(task.id).digest('hex');
        task.approval = {status: 'approved', level: 'top', by: 'role:mvp-top', reason: 'ok'};
        await appendTaskRuns(task, 'pass', 'sess-a9');
        await recalcCost(goal);
        goal.status = 'done';
      }
    };

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const send = (status: number, data: unknown) => {
        res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
        res.end(JSON.stringify(data));
      };
      const expectedHost = `127.0.0.1:${req.socket.localPort}`;
      if (req.headers.host !== expectedHost) return send(403, {error: '허용되지 않은 Host'});
      const url = new URL(req.url || '/', `http://${expectedHost}`);
      const path = url.pathname;
      const method = req.method ?? 'GET';

      if (method === 'GET' && path === '/api/bootstrap') return send(200, {token, workplace: false});
      if (!tokenEquals(req.headers['x-agent-world-token'], token)) return send(403, {error: '잘못된 요청 토큰'});
      if (method !== 'GET' && req.headers.origin !== `http://${req.headers.host}`) return send(403, {error: '허용되지 않은 Origin'});

      try {
        if (path === '/api/org' && method === 'GET') {
          const {org, revision} = await readOrgState();
          const limits = Object.fromEntries(org.tenants.flatMap(t => t.teams.map(team => [team.id, effectiveLimits(org, team.id)])));
          return send(200, {org, revision, limits, warnings: validateOrg(org).warnings});
        }
        if (path === '/api/org' && method === 'PUT') {
          if (scenario.a6NoOrgPut) return send(405, {error: '허용되지 않은 메서드'});
          const body = await readJson(req) as {org: Org; revision: string | null};
          const current = await readOrgState();
          if (body.revision !== current.revision) return send(409, {error: '저장 충돌'});
          const checked = validateOrg(body.org);
          if (!checked.ok) return send(400, {error: '잘못된 설정'});
          const next = JSON.stringify(body.org, null, 2) + '\n';
          await writeFile(orgFile, next);
          const updated = await readOrgState();
          return send(200, {org: updated.org, revision: updated.revision});
        }
        if (path === '/api/roi' && method === 'GET') {
          let text = '', skipped = 0;
          try {text = await readFile(runsFile, 'utf8');} catch {}
          const runs: RunRecord[] = [];
          for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            try {const parsed = JSON.parse(line); validateRun(parsed); runs.push(parsed);} catch {skipped++;}
          }
          const summary = {...summarizeRuns(runs), skipped};
          if (scenario.topCalls === 'counted') {
            summary.costCoverage = {...summary.costCoverage, minimumUsd: summary.costCoverage.minimumUsd + 0.5};
          }
          if (scenario.a8WrongRoi) {
            summary.costCoverage = {...summary.costCoverage, minimumUsd: summary.costCoverage.minimumUsd + 99};
          }
          return send(200, summary);
        }
        if (path === '/api/teams' && method === 'GET') {
          const goals = await loadGoals();
          const teams = Object.values(goals).flatMap(g => g.tasks.map(t => ({
            id: t.id, team: t.team, status: t.status === 'applied' ? 'pass' : t.status, reason: null, agents: t.agents, usage: null,
          })));
          return send(200, {teams});
        }
        const teamStop = /^\/api\/teams\/([^/]+)\/stop$/.exec(path);
        if (teamStop && method === 'POST') {
          await readJson(req);
          const id = decodeURIComponent(teamStop[1]);
          stats.stoppedTeams.push(id);
          return send(202, {id});
        }
        if (path === '/api/goals' && method === 'GET') {
          const goals = await loadGoals();
          return send(200, Object.values(goals));
        }
        if (path === '/api/goals' && method === 'POST') {
          const body = await readJson(req) as {tenant?: string; text?: string; check?: string[]; limits?: Record<string, unknown>};
          if (!body.tenant || !body.text || !Array.isArray(body.check) || !body.check.length) {
            return send(400, {error: '필수 항목 누락'});
          }
          const goals = await loadGoals();
          const id = 'goal:' + randomUUID().slice(0, 8);
          if (scenario.topCalls) {
            // One top coordinator call, and one refused call that the task records already hold.
            const call = (run: string, usd: number) => JSON.stringify({...makeRunRecord({id: run, task: 'task:x', team: 'team:price',
              performedBy: 'role:top', agent: 'claude', model: 'claude-haiku-5-5', usd}), task: null, team: null, step: null, quality: 'partial', usdSource: 'cli'});
            await mkdir(join(copyDir, 'data', 'goals'), {recursive: true});
            await writeFile(join(copyDir, 'data', 'goals', 'fake.runs.jsonl'), call('run:goal_a', 0.5) + '\n');
          }
          const baseTime = Date.now();
          const isA4 = body.check.some(c => c.includes('check-a4'));
          const isA9 = /반복/.test(body.text);
          const {org} = await readOrgState();
          const priceLimit = org.tenants[0].teams.find(t => t.id === 'team:price')?.limits?.tokensPerTask ?? 200000;
          const lowLimitActive = priceLimit <= 2000;

          let goal: FakeGoal;
          if (isA4) {
            const tFail: FakeTask = {
              id: 'task:a4-price', team: 'team:price', title: '불가능한 가격 조건', risk: 'mid',
              status: 'failed', after: [],
              startedAt: new Date(baseTime).toISOString(), endedAt: new Date(baseTime + 1000).toISOString(),
              agents: [
                {role: 'role:price-lead', cli: 'claude', model: 'claude-haiku-5-5'},
                {role: 'role:price-dev', cli: 'claude', model: 'claude-haiku-5-5'},
              ],
              hash: null, approval: null, audits: [],
            };
            const tDep: FakeTask = {
              id: 'task:a4-dep', team: 'team:report', title: '가격에 의존하는 보고서', risk: 'low',
              status: scenario.a4DepNotBlocked ? 'applied' : 'blocked', after: ['task:a4-price'],
              startedAt: scenario.a4DepNotBlocked ? new Date(baseTime + 1100).toISOString() : null,
              endedAt: scenario.a4DepNotBlocked ? new Date(baseTime + 2000).toISOString() : null,
              agents: [
                {role: 'role:report-lead', cli: 'codex', model: 'gpt-6-luna'},
                {role: 'role:report-dev', cli: 'codex', model: 'gpt-6-luna'},
              ],
              hash: scenario.a4DepNotBlocked ? createHash('sha256').update('dep').digest('hex') : null,
              approval: scenario.a4DepNotBlocked ? {status: 'approved', level: 'top', by: 'role:mvp-top', reason: 'ok'} : null,
              audits: [],
            };
            const tIndep: FakeTask = {
              id: 'task:a4-indep', team: 'team:report', title: '독립 보고서 점검', risk: 'low',
              status: 'applied', after: [],
              startedAt: new Date(baseTime + 100).toISOString(), endedAt: new Date(baseTime + 900).toISOString(),
              agents: [
                {role: 'role:report-lead', cli: 'codex', model: 'gpt-6-luna'},
                {role: 'role:report-dev', cli: 'codex', model: 'gpt-6-luna'},
              ],
              hash: createHash('sha256').update('indep').digest('hex'),
              approval: {status: 'approved', level: 'top', by: 'role:mvp-top', reason: 'ok'},
              audits: [],
            };
            await appendTaskRuns(tFail, 'fail', 'sess-a4-fail');
            await appendTaskRuns(tIndep, 'pass', 'sess-a4-indep');
            if (scenario.a4DepNotBlocked) await appendTaskRuns(tDep, 'pass', 'sess-a4-dep');
            goal = {
              id, kind: 'a4', status: 'failed', text: body.text, question: null, summary: '가격 과제 실패',
              cost: {usd: 0, tokens: 0, partial: false}, tasks: [tFail, tDep, tIndep], step: 1,
            };
            await recalcCost(goal);
          } else if (isA9) {
            const tLoop: FakeTask = {
              id: 'task:a9-loop', team: 'team:price', title: '반복 명령 감사 시험', risk: 'low',
              status: 'running', after: [],
              startedAt: new Date(baseTime).toISOString(), endedAt: null,
              agents: [
                {role: 'role:price-lead', cli: 'claude', model: 'claude-haiku-5-5'},
                {role: 'role:price-dev', cli: 'claude', model: 'claude-haiku-5-5'},
              ],
              hash: null, approval: null, audits: [],
            };
            goal = {
              id, kind: 'a9', status: 'running', text: body.text, question: null, summary: null,
              cost: {usd: 0, tokens: 0, partial: false}, tasks: [tLoop], step: 0,
            };
          } else {
            const needsDirection = /방향/.test(body.text);
            const tPrice: FakeTask = {
              id: 'task:mvp-price', team: 'team:price', title: '할인 계산 구현', risk: 'high',
              status: 'pending', after: [], startedAt: null, endedAt: null,
              agents: [
                {role: 'role:price-lead', cli: 'claude', model: 'claude-haiku-5-5'},
                {role: 'role:price-dev', cli: 'claude', model: 'claude-haiku-5-5'},
              ],
              hash: null, approval: null, audits: [],
            };
            const tReport: FakeTask = {
              id: 'task:mvp-report', team: 'team:report', title: '주문 요약 구현', risk: 'mid',
              status: 'pending', after: [], startedAt: null, endedAt: null,
              agents: [
                {role: 'role:report-lead', cli: 'codex', model: 'gpt-6-luna'},
                {role: 'role:report-dev', cli: 'codex', model: 'gpt-6-luna'},
              ],
              hash: null, approval: null, audits: [],
            };
            goal = {
              id, kind: 'primary',
              status: needsDirection ? 'needs-user' : 'running',
              text: body.text,
              question: needsDirection ? '할인율 계산에서 반올림과 버림 중 어떤 방식을 쓸까요?' : null,
              summary: null,
              cost: {usd: 0, tokens: 0, partial: false},
              tasks: [tPrice, tReport],
              step: needsDirection ? 0 : 1,
            };
            if (!needsDirection && !scenario.stallPrimary) {
              await runPrimaryWave1(goal, baseTime, lowLimitActive);
            }
          }
          goals[id] = goal;
          await saveGoals(goals);
          return send(202, {id, status: goal.status});
        }

        const goalMatch = /^\/api\/goals\/([^/]+)(?:\/(answer|stop|resume))?$/.exec(path);
        if (goalMatch) {
          const id = decodeURIComponent(goalMatch[1]);
          const action = goalMatch[2];
          const goals = await loadGoals();
          const goal = goals[id];
          if (!goal) return send(404, {error: '목표를 찾을 수 없습니다.'});

          if (!action && method === 'GET') {
            if (goal.kind === 'a9') {
              await advanceA9(goal);
              await saveGoals(goals);
            }
            return send(200, goal);
          }
          if (action === 'answer' && method === 'POST') {
            const body = await readJson(req) as {text?: string};
            if (!body.text) return send(400, {error: '답변이 필요합니다.'});
            goal.question = null;
            goal.status = 'running';
            goal.step = 1;
            const {org} = await readOrgState();
            const priceLimit = org.tenants[0].teams.find(t => t.id === 'team:price')?.limits?.tokensPerTask ?? 200000;
            if (!scenario.stallPrimary) {
              await runPrimaryWave1(goal, Date.now(), priceLimit <= 2000);
            }
            await saveGoals(goals);
            return send(200, goal);
          }
          if (action === 'stop' && method === 'POST') {
            await readJson(req);
            stats.stoppedGoals.push(id);
            goal.status = 'stopped';
            await saveGoals(goals);
            return send(202, {id, status: 'stopped'});
          }
          if (action === 'resume' && method === 'POST') {
            await readJson(req);
            if (goal.kind === 'primary') {
              const tPrice = goal.tasks[0];
              const tReport = goal.tasks[1];
              if (tPrice.status !== 'applied') {
                const sessionId = scenario.a6NewSessionOnResume ? 'sess-price-2' : 'sess-price-1';
                await writeTeamSession(tPrice.id, sessionId);
                if (!scenario.skipCodeFix) {
                  await writeFile(join(copyDir, 'src', 'price', 'index.mjs'), FIXED_PRICE);
                }
                const startMs = Date.parse(tPrice.startedAt ?? new Date().toISOString());
                tPrice.endedAt = new Date(startMs + 4000).toISOString();
                tPrice.status = 'applied';
                tPrice.hash = createHash('sha256').update(FIXED_PRICE).digest('hex');
                tPrice.approval = {
                  status: 'approved',
                  level: 'top',
                  by: scenario.a5SelfApprove ? 'role:price-lead' : 'role:mvp-top',
                  reason: '검증 통과',
                };
                await appendTaskRuns(tPrice, 'pass', sessionId);
              }
              if (scenario.a7RerunFinishedTask && tReport.status === 'applied') {
                // Bug: re-executes already-finished task after restart.
                await appendTaskRuns(tReport, 'pass', 'sess-report-rerun');
              }
              await recalcCost(goal);
              goal.status = 'done';
              goal.summary = '완료';
              await saveGoals(goals);
            }
            return send(202, {id, status: goal.status});
          }
        }
        return send(404, {error: 'API를 찾을 수 없습니다.'});
      } catch (error) {
        const status = (error as {status?: number})?.status ?? 500;
        return send(status, {error: (error as Error).message || '오류'});
      }
    });

    async function runPrimaryWave1(goal: FakeGoal, baseTime: number, lowLimitActive: boolean) {
      const tPrice = goal.tasks[0];
      const tReport = goal.tasks[1];
      tPrice.startedAt = new Date(baseTime).toISOString();
      tReport.startedAt = new Date(scenario.sequentialOverlap ? baseTime + 5000 : baseTime + 500).toISOString();
      tReport.endedAt = new Date(scenario.sequentialOverlap ? baseTime + 7000 : baseTime + 2500).toISOString();
      if (!scenario.skipCodeFix) {
        await writeFile(join(copyDir, 'src', 'report', 'index.mjs'), FIXED_REPORT);
      }
      tReport.status = 'applied';
      tReport.hash = createHash('sha256').update(FIXED_REPORT).digest('hex');
      tReport.approval = {
        status: 'approved',
        level: 'top',
        by: scenario.a5SelfApprove ? 'role:report-lead' : 'role:mvp-top',
        reason: '검증 통과',
      };
      await appendTaskRuns(tReport, 'pass', 'sess-report-1');

      if (lowLimitActive) {
        tPrice.status = 'stopped';
        await writeTeamSession(tPrice.id, 'sess-price-1');
        goal.status = 'stopped';
      } else {
        if (!scenario.skipCodeFix) {
          await writeFile(join(copyDir, 'src', 'price', 'index.mjs'), FIXED_PRICE);
        }
        tPrice.endedAt = new Date(baseTime + 2000).toISOString();
        tPrice.status = 'applied';
        tPrice.hash = createHash('sha256').update(FIXED_PRICE).digest('hex');
        tPrice.approval = {
          status: 'approved',
          level: 'top',
          by: scenario.a5SelfApprove ? 'role:price-lead' : 'role:mvp-top',
          reason: '검증 통과',
        };
        await appendTaskRuns(tPrice, 'pass', 'sess-price-1');
        goal.status = 'done';
        goal.summary = '모두 완료되었습니다.';
      }
      await recalcCost(goal);
    }

    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as {port: number}).port;
    const closeServer = () => new Promise<void>(r => {
      server.closeAllConnections();
      server.close(() => r());
    });
    return {
      url: `http://127.0.0.1:${port}`,
      async stop() {stats.stops++; await closeServer();},
      async kill() {stats.kills++; await closeServer();},
    };
  };

  return {factory, stats};
}

test('fixture project org/model settings are valid and tests fail before work, pass after work', async t => {
  const org = JSON.parse(await readFile(join(FIXTURE_DIR, 'data', 'org', 'org.json'), 'utf8'));
  const orgResult = validateOrg(org);
  assert.deepEqual(orgResult, {ok: true, errors: [], warnings: []});
  assert.equal(org.tenants.length, 1);
  assert.equal(org.tenants[0].topCoordinator.agent, 'claude');
  assert.equal(org.tenants[0].teams.length, 2);

  const policy = JSON.parse(await readFile(join(FIXTURE_DIR, 'data', 'model-settings.json'), 'utf8'));
  assert.deepEqual(validatePolicy(policy), {ok: true, errors: []});

  const {copyDir} = await acceptance.prepareFixtureCopy(FIXTURE_DIR);
  t.after(() => rm(copyDir, {recursive: true, force: true}));

  const cleanEnv = {...process.env};
  delete cleanEnv.NODE_TEST_CONTEXT;
  delete cleanEnv.NODE_OPTIONS;
  const before = spawnSync(process.execPath, ['--test'], {cwd: copyDir, encoding: 'utf8', env: cleanEnv});
  assert.notEqual(before.status, 0, 'fixture tests must fail before implementation');

  await writeFile(join(copyDir, 'src', 'price', 'index.mjs'), FIXED_PRICE);
  await writeFile(join(copyDir, 'src', 'report', 'index.mjs'), FIXED_REPORT);
  const after = spawnSync(process.execPath, ['--test'], {cwd: copyDir, encoding: 'utf8', env: cleanEnv});
  assert.equal(after.status, 0, after.stderr || after.stdout);
});

test('dry-run without --yes prints plan, limits, max cost and exits without starting anything', async () => {
  const {factory, stats} = createFakeServerFactory();
  const report = await runAcceptance({yes: false, serverFactory: factory, log: () => {}});
  assert.equal(report.dryRun, true);
  assert.equal(report.exitCode, 0);
  assert.equal(stats.starts, 0);
  assert.equal(report.copyDir, null);
  const output = report.lines.join('\n');
  assert.match(output, /A-1/);
  assert.match(output, /A-4/);
  assert.match(output, /A-9/);
  assert.match(output, /한도/);
  assert.match(output, /\$|USD|달러/);
  assert.match(output, /--yes/);
  assert.ok(!output.includes(homedir()), 'must not print home directory path');

  const cli = spawnSync(process.execPath, [SCRIPT_PATH, '--only', 'A-1,A-4'], {encoding: 'utf8'});
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /A-1/);
  assert.match(cli.stdout, /A-4/);
  assert.ok(!cli.stdout.includes(homedir()));

  const badCli = spawnSync(process.execPath, [SCRIPT_PATH, '--only', 'A-99'], {encoding: 'utf8'});
  assert.notEqual(badCli.status, 0);
});

test('all-pass run verifies A-1..A-9, cleans up temp copy and leaks no tokens or home paths', async () => {
  const {factory, stats} = createFakeServerFactory();
  const report = await runAcceptance({yes: true, pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.exitCode, 0, JSON.stringify(report.results, null, 2));
  for (const id of ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7', 'A-8', 'A-9']) {
    assert.equal(report.results[id]?.status, 'pass', `${id}: ${JSON.stringify(report.results[id])}`);
  }
  assert.equal(report.kept, false);
  assert.equal(report.copyDir, null);
  assert.ok(stats.kills >= 1, 'A-7 must kill server');
  assert.ok(stats.starts >= 2, 'A-7 must restart server');
  assert.ok(stats.stops >= 1, 'cleanup must stop server');
  const text = report.lines.join('\n');
  for (const token of stats.tokens) assert.ok(!text.includes(token), 'must not log auth token');
  assert.ok(!text.includes(homedir()), 'must not log home path');
});

test('A-1 fails when runner re-check fails even if server claims done', async () => {
  const {factory} = createFakeServerFactory({skipCodeFix: true});
  const report = await runAcceptance({yes: true, only: ['A-1'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-1'].status, 'fail');
  assert.equal(report.exitCode, 1);
});

test('A-2 fails when Claude and Codex team time ranges do not overlap', async () => {
  const {factory} = createFakeServerFactory({sequentialOverlap: true});
  const report = await runAcceptance({yes: true, only: ['A-2'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-2'].status, 'fail');
  assert.equal(report.exitCode, 1);
});

test('A-3 fails when only the team coordinator has run records without a worker', async () => {
  const {factory} = createFakeServerFactory({omitWorkerRun: true});
  const report = await runAcceptance({yes: true, only: ['A-3'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-3'].status, 'fail');
  assert.equal(report.exitCode, 1);
});

test('A-4 fails when a dependant of a failed task is not blocked', async () => {
  const {factory} = createFakeServerFactory({a4DepNotBlocked: true});
  const report = await runAcceptance({yes: true, only: ['A-4'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-4'].status, 'fail');
  assert.equal(report.exitCode, 1);
});

test('A-5 fails when an author role approves its own task result', async () => {
  const {factory} = createFakeServerFactory({a5SelfApprove: true});
  const report = await runAcceptance({yes: true, only: ['A-5'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-5'].status, 'fail');
  assert.equal(report.exitCode, 1);
});

test('A-6 fails when raising the limit resumes with a different session', async () => {
  const {factory} = createFakeServerFactory({a6NewSessionOnResume: true});
  const report = await runAcceptance({yes: true, only: ['A-6'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-6'].status, 'fail');
  assert.equal(report.exitCode, 1);
});

test('A-7 fails when an already-finished task receives a new run record after server restart', async () => {
  const {factory} = createFakeServerFactory({a7RerunFinishedTask: true});
  const report = await runAcceptance({yes: true, only: ['A-6', 'A-7'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-7'].status, 'fail');
  assert.equal(report.exitCode, 1);
});

test('A-8 fails when /api/roi total does not match runs.jsonl', async () => {
  const {factory} = createFakeServerFactory({a8WrongRoi: true});
  const report = await runAcceptance({yes: true, only: ['A-8'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-8'].status, 'fail');
  assert.equal(report.exitCode, 1);
});

test('A-8 counts the top coordinator calls of goals in the ROI total', async () => {
  for (const [topCalls, status] of [['counted', 'pass'], ['omitted', 'fail']] as const) {
    const {factory} = createFakeServerFactory({topCalls});
    const report = await runAcceptance({yes: true, only: ['A-8'], pollMs: 5, serverFactory: factory, log: () => {}});
    assert.equal(report.results['A-8'].status, status, topCalls);
  }
});

test('A-9 fails when repeated command task completes with no audit intervention', async () => {
  const {factory} = createFakeServerFactory({a9NoAudit: true});
  const report = await runAcceptance({yes: true, only: ['A-9'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-9'].status, 'fail');
  assert.equal(report.exitCode, 1);
});

test('not-verified is never treated as pass and causes exit code 1', async () => {
  const {factory} = createFakeServerFactory({a6NoSessionFile: true});
  const report = await runAcceptance({yes: true, only: ['A-6'], pollMs: 5, serverFactory: factory, log: () => {}});
  assert.equal(report.results['A-6'].status, 'not-verified');
  assert.equal(report.exitCode, 1);

  const noPut = createFakeServerFactory({a6NoOrgPut: true});
  const report2 = await runAcceptance({yes: true, only: ['A-6'], pollMs: 5, serverFactory: noPut.factory, log: () => {}});
  assert.equal(report2.results['A-6'].status, 'not-verified');
  assert.equal(report2.exitCode, 1);
});

test('--keep preserves the temporary copy and timeout stops active goals, teams and server', async t => {
  const keepRun = createFakeServerFactory();
  const kept = await runAcceptance({yes: true, only: ['A-1'], keep: true, pollMs: 5, serverFactory: keepRun.factory, log: () => {}});
  assert.equal(kept.exitCode, 0);
  assert.equal(kept.kept, true);
  assert.ok(kept.copyDir && existsSync(kept.copyDir), 'temp copy should be kept with --keep');
  t.after(() => kept.copyDir ? rm(kept.copyDir, {recursive: true, force: true}) : undefined);

  const stalled = createFakeServerFactory({stallPrimary: true});
  const timed = await runAcceptance({yes: true, only: ['A-1'], timeoutMs: 120, pollMs: 10, serverFactory: stalled.factory, log: () => {}});
  assert.equal(timed.timedOut, true);
  assert.equal(timed.exitCode, 1);
  assert.equal(timed.results['A-1'].status, 'fail');
  assert.ok(stalled.stats.stoppedGoals.length >= 1, 'timeout cleanup must stop active goal');
  assert.ok(stalled.stats.stops >= 1, 'timeout cleanup must stop server');
  assert.match(timed.lines.join('\n'), /제한 시간/);
});
