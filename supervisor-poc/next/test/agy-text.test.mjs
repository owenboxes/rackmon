import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {answer, batches, fits, textTurn} from '../agy-text.mjs';
import {localFile, unpack} from '../qa-sandbox.mjs';

const fixtures = fileURLToPath(new URL('../t6-fixtures/', import.meta.url));
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(fixtures, 'tmp-qa-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('Windows quoting keeps whole files together and lists omitted files', () => {
  const body = '"'.repeat(5000);
  const {groups, skipped} = batches('review', [['one', body], ['huge', body.repeat(5)], ['two', body], ['binary', null]]);
  assert.deepEqual(skipped, ['huge', 'binary']);
  assert.equal(groups.length, 2);
  for (const [file] of groups) {
    assert.ok(fits('review' + file.entry));
    assert.equal(JSON.parse(file.entry).body, body);
  }
});

test('strict text turn inherits the caller profile and uses empty cwd and cleans up even on error', async () => {
  let folder;
  await assert.rejects(textTurn('sample', {}, [], null, (args, cwd, env) => {
    folder = cwd;
    assert.deepEqual(fs.readdirSync(cwd), []);
    assert.equal(env?.HOME, undefined);
    assert.equal(env?.USERPROFILE, undefined);
    assert.match(args.at(-1), /자료/);
    throw Error('fixture');
  }), /fixture/);
  assert.ok(!fs.existsSync(folder));
});

test('a denial or malformed verdict overrides SUCCESS', () => {
  const schema = {required:['verdict'], properties:{verdict:{type:'string', enum:['PASS']}}};
  const good = {status:'SUCCESS', structured_output:{verdict:'PASS'}};
  for (const extra of [{denied_actions:['blocked']}, {structured_output:{}}, {structured_output:{verdict:'pass'}},
    {structured_output:null, response:' '}, {error:'failed'}]) assert.equal(answer({...good, ...extra}, schema), null);
});

test('reject foreign, oversized, unlisted and traversal evidence even from the sandbox', t => {
  const dir = scratch(t);
  const report = 'artifacts/qa-42-report.json';
  for (const name of ['artifacts/qa-43-proof.txt','artifacts/qa-42-../outside.txt','artifacts/qa-42-proof.txt',
    'artifacts/qa-42-x:stream.txt','artifacts/qa-42-x\\bad.txt']) {
    const run = scratch(t);
    assert.throws(() => unpack({code:0,browser:false,tail:'',errors:'',files:{[name]:'YQ=='}}, 42, report, run));
  }
  assert.throws(() => unpack({code:0,browser:false,tail:'',errors:'',files:{[report]:Buffer.alloc(1048577).toString('base64')}},42,report,dir));
  const target = scratch(t);
  fs.symlinkSync(target, path.join(dir, 'artifacts'), 'junction');
  assert.throws(() => localFile(dir,report), /링크/);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('sandbox rejects malformed and oversized output tails', t => {
  assert.doesNotThrow(() => unpack({code:1,browser:false,errors:'',files:{},tail:'x'.repeat(3000)},42,'artifacts/qa-42-report.json',scratch(t)));
  for (const tail of [42, {}, 'x'.repeat(3001)]) {
    assert.throws(() => unpack({code:1, browser:false, errors:'', files:{}, tail},42,'artifacts/qa-42-report.json',scratch(t)));
  }
});
