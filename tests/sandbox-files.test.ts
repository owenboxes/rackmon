import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, symlinkSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import childProcess, {execFileSync} from 'node:child_process';
import {SandboxFiles} from '../backend/sandbox-files.js';
import {createApprovals} from '../backend/approval-flow.js';

const base = execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
const add = (path: string) => [path, '100644', 'AP8='];
const files = () => new SandboxFiles('.', base, ['tests']);
const wire = (...rows: unknown[]) => Buffer.from(JSON.stringify([base, ...rows]));

function fake(output: Buffer = Buffer.alloc(0), code = 0, error = '') {
  const events: string[] = [];
  const inputs: Buffer[] = [];
  return {
    events, inputs,
    async create(name = 'fresh') { events.push('create'); return name; },
    async start() { events.push('start'); },
    async remove() { events.push('remove'); },
    exec(name: string, args: string[]) {
      events.push(name);
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      stdin.on('data', b => inputs.push(b));
      const child = Object.assign(new EventEmitter(), {stdin, stdout, stderr, kill() { events.push('kill'); return true; }});
      setImmediate(() => {
        stdout.end(output);
        stderr.end(error);
        if (args.includes('hang')) return;
        setImmediate(() => child.emit('close', args.includes('check') ? code : 0));
      });
      return child;
    },
  };
}

let source: SandboxFiles;
test.before(() => { source = files(); });
const read = (body: Buffer) => source.collect(fake(Buffer.concat([body, Buffer.from('\n0')])), 'work');
test('scan skips only baseline-ignored untracked files before size and count limits', async t => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  if (childProcess.spawnSync(python, ['-I', '-c', 'from hashlib import file_digest']).status !== 0) {
    return t.skip('Python 3.11 이상이 필요합니다.');
  }
  const root = mkdtempSync(join(tmpdir(), 'aw-scan-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const dir = join(root, 'main');
  mkdirSync(join(dir, '.git'), {recursive: true});
  writeFileSync(join(dir, '.git/HEAD'), 'test');
  mkdirSync(join(dir, 'out'));
  writeFileSync(join(dir, 'out/big'), Buffer.alloc(9 * 2 ** 20));
  writeFileSync(join(dir, 'out/tracked'), 'modified');
  writeFileSync(join(dir, 'build.log'), 'ignored');
  writeFileSync(join(dir, '.gitignore'), '*');
  writeFileSync(join(dir, 'keep.log'), 'new');
  const box = fake();
  const exec = box.exec;
  box.exec = (name, args) => {
    const child = exec(name, args);
    child.stdin.once('data', b => {
      const [, , , rules] = JSON.parse(b);
      assert.ok(rules?.['.gitignore'], 'missing committed ignore rules');
      const files = {'out/tracked': [], '.gitignore': []};
      const input = JSON.stringify([base, 'test', files, {'.gitignore': Buffer.from('out/\r\n*.log\r\n!keep.log\r\n').toString('base64')}]);
      const result = childProcess.spawnSync(python, [...args.slice(1, -1), dir], {cwd: root, input, timeout: 10000});
      assert.equal(result.status, 0);
      child.stdout.write(result.stdout);
    });
    return child;
  };
  const local = new SandboxFiles('.', base, ['out', '.gitignore', 'keep.log']);
  const patch = await local.collect(box, 'work');
  assert.equal(patch.skipped, 2);
  assert.deepEqual(JSON.parse(patch.toString()).slice(1).map((row: string[]) => row[0]).sort(),
    ['.gitignore', 'keep.log', 'out/tracked']);
  mkdirSync(join(dir, 'out/dep/.git'), {recursive: true});
  writeFileSync(join(dir, 'out/dep/.git/config'), 'ignored');
  assert.equal((await local.collect(box, 'work')).skipped, 3);
  mkdirSync(join(dir, 'other/.git'), {recursive: true});
  await assert.rejects(local.collect(box, 'work'), /경로/);
  rmSync(join(dir, 'other'), {recursive: true});
  if (process.platform !== 'win32') {
    symlinkSync('missing', join(dir, 'out/link'));
    execFileSync(python, ['-I', '-c', "import os; os.mkfifo('out/pipe')"], {cwd: dir});
    assert.equal((await local.collect(box, 'work')).skipped, 5);
    symlinkSync('out', join(dir, 'outside'));
    await assert.rejects(local.collect(box, 'work'), /범위|링크/);
    rmSync(join(dir, 'outside'));
    rmSync(join(dir, 'out/tracked'));
    symlinkSync('missing', join(dir, 'out/tracked'));
    await assert.rejects(local.collect(box, 'work'), /링크/);
    rmSync(join(dir, 'out/tracked'));
    writeFileSync(join(dir, 'out/tracked'), 'modified');
  }
  writeFileSync(join(dir, 'outside'), 'forbidden');
  await assert.rejects(local.collect(box, 'work'), /범위/);
});
for (const path of ['tests2/x', 'tests/../x', '/tests/x', 'C:/tests/x', 'C:tests/x', String.raw`\\host\tests\x`,
  'tests\\x', 'tests/.GiT/config', 'tests/GIT~1/config', 'tests/.git. /x', 'tests/x:stream', 'tests/x.',
  'tests/x ', 'tests/NUL.txt', 'tests/COM¹', 'tests/LPT1 .js', 'tests//x', 'tests/./x', 'tests/a\0b']) {
  test('reject path ' + JSON.stringify(path), async () => {
    await assert.rejects(read(wire(add('tests/ok'), add(path))), /경로|범위|이름/);
  });
}

for (const [name, rows] of Object.entries({
  modify: [add('README.md')], delete: [['README.md', '0', '']],
  renameFrom: [['README.md', '0', ''], add('tests/new')],
  renameTo: [['tests/worklog.test.ts', '0', ''], add('x')],
  symlink: [['tests/link', '120000', 'YQ==']], submodule: [['tests/sub', '160000', '']],
  executable: [['tests/worklog.test.ts', '100755', '']],
  collision: [add('tests/A'), add('tests/a')], existing: [add('tests/WORKLOG.test.ts')],
  directory: [add('tests/Foo/x'), add('tests/foo/y')], duplicate: [add('tests/x'), add('tests/x')],
  prefix: [add('tests/x'), add('tests/x/y')], binary: [['tests/x', '100644', '%']],
  malformed: [null], absent: [['tests/missing', '0', '']],
})) test('reject ' + name, async () => { await assert.rejects(read(wire(...rows)), /[가-힣]/); });

test('reject wrong base, invalid bytes and truncated stream', async () => {
  await assert.rejects(read(Buffer.from('["wrong"]')), /기준/);
  await assert.rejects(read(Buffer.from([255])), /형식/);
  await assert.rejects(read(wire().subarray(1)), /형식/);
});
test('stop oversized stream', async () => {
  const box = fake(Buffer.alloc(9 * 2 ** 20));
  await assert.rejects(source.collect(box, 'work'), /크기/);
  assert.ok(box.events.includes('kill'));
});

const request = {tenant: 'team', teamsRunning: 1, cpus: 1, memoryGB: 1};
test('failed checks separate bounded sanitized output tails from the error message', async () => {
  const box = fake(Buffer.from('x'.repeat(20000) + '\x1b[31mfirst\r\nend\n'), 7, '오'.repeat(10000) + '\0\rfirst\n\terr');
  await assert.rejects(source.check(box, reservation(box), request, wire(), ['check']), error => {
    const e = error as Error & {exitCode: number; stdout: string; stderr: string; timedOut: boolean};
    assert.equal(e.exitCode, 7);
    assert.equal(e.timedOut, false);
    assert.ok(e.stdout.endsWith('first\nend\n') && e.stderr.endsWith('first\nerr'));
    for (const tail of [e.stdout, e.stderr]) {
      assert.ok(Buffer.byteLength(tail) > 8100 && Buffer.byteLength(tail) <= 8192);
      assert.doesNotMatch(tail.replaceAll('\n', ''), /[\p{Cc}\p{Cf}\uFFFD]/u);
    }
    assert.doesNotMatch(e.message, /end|err/);
    return true;
  });
});
test('caller timeout kills the check and releases the sandbox', async () => {
  const box = fake();
  await assert.rejects(source.check(box, reservation(box), request, wire(), ['hang'], undefined, 10),
    {timedOut: true, exitCode: null});
  assert.deepEqual(box.events.slice(-3), ['kill', 'remove', 'release']);
});
function reservation(box: ReturnType<typeof fake>, wait = false) {
  return {
    async reserve() { return wait ? {ok: false as const, reason: '메모리 부족'} : {ok: true as const, name: 'fresh'}; },
    async markRunning() { box.events.push('running'); },
    async release() { box.events.push('release'); },
  };
}
test('check binary in a fresh sandbox and bind approval to the checked bytes', async () => {
  const patch = await read(wire(add('tests/new')));
  const box = fake();
  const result = await source.check(box, reservation(box), request, patch, ['check']);
  assert.ok(result.ok);
  assert.deepEqual(box.events, ['create', 'start', 'running', 'fresh', 'fresh', 'remove', 'release']);
  assert.ok(box.inputs[0].includes('AP8='));
  assert.equal(result.hash, createHash('sha256').update(patch).digest('hex'));
});
test('wait without creating, clean up after failure, never approve a failed check', async () => {
  const patch = await read(wire(add('tests/fail')));
  const box = fake(undefined, 1);
  assert.deepEqual(await source.check(box, reservation(box, true), request, patch, ['check']), {ok: false, reason: '메모리 부족'});
  assert.deepEqual(box.events, []);
  await assert.rejects(source.check(box, reservation(box), request, patch, ['check']), /검사/);
  assert.deepEqual(box.events.slice(-2), ['remove', 'release']);
});

const file644 = (path: string, text: string) => [path, '100644', Buffer.from(text).toString('base64')];
const drop = (path: string) => [path, '0', ''];
const worklog = 'tests/worklog.test.ts';
const lessons = 'tests/lessons.test.ts';
test('seed writes the base and the checked patch into every folder, and collect reports the changes of the agent', async t => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  if (childProcess.spawnSync(python, ['-I', '-c', 'from hashlib import file_digest']).status !== 0) {
    return t.skip('Python 3.11 이상이 필요합니다.');
  }
  const root = mkdtempSync(join(tmpdir(), 'aw-seed-'));
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 3}));
  const box = join(root, 'box').replaceAll('\\', '/');
  const local = files();
  const real = (check?: (child: {stdout: PassThrough}, input: Buffer) => void) => {
    const host = fake();
    const exec = host.exec;
    host.exec = (name, args) => {
      const child = exec(name, args);
      child.stdin.once('data', input => {
        const script = args[3].replaceAll('/tmp/aw', box);
        const folder = args[4]?.replace('/tmp/aw', box);
        const result = childProcess.spawnSync(python, ['-I', '-c', script, ...(folder ? [folder] : [])],
          {input, timeout: 120000, maxBuffer: 2 ** 26});
        assert.equal(result.status, 0, String(result.stderr));
        child.stdout.write(result.stdout);
        check?.(child, input);
      });
      return child;
    };
    return host;
  };
  await local.put(real(), 'work', ['worker1']);
  for (const agent of ['main', 'worker1']) assert.ok(existsSync(join(box, agent, worklog)));
  writeFileSync(join(box, 'main/tests/added.txt'), 'three');
  const patch = await local.collect(real(), 'work');
  assert.deepEqual(JSON.parse(patch.toString()).slice(1), [file644('tests/added.txt', 'three')]);
});

test('the diff is built from the patch and its headers satisfy the approval rules', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'aw-diffbase-'));
  t.after(() => rmSync(repo, {recursive: true, force: true, maxRetries: 3}));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args],
    {cwd: repo, encoding: 'utf8'}).trim();
  mkdirSync(join(repo, 'tests'));
  writeFileSync(join(repo, 'tests/added.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(repo, lessons), 'old\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const own = git('rev-parse', 'HEAD');
  const patch = Buffer.from(JSON.stringify([own, file644('tests/added.txt', 'one\n2\nthree\n'), file644('tests/new file.txt', 'new\n'),
    file644('tests/empty.txt', ''), add('tests/binary'), drop(lessons)]));
  const {files: changed, diff} = new SandboxFiles(repo, own, ['tests']).diff(patch);
  assert.deepEqual(changed, ['tests/added.txt', 'tests/new file.txt', 'tests/empty.txt', 'tests/binary', lessons]);
  assert.match(diff, /diff --git a\/tests\/added\.txt b\/tests\/added\.txt\n--- a\/tests\/added\.txt\n\+\+\+ b\/tests\/added\.txt\n@@[^\n]*\n one\n-two\n\+2\n three\n/);
  assert.match(diff, /new file mode 100644\n--- \/dev\/null\n\+\+\+ b\/tests\/new file\.txt\n@@[^\n]*\n\+new\n/);
  assert.match(diff, /Binary files \/dev\/null and b\/tests\/binary differ\n/);
  assert.match(diff, /deleted file mode 100644\n--- a\/tests\/lessons\.test\.ts\n\+\+\+ \/dev\/null\n@@/);
  assert.ok(!diff.includes('aw-diff'));
  // The real rules see every listed file, and notice the removed tests.
  const dir = mkdtempSync(join(tmpdir(), 'aw-approve-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const approvals = createApprovals({ask: async () => ({ok: true, value: {decision: 'approve', reason: '좋습니다.'}}),
    file: join(dir, 'approvals.jsonl'), readOrg: async () => ({org: {version: 1 as const, tenants: [{id: 'tenant:t', name: 't',
      topCoordinator: {id: 'role:top', kind: 'top' as const, agent: 'claude' as const}, teams: [{id: 'team:t', name: 't', owns: ['tests'],
        coordinator: {id: 'role:lead', kind: 'team-coordinator' as const, agent: 'claude' as const}, members: []}]}]}})});
  const decision = await approvals.decide({goal: '시험', task: {id: 'task:t', team: 'team:t', risk: 'low', owns: ['tests']},
    hash: 'a', diff, files: changed, checks: {ok: true}, authors: ['role:lead'], reversible: true});
  assert.ok(!decision.reason.includes('일치하지'), decision.reason);
  assert.match(readFileSync(join(dir, 'approvals.jsonl'), 'utf8'), /deleteTests/);
});

test('ownership reads a composed and a decomposed Korean name as one, and hands the path on as written', async () => {
  const composed = '한글'.normalize('NFC'), decomposed = composed.normalize('NFD');
  assert.notEqual(composed, decomposed);
  for (const [owned, written] of [[composed, decomposed], [decomposed, composed]]) {
    const scoped = new SandboxFiles('.', base, ['Tests/' + owned]), path = 'tests/' + written + '/[id].tsx';
    const bytes = await scoped.collect(fake(Buffer.concat([wire(add(path)), Buffer.from('\n0')])), 'work');
    assert.equal((scoped as any).parse(bytes)[0][0], path);
    await assert.rejects(scoped.collect(fake(Buffer.concat([wire(add('tests/' + written + '-other/a')), Buffer.from('\n0')])), 'work'), /담당 범위/);
  }
});
