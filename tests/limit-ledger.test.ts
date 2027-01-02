import childProcess, {spawnSync} from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFileSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {LimitLedger, type Limits} from '../backend/limit-ledger.js';
import {reconcile} from '../backend/agent-runner.js';

const ref = (id: string, agent = id) => ({id, agent, session: agent, model: 'claude-opus-5-6'});
if (process.argv[2] === '--ledger-fixture') {
  try {
    const child = new LimitLedger(process.argv[3], {}, 0);
    child.reserve(ref('a'), 1);
    child.start(ref('a'), 2, 11);
    process.exit(24);
  } catch (error) {
    process.exit(error instanceof Error && error.message.includes('사용') ? 23 : 1);
  }
}

const usage = (input: number) => ({input, cached: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0});
test('C52 transcript replay replaces command supplements without increasing the total',t=>{
  const {ledger:l,open}=setup(t);const command=ref('command','worker'),message=ref('message','worker');
  assert.ok(l.reserve(command,0).ok);l.start(command,1);l.complete(command,usage(0),2);
  (l as any).supplement(command,usage(100),usage(0),.01,0,2);
  assert.equal(l.check(2).tokens,100);assert.equal(l.check(2).knownUsd,.01);
  l.complete(message,usage(40),3);
  const billed=40*.000004;
  (l as any).supplement(command,usage(100),usage(40),.01,billed,3);
  assert.equal(l.check(3).tokens,100);assert.equal(l.check(3).knownUsd,.01);
  l.close();const recovered=open();recovered.complete(message,usage(40),4);
  (recovered as any).supplement(command,usage(100),usage(40),.01,billed,4);
  assert.equal(recovered.check(4).tokens,100);assert.equal(recovered.check(4).knownUsd,.01);
});
test('C52 late identified sidechain messages replace supplements across models, sync and restart',t=>{
  const {ledger:l,open}=setup(t),models=['claude-opus-5-6','claude-haiku-5-5'];
  const state={agents:[{role:'worker',key:'worker',session:'session',aliases:{},commandUsage:[{id:'command',start:10,end:20,before:[],models:Object.fromEntries(models.map(model=>[model,{usage:usage(100),usd:.01}]))}]}],past:[]} as unknown as Parameters<typeof reconcile>[1];
  for(const model of models){const c={...ref('reserve-'+model,'worker'),model};assert.ok(l.reserve(c,0).ok);l.start(c,0);l.complete(c,usage(0),1);}
  reconcile(l,state,[]);assert.equal(l.check(1).tokens,200);assert.equal(l.check(1).knownUsd,.02);
  const history=models.map((model,i)=>({session:'session',model,id:'late-'+i,at:15,source:'sidechain' as const,usage:usage(100)}));
  reconcile(l,state,history);assert.equal(l.check(2).tokens,200);assert.equal(l.check(2).knownUsd,.02);reconcile(l,state,history);assert.equal(l.check(3).tokens,200);
  l.close();const recovered=open();reconcile(recovered,state,history);assert.equal(recovered.check(4).tokens,200);assert.equal(recovered.check(4).knownUsd,.02);
});
test('C52 ambiguous history overcounts conservatively and marks partial',t=>{
  const {ledger:l}=setup(t);const c=ref('reserve','worker');l.reserve(c,0);l.start(c,0);l.complete(c,usage(0),1);
  const state={agents:[{role:'worker',key:'worker',session:'session',aliases:{},commandUsage:[{id:'command',start:10,end:20,before:[],models:{[c.model]:{usage:usage(100),usd:.01}}}]}],past:[]} as unknown as Parameters<typeof reconcile>[1];
  reconcile(l,state,[{session:'session',model:c.model,id:'unknown',usage:usage(100)}]);assert.equal(l.check(2).tokens,200);assert.equal(l.check(2).partial,true);
});
test('C52 repeated snapshots of one message cover the same supplement only once at their high water mark',t=>{
  const {ledger:l}=setup(t);const c=ref('reserve','worker');l.reserve(c,0);l.start(c,0);l.complete(c,usage(0),1);
  const state={agents:[{role:'worker',key:'worker',session:'session',aliases:{},commandUsage:[{id:'command',start:10,end:20,before:[],models:{[c.model]:{usage:usage(100),usd:.01}}}]}],past:[]} as unknown as Parameters<typeof reconcile>[1];
  const history=[40,100,40].map(input=>({session:'session',model:c.model,id:'same',at:15,source:'sidechain' as const,usage:usage(input)}));
  reconcile(l,state,history);assert.equal(l.check(2).tokens,100);assert.equal(l.check(2).knownUsd,.01);reconcile(l,state,history);assert.equal(l.check(3).tokens,100);
});
function setup(t: test.TestContext, limits: Limits = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const ledgers: LimitLedger[] = [];
  t.after(() => {
    for (const l of ledgers) l.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const file = join(dir, 'task');
  const open = () => {
    const ledger = new LimitLedger(file, limits, 0);
    ledgers.push(ledger);
    return ledger;
  };
  return {file, open, ledger: open()};
}

test('four agents and rework share one warning and a stop', t => {
  const {ledger: l, open} = setup(t, {tokens: 100});
  for (const id of ['a','b','c','d']) assert.ok(l.reserve(ref(id), 0).ok);
  for (const id of ['a','b','c','d']) {
    l.start(ref(id), 1);
    l.complete(ref(id), usage(20), 2);
    assert.equal(l.check(2).warn, id === 'd');
  }
  assert.equal(l.check(2).warn, false);
  const retry = ref('retry','a');
  assert.ok(l.reserve(retry, 3).ok);
  l.start(retry, 4);
  l.complete(retry, usage(10), 5);
  assert.equal(l.check(5).stop, 'tokens');
  l.close();
  const next = open();
  assert.equal(next.check(10).warn, false);
  assert.equal(next.check(10).tokens, 90);
  assert.equal(next.reserve(ref('e'), 10).ok, false);
});

test('growth and both pending states consume headroom', t => {
  const {ledger: l} = setup(t, {tokens: 100});
  for (const n of [10,20,15]) l.complete(ref(String(n),'a'), usage(n), 0);
  assert.ok(l.reserve(ref('r','a'), 0).ok); // 45 + 25
  assert.ok(l.reserve(ref('s','a'), 0).ok);
  assert.equal(l.reserve(ref('t','a'), 0).ok, false);
  l.start(ref('r','a'), 1, 31);
  assert.equal(l.reserve(ref('t','a'), 1).ok, false);
});

test('USD wins, counts caches once, and fails closed on missing prices', t => {
  const {ledger: l} = setup(t, {tokens: 1000, usd: 0.0001});
  const a = ref('a'), b = {...ref('b'), model: 'unpriced'};
  assert.equal(l.reserve(b, 0).ok, false);
  assert.ok(l.reserve(a, 0).ok);
  l.start(a, 0);
  l.complete(a, {...usage(0), output: 4, cacheWrite: 2, cacheWrite1h: 1, cached: 5}, 1);
  const s = l.check(1);
  assert.equal(s.tokens, 11);
  assert.equal(s.usd, 0.000094);
  assert.equal(s.stop, 'usd');
  assert.ok(s.warn);
  const other = setup(t, {usd: 1}).ledger;
  assert.ok(other.reserve(a, 0).ok);
  other.start(a, 0);
  other.complete({...a, model: b.model}, usage(1), 1);
  assert.equal(other.check(1).usd, null);
  assert.equal(other.check(1).stop, 'unknown-price');
});

test('disabled limits keep recording while task and call deadlines stand alone', t => {
  const {ledger: l} = setup(t, {tokens: null, usd: null, taskMs: 20, callMs: 5});
  const a = {...ref('a'), model: 'unpriced'};
  assert.ok(l.reserve(a, 6).ok);
  l.start(a, 7);
  assert.equal(l.check(11).stop, null);
  assert.equal(l.check(12).stop, 'call');
  l.complete(a, usage(1000000), 13);
  assert.equal(l.check(19).stop, null);
  assert.equal(l.check(20).stop, 'task');
  assert.equal(l.reserve(ref('b'), 20).ok, false);
});

test('restart preserves known input and resolves late messages only once', t => {
  const {ledger: l, open, file} = setup(t);
  const a = ref('a');
  l.reserve(a, 0);
  l.start(a, 1, 17);
  l.reserve(ref('unused'), 1);
  assert.throws(open, /사용/);
  l.close();
  appendFileSync(file, '{"torn"');
  const r = open();
  assert.equal(r.check(2).unknown, 1);
  assert.equal(r.check(2).tokens, 17);
  for (const n of [5, 30, 30, 1]) r.complete(a, usage(n), 2);
  assert.equal(r.check(2).tokens, 30);
  assert.equal(r.check(2).unknown, 0);
  assert.equal(r.check(2).partial, false);
  r.complete(ref('missing'), usage(4), 2);
  assert.equal(r.check(2).tokens, 34);
  assert.ok(r.check(2).partial);
  r.close();
  writeFileSync(file, 'broken');
  assert.throws(open, /읽/);
});

test('Codex resume uses cumulative deltas and one unknown per running agent', t => {
  const {ledger: l} = setup(t);
  const a = {...ref('a'), model: 'gpt-6.1-sol'};
  for (const [id,n] of [['a',30], ['b',30], ['c',10], ['d',45]] as const)
    l.cumulative({...a,id}, {input_tokens:n,cached_input_tokens:5,cache_write_input_tokens:0,output_tokens:2}, 1);
  assert.equal(l.check(1).tokens, 47);
  l.stopCodex([a.agent, 'second', a.agent]);
  assert.equal(l.check(1).unknown, 2);
});

test('malformed events are counted without retaining payloads', t => {
  const {ledger: l, file, open} = setup(t);
  for (const n of [-1, 0.5, 1e12, NaN, 'bad' as any])
    assert.throws(() => l.complete(ref('a'), usage(n), 1));
  assert.throws(() => l.complete(ref('a'), {...usage(3), cacheWrite1h: 1}, 1));
  assert.throws(() => l.reserve(ref('private text'), 1));
  l.unregistered();
  l.close();
  assert.ok(!readFileSync(file,'utf8').includes('private text'));
  const s = open().check(1);
  assert.equal(s.rejected, 7);
  assert.equal(s.tokens, 0);
  assert.ok(s.partial);
});

test('a second process is excluded and a crashed writer releases ownership', t => {
  const {ledger: l, open, file} = setup(t);
  // Run a fixture using this test file as the child entry point.
  const child = () => spawnSync(process.execPath, ['--import', 'tsx', 'tests/limit-ledger.test.ts', '--ledger-fixture', file],
    {stdio: 'ignore', timeout: 15000}).status;
  assert.equal(child(), 23);
  l.close();
  assert.equal(child(), 24);
  const recovered = open().check(7);
  assert.equal(recovered.tokens, 11);
  assert.equal(recovered.unknown, 1);
});

test('interrupt and recheck preserve input, time and disabled limits', t => {
  const {ledger: l, open} = setup(t, {taskMs: 10});
  const a = ref('a');
  l.reserve(a, 1);
  l.start(a, 2, 9);
  l.interrupt(a);
  l.interrupt(a);
  assert.equal(l.check(3).unknown, 1);
  assert.equal(l.check(3).tokens, 9);
  l.close();
  assert.equal(open().check(10).stop, 'task');
});

test('five first calls fit exactly and a sixth cannot reserve the same budget', t => {
  for (const limits of [{usd: 1}, {tokens: 100}]) {
    const {ledger: l} = setup(t, limits);
    for (const id of 'abcde') assert.ok(l.reserve(ref(id), 0).ok);
    assert.equal(l.reserve(ref('f'), 0).ok, false);
  }
});

test('short completion closes the call and preserves the larger input as partial', t => {
  const {ledger: l, open} = setup(t, {callMs: 5});
  const a = ref('a');
  l.reserve(a, 0);
  l.start(a, 1, 1000);
  l.complete(a, {...usage(500), output: 100}, 2);
  const s = l.check(6);
  assert.equal(s.tokens, 1000);
  assert.equal(s.stop, null);
  assert.equal(s.partial, true);
  assert.equal(s.unknown, 0);
  assert.equal(s.usd, 0.004);
  l.close();
  assert.deepEqual(open().check(7), s);
});

test('final messages only add positive token and cost differences across restarts', t => {
  const {ledger: l, open} = setup(t, {tokens: 3800, usd: 0.044});
  const a = ref('a');
  l.reserve(a, 0);
  l.start(a, 1, 1000);
  l.complete(a, {...usage(1000), output: 1}, 2);
  l.close();
  const r = open();
  for (const output of [900, 900, 1]) r.complete(a, {...usage(1000), output}, 3);
  const final = r.check(3);
  assert.equal(final.tokens, 1900);
  assert.equal(final.usd, 0.022);
  r.close();
  const next = open();
  assert.deepEqual(next.check(4), final);
  assert.ok(next.reserve(ref('next','a'), 4).ok);
});

test('correcting an earlier call recomputes growth in original order', t => {
  for (const limit of [69, 70]) {
    const {ledger: l, open} = setup(t, {tokens: limit});
    l.complete(ref('a'), usage(5), 0);
    l.complete(ref('b','a'), usage(20), 1);
    l.complete(ref('a'), usage(30), 2);
    l.close();
    assert.equal(open().reserve(ref('c','a'), 3).ok, limit === 70);
  }
});

test('updated Codex snapshot uses the same call baseline and advances the session', t => {
  const {ledger: l, open} = setup(t);
  const snap = (output_tokens: number) => ({input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens});
  l.cumulative(ref('a'), snap(1), 1);
  l.cumulative(ref('a'), snap(9), 2);
  assert.equal(l.check(2).tokens, 19);
  l.close();
  const r = open();
  r.cumulative(ref('a'), snap(10), 3);
  r.cumulative(ref('b','a'), snap(11), 4);
  assert.equal(r.check(4).tokens, 21);
  assert.equal(r.check(4).usd, 0.00026);
});

test('a live PID from a prior boot does not block recovery', t => {
  const {ledger: l, open, file} = setup(t);
  l.close();
  const dir = file + '.lock';
  mkdirSync(dir);
  writeFileSync(join(dir, process.pid + '-previous'), '0'.repeat(64));
  assert.equal(open().check(1).tokens, 0);
});

// As on a busy PC: reg.exe does not answer in time. Only Windows reads the boot id through a program.
for (const failures of [1, 2]) test(`a boot id that could not be read ${failures} time(s) is read again, and until then frees no lock`,
  {skip: process.platform !== 'win32'}, async t => {
    const {ledger: l, file} = setup(t);
    l.close();
    let reads = 0;
    const real = childProcess.execFileSync;
    const mock = t.mock.method(childProcess, 'execFileSync', ((...args: Parameters<typeof real>) => {
      if (++reads <= failures) throw new Error('timed out');
      return real(...args);
    }) as typeof real);
    syncBuiltinESMExports();
    t.after(() => {mock.mock.restore(); syncBuiltinESMExports();});
    // A copy of the module that has read nothing yet.
    const {LimitLedger: Fresh} = await import(new URL('../backend/limit-ledger.ts?unread-' + failures, import.meta.url).href);
    const dir = file + '.lock', holder = join(dir, process.pid + '-previous');
    mkdirSync(dir);
    writeFileSync(holder, '0'.repeat(64));
    // While it is unread the live PID keeps the lock.
    for (let attempt = 0; attempt < failures; attempt++) {
      assert.throws(() => new Fresh(file, {}, 0), /PID .*확인.*[.]lock.*삭제/);
      assert.deepEqual(readdirSync(dir), [process.pid + '-previous']);
    }
    const ledger = new Fresh(file, {}, 0);
    assert.equal(ledger.check(1).tokens, 0);
    // The lock written now carries the id too.
    assert.match(readFileSync(join(dir, readdirSync(dir)[0]!), 'utf8'), /^[a-f0-9]{64}$/);
    ledger.close();
  });

test('clock changes preserve live ownership and give safe PID reuse instructions', t => {
  const {open, file} = setup(t);
  const dir = file + '.lock', before = readdirSync(dir);
  t.mock.method(Date, 'now', () => 0);
  assert.throws(open, new RegExp('PID ' + process.pid + '.*확인.*[.]lock.*삭제'));
  assert.deepEqual(readdirSync(dir), before);
});

test('token and USD corrections keep independent high-water marks', t => {
  const {ledger: l, open} = setup(t);
  const a = ref('a');
  l.complete(a, usage(100), 0);
  l.complete(a, {...usage(0), output: 50}, 1);
  assert.equal(l.check(1).tokens, 100);
  assert.equal(l.check(1).usd, 0.001);
  l.complete(a, usage(200), 2);
  l.close();
  const final = open().check(3);
  assert.equal(final.tokens, 200);
  assert.equal(final.usd, 0.001);
});

test('older locks with no boot identity retain a live owner', t => {
  const {ledger: l, open, file} = setup(t);
  l.close();
  const dir = file + '.lock';
  mkdirSync(dir);
  writeFileSync(join(dir, process.pid + '-legacy'), '');
  assert.throws(open, /PID .*확인.*[.]lock.*삭제/);
});
