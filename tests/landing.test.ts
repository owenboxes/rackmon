import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {Landing, type Row} from '../backend/landing.js';

// 시험은 개발자의 git 설정을 읽지 않는다.
function sandbox(t: TestContext, {autocrlf = 'false', identity = true} = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aw-land-')));
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 5}));
  const repo = join(root, 'my repo'), data = join(root, 'data'), config = join(root, 'gitconfig');
  writeFileSync(config, (identity ? '[user]\n\tname = 시험자\n\temail = tester@example.invalid\n' : '') +
    `[core]\n\tautocrlf = ${autocrlf}\n[init]\n\tdefaultBranch = main\n`);
  const env: NodeJS.ProcessEnv = {...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|EMAIL$)/i.test(key))),
    HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, 'xdg'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config};
  const git = (args: string[], cwd = repo) => execFileSync('git', args, {cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const put = (path: string, body: string | Buffer, base = repo) => {
    mkdirSync(dirname(join(base, path)), {recursive: true});
    writeFileSync(join(base, path), body);
  };
  const get = (path: string, base = repo) => readFileSync(join(base, path), 'utf8');
  const commit = (message = 'c') => {git(['add', '-A']); git(['commit', '-qm', message]); return git(['rev-parse', 'HEAD']);};
  mkdirSync(repo);
  git(['init', '-q']);
  if (!identity) {git(['config', 'user.name', 'x']); git(['config', 'user.email', 'x@example.invalid']);}
  put('a.txt', 'one\ntwo\nthree\n');
  put('b.txt', 'b\n');
  put('.gitignore', '.env\nignored/\n');
  const first = commit('first');
  if (!identity) {git(['config', '--unset', 'user.name']); git(['config', '--unset', 'user.email']);}
  const landing = (options: {waitMs?: number; repo?: string; project?: string} = {}) =>
    new Landing({repo, dir: data, project: 'p1', env, ...options});
  // 사용자의 폴더에서 바뀌면 안 되는 것 전부.
  const snapshot = () => JSON.stringify({head: git(['rev-parse', 'HEAD']), branch: git(['branch', '--show-current']),
    status: git(['status', '--porcelain', '--untracked-files=all', '--ignored']), staged: git(['diff', '--cached']),
    stash: git(['stash', 'list']), config: get('.git/config'),
    files: readdirSync(repo, {recursive: true, encoding: 'utf8'}).filter(path => !path.startsWith('.git' + (process.platform === 'win32' ? '\\' : '/')) && path !== '.git')
      .sort().map(path => {try {return [path, readFileSync(join(repo, path), 'base64')];} catch {return [path];}})});
  return {root, repo, data, env, git, put, get, commit, first, landing, snapshot};
}

// 폴더를 열고 고친 뒤 줄기까지 합친다.
async function task(landing: Landing, work: string, name: string, edit: (folder: string) => void) {
  await landing.open(work);
  const {path} = await landing.folder(work, name);
  edit(path);
  await landing.collect(work, name);
  assert.equal((await landing.mergeTask(work, name)).status, 'merged');
  return path;
}
const write = (path: string, body: string | Buffer) => (folder: string) => {
  mkdirSync(dirname(join(folder, path)), {recursive: true});
  writeFileSync(join(folder, path), body);
};
const pass = async () => ({ok: true});

for (const autocrlf of ['false', 'true']) test(`바뀐 것을 모두 모아 합치고 파일 내용을 지킨다 (autocrlf=${autocrlf})`, async t => {
  const s = sandbox(t, {autocrlf});
  const binary = Buffer.from([0, 1, 13, 10, 255, 0, 10]);
  s.put('win.txt', 'x\r\ny\r\n');
  s.git(['-c', 'core.autocrlf=false', 'add', 'win.txt']);
  s.put('run.sh', '#!/bin/sh\n');
  // Where git reads the mode from the disk (not on Windows), a file committed as a program must be one, or it counts as changed.
  chmodSync(join(s.repo, 'run.sh'), 0o755);
  s.git(['add', 'run.sh']);
  s.git(['update-index', '--chmod=+x', 'run.sh']);
  s.git(['commit', '-qm', 'base']);
  const before = s.get('.git/config');
  const landing = s.landing();
  const opened = await landing.open('w1');
  assert.equal(opened.branch, 'main');
  const folder = await landing.folder('w1', 't1');
  assert.ok(!folder.path.startsWith(s.repo));
  assert.equal(s.git(['status', '--porcelain'], folder.path), '');
  assert.equal(readFileSync(join(folder.path, 'win.txt'), 'utf8'), 'x\r\ny\r\n');
  // 스스로 커밋, HEAD 이동, 저장만 한 파일이 섞인 상태.
  s.put('committed.txt', 'c\n', folder.path);
  s.git(['add', '-A'], folder.path);
  s.git(['commit', '-qm', 'agent'], folder.path);
  s.git(['checkout', '-q', '-b', 'agent-branch'], folder.path);
  s.put('한글 폴더/새 파일.txt', '안녕\n', folder.path);
  s.put('data.bin', binary, folder.path);
  s.put('win.txt', 'x\r\ny\r\nz\r\n', folder.path);
  s.put('run.sh', '#!/bin/sh\necho\n', folder.path);
  s.put('ignored/cache', 'no', folder.path);
  unlinkSync(join(folder.path, 'b.txt'));
  const collected = await landing.collect('w1', 't1');
  assert.deepEqual(collected.files.sort(), ['b.txt', 'committed.txt', 'data.bin', 'run.sh', 'win.txt', '한글 폴더/새 파일.txt'].sort());
  assert.equal(s.git(['log', '-1', '--format=%an <%ae>', collected.commit!]), '시험자 <tester@example.invalid>');
  assert.equal((await landing.mergeTask('w1', 't1')).status, 'merged');
  let checked = '';
  const result = await landing.land('w1', async path => {
    checked = s.git(['rev-parse', 'HEAD'], path);
    assert.equal(s.get('committed.txt', path).trim(), 'c');
    return {ok: true};
  });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.status === 'passed' && result.commit, checked);
  assert.equal(s.git(['rev-parse', 'main']), checked);
  assert.equal(s.git(['status', '--porcelain']), '');
  assert.ok(readFileSync(join(s.repo, 'data.bin')).equals(binary));
  assert.equal(s.get('win.txt'), 'x\r\ny\r\nz\r\n');
  assert.equal(s.git(['show', 'main:win.txt']), 'x\r\ny\r\nz');
  assert.match(s.git(['ls-tree', 'main', 'run.sh']), /^100755/);
  assert.equal(s.get('한글 폴더/새 파일.txt').replace('\r\n', '\n'), '안녕\n');
  assert.equal(existsSync(join(s.repo, 'b.txt')), false);
  assert.equal(s.get('.git/config'), before);
  assert.equal(s.git(['stash', 'list']), '');
  assert.equal(result.settingsChanged, undefined);
});

test('저장하지 않은 다른 파일은 두고, 같은 파일이면 결과를 보관한다', async t => {
  const s = sandbox(t);
  s.git(['config', 'merge.autoStash', 'true']);
  const landing = s.landing();
  await task(landing, 'w1', 't1', write('a.txt', 'agent\n'));
  s.put('a.txt', 'mine\n');
  s.put('b.txt', 'staged\n');
  s.git(['add', 'b.txt']);
  s.put('note.txt', 'untracked');
  const before = s.snapshot();
  let checks = 0;
  const check = async () => {checks++; return {ok: true};};
  const blocked = await landing.land('w1', check);
  assert.equal(blocked.status, 'folder-blocked');
  assert.deepEqual(blocked.status === 'folder-blocked' && [blocked.files, blocked.check], [['a.txt'], 'passed']);
  assert.equal(s.snapshot(), before);
  assert.equal((await s.landing().status('w1')).waiting, blocked.status === 'folder-blocked' && blocked.commit);
  s.git(['checkout', '-q', '--', 'a.txt']);
  const result = await s.landing().land('w1', check);
  assert.equal(result.status, 'passed');
  assert.equal(checks, 1);
  assert.equal(s.get('a.txt'), 'agent\n');
  assert.equal(s.get('b.txt'), 'staged\n');
  assert.equal(s.get('note.txt'), 'untracked');
  assert.match(s.git(['diff', '--cached', '--name-only']), /^b\.txt$/);
  assert.equal(s.git(['stash', 'list']), '');
});

test('무시된 파일을 덮어쓰지 않고, 검사 없이 막힌 결과는 통과로 바뀌지 않는다', async t => {
  const s = sandbox(t);
  const landing = s.landing();
  await task(landing, 'w1', 't1', folder => {
    write('.gitignore', 'ignored/\n')(folder);
    write('.env', 'agent\n')(folder);
    write('sub/new.txt', 'n\n')(folder);
  });
  s.put('.env', 'SECRET\n');
  const before = s.snapshot();
  const blocked = await landing.land('w1');
  assert.equal(blocked.status, 'folder-blocked');
  assert.deepEqual(blocked.status === 'folder-blocked' && [blocked.files, blocked.check], [['.env'], 'unchecked']);
  assert.equal(s.snapshot(), before);
  unlinkSync(join(s.repo, '.env'));
  assert.equal((await landing.land('w1')).status, 'unchecked');
});

test('폴더가 파일로 바뀌는 변경도 합친다', async t => {
  const s = sandbox(t);
  s.put('d/x.txt', 'x\n');
  s.commit();
  const landing = s.landing();
  await task(landing, 'w1', 't1', folder => {
    rmSync(join(folder, 'd'), {recursive: true});
    writeFileSync(join(folder, 'd'), 'file\n');
  });
  assert.equal((await landing.land('w1')).status, 'unchecked');
  assert.equal(s.get('d'), 'file\n');
});

test('충돌, 검사 실패, 검사 없음을 구분하고 최신 상태에서 한 번 고친다', async t => {
  const s = sandbox(t);
  const landing = s.landing();
  await task(landing, 'w1', 't1', write('a.txt', 'agent\ntwo\nthree\n'));
  s.put('a.txt', 'user\ntwo\nthree\n');
  s.commit('user');
  const before = s.snapshot();
  assert.deepEqual(await landing.land('w1', pass), {status: 'conflict', files: ['a.txt']});
  assert.equal(s.snapshot(), before);
  const fix = await landing.folder('w1', 't2', {latest: true});
  assert.deepEqual(fix.conflicts, ['a.txt']);
  assert.match(s.get('a.txt', fix.path), /^<{7} /m);
  await assert.rejects(landing.collect('w1', 't2'), /충돌 표시/);
  s.put('a.txt', 'both\ntwo\nthree\n', fix.path);
  await landing.collect('w1', 't2');
  assert.equal((await landing.mergeTask('w1', 't2')).status, 'merged');
  const failed = await landing.land('w1', async () => ({ok: false, reason: '시험 1개 실패'}));
  assert.deepEqual(failed.status === 'check-failed' && failed.reason, '시험 1개 실패');
  const thrown = await landing.land('w1', async () => {throw new Error('boom');});
  assert.equal(thrown.status, 'check-failed');
  assert.equal(s.snapshot(), before);
  assert.equal((await landing.land('w1')).status, 'unchecked');
  assert.equal(s.get('a.txt'), 'both\ntwo\nthree\n');
  assert.equal(readdirSync(join(s.data, 'p1', 'w')).length, 2);
});

test('두 과제의 충돌은 줄기에 합치지 않고, 글이 아닌 충돌은 자동으로 고치지 않는다', async t => {
  const s = sandbox(t);
  s.put('bin', Buffer.from([0, 1]));
  s.commit();
  const landing = s.landing();
  await landing.open('w1');
  const one = await landing.folder('w1', 't1'), two = await landing.folder('w1', 't2');
  s.put('bin', Buffer.from([0, 2]), one.path);
  s.put('bin', Buffer.from([0, 3]), two.path);
  await landing.collect('w1', 't1');
  await landing.collect('w1', 't2');
  assert.equal((await landing.mergeTask('w1', 't1')).status, 'merged');
  assert.deepEqual(await landing.mergeTask('w1', 't2'), {status: 'conflict', files: ['bin']});
  s.put('bin', Buffer.from([0, 4]));
  s.commit('user');
  await assert.rejects(landing.folder('w1', 't3', {latest: true}), /자동으로 고칠 수 없는/);
  await assert.rejects(landing.folder('w1', 'T1'), /대소문자/);
});

test('작업 중 브랜치가 앞으로 가면 다시 합쳐 다시 검사한다', async t => {
  const s = sandbox(t);
  const landing = s.landing();
  await task(landing, 'w1', 't1', write('agent.txt', 'agent\n'));
  s.put('before.txt', 'u1\n');
  s.commit('user 1');
  const seen: string[] = [];
  const result = await landing.land('w1', async folder => {
    seen.push(s.git(['rev-parse', 'HEAD'], folder));
    assert.ok(existsSync(join(folder, 'before.txt')));
    if (seen.length === 1) {s.put('during.txt', 'u2\n'); s.commit('user 2');}
    else assert.ok(existsSync(join(folder, 'during.txt')));
    return {ok: true};
  });
  assert.equal(seen.length, 2);
  assert.equal(result.status === 'passed' && result.commit, seen[1]);
  assert.equal(s.git(['rev-parse', 'HEAD']), seen[1]);
});

test('브랜치를 바꿨거나 분리했거나 기록을 되돌리면 합치지 않는다', async t => {
  const s = sandbox(t);
  s.put('c.txt', 'c\n');
  const second = s.commit('second');
  const landing = s.landing();
  await task(landing, 'w1', 't1', write('agent.txt', 'agent\n'));
  s.git(['checkout', '-qb', 'other']);
  let before = s.snapshot();
  const other = await landing.land('w1', pass);
  assert.deepEqual(other.status === 'branch-changed' && other.branch, 'other');
  assert.equal(s.snapshot(), before);
  assert.equal(s.git(['rev-parse', 'main']), second);
  s.git(['checkout', '-q', '--detach', 'main']);
  const detached = await landing.land('w1', pass);
  assert.deepEqual(detached.status === 'branch-changed' && detached.branch, null);
  await assert.rejects(s.landing().open('w2'), /브랜치를 선택/);
  s.git(['checkout', '-q', 'main']);
  // 검사하는 사이에 바꾼 경우.
  const during = await landing.land('w1', async () => {s.git(['checkout', '-q', 'other']); return {ok: true};});
  assert.equal(during.status, 'branch-changed');
  assert.equal(s.git(['rev-parse', 'other']), second);
  assert.equal(s.git(['rev-parse', 'main']), second);
  s.git(['checkout', '-q', 'main']);
  s.git(['reset', '-q', '--hard', s.first]);
  before = s.snapshot();
  assert.equal((await landing.land('w1', pass)).status, 'branch-changed');
  assert.equal(s.snapshot(), before);
});

test('다시 켠 뒤에도 반영된 것을 알고 두 번 합치지 않는다', async t => {
  const s = sandbox(t);
  const landing = s.landing();
  await task(landing, 'w1', 't1', write('agent.txt', 'agent\n'));
  s.put('user.txt', 'u\n');
  s.commit('user');
  assert.equal((await landing.land('w1', pass)).status, 'passed');
  const file = join(s.data, 'p1', 'work-w1.json');
  const forget = () => {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    delete state.landed;
    writeFileSync(file, JSON.stringify(state));
  };
  // fast-forward 뒤 기록 전에 꺼진 경우.
  forget();
  const head = s.git(['rev-parse', 'HEAD']);
  const again = await s.landing().land('w1', async () => assert.fail('다시 검사하지 않는다'));
  assert.deepEqual(again.status === 'passed' && [again.already, again.commit], [true, head]);
  // 그 뒤 사용자가 커밋을 고쳐 쓴 경우.
  forget();
  s.git(['commit', '-q', '--amend', '-m', 'amended']);
  assert.equal((await s.landing().status('w1')).landed?.check, 'passed');
  forget();
  s.git(['reset', '-q', '--hard', 'HEAD~1']);
  const amended = s.git(['rev-parse', 'HEAD']);
  assert.equal((await s.landing().land('w1', pass)).status, 'passed');
  assert.equal(s.git(['rev-parse', 'HEAD']), amended);
});

test('앱 두 개가 동시에 합쳐도 저장소마다 한 번에 하나씩 한다', async t => {
  const s = sandbox(t);
  const one = s.landing(), two = s.landing({project: 'p2'});
  await task(one, 'w1', 't1', write('one.txt', '1\n'));
  await task(two, 'w2', 't1', write('two.txt', '2\n'));
  let running = 0, most = 0;
  const check = async () => {
    most = Math.max(most, ++running);
    await new Promise(done => setTimeout(done, 300));
    running--;
    return {ok: true};
  };
  let release!: () => void, started!: () => void;
  const entered = new Promise<void>(done => {started = done;});
  const held = one.land('w1', async () => {started(); await new Promise<void>(done => {release = done;}); return {ok: true};});
  await entered;
  assert.equal((await s.landing({project: 'p2', waitMs: 100}).land('w2', check)).status, 'busy');
  release();
  assert.equal((await held).status, 'passed');
  await task(one, 'w3', 't1', write('three.txt', '3\n'));
  const results = await Promise.all([one.land('w3', check), two.land('w2', check)]);
  assert.deepEqual(results.map(result => result.status), ['passed', 'passed']);
  assert.equal(most, 1);
  for (const name of ['one.txt', 'two.txt', 'three.txt']) assert.ok(existsSync(join(s.repo, name)));
});

test('죽은 프로세스가 남긴 잠금은 되찾는다', async t => {
  const s = sandbox(t);
  const landing = s.landing();
  await task(landing, 'w1', 't1', write('one.txt', '1\n'));
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  for (const name of ['land', 'state']) s.put(`.git/agent-world-${name}.lock/${gone}-old`, '');
  assert.equal((await landing.land('w1')).status, 'unchecked');
  assert.deepEqual(readdirSync(join(s.repo, '.git')).filter(name => name.startsWith('agent-world')), []);
});

test('훅, 설정 훅, 필터를 실행하지 않고 폴더의 .git을 믿지 않는다', async t => {
  const s = sandbox(t);
  const marker = join(s.root, 'ran').replaceAll('\\', '/');
  const script = `echo x >> "${marker}"`;
  for (const hook of ['post-checkout', 'post-merge', 'reference-transaction', 'post-index-change']) {
    s.put('.git/hooks/' + hook, `#!/bin/sh\n${script}\n`);
    chmodSync(join(s.repo, '.git/hooks', hook), 0o755);
  }
  s.put('.gitattributes', '*.txt filter=evil\n');
  s.git(['-c', 'core.hooksPath=/dev/null', 'add', '-A']);
  s.git(['-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'attributes']);
  const landing = s.landing();
  await landing.open('w1');
  const folder = await landing.folder('w1', 't1');
  // 에이전트가 작업 폴더에서 바꾼 공유 설정.
  s.git(['config', 'filter.evil.clean', `${script}; cat`], folder.path);
  s.git(['config', 'filter.evil.smudge', `${script}; cat`], folder.path);
  s.git(['config', 'core.fsmonitor', script], folder.path);
  s.git(['config', 'hook.evil.command', script], folder.path);
  s.git(['config', '--add', 'hook.evil.event', 'reference-transaction'], folder.path);
  s.git(['config', '--add', 'hook.evil.event', 'post-merge'], folder.path);
  s.git(['config', '--add', 'hook.evil.event', 'post-checkout'], folder.path);
  unlinkSync(join(folder.path, '.git'));
  s.put('.git', 'gitdir: ' + join(s.root, 'nowhere'), folder.path);
  s.put('new.md', 'n\n', folder.path);
  assert.deepEqual((await landing.collect('w1', 't1')).files, ['new.md']);
  await landing.mergeTask('w1', 't1');
  const result = await landing.land('w1', pass);
  assert.equal(result.status, 'passed');
  assert.equal(result.settingsChanged, true);
  await landing.discard('w1');
  assert.equal(existsSync(marker), false);
});

test('필터를 쓰는 파일, 하위 git 저장소, 링크와 정션은 반영하지 않는다', async t => {
  const s = sandbox(t);
  s.put('.gitattributes', '*.big filter=lfs\n');
  s.put('d/x.txt', 'x\n');
  s.commit();
  const landing = s.landing();
  await landing.open('w1');
  const outside = join(s.root, 'outside');
  s.put('x.txt', 'OUTSIDE\n', outside);
  const refused = async (name: string, edit: (folder: string) => void, message: RegExp) => {
    const {path} = await landing.folder('w1', name);
    edit(path);
    await assert.rejects(landing.collect('w1', name), message);
    assert.equal((await landing.mergeTask('w1', name)).status, 'empty');
  };
  await refused('filter', write('model.big', 'raw'), /필터/);
  await refused('nested', folder => {
    s.put('sub/f', 'f', folder);
    s.git(['init', '-q'], join(folder, 'sub'));
  }, /git 저장소/);
  await refused('added', folder => symlinkSync(outside, join(folder, 'j'), 'junction'), /링크/);
  await refused('replaced', folder => {
    rmSync(join(folder, 'd'), {recursive: true});
    symlinkSync(outside, join(folder, 'd'), 'junction');
  }, /링크/);
  assert.equal(s.git(['count-objects']).includes('OUTSIDE'), false);
  const blob = execFileSync('git', ['hash-object', '--stdin'], {input: 'OUTSIDE\n', env: s.env, cwd: s.repo, encoding: 'utf8'}).trim();
  assert.notEqual(spawnSync('git', ['cat-file', '-e', blob], {cwd: s.repo, env: s.env}).status, 0);
  await landing.discard('w1');
  assert.equal(s.get('x.txt', outside), 'OUTSIDE\n');
  assert.deepEqual(readdirSync(join(s.data, 'p1', 'w')), []);
});

test('컨테이너 결과를 커밋하고 .git 경로와 이상한 방식은 거절한다', async t => {
  const s = sandbox(t, {autocrlf: 'true'});
  const landing = s.landing();
  const {line} = await landing.open('w1');
  const row = (path: string, body: string, mode = '100644'): Row => [path, mode, Buffer.from(body).toString('base64')];
  for (const path of ['.git/config', 'x/.GIT/hooks/a', 'git~1/a', '../out', '/abs', 'a\\b', '.git. /a'])
    await assert.rejects(landing.addPatch('w1', 't1', line, [row(path, 'x')]), /경로/);
  await assert.rejects(landing.addPatch('w1', 't1', line, [row('l', 'x', '120000')]), /방식/);
  await assert.rejects(landing.addPatch('w1', 't1', 'HEAD', [row('l', 'x')]), /기준/);
  const added = await landing.addPatch('w1', 't1', line, [row('도구 모음/run me.sh', '#!/bin/sh\r\n', '100755'), ['b.txt', '0', '']]);
  assert.deepEqual(added.files.sort(), ['b.txt', '도구 모음/run me.sh'].sort());
  await landing.mergeTask('w1', 't1');
  assert.equal((await landing.land('w1', pass)).status, 'passed');
  assert.match(s.git(['-c', 'core.quotepath=false', 'ls-tree', '-r', 'HEAD']), /100755 blob \w+\t도구 모음\/run me\.sh/);
  assert.equal(s.get('도구 모음/run me.sh'), '#!/bin/sh\r\n');
  assert.equal(existsSync(join(s.repo, 'b.txt')), false);
});

test('git 사용자 정보가 없으면 만들어 내지 않고 알려 준다', async t => {
  const s = sandbox(t, {identity: false});
  const before = s.snapshot();
  await assert.rejects(s.landing().open('w1'), /user\.name과 user\.email/);
  assert.equal(s.snapshot(), before);
  assert.equal(s.git(['for-each-ref', 'refs/agent-world']), '');
});

test('저장소 안의 폴더는 거절하고, 저장소가 아니면 알려 준다', async t => {
  const s = sandbox(t);
  await assert.rejects(new Landing({repo: s.repo, dir: join(s.repo, 'data'), project: 'p', env: s.env}).open('w1'), /밖에/);
  assert.equal(existsSync(join(s.repo, 'data')), false);
  mkdirSync(join(s.root, 'plain'));
  await assert.rejects(s.landing({repo: join(s.root, 'plain')}).open('w1'), /git 저장소가 아닙니다/);
  await assert.rejects(s.landing().open('../x'), /작업 이름/);
});

test('하위 폴더 프로젝트와 연결된 작업 트리에서도 동작한다', async t => {
  const s = sandbox(t);
  s.put('app/f.txt', 'f\n');
  s.commit();
  const linked = join(s.root, 'linked');
  s.git(['worktree', 'add', '-q', '-b', 'feature', linked]);
  const main = s.snapshot();
  const landing = s.landing({repo: join(linked, 'app')});
  await landing.open('w1');
  const folder = await landing.folder('w1', 't1');
  assert.equal(folder.cwd, join(folder.path, 'app/'));
  s.put('g.txt', 'g\n', folder.cwd);
  await landing.collect('w1', 't1');
  await landing.mergeTask('w1', 't1');
  const result = await landing.land('w1', async path => ({ok: existsSync(join(path, 'f.txt')) && existsSync(join(path, 'g.txt'))}));
  assert.equal(result.status, 'passed');
  assert.equal(s.get('app/g.txt', linked), 'g\n');
  assert.equal(s.snapshot(), main);
});

test('cleanup과 discard는 자기가 만든 폴더와 ref만 지운다', async t => {
  const s = sandbox(t);
  const mine = join(s.root, 'mine');
  s.git(['worktree', 'add', '-q', '--detach', mine]);
  rmSync(mine, {recursive: true});
  s.git(['update-ref', 'refs/agent-world/other/w1/line', 'HEAD']);
  const landing = s.landing();
  const done = await task(landing, 'w1', 't1', write('one.txt', '1\n'));
  const open = await landing.folder('w1', 't2');
  await landing.land('w1');
  await landing.cleanup();
  assert.equal(existsSync(done), false);
  assert.equal(existsSync(open.path), true);
  await landing.discard('w1', 't2');
  assert.equal(existsSync(open.path), false);
  await landing.discard('w1');
  assert.equal(s.git(['for-each-ref', '--format=%(refname)', 'refs/agent-world']), 'refs/agent-world/other/w1/line');
  assert.equal(s.git(['worktree', 'list', '--porcelain']).match(/^worktree /gm)?.length, 2);
  assert.equal(existsSync(join(s.repo, 'one.txt')), true);
});

for (const [name, autocrlf, attributes] of [['기본', 'false', ''], ['text=auto', 'false', '* text=auto\n'], ['CRLF 파일', 'true', '']])
test(`다른 프로그램이 잡은 파일 때문에 중간에 실패하면 되돌린다 (${name})`, {skip: process.platform !== 'win32'}, async t => {
  const s = sandbox(t, {autocrlf});
  if (attributes) {s.put('.gitattributes', attributes); s.commit('attributes');}
  if (name === 'CRLF 파일') {
    s.put('z.txt', 'old\r\n');
    s.git(['-c', 'core.autocrlf=false', 'add', 'z.txt']);
    s.git(['commit', '-qm', 'crlf']);
  }
  const landing = s.landing();
  await task(landing, 'w1', 't1', folder => {
    for (const path of ['a.txt', 'b.txt', 'new/c.txt', 'z.txt']) write(path, name === 'CRLF 파일' ? 'agent\r\n' : 'agent\n')(folder);
    unlinkSync(join(folder, '.gitignore'));
  });
  const before = s.snapshot();
  const holder = spawn('powershell', ['-NoProfile', '-Command',
    "$h=[IO.File]::Open($env:AW_HOLD,'Open','Read','Read'); 'ready'; [Console]::In.ReadLine() | Out-Null; $h.Close()"],
  {env: {...process.env, AW_HOLD: join(s.repo, 'b.txt')}, windowsHide: true});
  // 앞서 등록한 폴더 삭제보다 먼저 손을 놓아야 하므로 after 훅 대신 finally를 쓴다.
  try {
    await new Promise<void>((done, reject) => {holder.stdout.once('data', () => done()); holder.once('exit', reject);});
    const blocked = await landing.land('w1', pass);
    assert.equal(blocked.status, 'folder-blocked');
    assert.equal(s.snapshot(), before);
    const closed = new Promise(done => holder.once('exit', done));
    holder.stdin.end('\n');
    await closed;
    assert.equal((await landing.land('w1', pass)).status, 'passed');
    assert.equal(s.get('b.txt').replace('\r\n', '\n'), 'agent\n');
  } finally {holder.kill();}
});

for (const [name, after] of [['커밋', 'commit'], ['브랜치 전환', 'switch']])
test(`반영 직후 사용자가 ${name}해도 반영된 것으로 알리고 두 번 합치지 않는다`, async t => {
  const s = sandbox(t);
  const landing = s.landing();
  await task(landing, 'w1', 't1', write('agent.txt', 'agent\n'));
  s.put('user.txt', 'u\n');
  s.commit('user');
  // 합친 뒤 결과를 확인하기 전에 사용자가 움직였거나, 시간 초과로 결과를 못 받은 상황.
  const inner = landing as unknown as {forward: (...args: unknown[]) => Promise<{ok: boolean; files: string[]}>};
  const forward = inner.forward.bind(landing);
  inner.forward = async (...args) => {
    const moved = await forward(...args);
    assert.equal(moved.ok, true);
    if (after === 'commit') {s.put('more.txt', 'm\n'); s.commit('after');}
    else s.git(['checkout', '-qb', 'other']);
    return {...moved, ok: false};
  };
  const result = await landing.land('w1', pass);
  assert.deepEqual(result.status === 'passed' && result.already, true);
  assert.equal(s.git(['log', '--format=%s', 'main']).split('\n').filter(line => line.includes('반영')).length, 1);
});

test('컨테이너 팀도 최신 상태에서 충돌을 고친다', async t => {
  const s = sandbox(t);
  const landing = s.landing();
  await task(landing, 'w1', 't1', write('a.txt', 'agent\ntwo\nthree\n'));
  s.put('a.txt', 'user\ntwo\nthree\n');
  s.commit('user');
  const fix = await landing.folder('w1', 't2', {latest: true});
  const row = (body: string): Row => ['a.txt', '100644', Buffer.from(body).toString('base64')];
  await assert.rejects(landing.addPatch('w1', 't2', fix.base, []), /충돌 표시/);
  await assert.rejects(landing.addPatch('w1', 't2', s.first, [row('x\n')]), /시작한 커밋/);
  await landing.addPatch('w1', 't2', fix.base, [row('both\ntwo\nthree\n')]);
  assert.equal((await landing.mergeTask('w1', 't2')).status, 'merged');
  assert.equal((await landing.land('w1', pass)).status, 'passed');
  assert.equal(s.get('a.txt'), 'both\ntwo\nthree\n');
});
