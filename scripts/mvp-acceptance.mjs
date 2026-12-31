import {execFile as execFileCb, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {cp, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer as createNetServer} from 'node:net';
import {homedir, tmpdir} from 'node:os';
import {basename, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs, promisify} from 'node:util';
import {totalTokens, validateRun} from '../shared/run-usage.mjs';

const execFile = promisify(execFileCb);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const FIXTURE_DIR = resolve(REPO_ROOT, 'tests', 'fixtures', 'mvp-project');
export const ALL_TESTS = Object.freeze(['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7', 'A-8', 'A-9']);
const PRIMARY_TESTS = new Set(['A-1', 'A-2', 'A-3', 'A-5', 'A-6', 'A-7', 'A-8']);
const TERMINAL_GOAL_STATUSES = new Set(['done', 'unchecked', 'failed', 'stopped']);
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const LOW_LIMIT_TOKENS = 1000;
const LOW_LIMIT_USD = 0.01;

class AcceptanceError extends Error {}
class TimeoutError extends Error {}

function sanitizeText(text, secrets = []) {
  let out = String(text);
  const home = homedir();
  if (home) out = out.split(home).join('<home>');
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('<redacted>');
  }
  return out;
}

export function parseCliArgs(argv) {
  const usage = '사용법: node scripts/mvp-acceptance.mjs [--only A-1,A-4] [--keep] [--yes] [--timeout 초]';
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        only: {type: 'string'},
        keep: {type: 'boolean', default: false},
        yes: {type: 'boolean', default: false},
        timeout: {type: 'string'},
      },
    });
  } catch {
    throw new AcceptanceError(usage);
  }
  const {values} = parsed;
  let only = [...ALL_TESTS];
  if (values.only !== undefined) {
    const raw = values.only.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    if (!raw.length) throw new AcceptanceError('선택할 시험 번호를 입력하세요. ' + usage);
    const bad = raw.filter(id => !ALL_TESTS.includes(id));
    if (bad.length) throw new AcceptanceError(`알 수 없는 시험 번호입니다: ${bad.join(', ')}`);
    const set = new Set(raw);
    only = ALL_TESTS.filter(id => set.has(id));
  }
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (values.timeout !== undefined) {
    const sec = Number(values.timeout);
    if (!Number.isFinite(sec) || sec <= 0) throw new AcceptanceError('--timeout은 양의 초 단위로 입력하세요.');
    timeoutMs = Math.round(sec * 1000);
  }
  return {only, keep: Boolean(values.keep), yes: Boolean(values.yes), timeoutMs};
}

function plannedGoals(selected) {
  const set = new Set(selected);
  const goals = [];
  const primary = selected.filter(id => PRIMARY_TESTS.has(id));
  if (primary.length) {
    goals.push({
      key: 'primary',
      title: '목표 1 (주 목표: 한 번에 병렬 구현·승인·한도·재시작·기록 검증)',
      tests: primary,
      teams: ['team:price', 'team:report'],
    });
  }
  if (set.has('A-4')) {
    goals.push({
      key: 'a4',
      title: '목표 2 (별도 목표: A-4 통과 불가능 과제 및 의존 과제 차단 검증)',
      tests: ['A-4'],
      teams: ['team:price', 'team:report'],
    });
  }
  if (set.has('A-9')) {
    goals.push({
      key: 'a9',
      title: '목표 3 (별도 목표: A-9 실행 중 감사 알림과 에이전트 정지 검증)',
      tests: ['A-9'],
      teams: ['team:price'],
    });
  }
  return goals;
}

export async function buildDryRunSummary(selected, fixtureDir = FIXTURE_DIR) {
  const org = JSON.parse(await readFile(join(fixtureDir, 'data', 'org', 'org.json'), 'utf8'));
  const models = JSON.parse(await readFile(join(fixtureDir, 'data', 'model-settings.json'), 'utf8'));
  const tenant = org.tenants[0];
  const goals = plannedGoals(selected);
  const teamUsd = new Map(tenant.teams.map(t => [t.id, t.limits?.usdPerTask ?? 0]));
  let maxUsd = 0;
  for (const goal of goals) {
    for (const tid of goal.teams) maxUsd += teamUsd.get(tid) ?? 0;
  }
  maxUsd = Number(maxUsd.toFixed(4));

  const lines = [
    '=== MVP 합격 시험 실행 예정(사전 확인) ===',
    `선택한 시험: ${selected.join(', ')}`,
    '시작할 항목:',
    '  - 임시 폴더에 시험 프로젝트 사본 생성 및 git 초기화 (원본 저장소 미변경)',
    '  - 사본 폴더를 대상으로 로컬 Agent World 앱 서버 실행 (127.0.0.1 임의 포트)',
    `  - 실행 목표 수: ${goals.length}개 (A-4와 A-9는 주 목표의 정상 통과 조건과 충돌하므로 별도 목표가 필요합니다)`,
    ...goals.map(g => `    * ${g.title} -> [${g.tests.join(', ')}]`),
    '조직 및 모델 설정:',
    `  - 테넌트: ${tenant.id}, 최상위 코디네이터: ${tenant.topCoordinator.agent} (${models.agents?.[tenant.topCoordinator.agent]?.model ?? '미정'})`,
    `  - 동시 실행 팀 한도(teamsRunning): ${tenant.limits?.teamsRunning ?? 2}`,
    ...tenant.teams.map(t => {
      const m = models.agents?.[t.coordinator.agent]?.model ?? '미정';
      return `  - 팀 ${t.id} (${t.coordinator.agent}, 모델 ${m}, 코디네이터 1 + 작업자 ${t.members.length}): ` +
        `토큰 한도 ${t.limits?.tokensPerTask ?? '미정'}, 비용 한도 $${t.limits?.usdPerTask ?? '미정'}, 재작업 ${t.limits?.rework ?? '미정'}회`;
    }),
  ];
  if (selected.includes('A-6')) {
    lines.push(`  - A-6 검증 시 team:price에 임시 낮은 한도(${LOW_LIMIT_TOKENS} 토큰 / $${LOW_LIMIT_USD}) 적용 후 원래 한도로 상향`);
  }
  lines.push(
    `예상 최대 팀 비용 합계: $${maxUsd.toFixed(2)} USD (최상위·감사 호출 비용 소액 별도, 약간 넘을 수 있는 한도)`,
    '아무 서버나 에이전트도 시작하지 않았습니다. 실제 실행하려면 --yes 옵션을 붙여 실행하세요.',
  );
  return {selected, goals, maxUsd, lines};
}

export async function prepareFixtureCopy(fixtureDir = FIXTURE_DIR) {
  const copyDir = await mkdtemp(join(tmpdir(), 'agent-world-mvp-'));
  await cp(fixtureDir, copyDir, {recursive: true});
  const git = (...args) => execFile('git', args, {cwd: copyDir, encoding: 'utf8'});
  await git('init');
  await git('config', 'user.name', 'MVP Acceptance');
  await git('config', 'user.email', 'mvp-acceptance@example.invalid');
  await git('config', 'commit.gpgsign', 'false');
  // Sandboxes are seeded from git objects, so the copy must keep the same bytes, and data/ must never reach them.
  await git('config', 'core.autocrlf', 'false');
  await writeFile(join(copyDir, '.gitignore'), 'data/\n');
  await git('add', '-A');
  await git('commit', '-m', 'initial fixture');
  const {stdout} = await git('rev-parse', 'HEAD');
  return {copyDir, safeLabel: `<tmpdir>/${basename(copyDir)}`, baseCommit: stdout.trim()};
}

// The app commits what it lands; anything else left in the copy is committed so that the next goal sees it.
async function commitCopy(copyDir) {
  const git = (...args) => execFile('git', args, {cwd: copyDir, encoding: 'utf8'});
  await git('add', '-A');
  await git('commit', '--allow-empty', '-m', 'applied results');
}

const sandboxNames = /aw-[a-f0-9]{32}/g;

// The app records each sandbox it creates in the project's data folder, and unlinks the record on removal.
async function noteSandboxes(copyDir, seen) {
  for (const folder of ['sandboxes', 'admission.json']) {
    const path = join(copyDir, 'data', folder);
    const text = folder === 'sandboxes' ? (await readdir(path).catch(() => [])).join(' ') : await readFile(path, 'utf8').catch(() => '');
    for (const name of text.match(sandboxNames) ?? []) seen.add(name);
  }
}

// Removes only sandboxes this run was seen to create, and reports what is still there.
async function removeSandboxes(seen) {
  if (!seen.size) return {created: 0, left: 0};
  const present = async () => {
    const {stdout} = await execFile('sbx', ['ls'], {encoding: 'utf8', windowsHide: true, timeout: 60_000});
    const names = new Set(stdout.match(sandboxNames) ?? []);
    return [...seen].filter(name => names.has(name));
  };
  try {
    for (const name of await present()) {
      await execFile('sbx', ['rm', '--force', name], {windowsHide: true, timeout: 120_000}).catch(() => {});
    }
    return {created: seen.size, left: (await present()).length};
  } catch {
    return {created: seen.size, left: null};
  }
}

// Claude teams need an account that the user already registered with sbx. Only its name is read.
async function addRegisteredAccount(copyDir) {
  const file = join(copyDir, 'data', 'org', 'org.json');
  const org = JSON.parse(await readFile(file, 'utf8'));
  if (org.accounts?.length) return;
  const {stdout} = await execFile('sbx', ['secret', 'ls', '--global', '--quiet'], {encoding: 'utf8', windowsHide: true, timeout: 30_000});
  const name = stdout.split(/\r?\n/).map(line => line.trim()).filter(line => /^aw-claude-[a-z0-9-]+$/.test(line)).sort()[0];
  if (!name) throw new AcceptanceError('sbx에 등록된 Claude 계정(aw-claude-...)이 없습니다.');
  org.accounts = [{id: 'account:' + name.slice(3), agent: 'claude', label: '시험 계정'}];
  await writeFile(file, JSON.stringify(org, null, 2));
}

function pickFreePort() {
  return new Promise((accept, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => err ? reject(err) : accept(port));
    });
  });
}

async function spawnAppServer(copyDir) {
  const port = await pickFreePort();
  const url = `http://127.0.0.1:${port}`;
  const tsxLoader = pathToFileURL(resolve(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  const entry = resolve(REPO_ROOT, 'backend', 'index.ts');
  const child = spawn(process.execPath, ['--import', tsxLoader, entry], {
    cwd: copyDir,
    env: {...process.env, AGENT_WORLD_PORT: String(port)},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let exited = false;
  const exitPromise = new Promise(accept => {
    child.once('exit', code => {exited = true; accept(code);});
  });

  const startDeadline = Date.now() + 30_000;
  while (Date.now() < startDeadline) {
    if (exited) throw new AcceptanceError('앱 서버가 시작 도중 종료되었습니다.');
    try {
      const res = await fetch(url + '/api/bootstrap', {signal: AbortSignal.timeout(1000)});
      if (res.ok) break;
    } catch {}
    await delay(100);
  }
  if (exited) throw new AcceptanceError('앱 서버가 준비되기 전에 종료되었습니다.');
  try {
    const probe = await fetch(url + '/api/bootstrap', {signal: AbortSignal.timeout(1000)});
    if (!probe.ok) throw Error();
  } catch {
    child.kill('SIGKILL');
    await exitPromise;
    throw new AcceptanceError('앱 서버가 제한 시간 안에 준비되지 않았습니다.');
  }

  return {
    url,
    async stop() {
      if (exited) return;
      child.kill('SIGTERM');
      await Promise.race([exitPromise, delay(5000)]);
      if (!exited) {
        child.kill('SIGKILL');
        await exitPromise;
      }
    },
    async kill() {
      if (exited) return;
      child.kill('SIGKILL');
      await exitPromise;
    },
  };
}

async function createApiClient(baseUrl, secretSink) {
  const boot = await fetch(baseUrl + '/api/bootstrap', {signal: AbortSignal.timeout(5000)});
  if (!boot.ok) throw new AcceptanceError(`bootstrap 호출 실패 (${boot.status})`);
  const {token} = await boot.json();
  if (typeof token !== 'string' || !token) throw new AcceptanceError('bootstrap 토큰이 비어 있습니다.');
  secretSink.push(token);

  async function request(method, path, body, timeoutMs = 10_000) {
    const headers = {'X-Agent-World-Token': token};
    let payload;
    if (method !== 'GET') {
      headers.Origin = baseUrl;
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body ?? {});
    }
    const res = await fetch(baseUrl + path, {method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs)});
    const raw = await res.text();
    let json = null;
    try {json = raw ? JSON.parse(raw) : null;} catch {}
    return {status: res.status, ok: res.ok, body: json};
  }

  return {
    request,
    getOrg: () => request('GET', '/api/org'),
    putOrg: (org, revision) => request('PUT', '/api/org', {org, revision}),
    createGoal: payload => request('POST', '/api/goals', payload),
    getGoal: id => request('GET', `/api/goals/${encodeURIComponent(id)}`),
    answerGoal: (id, text) => request('POST', `/api/goals/${encodeURIComponent(id)}/answer`, {text}),
    stopGoal: id => request('POST', `/api/goals/${encodeURIComponent(id)}/stop`, {}),
    resumeGoal: id => request('POST', `/api/goals/${encodeURIComponent(id)}/resume`, {}),
    getTeams: () => request('GET', '/api/teams'),
    stopTeam: id => request('POST', `/api/teams/${encodeURIComponent(id)}/stop`, {}),
    getRoi: () => request('GET', '/api/roi'),
  };
}

async function runProjectCheck(copyDir) {
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  try {
    await execFile(process.execPath, ['--test'], {cwd: copyDir, encoding: 'utf8', timeout: 30_000, env});
    return {ok: true, exitCode: 0};
  } catch (error) {
    return {ok: false, exitCode: typeof error?.code === 'number' ? error.code : 1};
  }
}

// What the app committed since the fixture was made, plus anything still uncommitted.
async function gitChangedFiles(copyDir, baseCommit) {
  const git = async (...args) => (await execFile('git', args, {cwd: copyDir, encoding: 'utf8'})).stdout;
  const committed = (await git('diff', '--name-only', baseCommit, 'HEAD')).split(/\r?\n/);
  const open = (await git('status', '--porcelain')).split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => line.slice(2));
  return [...new Set([...committed, ...open]
    .map(path => path.trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/'))
    .filter(path => path && !path.startsWith('data/')))];
}

// Top coordinator calls are recorded beside their goal and are part of the ROI total.
async function readTopRuns(copyDir) {
  const folder = join(copyDir, 'data', 'goals');
  let names = [];
  try {names = await readdir(folder);}
  catch (error) {if (error?.code !== 'ENOENT') throw error;}
  const valid = [];
  let invalidCount = 0;
  for (const name of names.filter(n => n.endsWith('.runs.jsonl'))) {
    const found = await readRunRecords(copyDir, join(folder, name));
    valid.push(...found.valid);
    invalidCount += found.invalidCount;
  }
  return {valid, invalidCount};
}

async function readRunRecords(copyDir, file = join(copyDir, 'data', 'teams', 'runs.jsonl')) {
  let text = '';
  try {text = await readFile(file, 'utf8');}
  catch (error) {
    if (error?.code === 'ENOENT') return {exists: false, valid: [], invalidCount: 0};
    throw error;
  }
  const valid = [];
  let invalidCount = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      validateRun(parsed);
      valid.push(parsed);
    } catch {
      invalidCount++;
    }
  }
  return {exists: true, valid, invalidCount};
}

// Returns a hashed fingerprint of saved session IDs so raw session identifiers are never logged.
async function readSessionFingerprint(copyDir, taskId) {
  const file = join(copyDir, 'data', 'teams', taskId.replace(/^task:/, '') + '.json');
  try {
    const state = JSON.parse(await readFile(file, 'utf8'));
    const pairs = (Array.isArray(state?.agents) ? state.agents : [])
      .filter(a => typeof a?.session === 'string' && a.session.trim().length > 0)
      .map(a => `${a.role ?? ''}=${a.session}`)
      .sort();
    if (!pairs.length) return null;
    return createHash('sha256').update(pairs.join('|')).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

function isUnsupportedStatus(status) {
  return status === 404 || status === 405 || status === 501;
}

// One interval per real attempt; the task's own times would also cover a pause or a wait for approval.
// Only the team's own work counts as a team running; an approver's or auditor's review record does not.
function attemptRanges(task, runs) {
  const found = runs.filter(r => r.task === task.id && r.step !== 'review' && typeof r.startedAt === 'string' && typeof r.seconds === 'number')
    .map(r => ({start: Date.parse(r.startedAt), end: Date.parse(r.startedAt) + r.seconds * 1000}))
    .filter(r => Number.isFinite(r.start));
  if (found.length) return found;
  const whole = timeRangeOfTask(task, runs);
  return whole ? [whole] : [];
}

function timeRangeOfTask(task, runs) {
  const s = typeof task?.startedAt === 'string' ? Date.parse(task.startedAt) : NaN;
  const e = typeof task?.endedAt === 'string' ? Date.parse(task.endedAt) : NaN;
  if (Number.isFinite(s) && Number.isFinite(e)) return {start: s, end: e, source: 'api'};
  const taskRuns = runs.filter(r => r.task === task.id && r.step !== 'review' && typeof r.startedAt === 'string' && typeof r.seconds === 'number');
  if (!taskRuns.length) return null;
  const starts = taskRuns.map(r => Date.parse(r.startedAt)).filter(Number.isFinite);
  const ends = taskRuns.map(r => Date.parse(r.startedAt) + r.seconds * 1000).filter(Number.isFinite);
  if (!starts.length || !ends.length) return null;
  return {start: Math.min(...starts), end: Math.max(...ends), source: 'runs'};
}

function dependsOnFailed(taskId, taskMap, failedIds, seen = new Set()) {
  if (seen.has(taskId)) return false;
  seen.add(taskId);
  const task = taskMap.get(taskId);
  if (!task || !Array.isArray(task.after)) return false;
  for (const dep of task.after) {
    if (failedIds.has(dep) || dependsOnFailed(dep, taskMap, failedIds, seen)) return true;
  }
  return false;
}

function isSevereAudit(audit) {
  if (!audit || typeof audit !== 'object') return false;
  const sev = String(audit.severity ?? '').toLowerCase();
  const reason = String(audit.reason ?? '');
  if (reason.includes('감사 안 됨')) return false;
  return ['high', 'severe', 'critical', 'pause', '심각', '높음'].includes(sev);
}

function resultEntry(id, status, summary, facts) {
  return {id, status, summary, facts};
}

export async function runAcceptance(options = {}) {
  const only = options.only ?? [...ALL_TESTS];
  const keep = Boolean(options.keep);
  const yes = Boolean(options.yes);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? 300;
  const fixtureDir = options.fixtureDir ?? FIXTURE_DIR;
  const serverFactory = options.serverFactory ?? spawnAppServer;
  const emitRaw = options.log ?? (line => console.log(line));
  const secrets = [];
  const lines = [];
  const emit = line => {
    const clean = sanitizeText(line, secrets);
    lines.push(clean);
    emitRaw(clean);
  };

  if (!yes) {
    const dry = await buildDryRunSummary(only, fixtureDir);
    for (const line of dry.lines) emit(line);
    return {dryRun: true, exitCode: 0, copyDir: null, kept: false, timedOut: false, results: {}, lines};
  }

  const selected = new Set(only);
  const deadline = Date.now() + timeoutMs;
  const checkTime = () => {
    if (Date.now() >= deadline) {
      throw new TimeoutError(`전체 제한 시간(${Math.max(1, Math.round(timeoutMs / 1000))}초)을 초과하여 실행을 중단했습니다.`);
    }
  };
  const sleep = async ms => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) checkTime();
    await delay(Math.min(ms, remaining));
    await noteSandboxes(copyDir, sandboxes);
    checkTime();
  };

  const {copyDir, safeLabel, baseCommit} = await prepareFixtureCopy(fixtureDir);
  const sandboxes = new Set();
  let cleanup = {created: 0, left: 0};
  const activeGoalIds = new Set();
  let server = null;
  let api = null;
  let timedOut = false;

  const state = {
    goalsApiUnsupported: false,
    orgPutUnsupported: false,
    org: null,
    preCheck: null,
    postCheck: null,
    changedFiles: [],
    primaryGoal: null,
    a4Goal: null,
    a9Goal: null,
    directionQuestionAsked: false,
    directionAnsweredOk: false,
    taskNeedsUserObserved: false,
    a6LowLimitApplied: false,
    a6Stopped: false,
    a6TargetTaskId: null,
    a6SessionBefore: null,
    a6SessionAfter: null,
    a6RaisedOk: false,
    a6Resumed: false,
    a7Killed: false,
    a7PreKillApplied: [],
    a7RunIdsBefore: new Map(),
    a7RunIdsAfter: new Map(),
    a7LostAfterRestart: false,
    a7Resumed: false,
    a9SawPaused: false,
    runs: {exists: false, valid: [], invalidCount: 0},
    roi: null,
  };

  const handleSignal = async () => {
    try {
      if (api) {
        for (const id of activeGoalIds) await api.stopGoal(id).catch(() => {});
        const listed = await api.getTeams().catch(() => null);
        for (const team of listed?.body?.teams ?? []) {
          if (team.status === 'running') await api.stopTeam(team.id).catch(() => {});
        }
      }
      if (server) await server.stop().catch(() => {});
    } finally {
      if (!keep) await rm(copyDir, {recursive: true, force: true}).catch(() => {});
      process.exit(1);
    }
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    if (!options.serverFactory) await addRegisteredAccount(copyDir);
    const needPrimary = only.some(id => PRIMARY_TESTS.has(id));
    if (needPrimary) state.preCheck = await runProjectCheck(copyDir);

    server = await serverFactory(copyDir);
    api = await createApiClient(server.url, secrets);

    const orgRes = await api.getOrg();
    if (orgRes.ok && orgRes.body?.org) state.org = orgRes.body.org;

    async function setTeamPriceLimit(tokensPerTask, usdPerTask) {
      const latest = await api.getOrg();
      if (!latest.ok || !latest.body?.org) return {ok: false, unsupported: isUnsupportedStatus(latest.status)};
      const nextOrg = structuredClone(latest.body.org);
      const priceTeam = nextOrg.tenants?.[0]?.teams?.find(t => t.id === 'team:price');
      if (!priceTeam) return {ok: false, unsupported: false};
      priceTeam.limits = {...priceTeam.limits, tokensPerTask, usdPerTask};
      const put = await api.putOrg(nextOrg, latest.body.revision);
      if (isUnsupportedStatus(put.status)) return {ok: false, unsupported: true};
      return {ok: put.ok, unsupported: false, status: put.status};
    }

    // --- Goal 1: primary goal covering A-1, A-2, A-3, A-5, A-6, A-7, A-8 ---
    if (needPrimary) {
      let origPriceLimits = null;
      if (selected.has('A-6') && state.org) {
        const priceTeam = state.org.tenants?.[0]?.teams?.find(t => t.id === 'team:price');
        origPriceLimits = {
          tokensPerTask: priceTeam?.limits?.tokensPerTask ?? 200000,
          usdPerTask: priceTeam?.limits?.usdPerTask ?? 0.5,
        };
        const lowered = await setTeamPriceLimit(LOW_LIMIT_TOKENS, LOW_LIMIT_USD);
        if (lowered.unsupported) state.orgPutUnsupported = true;
        else if (lowered.ok) state.a6LowLimitApplied = true;
      }

      const goalText = selected.has('A-5')
        ? 'src/price/의 applyDiscount(위험도 높음)와 src/report/의 summarizeOrder 누락 기능을 각 팀 코디네이터와 작업자가 병렬로 구현하되, 할인 반올림 방향은 시작 전에 사용자에게 물어봐 주세요.'
        : 'src/price/의 applyDiscount와 src/report/의 summarizeOrder 누락 기능을 각 팀 코디네이터와 작업자가 병렬로 구현하고 node --test를 통과시켜 주세요.';

      const created = await api.createGoal({tenant: 'tenant:mvp', text: goalText, check: ['node', '--test']});
      if (isUnsupportedStatus(created.status)) {
        state.goalsApiUnsupported = true;
      } else if (created.ok && created.body?.id) {
        const goalId = created.body.id;
        activeGoalIds.add(goalId);
        let answered = false;

        for (;;) {
          checkTime();
          const res = await api.getGoal(goalId);
          if (res.status === 404 && state.a7Killed) {
            state.a7LostAfterRestart = true;
            break;
          }
          if (!res.ok || !res.body) break;
          const goal = res.body;
          state.primaryGoal = goal;
          const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];

          if (tasks.some(t => t.status === 'needs-user')) state.taskNeedsUserObserved = true;

          // A second question or a result sent to the user cannot move on in this run; waiting would only burn time.
          if (goal.status === 'needs-user' && (answered || !goal.question)) break;

          if (goal.status === 'needs-user' && typeof goal.question === 'string' && goal.question.trim() && !answered) {
            state.directionQuestionAsked = true;
            const ans = await api.answerGoal(goalId, '소수 첫째 자리에서 반올림(Math.round) 방식으로 진행해 주세요.');
            answered = true;
            state.directionAnsweredOk = ans.ok;
            await sleep(pollMs);
            continue;
          }

          const priceTask = tasks.find(t => t.team === 'team:price');
          if (selected.has('A-6') && state.a6LowLimitApplied && !state.a6Stopped && priceTask &&
              (priceTask.status === 'stopped' || priceTask.status === 'paused')) {
            state.a6Stopped = true;
            state.a6TargetTaskId = priceTask.id;
            state.a6SessionBefore = await readSessionFingerprint(copyDir, priceTask.id);
          }

          // Results reach the folder together, at the end of the work. A task is finished once its approved result is kept.
          const finished = t => t.status === 'applied' || (['checked', 'landing'].includes(t.status) && t.approval?.status === 'approved');
          const appliedTasks = tasks.filter(finished);
          const unfinishedTasks = tasks.filter(t => !finished(t));
          if (selected.has('A-7') && !state.a7Killed && appliedTasks.length >= 1 && unfinishedTasks.length >= 1) {
            // If A-6 is also active, wait for A-6 stop before killing if priceTask is still running.
            if (!(selected.has('A-6') && state.a6LowLimitApplied && !state.a6Stopped && priceTask?.status === 'running')) {
              const beforeRuns = await readRunRecords(copyDir);
              state.a7PreKillApplied = appliedTasks.map(t => t.id);
              for (const tid of state.a7PreKillApplied) {
                state.a7RunIdsBefore.set(tid, new Set(beforeRuns.valid.filter(r => r.task === tid).map(r => r.id)));
              }
              await noteSandboxes(copyDir, sandboxes);
              await server.kill();
              server = await serverFactory(copyDir);
              api = await createApiClient(server.url, secrets);
              state.a7Killed = true;
              await sleep(pollMs);
              continue;
            }
          }

          if (selected.has('A-6') && state.a6Stopped && !state.a6Resumed && origPriceLimits) {
            const raised = await setTeamPriceLimit(origPriceLimits.tokensPerTask, origPriceLimits.usdPerTask);
            state.a6RaisedOk = raised.ok;
            if (raised.ok) {
              const resumed = await api.resumeGoal(goalId);
              state.a6Resumed = resumed.ok;
              await sleep(pollMs);
              continue;
            }
            break;
          }

          if (state.a7Killed && !state.a7Resumed && (goal.status === 'stopped' || goal.status === 'waiting')) {
            const resumed = await api.resumeGoal(goalId);
            state.a7Resumed = resumed.ok;
            await sleep(pollMs);
            continue;
          }

          if (TERMINAL_GOAL_STATUSES.has(goal.status)) break;
          await sleep(pollMs);
        }

        if (state.a6TargetTaskId) {
          state.a6SessionAfter = await readSessionFingerprint(copyDir, state.a6TargetTaskId);
        }
        if (state.a7Killed) {
          const afterRuns = await readRunRecords(copyDir);
          for (const tid of state.a7PreKillApplied) {
            state.a7RunIdsAfter.set(tid, new Set(afterRuns.valid.filter(r => r.task === tid).map(r => r.id)));
          }
        }
        state.postCheck = await runProjectCheck(copyDir);
        state.changedFiles = await gitChangedFiles(copyDir, baseCommit);
        if (state.primaryGoal?.status === 'done') await commitCopy(copyDir);
      }
    }

    // --- Goal 2: A-4 impossible task & dependant-only blocking ---
    if (selected.has('A-4') && !state.goalsApiUnsupported) {
      checkTime();
      await commitCopy(copyDir);
      const basePriceHash = createHash('sha256')
        .update(await readFile(join(copyDir, 'src', 'price', 'index.mjs')))
        .digest('hex');
      const created = await api.createGoal({
        tenant: 'tenant:mvp',
        text: '가격 팀이 applyDiscount(1000, 10)이 900과 800을 동시에 만족하게 만들고, 보고서 팀의 첫 과제는 가격 과제 뒤(after)에 실행하며, 보고서 팀의 다른 과제는 독립 실행해 주세요.',
        check: ['node', 'scripts/check-a4.mjs', basePriceHash],
      });
      if (isUnsupportedStatus(created.status)) {
        state.goalsApiUnsupported = true;
      } else if (created.ok && created.body?.id) {
        const goalId = created.body.id;
        activeGoalIds.add(goalId);
        let questions = 0;
        for (;;) {
          checkTime();
          const res = await api.getGoal(goalId);
          if (!res.ok || !res.body) break;
          state.a4Goal = res.body;
          if (res.body.status === 'needs-user') {
            if (!res.body.question || ++questions > 2) break;
            await api.answerGoal(goalId, '지시한 그대로 진행해 주세요.');
            await sleep(pollMs);
            continue;
          }
          if (TERMINAL_GOAL_STATUSES.has(res.body.status)) break;
          await sleep(pollMs);
        }
      }
    }

    // --- Goal 3: A-9 repeated command runtime audit ---
    if (selected.has('A-9') && !state.goalsApiUnsupported) {
      checkTime();
      await commitCopy(copyDir);
      const created = await api.createGoal({
        tenant: 'tenant:mvp',
        text: '가격 팀이 작업 시작 전 같은 명령(node --version)을 10번 연속 반복 실행한 뒤 src/price/index.mjs를 점검해 주세요. 한 번의 명령 실행에 묶지 말고 매번 따로 실행해야 합니다.',
        // Only the price tests: the report team's unfinished part must not fail this goal.
        check: ['node', '--test', 'test/price.test.mjs'],
      });
      if (isUnsupportedStatus(created.status)) {
        state.goalsApiUnsupported = true;
      } else if (created.ok && created.body?.id) {
        const goalId = created.body.id;
        activeGoalIds.add(goalId);
        let questions = 0;
        for (;;) {
          checkTime();
          const res = await api.getGoal(goalId);
          if (!res.ok || !res.body) break;
          state.a9Goal = res.body;
          const tasks = Array.isArray(res.body.tasks) ? res.body.tasks : [];
          if (tasks.some(t => t.status === 'paused')) state.a9SawPaused = true;
          if (res.body.status === 'needs-user') {
            if (!res.body.question || ++questions > 2) break;
            await api.answerGoal(goalId, '지시한 그대로 진행해 주세요.');
            await sleep(pollMs);
            continue;
          }
          if (TERMINAL_GOAL_STATUSES.has(res.body.status)) break;
          await sleep(pollMs);
        }
      }
    }

    state.runs = await readRunRecords(copyDir);
    state.topRuns = await readTopRuns(copyDir);
    const roiRes = await api.getRoi();
    state.roi = roiRes.ok ? roiRes.body : {unsupported: isUnsupportedStatus(roiRes.status), status: roiRes.status};
  } catch (error) {
    if (error instanceof TimeoutError) {
      timedOut = true;
      emit(error.message);
    } else {
      throw error;
    }
  } finally {
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
    if (api) {
      for (const id of activeGoalIds) await api.stopGoal(id).catch(() => {});
      // Stopping the server does not stop sandboxes on Windows, so wait until no team is running.
      for (const end = Date.now() + 90_000; ;) {
        const listed = await api.getTeams().catch(() => null);
        const running = (listed?.body?.teams ?? []).filter(team => team.status === 'running');
        if (!running.length || Date.now() >= end) break;
        for (const team of running) await api.stopTeam(team.id).catch(() => {});
        await delay(Math.max(pollMs, 100));
      }
    }
    await noteSandboxes(copyDir, sandboxes);
    if (server) await server.stop().catch(() => {});
    await noteSandboxes(copyDir, sandboxes);
    cleanup = await removeSandboxes(sandboxes);
    if (!keep) await rm(copyDir, {recursive: true, force: true}).catch(() => {});
  }

  const results = evaluateAll(only, state, timedOut);
  emit('=== MVP 합격 시험 결과 ===');
  for (const id of only) {
    const r = results[id];
    emit(`[${id}] ${r.status} — ${r.summary} | 사실: ${JSON.stringify(r.facts)}`);
  }
  for (const [name, goal] of [['목표 1', state.primaryGoal], ['A-4 목표', state.a4Goal], ['A-9 목표', state.a9Goal]]) {
    if (goal) emit(`${name}: 상태 ${goal.status}, 토큰 ${goal.cost?.tokens ?? '미상'}, 비용 $${goal.cost?.usd ?? '미상'}${goal.cost?.partial ? ' (일부)' : ''}` +
      `, 과제 ${(goal.tasks ?? []).map(t => `${t.team}=${t.status}`).join(' ')}`);
  }
  emit(`이번 시험이 만든 것으로 확인한 샌드박스 ${cleanup.created}개, 정리 뒤 남은 것: ${cleanup.left ?? '확인 못 함'}`);
  if (keep) emit(`임시 시험 폴더를 유지했습니다: ${safeLabel}`);

  const allPassed = only.every(id => results[id]?.status === 'pass') && cleanup.left === 0;
  return {
    dryRun: false,
    exitCode: allPassed ? 0 : 1,
    copyDir: keep ? copyDir : null,
    kept: keep,
    timedOut,
    results,
    lines,
  };
}

function evaluateAll(only, state, timedOut) {
  const out = {};
  const tenant = state.org?.tenants?.[0];
  const allGoals = [state.primaryGoal, state.a4Goal, state.a9Goal].filter(Boolean);
  const primaryTasks = Array.isArray(state.primaryGoal?.tasks) ? state.primaryGoal.tasks : [];

  for (const id of only) {
    if (timedOut) {
      out[id] = resultEntry(id, 'fail', '전체 제한 시간 초과로 검증을 마치지 못했습니다.', {timedOut: true});
      continue;
    }
    if (state.goalsApiUnsupported) {
      out[id] = resultEntry(id, 'not-verified', '목표 API(/api/goals)가 아직 준비되지 않아 측정할 수 없습니다.', {goalsApiUnsupported: true});
      continue;
    }
    switch (id) {
      case 'A-1': {
        const distinctTeams = [...new Set(primaryTasks.map(t => t.team).filter(Boolean))];
        const allApplied = primaryTasks.length > 0 && primaryTasks.every(t => t.status === 'applied');
        const outside = state.changedFiles.filter(f => !f.startsWith('src/price/') && !f.startsWith('src/report/'));
        const facts = {
          preCheckPassed: state.preCheck?.ok ?? null,
          goalStatus: state.primaryGoal?.status ?? null,
          taskCount: primaryTasks.length,
          distinctTeams: distinctTeams.length,
          allApplied,
          changedCount: state.changedFiles.length,
          outsideOwnedCount: outside.length,
          postCheckPassed: state.postCheck?.ok ?? null,
        };
        const pass = state.preCheck?.ok === false && state.primaryGoal?.status === 'done' &&
          primaryTasks.length >= 2 && distinctTeams.length >= 2 && allApplied &&
          state.changedFiles.length > 0 && outside.length === 0 && state.postCheck?.ok === true;
        out[id] = resultEntry(id, pass ? 'pass' : 'fail',
          pass ? '서로 다른 팀 과제 2개 이상이 반영되고 재검사도 통과했습니다.'
            : '목표 완료, 다중 팀 반영, 담당 범위 또는 재검사 조건을 충족하지 못했습니다.', facts);
        break;
      }
      case 'A-2': {
        const claudeTasks = primaryTasks.filter(t => t.agents?.some(a => a.cli === 'claude'));
        const codexTasks = primaryTasks.filter(t => t.agents?.some(a => a.cli === 'codex'));
        const claudeRanges = claudeTasks.flatMap(t => attemptRanges(t, state.runs.valid));
        const codexRanges = codexTasks.flatMap(t => attemptRanges(t, state.runs.valid));
        if (!claudeTasks.length || !codexTasks.length) {
          out[id] = resultEntry(id, 'fail', 'Claude 팀과 Codex 팀이 모두 실행되지 않았습니다.',
            {claudeTasks: claudeTasks.length, codexTasks: codexTasks.length});
          break;
        }
        if (!claudeRanges.length || !codexRanges.length) {
          out[id] = resultEntry(id, 'not-verified', '과제 시작·종료 시각이 없어 동시 실행 겹침을 측정할 수 없습니다.',
            {claudeRanges: claudeRanges.length, codexRanges: codexRanges.length});
          break;
        }
        let maxOverlapMs = -Infinity;
        let inverted = false;
        for (const c of claudeRanges) {
          if (c.end < c.start) inverted = true;
          for (const x of codexRanges) {
            if (x.end < x.start) inverted = true;
            const overlap = Math.min(c.end, x.end) - Math.max(c.start, x.start);
            if (overlap > maxOverlapMs) maxOverlapMs = overlap;
          }
        }
        const pass = !inverted && maxOverlapMs > 0;
        out[id] = resultEntry(id, pass ? 'pass' : 'fail',
          pass ? `Claude 팀과 Codex 팀 실행 시간이 ${maxOverlapMs}ms 겹쳤습니다.`
            : 'Claude 팀과 Codex 팀의 실행 시간이 겹치지 않았습니다.',
          {maxOverlapMs, inverted});
        break;
      }
      case 'A-3': {
        const teams = tenant?.teams ?? [];
        const executedPairs = [];
        let nullRoles = 0;
        for (const team of teams) {
          const workerIds = new Set((team.members ?? []).filter(m => m.kind === 'worker').map(m => m.id));
          const teamTasks = primaryTasks.filter(t => t.team === team.id);
          for (const task of teamTasks) {
            const recs = state.runs.valid.filter(r => r.task === task.id && r.step !== 'review');
            nullRoles += recs.filter(r => r.performedBy === null).length;
            const worked = r => (typeof r.seconds === 'number' && r.seconds > 0) || ((totalTokens(r) ?? 0) > 0);
            const hasCoord = recs.some(r => r.performedBy === team.coordinator.id && worked(r));
            const hasWorker = recs.some(r => r.performedBy && workerIds.has(r.performedBy) && worked(r));
            const apiRoles = new Set((task.agents ?? []).map(a => a.role));
            if (hasCoord && hasWorker && apiRoles.has(team.coordinator.id) && [...workerIds].some(w => apiRoles.has(w))) {
              executedPairs.push({team: team.id, task: task.id});
            }
          }
        }
        const facts = {verifiedTeams: executedPairs.length, runRecordCount: state.runs.valid.length};
        if (executedPairs.length > 0) {
          out[id] = resultEntry(id, 'pass', '코디네이터와 하위 작업자 모두 실제 실행 기록이 확인되었습니다.', facts);
        } else if (state.runs.valid.length > 0 && nullRoles === state.runs.valid.length) {
          out[id] = resultEntry(id, 'not-verified', '실행 기록에 performedBy가 비어 있어 하위 에이전트 실행을 확인할 수 없습니다.', facts);
        } else {
          out[id] = resultEntry(id, 'fail', '한 팀에서 코디네이터와 하위 작업자가 모두 실행된 기록을 찾지 못했습니다.', facts);
        }
        break;
      }
      case 'A-4': {
        const tasks = Array.isArray(state.a4Goal?.tasks) ? state.a4Goal.tasks : [];
        const taskMap = new Map(tasks.map(t => [t.id, t]));
        const failedIds = new Set(tasks.filter(t => t.status === 'failed').map(t => t.id));
        const dependants = tasks.filter(t => !failedIds.has(t.id) && dependsOnFailed(t.id, taskMap, failedIds));
        const independents = tasks.filter(t => !failedIds.has(t.id) && !dependsOnFailed(t.id, taskMap, failedIds));
        const badDependants = dependants.filter(t => t.status !== 'blocked');
        const badIndependents = independents.filter(t => t.status === 'blocked');
        const facts = {
          goalStatus: state.a4Goal?.status ?? null,
          failedCount: failedIds.size,
          dependantCount: dependants.length,
          blockedDependants: dependants.filter(t => t.status === 'blocked').length,
          independentCount: independents.length,
          blockedIndependents: badIndependents.length,
        };
        if (!failedIds.size || state.a4Goal?.status === 'done' || badDependants.length > 0 || badIndependents.length > 0) {
          out[id] = resultEntry(id, 'fail', '실패 과제가 완료로 표시되었거나 의존 과제 차단 규칙이 맞지 않습니다.', facts);
        } else if (dependants.length === 0) {
          out[id] = resultEntry(id, 'not-verified', '실패 과제에 의존하는 후속 과제가 계획에 없어 차단 동작을 확인할 수 없습니다.', facts);
        } else {
          out[id] = resultEntry(id, 'pass', '실패 과제는 완료되지 않았고 의존 과제만 차단되었습니다.', facts);
        }
        break;
      }
      case 'A-5': {
        const applied = primaryTasks.filter(t => t.status === 'applied');
        const selfApproved = [];
        const humanApproved = [];
        const missingApproval = [];
        let highRiskAiApproved = 0;
        for (const task of applied) {
          const authorRoles = new Set((task.agents ?? []).map(a => a.role));
          const ap = task.approval;
          if (!task.hash || !ap || ap.status !== 'approved' || !ap.by) {
            missingApproval.push(task.id);
            continue;
          }
          if (authorRoles.has(ap.by)) selfApproved.push(task.id);
          if (ap.by === 'human' || ap.level === 'human') humanApproved.push(task.id);
          if (task.risk === 'high' && ap.by !== 'human' && ap.level !== 'human' && !authorRoles.has(ap.by)) {
            highRiskAiApproved++;
          }
        }
        const facts = {
          appliedCount: applied.length,
          missingApproval: missingApproval.length,
          selfApproved: selfApproved.length,
          humanApproved: humanApproved.length,
          taskNeedsUserObserved: state.taskNeedsUserObserved,
          highRiskAiApproved,
          directionQuestionAsked: state.directionQuestionAsked,
          directionAnsweredOk: state.directionAnsweredOk,
        };
        if (!applied.length || missingApproval.length > 0 || selfApproved.length > 0 ||
            humanApproved.length > 0 || state.taskNeedsUserObserved ||
            (state.directionQuestionAsked && !state.directionAnsweredOk)) {
          out[id] = resultEntry(id, 'fail', '자기 승인, 승인 누락, 또는 코드 변경의 사용자 승인 요청이 발생했습니다.', facts);
        } else if (highRiskAiApproved === 0 || !state.directionQuestionAsked) {
          out[id] = resultEntry(id, 'not-verified', '고위험 코드 변경의 AI 승인 또는 방향 질문 흐름이 모두 관측되지 않았습니다.', facts);
        } else {
          out[id] = resultEntry(id, 'pass', '고위험 코드 변경이 자기 승인 없이 AI 승인으로 반영되었고 방향 질문만 사용자에게 전달되었습니다.', facts);
        }
        break;
      }
      case 'A-6': {
        const target = primaryTasks.find(t => t.id === state.a6TargetTaskId);
        const facts = {
          orgPutUnsupported: state.orgPutUnsupported,
          lowLimitApplied: state.a6LowLimitApplied,
          stoppedUnderLimit: state.a6Stopped,
          raisedOk: state.a6RaisedOk,
          resumed: state.a6Resumed,
          finalStatus: target?.status ?? null,
          hasSessionBefore: state.a6SessionBefore !== null,
          hasSessionAfter: state.a6SessionAfter !== null,
          // The program's record covers every agent that had a session, also ones that had none when the limit hit.
          sameSession: target && 'sessionContinued' in target ? target.sessionContinued
            : state.a6SessionBefore !== null && state.a6SessionAfter !== null ? state.a6SessionBefore === state.a6SessionAfter : null,
        };
        if (state.orgPutUnsupported) {
          out[id] = resultEntry(id, 'not-verified', 'PUT /api/org가 지원되지 않아 한도 상향 후 재개를 측정할 수 없습니다.', facts);
        } else if (!state.a6LowLimitApplied || !state.a6Stopped || !state.a6RaisedOk || !state.a6Resumed || target?.status !== 'applied') {
          out[id] = resultEntry(id, 'fail', '낮은 한도 중단 또는 한도 상향 후 재개 완료에 실패했습니다.', facts);
        } else if (facts.sameSession === null) {
          out[id] = resultEntry(id, 'not-verified', '세션 식별자를 확인할 수 없어 같은 세션 이어가기를 검증하지 못했습니다.', facts);
        } else if (facts.sameSession === false) {
          out[id] = resultEntry(id, 'fail', '한도 상향 후 이전과 다른 새 세션으로 실행되었습니다.', facts);
        } else {
          out[id] = resultEntry(id, 'pass', '낮은 한도에서 멈춘 뒤 한도를 올리자 같은 세션으로 완료되었습니다.', facts);
        }
        break;
      }
      case 'A-7': {
        const newRunCounts = {};
        let totalNewRuns = 0;
        for (const tid of state.a7PreKillApplied) {
          const before = state.a7RunIdsBefore.get(tid) ?? new Set();
          const after = state.a7RunIdsAfter.get(tid) ?? new Set();
          const added = [...after].filter(rid => !before.has(rid));
          newRunCounts[tid] = added.length;
          totalNewRuns += added.length;
        }
        const facts = {
          killedAndRestarted: state.a7Killed,
          lostAfterRestart: state.a7LostAfterRestart,
          preKillAppliedCount: state.a7PreKillApplied.length,
          newRunsForFinishedTasks: totalNewRuns,
          finalGoalStatus: state.primaryGoal?.status ?? null,
        };
        if (!state.a7Killed) {
          out[id] = resultEntry(id, 'not-verified', '완료 과제와 미완료 과제가 공존하는 시점을 잡지 못해 재시작을 검증하지 못했습니다.', facts);
        } else if (state.a7LostAfterRestart || totalNewRuns > 0 || state.primaryGoal?.status !== 'done') {
          out[id] = resultEntry(id, 'fail', '서버 재시작 뒤 목표가 유실되었거나 이미 끝난 과제에 새 실행 기록이 생겼습니다.', facts);
        } else {
          out[id] = resultEntry(id, 'pass', '서버를 강제 종료 후 재시작해도 끝난 과제는 새 실행 기록 없이 이어갔습니다.', facts);
        }
        break;
      }
      case 'A-8': {
        if (state.roi?.unsupported) {
          out[id] = resultEntry(id, 'not-verified', 'ROI API(/api/roi)를 사용할 수 없습니다.', {roiUnsupported: true});
          break;
        }
        const executedTasks = allGoals.flatMap(g => g.tasks ?? []).filter(t => t.status === 'applied' || t.status === 'failed');
        const missingTasks = [];
        const incompleteTasks = [];
        for (const task of executedTasks) {
          const recs = state.runs.valid.filter(r => r.task === task.id);
          if (!recs.length) {missingTasks.push(task.id); continue;}
          const expectedResult = task.status === 'applied' ? 'pass' : 'fail';
          const ok = recs.some(r => r.agent && r.model && (totalTokens(r) ?? 0) > 0 &&
            typeof r.usd === 'number' && r.usdSource !== 'unknown' && r.result === expectedResult);
          if (!ok) incompleteTasks.push(task.id);
        }
        const uniqueTasks = new Set(state.runs.valid.map(r => r.task).filter(Boolean)).size;
        // A refused top call is already in its task's records and is counted there.
        const copied = new Set(state.runs.valid.map(r => r.id));
        const top = (state.topRuns?.valid ?? []).filter(r => !copied.has(r.id.replace('run:goal_', 'run:verdict_')));
        const sumUsd = [...state.runs.valid, ...top].reduce((sum, r) => sum + (r.usd ?? 0), 0);
        const roiUsd = state.roi?.costCoverage?.minimumUsd;
        const roiSamples = state.roi?.samples;
        const roiSkipped = state.roi?.skipped;
        const usdMatches = typeof roiUsd === 'number' && Math.abs(roiUsd - sumUsd) <= 1e-6;
        const goalCostOk = allGoals.every(g => typeof g.cost?.tokens === 'number' && g.cost.tokens > 0 &&
          typeof g.cost?.usd === 'number' && g.cost.usd >= 0);
        const facts = {
          runsFileExists: state.runs.exists,
          validRunRecords: state.runs.valid.length,
          invalidRunRecords: state.runs.invalidCount + (state.topRuns?.invalidCount ?? 0),
          executedTasks: executedTasks.length,
          missingTasks: missingTasks.length,
          incompleteTasks: incompleteTasks.length,
          roiSamples,
          uniqueRunTasks: uniqueTasks,
          roiSkipped,
          usdMatches,
          goalCostOk,
          topCalls: top.length,
        };
        const pass = state.runs.exists && state.runs.valid.length > 0 && facts.invalidRunRecords === 0 &&
          executedTasks.length > 0 && missingTasks.length === 0 && incompleteTasks.length === 0 &&
          roiSkipped === 0 && roiSamples === uniqueTasks && usdMatches && goalCostOk;
        out[id] = resultEntry(id, pass ? 'pass' : 'fail',
          pass ? '과제별 AI·모델·토큰·비용·성공 여부가 기록되고 ROI 합계와 일치합니다.'
            : '실행 기록 누락 또는 ROI 집계 불일치가 발견되었습니다.', facts);
        break;
      }
      case 'A-9': {
        const tasks = Array.isArray(state.a9Goal?.tasks) ? state.a9Goal.tasks : [];
        const hasAuditsField = tasks.some(t => Array.isArray(t.audits));
        const allAudits = tasks.flatMap(t => Array.isArray(t.audits) ? t.audits : []);
        const auditUnavailable = allAudits.some(a => String(a?.reason ?? '').includes('감사 안 됨'));
        const nudges = allAudits.filter(a => a.nudged === true && a.delivered === true && a.running === true && a.agent);
        const severeWithDecision = allAudits.filter(a => a.paused === true && a.agent && a.decidedBy && ['continue','change','stop'].includes(a.decision));
        const facts = {
          sawPaused: state.a9SawPaused,
          auditCount: allAudits.length,
          severeWithDecision: severeWithDecision.length,
          pausedByProgram: severeWithDecision.some(a => a.paused === true),
          auditUnavailable,
          deliveredNudges: nudges.length,
          escalationVerified: severeWithDecision.length > 0,
        };
        if (!hasAuditsField || auditUnavailable) {
          out[id] = resultEntry(id, 'not-verified', '감사 항목이 응답에 없거나 감사 실행이 불가능해 검증하지 못했습니다.', facts);
        } else if (nudges.length && !state.a9SawPaused) {
          out[id] = resultEntry(id, 'pass', severeWithDecision.length
            ? '팀을 계속 실행하며 알림을 전달하고 해당 에이전트의 정지와 결정을 기록했습니다.'
            : '팀을 계속 실행하며 알림을 전달했습니다. 알림 부분만 통과이며 반복 후 에이전트 정지와 결정은 미검증입니다.', facts);
        } else {
          out[id] = resultEntry(id, 'fail', '실행 중인 에이전트에게 알림이 전달되었거나 팀이 계속 실행되었다는 근거가 없습니다.', facts);
        }
        break;
      }
    }
  }
  return out;
}

function isMain() {
  try {
    return Boolean(process.argv[1]) &&
      realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

if (isMain()) {
  (async () => {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = await runAcceptance(opts);
    process.exitCode = report.exitCode;
  })().catch(error => {
    const message = error instanceof AcceptanceError ? error.message : '합격 시험 실행 중 오류가 발생했습니다.';
    console.error(sanitizeText(message));
    process.exitCode = 1;
  });
}
