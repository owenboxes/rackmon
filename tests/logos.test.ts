// The logos the user put on this PC: only the fixed names, only small SVG files, and never an error for a bad one.
// Every picture here is an invented plain square.
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readLogos} from '../backend/logos.js';
import {RuntimeManager} from '../backend/runtime.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';

const SQUARE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1" fill="gray"/></svg>';
const OTHER = SQUARE.replace('gray', 'white');
const address = (text: string) => 'data:image/svg+xml;base64,' + Buffer.from(text).toString('base64');
function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-logos-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}
/** A square of exactly this many bytes. */
const sized = (bytes: number) => SQUARE.replace('</svg>', ' '.repeat(bytes - SQUARE.length) + '</svg>');

test('a missing folder is an empty answer and stays missing', async t => {
  const logos = join(folder(t), 'logos');
  assert.deepEqual(await readLogos(logos), {});
  assert.equal(existsSync(logos), false);
});

test('the fixed names are read by provider id, the dark file only for the dark theme', async t => {
  const dir = folder(t);
  writeFileSync(join(dir, 'claude.svg'), SQUARE);
  writeFileSync(join(dir, 'claude-dark.svg'), OTHER);
  writeFileSync(join(dir, 'codex.svg'), SQUARE);
  // A dark file alone is not a logo, and no other name is read.
  writeFileSync(join(dir, 'antigravity-dark.svg'), OTHER);
  writeFileSync(join(dir, 'claude-code.svg'), OTHER);
  writeFileSync(join(dir, 'other.svg'), SQUARE);
  assert.deepEqual(await readLogos(dir), {
    'claude-code': {light: address(SQUARE), dark: address(OTHER)},
    codex: {light: address(SQUARE), dark: address(SQUARE)},
  });
});

test('what may stand before the root is accepted, up to exactly 64 KB', async t => {
  const dir = folder(t);
  const full = '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- made up -->\n' +
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' + SQUARE;
  writeFileSync(join(dir, 'codex.svg'), full);
  writeFileSync(join(dir, 'claude.svg'), sized(64 * 1024));
  assert.deepEqual(Object.keys(await readLogos(dir)).sort(), ['claude-code', 'codex']);
  assert.equal((await readLogos(dir)).codex!.light, address(full));
});

test('too large, not an SVG or not a file is skipped quietly; a bad dark file leaves the other', async t => {
  const dir = folder(t), file = join(dir, 'codex.svg');
  for (const text of [sized(64 * 1024 + 1), '', 'plain words', '<html><body><svg></svg></body></html>', '<!-- <svg> -->',
    '<svgx></svgx>', '<?xml version="1.0"', '<!---->'.repeat(8000) + 'x']) {
    writeFileSync(file, text);
    assert.deepEqual(await readLogos(dir), {}, text.slice(0, 40));
  }
  writeFileSync(file, SQUARE);
  writeFileSync(join(dir, 'codex-dark.svg'), 'plain words');
  assert.deepEqual(await readLogos(dir), {codex: {light: address(SQUARE), dark: address(SQUARE)}});
  mkdirSync(join(dir, 'claude.svg'));
  assert.deepEqual(Object.keys(await readLogos(dir)), ['codex']);
});

test('a link is not followed', async t => {
  const dir = folder(t), outside = folder(t);
  writeFileSync(join(outside, 'square.svg'), SQUARE);
  // A junction needs no privilege on Windows. It is no file either way; only the file link below shows that links are not followed.
  symlinkSync(outside, join(dir, 'claude.svg'), process.platform === 'win32' ? 'junction' : 'dir');
  try {symlinkSync(join(outside, 'square.svg'), join(dir, 'codex.svg'), 'file');}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.diagnostic('file symlinks unavailable on this Windows account');
  }
  assert.deepEqual(await readLogos(dir), {});
});

test('GET /api/workplace/usage-logos reads the folder beside the account readings, behind the usual checks', async t => {
  const dir = folder(t);
  const server = async (layoutFile?: string) => {
    const manager = new RuntimeManager({providers: [], layoutFile, usageLimits: {spawn: () => {throw Error('no process in this test');}}});
    const world = createWorldServer({store: new WorldStore(), runtime: manager});
    t.after(() => {manager.close(); world.closeAllConnections(); world.close();});
    await manager.initialize();
    await new Promise<void>(done => world.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(world.address() as {port: number}).port}`;
    const {token} = await (await fetch(base + '/api/bootstrap')).json() as {token: string};
    return {base, url: base + '/api/workplace/usage-logos', headers: {'X-Agent-World-Token': token}};
  };
  const without = await server();
  assert.deepEqual(await (await fetch(without.url, {headers: without.headers})).json(), {logos: {}});

  const {base, url, headers} = await server(join(dir, 'workplace.json'));
  assert.deepEqual(await (await fetch(url, {headers})).json(), {logos: {}});
  assert.equal(existsSync(join(dir, 'logos')), false, 'reading does not make the folder');
  mkdirSync(join(dir, 'logos'));
  writeFileSync(join(dir, 'logos', 'antigravity.svg'), SQUARE);
  // A name in the request changes nothing.
  const answer = await fetch(url + '?file=../workplace.json', {headers});
  assert.equal(answer.status, 200);
  assert.match(answer.headers.get('content-security-policy')!, /img-src 'self' data:/);
  assert.deepEqual(await answer.json(), {logos: {antigravity: {light: address(SQUARE), dark: address(SQUARE)}}});
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, {headers: {'X-Agent-World-Token': 'wrong'}})).status, 403);
  assert.equal((await fetch(url, {headers: {...headers, Origin: 'https://evil.test'}})).status, 403);
  const posted = await fetch(url, {method: 'POST', headers: {...headers, Origin: base}});
  assert.deepEqual([posted.status, posted.headers.get('allow')], [405, 'GET']);
  const badHost = await new Promise<number>(done => {request(url, {headers: {...headers, Host: 'evil.test'}}, res => {res.resume(); done(res.statusCode!);}).end();});
  assert.equal(badHost, 403);
});
