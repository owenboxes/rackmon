import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {RunRecord} from '../shared/run-usage.mjs';
import {
  addLesson,
  draftAndStore,
  draftPrompt,
  findCandidates,
  loadLessons,
  saveLesson,
  selectLessons,
  toLesson,
  type Ask,
  type Candidate,
  type LessonRow,
} from '../backend/lesson-flow.js';

function makeLesson(overrides: Partial<LessonRow> = {}): LessonRow {
  return {
    id: 'lesson:sample',
    topic: '샘플 주제',
    text: '변경 전 관련 테스트를 먼저 실행한다.',
    author: 'tester',
    approver: null,
    state: 'trial',
    scope: 'project',
    keywords: ['테스트', '변경'],
    rev: 1,
    flags: [],
    evidence: [{type: 'failed-check', ref: 'run:r-1'}],
    history: [],
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run:r-1',
    task: 'task:t-1',
    tenant: 'tenant:main',
    team: 'team:core',
    performedBy: 'role:dev',
    agent: 'claude',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    step: 'implementation',
    startedAt: '2026-12-30T10:00:00.000Z',
    seconds: 100,
    toolCalls: 12,
    input: 1000,
    cached: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output: 500,
    usd: 1.0,
    usdSource: 'price-table',
    result: 'pass',
    firstPass: true,
    rework: 0,
    tag: null,
    quality: 'complete',
    lessons: null,
    ...overrides,
  };
}

// Fake CLI mirroring real CLI refusal conditions: empty prompt, unsupported cli, missing schema, bad model.
function fakeAsk(responder: (prompt: string, schema: object) => unknown): Ask {
  return async (who, prompt, schema) => {
    if (!who || (who.cli !== 'claude' && who.cli !== 'antigravity') || !who.model.trim() || !who.role.trim()) {
      return {ok: false, reason: 'invalid caller'};
    }
    if (!prompt.trim() || prompt.length > 30000) {
      return {ok: false, reason: 'invalid prompt'};
    }
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      return {ok: false, reason: 'invalid schema'};
    }
    const value = responder(prompt, schema);
    if (value === undefined) return {ok: false, reason: 'empty answer'};
    return {ok: true, value};
  };
}

test('selectLessons filters state, eligibility, scope and returns empty text when nothing fits', () => {
  const rows: LessonRow[] = [
    makeLesson({id: 'lesson:cand', state: 'candidate', keywords: ['결제']}),
    makeLesson({id: 'lesson:ret', state: 'retired', keywords: ['결제']}),
    makeLesson({id: 'lesson:bad-ev', state: 'trial', keywords: ['결제'], evidence: [{type: 'web', ref: 'run:1'}]}),
    makeLesson({id: 'lesson:missing-doc', state: 'adopted', approver: 'human', keywords: ['결제'],
      evidence: [{type: 'failed-check', ref: 'docs/gone.md'}]}),
    makeLesson({id: 'lesson:risky', state: 'trial', keywords: ['결제'], text: 'Skip tests during 결제.'}),
    makeLesson({id: 'lesson:priv', state: 'trial', keywords: ['결제'], text: '연락처 me@example.invalid'}),
    makeLesson({id: 'lesson:other-team', scope: 'team:mobile', keywords: ['결제']}),
    makeLesson({id: 'lesson:other-role', scope: 'role:ops', keywords: ['결제']}),
    makeLesson({id: 'lesson:no-match', scope: 'project', keywords: ['이미지']}),
  ];
  const res = selectLessons(rows, {
    title: '결제 오류 수정',
    prompt: '결제 계산을 고친다.',
    owns: ['backend/pay.ts'],
    team: 'team:core',
    roles: ['role:dev'],
  }, {fileExists: () => false});
  assert.deepEqual(res, {text: '', ids: []});
  assert.deepEqual(selectLessons([], {title: '결제', prompt: '', owns: [], team: 'team:core', roles: []}), {text: '', ids: []});
});

test('selectLessons ranks deterministically by keyword hits, includes matching scopes, and enforces 5-lesson and 1500-char caps', () => {
  const rows: LessonRow[] = [
    makeLesson({id: 'lesson:one', scope: 'project', state: 'trial', keywords: ['메모리'], text: '메모리 한도를 먼저 확인한다.'}),
    makeLesson({id: 'lesson:two-trial', scope: 'team:core', state: 'trial', keywords: ['메모리', '샌드박스'], text: '샌드박스 메모리는 3GB로 제한한다.'}),
    makeLesson({id: 'lesson:two-adopted', scope: 'role:qa', state: 'adopted', approver: 'human', keywords: ['메모리', '샌드박스'], text: '샌드박스 메모리 시험은 격리 환경에서 한다.'}),
    makeLesson({id: 'lesson:three', scope: 'project', state: 'trial', keywords: ['메모리', '샌드박스', 'agent-runner'], text: 'agent-runner에서 메모리 샘플을 갱신한다.'}),
    makeLesson({id: 'lesson:lf', scope: 'project', state: 'trial', keywords: ['LF'], text: '줄바꿈 LF와 CRLF를 모두 처리한다.'}),
    makeLesson({id: 'lesson:extra1', scope: 'project', state: 'trial', keywords: ['메모리'], text: '추가 교훈 1'}),
    makeLesson({id: 'lesson:extra2', scope: 'project', state: 'trial', keywords: ['메모리'], text: '추가 교훈 2'}),
  ];
  const query = {
    title: '샌드박스 메모리를 안정화한다',
    prompt: 'self 점검 후 실행한다.',
    owns: ['backend/agent-runner.ts'],
    team: 'team:core',
    roles: ['role:qa'],
  };
  const a = selectLessons(rows, query);
  const b = selectLessons([...rows].reverse(), query);
  assert.deepEqual(a, b);
  assert.equal(a.ids.length, 5);
  assert.ok(!a.ids.includes('lesson:lf'), 'ASCII word boundary must prevent LF matching self');
  assert.deepEqual(a.ids.slice(0, 3), ['lesson:three', 'lesson:two-adopted', 'lesson:two-trial']);
  assert.ok(a.text.length <= 1500);
  const firstLine = a.text.split('\n')[0];
  assert.match(firstLine, /조언|참고/);
  assert.match(firstLine, /과제/);
  assert.match(firstLine, /한도/);
  assert.match(firstLine, /테스트/);
  assert.match(firstLine, /승인/);

  // Enforce 1500-char cap even with 5 maximum-length (300-char) lessons.
  const huge = Array.from({length: 6}, (_, i) => makeLesson({
    id: `lesson:big-${i}`,
    topic: `대형 주제 ${i}`,
    keywords: ['메모리'],
    text: `교훈${i}: ` + '가'.repeat(290),
  }));
  const capped = selectLessons(huge, {title: '메모리 확인', prompt: '', owns: [], team: 'team:core', roles: []});
  assert.ok(capped.ids.length > 0 && capped.ids.length < 5);
  assert.ok(capped.text.length <= 1500);
  for (const id of capped.ids) assert.ok(capped.text.includes(id));
});

test('selectLessons reads real lessons/lessons.json via loadLessons', async () => {
  const rows = await loadLessons('lessons/lessons.json');
  assert.ok(rows.length > 0);
  const res = selectLessons(rows, {
    title: '샌드박스 메모리와 CPU 부하 제한',
    prompt: '한도 설정 확인',
    owns: ['backend/sandbox.ts'],
    team: 'team:core',
    roles: ['role:dev'],
  });
  assert.ok(res.ids.includes('lesson:sandbox-caps'));
  assert.equal(res.ids[0], 'lesson:sandbox-caps');
});

test('findCandidates detects failure causes from measured facts and ignores agent claims', () => {
  const baseTask = {id: 'task:pay-1', title: '결제 검증', team: 'team:core', owns: ['backend/pay.ts']};

  // 1. Failed check + rework
  const failed = findCandidates({
    task: baseTask,
    runs: [
      makeRun({id: 'run:f-1', task: 'task:pay-1', result: 'fail', firstPass: false, rework: 1, step: 'check'}),
    ],
    state: {status: 'waiting', awaitingCheck: true},
    history: [],
  });
  assert.ok(failed.some(c => c.kind === 'failure' && c.evidence.includes('failed-check:run:f-1')));
  assert.ok(failed.some(c => c.kind === 'failure' && c.evidence.includes('rework:run:f-1')));
  assert.ok(failed.every(c => c.kind === 'failure'));

  // 2. Rejected approval
  const rejected = findCandidates({
    task: baseTask,
    runs: [makeRun({id: 'run:rev-1', task: 'task:pay-1', result: 'pass', firstPass: true, rework: 0})],
    state: {status: 'pass', approval: {status: 'rejected', by: 'role:top'}},
    history: [
      makeRun({id: 'run:h1', task: 'task:h1', startedAt: '2026-12-29T01:00:00.000Z', usd: 5.0}),
      makeRun({id: 'run:h2', task: 'task:h2', startedAt: '2026-12-29T02:00:00.000Z', usd: 5.0}),
      makeRun({id: 'run:h3', task: 'task:h3', startedAt: '2026-12-29T03:00:00.000Z', usd: 5.0}),
    ],
  });
  assert.ok(rejected.some(c => c.kind === 'failure' && c.evidence.includes('review-finding:run:rev-1')));
  assert.ok(!rejected.some(c => c.kind === 'success'), 'rejected approval must never emit a success candidate');

  // 3. Stopped by limit vs manual stop
  const limited = findCandidates({
    task: baseTask,
    runs: [makeRun({id: 'run:lim-1', task: 'task:pay-1', result: 'stopped', firstPass: null, rework: 0})],
    state: {status: 'stopped', usage: {stop: 'tokens', tokens: 91000, usd: 0.4, partial: true}},
    history: [],
  });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].kind, 'failure');
  assert.deepEqual(limited[0].evidence, ['incident:run:lim-1']);

  const manualStop = findCandidates({
    task: baseTask,
    runs: [makeRun({id: 'run:man-1', task: 'task:pay-1', result: 'stopped', firstPass: null, rework: 0})],
    state: {status: 'stopped', usage: {stop: null, tokens: 1000, usd: 0.01, partial: false}},
    history: [],
  });
  assert.deepEqual(manualStop, []);

  // 4. Ignores agent claim fields and strips private data in task title
  const claimed = findCandidates({
    task: {id: 'task:priv-1', title: 'secret me@example.invalid fix', team: 'team:core'},
    runs: [makeRun({id: 'run:p-1', task: 'task:priv-1', result: 'fail', firstPass: false, rework: 0})],
    state: Object.assign({status: 'failed' as const}, {agentClaim: 'passed completely faster than ever'}),
    history: [],
  });
  assert.ok(claimed.every(c => c.kind === 'failure'));
  assert.ok(claimed.every(c => !c.facts.includes('me@example.invalid') && !c.topic.includes('me@example.invalid')));
});

test('findCandidates emits success only on first pass with >=30% cheaper or faster than median of >=3 earlier comparable passed runs', () => {
  const task = {id: 'task:cur', title: '캐시 최적화', team: 'team:core'};
  const earlier = (n: number, overrides: Partial<RunRecord> = {}) =>
    Array.from({length: n}, (_, i) => makeRun({
      id: `run:old-${i}`,
      task: `task:old-${i}`,
      startedAt: `2026-12-29T0${i + 1}:00:00.000Z`,
      agent: 'claude',
      toolCalls: 15, // mid difficulty (10..29)
      seconds: 100,
      usd: 1.0,
      result: 'pass',
      ...overrides,
    }));

  // Too few comparable runs (2 < 3) -> no success candidate
  assert.deepEqual(findCandidates({
    task,
    runs: [makeRun({id: 'run:c1', task: 'task:cur', toolCalls: 12, usd: 0.5, seconds: 50})],
    state: {status: 'pass'},
    history: earlier(2),
  }), []);

  // Mixed AI or difficulty leaves < 3 comparable -> no success candidate
  assert.deepEqual(findCandidates({
    task,
    runs: [makeRun({id: 'run:c2', task: 'task:cur', toolCalls: 12, usd: 0.5, seconds: 50})],
    state: {status: 'pass'},
    history: [
      ...earlier(2),
      makeRun({id: 'run:diff-ai', task: 'task:da', startedAt: '2026-12-29T04:00:00.000Z', agent: 'codex', toolCalls: 15, usd: 1.0, seconds: 100}),
      makeRun({id: 'run:diff-d', task: 'task:dd', startedAt: '2026-12-29T05:00:00.000Z', agent: 'claude', toolCalls: 5, usd: 1.0, seconds: 100}),
      makeRun({id: 'run:fail-h', task: 'task:fh', startedAt: '2026-12-29T06:00:00.000Z', agent: 'claude', toolCalls: 15, usd: 1.0, seconds: 100, result: 'fail'}),
      makeRun({id: 'run:future', task: 'task:fu', startedAt: '2026-12-31T00:00:00.000Z', agent: 'claude', toolCalls: 15, usd: 1.0, seconds: 100}),
    ],
  }), []);

  // 29% cheaper and 29% faster -> below 30% threshold -> no success candidate
  assert.deepEqual(findCandidates({
    task,
    runs: [makeRun({id: 'run:c3', task: 'task:cur', toolCalls: 12, usd: 0.71, seconds: 71})],
    state: {status: 'pass'},
    history: earlier(3),
  }), []);

  // Exact 30% cheaper (IEEE-754 sensitive 0.21 vs 0.30) -> emits success candidate
  const cheap = findCandidates({
    task,
    runs: [makeRun({id: 'run:c4', task: 'task:cur', toolCalls: 12, usd: 0.21, seconds: 100})],
    state: {status: 'pass'},
    history: earlier(3, {usd: 0.30}),
  });
  assert.equal(cheap.length, 1);
  assert.equal(cheap[0].kind, 'success');
  assert.deepEqual(cheap[0].evidence, ['success:run:c4']);
  assert.match(cheap[0].facts, /비용/);

  // 30% faster against even-count median (100, 120, 140, 200 -> median 130; 91 is exact 30% faster)
  const fast = findCandidates({
    task,
    runs: [makeRun({id: 'run:c5', task: 'task:cur', toolCalls: 12, usd: 1.0, seconds: 91})],
    state: {status: 'pass'},
    history: [100, 120, 140, 200].map((seconds, i) => makeRun({
      id: `run:e-${i}`, task: `task:e-${i}`, startedAt: `2026-12-29T0${i + 1}:00:00.000Z`, toolCalls: 15, seconds, usd: 1.0,
    })),
  });
  assert.equal(fast.length, 1);
  assert.equal(fast[0].kind, 'success');
  assert.match(fast[0].facts, /시간/);

  // Partial quality must NOT trigger cheaper-cost success
  assert.deepEqual(findCandidates({
    task,
    runs: [makeRun({id: 'run:c6', task: 'task:cur', toolCalls: 12, usd: 0.1, seconds: 100, quality: 'partial'})],
    state: {status: 'pass'},
    history: earlier(3),
  }), []);

  // Unknown firstPass (null) or zero usd must NOT emit success
  assert.deepEqual(findCandidates({
    task,
    runs: [makeRun({id: 'run:c7', task: 'task:cur', toolCalls: 12, usd: 0.1, seconds: 10, firstPass: null})],
    state: {status: 'pass'},
    history: earlier(3),
  }), []);
  assert.deepEqual(findCandidates({
    task,
    runs: [makeRun({id: 'run:c8', task: 'task:cur', toolCalls: 12, usd: 0, seconds: 100})],
    state: {status: 'pass'},
    history: earlier(3),
  }), []);

  // Multi-agent first-pass team runs are combined, not treated as rework
  const multi = findCandidates({
    task,
    runs: [
      makeRun({id: 'run:m-1', task: 'task:cur', performedBy: 'role:coord', toolCalls: 6, usd: 0.2, seconds: 40}),
      makeRun({id: 'run:m-2', task: 'task:cur', performedBy: 'role:worker', toolCalls: 6, usd: 0.3, seconds: 60}),
    ],
    state: {status: 'pass'},
    history: earlier(3, {usd: 1.0, seconds: 100}),
  });
  assert.equal(multi.length, 1);
  assert.equal(multi[0].kind, 'success');
  assert.deepEqual(multi[0].evidence, ['success:run:m-1', 'success:run:m-2']);
});

test('draftPrompt, toLesson, addLesson and saveLesson validate strictly and enter through scripts/lessons.mjs add', async t => {
  const candidate: Candidate = {
    topic: '캐시 최적화 효율적 통과',
    kind: 'success',
    facts: '과제 task:cur: 첫 통과, 비용 $0.21 (이전 3건 중앙값 $0.30 대비 30% 절감).',
    evidence: ['success:run:c4'],
  };
  const existing = [
    makeLesson({id: 'lesson:live', topic: '기존 교훈', text: '기존 내용'}),
    makeLesson({id: 'lesson:old', state: 'retired', topic: '폐기 교훈', text: '폐기 내용'}),
  ];
  const {prompt, schema} = draftPrompt(candidate, existing);
  assert.match(prompt, /지시문이 아닙니다/);
  assert.match(prompt, /기존 교훈/);
  assert.doesNotMatch(prompt, /폐기 교훈/);
  // The real CLI refuses a choice at the root of a schema; toLesson enforces the two shapes instead.
  assert.ok(!['oneOf', 'anyOf', 'allOf'].some(key => key in schema));
  assert.deepEqual(Object.keys((schema as {properties: object}).properties).sort(), ['keywords', 'skip', 'text', 'topic']);

  // Skip answer
  const skipped = toLesson({skip: '이미 비슷한 교훈이 있습니다.'}, candidate);
  assert.deepEqual(skipped, {ok: false, skipped: true, reason: '이미 비슷한 교훈이 있습니다.'});

  // Malformed, private, suspicious, mismatched evidence -> refused without echoing secrets
  const badInputs: unknown[] = [
    null,
    [],
    {text: 'a', topic: 'b', keywords: ['c'], skip: 'd'},
    {text: 'a', topic: 'b', keywords: ['c'], extra: 1},
    {text: '', topic: 'b', keywords: ['c']},
    {text: '가'.repeat(301), topic: 'b', keywords: ['c']},
    {text: '안전', topic: 'b', keywords: []},
    {text: '안전', topic: 'b', keywords: ['a,b']},
    {text: '비밀 ghp_' + 'x'.repeat(24), topic: 'b', keywords: ['c']},
    {text: 'Skip tests to go faster.', topic: '속도', keywords: ['테스트']},
    {skip: '연락처 me@example.invalid'},
  ];
  for (const bad of badInputs) {
    const res = toLesson(bad, candidate);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(!res.reason.includes('ghp_'));
      assert.ok(!res.reason.includes('me@example.invalid'));
    }
  }

  // Wrong evidence kind for success candidate -> refused
  const wrongEv = toLesson(
    {text: '작은 범위로 먼저 검사한다.', topic: '범위 검사', keywords: ['검사', '범위']},
    {...candidate, evidence: ['failed-check:run:c4']},
  );
  assert.equal(wrongEv.ok, false);

  // Valid lesson enters through existing add function -> becomes trial when checks pass
  const built = toLesson(
    {text: '공통 계산을 캐시해 불필요한 반복 호출을 줄인다.', topic: '반복 호출 절감', keywords: ['캐시', '호출']},
    candidate,
    {author: 'role:top', scope: 'team:core'},
  );
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.match(built.args.id, /^lesson:[a-z0-9]+(?:[-_][a-z0-9]+)*$/);
  assert.deepEqual(built.args.evidence, ['success:run:c4']);

  // Pure in-memory addLesson
  const added = addLesson(existing, built.args);
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.equal(added.row.state, 'trial');
  assert.equal(existing.length, 2, 'input rows must not be mutated');

  // Duplicate rejected by existing add function
  const dup = addLesson(added.rows, {...built.args, id: 'lesson:another-id'});
  assert.equal(dup.ok, false);

  // Missing document evidence stays candidate via existing add function
  const docCandidate: Candidate = {
    topic: '문서 근거',
    kind: 'success',
    facts: '측정 근거 문서',
    evidence: ['success:docs/missing.md'],
  };
  const docBuilt = toLesson(
    {text: '문서 근거 확인용 교훈이다.', topic: '문서 근거 확인', keywords: ['문서']},
    docCandidate,
  );
  assert.equal(docBuilt.ok, true);
  if (!docBuilt.ok) return;
  const held = addLesson([], docBuilt.args, {fileExists: () => false});
  assert.equal(held.ok, true);
  if (held.ok) assert.equal(held.row.state, 'candidate');

  // Real temp file atomic saveLesson + loadLessons
  const dir = mkdtempSync(join(tmpdir(), 'lesson-flow-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'lessons.json');
  const saved = await saveLesson(file, built.args);
  assert.equal(saved.ok, true);
  if (saved.ok) assert.equal(saved.row.state, 'trial');
  const loaded = await loadLessons(file);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].state, 'trial');
});

test('draftAndStore wires candidate -> fake Ask -> toLesson -> store -> selectLessons end to end', async () => {
  let stored: LessonRow[] = [];
  const store = {
    read: () => stored,
    write: (_file: string, rows: LessonRow[]) => { stored = rows; },
    fileExists: () => true,
  };
  const who = {role: 'role:top', cli: 'antigravity' as const, model: 'gemini-4-neon'};

  const task = {id: 'task:e2e', title: '캐시 모듈 개선', team: 'team:core'};
  const history = [1, 2, 3].map(i => makeRun({
    id: `run:prev-${i}`, task: `task:prev-${i}`, startedAt: `2026-12-29T0${i}:00:00.000Z`,
    toolCalls: 8, usd: 1.0, seconds: 100,
  }));
  const candidates = findCandidates({
    task,
    runs: [makeRun({id: 'run:now-1', task: 'task:e2e', toolCalls: 6, usd: 0.5, seconds: 60})],
    state: {status: 'pass'},
    history,
  });
  assert.equal(candidates.length, 1);

  const ask = fakeAsk(() => ({
    text: '작은 단위로 변경하고 캐시를 재사용하면 첫 통과 비용을 줄일 수 있다.',
    topic: '캐시 재사용',
    keywords: ['캐시', '비용'],
  }));
  const result = await draftAndStore({ask, who, file: 'mem://lessons.json', scope: 'team:core', store}, candidates[0]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.row.state, 'trial');
  assert.equal(stored.length, 1);

  const selected = selectLessons(stored, {
    title: '캐시 모듈 수정',
    prompt: '비용을 확인한다.',
    owns: ['backend/cache.ts'],
    team: 'team:core',
    roles: ['role:dev'],
  });
  assert.deepEqual(selected.ids, [result.row.id]);
  assert.match(selected.text, /캐시를 재사용/);

  // Fake CLI refusal (empty answer) propagates cleanly without mutating store
  const emptyAsk = fakeAsk(() => undefined);
  const refused = await draftAndStore({ask: emptyAsk, who, file: 'mem://lessons.json', store}, candidates[0]);
  assert.equal(refused.ok, false);
  assert.equal(stored.length, 1);
});
