// A task of the team runner waits as a whole, with fake CLIs only.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync, spawn} from 'node:child_process';
import {createHostRunner, type HostTask} from '../backend/host-runner.js';
import {cliGate} from '../backend/agent-updates.js';

/** Listing processes alone can take seconds on a busy PC. */
async function until(ready: () => unknown) {
  for (const end = Date.now() + 60000; Date.now() < end;) {
    try {if (ready()) return;} catch {}
    await new Promise(r => setTimeout(r, 20));
  }
  throw Error('timed out');
}

test('a new task waits for its CLI update, shows why, and holds the CLI until its processes are gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-update-host-')), folder = join(dir, 'work');
  const cli = join(dir, 'fake.cjs'), endless = join(dir, 'endless.cjs');
  execFileSync('git', ['init', folder], {stdio: 'ignore'});
  writeFileSync(cli, `process.stdin.resume();process.stdin.on('end',()=>{require('fs').writeFileSync('result.txt','done');
const emit=x=>console.log(JSON.stringify(x));emit({type:'thread.started',thread_id:'12345678-1234-4234-8234-123456789012'});
emit({type:'turn.completed',usage:{input_tokens:1,output_tokens:1,cached_input_tokens:0}});process.exit(0)});`);
  writeFileSync(endless, 'process.stdin.resume();setInterval(()=>{},1000);');
  // A generous limit: a busy PC must not end the task here.
  const task: HostTask = {id: 'update-wait', tenant: 'local', team: 'one', base: 'a'.repeat(40), owns: ['result.txt'], check: [],
    agents: [{role: 'writer', cli: 'codex', model: 'gpt-6.1-sol', prompt: 'edit'}], limits: {taskMs: 300000}};
  let spawned = 0, script = cli;
  const runner = createHostRunner({data: join(dir, 'data'), folder,
    spawn: ((file: string, args: string[], options: object) => {spawned++; return spawn(file, [script, ...args], options);}) as typeof spawn,
    providers: async () => [{id: 'codex', name: 'Codex', file: process.execPath, args: []}]});
  // The saved state of the task at the moment the CLI becomes free again.
  let watched = '', freed: string | undefined;
  const unwatch = cliGate.watch(() => {if (watched && !cliGate.active('codex')) freed ??= runner.status(watched).status;});
  cliGate.drain('codex');
  let release = () => {};
  try {
    const began = Date.now(), done = runner.run(task);
    await until(() => runner.status(task.id).reason);
    const waiting = runner.status(task.id);
    assert.equal(waiting.status, 'running');
    assert.match(waiting.reason!, /Codex 업데이트/);
    const member = waiting.agents[0] as {active?: boolean; doing?: string};
    assert.deepEqual([member.active, /Codex 업데이트/.test(member.doing!)], [true, true]);
    assert.equal(spawned, 0);
    release = cliGate.begin('codex')!;
    const hold = 2000;
    await new Promise(r => setTimeout(r, hold));
    watched = task.id;
    release();
    const result = await done;
    assert.equal(result.status, 'pass', result.reason ?? '');
    assert.equal(result.reason, undefined);
    // The task's own time starts after the wait.
    assert.ok(Date.now() - began - result.elapsedMs! >= hold - 50, `wait counted as task time: ${result.elapsedMs}`);
    assert.deepEqual([(result.agents[0] as {active?: boolean}).active, spawned, cliGate.active('codex'), freed], [undefined, 1, 0, 'pass']);

    // A stop ends the wait without a turn.
    watched = '';
    cliGate.drain('codex');
    const second = runner.run({...task, id: 'update-stop'});
    await until(() => runner.status('update-stop').reason);
    await runner.stop('update-stop');
    assert.equal((await second).status, 'stopped');
    assert.equal(spawned, 1);

    // A stop during a turn: the CLI stays held until its processes are confirmed gone.
    cliGate.open('codex');
    script = endless; freed = undefined; watched = 'update-live';
    const third = runner.run({...task, id: 'update-live'});
    await until(() => (runner.status('update-live').agents[0] as {start?: string}).start);
    assert.equal(cliGate.active('codex'), 1);
    await runner.stop('update-live');
    assert.equal((await third).status, 'stopped');
    assert.deepEqual([cliGate.active('codex'), freed], [0, 'stopped']);
  } finally {
    unwatch();
    release();
    cliGate.open('codex');
    await runner.stop('update-live').catch(() => {});
    rmSync(dir, {recursive: true, force: true});
  }
});
