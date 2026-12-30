import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readOrg, saveOrg} from '../backend/org-store.js';

const script = resolve('scripts/org.mjs');
const example = () => JSON.parse(readFileSync('config/org.example.json', 'utf8').replace(/^\uFEFF/, ''));
const setup = (t: test.TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'org-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'org.json');
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args, '--org', file], {encoding: 'utf8'});
  return {dir, file, run};
};

// Run the same public API in a separate process, with no production crash hook.
const [, , mode, target, revision, name] = process.argv;
if (mode === 'save' || mode === 'crash') {
  const org = example();
  org.tenants[0].name = name;
  if (mode === 'crash') fs.rename = async () => process.exit(42);
  await saveOrg(target, org, revision).catch(error => {
    process.exitCode = /충돌/.test(error.message) ? 2 : 1;
  });
} else {
  const child = (...args: string[]) => new Promise<number | null>((resolve, reject) => {
    spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), ...args], {stdio: 'ignore'})
      .on('error', reject).on('close', resolve);
  });

  test('missing file, BOM and CRLF, byte revision and rejected writes', async t => {
    const {file, dir} = setup(t);
    assert.deepEqual(await readOrg(file), {org: null, revision: null});
    const org = example();
    const bytes = Buffer.from('\uFEFF' + JSON.stringify(org, null, 2).replace(/\n/g, '\r\n'));
    writeFileSync(file, bytes);
    const revision = createHash('sha256').update(bytes).digest('hex');
    assert.deepEqual(await readOrg(file), {org, revision});
    await assert.rejects(saveOrg(file, {...org, version: 0}, revision), /version/);
    const disguised = Object.create(org);
    await assert.rejects(saveOrg(file, disguised, revision), /version/);
    await assert.rejects(saveOrg(file, org, null), /충돌/);
    assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(readdirSync(dir), ['org.json']);
  });

  test('two processes with one revision have one winner', async t => {
    const {file, dir} = setup(t);
    await saveOrg(file, example(), null);
    const {revision} = await readOrg(file);
    const codes = await Promise.all(['하나', '둘'].map(n => child('save', file, revision!, n)));
    assert.equal((await readOrg(file)).org?.tenants[0].name, ['하나', '둘'][codes.indexOf(0)]);
    assert.deepEqual(codes.sort(), [0, 2]);
    assert.deepEqual(readdirSync(dir), ['org.json']);
  });

  test('exit before rename preserves bytes and abandoned lock times out', {timeout: 15000}, async t => {
    const {file} = setup(t);
    await saveOrg(file, example(), null);
    const bytes = readFileSync(file);
    const {revision} = await readOrg(file);
    assert.equal(await child('crash', file, revision!, '중단'), 42);
    const lock = readFileSync(file + '.lock');
    await assert.rejects(saveOrg(file, example(), revision), /잠금/);
    assert.deepEqual(readFileSync(file + '.lock'), lock);
    assert.deepEqual(readFileSync(file), bytes);
  });

  test('check through a linked repository reports missing input', t => {
    const {dir} = setup(t);
    const link = join(dir, 'repo');
    symlinkSync(resolve('.'), link, process.platform === 'win32' ? 'junction' : 'dir');
    const result = spawnSync(process.execPath, [join(link, 'scripts/org.mjs'), 'check', 'missing.json'],
      {cwd: dir, encoding: 'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /설정 파일이 없습니다/);
  });

  test('lock retries transient EPERM and reports persistent permission failure', {timeout: 15000}, async t => {
    const {file, dir} = setup(t);
    const denied = async () => { throw Object.assign(new Error(), {code: 'EPERM'}); };
    const open = t.mock.method(fs, 'open');
    open.mock.mockImplementationOnce(denied);
    await saveOrg(file, example(), null);
    const before = readFileSync(file);
    open.mock.mockImplementation(denied);
    await assert.rejects(saveOrg(file, example(), null), /권한/);
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(readdirSync(dir), ['org.json']);
  });

  test('show omits the overrun note for released and undecided limits', t => {
    const {file, run} = setup(t);
    const org = example();
    delete org.tenants[0].teams[0].limits.tokensPerTask;
    writeFileSync(file, JSON.stringify(org));
    const result = run('show');
    assert.equal(result.status, 0);
    assert.match(result.stdout, /tokensPerTask 미정/);
    assert.match(result.stdout, /usdPerTask 해제/);
    assert.doesNotMatch(result.stdout, /약간 넘을 수 있는 한도/);
  });

  test('tenant without teams still shows the tenant limit', t => {
    const {file, run} = setup(t);
    const org = example();
    org.tenants[0].teams = [];
    delete org.tenants[0].limits.teamsRunning;
    writeFileSync(file, JSON.stringify(org));
    const result = run('show');
    assert.equal(result.status, 0);
    assert.match(result.stdout, /teamsRunning 기본값 2.*여유 메모리가 부족하면 더 적게 실행/);
    assert.doesNotMatch(result.stdout, /team:web/);
  });

  test('check and apply report all locations and hide malformed JSON', t => {
    const {dir, file, run} = setup(t);
    const input = join(dir, 'input.json');
    writeFileSync(file, JSON.stringify(example()));
    const before = readFileSync(file);
    writeFileSync(input, '{"version":0,"tenants":false}');
    for (const cmd of ['check', 'apply']) {
      const result = run(cmd, input);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /version/);
      assert.match(result.stderr, /tenants/);
    }
    writeFileSync(input, '{"hidden-marker": hidden-marker}');
    const result = run('apply', input);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /JSON/);
    assert.doesNotMatch(result.stdout + result.stderr, /hidden-marker/);
    assert.deepEqual(readFileSync(file), before);
  });

  test('plain Node apply warns and show distinguishes all limit states and switches', t => {
    const {dir, run} = setup(t);
    const input = join(dir, 'input.json');
    const org = example();
    org.tenants[0].accountSwitch.codex = true;
    delete org.tenants[0].teams[0].limits.rework;
    delete org.tenants[0].teams[0].limits.agents;
    writeFileSync(input, '\uFEFF' + JSON.stringify(org) + '\r\n');
    const result = run('apply', input);
    assert.equal(result.status, 0);
    assert.match(result.stderr, /약관/);
    assert.equal(run('check').status, 0);
    const shown = run('show');
    assert.equal(shown.status, 0);
    for (const pattern of [/tenant:demo/, /team:web/, /role:web-dev/, /role:web-lead/, /role:demo-top/,
      /teamsRunning.*설정 2.*여유 메모리가 부족하면 더 적게 실행/, /agents.*기본값 4/, /usdPerTask.*해제/, /rework.*기본값 2/,
      /약간 넘을 수 있는 한도/, /codex 켜짐/, /claude 꺼짐/]) assert.match(shown.stdout, pattern);
  });
}
