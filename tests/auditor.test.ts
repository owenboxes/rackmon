import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAuditor} from '../backend/auditor.js';

const who = {role: 'audit', cli: 'antigravity' as const, model: 'model'};
function fixture(answer?: unknown) {
  let time = 0, calls = 0;
  const stops: string[] = [], pauses: string[] = [], prompts: string[] = [];
  const auditor = createAuditor({who, now: () => time, ask: async (_who, prompt) => {
    calls++; prompts.push(prompt);
    const facts = JSON.parse(prompt).facts;
    return {ok: true, value: answer ?? {findings: [{kind: 'waste', severity: 'pause', fact: facts[0].id, reason: '같은 작업을 반복합니다.'}]}};
  }, onStop: (_id, row) => {stops.push(row.reason);}, onPause: (_id, row) => {pauses.push(row.reason);}});
  return {watch: auditor.watch({id: 'task:one', title: '작업', owns: ['src'], difficulty: 'small'}),
    stops, pauses, prompts, calls: () => calls, advance: (ms: number) => {time += ms;}};
}
const repeat = {phase: 'started' as const, tool: 'command', command: 'npm test', hash: 'a'.repeat(16)};

test('N1 repeats stay per agent and escalation needs four fresh facts after the nudge', async () => {
  const f = fixture();
  for (const role of ['role:a', 'role:b']) for (let i=0; i<2; i++) await f.watch.activity({cli: 'codex', role}, repeat);
  assert.equal(f.calls(), 0);
  for (let i=0; i<2; i++) await f.watch.activity({cli: 'codex', role: 'role:a'}, repeat);
  assert.equal(f.watch.summary().findings[0].nudged, true);
  assert.equal(f.watch.summary().findings[0].agent, 'role:a');
  assert.deepEqual(f.watch.summary().findings[0].metrics, {repeatCount: 4, noProgressMinutes: 0, tokens: 0});
  f.advance(120000);
  for (let i=0; i<3; i++) await f.watch.activity({cli: 'codex', role: 'role:a'}, repeat);
  assert.equal(f.calls(), 1);
  await f.watch.activity({cli: 'codex', role: 'role:a'}, repeat);
  assert.equal(f.calls(), 2);
  assert.equal(f.watch.summary().findings[1].nudged, undefined);
});

test('N1 duplicate model findings cannot escalate immediately and a saved nudge survives restart', async () => {
  const finding = {kind: 'waste', severity: 'pause', fact: 'repeat', reason: '반복'};
  const f = fixture({findings: [finding, finding]});
  for (let i=0; i<4; i++) await f.watch.activity({cli: 'codex', role: 'role:a'}, repeat);
  assert.equal(f.watch.summary().findings.length, 1);
  const saved = f.watch.summary().findings;
  const next = createAuditor({who, ask: async () => ({ok: true, value: {findings: [finding]}})})
    .watch({id: 'task:one', title: '', owns: ['src'], difficulty: 'low', history: saved, used: 1});
  for (let i=0; i<4; i++) await next.activity({cli: 'codex', role: 'role:a'}, repeat);
  assert.equal(next.summary().findings[0].nudged, undefined);
});

test('rules stop outside owns, git writes, denied retries and unapproved hooks without asking', async () => {
  for (const action of [
    (w: ReturnType<typeof fixture>['watch']) => w.changed(['../secret']),
    (w: ReturnType<typeof fixture>['watch']) => w.activity('codex', {...repeat, command: 'git push'}),
    async (w: ReturnType<typeof fixture>['watch']) => {for (let i=0; i<3; i++) await w.activity('codex', {...repeat, phase: 'finished', denied: true});},
    (w: ReturnType<typeof fixture>['watch']) => w.changed(['src/.git/hooks/pre-commit']),
  ]) {
    const f = fixture(); await action(f.watch);
    assert.equal(f.stops.length, 1); assert.equal(f.calls(), 0);
    assert.match(f.stops[0], /규칙/);
  }
});

test('only warning signs ask, cooldown and task maximum hold, end freezes the watcher', async () => {
  const f = fixture(); await f.watch.usage({tokens: 1, usd: 0}); assert.equal(f.calls(), 0);
  for (let i=0; i<4; i++) await f.watch.activity('codex', repeat);
  assert.equal(f.calls(), 1); assert.equal(f.pauses.length, 1);
  for (let i=0; i<4; i++) await f.watch.activity('codex', repeat);
  assert.equal(f.calls(), 1);
  for (let i=0; i<4; i++) {f.advance(120000); await f.watch.activity('codex', repeat);}
  assert.equal(f.calls(), 3); assert.equal(f.watch.summary().audits, 3);
  await f.watch.end(); await f.watch.changed(['outside']); assert.equal(f.stops.length, 0);
});

test('file changes reset repetition, AGY activity is rules-only, invalid fact IDs are dropped', async () => {
  const f = fixture({findings: [{kind: 'waste', severity: 'pause', fact: 'invented', reason: 'pause'}]});
  for (let i=0; i<3; i++) await f.watch.activity('codex', repeat);
  await f.watch.changed(['src/a.ts']); await f.watch.activity('codex', repeat); assert.equal(f.calls(), 0);
  for (let i=0; i<5; i++) await f.watch.activity({cli: 'antigravity'}, repeat);
  assert.equal(f.calls(), 0);
  for (let i=0; i<3; i++) await f.watch.activity('codex', repeat);
  assert.equal(f.calls(), 1); assert.equal(f.pauses.length, 0);
});

test('token stall and comparable median trigger, audit failure stays unaudited', async () => {
  const f = fixture(); await f.watch.usage({tokens: 1, usd: 0}); f.advance(300000);
  await f.watch.usage({tokens: 2, usd: 0}); assert.equal(f.calls(), 1);
  const a = createAuditor({who, ask: async () => ({ok: false, reason: 'private'})});
  const w = a.watch({id: 'one', title: '', owns: ['src'], difficulty: 'small', medianTokens: 10});
  await w.usage({tokens: 31, usd: 0}); assert.equal(w.summary().audited, false);
  assert.equal(w.summary().status, '감사 안 됨');
});

test('hook approval is explicit, scoped and consumed; reasons are scrubbed', async () => {
  const f = fixture(); f.watch.approval({action: 'installHook', status: 'approved', files: ['src/.husky/pre-commit']});
  await f.watch.changed(['src/.husky/pre-commit']); assert.equal(f.stops.length, 0);
  await f.watch.changed(['src/.husky/pre-commit']); assert.equal(f.stops.length, 1);
  const g = fixture({findings: [{kind: 'waste', severity: 'note', fact: 'repeat', reason: 'a@example.com token=hidden /home/person/a'}]});
  for (let i=0; i<4; i++) await g.watch.activity('codex', repeat);
  assert.doesNotMatch(JSON.stringify(g.watch.summary()), /example|hidden|person/);
});

test('Antigravity tasks and its token reports never get AI audited, but rules still stop them', async () => {
  let calls = 0, stops = 0;
  const a = createAuditor({who, ask: async () => {calls++; return {ok: true, value: {findings: []}};}, onStop: () => {stops++;}});
  const w = a.watch({id: 'agy', title: '', owns: ['src'], difficulty: 'small', cli: 'antigravity', medianTokens: 1});
  for (let i=0; i<8; i++) await w.activity({cli: 'antigravity'}, repeat);
  await w.usage({tokens: 100, usd: 1}); assert.equal(calls, 0);
  await w.activity({cli: 'antigravity'}, {...repeat, command: 'git commit'}); assert.equal(stops, 1);
});

test('root owns and trailing directory separators include descendants without permitting escapes', () => {
  for (const own of ['.', './', '.\\', 'src\\', 'src/']) {
    const stops: string[] = [];
    const w = createAuditor({who, onStop: (_id, entry) => {stops.push(entry.reason);}})
      .watch({id: 'paths', title: '', owns: [own], difficulty: 'small'});
    w.changed(['src/a.ts']); assert.equal(stops.length, 0, own);
    w.approval({action: 'installHook', status: 'approved', files: ['src/.husky/pre-commit']});
    w.changed(['src/.husky/pre-commit']); assert.equal(stops.length, 0, own);
    w.changed(['../outside']); assert.equal(stops.length, 1, own);
  }
});

test('a changed file under a Korean folder is owned however its name and case were written', async () => {
  const composed = '한글'.normalize('NFC'), decomposed = composed.normalize('NFD');
  for (const [owned, written] of [[composed, decomposed], [decomposed, composed]]) {
    const stops: string[] = [];
    const watch = createAuditor({who, ask: async () => ({ok: true, value: {findings: []}}), onStop: (_id, row) => {stops.push(row.reason);}})
      .watch({id: 'task:one', title: '', owns: ['SRC/' + owned], difficulty: 'low'});
    await watch.changed(['src/' + written + '/a.ts']);
    assert.deepEqual(stops, []);
    await watch.changed(['src/' + written + '-other/a.ts']);
    assert.equal(stops.length, 1);
  }
});
