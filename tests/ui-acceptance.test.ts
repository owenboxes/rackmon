// The parts of scripts/ui-acceptance.mjs that decide what runs, what counts as passed and what may be spent.
import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
// @ts-expect-error Plain ESM CLI module without declaration file.
import {ALL_TESTS, createLedger, dryRun, ORDER, parseCliArgs, runAcceptance, verdict, withoutHome} from '../scripts/ui-acceptance.mjs';

test('the tests are selectable, U-10 runs after the work it reads and the budget stays at most 5 USD', () => {
  assert.deepEqual(parseCliArgs(['--only', 'u-4,U-3']).only, ['U-3', 'U-4']);
  assert.deepEqual([...ORDER].sort(), [...ALL_TESTS].sort());
  assert.ok(ORDER.indexOf('U-4') < ORDER.indexOf('U-10'));
  assert.throws(() => parseCliArgs(['--only', 'U-11']));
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
