// The parts of scripts/ui-acceptance.mjs that decide what runs, what counts as passed and what may be spent.
import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, join, resolve} from 'node:path';
import {test} from 'node:test';
// @ts-expect-error Plain ESM CLI module without declaration file.
import {ALL_TESTS, appLaunch, appProblem, createLedger, dryRun, memoryGate, ORDER, parseCliArgs, processesUnder, readyUrl, runAcceptance, verdict, withoutHome, withoutNode} from '../scripts/ui-acceptance.mjs';

test('the tests are selectable, U-10 runs after the work it reads and the budget stays at most 5 USD', () => {
  assert.deepEqual(parseCliArgs(['--only', 'u-4,U-3']).only, ['U-3', 'U-4']);
  assert.deepEqual([...ORDER].sort(), [...ALL_TESTS].sort());
  assert.ok(ORDER.indexOf('U-4') < ORDER.indexOf('U-10'));
  assert.throws(() => parseCliArgs(['--only', 'U-12']));
  assert.deepEqual(parseCliArgs(['--only', 'u-11,u-7c']).only, ['U-7C', 'U-11']);
  assert.throws(() => parseCliArgs(['--budget', '6']));
  assert.equal(parseCliArgs([]).yes, false);
});

test('nothing that is printed or saved names the home folder, however the path is written', () => {
  const home = 'C:\\Users\\someone', said = `a ${home}\\x b C:/Users/someone/y c ${JSON.stringify(home)}`;
  assert.equal(withoutHome(said, home), 'a <home>\\x b <home>/y c "<home>"');
});

test('only observed facts pass', () => {
  assert.equal(verdict([{ok: true}]), 'passed');
  assert.equal(verdict([]), '미검증');
  assert.equal(verdict([{ok: true}, {ok: null}]), '미검증');
  assert.equal(verdict([{ok: null}, {ok: false}]), 'failed');
});

test('spend adds up across runs and an unknown price is counted as assumed, never as nothing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ui-ledger-')), file = join(dir, 'spend.json');
  t.after(() => rm(dir, {recursive: true, force: true}));
  const first = await createLedger(file, 1);
  await first.add({usd: 0.4});
  await first.add({usd: null, assumedUsd: 0.3});
  const next = await createLedger(file, 1);
  assert.equal(next.spent(), 0.7);
  assert.deepEqual([next.allows(0.3), next.allows(0.31)], [true, false]);
  await writeFile(file, 'not json');
  await assert.rejects(createLedger(file, 1));
  assert.deepEqual(await readdir(dir), ['spend.json']);
});

test('without --yes nothing is started', async () => {
  const lines: string[] = [];
  const result = await runAcceptance({...parseCliArgs(['--only', 'U-3']), ledger: join(tmpdir(), 'ui-acceptance-never-written.json')}, (line: string) => lines.push(line));
  assert.deepEqual([result.dryRun, result.exitCode], [true, 0]);
  assert.deepEqual(lines, dryRun(parseCliArgs(['--only', 'U-3'])));
});

test('U-11 parts are selectable and --app is an absolute folder', () => {
  assert.deepEqual(parseCliArgs([]).parts, ['a', 'b', 'c', 'd']);
  assert.deepEqual(parseCliArgs(['--parts', 'D,a']).parts, ['a', 'd']);
  assert.throws(() => parseCliArgs(['--parts', 'e']));
  assert.throws(() => parseCliArgs(['--parts', '']));
  assert.equal(parseCliArgs([]).app, undefined);
  assert.equal(parseCliArgs(['--app', 'copy']).app, resolve('copy'));
});

test('a packaged server gets a PATH that holds no node, under one name only', () => {
  const node = join('tools', 'node'), git = join('tools', 'git'), shim = join('tools', 'shim');
  const holds = new Set([join(node, 'node.exe'), join(shim, 'node.cmd'), join(git, 'git.exe')]);
  const env = withoutNode({Path: [node, git, shim, ''].join(delimiter), path: 'other', KEEP: '1'}, (file: string) => holds.has(file));
  assert.deepEqual(env, {PATH: git, KEEP: '1'});
});

test('a packaged server is started as the desktop app starts it, and only its ready line gives an address', () => {
  const app = resolve('copy'), runtime = join(app, 'resources', 'runtime');
  assert.deepEqual(appLaunch(app, 'data', true), {file: join(runtime, 'node.exe'), args: [join(runtime, 'desktop', 'backend.mjs'), 'data', runtime, 'sandbox-ready']});
  assert.equal(appLaunch(app, 'data', false).args[3], 'sandbox-pending');
  assert.equal(readyUrl('{"type":"ready","url":"http://127.0.0.1:5000"}'), 'http://127.0.0.1:5000');
  for (const line of ['{"type":"status","count":1}', '{"type":"ready","url":"http://example.invalid:1"}', 'noise', 'null']) assert.equal(readyUrl(line), null, line);
});

test('an app copy is refused when it could borrow packages or files from outside itself', () => {
  const app = resolve('..', 'copy'), runtime = join(app, 'resources', 'runtime');
  const own = [join(runtime, 'node.exe'), join(runtime, 'desktop', 'backend.mjs'), join(runtime, 'node_modules', 'ws'), join(runtime, 'node_modules', 'node-pty')];
  const check = (files: string[], folder = app) => appProblem(folder, (file: string) => files.includes(file));
  assert.equal(check(own), null);
  assert.ok(check(own.slice(1)));
  assert.ok(check(own.slice(0, 3)));
  assert.ok(check([...own, join(app, 'node_modules', 'ws')]));
  assert.ok(check(own, resolve('desktop', 'release', 'win-unpacked')));
});

test('two containers start only with 14 GB free, and the number is said either way', () => {
  assert.deepEqual(memoryGate(14 * 2 ** 30), {ok: true, gb: '14.0'});
  assert.deepEqual(memoryGate(14 * 2 ** 30 - 1), {ok: false, gb: '13.9'});
});

test('only processes below the given ones are taken as theirs', () => {
  const rows = [{id: 1, parent: 0}, {id: 2, parent: 1}, {id: 3, parent: 2}, {id: 4, parent: 9}];
  assert.deepEqual(processesUnder(rows, [1]).map((p: {id: number}) => p.id), [2, 3]);
  assert.deepEqual(processesUnder(rows, [3]), []);
});
