// The line a picked folder becomes in a team's owned folders, judged by the same rules as typed text.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateOrg} from '../shared/org.mjs';
import {addFolder, pickedFolder} from '../frontend/team/logic.js';

test('a folder inside the project becomes a relative line with forward slashes', () => {
  assert.deepEqual(pickedFolder('C:\\work\\shop', 'C:\\work\\shop\\src\\Ui'), {ok: true, folder: 'src/Ui'});
  // Windows ignores case, and a stored folder may use forward slashes or end in one.
  assert.deepEqual(pickedFolder('c:/Work/Shop/', 'C:\\work\\shop\\docs'), {ok: true, folder: 'docs'});
  assert.deepEqual(pickedFolder('D:\\', 'D:\\app'), {ok: true, folder: 'app'});
  assert.deepEqual(pickedFolder('\\\\host\\share\\shop', '\\\\HOST\\share\\shop\\a b\\c'), {ok: true, folder: 'a b/c'});
  assert.deepEqual(pickedFolder('/home/shop', '/home/shop/src'), {ok: true, folder: 'src'});
});

test('outside the project, the whole project and names the rules refuse are not added', () => {
  for (const path of ['C:\\work', 'C:\\work\\shop2', 'C:\\work\\shop2\\src', 'D:\\work\\shop\\src', 'C:\\other\\shop\\src'])
    assert.deepEqual(pickedFolder('C:\\work\\shop', path), {ok: false, reason: 'outside'}, path);
  assert.deepEqual(pickedFolder('/home/shop', '/home/Shop/src'), {ok: false, reason: 'outside'});
  for (const path of ['C:\\work\\shop', 'c:\\WORK\\shop\\']) assert.deepEqual(pickedFolder('C:\\work\\shop', path), {ok: false, reason: 'whole'}, path);
  for (const name of ['app/[id]', 'a{b}', ' lead', 'dot.'])
    assert.deepEqual(pickedFolder('C:\\shop', 'C:\\shop\\' + name.replace('/', '\\')), {ok: false, reason: 'bad', folder: name}, name);
});

test('the server has no form for the whole project, and accepts what the picker writes', () => {
  const verdict = (folder: string) => validateOrg({version: 1, tenants: [{id: 'tenant:main', name: 'm',
    topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, teams: [{id: 'team:a', name: 'a', owns: [folder], container: false,
      members: [{id: 'role:a', kind: 'worker', agent: 'claude'}]}]}]}).ok;
  assert.deepEqual(['', '.', './'].map(verdict), [false, false, false]);
  assert.ok(verdict('src/Ui'));
});

test('a picked folder is a new line and never listed twice', () => {
  assert.equal(addFolder('', 'src'), 'src');
  assert.equal(addFolder('src\n\n', 'docs'), 'src\ndocs');
  for (const text of ['src/ui', 'SRC\\UI\\', ' src/ui/ \ndocs']) assert.equal(addFolder(text, 'src/Ui'), text);
});
