// Setting up Docker Sandboxes and Ollama (docs/specs/setup.md) on a pretend PC. No installer here is real.
import assert from 'node:assert/strict';
import {createServer, request} from 'node:http';
import {posix, win32} from 'node:path';
import {test, type TestContext} from 'node:test';
import {keptCommand} from '../desktop/kept.js';
import {setupFolders, withFolder} from '../backend/platform.js';
import {createSetup, realSystem, setupRequest, type Setup, type SetupSystem} from '../backend/setup.js';

type Pc = {
  sbx: boolean; daemon: boolean; signedIn: boolean; policy: boolean; ollama: boolean; serving: boolean;
};
type Options = Partial<Pc> & {
  platform?: 'win32' | 'darwin'; arch?: string; release?: string; winget?: boolean; brew?: boolean;
  virtual?: 'pass' | 'fail';
  /** What an installer answers. found: whether the program is there afterwards. never: it does not end. */
  install?: {code?: number; found?: boolean; never?: boolean};
  /** What sbx login does. wait: until it is stopped. */
  login?: 'ok' | 'fail' | 'wait';
  daemonNeedsLogin?: boolean; daemonFails?: boolean;
  /** An installer of an earlier run of the app has not ended. */
  busy?: boolean; policyFails?: boolean; serves?: boolean; diagnose?: string; odd?: boolean;
};

function pretend(options: Options = {}) {
  const platform = options.platform ?? 'win32', windows = platform === 'win32', path = windows ? win32 : posix;
  const home = windows ? 'C:\\Users\\u' : '/Users/u';
  const env: Record<string, string> = windows ? {PATH: 'C:\\Windows', LOCALAPPDATA: home + '\\AppData\\Local'} : {PATH: '/usr/bin'};
  const pc: Pc = {sbx: false, daemon: false, signedIn: false, policy: false, ollama: false, serving: false, ...options};
  const calls: string[] = [], reads: string[] = [];
  let loginStopped = false, finishInstall: (() => void) | undefined;
  const folders = setupFolders(platform, env, home);
  const files = () => [
    ...pc.sbx ? [path.join(folders.sandboxes[0]!, windows ? 'sbx.exe' : 'sbx')] : [],
    ...pc.ollama ? windows
      ? [path.join(folders.ollama[0]!, 'ollama.exe'), path.join(folders.ollama[0]!, 'ollama app.exe')]
      : ['/Applications/Ollama.app'] : [],
    ...!windows && options.brew !== false ? ['/opt/homebrew/bin/brew'] : [],
  ];
  const name = (file: string) => path.basename(file);
  const system: SetupSystem = {
    platform, arch: options.arch ?? (windows ? 'x64' : 'arm64'), release: options.release ?? (windows ? '10.0.26100' : '24.1.0'),
    home, env, exists: file => files().includes(file),
    wait: async () => {},
    async read(file, args) {
      const line = [name(file), ...args].join(' ');
      reads.push(line);
      if (line === 'winget --version') return {code: options.winget === false ? null : 0, out: 'v1.30.320'};
      if (args[0] === '--version') return {code: 0, out: 'sbx version v0.57.0 abc'};
      if (args[0] === 'daemon') return {code: 0, out: JSON.stringify({status: pc.daemon ? 'running' : 'stopped'})};
      assert.equal(args[0], 'diagnose', line);
      return {code: 1, out: options.diagnose ?? JSON.stringify({checks: [
        {id: 'authentication', status: pc.signedIn ? 'pass' : 'fail'},
        {id: 'virtualization', status: options.virtual ?? 'pass'},
        {id: 'global-network-policy', status: pc.policy ? 'pass' : 'fail'},
        {id: 'daemon-diagnostics', status: 'fail'},
      ]})};
    },
    ollama: async () => options.odd ? 'odd' : pc.serving ? {version: '0.40.26'} : 'none',
    async run(file, args) {
      const line = [name(file), ...args].join(' ');
      calls.push(line);
      if (line.startsWith('winget install') || line.startsWith('brew install')) {
        const program = /Docker\.sbx|docker\/tap\/sbx/.test(line) ? 'sbx' : 'ollama';
        const {code = 0, found = true, never} = options.install ?? {};
        const end = () => {if (found) pc[program] = true; return code;};
        if (never) return new Promise<number>(done => {finishInstall = () => done(end());});
        return end();
      }
      if (line.startsWith('brew trust')) return 1;
      if (line.endsWith('daemon start --detach')) {
        if (options.daemonFails || options.daemonNeedsLogin && !pc.signedIn) return 1;
        pc.daemon = true;
        return 0;
      }
      if (line.endsWith('policy init deny-all')) {
        if (pc.policy || options.policyFails) return 1;
        pc.policy = true;
        return 0;
      }
      throw Error('unexpected command ' + line);
    },
    // The same table as the real one decides the file and the arguments.
    async keep(wanted) {
      if (options.busy && wanted.startsWith('install-')) return {error: 'busy'};
      const command = keptCommand(wanted, {platform, env, home, exists: file => files().includes(file)});
      if (!command) return {error: 'absent'};
      if (wanted === 'start-ollama') {
        calls.push([name(command.file), ...command.args].join(' '));
        if (options.serves !== false) pc.serving = true;
        return {code: 0};
      }
      const code = await system.run(command.file, command.args);
      return {code};
    },
    signIn(file, args, text) {
      calls.push([name(file), ...args].join(' '));
      let end: (code: number) => void;
      const done = new Promise<number>(resolve => {end = resolve;});
      queueMicrotask(() => {
        text('\x1b[1mYour one-time device confirmation code is: ABCD-EFGH\x1b[0m\nPress ENTER to open your browser ');
        text('or submit your device code here: https://login.docker.com/activate\nWaiting…\n');
        if ((options.login ?? 'ok') !== 'wait') setImmediate(() => {
          if ((options.login ?? 'ok') === 'ok') {pc.signedIn = true; pc.daemon = true;}
          end(options.login === 'fail' ? 1 : 0);
        });
      });
      return {done, enter: () => {calls.push('enter');}, stop: () => {loginStopped = true; end(1);}};
    },
  };
  return {system, pc, calls, reads, env, loginStopped: () => loginStopped, finishInstall: () => finishInstall!()};
}
const ready = {sbx: true, daemon: true, signedIn: true, policy: true, ollama: true, serving: true};
const row = async (setup: Setup, id: 'sandboxes' | 'ollama') => (await setup.view()).programs.find(p => p.id === id)!;
const states = async (setup: Setup) => Object.fromEntries((await setup.view()).programs.map(p => [p.id, p.problem ? `${p.state}/${p.problem}` : p.state]));
async function prepare(setup: Setup, target: 'all' | 'sandboxes' | 'ollama' = 'all') {
  assert.equal(setup.prepare(target), true);
  await setup.settled();
}
const fast = {installMs: 2000, startMs: 2000, settleMs: 0, signInMs: 2000};

test('no system, no setup; and the real one changes nothing under a test', () => {
  assert.throws(() => createSetup(undefined as never), /system/);
  const real = realSystem();
  assert.throws(() => real.run('winget', ['install']), /must not change/);
  assert.throws(() => real.keep('start-ollama'), /must not change/);
  assert.throws(() => real.signIn('sbx', ['login'], () => {}), /must not change/);
});

test('both missing: one request installs, starts and connects them', async () => {
  const fake = pretend(), setup = createSetup(fake.system, fast);
  assert.deepEqual(await states(setup), {sandboxes: 'missing', ollama: 'missing'});
  assert.deepEqual(fake.calls, [], 'reading changes nothing');
  await prepare(setup);
  assert.deepEqual(await states(setup), {sandboxes: 'ready', ollama: 'ready'});
  const winget = (id: string) => `winget install --id ${id} -e --source winget --silent --accept-package-agreements --accept-source-agreements --disable-interactivity --no-upgrade`;
  // Ollama first, because nothing is asked of the user for it. Its installer did not start it here.
  assert.deepEqual(fake.calls, [winget('Ollama.Ollama'), 'ollama app.exe', winget('Docker.sbx'),
    'sbx.exe daemon start --detach', 'sbx.exe policy init deny-all', 'sbx.exe login', 'enter']);
  assert.ok(fake.env.PATH!.includes('DockerSandboxes\\bin'), 'found without opening the app again');
  assert.equal((await row(setup, 'sandboxes')).version, '0.57.0');

  fake.calls.length = 0;
  await prepare(setup);
  assert.deepEqual(fake.calls, [], 'a second time does nothing');
});

test('one missing: the other is left alone', async () => {
  const fake = pretend({...ready, ollama: false, serving: false}), setup = createSetup(fake.system, fast);
  await prepare(setup);
  assert.deepEqual(await states(setup), {sandboxes: 'ready', ollama: 'ready'});
  assert.ok(fake.calls.every(call => !call.includes('sbx')), fake.calls.join('; '));
});

test('both there: nothing is installed, started or signed in', async () => {
  const fake = pretend(ready), setup = createSetup(fake.system, fast);
  await prepare(setup);
  assert.deepEqual(fake.calls, []);
  assert.deepEqual(await states(setup), {sandboxes: 'ready', ollama: 'ready'});
});

test('off: started, not installed', async () => {
  const fake = pretend({...ready, daemon: false, serving: false}), setup = createSetup(fake.system, fast);
  assert.deepEqual(await states(setup), {sandboxes: 'off', ollama: 'off'});
  assert.ok(!fake.reads.some(line => line.includes('diagnose')), 'a stopped daemon is not asked anything else');
  await prepare(setup);
  assert.deepEqual(fake.calls, ['ollama app.exe', 'sbx.exe daemon start --detach']);
  assert.deepEqual(await states(setup), {sandboxes: 'ready', ollama: 'ready'});
});

test('one target: only that program', async () => {
  const fake = pretend(), setup = createSetup(fake.system, fast);
  await prepare(setup, 'ollama');
  assert.deepEqual(await states(setup), {sandboxes: 'missing', ollama: 'ready'});
  assert.ok(fake.calls.every(call => !call.includes('sbx')));
});

test('not signed in: the code and link are shown while waiting, and gone afterwards', async () => {
  const fake = pretend({...ready, signedIn: false, login: 'wait'}), setup = createSetup(fake.system, {...fast, signInMs: 60_000});
  assert.deepEqual(await states(setup), {sandboxes: 'signin', ollama: 'ready'});
  assert.equal(setup.prepare('all'), true);
  assert.equal(setup.prepare('all'), false, 'one request at a time');
  let view = await setup.view();
  while (!view.signIn?.url) {await new Promise(setImmediate); view = await setup.view();}
  assert.deepEqual(view.signIn, {url: 'https://login.docker.com/activate', code: 'ABCD-EFGH'});
  assert.deepEqual(view.job, {program: 'sandboxes', step: 'signin'});
  const before = fake.reads.length;
  await setup.view();
  await setup.view();
  assert.equal(fake.reads.length, before, 'polling asks no program');
  setup.cancel();
  await setup.settled();
  assert.equal(fake.loginStopped(), true);
  view = await setup.view();
  assert.equal(view.signIn, null);
  assert.equal(view.job, null);
  assert.deepEqual(await states(setup), {sandboxes: 'signin/cancelled', ollama: 'ready'});
});

test('sign-in that fails or takes too long is said so', async () => {
  for (const login of ['fail', 'wait'] as const) {
    const fake = pretend({...ready, signedIn: false, login}), setup = createSetup(fake.system, {...fast, signInMs: 30});
    await prepare(setup);
    assert.deepEqual(await states(setup), {sandboxes: 'signin/signin', ollama: 'ready'}, login);
    assert.equal(fake.calls.filter(call => call === 'sbx.exe login').length, 1);
    assert.equal(fake.loginStopped(), login === 'wait');
  }
});

test('a daemon that needs the sign-in first: sign in, then start', async () => {
  const fake = pretend({...ready, daemon: false, signedIn: false, daemonNeedsLogin: true}), setup = createSetup(fake.system, fast);
  await prepare(setup, 'sandboxes');
  assert.equal((await row(setup, 'sandboxes')).state, 'ready');
  assert.deepEqual(fake.calls, ['sbx.exe daemon start --detach', 'sbx.exe login', 'enter']);
});

test('an installer that fails, is declined or cannot reach the network', async () => {
  for (const [code, problem] of [[1, 'failed'], [-1978334964, 'cancelled'], [-1978334964 >>> 0, 'cancelled'], [-1978335224, 'network'],
    [-1978334974, 'busy'], [-1978334966, 'restart'], [-1978335135, 'notfound']] as const) {
    const fake = pretend({install: {code, found: false}}), setup = createSetup(fake.system, fast);
    await prepare(setup);
    assert.deepEqual(await states(setup), {sandboxes: `missing/${problem}`, ollama: `missing/${problem}`}, String(code));
    assert.equal(fake.calls.length, 2, 'the second program is tried too, each once');
  }
});

test('an installer that says it worked but left nothing', async () => {
  const fake = pretend({install: {code: 0, found: false}}), setup = createSetup(fake.system, fast);
  await prepare(setup, 'ollama');
  assert.equal((await row(setup, 'ollama')).problem, 'notfound');
  assert.equal((await row(setup, 'ollama')).state, 'missing');
});

test('installed but a restart is still needed', async () => {
  const fake = pretend({virtual: 'fail', signedIn: true, policy: true, install: {code: -1978334967}});
  const setup = createSetup(fake.system, fast);
  await prepare(setup, 'sandboxes');
  assert.deepEqual((await states(setup)).sandboxes, 'off/restart');
});

test('too long: the installer is left to finish and no second one starts', async () => {
  const fake = pretend({install: {never: true}}), setup = createSetup(fake.system, {...fast, installMs: 20});
  await prepare(setup, 'ollama');
  assert.equal((await row(setup, 'ollama')).problem, 'timeout');
  assert.equal(setup.busy(), true, 'the app still counts it as work');
  await prepare(setup);
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(await states(setup), {sandboxes: 'missing/underway', ollama: 'missing/underway'}, 'asked again: it says one is at work');
  fake.finishInstall();
  await new Promise(setImmediate);
  assert.equal(setup.busy(), false);
  assert.deepEqual((await states(setup)).ollama, 'off');
});

test('cancel while installing: the installer goes on, the next step does not start', async () => {
  const fake = pretend({install: {never: true}}), setup = createSetup(fake.system, {...fast, installMs: 60_000});
  assert.equal(setup.prepare('all'), true);
  while (!fake.calls.length) await new Promise(setImmediate);
  setup.cancel();
  await setup.settled();
  assert.deepEqual((await states(setup)).ollama, 'missing/timeout', 'not "cancelled": the installer still runs');
  fake.finishInstall();
  await new Promise(setImmediate);
  assert.equal(fake.calls.length, 1, fake.calls.join('; '));
  assert.deepEqual((await states(setup)).ollama, 'off');
});

test('an installer still running from before the app was opened again: no second one', async () => {
  const fake = pretend({busy: true}), setup = createSetup(fake.system, fast);
  await prepare(setup);
  assert.deepEqual(await states(setup), {sandboxes: 'missing/underway', ollama: 'missing/underway'});
  assert.deepEqual(fake.calls, []);
});

test('Ollama that will not start', async () => {
  const fake = pretend({...ready, serving: false, serves: false}), setup = createSetup(fake.system, {...fast, startMs: 0});
  await prepare(setup, 'ollama');
  assert.deepEqual((await states(setup)).ollama, 'off/start');
});

test('a state that cannot be read installs nothing', async () => {
  const fake = pretend({...ready, diagnose: 'not json', odd: true}), setup = createSetup(fake.system, fast);
  assert.deepEqual(await states(setup), {sandboxes: 'unknown', ollama: 'unknown'});
  await prepare(setup);
  assert.deepEqual(fake.calls, []);
});

test('virtualization off: not ready, and the app turns nothing on for it', async () => {
  const fake = pretend({...ready, virtual: 'fail'}), setup = createSetup(fake.system, fast);
  assert.deepEqual((await states(setup)).sandboxes, 'off/virtualization');
  await prepare(setup);
  assert.deepEqual(fake.calls, []);
});

test('no network policy yet: set to deny by default, and an existing one is never touched', async () => {
  const fake = pretend({...ready, policy: false}), setup = createSetup(fake.system, fast);
  assert.deepEqual((await states(setup)).sandboxes, 'off', 'nothing has failed yet');
  await prepare(setup);
  assert.deepEqual(fake.calls, ['sbx.exe policy init deny-all']);
});

test('a policy that cannot be set is said so', async () => {
  const fake = pretend({...ready, policy: false, policyFails: true}), setup = createSetup(fake.system, fast);
  await prepare(setup);
  assert.deepEqual((await states(setup)).sandboxes, 'off/policy');
});

test('a daemon that cannot start for lack of virtualisation: say that, and ask for no sign-in', async () => {
  const fake = pretend({...ready, daemon: false, signedIn: false, daemonFails: true, virtual: 'fail'}), setup = createSetup(fake.system, fast);
  await prepare(setup, 'sandboxes');
  assert.deepEqual((await states(setup)).sandboxes, 'off/virtualization');
  assert.deepEqual(fake.calls, ['sbx.exe daemon start --detach']);
});

test('without winget the official page is named', async () => {
  const fake = pretend({winget: false}), setup = createSetup(fake.system, fast);
  assert.deepEqual((await states(setup)), {sandboxes: 'missing/winget', ollama: 'missing/winget'});
  assert.equal((await row(setup, 'ollama')).installer, 'page');
  await prepare(setup);
  assert.deepEqual(fake.calls, []);
});

test('mac with Homebrew', async () => {
  const fake = pretend({platform: 'darwin'}), setup = createSetup(fake.system, fast);
  assert.equal((await row(setup, 'sandboxes')).installer, 'brew');
  await prepare(setup);
  assert.deepEqual(await states(setup), {sandboxes: 'ready', ollama: 'ready'});
  assert.deepEqual(fake.calls.slice(0, 4), ['brew install --cask ollama-app', 'open -a /Applications/Ollama.app --args hidden',
    'brew trust docker/tap', 'brew install docker/tap/sbx']);
});

test('mac without Homebrew: the page, and the app notices the program afterwards', async () => {
  const fake = pretend({platform: 'darwin', brew: false}), setup = createSetup(fake.system, fast);
  await prepare(setup);
  assert.deepEqual(fake.calls, []);
  assert.deepEqual(await states(setup), {sandboxes: 'missing/page', ollama: 'missing/page'});
  fake.pc.ollama = true;
  assert.deepEqual((await states(setup)).ollama, 'off');
});

test('a PC that cannot run one of them says so and gets nothing', async () => {
  for (const options of [{platform: 'darwin', arch: 'x64'}, {platform: 'darwin', release: '22.6.0'},
    {release: '10.0.19045'}, {arch: 'arm64'}] as Options[]) {
    const fake = pretend(options), setup = createSetup(fake.system, fast);
    assert.equal((await row(setup, 'sandboxes')).state, 'unsupported', JSON.stringify(options));
    await prepare(setup, 'sandboxes');
    assert.deepEqual(fake.calls, []);
  }
  // Ollama runs on an Intel mac.
  assert.equal((await row(createSetup(pretend({platform: 'darwin', arch: 'x64'}).system), 'ollama')).state, 'missing');
});

test('PATH: added once, at the end, and at start', () => {
  assert.equal(withFolder('C:\\a;C:\\B\\', 'c:\\b', 'win32'), 'C:\\a;C:\\B\\');
  assert.equal(withFolder('/usr/bin', '/opt/homebrew/bin', 'darwin'), '/usr/bin:/opt/homebrew/bin');
  const fake = pretend(ready), setup = createSetup(fake.system, fast);
  setup.refreshPath();
  setup.refreshPath();
  assert.equal(fake.env.PATH, ['C:\\Windows', ...Object.values(setupFolders('win32', fake.env, 'C:\\Users\\u')).flat()].sort((a, b) =>
    Number(a.includes('DockerSandboxes')) - Number(b.includes('DockerSandboxes'))).join(';'));
});

async function serve(t: TestContext, setup: Setup | undefined) {
  const server = createServer((req, res) => void setupRequest(req, res, 'secret', setup));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => {server.close();});
  const port = (server.address() as {port: number}).port;
  return (method: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{status: number; body: any}>((done, reject) => {
      const req = request({port, host: '127.0.0.1', method, path: '/api/workplace/setup', headers: {'x-agent-world-token': 'secret',
        ...method === 'GET' ? {} : {origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json'}, ...headers}}, res => {
        let text = '';
        res.on('data', chunk => {text += chunk;});
        res.on('end', () => done({status: res.statusCode!, body: JSON.parse(text)}));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
}

test('the route asks for the confirmation and takes only the fixed targets', async t => {
  const fake = pretend(), setup = createSetup(fake.system, fast), call = await serve(t, setup);
  assert.equal((await call('GET')).status, 200);
  for (const body of [{action: 'prepare', target: 'all'}, {action: 'prepare', target: 'all', confirmed: 'yes'},
    {action: 'prepare', target: 'all', confirmed: false}, {action: 'prepare', target: 'Git.Git', confirmed: true},
    {action: 'prepare', target: 'all', confirmed: true, id: 'Git.Git'}, {action: 'install', target: 'all', confirmed: true}, 'nonsense']) {
    const answer = await call('POST', body);
    assert.deepEqual([answer.status, answer.body.code], [400, 'INVALID'], JSON.stringify(body));
  }
  const good = {action: 'prepare', target: 'ollama', confirmed: true};
  assert.equal((await call('POST', good, {'x-agent-world-token': 'other'})).status, 403);
  assert.equal((await call('POST', good, {origin: 'http://example.com'})).status, 403);
  assert.equal((await call('POST', good, {'content-type': 'text/plain'})).status, 415);
  assert.equal((await call('DELETE', good)).status, 405);
  assert.deepEqual(fake.calls, [], 'nothing was done for a refused request');
  assert.equal((await call('POST', good)).status, 200);
  await setup.settled();
  assert.equal(String(fake.calls[0]).startsWith('winget install --id Ollama.Ollama '), true);
  assert.equal((await call('POST', {action: 'cancel'})).status, 200);
});

test('without a setup the route is not there', async t => {
  const call = await serve(t, undefined);
  assert.equal((await call('GET')).status, 404);
  assert.equal((await call('POST', {action: 'prepare', target: 'all', confirmed: true})).status, 404);
});
