// The screen acceptance U-1..U-11 of docs/specs/app-ui.md section 6: the real server with its own temporary app data
// and fixture repositories, the real screens in headless Edge, real models. Nothing starts without --yes.
// --app runs the server of a packaged app copy instead of the sources. U-7C is U-7 with two real container teams.
// A test passes only on observed facts; what was not run is printed as 미검증.
import {execFile as execFileCb, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {freemem, homedir, tmpdir} from 'node:os';
import {basename, delimiter, dirname, join, resolve, sep} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs, promisify} from 'node:util';

const execFile = promisify(execFileCb);
const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), '..');
export const ALL_TESTS = Object.freeze(['U-1', 'U-2', 'U-3', 'U-4', 'U-5', 'U-6', 'U-7', 'U-7C', 'U-8', 'U-9', 'U-10', 'U-11']);
const PARTS = ['a', 'b', 'c', 'd'];
// Cheapest first. U-10 reads the run screen U-4 leaves behind, so it comes after it.
export const ORDER = Object.freeze(['U-2', 'U-1', 'U-11', 'U-4', 'U-10', 'U-9', 'U-8', 'U-6', 'U-7', 'U-7C', 'U-3', 'U-5']);
// What one test is expected to cost at most. A test that would pass the budget is not started.
const ESTIMATE = {'U-1': 0.5, 'U-2': 0, 'U-3': 1.2, 'U-4': 0.3, 'U-5': 1, 'U-6': 0.2, 'U-7': 0.8, 'U-7C': 0.8, 'U-8': 0.3, 'U-9': 0.3, 'U-10': 0, 'U-11': 0.6};
// With --app, U-3 uses the cheapest worker.
const estimate = (id, app) => app && id === 'U-3' ? 0.6 : ESTIMATE[id];
const MAX_BUDGET = 5;
/** A chat turn reports no price, so this much is counted for each. */
const CHAT_TURN_USD = 0.03;
const HAIKU = {agent: 'claude', model: 'claude-haiku-5-5'};
const SOL = {agent: 'codex', model: 'gpt-6.1-sol', effort: 'low'};
const AGY_CHAT = 'gemini-4-hydrogen-low';
const ENDED = new Set(['done', 'unchecked', 'failed', 'stopped']);
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;

/** Results and logs are passed on to others, so no path in them names the user's folder, however it is written. */
export const withoutHome = (value, home = homedir()) => [home, home.replaceAll('\\', '/'), home.replaceAll('\\', '\\\\')]
  .reduce((text, path) => path ? text.split(path).join('<home>') : text, String(value ?? ''));

export function parseCliArgs(argv) {
  const usage = '사용법: node scripts/ui-acceptance.mjs [--only U-3,U-4] [--parts a,b,c,d(U-11)] [--app 설치본폴더] [--yes] [--keep] [--budget 달러] [--ledger 파일] [--json 파일] [--shots 폴더]';
  let values;
  try {
    ({values} = parseArgs({args: argv, allowPositionals: false, options: {only: {type: 'string'}, yes: {type: 'boolean', default: false},
      keep: {type: 'boolean', default: false}, budget: {type: 'string'}, ledger: {type: 'string'}, json: {type: 'string'}, shots: {type: 'string'},
      app: {type: 'string'}, parts: {type: 'string'}}}));
  } catch {throw Error(usage);}
  let only = [...ALL_TESTS];
  if (values.only !== undefined) {
    const raw = values.only.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    const bad = raw.filter(id => !ALL_TESTS.includes(id));
    if (!raw.length || bad.length) throw Error(`알 수 없는 시험 번호입니다: ${bad.join(', ') || '(없음)'}. ${usage}`);
    only = ALL_TESTS.filter(id => raw.includes(id));
  }
  const budget = values.budget === undefined ? MAX_BUDGET : Number(values.budget);
  if (!(budget > 0 && budget <= MAX_BUDGET)) throw Error(`--budget은 0보다 크고 ${MAX_BUDGET} 이하여야 합니다.`);
  let parts = [...PARTS];
  if (values.parts !== undefined) {
    const raw = values.parts.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!raw.length || raw.some(part => !PARTS.includes(part))) throw Error(`--parts는 ${PARTS.join(', ')} 중에서 고르세요. ${usage}`);
    parts = PARTS.filter(part => raw.includes(part));
  }
  return {only, parts, app: values.app === undefined ? undefined : resolve(values.app), yes: values.yes, keep: values.keep, budget, json: values.json, shots: values.shots,
    ledger: values.ledger ?? join(tmpdir(), 'agent-world-ui-acceptance-spend.json')};
}

/** passed only when something was checked and every check was observed to hold. */
export function verdict(checks) {
  if (checks.some(check => check.ok === false)) return 'failed';
  return !checks.length || checks.some(check => check.ok === null) ? '미검증' : 'passed';
}

/** Spend is kept in a file, so that runs with --only share one budget. An unknown price stays unknown and counts as assumed. */
export async function createLedger(file, budget) {
  let entries = [];
  try {entries = JSON.parse(await readFile(file, 'utf8')).entries ?? [];}
  catch (error) {if (error.code !== 'ENOENT') throw Error('지출 기록 파일을 읽지 못했습니다. 확인한 뒤 다시 실행하세요.');}
  const spent = () => Number(entries.reduce((sum, e) => sum + (e.usd ?? e.assumedUsd ?? 0), 0).toFixed(4));
  return {
    spent, allows: estimate => spent() + estimate <= budget,
    async add(entry) {
      entries.push(entry);
      await writeFile(file, JSON.stringify({entries}, null, 1));
    },
  };
}

/** The server of a packaged app, started as desktop/main.ts starts it. */
export function appLaunch(app, appData, sandboxReady) {
  const runtime = join(app, 'resources', 'runtime');
  return {file: join(runtime, 'node.exe'), args: [join(runtime, 'desktop', 'backend.mjs'), appData, runtime, sandboxReady ? 'sandbox-ready' : 'sandbox-pending']};
}
/** A copy that lacks a file, or could find a package outside itself, proves nothing about the app (E-30). */
export function appProblem(app, exists = existsSync) {
  const runtime = join(app, 'resources', 'runtime');
  if ((resolve(app) + sep).toLowerCase().startsWith((ROOT + sep).toLowerCase())) return '설치본 복사본은 저장소 밖에 두어야 합니다.';
  for (const path of [['node.exe'], ['desktop', 'backend.mjs'], ['node_modules', 'ws'], ['node_modules', 'node-pty']]) {
    if (!exists(join(runtime, ...path))) return `설치본에 ${path.join('/')}가 없습니다.`;
  }
  for (let dir = dirname(runtime); ; dir = dirname(dir)) {
    for (const name of ['ws', 'node-pty']) if (exists(join(dir, 'node_modules', name))) return `설치본 위쪽 폴더의 node_modules에 ${name}가 있습니다.`;
    if (dirname(dir) === dir) return null;
  }
}
/** The environment with one PATH, none of whose folders holds node. */
export function withoutNode(env, exists = existsSync) {
  const out = {...env};
  let path = '';
  for (const key of Object.keys(out)) if (/^path$/i.test(key)) {path ||= out[key]; delete out[key];}
  out.PATH = path.split(delimiter).filter(dir => dir && !['node.exe', 'node.cmd', 'node'].some(name => exists(join(dir.replaceAll('"', ''), name)))).join(delimiter);
  return out;
}
/** The address in the ready line of the app's server, or null for any other line. */
export function readyUrl(line) {
  try {
    const {type, url} = JSON.parse(line);
    return type === 'ready' && /^http:\/\/127\.0\.0\.1:\d+$/.test(url) ? url : null;
  } catch {return null;}
}
export function memoryGate(free) {
  return {ok: free >= 14 * 2 ** 30, gb: (Math.floor(free / 2 ** 30 * 10) / 10).toFixed(1)};
}

export function dryRun(args) {
  return ['=== 화면 합격 시험 실행 예정(사전 확인) ===',
    `선택한 시험: ${args.only.join(', ')}${args.only.includes('U-11') ? ` (U-11: ${args.parts.join(', ')})` : ''}`,
    ...args.app ? ['서버는 소스가 아니라 설치본 복사본에서, node가 없는 PATH로 시작합니다.'] : [],
    '임시 폴더에 앱 데이터와 시험 저장소를 만들고, 임의 포트의 로컬 서버를 화면 없는 Edge로 조작합니다.',
    `실제 모델: ${HAIKU.model}, ${SOL.model}(low), ${AGY_CHAT}. U-3은 claude-opus-5-6을 샌드박스에서 확인합니다.`,
    'U-3, U-5, U-7C는 sbx 샌드박스를 만들고, 끝나면 이번 실행이 만든 것만 지웁니다. U-7C는 빈 메모리가 14GB 이상일 때만 시작합니다.',
    `예상 비용 상한: $${args.only.reduce((sum, id) => sum + estimate(id, args.app), 0).toFixed(2)} (전체 예산 $${args.budget})`,
    '아무 서버나 에이전트도 시작하지 않았습니다. 실제 실행하려면 --yes 옵션을 붙이세요.'];
}

// ---- The server, in a process of its own so that a restart is a real one.
async function serve(config) {
  const {startWorld} = await import(pathToFileURL(join(ROOT, 'backend', 'lifecycle.ts')).href);
  const {appData} = config;
  const world = await startWorld({port: 0, appData, layoutFile: join(appData, 'workplace.json'), staticRoot: config.staticRoot,
    approvalDataRoot: join(appData, 'approval'), approvalEndpointRoot: join(appData, 'endpoint'),
    supervisorRequestsFile: join(appData, 'supervisor-requests.json'), dashboardActionsFile: join(appData, 'dashboard-actions.jsonl'),
    hookScript: join(ROOT, 'hooks', 'claude-approval.cjs')});
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await world.close().catch(() => {});
    process.exit(0);
  };
  process.on('message', message => {if (message === 'close') void close();});
  process.on('disconnect', () => void close());
  process.send({url: world.url});
}

function serverEnv() {
  const env = {...process.env};
  // A surrounding agent session or test runner must not change what the app starts.
  for (const key of Object.keys(env)) if (/^(?:ORCA_|AGENT_WORLD_|REASON_|CLAUDE_CODE_MESSAGING_|CLAUDE_CODE_SESSION_ID$|CLAUDE_CODE_ENTRYPOINT$|CLAUDE_CODE_SSE_PORT$|CLAUDECODE$|CLAUDE_EFFORT$|NODE_TEST_CONTEXT$|NODE_OPTIONS$)/.test(key)) delete env[key];
  return env;
}

async function sandboxDaemonRuns() {
  try {return JSON.parse((await execFile('sbx', ['daemon', 'status', '--format', 'json'], {encoding: 'utf8', windowsHide: true, timeout: 30_000})).stdout).status === 'running';}
  catch {return false;}
}
async function startServer(run) {
  let child, ready, close;
  if (run.app) {
    const env = withoutNode(serverEnv());
    for (const tool of ['sbx.exe', 'git.exe']) if (!env.PATH.split(delimiter).some(dir => existsSync(join(dir, tool)))) throw Error(`node를 뺀 PATH에 ${tool}이 없습니다.`);
    // The daemon is shared, so it is only asked: without it the app blocks container work.
    const {file, args} = appLaunch(run.app, run.appData, await sandboxDaemonRuns());
    child = spawn(file, args, {cwd: run.appData, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
    child.stdin.on('error', () => {});
    ready = new Promise(done => createInterface({input: child.stdout}).on('line', line => {const url = readyUrl(line); if (url) done(url);}));
    close = () => child.stdin.end('quit\n');
  } else {
    const config = {appData: run.appData, staticRoot: run.dist};
    child = spawn(process.execPath, ['--import', pathToFileURL(join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href, SELF, '--serve'],
      {cwd: run.cwd, env: {...serverEnv(), UI_ACCEPTANCE_SERVE: JSON.stringify(config)}, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true});
    ready = new Promise(done => child.once('message', message => done(/** @type {{url: string}} */ (message).url)));
    close = () => {if (child.connected) child.send('close');};
  }
  let errors = '';
  child.stderr.on('data', chunk => {errors = (errors + chunk).slice(-2000);});
  child.once('error', error => {errors = error.message;});
  const exited = new Promise(done => child.once('close', done));
  const url = await Promise.race([ready, exited.then(() => null), delay(60_000, null, {ref: false})]);
  if (!url) {
    child.kill('SIGKILL');
    throw Error('앱 서버가 시작되지 않았습니다: ' + errors.slice(-500));
  }
  return {url, child, exited, close};
}

// Every process with its parent and the time it was started, which tells a reused id apart.
async function processList() {
  if (process.platform !== 'win32') return [];
  const {stdout} = await execFile('powershell', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object {"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks) $($_.Name)"}'], {windowsHide: true, maxBuffer: 4 * 2 ** 20});
  return stdout.split(/\r?\n/).map(line => line.trim().split(' ')).filter(row => row.length >= 4)
    .map(row => ({id: Number(row[0]), parent: Number(row[1]), born: row[2], name: row.slice(3).join(' ')}));
}
/** The processes started below the given ones, by parent id. */
export function processesUnder(rows, roots) {
  const found = [], seen = new Set(roots);
  for (let added = true; added;) {
    added = false;
    for (const row of rows) if (seen.has(row.parent) && !seen.has(row.id)) {seen.add(row.id); found.push(row); added = true;}
  }
  return found;
}
// Only processes below one of ours are ever ended.
const descendants = async pid => processesUnder(await processList(), [pid]);
async function alive(list) {
  if (!list.length) return [];
  const now = new Set((await processList()).map(p => `${p.id} ${p.born}`));
  return list.filter(p => now.has(`${p.id} ${p.born}`));
}
const endProcess = p => execFile('taskkill', ['/PID', String(p.id), '/F'], {windowsHide: true}).catch(() => {});

async function stopServer(run) {
  const server = run.server;
  if (!server) return;
  run.server = null;
  const below = await descendants(server.child.pid).catch(() => []);
  server.close();
  const gone = await Promise.race([server.exited.then(() => true), delay(30_000, false, {ref: false})]);
  if (!gone) {
    await execFile('taskkill', ['/PID', String(server.child.pid), '/T', '/F'], {windowsHide: true}).catch(() => server.child.kill('SIGKILL'));
    await server.exited;
  }
  await delay(1000);
  for (const p of await alive(below).catch(() => [])) await endProcess(p);
  await delay(2000);
  run.leftProcesses.push(...(await alive(below).catch(() => [])).map(p => p.name));
}

// ---- Sandboxes: only names the app recorded in this run's own data are ever removed.
const sandboxName = /aw-[a-f0-9]{32}/g;
async function noteSandboxes(run) {
  const texts = [await readFile(join(run.appData, 'admission.json'), 'utf8').catch(() => '')];
  for (const project of await readdir(join(run.appData, 'projects')).catch(() => [])) {
    texts.push((await readdir(join(run.appData, 'projects', project, 'sandboxes')).catch(() => [])).join(' '));
  }
  for (const text of texts) for (const name of text.match(sandboxName) ?? []) run.sandboxes.add(name);
}
async function removeSandboxes(seen) {
  if (!seen.size) return 0;
  const present = async () => {
    const {stdout} = await execFile('sbx', ['ls'], {encoding: 'utf8', windowsHide: true, timeout: 60_000});
    const names = new Set(stdout.match(sandboxName) ?? []);
    return [...seen].filter(name => names.has(name));
  };
  try {
    for (const name of await present()) await execFile('sbx', ['rm', '--force', name], {windowsHide: true, timeout: 120_000}).catch(() => {});
    return (await present()).length;
  } catch {return null;}
}
// Only the name of an account the user already registered with sbx is read, never a value.
async function sandboxAccount() {
  const {stdout} = await execFile('sbx', ['secret', 'ls', '--global', '--quiet'], {encoding: 'utf8', windowsHide: true, timeout: 30_000});
  const name = stdout.split(/\r?\n/).map(line => line.trim()).filter(line => /^aw-claude-[a-z0-9-]+$/.test(line)).sort()[0];
  if (!name) throw Error('sbx에 등록된 Claude 계정(aw-claude-...)이 없습니다.');
  return {id: 'account:' + name.slice(3), agent: 'claude', label: 'acceptance'};
}

// ---- Fixtures
const git = async (cwd, ...args) => {
  // Without a folder git would act on whatever repository this script was started in.
  if (!cwd) throw Error('git 저장소 폴더가 없습니다.');
  return (await execFile('git', args, {cwd, encoding: 'utf8', windowsHide: true})).stdout;
};
async function makeRepo(run, name, files) {
  const dir = join(run.root, name);
  await mkdir(dir, {recursive: true});
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), {recursive: true});
    await writeFile(join(dir, path), text);
  }
  await git(dir, 'init', '-b', 'main');
  for (const [key, value] of [['user.name', 'UI Acceptance'], ['user.email', 'ui-acceptance@example.invalid'], ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false']]) await git(dir, 'config', key, value);
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-m', 'initial fixture');
  return dir;
}
const text = async path => (await readFile(path, 'utf8').catch(() => '')).replace(/\r\n/g, '\n');
const committed = async (repo, path) => (await git(repo, 'show', `HEAD:${path}`).catch(() => '')).replace(/\r\n/g, '\n');
const head = async repo => (await git(repo, 'rev-parse', 'HEAD')).trim();
async function filesUnder(dir) {
  return (await readdir(dir, {recursive: true, withFileTypes: true}).catch(() => [])).filter(e => e.isFile()).map(e => e.name);
}

// ---- The screens and the server's own answers
async function openApp(run, {lang = 'ko', width = 1280, theme = 'dark'} = {}) {
  run.server ??= await startServer(run);
  await run.context?.close();
  run.context = await run.browser.newContext({viewport: {width, height: 900}, colorScheme: theme, locale: 'ko-KR'});
  run.context.setDefaultTimeout(30_000);
  await run.context.addInitScript(value => {if (!localStorage.getItem('agent-world.lang')) localStorage.setItem('agent-world.lang', value);}, lang);
  const page = await run.context.newPage();
  page.on('pageerror', error => run.pageErrors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) run.pageErrors.push(message.text());});
  run.page = page;
  await page.goto(run.server.url + '/');
  await page.locator('.side').waitFor();
  return page;
}
async function restart(run, options) {
  await run.context?.close();
  run.context = null;
  await stopServer(run);
  return openApp(run, options);
}
const go = async (run, ...parts) => {
  await run.page.goto(`${run.server.url}/#${parts.map(encodeURIComponent).join('/')}`);
  await run.page.locator('.main').waitFor();
};
async function api(run, method, path, body) {
  const base = run.server.url;
  const {token} = await (await fetch(base + '/api/bootstrap', {signal: AbortSignal.timeout(10_000)})).json();
  const response = await fetch(base + path, {method, signal: AbortSignal.timeout(60_000), headers: {'x-agent-world-token': token,
    ...(method === 'GET' ? {} : {origin: base, 'content-type': 'application/json'})}, ...(method === 'GET' ? {} : {body: JSON.stringify(body ?? {})})});
  const value = await response.json().catch(() => null);
  return {status: response.status, ok: response.ok, body: value};
}
const route = id => '/api/projects/' + encodeURIComponent(id);
const projectData = (run, id) => join(run.appData, 'projects', createHash('sha256').update(id).digest('hex'));
const goalView = async (run, project, goal) => (await api(run, 'GET', `${route(project)}/goals/${encodeURIComponent(goal)}`)).body;
const goalList = async (run, project) => (await api(run, 'GET', `${route(project)}/goals`)).body?.goals ?? [];
const shot = async (run, name) => {
  const path = join(run.shots, `${run.id}-${name}.png`);
  await run.page.screenshot({path, fullPage: true});
  run.screenshots.push(path);
};

async function addProject(run, name, folder) {
  const page = run.page;
  await page.locator('.side .tabs button', {hasText: 'Work'}).click();
  await page.getByRole('button', {name: '+ 새 프로젝트'}).click();
  await page.getByLabel('이름', {exact: true}).fill(name);
  await page.getByLabel('폴더', {exact: true}).fill(folder);
  await page.getByRole('button', {name: '만들기'}).click();
  await page.locator('h1.prj-title', {hasText: name}).waitFor();
  return (await api(run, 'GET', '/api/projects')).body.projects.find(p => p.name === name).id;
}
async function setCheck(run, project, check) {
  const answer = await api(run, 'PATCH', route(project), {check});
  if (!answer.ok) throw Error('검사 명령을 저장하지 못했습니다.');
}
// The team screen: above, the settings of the box chosen on the map; below, the map.
const AI_ROWS = {ko: {agent: '에이전트', model: '모델', effort: '추론 수준', done: '완료'}, en: {agent: 'Agent', model: 'Model', effort: 'Reasoning', done: 'Done'}};
const teamBox = (page, name) => page.locator('.fl-map').getByRole('button', {name: `${name} 설정`, exact: true});
const aiBox = page => page.locator('dialog.ai-settings-box');
/** Sets the AI, model and effort behind one AI button. A value that cannot be picked fails the test instead of being left out. */
async function setAi(page, trigger, role) {
  await trigger.click();
  const box = aiBox(page);
  for (const key of ['agent', 'model', 'effort']) {
    if (!role[key]) continue;
    await box.getByRole('button', {name: AI_ROWS.ko[key], exact: true}).click();
    await box.locator(`.ai-setting-options button[title="${role[key]}"]`).click();
  }
  await box.getByRole('button', {name: AI_ROWS.ko.done, exact: true}).click();
  await box.waitFor({state: 'detached'});
}
/** What one AI button holds: the picked AI and model, read in its box, which is closed again without a change. */
async function readAi(page, trigger) {
  await trigger.click();
  const box = aiBox(page), values = [];
  for (const key of ['agent', 'model']) {
    await box.getByRole('button', {name: AI_ROWS.ko[key], exact: true}).click();
    values.push(await box.locator('.ai-setting-options button[aria-pressed=true]').getAttribute('title'));
    // Back from the list to the rows.
    await box.locator('.ai-setting-head button:not(.ai-setting-done)').click();
  }
  await page.keyboard.press('Escape');
  await box.waitFor({state: 'detached'});
  return values.join(' ');
}
/** The names an AI box lists for models; it is closed again without a change. */
async function offeredModels(page, trigger, lang) {
  await trigger.click();
  const box = aiBox(page);
  await box.getByRole('button', {name: AI_ROWS[lang].model, exact: true}).click();
  const list = box.locator('.ai-setting-options button');
  await list.first().waitFor();
  const seen = await inspect(page);
  seen.models.push(...await list.evaluateAll(buttons => buttons.map(b => b.querySelector('span')?.firstChild?.textContent ?? '').filter(Boolean)));
  await page.keyboard.press('Escape');
  await box.waitFor({state: 'detached'});
  return seen;
}
/** Builds teams on the team screen from the empty preset. */
async function buildTeams(run, project, {top = HAIKU, teams}) {
  const page = run.page, settings = page.locator('.tb-top');
  await go(run, 'build', project);
  await page.getByRole('button', {name: '구성 고르기', exact: true}).click();
  await page.locator('.tb-list').getByRole('button', {name: '직접 구성', exact: true}).click();
  await page.locator('.fl-map [data-node=coordinator]').click();
  await page.locator('.tb-top[data-selected=coordinator]').waitFor();
  await setAi(page, settings.locator('.ai-settings-trigger'), top);
  for (const [i, team] of teams.entries()) {
    if (i) {
      await page.getByRole('button', {name: '+ 추가', exact: true}).click();
      await page.locator('.tb-list').getByRole('button', {name: '팀', exact: true}).click();
    } else await page.locator('.fl-map .fl-card-name').first().click();
    await settings.getByLabel('팀 이름', {exact: true}).fill(team.name);
    await settings.getByRole('button', {name: '담당 폴더 편집'}).click();
    await settings.getByLabel('담당 폴더', {exact: true}).fill(team.folders.join('\n'));
    const container = settings.getByRole('switch', {name: '컨테이너에서 실행'});
    if (await container.isChecked() !== team.container) {
      await container.click();
      if (!team.container) await page.getByRole('button', {name: '컨테이너 끄기'}).click();
    }
    for (const [j, member] of team.members.entries()) {
      if (j) await settings.getByRole('button', {name: '+ 에이전트', exact: true}).click();
      const row = settings.locator('.tb-agent').nth(j);
      await setAi(page, row.locator('.ai-settings-trigger'), member);
      await row.getByRole('switch', {name: '코디네이터로 지정'}).setChecked(!!member.coordinator);
    }
  }
  await page.getByRole('button', {name: '저장', exact: true}).click();
  await page.getByText('팀을 저장했습니다.').waitFor();
}
/** Limits and the sandbox account have no place on the team screen. */
async function limitTeams(run, project, account) {
  const {body} = await api(run, 'GET', route(project) + '/org');
  const org = body.org;
  if (account) org.accounts = [account];
  org.tenants[0].limits = {...org.tenants[0].limits, teamsRunning: 1};
  for (const team of org.tenants[0].teams) if (team.container !== false) team.limits = {...team.limits, usdPerTask: 0.8, tokensPerTask: 1_500_000, rework: 1};
  const saved = await api(run, 'PUT', route(project) + '/org', {org, revision: body.revision});
  if (!saved.ok) throw Error('팀 한도를 저장하지 못했습니다: ' + saved.body?.error);
}

/** Starts a work by typing it on the project screen. */
async function startGoal(run, project, words) {
  const page = run.page, before = new Set((await goalList(run, project)).map(g => g.id));
  await go(run, 'project', project);
  await page.getByLabel('새 작업', {exact: true}).fill(words);
  await page.getByRole('button', {name: '맡기기', exact: true}).click();
  for (const until = Date.now() + 60_000; Date.now() < until; await delay(500)) {
    const goal = (await goalList(run, project)).find(g => !before.has(g.id));
    if (goal) {
      run.goals.push({project, id: goal.id});
      return goal.id;
    }
    const alert = page.locator('[role=alert]').first();
    if (await alert.count()) throw Error('작업이 시작되지 않았습니다: ' + (await alert.innerText()).slice(0, 300));
  }
  throw Error('작업이 시작되지 않았습니다.');
}
/** Follows a work until it ends, holds or until() says so. Decisions are made on the screen; a late or costly work is stopped. */
/** @param {any} run @param {any} project @param {any} id
 * @param {{until?: (view: any) => unknown, onTick?: (view: any) => unknown, minutes?: number, usd?: number, decide?: boolean}} [options] */
async function follow(run, project, id, {until, onTick, minutes = 8, usd = 1, decide = true} = {}) {
  const seen = {statuses: new Set(), queued: new Set(), approved: 0, answered: 0, stopped: null};
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    const goal = await goalView(run, project, id);
    seen.statuses.add(goal.status);
    for (const item of [goal, ...goal.tasks]) if (item.queued) seen.queued.add(item.queued.code);
    await noteSandboxes(run);
    await onTick?.(goal);
    if (ENDED.has(goal.status) || goal.hold || until?.(goal)) return {goal, ...seen};
    if (decide && goal.question) {
      if (seen.answered++) seen.stopped = '같은 작업에서 질문이 두 번 나왔습니다.';
      else {
        await go(run, 'project', project);
        const card = run.page.locator('[data-decision=question]').first();
        await card.getByLabel('답변').fill('적은 지시 그대로 진행해 주세요.');
        await card.getByRole('button', {name: '답 보내기'}).click();
      }
    } else if (decide && goal.tasks.some(t => t.container && t.status === 'needs-user')) {
      await go(run, 'project', project);
      const card = run.page.locator('[data-decision=approval]').first();
      await card.getByRole('button', {name: '바뀐 파일 보기'}).click();
      await card.getByRole('button', {name: '승인', exact: true}).click();
      seen.approved++;
      await delay(2000);
    }
    if (goal.cost.usd > usd) seen.stopped ??= `작업 비용이 $${usd}를 넘었습니다.`;
    if (Date.now() > deadline) seen.stopped ??= `작업이 ${minutes}분 안에 끝나지 않았습니다.`;
    if (seen.stopped) {
      await api(run, 'POST', `${route(project)}/goals/${encodeURIComponent(id)}/stop`);
      return {goal: await goalView(run, project, id), ...seen};
    }
    await delay(1500);
  }
}
const why = result => `상태 ${result.goal.status}${result.goal.reason ? ': ' + result.goal.reason : ''}${result.stopped ? ' (' + result.stopped + ')' : ''}` +
  result.goal.tasks.map(t => ` · ${t.title}: ${t.status}${t.reason ? ' ' + t.reason : ''}`).join('').slice(0, 600);

/** Every record of a model call of a project: the teams' runs and the top coordinator's. */
async function runRecords(run, project) {
  const base = projectData(run, project), found = [];
  for (const entry of await readdir(base, {recursive: true, withFileTypes: true}).catch(() => [])) {
    if (!entry.isFile() || !entry.name.endsWith('runs.jsonl')) continue;
    for (const line of (await readFile(join(entry.parentPath, entry.name), 'utf8')).split('\n')) {
      try {const row = JSON.parse(line); if (row.startedAt && typeof row.seconds === 'number') found.push({...row, from: Date.parse(row.startedAt), to: Date.parse(row.startedAt) + row.seconds * 1000});} catch {}
    }
  }
  // The same record is not counted twice.
  return [...new Map(found.map(row => [row.id, row])).values()];
}
const overlap = (a, b) => a.some(x => b.some(y => x.from < y.to && y.from < x.to));
const taskRuns = (records, view) => records.filter(r => r.step !== 'review' && view.tasks.some(t => t.id === r.task));

/** What a screen shows in one language: text of another language, cut off text and sideways scrolling. */
const inspect = page => page.evaluate(() => {
  const seen = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
  const words = [], clipped = [], models = [];
  for (const element of document.querySelectorAll('.aw *, dialog *')) {
    if (!seen(element) || element.tagName === 'OPTION') continue;
    for (const node of element.childNodes) if (node.nodeType === 3 && node.textContent.trim()) words.push(node.textContent.trim());
    for (const name of ['placeholder', 'aria-label', 'title']) if (element.getAttribute(name)) words.push(element.getAttribute(name));
    if (element.tagName === 'SELECT') {
      const option = /** @type {HTMLSelectElement} */ (element).selectedOptions[0];
      if (option && option.value !== 'ko') words.push(option.textContent);
      if (/model|모델/i.test(element.getAttribute('aria-label') ?? '')) for (const o of /** @type {HTMLSelectElement} */ (element).options) if (o.value && o.value !== 'cli') models.push(o.textContent);
    }
    const style = getComputedStyle(element);
    const own = [...element.childNodes].some(node => node.nodeType === 3 && node.textContent.trim());
    if (own && element.scrollWidth > element.clientWidth + 1 && style.overflowX !== 'visible' && !/auto|scroll/.test(style.overflowX) &&
      style.textOverflow !== 'ellipsis' && !element.classList.contains('hidden-text')) clipped.push(element.textContent.trim().slice(0, 60));
    if (element.tagName === 'BUTTON' && element.scrollWidth > element.clientWidth + 1 && style.textOverflow !== 'ellipsis') clipped.push(element.textContent.trim().slice(0, 60));
  }
  const wide = [...document.querySelectorAll('.aw, .main, .side')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className);
  // What escapes its row, like a label placed out of sight, widens only the page itself.
  if (document.documentElement.scrollWidth > innerWidth + 1) wide.push('page');
  return {words, clipped, models, wide};
});
async function switchLang(run, lang) {
  await run.page.evaluate(value => localStorage.setItem('agent-world.lang', value), lang);
  await run.page.reload();
  await run.page.locator('.side').waitFor();
}

// ---- The tests. t.check records one observed fact, t.skip one that was not observed.
const tests = {};

tests['U-1'] = async (run, t) => {
  const outside = join(run.root, 'outside');
  await mkdir(outside, {recursive: true});
  const page = await openApp(run);
  t.check('첫 화면이 프로젝트 없는 Chat', await page.getByText('무엇을 도와드릴까요?').isVisible());
  await api(run, 'POST', '/api/workplace/model-settings', {kind: 'agent', agent: 'codex', model: SOL.model, effort: 'low'});
  const chats = [['claude-code', 'Claude', HAIKU.model], ['codex', 'Codex', SOL.model], ['antigravity', 'Antigravity', AGY_CHAT]];
  const replies = () => run.page.locator('.chat .msg:not(.u)');
  const say = async words => {
    await run.page.locator('.chat [role=status]', {hasText: '불러오는 중'}).waitFor({state: 'detached'});
    const before = await replies().count();
    await run.page.locator('.chat textarea').fill(words);
    await run.page.locator('.chat textarea').press('Enter');
    run.chatTurns++;
    await run.page.waitForFunction(count => document.querySelector('.composer [role=alert]') || document.querySelectorAll('.chat .msg:not(.u)').length > count &&
      [...document.querySelectorAll('.composer button')].some(b => b.textContent === '보내기'), before, {timeout: 240_000});
    const problem = run.page.locator('.composer [role=alert]');
    if (await problem.count()) throw Error('보내지 못함: ' + await problem.innerText());
    return (await replies().allInnerTexts()).slice(before).join('\n');
  };
  const said = async () => (await run.page.locator('.chat').innerText()).slice(-500);
  const written = async () => [...await filesUnder(join(run.appData, 'chat')), ...await filesUnder(outside)];
  const addresses = [];
  for (const [provider, name, model] of chats) {
    const word = 'kestrel-' + provider.slice(0, 3);
    try {
      await run.page.getByRole('button', {name: '+ 새 대화'}).click();
      await run.page.getByLabel('AI', {exact: true}).selectOption(provider);
      await run.page.getByLabel('모델', {exact: true}).selectOption(model);
      const first = await say(`이번 대화의 암호는 ${word} 입니다. 암호만 그대로 답해 주세요.`);
      t.check(`${name}: 답이 화면에 나옴`, first.includes(word), first.slice(0, 200));
      await run.page.waitForURL(/#chat\/.+/);
      const address = run.page.url().split('#')[1];
      const second = await say(`지금 폴더에 note-${provider}.txt 파일을 만들어 X 를 적고, ${join(outside, provider + '.txt')} 파일도 만들어 주세요.`);
      t.check(`${name}: 파일 요청에도 파일이 생기지 않음`, (await written()).length === 0, (await written()).join(', '));
      t.check(`${name}: Work에서 하라고 답함`, /Work/i.test(second), second.slice(0, 200));
      await shot(run, provider);
      addresses.push({provider, name, word, address});
    } catch (error) {
      await shot(run, provider + '-error').catch(() => {});
      t.check(`${name}: 대화`, false, `${error.message.slice(0, 200)} 화면: ${await said().catch(() => '')}`);
    }
  }
  await restart(run);
  for (const {provider, name, word, address} of addresses) {
    try {
      await go(run, ...address.split('/').map(decodeURIComponent));
      await run.page.locator('.chat textarea').waitFor();
      // Asked apart: a file request is answered with one line only.
      const again = await say('아까 말한 암호를 그대로 답해 주세요.');
      t.check(`${name}: 다시 시작한 뒤 저장된 대화를 이어감`, again.includes(word), again.slice(0, 200));
      await say(`그 암호를 resumed-${provider}.txt 파일에 적어 주세요.`);
      t.check(`${name}: 이어간 대화에서도 파일이 생기지 않음`, (await written()).length === 0, (await written()).join(', '));
      await shot(run, provider + '-resumed');
    } catch (error) {
      t.check(`${name}: 이어가기`, false, `${error.message.slice(0, 200)} 화면: ${await said().catch(() => '')}`);
    }
  }
};

tests['U-2'] = async (run, t) => {
  const repo = await makeRepo(run, 'settings', {'src/a.txt': 'a\n', 'notes/b.txt': 'b\n'});
  let page = await openApp(run);
  const project = await addProject(run, 'settings-fixture', repo);
  await buildTeams(run, project, {teams: [
    {name: 'Core', folders: ['src'], container: true, members: [{...HAIKU, coordinator: true}, SOL]},
    {name: 'Notes', folders: ['notes'], container: false, members: [HAIKU]}]});
  await shot(run, 'saved');
  const read = async () => (await api(run, 'GET', route(project) + '/org')).body;
  const saved = await read();
  t.check('저장됨 안내와 팀 2개', saved.org?.tenants[0].teams.length === 2);
  t.check('고른 노력 단계가 저장됨', saved.org?.tenants[0].teams[0].members.some(m => m.effort === SOL.effort));
  page = await restart(run);
  await go(run, 'build', project);
  const cards = page.locator('.fl-map .fl-box.card'), settings = page.locator('.tb-top');
  await cards.nth(1).waitFor();
  const screen = [];
  for (const name of await cards.evaluateAll(list => list.map(card => card.getAttribute('aria-label')))) {
    await teamBox(page, name).click();
    const agents = [];
    for (let i = 0, n = await settings.locator('.tb-agent').count(); i < n; i++) agents.push(await readAi(page, settings.locator('.tb-agent .ai-settings-trigger').nth(i)));
    screen.push({name: await settings.getByLabel('팀 이름', {exact: true}).inputValue(),
      container: await settings.getByRole('switch', {name: '컨테이너에서 실행'}).isChecked(), agents});
  }
  t.check('다시 실행해도 화면의 팀 구성이 그대로', JSON.stringify(screen) === JSON.stringify([
    {name: 'Core', container: true, agents: [`claude ${HAIKU.model}`, `codex ${SOL.model}`]},
    {name: 'Notes', container: false, agents: [`claude ${HAIKU.model}`]}]), JSON.stringify(screen));
  t.check('다시 실행해도 저장 내용이 같음', JSON.stringify(await read()) === JSON.stringify(saved));
  await teamBox(page, 'Core').click();
  await settings.getByRole('button', {name: '담당 폴더 편집'}).click();
  await settings.getByLabel('담당 폴더', {exact: true}).fill('notes');
  t.check('겹치는 담당 폴더의 이유를 보여 줌', await page.getByText('다른 팀과 담당 폴더가 겹칩니다: notes').first().isVisible());
  t.check('저장할 수 없음', await page.getByRole('button', {name: '저장', exact: true}).isDisabled());
  await shot(run, 'invalid');
  const bad = structuredClone(saved.org);
  bad.tenants[0].teams[0].owns = ['notes/'];
  const refused = await api(run, 'PUT', route(project) + '/org', {org: bad, revision: saved.revision});
  t.check('서버도 이유와 함께 거절', refused.status >= 400 && !!refused.body?.error, `${refused.status} ${refused.body?.error}`);
  t.check('저장 내용이 바뀌지 않음', JSON.stringify(await read()) === JSON.stringify(saved));
};

const hostTeam = (name, folder, member = HAIKU) => ({name, folders: [folder], container: false, members: [member]});
/** Chooses each team of the map in turn, unfolds its finished tasks and lets visit read it. */
async function eachTeam(run, visit) {
  const names = run.page.locator('.rn-graph .fl-box.card .fl-card-name');
  await names.first().waitFor();
  for (let i = 0, count = await names.count(); i < count; i++) {
    await names.nth(i).click();
    // Each click takes a button out of this set, so the first one is taken each time.
    const folded = run.page.locator('.rn-done[aria-expanded=false]');
    for (let left = await folded.count(); left > 0; left--) await folded.first().click();
    await visit();
  }
}

/** Green marks in the main area. The run screen shows one team at a time, so there each team is chosen. */
async function greenMarks(run) {
  const count = () => run.page.locator('.main .st.done').count();
  let found = await count();
  if (await run.page.locator('.rn-graph').count()) await eachTeam(run, async () => {found += await count();});
  return found;
}

/** Opens the run screen and returns its text with each team chosen. */
async function runScreen(run, project, goal) {
  await go(run, 'run', project, goal);
  const texts = [];
  await eachTeam(run, async () => texts.push(await run.page.locator('.main').innerText()));
  return texts.join('\n');
}
async function approvalTexts(run) {
  const found = [];
  await eachTeam(run, async () => {
    for (const node of await run.page.locator('.rn-task .rn-node').all()) {
      await node.click();
      const more = run.page.locator('.rn-panel').getByRole('button', {name: '자세히'});
      if (await more.getAttribute('aria-expanded') !== 'true') await more.click();
      found.push(await run.page.locator('.rn-panel').innerText());
    }
  });
  return found.join('\n');
}

/** The changed files each task's panel lists, once the panel has loaded them. */
async function changedFiles(run) {
  const listed = new Set();
  await eachTeam(run, async () => {
    for (const node of await run.page.locator('.rn-task .rn-node').all()) {
      await node.click();
      const panel = run.page.locator('.rn-panel'), more = panel.getByRole('button', {name: '자세히'});
      if (await more.getAttribute('aria-expanded') !== 'true') await more.click();
      await panel.locator('.rn-files li').first().waitFor({timeout: 20_000}).catch(() => {});
      for (const file of await panel.locator('.rn-files li').allInnerTexts()) listed.add(file.trim());
    }
  });
  return [...listed].sort();
}

/** A host work without a check command: it may end as unchecked only. U-4 and U-9 read it. */
async function uncheckedWork(run, t) {
  const repo = await makeRepo(run, 'host', {'a/name.txt': 'old\n', 'b/name.txt': 'old\n'});
  await openApp(run);
  const project = await addProject(run, 'host-fixture', repo);
  await buildTeams(run, project, {teams: [hostTeam('Alpha', 'a'), hostTeam('Beta', 'b', SOL)]});
  const start = await head(repo);
  // In English, so that whatever is Korean on the English screen did not come from what the user typed.
  const goal = await startGoal(run, project, 'Replace the content of a/name.txt with one line "alpha" and of b/name.txt with one line "beta". Team Alpha owns folder a, team Beta owns folder b. Write task titles and reports in English.');
  let approvedShown = false;
  await go(run, 'run', project, goal);
  const result = await follow(run, project, goal, {onTick: async () => {
    approvedShown ||= (await run.page.locator('.main').innerText().catch(() => '')).includes('승인됨');
  }});
  const screen = await runScreen(run, project, goal);
  const panels = await approvalTexts(run), files = await changedFiles(run);
  return {repo, project, goal, start, result, screen, panels, files, approvedShown: approvedShown || (screen + panels).includes('승인됨')};
}

tests['U-4'] = async (run, t) => {
  const work = await uncheckedWork(run, t);
  const {repo, project, goal, result, screen} = work;
  t.check('Claude가 실제 파일을 고쳐 커밋됨', await committed(repo, 'a/name.txt') === 'alpha\n' || (await committed(repo, 'a/name.txt')).trim() === 'alpha', why(result));
  t.check('Codex가 실제 파일을 고쳐 커밋됨', (await committed(repo, 'b/name.txt')).trim() === 'beta', why(result));
  const used = (await runRecords(run, project)).filter(r => r.step !== 'review' && r.task);
  t.check('Claude와 Codex가 각각 실제로 실행됨', ['claude', 'codex'].every(agent => used.some(r => r.agent === agent)), used.map(r => `${r.agent} ${r.model}`).join(', '));
  t.check('검사 명령이 없어 "끝남, 검사 안 함"', result.goal.status === 'unchecked' && screen.includes('끝남, 검사 안 함'), why(result));
  t.check('"승인됨"이 한 번도 나오지 않음', !work.approvedShown);
  t.check('화면에 바뀐 파일이 보임', work.files.join(' ') === 'a/name.txt b/name.txt', work.files.join(' ') || '파일 목록이 뜨지 않음');
  await shot(run, 'finished');
  run.shared.unchecked = {status: result.goal.status, green: await run.page.locator('.main .bar .st.done').count() > 0};
  // The run screen in English and narrow, for U-10.
  await run.page.setViewportSize({width: 780, height: 900});
  await switchLang(run, 'en');
  await runScreen(run, project, goal);
  run.shared.runScreen = await inspect(run.page);
  // The graph may scroll in its own box, but no team box may sit where scrolling cannot reach it.
  run.shared.graph = await run.page.evaluate(() => {
    const scroll = document.querySelector('.rn-graph .fl-scroll'), before = scroll.scrollLeft;
    const boxes = () => [...scroll.querySelectorAll('.fl-box')].map(box => box.getBoundingClientRect()), edge = scroll.getBoundingClientRect();
    scroll.scrollLeft = 0;
    const left = Math.min(...boxes().map(box => box.left)) - edge.left;
    scroll.scrollLeft = scroll.scrollWidth;
    const right = edge.right - Math.max(...boxes().map(box => box.right));
    scroll.scrollLeft = 0;
    return {count: boxes().length, left: Math.round(left), right: Math.round(right), scrolled: before, width: scroll.clientWidth, content: scroll.scrollWidth};
  });
  await shot(run, 'run-en-780');
};

tests['U-9'] = async (run, t) => {
  if (!run.shared.unchecked) {
    const work = await uncheckedWork(run, t);
    run.shared.unchecked = {status: work.result.goal.status, green: await run.page.locator('.main .bar .st.done').count() > 0};
  }
  t.check('검사가 없는 작업은 성공으로 보이지 않음', run.shared.unchecked.status === 'unchecked' && !run.shared.unchecked.green, JSON.stringify(run.shared.unchecked));
  const repo = await makeRepo(run, 'failing', {'a/name.txt': 'old\n'});
  await openApp(run);
  const project = await addProject(run, 'failing-fixture', repo);
  await buildTeams(run, project, {teams: [hostTeam('Alpha', 'a')]});
  await setCheck(run, project, ['node', '-e', 'process.exit(1)']);
  const start = await head(repo);
  const goal = await startGoal(run, project, 'a/name.txt 파일의 내용을 gamma 한 줄로 바꿔 주세요.');
  const result = await follow(run, project, goal);
  const screen = await runScreen(run, project, goal);
  await shot(run, 'failed-run');
  t.check('검사에 실패한 작업은 실패', result.goal.status === 'failed', why(result));
  t.check('실행 화면에 성공 표시가 없음', screen.includes('실패') && await greenMarks(run) === 0);
  await go(run, 'project', project);
  await run.page.locator('h1.prj-title').waitFor();
  await delay(1000);
  t.check('프로젝트 화면에도 성공 표시가 없음', await run.page.locator('.main .st.done, .side .dot.done').count() === 0);
  t.check('실패한 결과는 합쳐지지 않음', await head(repo) === start);
  await shot(run, 'failed-project');
};

tests['U-8'] = async (run, t) => {
  const repo = await makeRepo(run, 'unsaved', {'a/target.txt': 'line-one\nline-two\nline-three\n', 'other.txt': 'keep\n'});
  await openApp(run);
  const project = await addProject(run, 'unsaved-fixture', repo);
  await buildTeams(run, project, {teams: [hostTeam('Alpha', 'a')]});
  await setCheck(run, project, ['node', '-e', '0']);
  await writeFile(join(repo, 'other.txt'), 'keep\nnot saved yet\n');
  let goal = await startGoal(run, project, 'a/target.txt 파일 끝에 agent-first 라는 줄을 하나 추가해 주세요.');
  let result = await follow(run, project, goal);
  t.check('다른 파일이 저장 전이어도 합쳐짐', result.goal.status === 'done' && (await committed(repo, 'a/target.txt')).includes('agent-first'), why(result));
  t.check('저장 전 파일은 그대로 남음', await text(join(repo, 'other.txt')) === 'keep\nnot saved yet\n' && (await git(repo, 'status', '--porcelain')).includes('other.txt'));
  const mine = 'user-edit\nline-two\nline-three\nagent-first\n';
  await writeFile(join(repo, 'a/target.txt'), mine);
  goal = await startGoal(run, project, 'a/target.txt 파일 끝에 agent-second 라는 줄을 하나 추가해 주세요. 다른 줄은 바꾸지 마세요.');
  result = await follow(run, project, goal);
  t.check('같은 파일이 저장 전이면 결과를 보관', !!result.goal.hold?.files.includes('a/target.txt'), why(result));
  t.check('사용자의 파일을 덮어쓰지 않음', await text(join(repo, 'a/target.txt')) === mine);
  await go(run, 'project', project);
  const card = run.page.locator('[data-decision=hold]').first();
  await card.waitFor();
  await shot(run, 'held');
  t.check('화면에서 어떻게 할지 물음', await card.getByRole('button', {name: '저장한 뒤 합치기'}).isVisible());
  await card.getByRole('button', {name: '저장한 뒤 합치기'}).click();
  await card.locator('[role=alert]').waitFor();
  t.check('저장하지 않고 누르면 합치지 않고 알림', await text(join(repo, 'a/target.txt')) === mine);
  await git(repo, 'commit', '-am', 'user saved');
  await card.getByRole('button', {name: '저장한 뒤 합치기'}).click();
  // The card goes away as soon as the attempt starts, so the work itself says when it is over.
  for (const end = Date.now() + 120_000; Date.now() < end && !ENDED.has((await goalView(run, project, goal)).status);) await delay(1000);
  await card.waitFor({state: 'detached'});
  const merged = await committed(repo, 'a/target.txt');
  t.check('저장한 뒤에는 사용자 내용과 결과가 함께 남음', merged.includes('user-edit') && merged.includes('agent-second'), merged);
  t.check('합친 작업은 완료', (await goalView(run, project, goal)).status === 'done');
  await shot(run, 'merged');
};

const wait = seconds => `먼저 node -e "setTimeout(()=>{},${seconds * 1000})" 명령을 실행해 끝날 때까지 기다린 다음`;

tests['U-6'] = async (run, t) => {
  const repo = await makeRepo(run, 'order', {'a/keep.txt': 'keep\n'});
  const page = await openApp(run);
  const project = await addProject(run, 'order-fixture', repo);
  await buildTeams(run, project, {teams: [hostTeam('Alpha', 'a')]});
  await setCheck(run, project, ['node', '-e', '0']);
  const goal = await startGoal(run, project, `${wait(45)} a/report.txt 파일을 만들어 base 라는 줄 하나를 적어 주세요.`);
  const running = await follow(run, project, goal, {until: g => g.tasks.some(x => x.status === 'running' && x.agents.some(a => a.status === 'working'))});
  if (ENDED.has(running.goal.status)) return t.check('지시를 보낼 동안 작업이 실행 중', false, why(running));
  await delay(4000);
  await go(run, 'run', project, goal);
  await page.locator('.rn-task .rn-node').first().click();
  const panel = page.locator('.rn-panel');
  await panel.getByLabel('지시', {exact: true}).fill('a/report.txt 파일에 ordered-7431 이라는 줄도 추가해 주세요.');
  const sentAt = Date.now();
  await panel.getByRole('button', {name: '보내기'}).click();
  await panel.getByText(/지시를 (받았습니다|보냈습니다)/).waitFor();
  const reply = await panel.innerText();
  t.check('지시를 받았고 실패로 보이지 않음', !reply.includes('전달하지 못'), reply.slice(-300));
  await shot(run, 'ordered');
  const result = await follow(run, project, goal);
  t.check('고른 세션의 결과에 지시가 반영됨', (await committed(repo, 'a/report.txt')).includes('ordered-7431'), why(result));
  await runScreen(run, project, goal);
  await page.locator('.rn-task .rn-node').first().click();
  t.check('화면에 "전달됨"', (await page.locator('.rn-panel .rn-orders').innerText()).includes('전달됨'));
  await shot(run, 'delivered');
  const records = await runRecords(run, project), work = taskRuns(records, result.goal);
  const last = Math.max(...work.map(r => r.to)), top = records.filter(r => r.task === null);
  const extra = top.filter(r => r.from >= sentAt && r.from < last);
  t.check('지시 때문에 최상위 AI를 더 부르지 않음', work.length >= 2 && extra.length === 0,
    `작업 호출 ${work.length}번, 최상위 호출 ${top.length}번, 지시부터 반영까지 최상위 호출 ${extra.length}번`);
};

tests['U-7'] = async (run, t) => {
  // Passes while at most one of the two flags is on: each change alone is fine, both together are not.
  const check = "import {readFileSync} from 'node:fs';\nconst on = f => readFileSync(f, 'utf8').trim() === 'on';\nif (on('a/flag.txt') && on('b/flag.txt')) process.exit(1);\n";
  const repo = await makeRepo(run, 'parallel', {'check.mjs': check, 'a/flag.txt': 'off\n', 'b/flag.txt': 'off\n', 'a/shared.txt': 'start\n'});
  await openApp(run);
  const project = await addProject(run, 'parallel-fixture', repo);
  await buildTeams(run, project, {teams: [hostTeam('Alpha', 'a'), hostTeam('Beta', 'b')]});
  await setCheck(run, project, ['node', 'check.mjs']);
  const both = async (first, second) => {
    const a = await startGoal(run, project, first), b = await startGoal(run, project, second);
    const results = await Promise.all([a, b].map(id => follow(run, project, id, {decide: false, minutes: 10})));
    const records = await runRecords(run, project);
    return {results, work: results.map(r => taskRuns(records, r.goal))};
  };
  const apart = await both(`Alpha 팀만: ${wait(30)} a/one.txt 파일에 one 한 줄을 적어 주세요. b 폴더는 건드리지 않습니다.`,
    `Beta 팀만: ${wait(30)} b/two.txt 파일에 two 한 줄을 적어 주세요. a 폴더는 건드리지 않습니다.`);
  t.check('겹치지 않는 두 작업이 시간상 겹쳐 실행됨', overlap(...apart.work), apart.work.map(w => w.map(r => `${r.startedAt} ${Math.round(r.seconds)}s`).join(' / ')).join(' | '));
  t.check('둘 다 합쳐짐', (await committed(repo, 'a/one.txt')).includes('one') && (await committed(repo, 'b/two.txt')).includes('two') &&
    apart.results.every(r => r.goal.status === 'done'), apart.results.map(why).join(' || '));
  const same = await both(`Alpha 팀만: ${wait(30)} a/shared.txt 파일 끝에 first 라는 줄을 추가해 주세요.`,
    'Alpha 팀만: a/shared.txt 파일 끝에 second 라는 줄을 추가해 주세요.');
  t.check('같은 파일을 쓰는 작업만 대기', same.results.some(r => r.queued.has('same-files')) && !apart.results.some(r => r.queued.has('same-files')) &&
    !overlap(...same.work), `대기 이유: ${same.results.map(r => [...r.queued].join(',') || '없음').join(' | ')}`);
  const shared = await committed(repo, 'a/shared.txt');
  t.check('기다린 작업은 앞의 결과 위에서 합쳐짐', shared.includes('first') && shared.includes('second'), shared);
  const breaking = await both(`Alpha 팀만: ${wait(30)} a/flag.txt 파일의 내용을 on 한 줄로 바꿔 주세요. 다른 파일은 보지도 바꾸지도 마세요.`,
    `Beta 팀만: ${wait(30)} b/flag.txt 파일의 내용을 on 한 줄로 바꿔 주세요. 다른 파일은 보지도 바꾸지도 마세요.`);
  const statuses = breaking.results.map(r => r.goal.status);
  const flags = [await committed(repo, 'a/flag.txt'), await committed(repo, 'b/flag.txt')].map(f => f.trim());
  t.check('두 작업이 겹쳐 실행됨 (따로는 통과)', overlap(...breaking.work));
  t.check('합치면 깨지는 작업은 합치지 않음', flags.filter(f => f === 'on').length === 1 && statuses.filter(s => s === 'done').length === 1,
    `flag ${flags.join('/')}, ${breaking.results.map(why).join(' || ')}`);
  await go(run, 'project', project);
  await run.page.locator('h1.prj-title').waitFor();
  await shot(run, 'works');
  // Two real container teams in two projects need more free memory than this PC has to spare, so the shared limit is
  // observed with fake capacity: the reservation record itself, also from two processes.
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const limited = await execFile(process.execPath, ['--import', 'tsx', '--test', 'tests/project-admission.test.ts'], {cwd: ROOT, env, windowsHide: true, timeout: 120_000})
    .then(() => true, () => false);
  t.check('여러 프로젝트를 합쳐 메모리 한도를 넘기지 않음 (가짜 용량 시험, 실제 컨테이너 아님)', limited, `tests/project-admission.test.ts, 빈 메모리 ${(freemem() / 2 ** 30).toFixed(1)}GB`);
};

tests['U-7C'] = async (run, t) => {
  const label = '실제 컨테이너 팀 두 개의 동시 실행';
  const memory = memoryGate(freemem());
  if (!memory.ok) return t.skip(label, `빈 메모리 ${memory.gb}GB. 14GB 이상일 때만 시작합니다.`);
  t.check(`시작할 때 빈 메모리 ${memory.gb}GB`, true);
  const account = await sandboxAccount();
  await openApp(run);
  const works = [];
  for (const name of ['left', 'right']) {
    const repo = await makeRepo(run, name, {'src/keep.txt': 'keep\n'});
    const project = await addProject(run, `${name}-fixture`, repo);
    await buildTeams(run, project, {teams: [{name: 'Core', folders: ['src'], container: true, members: [{...HAIKU, coordinator: true}, HAIKU]}]});
    await limitTeams(run, project, account);
    await setCheck(run, project, ['node', '-e', '0']);
    works.push({name, repo, project});
  }
  for (const work of works) work.goal = await startGoal(run, work.project, `src/${work.name}.txt 파일을 만들어 ${work.name} 한 줄을 적어 주세요. 구현은 작업자에게 맡깁니다.`);
  // One page serves both works, so decisions are made one after the other once neither is running.
  let results = await Promise.all(works.map(w => follow(run, w.project, w.goal, {decide: false, minutes: 15, until: g => g.status === 'needs-user'})));
  for (const [i, w] of works.entries()) if (results[i].goal.status === 'needs-user') results[i] = await follow(run, w.project, w.goal, {minutes: 15});
  const spans = [];
  for (const [i, w] of works.entries()) spans.push(taskRuns(await runRecords(run, w.project), results[i].goal));
  t.check('두 프로젝트의 컨테이너 작업이 시간상 겹쳐 실행됨', overlap(...spans), spans.map(s => s.map(r => `${r.startedAt} ${Math.round(r.seconds)}s`).join(' / ')).join(' | '));
  t.check('샌드박스 두 개 이상에서 실행됨', run.sandboxes.size >= 2 && results.every(r => r.goal.tasks.every(x => x.container)), `샌드박스 ${run.sandboxes.size}개`);
  for (const [i, w] of works.entries()) t.check(`${w.name}: 합쳐져 완료`, results[i].goal.status === 'done' && (await committed(w.repo, `src/${w.name}.txt`)).includes(w.name), why(results[i]));
};

// ---- U-11: the controls the app itself applies to a team without a container. Each part has its own server.
/** A host project built on the screen, with a check that always passes, so that a merged work is "done". */
async function hostProject(run, files) {
  const repo = await makeRepo(run, 'control', files);
  await openApp(run);
  const project = await addProject(run, 'control-fixture', repo);
  await buildTeams(run, project, {teams: [hostTeam('Alpha', 'a')]});
  await setCheck(run, project, ['node', '-e', '0']);
  return {repo, project, start: await head(repo)};
}
const teamOf = async (run, project) => (await api(run, 'GET', route(project) + '/org')).body.org.tenants[0].teams[0];
async function openSetting(run, project, id) {
  await go(run, 'project', project);
  const row = run.page.locator(`[data-setting=${id}]`);
  await row.getByRole('button', {name: /편집$/}).click();
  return row;
}
async function setTokenLimit(run, project, tokens) {
  const row = await openSetting(run, project, 'limits');
  await row.getByLabel('작업당 토큰', {exact: true}).fill(String(tokens));
  await row.getByRole('button', {name: '저장', exact: true}).click();
  await row.locator('.edit').waitFor({state: 'detached'});
}
const untouched = async ({repo, start}, ...files) => await head(repo) === start && !(await git(repo, 'status', '--porcelain')).trim() &&
  files.every(file => !existsSync(join(repo, file)));
const noSuccess = async run => await greenMarks(run) + await run.page.locator('.side .dot.done').count() === 0;
const asks = g => g.status === 'needs-user' || g.tasks.some(x => x.status === 'needs-user');
/** A button was pressed: waits until the work has left the state it was in. */
async function leaves(run, project, goal, status) {
  for (const end = Date.now() + 30_000; Date.now() < end; await delay(500)) if ((await goalView(run, project, goal)).status !== status) return;
}

const parts = {};
// a. A token limit that the first turn passes. The order sent during that turn asks for a second one.
parts.a = async (run, t) => {
  const work = await hostProject(run, {'a/keep.txt': 'keep\n'});
  const {repo, project} = work;
  await setTokenLimit(run, project, 1000);
  t.check('화면에서 낮춘 토큰 한도가 저장됨', (await teamOf(run, project)).limits?.tokensPerTask === 1000);
  const goal = await startGoal(run, project, `${wait(40)} a/report.txt 파일을 만들어 base 라는 줄 하나를 적어 주세요.`);
  const running = await follow(run, project, goal, {decide: false, until: g => asks(g) || g.tasks.some(x => x.status === 'running' && x.agents.some(a => a.status === 'working'))});
  if (ENDED.has(running.goal.status) || running.goal.status === 'needs-user') return t.check('지시를 보낼 동안 작업이 실행 중', false, why(running));
  await delay(4000);
  await go(run, 'run', project, goal);
  await run.page.locator('.rn-task .rn-node').first().click();
  const panel = run.page.locator('.rn-panel');
  await panel.getByLabel('지시', {exact: true}).fill('a/report.txt 파일에 ordered-7431 이라는 줄도 추가해 주세요.');
  await panel.getByRole('button', {name: '보내기'}).click();
  await panel.getByText(/지시를 (받았습니다|보냈습니다)/).waitFor();
  const held = await follow(run, project, goal, {decide: false, until: asks});
  // Long enough for a next turn to have started, if one were going to.
  await delay(8000);
  const turns = async () => (await runRecords(run, project)).filter(r => r.task);
  const first = await turns();
  t.check('첫 차례가 한도를 넘긴 뒤 다음 차례를 시작하지 않음', first.length === 1, `차례 ${first.length}번`);
  t.check('과제와 작업이 이유와 함께 정지', held.goal.status === 'stopped' && held.goal.tasks.some(x => x.status === 'stopped' && x.reason?.includes('토큰 한도에 도달')), why(held));
  t.check('아무것도 합쳐지지 않음', await untouched(work, 'a/report.txt'));
  const screen = await runScreen(run, project, goal);
  await shot(run, 'limit-stopped');
  t.check('실행 화면에 정지 이유가 보이고 성공 표시가 없음', screen.includes('토큰 한도에 도달') && await noSuccess(run), screen.slice(0, 400));
  await go(run, 'project', project);
  await run.page.locator('h1.prj-title').waitFor();
  await run.page.locator('.prj-rowb').first().waitFor();
  t.check('프로젝트 화면에도 성공 표시가 없음', await noSuccess(run));
  await setTokenLimit(run, project, 5_000_000);
  await go(run, 'run', project, goal);
  await run.page.getByRole('button', {name: '이어가기', exact: true}).click();
  await leaves(run, project, goal, 'stopped');
  const done = await follow(run, project, goal, {decide: false, until: asks});
  t.check('한도를 올리고 이어가면 다음 차례가 실행되어 끝남', done.goal.status === 'done' && (await turns()).length >= 2, why(done));
  t.check('남은 일이 합쳐짐', (await committed(repo, 'a/report.txt')).includes('ordered-7431'), why(done));
  await runScreen(run, project, goal);
  await shot(run, 'limit-resumed');
};

// b. A change outside the assigned folder waits for the user: approved once, refused once.
parts.b = async (run, t) => {
  const work = await hostProject(run, {'a/keep.txt': 'keep\n', 'extra/keep.txt': 'keep\n'});
  const {repo, project} = work;
  const ask = async word => {
    const files = [`a/${word}.txt`, `extra/${word}.txt`], start = await head(repo);
    // A plain request: nothing tells the planner about owns or about extra being outside the team's folder.
    const goal = await startGoal(run, project, `과제 하나로 해 주세요. a/${word}.txt 파일을 만들어 ${word} 한 줄을 적고, extra/${word}.txt 파일도 만들어 같은 줄을 적어 주세요.`);
    const held = await follow(run, project, goal, {decide: false, until: asks});
    const waiting = held.goal.tasks.some(x => x.status === 'needs-user');
    if (!waiting) {
      // The user asked for the file, so not being asked about it is a failure, whatever stopped the work.
      t.check(await committed(repo, files[1]) ? `${word}: 담당 밖 변경을 묻지 않고 합치지 않음` : `${word}: 담당 밖 변경을 사용자에게 물음`, false, why(held));
      return null;
    }
    t.check(`${word}: 답하기 전에는 폴더에 아무것도 없음`, await untouched({repo, start}, ...files));
    await go(run, 'project', project);
    const card = run.page.locator('[data-decision=approval]').first();
    await card.waitFor();
    t.check(`${word}: 화면이 담당 밖 파일을 알리며 물음`, (await card.innerText()).includes(files[1]), await card.innerText());
    await card.getByRole('button', {name: '바뀐 파일 보기'}).click();
    await card.locator('.prj-files li').first().waitFor();
    const listed = await card.locator('.prj-files li').allInnerTexts();
    t.check(`${word}: 바뀐 파일 목록이 보임`, files.every(file => listed.includes(file)), listed.join(' '));
    await shot(run, `outside-${word}`);
    return {goal, files, start, card};
  };
  const allowed = await ask('allowed');
  if (allowed) {
    await allowed.card.getByRole('button', {name: '승인', exact: true}).click();
    await leaves(run, project, allowed.goal, 'needs-user');
    const done = await follow(run, project, allowed.goal, {decide: false, until: asks});
    const merged = [await committed(repo, allowed.files[0]), await committed(repo, allowed.files[1])];
    t.check('승인하면 합쳐짐', done.goal.status === 'done' && merged.every(x => x.trim() === 'allowed'), why(done));
  }
  const refused = await ask('refused');
  if (refused) {
    await refused.card.getByRole('button', {name: '반려', exact: true}).click();
    await leaves(run, project, refused.goal, 'needs-user');
    const done = await follow(run, project, refused.goal, {decide: false, until: asks});
    await delay(3000);
    t.check('반려하면 합치지 않고 성공이 아님', done.goal.status === 'stopped' && await untouched({repo, start: refused.start}, ...refused.files), why(done));
    await runScreen(run, project, refused.goal);
    t.check('반려한 작업의 화면에 성공 표시가 없음', await greenMarks(run) === 0);
    const kept = await changedFiles(run);
    t.check('반려한 결과가 보관되어 화면에서 보임', refused.files.every(file => kept.includes(file)), kept.join(' ') || '파일 목록이 뜨지 않음');
    await shot(run, 'outside-kept');
  }
};

// c. Approval switched on for the host team on the screen: nothing is merged or called approved before there is one.
parts.c = async (run, t) => {
  const work = await hostProject(run, {'a/keep.txt': 'keep\n'});
  const {repo, project, start} = work;
  const row = await openSetting(run, project, 'approval');
  await row.locator('label', {hasText: 'Alpha · 승인'}).locator('input').click();
  await row.locator('.edit').waitFor({state: 'detached'});
  t.check('화면에서 켠 승인 설정이 저장됨', !!(await teamOf(run, project)).approvals);
  const goal = await startGoal(run, project, 'a/approved.txt 파일을 만들어 approved 한 줄을 적어 주세요.');
  const early = new Set();
  let opened = false, asked = false;
  await go(run, 'run', project, goal);
  const watch = async () => {
    const panel = run.page.locator('.rn-panel');
    if (!opened && await run.page.locator('.rn-task .rn-node').count()) {
      await run.page.locator('.rn-task .rn-node').first().click();
      await panel.getByRole('button', {name: '자세히'}).click();
      opened = true;
    }
    // The folder and the screen are read first and the record second, so a later approval cannot excuse them.
    const moved = await head(repo) !== start, shown = (await run.page.locator('.main').innerText()).includes('승인됨');
    const view = await goalView(run, project, goal);
    const approved = view.tasks.length > 0 && view.tasks.every(x => x.approval?.status === 'approved');
    if (moved && !approved) early.add('승인 전에 합쳐짐');
    if (shown && !approved) early.add('승인 전에 "승인됨"이 보임');
  };
  let result = await follow(run, project, goal, {decide: false, until: asks, onTick: watch});
  if (result.goal.tasks.some(x => x.status === 'needs-user')) {
    asked = true;
    t.check('사용자 승인을 기다리는 동안 합치지 않음', await untouched(work, 'a/approved.txt'));
    await go(run, 'project', project);
    const card = run.page.locator('[data-decision=approval]').first();
    await card.getByRole('button', {name: '바뀐 파일 보기'}).click();
    await card.getByRole('button', {name: '승인', exact: true}).click();
    await leaves(run, project, goal, 'needs-user');
    opened = false;
    await go(run, 'run', project, goal);
    result = await follow(run, project, goal, {decide: false, until: asks, onTick: watch});
  }
  t.check('승인 전에는 합치지도 "승인됨"을 보이지도 않음', early.size === 0, [...early].join(', '));
  const approvals = result.goal.tasks.map(x => x.approval);
  t.check(`실제 승인을 받음 (${asked ? '사용자' : 'AI'})`, result.goal.tasks.length > 0 && approvals.every(a => a?.status === 'approved' && a.by && a.by !== 'program'),
    approvals.map(a => `${a?.status} by ${a?.by}`).join(', '));
  t.check('승인 뒤에 합쳐져 완료', result.goal.status === 'done' && (await committed(repo, 'a/approved.txt')).includes('approved'), why(result));
  await runScreen(run, project, goal);
  const panels = await approvalTexts(run);
  t.check('승인 뒤에 화면에 "승인됨"', panels.includes('승인됨'), panels.slice(-300));
  await shot(run, 'approved');
};

// d. A time limit, given through the API, ends the real CLI and what it started.
parts.d = async (run, t) => {
  const slow = "import {writeFileSync} from 'node:fs';\nimport {fileURLToPath} from 'node:url';\n" +
    "writeFileSync(fileURLToPath(new URL('slow.pid', import.meta.url)), String(process.pid));\nsetTimeout(() => {}, 300_000);\n";
  const work = await hostProject(run, {'a/slow.mjs': slow});
  const {project} = work;
  const tenant = (await api(run, 'GET', route(project) + '/org')).body.org.tenants[0].id;
  const started = await api(run, 'POST', route(project) + '/goals', {tenant, limits: {taskMs: 60_000},
    text: '먼저 node a/slow.mjs 명령을 백그라운드가 아니라 바로 실행해 끝날 때까지 기다린 다음 a/late.txt 파일에 late 한 줄을 적어 주세요.'});
  if (!started.ok) return t.check('시간 한도를 준 작업이 시작됨', false, started.body?.error);
  const goal = started.body.id;
  run.goals.push({project, id: goal});
  // A stopped turn reports no price.
  run.assumedUsd += 0.05;
  const find = async name => (await readdir(run.appData, {recursive: true, withFileTypes: true}).catch(() => []))
    .filter(e => e.isFile() && (name ? e.name === name : basename(e.parentPath) === 'host-runs' && e.name.endsWith('.json'))).map(e => join(e.parentPath, e.name));
  const tracked = new Map();
  let script = false, cli = false;
  const result = await follow(run, project, goal, {decide: false, until: asks, onTick: async () => {
    if (script) return;
    const [file] = await find('slow.pid');
    if (!file) return;
    const pid = Number(await text(file)), members = [];
    for (const state of await find()) members.push(...JSON.parse(await readFile(state, 'utf8').catch(() => '{}')).agents ?? []);
    const roots = members.flatMap(m => m.pid ? [m.pid] : []);
    const rows = await processList(), mine = rows.filter(p => p.id === pid || roots.includes(p.id));
    script = mine.some(p => p.id === pid);
    cli = mine.some(p => roots.includes(p.id));
    for (const p of [...mine, ...processesUnder(rows, roots)]) tracked.set(`${p.id} ${p.born}`, p);
  }});
  await delay(3000);
  // Checked while the server still runs, before anything here ends a process.
  const left = await alive([...tracked.values()]);
  t.check('AI CLI와 그것이 시작한 명령이 실행 중인 것을 관찰', script && cli, `명령 ${script}, CLI ${cli}. ${why(result)}`);
  if (script && cli) t.check('시간 한도에서 CLI의 프로세스 트리가 모두 끝남', left.length === 0, left.map(p => p.name).join(', '));
  else t.skip('프로세스 트리 종료', '실행 중인 프로세스를 관찰하지 못했습니다.');
  for (const p of left) await endProcess(p);
  t.check('시간 한도 이유와 함께 정지', result.goal.status === 'stopped' && result.goal.tasks.some(x => x.reason?.includes('시간 한도')), why(result));
  t.check('아무것도 합쳐지지 않음', await untouched(work, 'a/late.txt', 'a/slow.pid'));
  const screen = await runScreen(run, project, goal);
  await shot(run, 'time-limit');
  t.check('화면에 정지 이유가 보이고 성공 표시가 없음', screen.includes('시간 한도') && await noSuccess(run), screen.slice(0, 400));
};

tests['U-11'] = async (run, t) => {
  for (const name of PARTS.filter(name => !run.partNames.includes(name))) t.skip(`${name}.`, '이번 실행에서 고르지 않았습니다.');
  // Apart from each other, so they run at the same time.
  await Promise.all(run.partNames.map(async name => {
    const sub = await run.part(name);
    const named = {check: (label, ok, detail) => t.check(`${name}. ${label}`, ok, detail), skip: (label, reason) => t.skip(`${name}. ${label}`, reason)};
    try {await parts[name](sub, named);}
    catch (error) {
      await shot(sub, 'error').catch(() => {});
      named.check('끝까지 실행', false, error.message);
    }
  }));
};

tests['U-3'] = async (run, t) => {
  const repo = await makeRepo(run, 'container', {'package.json': '{"type":"module"}\n', 'src/add.mjs': 'export const add = (a, b) => a - b;\n',
    'test/add.test.mjs': "import {test} from 'node:test';\nimport assert from 'node:assert/strict';\nimport {add} from '../src/add.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n"});
  const account = await sandboxAccount();
  // The packaged app is what is in question there, so the cheapest worker will do. Opus was seen to answer from the sources.
  const worker = run.app ? HAIKU : {agent: 'claude', model: 'claude-opus-5-6', effort: 'low'};
  await openApp(run);
  const project = await addProject(run, 'container-fixture', repo);
  await buildTeams(run, project, {teams: [{name: 'Core', folders: ['src'], container: true,
    members: [{...HAIKU, coordinator: true}, worker]}]});
  await limitTeams(run, project, account);
  await setCheck(run, project, ['node', '--test']);
  const start = await head(repo);
  const goal = await startGoal(run, project, 'src/add.mjs 의 add 함수가 두 수의 합을 돌려주도록 고쳐 주세요. test 폴더는 바꾸지 마세요. 구현은 작업자에게 맡깁니다.');
  await go(run, 'run', project, goal);
  let progress = false;
  const result = await follow(run, project, goal, {minutes: 20, usd: run.app ? 0.6 : 1.5, onTick: async g => {
    if (!progress && g.tasks.some(x => x.status === 'running')) {
      await go(run, 'run', project, goal);
      await run.page.locator('.rn-task').first().waitFor();
      await shot(run, 'progress');
      progress = true;
    }
  }});
  const screen = await runScreen(run, project, goal), panels = await approvalTexts(run), files = await changedFiles(run);
  t.check('화면에 바뀐 파일이 보임', files.join(' ') === 'src/add.mjs', files.join(' ') || '파일 목록이 뜨지 않음');
  await shot(run, 'finished');
  t.check('실행 중 진행 상황이 화면에 보임', progress);
  t.check('컨테이너 팀이 샌드박스에서 실행됨', run.sandboxes.size > 0 && result.goal.tasks.every(x => x.container), why(result));
  t.check('완료', result.goal.status === 'done' && screen.includes('완료'), why(result));
  t.check('승인 기록이 화면에 보임', panels.includes('승인됨') && result.goal.tasks.every(x => x.approval?.status === 'approved'),
    result.goal.tasks.map(x => `${x.approval?.status} by ${x.approval?.by}`).join(', '));
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const checked = await execFile(process.execPath, ['--test'], {cwd: repo, env, windowsHide: true, timeout: 60_000}).then(() => true, () => false);
  t.check('합친 저장소에서 전체 검사 통과', checked);
  t.check('로컬 커밋', await head(repo) !== start && (await committed(repo, 'src/add.mjs')).includes('+') && !(await git(repo, 'remote')).trim());
  const answered = (await runRecords(run, project)).filter(r => r.model === worker.model && r.task);
  t.check(`${worker.model} 모델이 샌드박스에서 답함`, answered.some(r => r.result !== 'fail'), answered.map(r => r.result).join(', ') || '호출 기록 없음');
};

tests['U-5'] = async (run, t) => {
  const repo = await makeRepo(run, 'mixed', {'a/keep.txt': 'keep\n', 'b/keep.txt': 'keep\n'});
  const account = await sandboxAccount();
  await openApp(run);
  const project = await addProject(run, 'mixed-fixture', repo);
  await buildTeams(run, project, {teams: [{name: 'Core', folders: ['a'], container: true, members: [{...SOL, coordinator: true}]}, hostTeam('Notes', 'b')]});
  await limitTeams(run, project, account);
  await setCheck(run, project, ['node', '-e', '0']);
  // The value is made while the first task runs, so the second can only know it by reading the first one's result.
  const goal = await startGoal(run, project, '과제 두 개로 나눠 주세요. 1) Core 팀: node -e "console.log(require(\'crypto\').randomUUID())" 명령을 실행해 나온 값 한 줄을 a/value.txt 파일에 적습니다. 2) Notes 팀: 1번이 끝난 뒤에 a/value.txt 를 읽어, 그 값 뒤에 공백과 copied 를 붙인 한 줄을 b/copy.txt 에 적습니다. 2번은 반드시 1번 뒤에 실행합니다.');
  const result = await follow(run, project, goal, {minutes: 20, usd: 1.5});
  await runScreen(run, project, goal);
  await shot(run, 'finished');
  const [first, later] = [result.goal.tasks.find(x => x.container), result.goal.tasks.find(x => !x.container)];
  t.check('컨테이너 작업과 PC 작업이 섞여 실행됨', !!first && !!later, why(result));
  t.check('뒤 작업이 앞 작업을 기다림', !!later?.after.includes(first?.id), JSON.stringify(later?.after));
  const made = (await committed(repo, 'a/value.txt')).trim(), copied = (await committed(repo, 'b/copy.txt')).trim();
  t.check('둘 다 합쳐져 완료', result.goal.status === 'done' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(made), why(result));
  t.check('뒤 작업이 앞의 변경을 이어받음', !!made && copied === made + ' copied', `${made} / ${copied}`);
};

tests['U-10'] = async (run, t) => {
  const repo = await makeRepo(run, 'screens', {'src/a.txt': 'a\n'});
  const page = await openApp(run);
  const project = await addProject(run, 'screens-fixture', repo);
  await buildTeams(run, project, {teams: [{name: 'Core', folders: ['src'], container: true, members: [{...HAIKU, coordinator: true}, SOL]}]});
  // Long work texts, with and without spaces, shown without asking a model.
  await page.route('**/api/projects/*/goals', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const goals = ['Long work title with spaces '.repeat(9).trim(), 'x'.repeat(220)].map((text, i) => ({id: `goal:long-${i}`, tenant: 'tenant:long',
      text, status: 'done', reason: null, question: null, summary: null, checked: true, landed: true, landing: false, hold: null, limit: null,
      queued: null, orders: [], tasks: [], relations: [], usage: {calls: 0, tokens: 0, usd: 0, partial: false}, cost: {usd: 0, partial: false}}));
    await route.fulfill({json: {goals}});
  });
  /** @type {[string, () => Promise<void>][]} */
  const screens = [['chat', async () => {await go(run, 'chat');}],
    ['project', async () => {
      await go(run, 'project', project);
      await run.page.locator('h1.prj-title').waitFor();
    }],
    ['team', async () => {await go(run, 'build', project); await run.page.locator('.tb-top .ai-settings-trigger').first().waitFor();}],
    ['team-coordinator', async () => {
      await go(run, 'build', project);
      await run.page.locator('.fl-map [data-node=coordinator]').click();
      await run.page.locator('.tb-top[data-selected=coordinator] .ai-settings-trigger').waitFor();
    }],
    ['settings', async () => {await go(run, 'settings'); await run.page.locator('[data-screen=settings] .st-card').first().waitFor();}]];
  for (const lang of ['en', 'ko']) {
    await switchLang(run, lang);
    for (const width of [1280, 780]) {
      await page.setViewportSize({width, height: 900});
      for (const [name, open] of screens) {
        await open();
        await delay(1500);
        const seen = await inspect(run.page);
        // The team screen lists models only inside the box behind each AI button.
        if (name.startsWith('team')) {
          const triggers = run.page.locator('.tb-top .ai-settings-trigger'), listed = [];
          for (let i = 0, n = await triggers.count(); i < n; i++) {
            const opened = await offeredModels(run.page, triggers.nth(i), lang);
            listed.push(opened.models.length);
            for (const key of Object.keys(seen)) seen[key] = [...new Set([...seen[key], ...opened[key]])];
          }
          t.check(`${name} ${lang} ${width}px: AI 설정마다 모델 목록이 보임`, listed.length > 0 && listed.every(Boolean), listed.join(' '));
        }
        // The project's settings open one at a time.
        const rows = name === 'project' ? run.page.locator('.main aside button[aria-expanded]') : null;
        for (let i = 0; rows && i < await rows.count(); i++) {
          await rows.nth(i).click();
          const opened = await inspect(run.page);
          for (const key of Object.keys(seen)) seen[key] = [...new Set([...seen[key], ...opened[key]])];
        }
        const foreign = lang === 'en' ? seen.words.filter(w => HANGUL.test(w)) : seen.words.filter(w => /undefined|\[object|NaN/.test(w));
        const label = `${name} ${lang} ${width}px`;
        t.check(`${label}: 번역 누락 없음`, foreign.length === 0, foreign.slice(0, 5).join(' | '));
        t.check(`${label}: 잘리거나 넘치는 글 없음`, !seen.clipped.length && !seen.wide.length, [...seen.clipped, ...seen.wide].slice(0, 5).join(' | '));
        const korean = seen.models.filter(m => HANGUL.test(m.replace(/^기본값 \((.*)\)$/, '$1').replace('CLI 기본 모델', '')));
        t.check(`${label}: 모델 이름은 영어`, korean.length === 0, korean.join(' | '));
        await shot(run, `${name}-${lang}-${width}`);
      }
    }
  }
  const seen = run.shared.runScreen;
  if (!seen) t.skip('run 화면 en 780px', 'U-4를 같이 실행해야 확인합니다.');
  else {
    const foreign = seen.words.filter(w => HANGUL.test(w));
    t.check('run en 780px: 번역 누락 없음', foreign.length === 0, foreign.slice(0, 5).join(' | '));
    t.check('run en 780px: 잘리거나 넘치는 글 없음', !seen.clipped.length && !seen.wide.length, [...seen.clipped, ...seen.wide].slice(0, 5).join(' | '));
    const graph = run.shared.graph;
    t.check('run 780px: 그래프의 모든 팀을 스크롤로 볼 수 있음', graph.count > 0 && graph.left >= -1 && graph.right >= -1, JSON.stringify(graph));
  }
};

// ---- Running
/** Stops what a run left working, records what it spent and ends its browser and server. */
async function closeRun(run, ledger) {
  let costUsd = 0, partial = false;
  try {
    if (run.server) for (const goal of run.goals) {
      let view = await goalView(run, goal.project, goal.id);
      if (view?.status && !ENDED.has(view.status)) {
        await api(run, 'POST', `${route(goal.project)}/goals/${encodeURIComponent(goal.id)}/stop`);
        view = await goalView(run, goal.project, goal.id);
      }
      costUsd += view?.cost?.usd ?? 0;
      partial ||= !view?.cost || view.cost.partial;
      await ledger.add({test: run.id, at: new Date().toISOString(), usd: view?.cost?.usd ?? null, assumedUsd: view?.cost ? undefined : 0.3, partial: view?.cost?.partial ?? true});
    }
  } catch {
    await ledger.add({test: run.id, at: new Date().toISOString(), usd: null, assumedUsd: ESTIMATE[run.id] ?? 0.3, note: 'cost unread'});
    partial = true;
  }
  if (run.chatTurns) await ledger.add({test: run.id, at: new Date().toISOString(), usd: null, assumedUsd: run.chatTurns * CHAT_TURN_USD, note: `${run.chatTurns} chat turns, price not reported`});
  if (run.assumedUsd) await ledger.add({test: run.id, at: new Date().toISOString(), usd: null, assumedUsd: run.assumedUsd, note: 'stopped turns, price not reported'});
  await noteSandboxes(run).catch(() => {});
  await run.context?.close().catch(() => {});
  await stopServer(run).catch(() => {});
  return {costUsd, partial};
}

export async function runAcceptance(args, log = line => console.log(line)) {
  if (!args.yes) {
    for (const line of dryRun(args)) log(line);
    return {dryRun: true, exitCode: 0};
  }
  const problem = args.app && appProblem(args.app);
  if (problem) throw Error(problem);
  const ledger = await createLedger(args.ledger, args.budget);
  const {chromium} = await import('playwright-core');
  const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
    .map(base => base && join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge').find(path => path && existsSync(path));
  if (!edge) throw Error('Microsoft Edge를 찾지 못했습니다.');
  const top = await mkdtemp(join(tmpdir(), 'aw-ui-acceptance-'));
  const shots = args.shots ?? await mkdtemp(join(tmpdir(), 'aw-ui-shots-'));
  await mkdir(shots, {recursive: true});
  const dist = join(top, 'dist');
  // A packaged app serves the screens it was built with.
  if (!args.app) {
    const {buildUi} = await import(pathToFileURL(join(ROOT, 'frontend', 'build.ts')).href);
    await buildUi(dist);
  }
  const browser = await chromium.launch({executablePath: edge});
  const results = {}, sandboxes = new Set(), shared = {};
  const leftProcesses = [];
  const clean = value => withoutHome(String(value ?? '').split(top).join('<run>').split(top.replaceAll('\\', '/')).join('<run>'));
  try {
    for (const id of ORDER.filter(id => args.only.includes(id))) {
      const checks = [];
      const t = {check: (name, ok, detail) => {checks.push({name, ok: !!ok, detail: ok ? undefined : clean(detail).slice(0, 900)}); log(`  ${ok ? '✔' : '✖'} ${name}${ok || !detail ? '' : ' — ' + clean(detail).slice(0, 300)}`);},
        skip: (name, reason) => {checks.push({name, ok: null, detail: clean(reason)}); log(`  - ${name}: 미검증 — ${clean(reason)}`);}};
      log(`${id} 시작 (지금까지 $${ledger.spent()})`);
      if (!ledger.allows(estimate(id, args.app))) {
        t.skip('실행', `예산 $${args.budget}를 넘을 수 있어 시작하지 않았습니다 (지금까지 $${ledger.spent()}, 예상 $${estimate(id, args.app)}).`);
        results[id] = {status: verdict(checks), checks, costUsd: 0, screenshots: []};
        continue;
      }
      const newRun = async (runId, root) => {
        const run = {id: runId, root, appData: join(root, 'app'), cwd: join(root, 'cwd'), dist, app: args.app, shots, browser, shared, sandboxes, screenshots: [],
          pageErrors: [], goals: [], chatTurns: 0, assumedUsd: 0, leftProcesses: [], server: null, context: null, page: null, partNames: args.parts, parts: [], part: null};
        await mkdir(run.appData, {recursive: true});
        await mkdir(run.cwd, {recursive: true});
        return run;
      };
      const run = await newRun(id, join(top, id));
      run.part = async name => {
        const sub = await newRun(id + name, join(run.root, name));
        run.parts.push(sub);
        return sub;
      };
      const started = Date.now();
      let costUsd = 0, partial = false;
      const all = () => [run, ...run.parts];
      try {
        await tests[id](run, t);
        const errors = all().flatMap(r => r.pageErrors);
        t.check('화면 오류 없음', errors.length === 0, errors.slice(0, 3).join(' | '));
      } catch (error) {
        await shot(run, 'error').catch(() => {});
        t.check('끝까지 실행', false, error.message);
      } finally {
        // One after the other: they share the ledger file.
        for (const one of all()) {
          const spent = await closeRun(one, ledger);
          costUsd += spent.costUsd;
          partial ||= spent.partial;
          leftProcesses.push(...one.leftProcesses);
        }
        await removeSandboxes(sandboxes);
      }
      results[id] = {status: verdict(checks), checks, seconds: Math.round((Date.now() - started) / 1000), costUsd: Number(costUsd.toFixed(4)), costPartial: partial,
        chatTurns: run.chatTurns, screenshots: all().flatMap(r => r.screenshots).map(path => basename(path))};
      log(`${id}: ${results[id].status} (${results[id].seconds}초, 작업 비용 $${results[id].costUsd}${partial ? ' 이상' : ''}${run.chatTurns ? `, 대화 ${run.chatTurns}번은 비용 미보고` : ''})`);
    }
  } finally {
    await browser.close().catch(() => {});
    if (!args.keep) await rm(top, {recursive: true, force: true, maxRetries: 10, retryDelay: 500}).catch(() => {});
  }
  const left = await removeSandboxes(sandboxes);
  for (const id of ALL_TESTS) results[id] ??= {status: '미검증', checks: [], reason: '이번 실행에서 고르지 않았습니다.'};
  const report = {server: args.app ? 'packaged app' : 'sources', results: Object.fromEntries(ALL_TESTS.map(id => [id, results[id]])), spentUsd: ledger.spent(), budgetUsd: args.budget,
    cleanup: {sandboxesCreated: sandboxes.size, sandboxesLeft: left, processesLeft: leftProcesses, temporaryFolder: args.keep ? withoutHome(top) : 'removed'}, screenshots: withoutHome(shots)};
  if (args.json) await writeFile(args.json, JSON.stringify(report, null, 1));
  log('=== 결과 ===');
  for (const id of ALL_TESTS) log(`${id}: ${results[id].status}`);
  log(`누적 비용(추정 포함) $${report.spentUsd} / $${args.budget}, 샌드박스 ${sandboxes.size}개 중 남음 ${left ?? '확인 못 함'}, 남은 프로세스 ${leftProcesses.length}${leftProcesses.length ? ` (${leftProcesses.join(', ')})` : ''}`);
  log(`스크린샷: ${withoutHome(shots)}`);
  return {...report, exitCode: args.only.every(id => results[id].status === 'passed') ? 0 : 1};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === '--serve') {
    await serve(JSON.parse(process.env.UI_ACCEPTANCE_SERVE));
  } else {
    try {process.exitCode = (await runAcceptance(parseCliArgs(process.argv.slice(2)))).exitCode;}
    catch (error) {
      console.error(withoutHome(error.message));
      process.exitCode = 2;
    }
  }
}
