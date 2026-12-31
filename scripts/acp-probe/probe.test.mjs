import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inRoot, permissionChoice } from './probe.mjs';
test('root boundary excludes siblings and traversal', () => {
  assert.equal(inRoot('C:/temp/probe/repo', 'C:/temp/probe/repo/a.txt'), true);
  assert.equal(inRoot('C:/temp/probe/repo', 'C:/temp/probe/repo-two/a.txt'), false);
  assert.equal(inRoot('C:/temp/probe/repo', 'C:/temp/probe/repo/../a.txt'), false);
});
test('single operation permission never escalates to always', () => {
  const options = [{kind:'allow_always',optionId:'all'}, {kind:'allow_once',optionId:'one'}, {kind:'reject_once',optionId:'no'}];
  assert.equal(permissionChoice(options, true).optionId, 'one');
  assert.equal(permissionChoice(options, false).optionId, 'no');
  assert.equal(permissionChoice([], true), undefined);
});
