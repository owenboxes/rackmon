// Tries the app's own setup code (backend/setup.ts) against a real PC.
//   npx tsx scripts/setup-check.mts --read   what is there now. Nothing can be installed or started.
//   npx tsx scripts/setup-check.mts          installs both for real. GitHub's throwaway servers only.
// Only states, check names and yes/no are printed: no paths, no output of a program, no link or code.
import {createSetup, realSystem, type SetupSystem} from '../backend/setup.js';

const show = (label: string, view: Awaited<ReturnType<ReturnType<typeof createSetup>['view']>>) => {
  for (const p of view.programs) console.log(`${label}: ${p.id} state=${p.state} problem=${p.problem ?? '-'} installer=${p.installer} version=${p.version ?? '-'}`);
};
const failures: string[] = [];
const must = (ok: boolean, what: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};

if (process.argv.includes('--read')) {
  const no = () => {throw Error('--read changes nothing');};
  show('now', await createSetup({...realSystem(), run: no, launch: no, signIn: no}).view());
  process.exit(0);
}
if (process.env.GITHUB_ACTIONS !== 'true') {
  console.error('This installs programs. It runs on GitHub\'s servers only; use --read elsewhere.');
  process.exit(2);
}

// An installer is not awaited by a handle that keeps node alive.
const alive = setInterval(() => {}, 1000);
const path = process.env.PATH;
const calls: string[] = [];
/** The real system, with every change counted. Signing in needs a person, so it ends at once. */
function counted(real: SetupSystem): SetupSystem {
  const name = (file: string) => file.split(/[\\/]/).pop()!;
  return {...real,
    async run(file, args, extra) {
      const code = await real.run(file, args, extra);
      calls.push(`${name(file)} ${args.filter(a => !a.startsWith('--')).join(' ')}`);
      console.log(`ran: ${calls.at(-1)} -> exit ${code === null ? 'none' : code | 0}`);
      return code;
    },
    async launch(file, args) {
      const started = await real.launch(file, args);
      calls.push(`launch ${name(file)}`);
      console.log(`started: ${name(file)} -> ${started}`);
      return started;
    },
    signIn() {
      calls.push('login');
      return {done: Promise.resolve(1), enter() {}, stop() {}};
    },
  };
}
const installs = () => calls.filter(call => /^(winget|winget\.exe|brew) (install)/.test(call));

const first = createSetup(counted(realSystem()));
const before = await first.view();
show('before', before);
must(before.programs.every(p => p.state === 'missing'), 'both are missing on a new server, so the check proves something');
first.prepare('all');
await first.settled();
const after = await first.view();
show('after', after);
const [sandboxes, ollama] = [after.programs.find(p => p.id === 'sandboxes')!, after.programs.find(p => p.id === 'ollama')!];
must(sandboxes.state !== 'missing' && sandboxes.state !== 'unsupported' && sandboxes.version !== null, 'sbx is installed and recognised');
must(ollama.state === 'off' || ollama.state === 'ready', 'Ollama is installed and recognised');
console.log(`separately: Ollama answers=${ollama.state === 'ready'}`);

// The app opened again, with the PATH from before the installation.
process.env.PATH = path;
calls.length = 0;
const again = createSetup(counted(realSystem()));
again.refreshPath();
again.prepare('all');
await again.settled();
show('again', await again.view());
must(installs().length === 0, 'a second run installs nothing');
if (ollama.state === 'ready') must(!calls.some(call => /ollama/i.test(call)), 'a second run does nothing to an Ollama that answers');
console.log(`second run did: ${calls.join('; ') || 'nothing'}`);

// Whether sbx runs on this server is another matter than whether it was installed: most have no virtualisation.
const system = realSystem();
const sbx = process.platform === 'win32' ? 'sbx.exe' : 'sbx';
const ask = async (args: string[]) => {
  try {return JSON.parse((await system.read(sbx, args)).out);} catch {return undefined;}
};
console.log(`separately: daemon=${(await ask(['daemon', 'status', '--format', 'json']))?.status ?? 'unread'}`);
for (const check of (await ask(['diagnose', '--format', 'json', '--no-input']))?.checks ?? []) {
  console.log(`separately: sbx check ${String(check.id).slice(0, 40)} | ${String(check.status).slice(0, 10)}`);
}

// Does the app find the link and the code in what the real `sbx login` prints? Nobody signs in. With the daemon
// stopped, the app tries to start it (here: nothing), then signs in.
const watching = createSetup({...system, run: async () => 0});
if (['signin', 'off'].includes((await watching.view()).programs.find(p => p.id === 'sandboxes')!.state)) {
  watching.prepare('sandboxes');
  let link = false, code = false;
  for (let i = 0; i < 30; i++) {
    await new Promise(done => setTimeout(done, 1000));
    const now = (await watching.view()).signIn;
    link ||= !!now?.url;
    code ||= !!now?.code;
  }
  watching.cancel();
  await watching.settled();
  console.log(`separately: sbx login link found=${link} code found=${code}`);
} else console.log('separately: sbx login not tried');

clearInterval(alive);
console.log(failures.length ? `FAILED: ${failures.length}` : 'OK');
process.exit(failures.length ? 1 : 0);
