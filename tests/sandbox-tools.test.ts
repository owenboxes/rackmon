import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync, readFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {SandboxTools} from '../backend/sandbox-tools.js';

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-tools-'));
  t.after(() => rmSync(dir, {force: true, recursive: true}));
  writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(dir, 'package-lock.json'), '{}\r\n');
  const images: string[] = [];
  const installs: Buffer[] = [];
  const data = Buffer.from([0, 255, 13, 10]);
  const hash = createHash('sha256').update(data).digest('hex');
  let fail = false;
  function exec(name: string, args: string[]) {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {stdin, stdout, stderr, kill: () => true});
    const chunks: Buffer[] = [];
    stdin.on('data', c => chunks.push(c)).on('end', () => {
      if (name === 'work') installs.push(Buffer.concat(chunks));
      stdout.end(name === 'work' ? '' : args[0] === 'cat' ? data : hash + '  binary\r\n1.2.3\r\n');
      stderr.end();
      setImmediate(() => child.emit('close', fail ? 1 : 0));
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
  return {dir, tools, images, installs, data, hash, stop(value: boolean) { fail = value; }};
}

test('only fresh images supply binaries, same lock reuses validated cache', async t => {
  const {dir, tools, images, installs, data, hash} = fixture(t);
  await tools.prepare(dir);
  await tools.prepare(dir);
  assert.deepEqual(images, ['shell', 'claude', 'codex']);
  assert.deepEqual(await tools.check(), data);
  assert.deepEqual(await tools.install('work'), {claude: hash, codex: hash, 'codex-exec-server': hash});
  assert.deepEqual(installs, [data, data, data]);
  writeFileSync(join(dir, 'package-lock.json'), '{"version":1}');
  await tools.prepare(dir);
  assert.equal(images.length, 6);
});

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
  for (const file of ['tools.tar.gz', 'claude', 'codex', 'codex-exec-server']) {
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
