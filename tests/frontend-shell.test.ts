// The shell's pure parts: what waits, what is recent, what search finds, a folder already in use, colours and the built files.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {GoalView, ProjectInfo, TaskView} from '../shared/app-api.js';
import {buildUi} from '../frontend/build.js';
import {PRODUCT} from '../frontend/core/product.js';
import {aiState, projectAt, recentProjects, recentWorks, search, waitsForUser} from '../frontend/core/works.js';

const project = (id: string, name: string, rootCwd: string, pinned = false) => ({id, name, rootCwd, pinned}) as ProjectInfo;
const task = (status: TaskView['status'], endedAt: string | null = null) => ({status, endedAt, startedAt: null}) as TaskView;
const goal = (id: string, status: GoalView['status'], tasks: TaskView[] = [], text = id) => ({id, status, text, tasks, hold: null}) as unknown as GoalView;
const projects = [project('a', '쇼핑몰', 'C:\\work\\Shop'), project('b', 'Blog', '/srv/blog', true), project('c', '빈 곳', 'D:/empty')];

test('a folder that is already a project is found however it is written; other folders are free', () => {
  for (const path of ['C:\\work\\Shop', 'c:/work/shop/', ' C:/WORK/SHOP ']) assert.equal(projectAt(projects, path)?.id, 'a', path);
  assert.equal(projectAt(projects, '/srv/blog/')?.id, 'b');
  for (const path of ['', 'work/shop', 'C:/work/shop2', 'C:/work', '/srv/Blog']) assert.equal(projectAt(projects, path), undefined, path);
});

test('waiting works: needs-user, a held merge or a task that asks; finished and running ones do not wait', () => {
  assert.ok(waitsForUser(goal('1', 'needs-user')));
  assert.ok(waitsForUser({...goal('2', 'stopped'), hold: {code: 'unsaved-files', files: []}}));
  assert.ok(waitsForUser(goal('3', 'running', [task('needs-user')])));
  for (const status of ['running', 'done', 'failed', 'unchecked'] as const) assert.ok(!waitsForUser(goal('4', status, [task('applied')])), status);
});

test('recent: active works first, then by the newest task; projects follow their works', () => {
  const works = [{project: 'a', goal: goal('old', 'done', [task('applied', '2026-01-01T00:00:00Z')])},
    {project: 'b', goal: goal('new', 'failed', [task('failed', '2026-03-01T00:00:00Z')])},
    {project: 'a', goal: goal('now', 'planning')}];
  assert.deepEqual(recentWorks(works).map(w => w.goal.id), ['now', 'new', 'old']);
  assert.equal(recentWorks(works, 2).length, 2);
  assert.deepEqual(recentProjects(projects, works).map(p => p.id), ['a', 'b', 'c']);
  assert.deepEqual(recentProjects(projects, []).map(p => p.id), ['b', 'a', 'c'], 'pinned ones first without works');
});

test('search covers projects, works and chats, every word, without case', () => {
  const data = {projects, works: [{project: 'a', goal: goal('goal:1', 'done', [], '결제 화면 고치기')}], chats: [{id: 'c1', title: 'Deploy order'}]};
  const found = (query: string) => search(query, data).map(hit => hit.kind + ':' + hit.label);
  assert.deepEqual(found('결제'), ['work:결제 화면 고치기']);
  assert.deepEqual(found('쇼핑몰 화면'), ['work:결제 화면 고치기'], 'a work is found by its project too');
  assert.deepEqual(found('DEPLOY'), ['chat:Deploy order']);
  assert.deepEqual(found('blog'), ['project:Blog']);
  assert.deepEqual(found('nothing here'), []);
  assert.deepEqual(search('', data).map(h => h.kind), ['project', 'project', 'project', 'work', 'chat']);
  assert.deepEqual(search('결제', data)[0]!.route, {view: 'run', project: 'a', goal: 'goal:1'});
  assert.equal(search('', data, 2).length, 2);
});

test('an AI is "connected" only when its sign-in says so', () => {
  assert.equal(aiState(true, 'authenticated'), 'connected');
  assert.equal(aiState(true, 'loggedOut'), 'signedOut');
  assert.equal(aiState(true, 'checking'), 'checking');
  assert.equal(aiState(true, undefined), 'checking');
  assert.equal(aiState(true, 'unknown'), 'unknown');
  assert.equal(aiState(false, 'authenticated'), 'missing');
  assert.equal(aiState(true, 'unavailable'), 'missing');
});

const css = await readFile('frontend/base.css', 'utf8');
const variables = (dark: boolean) => new Map([...css.matchAll(/--([a-z]+):light-dark\((#[0-9a-f]+),(#[0-9a-f]+)\)/g)].map(m => [m[1]!, m[dark ? 3 : 2]!]));
function luminance(hex: string) {
  const full = hex.length === 4 ? [...hex.slice(1)].map(c => c + c).join('') : hex.slice(1);
  const [r, g, b] = [0, 2, 4].map(i => {const c = parseInt(full.slice(i, i + 2), 16) / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;});
  return .2126 * r! + .7152 * g! + .0722 * b!;
}
const contrast = (a: string, b: string) => {const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi! + .05) / (lo! + .05);};

test('both themes keep the variable names and text contrast of 4.5:1', () => {
  for (const dark of [false, true]) {
    const v = variables(dark);
    for (const name of ['bg', 'side', 'card', 'field', 'line', 'ink', 'mute', 'on', 'onbg', 'warn', 'bad', 'ok', 'btn', 'btnink', 'hover'])
      assert.ok(v.has(name), name);
    for (const text of ['ink', 'mute', 'warn', 'bad', 'ok', 'on']) for (const ground of ['bg', 'side', 'card', 'field'])
      assert.ok(contrast(v.get(text)!, v.get(ground)!) >= 4.5, `${dark ? 'dark' : 'light'} ${text} on ${ground}`);
    for (const [text, ground] of [['ink', 'hover'], ['mute', 'hover'], ['btnink', 'btn'], ['on', 'onbg']] as const)
      assert.ok(contrast(v.get(text)!, v.get(ground)!) >= 4.5, `${dark ? 'dark' : 'light'} ${text} on ${ground}`);
  }
});

test('the build ships the font and its licence, loads nothing from the internet and names the product', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-shell-build-'));
  try {
    await buildUi(dir);
    const [page, style] = await Promise.all(['index.html', 'app.css'].map(name => readFile(join(dir, name), 'utf8')));
    assert.ok(page!.includes(`<title>${PRODUCT}</title>`));
    assert.match(style!, /url\(\/PretendardVariable\.woff2\)/);
    assert.doesNotMatch(style! + page!, /(url\(|@import|href=|src=)\s*["']?(https?:)?\/\//);
    const font = await readFile(join(dir, 'PretendardVariable.woff2'));
    assert.equal(font.subarray(0, 4).toString(), 'wOF2');
    assert.ok((await stat(join(dir, 'PretendardVariable.woff2'))).size < 2_500_000);
    assert.match(await readFile(join(dir, 'PretendardVariable-LICENSE.txt'), 'utf8'), /SIL OPEN FONT LICENSE/);
  } finally {await rm(dir, {recursive: true, force: true});}
});
