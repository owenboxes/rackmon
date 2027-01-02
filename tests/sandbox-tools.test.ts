import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync, unlinkSync} from 'node:fs';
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
  let during=async(_image:string)=>{};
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
      await during(image);
      return fn(image);
    },
    execRoot: exec, exec,
  };
  const tools = new SandboxTools(dir, box);
  return {dir, tools, images, installs, commands, data, hash, stop(value: boolean) { fail = value; },during(fn:(image:string)=>Promise<void>){during=fn;}};
}
test('B090 uncached preparation broadcasts stages to all waiters and cached preparation is silent',async t=>{
  const f=fixture(t),first:(number|null)[]=[],second:(number|null)[]=[];let entered!:()=>void,release!:()=>void;
  const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);f.during(async image=>{if(image==='claude'){entered();await gate;}});
  const off=(f.tools as any).onPrepare((stage:number|null)=>first.push(stage));
  const done=f.tools.prepare(f.dir);await ready;const offSecond=(f.tools as any).onPrepare((stage:number|null)=>second.push(stage));
  try{assert.deepEqual(first,[1,2]);assert.deepEqual(second,[2]);}finally{release();await done;off();offSecond();}
  assert.deepEqual(first,[1,2,3,null]);assert.deepEqual(second,[2,3,null]);
  const cached:(number|null)[]=[];const offCached=(f.tools as any).onPrepare((stage:number|null)=>cached.push(stage));await f.tools.prepare(f.dir);offCached();assert.deepEqual(cached,[]);
});
test('B090 a failed build clears its preparation stage',async t=>{
  const f=fixture(t),stages:(number|null)[]=[];f.stop(true);const off=(f.tools as any).onPrepare((stage:number|null)=>stages.push(stage));
  await assert.rejects(f.tools.prepare(f.dir));off();assert.deepEqual(stages,[1,null]);
});

for(const failed of [false,true])test(`B092 a late subscriber has no preparation stage after ${failed?'failure':'completion'}`,async t=>{
  const f=fixture(t),stages:(number|null)[]=[];f.stop(failed);
  if(failed)await assert.rejects(f.tools.prepare(f.dir));else await f.tools.prepare(f.dir);
  const off=f.tools.onPrepare(stage=>stages.push(stage));off();assert.deepEqual(stages,[]);
});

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

// ---- Refreshing the CLIs of the bundle, with sandboxes that only exist in this file
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const team = (letter: string) => 'aw-' + letter.repeat(32);

function images(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-refresh-'));
  t.after(() => rmSync(dir, {force: true, recursive: true, maxRetries: 5}));
  writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(dir, 'package-lock.json'), '{}');
  const cache = join(dir, 'cache');
  const world = {versions: {claude: '1.0.0', codex: '1.0.0'}, reports: {} as Record<string, string>, fault: '',
    sandboxes: [] as string[], listFails: false};
  const prepared: [string, boolean][] = [], installed = new Map<string, Map<string, Buffer>>();
  const bytes = (file: string) => Buffer.from(file + ' ' + world.versions[file.startsWith('codex') ? 'codex' : 'claude']);
  function exec(name: string, args: string[]) {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {stdin, stdout, stderr, kill: () => true});
    const chunks: Buffer[] = [];
    stdin.on('data', c => chunks.push(c)).on('end', () => {
      let out: Buffer | string = '', code = 0;
      const script = args[2] ?? '';
      if (args[0] === 'cat') {
        const file = args[1]!.slice('/tmp/'.length);
        out = file === 'tools.tar.gz' ? Buffer.from('node') : world.fault === 'copy' ? Buffer.from('other') : bytes(file);
      } else if (script.includes('tar czf')) out = sha(Buffer.from('node')) + '  /tmp/tools.tar.gz\n10.0.0\n';
      else if (script.includes('command -v')) {
        const file = /ln -s "\$source" \/tmp\/(\S+)/.exec(script)![1]!;
        out = sha(bytes(file)) + '  x\n' + (world.fault === 'version' ? 'none' : world.versions[file.startsWith('codex') ? 'codex' : 'claude']) + '\n';
      } else if (args[3] === 'install' && args[4]!.startsWith('/') === false && args[5]) {
        (installed.get(name) ?? installed.set(name, new Map()).get(name)!).set(args[4]!, Buffer.concat(chunks));
      } else if (args[0]!.startsWith('/opt/aw-cli/')) {
        const file = args[0]!.slice('/opt/aw-cli/'.length), content = installed.get(name)!.get(file)!.toString();
        out = file + ' ' + (world.reports[file] ?? content.split(' ')[1]) + '\n';
        if (world.fault === 'run') code = 1;
      }
      stdout.end(out);
      stderr.end();
      setImmediate(() => child.emit('close', code));
    });
    return child;
  }
  let builds = 0;
  const box = {
    async prepare<T>(image: 'shell' | 'codex' | 'claude', fn: (name: string) => Promise<T>, _admission?: unknown, pull = false) {
      prepared.push([image, pull]);
      if (world.fault === 'pull' && pull) throw Error('샌드박스 작업에 실패했습니다.');
      return fn(image === 'shell' ? 'shell' + ++builds : image);
    },
    execRoot: exec, exec,
    async list() {if (world.listFails) throw Error('no'); return world.sandboxes;},
  };
  const tools = new SandboxTools(cache, box);
  /** What a team of this name got for claude and codex. */
  const got = async (letter: string, resumed = false) => {
    installed.delete(team(letter));
    if (!world.sandboxes.includes(team(letter))) world.sandboxes.push(team(letter));
    await tools.install(team(letter), resumed);
    const files = installed.get(team(letter))!;
    return [files.get('claude')!.toString(), files.get('codex')!.toString()];
  };
  const sets = () => readdirSync(cache).filter(entry => entry.startsWith('cli-') && entry !== 'cli.json').sort();
  const pointer = () => existsSync(join(cache, 'cli.json')) ? JSON.parse(readFileSync(join(cache, 'cli.json'), 'utf8')) : null;
  const release = (claude: string, codex: string) => {world.versions = {claude, codex};};
  return {dir, cache, world, prepared, tools, got, sets, pointer, release};
}

test('nothing is refreshed or reported before a bundle was ever built', async t => {
  const f = images(t);
  assert.equal(await f.tools.versions(), null);
  assert.equal(await f.tools.refresh(), 'none');
  assert.deepEqual(f.prepared, []);
});

test('a newer image becomes a set beside the bundle, checked in a container, and an already prepared team runner gets it', async t => {
  const f = images(t);
  const bundle = await f.tools.prepare(f.dir);
  assert.deepEqual(await f.got('a'), ['claude 1.0.0', 'codex 1.0.0']);
  assert.deepEqual(await f.tools.versions(), {claude: '1.0.0', codex: '1.0.0'});
  f.release('2.0.0', '1.0.0');
  f.prepared.length = 0;
  assert.equal(await f.tools.refresh(), 'switched');
  assert.deepEqual(f.prepared, [['claude', true], ['codex', true], ['shell', false]]);
  assert.deepEqual(await f.tools.versions(), {claude: '2.0.0', codex: '1.0.0'});
  assert.equal(readFileSync(join(bundle, 'claude'), 'utf8'), 'claude 1.0.0');
  assert.deepEqual(await f.got('b'), ['claude 2.0.0', 'codex 1.0.0']);
  // The running or resumed team keeps what it started with; one from before pins existed keeps the bundle.
  assert.deepEqual(await f.got('a', true), ['claude 1.0.0', 'codex 1.0.0']);
  assert.deepEqual(await f.got('c', true), ['claude 1.0.0', 'codex 1.0.0']);
  // Another instance, as after a restart, reads the same records.
  const again = new SandboxTools(f.cache, (f.tools as any).box);
  await again.prepare(f.dir);
  assert.deepEqual(await again.versions(), {claude: '2.0.0', codex: '1.0.0'});
});

for (const fault of ['pull', 'version', 'copy', 'run', 'reports']) {
  test('a failed refresh (' + fault + ') keeps the current CLIs', async t => {
    const f = images(t);
    await f.tools.prepare(f.dir);
    f.release('2.0.0', '2.0.0');
    if (fault === 'reports') f.world.reports = {codex: '1.9.0'}; else f.world.fault = fault;
    await assert.rejects(f.tools.refresh());
    assert.deepEqual([f.pointer(), f.sets(), await f.tools.versions()], [null, [], {claude: '1.0.0', codex: '1.0.0'}]);
    assert.deepEqual(readdirSync(f.cache).filter(entry => entry.startsWith('.building-')), []);
    f.world.fault = '';
    f.world.versions = {claude: '1.0.0', codex: '1.0.0'};
    assert.deepEqual(await f.got('a'), ['claude 1.0.0', 'codex 1.0.0']);
  });
}

test('an image that is not newer switches nothing and starts no check container', async t => {
  const f = images(t);
  await f.tools.prepare(f.dir);
  f.prepared.length = 0;
  assert.equal(await f.tools.refresh(), 'same');
  assert.deepEqual(f.prepared, [['claude', true], ['codex', true]]);
  f.release('0.9.0', '2.0.0');
  assert.equal(await f.tools.refresh(), 'same', 'never older than what is in use');
  assert.equal(f.pointer(), null);
});

test('one previous set is kept, and every set a sandbox that still exists was given', async t => {
  const f = images(t);
  await f.tools.prepare(f.dir);
  f.release('2.0.0', '2.0.0');
  await f.tools.refresh();
  await f.got('a');
  const second = f.pointer().current;
  for (const version of ['3.0.0', '4.0.0']) {f.release(version, version); await f.tools.refresh();}
  await f.got('b');
  assert.equal(f.sets().length, 3, 'current, previous and the pinned one');
  assert.ok(f.sets().includes(second));
  assert.deepEqual(await f.got('a', true), ['claude 2.0.0', 'codex 2.0.0']);

  f.world.sandboxes = [team('b')];
  f.world.listFails = true;
  f.release('5.0.0', '5.0.0');
  await f.tools.refresh();
  assert.equal(f.sets().length, 4, 'nothing is deleted when the sandboxes cannot be listed');
  f.world.listFails = false;
  f.release('6.0.0', '6.0.0');
  await f.tools.refresh();
  assert.deepEqual(f.sets().length, 3, 'current, previous and the one of the team that is left');
});

test('a changed file of a refreshed set fails closed instead of falling back', async t => {
  const f = images(t);
  await f.tools.prepare(f.dir);
  f.release('2.0.0', '2.0.0');
  await f.tools.refresh();
  writeFileSync(join(f.cache, f.pointer().current, 'codex'), 'tampered');
  await assert.rejects(f.got('a'), /해시/);
});
