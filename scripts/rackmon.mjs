// Gives work to the installed RackMon from a terminal, and reviews what it made. The app must be open.
// node scripts/rackmon.mjs setup <folder>            project and teams of scripts/rackmon-team.json
//                          start <goal.txt> [test files...]   a new goal; prints its id
//                          list | see <goal> [seconds] | changes <goal> <task> | approve|reject <goal> <task> <hash> | stop|resume <goal>
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

const PROJECT = '랙몬 개발', [, , act, ...args] = process.argv;
const data = process.platform === 'win32' ? join(process.env.LOCALAPPDATA, 'agent-world')
  : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'agent-world') : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'agent-world');
const origin = 'http://127.0.0.1:' + readFileSync(join(data, 'desktop-port'), 'utf8').trim();
const {token} = await (await fetch(origin + '/api/bootstrap', {headers: {Origin: origin}})).json();
async function call(method, path, body) {
  const answer = await fetch(origin + path, {method, headers: {Origin: origin, 'x-agent-world-token': token, 'content-type': 'application/json'}, ...(body ? {body: JSON.stringify(body)} : {})});
  const value = await answer.json().catch(() => null);
  if (!answer.ok) throw Error(`${method} ${path} ${answer.status} ${JSON.stringify(value)?.slice(0, 600)}`);
  return value;
}
const project = (await call('GET', '/api/projects')).projects.find(p => p.name === PROJECT);
const at = project && '/api/projects/' + project.id, goalAt = id => `${at}/goals/${encodeURIComponent(id)}`, taskAt = (goal, id) => `${goalAt(goal)}/tasks/${encodeURIComponent(id)}`;
if (!project && act !== 'setup') throw Error('먼저 setup을 실행하세요.');

if (act === 'setup') {
  const {org, settings} = JSON.parse(readFileSync(new URL('./rackmon-team.json', import.meta.url), 'utf8'));
  const made = project ?? await call('POST', '/api/projects', {name: PROJECT, rootCwd: args[0]}), here = '/api/projects/' + made.id;
  await call('PATCH', here, settings);
  const old = await call('GET', here + '/org');
  if (old.org?.tenants?.length) console.log('이미 팀이 있어 그대로 두었습니다.');
  else await call('PUT', here + '/org', {revision: old.revision ?? null, org});
  console.log('준비됨', made.id);
} else if (act === 'start') {
  const {org} = await call('GET', at + '/org'), [file, ...tests] = args;
  // One turn of an AI stops after 10 minutes by default (docs/BUGS.md B-094).
  const goal = await call('POST', at + '/goals', {tenant: org.tenants[0].id, text: readFileSync(file, 'utf8').trim(),
    limits: {callMs: 2_700_000, taskMs: 10_800_000}, check: ['node', 'scripts/check.mjs', ...tests]});
  console.log(goal.id, goal.status);
} else if (act === 'list') for (const g of (await call('GET', at + '/goals')).goals) console.log(g.id, g.status, g.text.split('\n')[0].slice(0, 80));
else if (act === 'see') {
  const until = Date.now() + Number(args[1] ?? 0) * 1000;
  for (let before = ''; ;) {
    const g = await call('GET', goalAt(args[0]));
    const now = [`${g.status} ${g.reason ?? ''} ${g.question ?? ''}`, ...g.tasks.map(t => `  ${t.id} ${t.status} ${t.title} ${t.reason ?? ''} ${t.approval ? '승인: ' + t.approval.status : ''}`)].join('\n');
    if (now !== before) console.log(before = now);
    if (['done', 'unchecked', 'failed', 'stopped', 'needs-user'].includes(g.status) || g.tasks.some(t => t.status === 'needs-user') || Date.now() >= until) break;
    await new Promise(done => setTimeout(done, 2000));
  }
} else if (act === 'changes') {
  const c = await call('GET', taskAt(args[0], args[1]) + '/changes');
  console.log([c.hash, ...c.files, '', c.diff].join('\n'));
} else if (act === 'approve' || act === 'reject') console.log(await call('POST', taskAt(args[0], args[1]) + '/decision', {decision: act, hash: args[2]}));
else if (act === 'stop' || act === 'resume') console.log(await call('POST', `${goalAt(args[0])}/${act}`, {}));
else throw Error('모르는 명령입니다.');
