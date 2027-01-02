// The logos the user put on this PC: only the fixed names, only small SVG files, and never an error for a bad one.
// Every picture here is an invented plain square.
import {beforeEach, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readLogos} from '../backend/logos.js';
import {RuntimeManager} from '../backend/runtime.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';

const realFetch = globalThis.fetch;
beforeEach(t => {
  (t as TestContext).mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    String(input).startsWith('http://127.0.0.1:') ? realFetch(input, init) : Promise.reject(Error('offline')));
});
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
    codex: {light: address(SQUARE), dark: (await readLogos(dir)).codex!.dark},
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
  assert.equal((await readLogos(dir)).codex!.light, address(SQUARE));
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

const settle = async () => {for (let i = 0; i < 30; i++) await new Promise(done => setTimeout(done, 5));};
test('missing logos download in background once, without credentials; existing files survive', async t => {
  const dir = folder(t), calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(init.credentials, 'omit'); assert.equal(init.redirect, 'manual');
    assert.deepEqual(init.headers, {Accept: 'image/svg+xml'});
    return new Response(SQUARE);
  });
  assert.deepEqual(await readLogos(dir), {});
  await settle();
  assert.equal(calls.length, 3);
  assert.equal(readFileSync(join(dir, 'claude.svg'), 'utf8'), SQUARE);
  await readLogos(dir); await settle(); assert.equal(calls.length, 3);
});
test('unsafe and oversized responses are refused and failures wait 24 hours', async t => {
  for (const body of ['<html/>', '<svg><script>alert(1)</script></svg>', sized(65537)]) {
    const dir = folder(t); let calls = 0, now = 0;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(globalThis, 'fetch', async () => {calls++; return new Response(body);});
    await readLogos(dir); await settle();
    assert.equal(existsSync(join(dir, 'claude.svg')), false);
    await readLogos(dir); await settle(); assert.equal(calls, 3);
    now = 86400000; await readLogos(dir); await settle(); assert.equal(calls, 6);
  }
});
test('redirects allow only HTTPS company hosts and have a finite limit', async t => {
  for (const target of ['http://claude.ai/icon.svg', 'https://evil.test/icon.svg', 'https://claude.ai.evil.test/icon.svg', 'https://user:pass@claude.ai/icon.svg', 'https://claude.ai/loop']) {
    const dir = folder(t); let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {calls++; return new Response(null, {status: 302, headers: {location: target}});});
    await readLogos(dir); await settle();
    assert.equal(existsSync(join(dir, 'claude.svg')), false); assert.ok(calls <= 12);
  }
  const dir = folder(t);
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('favicon.svg') ?
    new Response(null, {status: 302, headers: {location: '/icon.svg'}}) : new Response(SQUARE));
  await readLogos(dir); await settle(); assert.equal(readFileSync(join(dir, 'codex.svg'), 'utf8'), SQUARE);
});
test('pending fetch never blocks reads, deduplicates and times out', async t => {
  const dir = folder(t); let calls = 0;
  t.mock.timers.enable({apis: ['setTimeout']});
  t.mock.method(globalThis, 'fetch', (_: string, init: RequestInit) => {
    calls++; return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(Error('timeout'))));
  });
  assert.deepEqual(await readLogos(dir), {});
  assert.deepEqual(await readLogos(dir), {}); assert.equal(calls, 3);
  t.mock.timers.tick(10000);
  await Promise.resolve(); await Promise.resolve();
  await readLogos(dir); assert.equal(calls, 3);
});
test('codex dark fallback keeps geometry and makes its mark white; explicit dark wins', async t => {
  const dir = folder(t); writeFileSync(join(dir, 'codex.svg'), SQUARE);
  const logo = (await readLogos(dir)).codex!;
  const dark = Buffer.from(logo.dark.split(',')[1]!, 'base64').toString();
  assert.match(dark, /feColorMatrix/); assert.match(dark, /viewBox="0 0 1 1"/);
  writeFileSync(join(dir, 'codex-dark.svg'), OTHER);
  assert.equal((await readLogos(dir)).codex!.dark, address(OTHER));
});

test('downloaded SVGs allow internal style, use, clipPath, mask and url(#id) while blocking external and active content', async t => {
  const internalSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24">' +
    '<style>.mark{fill:url(#g1);}</style>' +
    '<defs><linearGradient id="g1"><stop offset="0" stop-color="#111"/><stop offset="1" stop-color="#222"/></linearGradient>' +
    '<clipPath id="c1"><rect width="24" height="24"/></clipPath>' +
    '<mask id="m1"><rect width="24" height="24" fill="#fff"/></mask>' +
    '<path id="p1" d="M2 2h20v20H2z"/></defs>' +
    '<g clip-path="url(#c1)" mask="url(\'#m1\')"><use class="mark" href="#p1"/><use xlink:href="#p1"/></g></svg>';
  const dir = folder(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(internalSvg));
  await readLogos(dir); await settle();
  assert.equal(readFileSync(join(dir, 'antigravity.svg'), 'utf8'), internalSvg);
  const read = await readLogos(dir);
  assert.equal(read.antigravity?.light, address(internalSvg));

  const blocked = [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="#a" width="1" height="1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect onclick="alert(1)" width="1" height="1"/></svg>',
    '<!DOCTYPE svg [<!ENTITY xxe "bad">]><svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><use href="https://evil.test/a.svg#x"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="other.svg#x"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><use href="javascript:alert(1)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a src="https://evil.test/a"><rect width="1" height="1"/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><use href=""/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.test/a.svg#x)" width="1" height="1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(\'other.svg#x\')" width="1" height="1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:url(data:image/svg+xml;base64,AA==)}</style><rect class="a"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.test/a.css");</style><rect width="1" height="1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(#a);</style><rect width="1" height="1"/></svg>',
  ];
  for (const body of blocked) {
    const out = folder(t);
    t.mock.method(globalThis, 'fetch', async () => new Response(body));
    await readLogos(out); await settle();
    assert.equal(existsSync(join(out, 'claude.svg')), false, 'must block: ' + body);
  }
});

test('user-placed local SVGs only check size and SVG root, keeping existing custom logos', async t => {
  const dir = folder(t);
  const custom = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">' +
    '<defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs>' +
    '<rect width="16" height="16" fill="url(#g)"/></svg>';
  const withImage = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><image href="data:image/png;base64,AA==" width="16" height="16"/></svg>';
  writeFileSync(join(dir, 'claude.svg'), custom);
  writeFileSync(join(dir, 'antigravity.svg'), withImage);
  const logos = await readLogos(dir);
  assert.equal(logos['claude-code']?.light, address(custom));
  assert.equal(logos.antigravity?.light, address(withImage));
});

test('codex dark theme keeps SVGs with prefers-color-scheme, background rect or multiple colors; monochrome marks turn white', async t => {
  const mediaBg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<style>.bg{fill:#000}.fg{fill:#fff}@media (prefers-color-scheme:dark){.bg{fill:#fff}.fg{fill:#000}}</style>' +
    '<rect class="bg" width="32" height="32" rx="8"/><path class="fg" d="M8 8h16v16H8z"/></svg>';
  const plainBg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<rect width="32" height="32" rx="8" fill="#111"/><path d="M8 8h16v16H8z" fill="#fff"/></svg>';
  const twoColor = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<circle cx="16" cy="16" r="14" fill="#fff"/><path d="M8 8h16v16H8z" fill="#000"/></svg>';
  const monoWithClip = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<defs><clipPath id="c"><rect width="32" height="32"/></clipPath></defs>' +
    '<g clip-path="url(#c)"><path d="M8 8h16v16H8z" fill="#000"/></g></svg>';

  for (const [label, svg] of [['prefers-color-scheme', mediaBg], ['background rect', plainBg], ['two colors', twoColor]] as const) {
    const dir = folder(t);
    writeFileSync(join(dir, 'codex.svg'), svg);
    const logo = (await readLogos(dir)).codex!;
    assert.equal(logo.dark, logo.light, `${label} must stay unchanged in dark theme`);
  }

  const dir = folder(t);
  writeFileSync(join(dir, 'codex.svg'), monoWithClip);
  const logo = (await readLogos(dir)).codex!;
  const dark = Buffer.from(logo.dark.split(',')[1]!, 'base64').toString();
  assert.match(dark, /feColorMatrix/, 'monochrome mark with clipPath rect should still turn white');
  assert.notEqual(logo.dark, logo.light);
});


test('a missing directory is created only for validated downloads; a concurrent file is never overwritten', async t => {
  const dir = join(folder(t), 'logos');
  t.mock.method(globalThis, 'fetch', async () => new Response(SQUARE));
  await readLogos(dir); await settle();
  assert.equal(readFileSync(join(dir, 'claude.svg'), 'utf8'), SQUARE);
  const race = folder(t);
  t.mock.method(globalThis, 'fetch', async () => {
    writeFileSync(join(race, 'claude.svg'), OTHER);
    return new Response(SQUARE);
  });
  await readLogos(race); await settle();
  assert.equal(readFileSync(join(race, 'claude.svg'), 'utf8'), OTHER);
});
