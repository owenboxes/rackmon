import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {AccountBlocks, decideAccount, accountName, type Block} from '../backend/account-switch.js';
import {runCli} from '../backend/agent-runner-cli.js';

const accounts = ['one', 'two', 'three'].map(s => ({id: 'account:'+s, agent: 'claude' as const}));
const now = 1_800_000_000_000;
const blocked = (account: string, resetAt?: number): Block => ({account, agent: 'claude', at: now, resetAt, reason: 'limit'});
const decide = (extra: Partial<Parameters<typeof decideAccount>[0]> = {}) => decideAccount({
  accounts, current: accounts[0].id, enabled: true, blocks: [], readings: {}, ...extra,
}, () => now);

test('A1/A2 unknown and stale readings stay; only fresh 100 percent switches', () => {
  assert.equal(decide().kind, 'stay');
  for (const at of [now-600_001, now+1]) assert.equal(decide({readings: {
    'account:one': {at, five_hour: {percent: 100, resetAt: now+1000}},
  }}).kind, 'stay');
  for (const key of ['five_hour', 'seven_day']) {
    const result = decide({readings: {'account:one': {at: now-600_000, [key]: {percent: 100, resetAt: now+1000}}}});
    assert.equal(result.kind, 'switch');
    if (result.kind === 'switch') assert.equal(result.account, 'account:two');
  }
  assert.equal(decide({readings: {'account:one': {at: now, five_hour: {percent: 99}}}}).kind, 'stay');
});

test('A3/A4 list order, unknown reset, multiple windows and expired resets never bounce', () => {
  const blocks = [blocked('account:one', now+1000), blocked('account:two')];
  const result = decide({blocks});
  assert.equal(result.kind, 'switch');
  if (result.kind === 'switch') assert.equal(result.account, 'account:three');
  assert.equal(decide({blocks: [blocked('account:one', now)]}).kind, 'stay');
  const waiting = decide({blocks: [...blocks, blocked('account:three', now+500)]});
  assert.equal(waiting.kind, 'wait');
  if (waiting.kind === 'wait') assert.equal(waiting.until, now+500);
  const unknown = decide({blocks: accounts.map(a => blocked(a.id))});
  assert.equal(unknown.kind, 'wait');
  if (unknown.kind === 'wait') assert.equal(unknown.until, now+18_000_000);
  // A block without a reset time ends five hours after it was recorded.
  assert.equal(decide({blocks: [{...blocked('account:one'), at: now-18_000_000}]}).kind, 'stay');
  assert.equal(decide({blocks: [{...blocked('account:one'), at: now-17_999_999}]}).kind, 'switch');
  const both = decide({readings: {'account:one': {at: now, five_hour: {percent: 100, resetAt: now-1}, seven_day: {percent: 100}}}});
  assert.equal(both.kind, 'switch');
});

test('A5 switching defaults off and gives an explicit stop reason on a confirmed limit', () => {
  const result = decide({enabled: false, blocks: [blocked('account:one')]});
  assert.equal(result.kind, 'stay');
  if (result.kind === 'stay') {assert.equal(result.blocked, true); assert.match(result.reason!, /꺼져/);}
});

test('B1 account names have one fixed mapping and reject arbitrary secret names', () => {
  assert.equal(accountName('account:claude-account-1'), 'aw-claude-account-1');
  for (const id of ['alias', 'account:../private', 'account:sk-private']) assert.throws(() => accountName(id), /계정/);
});

test('D2/E shared durable blocks merge concurrent writers and contain only safe fields', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-switch-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'blocks.json');
  const a = new AccountBlocks(file), b = new AccountBlocks(file);
  await Promise.all(accounts.map((account, i) => (i%2?a:b).block(blocked(account.id, now+1000+i))));
  assert.equal(new AccountBlocks(file).read().length, 3);
  await a.block({...blocked('account:one'), private: 'private-secret'} as Block);
  assert.equal(a.read().find(r => r.account === 'account:one')?.resetAt, now+1000);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private|aw-claude|@|token|home/i);
});

test('D2 separate processes cannot lose each other’s blocked accounts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-switch-process-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'blocks.json');
  const code = "import {AccountBlocks} from './backend/account-switch.ts'; const [file,id]=process.argv.slice(1); await new AccountBlocks(file).block({account:id,agent:'claude',at:1,reason:'limit'});";
  await Promise.all(accounts.map(a => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import','tsx','--input-type=module','-e',code,file,a.id], {stdio: 'ignore', windowsHide: true});
    child.once('error', reject).once('close', code => code === 0 ? resolve() : reject(Error('child failed')));
  })));
  assert.deepEqual(new Set(new AccountBlocks(file).read().map(b => b.account)), new Set(accounts.map(a => a.id)));
});

test('A2/B5 CLI limit shapes are explicit, reset values are seconds, unknown failures remain failures', async () => {
  for (const [cli, event, expected, reset] of [
    ['claude', {type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'five_hour',resetsAt:1900000000}}, true, 1900000000000],
    ['claude', {type:'assistant',error:'rate_limit'}, true, undefined],
    ['claude', {type:'assistant',error:'authentication_failed'}, false, undefined],
    ['claude', {type:'assistant',error:'unknown_failure'}, false, undefined],
    ['codex', {method:'turn/completed',params:{threadId:'session',turn:{id:'turn',status:'failed',error:{codexErrorInfo:'usageLimitExceeded'}}}}, true, undefined],
    ['codex', {method:'turn/completed',params:{threadId:'session',turn:{id:'turn',status:'failed',error:{codexErrorInfo:'other'}}}}, false, undefined],
  ] as const) {
    let limited = false, resetAt: number | undefined, login = false;
    const child = Object.assign(new EventEmitter(), {stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});
    const emit = (value: unknown) => child.stdout.write(JSON.stringify(value)+'\r\n');
    const result = runCli({cli,model:cli==='claude'?'claude-haiku-4-5':'gpt-6-luna',initial:'session',prompt:'x',signal:new AbortController().signal,
      ready:()=>{},rate:()=>{},window:()=>{},measure:()=>{},begin:()=>{},finalUsage:()=>{},allow:()=>true,warning:()=>{},
      limit:t=>{limited=true;resetAt=t;},loginFailed:()=>{login=true;},launch:()=>child});
    if (cli === 'claude') {
      emit({type:'system',subtype:'init',session_id:'session'}); emit(event);
      emit({type:'result',session_id:'session',is_error:true});
    } else {
      emit({id:2,result:{thread:{id:'session'}}});emit({id:3,result:{turn:{id:'turn'}}});emit(event);
    }
    assert.equal(await result,false); assert.equal(limited,expected); assert.equal(resetAt,reset);
    assert.equal(login,cli==='claude' && 'error' in event && event.error==='authentication_failed');
  }
});

// Manually invoked only. Two paid Claude turns; no Codex calls or extra verification sandbox.
// Patch verification is stubbed because this experiment covers the real turn/session path.
export async function liveAccountSwitch() {
  const {Sandbox} = await import('../backend/sandbox.js');
  const {SandboxTools} = await import('../backend/sandbox-tools.js');
  const {Admission} = await import('../backend/admission.js');
  const {openGuard, recoverAgents} = await import('../backend/guest-guard.js');
  const {TeamRunner} = await import('../backend/agent-runner.js');
  const {readHistory} = await import('../backend/agent-runner-history.js');
  const {registeredAccounts} = await import('../backend/account-switch.js');
  const {randomUUID} = await import('node:crypto');
  const ids = ['account:claude-account-1','account:claude-account-2'];
  const names = await registeredAccounts();
  assert.ok(ids.every(id => names.includes(accountName(id))), 'register both configured accounts first');
  const dir = mkdtempSync(join(tmpdir(), 'aw-switch-live-'));
  const box = new Sandbox(dir);
  const tools = new SandboxTools(join(process.cwd(),'data','sandbox-tools'), {
    exec: box.exec.bind(box), execRoot: box.execRoot.bind(box),
    prepare: async () => {throw Error('existing verified Linux tool cache required');},
  });
  const admission = new Admission(dir, name => box.status(name));
  const word = 'cedar'+randomUUID().replaceAll('-','').slice(0,8);
  let created = '', calls = 0, remembered = false;
  const sessions: string[] = [], selected: string[] = [];
  const run = (child: ReturnType<typeof box.execRoot>) => new Promise<void>((resolve,reject) => {
    child.stdout.resume();child.stderr.resume();child.stdin.end();
    child.once('error',reject).once('close',code => code === 0 ? resolve() : reject(Error('setup failed')));
  });
  try {
    await tools.prepare(process.cwd());
    const runner = new TeamRunner(join(dir,'teams'), {
      admission, accounts: registeredAccounts,
      box: {create: async (name,size,kind) => {const result=await box.create(name,size,kind);created=result;return result;},
        start:box.start.bind(box),stop:box.stop.bind(box),remove:box.remove.bind(box)},
      tools, recover: name => recoverAgents(box,name),history:name=>readHistory(box,name),
      open: async (name,hashes,alert) => {
        const guard = await openGuard(box,name,hashes,alert);
        return {...guard,start:(agent,cli,args,account) => {
          if (++calls > 4 || cli !== 'claude') throw Error('live call budget exceeded');
          selected.push(ids.find(id=>accountName(id)===account)!);
          const child=guard.start(agent,cli,[...args,'--tools','','--setting-sources',''],account);
          let buffer='';
          child.stdout.on('data',chunk=>{
            buffer+=chunk.toString();const lines=buffer.split(/\r?\n/);buffer=lines.pop()!;
            for(const line of lines) {let event;try{event=JSON.parse(line);}catch{continue;}
              if(event.type==='result') {sessions.push(event.session_id);if(calls>1)remembered=typeof event.result==='string'&&event.result.includes(word);}
            }
          });
          return child;
        }};
      },
      files: task => ({
        put: name=>run(box.execRoot(name,['/bin/sh','-c','mkdir -p /tmp/aw/main && chown agent:agent /tmp/aw/main'])),
        collect:async()=>Buffer.from(JSON.stringify([task.base,['note','100644','YQ==']])),
        check:async()=>({ok:true,hash:'live-turn-check'}),apply:()=>{},restore:()=>{},diff:()=>({files:[],diff:''}),
      }),
    });
    const task = {id:'task:account-switch-live',team:'team:account-switch-live',tenant:'tenant:account-switch-live',
      base:'a'.repeat(40),owns:['note'],check:['true'],accounts:ids,accountSwitch:{claude:true},
      size:{cpus:2,memoryGB:2},teamsRunning:1,limits:{callMs:120000,taskMs:300000},
      agents:[{role:'role:lead',cli:'claude' as const,model:'claude-haiku-4-5',
        prompt:'Do not use tools. Remember the word '+word+'. Reply only READY.'}]};
    const first=await runner.run(task); assert.equal(first.status,'pass');
    await new AccountBlocks(join(dir,'teams','account-blocks.dat')).block({account:ids[0],agent:'claude',at:Date.now(),reason:'limit'});
    task.agents[0].prompt='Without tools, reply only with the word I asked you to remember earlier.';
    const second=await runner.run(task,true); assert.equal(second.status,'pass');
    assert.equal(first.agents[0].session,second.agents[0].session);
    assert.deepEqual(selected,ids);assert.equal(calls,2);assert.ok(remembered);
    assert.equal(new Set(sessions).size,1);assert.equal(second.switches?.length,1);
    return {calls,accounts:selected,sameSession:true,remembered:true,cpus:2,memoryGB:2,verification:'turn path only'};
  } finally {
    try {if(created) {await box.remove(created,true);assert.equal(await box.status(created),'absent');}}
    finally {rmSync(dir,{recursive:true,force:true});}
  }
}
