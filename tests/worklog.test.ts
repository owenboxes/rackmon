import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';

const script = resolve('scripts/worklog.mjs');
const setup = (t: test.TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'worklog-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'WORKLOG.md');
  return {file, run: (...args: string[]) => spawnSync(process.execPath, [script, ...args, '--file', file], {encoding: 'utf8'})};
};
const entry = (title: string, ...more: string[]) => ['add', '--title', title, '--type', '작업', '--done', '한 일', '--next', '다음 일', ...more];

test('new entries go on top, older entries stay unchanged, and add prints no old content', t => {
  const {file, run} = setup(t);
  assert.equal(run(...entry('첫째')).status, 0);
  const first = readFileSync(file, 'utf8').split('<!-- newest -->\n')[1];
  const second = run(...entry('둘째'));
  assert.equal(second.status, 0);
  assert.doesNotMatch(second.stdout, /첫째/);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.indexOf('둘째') < text.indexOf('첫째'));
  assert.ok(text.endsWith(first));
});

test('top limits output and find returns only matching entries', t => {
  const {run} = setup(t);
  run(...entry('하나', '--tags', 'roi')); run(...entry('둘', '--tags', 'sandbox')); run(...entry('셋', '--tags', 'roi'));
  const top = run('top', '1').stdout;
  assert.match(top, /셋/); assert.doesNotMatch(top, /둘|하나/);
  const found = run('find', 'sandbox').stdout;
  assert.match(found, /둘/); assert.doesNotMatch(found, /셋|하나/);
});

test('private data, unknown types and missing fields are refused without writing', t => {
  const {file, run} = setup(t);
  for (const secret of ['user@example.com', 'C:\\Users\\someone\\x', 'sk-ant-abcdefghijklmnopqrstuv', 'ghp_abcdefghijklmnopqrstuvwxyz']) {
    const result = run(...entry('비밀', '--files', secret));
    assert.notEqual(result.status, 0);
    assert.ok(!(result.stdout + result.stderr).includes(secret));
  }
  assert.notEqual(run('add', '--title', 'x', '--type', '기타', '--done', 'a', '--next', 'b').status, 0);
  assert.notEqual(run('add', '--title', 'x', '--type', '작업').status, 0);
  assert.throws(() => readFileSync(file));
});

test('simultaneous writers lose no entry', async t => {
  const {file} = setup(t), run = promisify(execFile);
  await Promise.all(Array.from({length: 8}, (_, i) => run(process.execPath, [script, ...entry(`동시-${i}-끝`), '--file', file])));
  const text = readFileSync(file, 'utf8');
  for (let i = 0; i < 8; i++) assert.ok(text.includes(`동시-${i}-끝`));
});

test('a file that Git checked out with CRLF line endings still works', t => {
  const {file, run} = setup(t);
  run(...entry('첫째'));
  writeFileSync(file, readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
  assert.match(run('top', '1').stdout, /첫째/);
  assert.equal(run(...entry('둘째')).status, 0);
  assert.match(run('top', '1').stdout, /둘째/);
  assert.match(run('find', '첫째').stdout, /첫째/);
});
