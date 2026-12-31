import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {SandboxTools} from '../backend/sandbox-tools.js';

function fixture(t: test.TestContext, missing?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-tools-'));
  t.after(() => rmSync(dir, {force: true, recursive: true}));
  writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(dir, 'package-lock.json'), '{}\r\n');
  const images: string[] = [];
  const installs: Buffer[] = [];
  const commands: string[][] = [];
  const data = Buffer.from([0, 255, 13, 10]);
  const hash = createHash('sha256').update(data).digest('hex');
  let fail = false;
  function exec(name: string, args: string[]) {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {stdin, stdout, stderr, kill: () => true});
    const chunks: Buffer[] = [];
    stdin.on('data', c => chunks.push(c)).on('end', () => {
      if (name === 'work') {installs.push(Buffer.concat(chunks)); commands.push(args);}
      stdout.end(name === 'work' ? '' : args[0] === 'cat' ? data : hash + '  binary\r\n1.2.3\r\n');
      stderr.end();
      setImmediate(() => child.emit('close', fail || (missing && args.some(a => a.includes(missing))) ? 1 : 0));
    });
    return child;
  }
  const box = {
    async prepare<T>(image: 'shell' | 'codex' | 'claude', fn: (name: string) => Promise<T>) {
      images.push(image);
      return fn(image);
    },
    execRoot: exec, exec,
  };
  const tools = new SandboxTools(dir, box);
  return {dir, tools, images, installs, commands, data, hash, stop(value: boolean) { fail = value; }};
}

test('only fresh images supply binaries, same lock reuses validated cache', async t => {
  const {dir, tools, images, installs, data, hash} = fixture(t);
  await tools.prepare(dir);
  await tools.prepare(dir);
  assert.deepEqual(images, ['shell', 'claude', 'codex']);
  assert.deepEqual(await tools.check(), data);
  assert.deepEqual(await tools.install('work'), {
    claude: hash, codex: hash, 'codex-exec-server': hash, 'codex-code-mode-host': hash,
  });
  assert.deepEqual(installs, [data, data, data, data, data]);
  writeFileSync(join(dir, 'package-lock.json'), '{"version":1}');
  await tools.prepare(dir);
  assert.equal(images.length, 6);
});

test('a changed executable list leaves the old lock-based cache untouched', async t => {
  const {dir, tools, images} = fixture(t);
  const lock = createHash('sha256').update(readFileSync(join(dir, 'package-lock.json'))).digest('hex');
  const old = join(dir, '22.16.0-' + lock);
  mkdirSync(old);
  writeFileSync(join(old, 'manifest.json'), '{}');
  assert.notEqual(await tools.prepare(dir), old);
  assert.equal(readFileSync(join(old, 'manifest.json'), 'utf8'), '{}');
  assert.deepEqual(images, ['shell', 'claude', 'codex']);
});

for (const helper of ['codex-exec-server', 'codex-code-mode-host']) {
  test('preparation refuses a missing ' + helper, async t => {
    const {dir, tools} = fixture(t, helper);
    await assert.rejects(tools.prepare(dir));
    await assert.rejects(tools.check());
  });
}

test('interruption and concurrent publishers never expose partial tools', async t => {
  const {dir, tools, data, stop} = fixture(t);
  stop(true);
  await assert.rejects(tools.prepare(dir));
  await assert.rejects(tools.check());
  stop(false);
  await Promise.all([tools.prepare(dir), tools.prepare(dir)]);
  assert.deepEqual(await tools.check(), data);
});

test('changed archive and CLI fail closed before use', async t => {
  const {dir, tools, installs} = fixture(t);
  const cache = await tools.prepare(dir);
  for (const file of ['tools.tar.gz', 'claude', 'codex', 'codex-exec-server', 'codex-code-mode-host']) {
    const path = join(cache, file);
    const original = readFileSync(path);
    writeFileSync(path, 'tampered');
    await assert.rejects(file === 'tools.tar.gz' ? tools.check() : tools.install('work'), /해시/);
    writeFileSync(path, original);
  }
  assert.equal(installs.length, 0);
  unlinkSync(join(cache, 'codex'));
  await assert.rejects(tools.install('work'), /^Error: Linux 도구/);
  await assert.rejects(tools.prepare(dir), /^Error: Linux 도구/);
  await assert.rejects(tools.check(), /먼저/);
});

test('node and the packages of the checked archive go in read-only and on the PATH', async t => {
  const {dir, tools, commands, hash} = fixture(t);
  await tools.prepare(dir);
  await tools.install('work');
  // The last root script unpacks the archive whose hash the manifest recorded.
  const [shell, flag, script, , expected] = commands.at(-1)!;
  assert.deepEqual([shell, flag, expected], ['/bin/sh', '-c', hash]);
  assert.match(script, /sha256sum -c/);
  assert.match(script, /tar -xzf "\$tmp" -C \/opt\/aw-node --no-same-owner/);
  assert.match(script, /chmod -R u=rwX,go=rX \/opt\/aw-node/);
  assert.match(script, /ln -sfnT \/opt\/aw-node\/node_modules \/tmp\/node_modules/);
  assert.match(script, /\/usr\/bin\//);
  // /usr/local belongs to the agent user, so nothing is put there; /tmp/aw is made later with the work folders.
  assert.doesNotMatch(script, /\/usr\/local|\/tmp\/aw\b/);
});
