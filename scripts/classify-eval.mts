// Runs the classifier on goals with known answers (docs/specs/patch.md, the P2 pass rule). Run it again to go on:
// answered calls are read from <out>/runs.jsonl. Only a goal's text goes to the model.
// npx tsx scripts/classify-eval.mts --data goals.json --agent opencode|claude|antigravity --model <name> [--repeat 3] [--out dir]
import {createHash} from 'node:crypto';
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {classifyPrompt, classifySchema, createLocalAsk, readChoice} from '../backend/classify.js';
import {createAsk, type Ask} from '../backend/top-agent.js';

export const BRANCHES = [
  {id: 'easy', name: '쉬운 일', hint: '한 사람이 계획 없이 바로 끝낼 수 있다. 바꿀 것이 작고 분명해서 나눌 필요가 없다.'},
  {id: 'hard', name: '어려운 일', hint: '먼저 계획해서 여러 과제로 나눠야 한다. 여러 부분이 얽혀 있거나, 설계하거나 원인을 찾아야 하거나, 잘못되면 피해가 크다.'},
];

type Answer = 'easy' | 'hard' | 'unclear';
type Goal = {id: string; lang?: string; text: string; answer: Answer; why?: string};
type Usage = Partial<Record<'input' | 'cached' | 'cacheWrite' | 'output' | 'usd', number | null>>;
type Row = {key: string; goal: string; repeat: number; ok: boolean; branch: string; reason: string; seconds: number; usage: Usage | null};

export async function evaluate({goals, ask, who, repeat, log, progress}:
  {goals: Goal[]; ask: Ask; who: Parameters<Ask>[0]; repeat: number; log: string; progress?: (row: Row) => void}): Promise<Row[]> {
  const before = existsSync(log) ? readFileSync(log, 'utf8') : '';
  const done = new Map<string, Row>();
  for (const line of before.split('\n')) {
    // The last line may be half written.
    try {const row = JSON.parse(line) as Row; if (row.ok) done.set(row.key, row);} catch {}
  }
  let gap = before && !before.endsWith('\n') ? '\n' : '';
  const schema = classifySchema(BRANCHES), rows: Row[] = [];
  for (let turn = 1; turn <= repeat; turn++) for (const goal of goals) {
    const prompt = classifyPrompt({text: goal.text, branches: BRANCHES});
    // A changed prompt or schema is another measurement.
    const key = createHash('sha256').update(JSON.stringify([who.cli, who.model, goal.id, turn, prompt, schema])).digest('hex').slice(0, 20);
    let row = done.get(key);
    if (!row) {
      const started = performance.now(), answer = await ask(who, prompt, schema);
      const choice = answer.ok ? readChoice(answer.value, BRANCHES) : {branch: 'unknown', reason: answer.reason};
      row = {key, goal: goal.id, repeat: turn, ok: answer.ok, ...choice, seconds: (performance.now() - started) / 1000,
        usage: answer.ok ? answer.usage as Usage ?? null : null};
      appendFileSync(log, gap + JSON.stringify(row) + '\n');
      gap = '';
      progress?.(row);
    }
    rows.push(row);
  }
  return rows;
}

export function summarize(goals: Goal[], rows: Row[]) {
  const answers = new Map(goals.map(g => [g.id, g.answer]));
  const none = () => ({easy: 0, hard: 0, unknown: 0, failed: 0});
  const table = {easy: none(), hard: none(), unclear: none()};
  const tokens = {input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0};
  const branches = new Map<string, Set<string>>();
  let usd = 0, uncounted = 0;
  for (const row of rows) {
    table[answers.get(row.goal)!][(row.ok ? row.branch : 'failed') as keyof ReturnType<typeof none>]++;
    if (!row.ok) continue;
    branches.set(row.goal, (branches.get(row.goal) ?? new Set()).add(row.branch));
    for (const key of ['input', 'cached', 'cacheWrite', 'output'] as const) {
      const n = row.usage?.[key];
      if (typeof n === 'number') {tokens[key] += n; tokens.total += n;}
    }
    if ((['input', 'cached', 'cacheWrite', 'output'] as const).some(k => typeof row.usage?.[k] !== 'number')) uncounted++;
    usd += row.usage?.usd ?? 0;
  }
  const {easy, hard, unclear} = table;
  const routed = easy.easy + easy.hard + hard.easy + hard.hard, correct = easy.easy + hard.hard;
  const total = rows.reduce((sum, r) => sum + r.seconds, 0), first = rows[0]?.seconds ?? 0;
  return {calls: rows.length, easy, hard, unclear, routed, correct, accuracy: routed ? correct / routed : null, hardToEasy: hard.easy,
    unknown: easy.unknown + hard.unknown + unclear.unknown, failed: easy.failed + hard.failed + unclear.failed,
    /** Goals that did not get the same branch every time. */
    unstable: [...branches].filter(([, set]) => set.size > 1).map(([id]) => id),
    tokens, uncounted, usd,
    // The first call may include loading the model.
    seconds: {total, first, average: rows.length > 1 ? (total - first) / (rows.length - 1) : first}};
}

async function main() {
  const {values} = parseArgs({options: {data: {type: 'string'}, agent: {type: 'string'}, model: {type: 'string'},
    repeat: {type: 'string', default: '1'}, out: {type: 'string', default: join(tmpdir(), 'aw-classify-eval')}}});
  const {data, agent, model, out} = values, repeat = Number(values.repeat);
  if (!data || !model || !['opencode', 'claude', 'antigravity'].includes(agent ?? '') || !Number.isInteger(repeat) || repeat < 1) {
    throw Error('사용법: --data <파일> --agent opencode|claude|antigravity --model <이름> [--repeat 수] [--out 폴더]');
  }
  const {project, goals} = JSON.parse(readFileSync(data, 'utf8')) as {project: string; goals: Goal[]};
  if (!goals?.length || new Set(goals.map(g => g.id)).size !== goals.length
    || goals.some(g => !g.id || !g.text || !['easy', 'hard', 'unclear'].includes(g.answer))) throw Error('자료의 id, text, answer를 확인하세요.');
  mkdirSync(out, {recursive: true});
  const rows = await evaluate({goals, repeat, log: join(out, 'runs.jsonl'), ask: agent === 'opencode' ? createLocalAsk() : createAsk(),
    // Ask names only the CLIs that the top coordinator runs; the local call does not read it.
    who: {role: 'classify:eval', cli: agent as 'claude', model},
    progress: r => console.log(`${r.repeat} ${r.goal}: ${r.ok ? r.branch : '실패'} (${r.seconds.toFixed(1)}s) ${r.reason}`)});
  const summary = summarize(goals, rows);
  const answers = new Map(goals.map(g => [g.id, g.answer]));
  const file = join(out, `${agent}-${model.replace(/[^\w.-]+/g, '_')}.json`);
  writeFileSync(file, JSON.stringify({project, agent, model, repeat, branches: BRANCHES, summary,
    rows: rows.map(r => ({...r, answer: answers.get(r.goal)}))}, null, 2));
  console.log(`\n${agent} ${model}: 줄은 정답, 칸은 고른 길`);
  console.table({easy: summary.easy, hard: summary.hard, unclear: summary.unclear});
  const {tokens, seconds} = summary;
  console.log(`길 고른 것(쉬움·어려움) 중 맞음 ${summary.correct}/${summary.routed}, 어려움→쉬움 ${summary.hardToEasy}, 모르겠음 ${summary.unknown}, 실패 ${summary.failed}, 답이 바뀐 목표 ${summary.unstable.length}`);
  console.log(`토큰 입력 ${tokens.input}, 캐시 읽기 ${tokens.cached}, 캐시 쓰기 ${tokens.cacheWrite}, 출력 ${tokens.output}, 합 ${tokens.total} (못 센 호출 ${summary.uncounted}), $${summary.usd.toFixed(4)}`);
  console.log(`시간 합 ${seconds.total.toFixed(1)}s, 첫 호출 ${seconds.first.toFixed(1)}s, 나머지 평균 ${seconds.average.toFixed(1)}s\n${file}`);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main();
