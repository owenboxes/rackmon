import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/records-check.mjs', ...args], {encoding: 'utf8'});
const decisions = 'docs/DECISIONS.md';
const evidence = 'docs/FEASIBILITY.md';
const lessons = 'lessons/lessons.json';
const row = (id: string, basis: string) => `| ${id} | 주제 | 결정 | ${basis} |`;
const lesson = (...refs: string[]) => JSON.stringify([{evidence: refs.map(ref => ({ref}))}], null, 2);

function setup(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'records-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(root, 'docs/sub'), {recursive: true});
  mkdirSync(join(root, 'lessons'));
  const put = (name: string, text: string) => writeFileSync(join(root, name), text.replaceAll('\n', '\r\n'));
  put(decisions, [row('D-001', '사용자 결정'), row('D-002', 'E-01, E-02 (대체: D-001)')].join('\n'));
  put(evidence, '## E-01. 하나\n## E-02. 둘');
  put(lessons, lesson('E-01', decisions + '#제목', evidence + ' §2', 'run:sample'));
  const check = (status = 1) => {
    const result = run('--root', root);
    assert.equal(result.status, status);
    return result.stdout + result.stderr;
  };
  return {put, check, root};
}

test('real repository records resolve', () => {
  const result = run();
  assert.equal(result.status, 0);
  assert.match(result.stdout, /결정 [1-9]\d*.*근거 [1-9]\d*.*교훈 [1-9]/);
});

test('CRLF, code, format ranges, document fragments and unchecked runs', t => {
  const {put, check} = setup(t);
  put('docs/sub/a.md', 'D-001, E-02. `D-999` ``E-99``\n~~~md\nE-99\n~~~\nD-001~D-002, E-01–E-02');
  put(evidence, '## E-01. 하나\n## E-02. 둘\n```\n## E-01. 예시\n```');
  assert.match(check(0), /결정 2.*근거 2.*교훈 1.*미확인 1/);
});

test('only candidates may have empty evidence', t => {
  const {put, check} = setup(t);
  const empty = (state: string) => ({id: 'lesson:' + state, state, evidence: []});
  put(lessons, JSON.stringify([empty('candidate')]));
  check(0);
  put(lessons, JSON.stringify([empty('trial'), empty('adopted'), empty('retired')], null, 2));
  const out = check();
  assert.match(out, /lessons.json:5:.*lesson:trial.*근거/);
  assert.match(out, /lessons.json:10:.*lesson:adopted.*근거/);
  assert.match(out, /lesson:retired.*근거/);
});

test('ranges check both endpoints', t => {
  const {put, check} = setup(t);
  put('docs/sub/a.md', 'D-001~D-999, E-98–E-02, D-888-D-777');
  const out = check();
  for (const id of ['D-999', 'E-98', 'D-888', 'D-777']) assert.ok(out.includes(id));
});

test('one-line code leaves following references visible', t => {
  const {put, check} = setup(t);
  put('docs/sub/a.md', '```E-99```\nD-999');
  const out = check();
  assert.match(out, /a.md:2:.*D-999/);
  assert.doesNotMatch(out, /E-99|블록/);
});

test('unclosed fences report their opening line and following references', t => {
  const {put, check} = setup(t);
  put('docs/sub/a.md', '# 제목\n~~~md\nE-99');
  const out = check();
  assert.match(out, /a.md:2:.*블록/);
  assert.match(out, /a.md:3:.*E-99/);
});

test('ordinary hyphenated words are prose', t => {
  const {put, check} = setup(t);
  put('docs/sub/a.md', 'E-mail, D-Day, D- 또는 E-');
  check(0);
});

test('duplicate and malformed definitions and absent bases', t => {
  const {put, check} = setup(t);
  put(decisions, [row('D-001', ''), row('D-001', '대체: D-002'), row('D-1', '사용자 결정')].join('\n'));
  put(evidence, '## E-01. 하나\n## E-01. 중복\n## E-002. 오류');
  const out = check();
  for (const reason of [/DECISIONS.md:1:.*근거/, /DECISIONS.md:2:.*중복/, /DECISIONS.md:2:.*근거/,
    /DECISIONS.md:3:.*형식/, /FEASIBILITY.md:2:.*중복/, /FEASIBILITY.md:3:.*형식/]) assert.match(out, reason);
});

test('all dangling links include source lines', t => {
  const {put, check} = setup(t);
  put(decisions, row('D-001', 'E-88, E-89 (대체: D-777)'));
  put('docs/sub/a.md', '# 문서\nD-999와 E-99, E-1');
  put(lessons, lesson('E-77', 'docs/missing.md#절'));
  const out = check();
  for (const id of ['E-88', 'E-89', 'D-777']) assert.match(out, new RegExp('DECISIONS.md:1:.*' + id));
  for (const id of ['D-999', 'E-99', '형식']) assert.match(out, new RegExp('docs/sub/a.md:2:.*' + id));
  assert.match(out, /lessons.json:5:.*E-77/);
  assert.match(out, /lessons.json:8:.*파일/);
});

test('missing decision numbers, broken lists and invalid lesson refs', t => {
  const {put, check} = setup(t);
  put(decisions, [row('D-001', 'E-01,'), row('', '사용자 결정'), row('X-003', 'E-01')].join('\n'));
  put(lessons, lesson('E-1', 'run:', 'docs'));
  const out = check();
  for (const n of [1, 2, 3]) assert.match(out, new RegExp('DECISIONS.md:' + n + ':.*형식'));
  for (const n of [5, 8, 11]) assert.ok(out.includes('lessons.json:' + n + ':'));
});

test('self and indirect supersession cycles', t => {
  const {put, check} = setup(t);
  put(decisions, ['001', '003', '004', '002'].map((target, i) => row('D-00' + (i + 1), 'E-01 대체: D-' + target)).join('\n'));
  const out = check();
  assert.match(out, /DECISIONS.md:1:.*자기/);
  assert.match(out, /DECISIONS.md:[234]:.*순환/);
});

test('missing, empty, invalid and zero-record inputs fail', t => {
  const {put, check, root} = setup(t);
  rmSync(join(root, decisions));
  put(evidence, ' ');
  put(lessons, '[]');
  const out = check();
  for (const name of [decisions, evidence, lessons]) assert.ok(out.includes(name + ':1:'));
  put(decisions, '# 제목');
  put(evidence, '# 제목');
  put(lessons, '{');
  assert.match(check(), /lessons.json:1:.*JSON/);
  put(lessons, lesson('run:one'));
  assert.match(check(), /결정 0.*근거 0/);
});
