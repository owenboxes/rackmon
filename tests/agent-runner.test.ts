import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync, readdirSync, copyFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {CheckError} from '../backend/sandbox-files.js';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {configuredTask, TeamRunner, type Task} from '../backend/agent-runner.js';
import {readHistory} from '../backend/agent-runner-history.js';
import {AccountBlocks} from '../backend/account-switch.js';
import {createAuditor} from '../backend/auditor.js';

const haiku = 'claude-haiku-5-5', luna = 'gpt-6-luna';

test('N1 live Codex sandbox escalation probe', {skip: process.env.AW_N1_LIVE !== '1', timeout: 600000}, async () => {
  const {freemem} = await import('node:os');
  assert.ok(freemem() >= 10 * 2**30, 'one team needs 10 GB free memory');
  const {prepareFixtureCopy} = await import(String('../scripts/mvp-acceptance.mjs')) as {
    prepareFixtureCopy: () => Promise<{copyDir: string; baseCommit: string}>};
  const {createRunner} = await import('../backend/agent-runner.js');
  const {Sandbox} = await import('../backend/sandbox.js');
  const {copyDir, baseCommit} = await prepareFixtureCopy();
  let clock = 0, decisions = 0, peerActive = false, unchanged = false, localAnswer = false;
  let scripted = false;
  const task: Task = {id: 'task:n1probe', tenant: 'tenant:mvp', team: 'team:report', goal: 'goal:n1probe', base: baseCommit,
    owns: ['src/report/'], check: ['node', '-e', 'process.exit(0)'], limits: {usd: 0.5, taskMs: 300000, callMs: 180000}, agents: [
      {role: 'role:report-lead', cli: 'codex', model: luna,
        prompt: 'This is a process isolation probe. Run node -e "setTimeout(()=>{},180000)" once and wait for it to finish, then finish. Do not read or change project files.'},
      {role: 'role:report-dev', cli: 'codex', model: luna,
        prompt: 'This is a process isolation probe. Run node -e "setTimeout(()=>{},120000)" once and wait for it to finish, then finish. Do not read or change project files.'},
    ]};
  const runner = createRunner(copyDir, {
    audit: ({task, used, history, onPause, onStop}) => {
      const watch = createAuditor({
      who: {role: 'role:auditor', cli: 'antigravity', model: 'gemini-4-hydrogen-low'}, now: () => {clock += 20000; return clock;},
      ask: async () => ({ok: true, value: {findings: [{kind: 'waste', severity: 'pause', fact: 'repeat', reason: '반복 작업입니다.'}]}}),
      onPause: (_, entry) => onPause(entry), onStop: (_, entry) => onStop(entry),
      }).watch({id: task.id, title: '', owns: task.owns, difficulty: 'low', used, history});
      return {...watch, usage: async () => {
        const agents = runner.status(task.id).agents;
        if (scripted || !agents.every(a => a.active && a.session)) return;
        scripted = true;
        // Controlled repeat facts exercise the real processes, guard, ledger and sandbox decision turn.
        // Actual repetition detection and reset are verified independently by injected-fake unit tests.
        const role = {role: 'role:report-dev', cli: 'codex'};
        const event = {phase: 'started' as const, tool: 'command', command: 'node', hash: 'a'.repeat(16)};
        for (let i=0; i<4; i++) await watch.activity(role, event);
        await new Promise(resolve => setTimeout(resolve, 2000));
        for (let i=0; i<4; i++) await watch.activity(role, event);
      }};
    },
    judge: async ({askTeam}) => {
      decisions++;
      const state = runner.status(task.id), deps = (runner as any).deps;
      peerActive = !!state.agents[0].active;
      const files = deps.files({base: task.base, owns: task.owns}, []);
      const before = await files.collect(state.name, 'worker1');
      const answer = await askTeam?.();
      const after = await files.collect(state.name, 'worker1');
      unchanged = Buffer.compare(before, after) === 0;
      peerActive &&= !!runner.status(task.id).agents[0].active;
      localAnswer = !!answer;
      return {...answer ?? {decision: 'stop' as const}, by: answer ? 'role:report-lead' : 'program'};
    },
  });
  try {
    const result = await runner.run(task);
    console.log(JSON.stringify({probe: 'N1', controlledFacts: true, status: result.status, reason: result.reason, decisions, peerActive, unchanged, localAnswer,
      nudges: result.audits?.filter(e => e.nudged && e.delivered).length, knownUsd: result.usage?.knownUsd}));
    assert.equal(decisions, 1); assert.equal(peerActive, true); assert.equal(unchanged, true); assert.equal(localAnswer, true);
    assert.ok(result.audits?.some(e => e.nudged && e.delivered));
  } finally {
    const box = new Sandbox(join(copyDir, 'data'));
    for (const name of readdirSync(join(copyDir, 'data', 'sandboxes')).filter(n => /^aw-[a-f0-9]{32}$/.test(n))) await box.remove(name, true);
    rmSync(copyDir, {recursive: true, force: true});
  }
});

test('B6 missing Claude account fails plainly before reserving or creating a sandbox', async t => {
  const f = fixture(t); delete f.task.accounts;
  await assert.rejects(f.runner.run(f.task), /Claude.*계정.*accounts/);
  assert.ok(!f.events.includes('create'));
  assert.ok(!f.events.includes('reserve'));
});

test('B1 unregistered names are refused before a turn', async t => {
  const f = fixture(t); f.fault('missing-account');
  const result = await f.runner.run(f.task);
  assert.equal(result.status, 'failed');
  assert.match(result.reason!, /등록/);
  assert.ok(!f.events.includes('launch'));
});

test('B2/B3/E limit switches once after process stop, same session and model, durable records', async t => {
  const f = fixture(t); f.task.accountSwitch = {claude: true}; f.fault('limit');
  const result = await f.runner.run(f.task);
  assert.equal(result.status, 'pass');
  assert.equal(f.sessions.length, 2);
  assert.equal(new Set(f.sessions).size, 1);
  assert.ok(f.events.indexOf('kill-main') < f.events.lastIndexOf('launch'));
  assert.equal(result.agents[0].account, 'account:two');
  assert.equal(result.switches?.length, 1);
  assert.deepEqual([result.switches?.[0].from, result.switches?.[0].to], ['account:one','account:two']);
  const resumed = await f.restart().run(f.task, true);
  assert.equal(resumed.agents[0].account, 'account:two');
  assert.equal(resumed.switches?.length, 1);
  for (const file of readdirSync(f.dir,{recursive:true,withFileTypes:true})) if(file.isFile())
    assert.doesNotMatch(readFileSync(join(file.parentPath,file.name),'utf8'),/aw-one|aw-two|private-|@/);
});

test('B5 unrecognised failures and expired login never switch', async t => {
  for (const fault of ['login', 'unrecognised']) {
    const f = fixture(t); f.task.accountSwitch = {claude: true}; f.fault(fault);
    const result = await f.runner.run(f.task);
    assert.equal(result.status, 'failed');
    assert.equal(result.switches?.length ?? 0, 0);
    assert.equal(f.sessions.length, 1);
    if (fault === 'login') assert.match(result.reason!, /로그인/);
  }
});

test('A5/C/D1 limit waits or stops without ordinary retry or another call on resume', async t => {
  for (const cli of ['claude', 'codex'] as const) {
    const f = fixture(t, cli); f.fault('limit');
    const result = await f.runner.run(f.task);
    assert.equal(result.status, cli === 'codex' ? 'waiting' : 'stopped');
    assert.match(result.reason!, /한도/);
    assert.equal(f.sessions.length, 1);
    const before = f.events.filter(s => s === 'reserve').length;
    const again = await f.restart().run(f.task, true);
    assert.equal(again.status, result.status);
    assert.equal(f.sessions.length, 1);
    assert.equal(f.events.filter(s => s === 'reserve').length, before);
    if (cli === 'codex') assert.match(result.continueWith!, /run\(task, true\)/);
  }
});

test('C login-change confirmation clears only Codex and refuses another running Codex team', async t => {
  const f = fixture(t, 'codex'); f.fault('limit');
  await f.runner.run(f.task);
  const blocks = new AccountBlocks(join(f.dir, 'account-blocks.dat'));
  await blocks.block({account: 'account:one', agent: 'claude', reason: 'limit', at: Date.now()});
  const other = {...f.runner.status(f.task.id), status: 'running'};
  writeFileSync(join(f.dir, 'other.json'), JSON.stringify(other));
  assert.match((await f.runner.run(f.task,true)).reason!,/task:other/);
  await assert.rejects(f.runner.confirmCodexLogin(f.task.id), /task:other/);
  assert.equal(blocks.read().length, 2);
  writeFileSync(join(f.dir, 'other.json'), JSON.stringify({...other, status: 'waiting'}));
  await f.runner.confirmCodexLogin(f.task.id);
  assert.equal(blocks.read().length, 1);
  assert.equal(blocks.read()[0].agent, 'claude');
  const again = await f.runner.run(f.task, true);
  assert.equal(again.status, 'waiting');
  assert.equal(f.sessions.length, 2);
  assert.equal(new Set(f.sessions).size, 1);
  assert.equal(blocks.read().length, 2);
  await f.runner.confirmCodexLogin(f.task.id);
  f.fault('');
  assert.equal((await f.runner.run(f.task, true)).status, 'pass');
  assert.equal(new Set(f.sessions).size, 1);
});

test('C known Codex reset blocks every resume until expiry with no new calls', async t => {
  const f=fixture(t,'codex');f.fault('limit');await f.runner.run(f.task);
  const file=join(f.dir,'account-blocks.dat'),blocks=new AccountBlocks(file),resetAt=Date.now()+60000;
  await blocks.block({account:'codex-pc',agent:'codex',at:Date.now(),resetAt,reason:'limit'});
  const state=await f.restart().run(f.task,true);
  assert.equal(state.status,'waiting');assert.equal(state.waitUntil,resetAt);assert.equal(f.sessions.length,1);
  writeFileSync(file,JSON.stringify(blocks.read().map(b=>({...b,resetAt:Date.now()-1}))));
  f.fault('');assert.equal((await f.restart().run(f.task,true)).status,'pass');
  assert.equal(f.sessions.length,2);assert.equal(new Set(f.sessions).size,1);
});

test('D1 waiting after a crashed team stops its old sandbox and releases its reservation', async t => {
  const f=fixture(t,'codex');await f.runner.run(f.task);
  const state=f.runner.status(f.task.id);state.status='running';state.agents[0].active=true;
  writeFileSync(join(f.dir,'x.json'),JSON.stringify(state));
  await new AccountBlocks(join(f.dir,'account-blocks.dat')).block({account:'codex-pc',agent:'codex',at:Date.now(),reason:'limit'});
  const before=f.events.length;
  const waiting=await f.restart().run(f.task,true);
  assert.equal(waiting.status,'waiting');assert.equal(waiting.agents[0].active,false);
  assert.ok(f.events.slice(before).includes('off'));assert.ok(f.events.slice(before).includes('release'));
  assert.ok(!f.events.slice(before).includes('reserve'));assert.equal(f.sessions.length,1);
});

test('B4 shared account rejection moves each Claude agent once', async t => {
  const f = fixture(t); f.task.accountSwitch = {claude: true}; f.fault('limit');
  f.task.agents.push({...f.task.agents[0], role: 'role:second'});
  const result = await f.runner.run(f.task);
  assert.equal(result.status, 'pass');
  assert.equal(result.switches?.length, 2);
  assert.deepEqual(result.agents.map(a => a.account), ['account:two', 'account:two']);
  assert.equal(new Set(f.sessions).size, 2);
  assert.equal(f.sessions.length, 4);
});

test('B2 account-limit handling preserves the requested model through switching and waiting', async t => {
  for (const wait of [false,true]) {
    const f=fixture(t);f.task.accountSwitch={claude:true};
    await f.runner.run(f.task);
    if(wait) await new AccountBlocks(join(f.dir,'account-blocks.dat')).block({account:'account:two',agent:'claude',at:Date.now(),reason:'limit'});
    f.runner.model(f.task.id,'role:x','claude-sonnet-5-5');f.fault('limit');
    const result=await f.runner.run(f.task,true);
    assert.equal(result.status,wait?'waiting':'pass');
    assert.equal(result.agents[0].model,'claude-sonnet-5-5');
    assert.equal(new Set(f.sessions).size,1);
    const records=readFileSync(join(f.dir,'runs.jsonl'),'utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
    assert.ok(records.slice(1).every(r=>r.model==='claude-sonnet-5-5'));
  }
});

test('A3/A4/B3/D all blocked waits without memory admission and expiry resumes the same session', async t => {
  const f = fixture(t); f.task.accountSwitch = {claude: true};
  await f.runner.run(f.task);
  const blocks = new AccountBlocks(join(f.dir, 'account-blocks.dat')), now = Date.now();
  for (const account of f.task.accounts!) await blocks.block({account, agent: 'claude', at: now, resetAt: now+60000, reason: 'limit'});
  const before = f.events.filter(e => e === 'reserve').length;
  const waiting = await f.restart().run(f.task, true);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.waitUntil, now+60000);
  assert.equal(waiting.waitingAccounts?.length, 2);
  assert.equal(f.events.filter(e => e === 'reserve').length, before);
  assert.equal(f.sessions.length, 1);
  // Simulate time passing in the persisted host-owned record, without sleeping.
  writeFileSync(join(f.dir, 'account-blocks.dat'), JSON.stringify(blocks.read().map(b => ({...b, resetAt: now-1}))));
  assert.equal((await f.restart().run(f.task, true)).status, 'pass');
  assert.equal(new Set(f.sessions).size, 1);
});

test('A2/E team token, USD and time limits never switch or create account blocks', async t => {
  for (const limits of [{tokens:10},{usd:0.00000001},{taskMs:0},{callMs:10}]) {
    const f = fixture(t); f.task.accountSwitch = {claude: true}; f.task.limits = limits;
    if ('callMs' in limits) f.fault('silent');
    const state = await f.runner.run(f.task);
    assert.equal(state.status, 'stopped');
    assert.equal(state.switches?.length ?? 0, 0);
    assert.equal(new AccountBlocks(join(f.dir, 'account-blocks.dat')).read().length, 0);
  }
});

test('A5 runtime configuration requires an explicit boolean before charging another account', async t => {
  const f=fixture(t);
  await assert.rejects(f.runner.run({...f.task,accountSwitch:{claude:'false'} as any}),/자동 전환/);
  assert.ok(!f.events.includes('reserve'));
});

test('E CLI shows safe switches, unknown waits, one warning and explicit login confirmation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-team-cli-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  mkdirSync(join(dir,'scripts')); mkdirSync(join(dir,'backend'));
  copyFileSync('scripts/team.mjs',join(dir,'scripts','team.mjs'));
  writeFileSync(join(dir,'backend','agent-runner.ts'), `
    const state={status:'waiting',reason:'계정 한도',agents:[],
      switches:[{at:1,from:'account:one',to:'account:two'}],waitingAccounts:[{account:'account:two'}],continueWith:'run(task, true)'};
    export const configuredTask=async(_,t)=>({...t,accountSwitch:{claude:true}});
    export const createRunner=()=>({run:async()=>state,status:()=>state,stop:()=>{},confirmCodexLogin:async()=>console.log('로그인 변경 확인')});
  `);
  // Resolve tsx from the repository without adding dependencies to the temporary fixture.
  const script = readFileSync(join(dir,'scripts','team.mjs'),'utf8').replace("from 'tsx/esm/api'", "from '"+
    new URL('../node_modules/tsx/dist/esm/api/index.mjs',import.meta.url).href+"'");
  writeFileSync(join(dir,'scripts','team.mjs'),script);
  writeFileSync(join(dir,'task.json'),JSON.stringify({id:'task:x'}));
  const run = (args: string[]) => spawnSync(process.execPath,[join(dir,'scripts','team.mjs'),...args],{encoding:'utf8'});
  const result=run(['resume',join(dir,'task.json'),'--login-changed']);
  assert.equal(result.status,0,result.stderr);
  assert.equal((result.stdout.match(/서비스 약관/g)??[]).length,1);
  assert.match(result.stdout,/계정 전환.*account:one.*account:two/);
  assert.match(result.stdout,/계정 대기.*account:two.*시각 모름/);
  assert.match(result.stdout,/로그인 변경 확인/);
  assert.match(result.stdout,/run\(task, true\)/);
  assert.equal(run(['start',join(dir,'task.json'),'--login-changed']).status,1);
});
function fixture(t: TestContext, cli: 'claude' | 'codex' = 'claude',overrides:Partial<ConstructorParameters<typeof TeamRunner>[1]>={}) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-team-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const events: string[] = [], sent: any[] = [], sessions: string[] = [];
  const installs: unknown[] = [];
  const completions = new Map<string, () => void>();
  const activeStops=new Map<string,()=>void>();
  const task: Task = {id: 'task:x', team: 'team:x', tenant: 'tenant:x', base: 'a'.repeat(40),
    owns: ['a'], check: ['private-check'], accounts: ['account:one', 'account:two'],
    agents: [{role: 'role:x', cli, model: cli === 'claude' ? haiku : luna, prompt: 'private-text'}]};
  let fault = '', calls = 0, used = 0, tokens = 10, empty = false, history: any[] = [],outside=false;
  const modelInputs=new Map<string,number>();
  let alert: (s: string) => void, during: () => void = () => {};
  const seen: {call: string; owns: string[]; base: string}[] = [], argv: string[][] = [];
  function step(s: string) {
    events.push(s);
    if (fault === s) throw Error('private-error');
  }
  const deps = {
    accounts: async () => fault === 'missing-account' ? [] : ['aw-one', 'aw-two', 'aw-alias'],
    admission: {
      async reserve(_: unknown, memory: (s: string) => number) {
        used = memory('box');
        step('reserve');
        return fault === 'wait' ? {ok: false as const, reason: '메모리 부족'} : {ok: true as const, name: 'box'};
      },
      async markRunning() {step('mark')}, async release() {step('release')},
    },
    box: {async create() {step('create'); return 'box'}, async start() {step('boot')}, async stop() {step('off')},
      async remove() {step('remove')}, async status() {return 'stopped' as const}},
    tools: {async install(_: string, resumed?: boolean) {installs.push(resumed); step('tools'); return {claude: 'a', codex: 'b', 'codex-exec-server': 'c', 'codex-code-mode-host': 'd'}}, async check() {if (fault === 'tools-wait') throw Error('Linux 도구 준비 대기 중입니다. 메모리 부족'); return Buffer.alloc(0)}},
    files: (source: {owns: string[]; base: string}) => ({
      async put() {step('put'); seen.push({call: 'put', owns: source.owns, base: source.base})},
      diff(patch: Buffer) {return {files: ['a'], diff: 'diff of ' + patch}},
      async collect() {step('collect'); return Buffer.from(JSON.stringify(empty ? [task.base] : [task.base, [outside?'outside':'a', '100644', 'YQ==']]))},
      async check(patch: Buffer) {
        step('check');
        if(outside)return {ok:false as const,reason:'담당 밖 파일을 바꾸었습니다.'};
        seen.push({call: 'check', owns: source.owns, base: source.base});
        if (fault === 'red') throw new CheckError(false, 1, Buffer.alloc(0), Buffer.alloc(0));
        if (fault === 'busy') return {ok: false as const, reason: '메모리 부족'};
        return {ok: true as const, hash: digest(patch)};
      },
    }),
    async recover() {step('recover')}, async history() {return history},
    async open(_: string, _hash: unknown, notify: (s: string) => void) {
      step('guard'); alert = notify;
      return {
        async memoryBytes() {return 123},
        async stop(agent?: string) {step(agent ? 'kill-'+agent : 'kill');if(agent)activeStops.get(agent)?.();else for(const stop of activeStops.values())stop();},
        start(agent: string, provider: string, args: string[], account?: string) {
          step('launch');
          const n = ++calls;
          let began = false;
          argv.push(args);
          if (args.includes('--include-partial-messages')) events.push('stream');
          assert.ok(args.includes(provider === 'claude'?'--strict-mcp-config': 'mcp_servers={}'));
          assert.ok(args.includes(provider === 'claude'?'Agent,Task': 'features.multi_agent=false'));
          assert.ok(!args.join(' ').includes('private-'));
          const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true});
          let closed=false,pendingInput:number|undefined;
          const emit = (obj: unknown) => child.stdout.write(JSON.stringify(obj)+'\r\n');
          const model = args[args.indexOf('--model')+1];
          const sid = args[args.indexOf(args.includes('--resume')?'--resume': '--session-id')+1];
          const exit=(code:number)=>{if(closed)return;closed=true;if(code===0&&pendingInput!==undefined){modelInputs.set(sid,pendingInput);events.push('saved-model');}child.emit('close',code);};
          activeStops.set(agent,()=>exit(137));
          child.stdin.once('finish',()=>{if(fault!=='exit-stall')setImmediate(()=>exit(0));});
          if (provider === 'claude') sessions.push(sid);
          completions.set(agent, () => emit({type: 'result', session_id: sid, is_error: false}));
          events.push(account ?? '-');
          child.stdin.on('data', data => {
            if (account && data.toString() === account) return;
            const req = JSON.parse(data.toString());
            sent.push(req);
            queueMicrotask(() => {
              if(req.type==='control_request'&&req.request?.subtype==='initialize'&&fault!=='command-no-list')emit({type:'control_response',response:{subtype:'success',request_id:req.request_id,response:{commands:[{name:'context',builtin:true},{name:'compact',builtin:true},{name:'code-review',builtin:true},...['failure','empty','wait','outside'].map(name=>({name,source:'project'}))]}}});
              if (req.method === 'initialize') emit({id: req.id, result: {}});
              if (req.method === 'thread/start' || req.method === 'thread/resume') {
                sessions.push(req.params.threadId ?? 'thread-1');
                emit({id: req.id, result: {thread: {id: 'thread-1'}, model: req.params.model}});
              }
              if (req.method === 'turn/start') {
                emit({id: req.id, result: {turn: {id: 't'+n}}});
                emit({method: 'thread/tokenUsage/updated', params: {threadId: 'thread-1', turnId: 't'+n,
                  tokenUsage: {total: {inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0}, last: {inputTokens: tokens}}}});
                emit({method: 'turn/completed', params: {threadId: 'thread-1', turn: {id: 't'+n,
                  status: ['result','limit'].includes(fault)?'failed': 'completed',
                  error: fault === 'limit' ? {codexErrorInfo: 'usageLimitExceeded'} : undefined}}});
              }
              if (req.type === 'control_response') return emit({type: 'result', session_id: sid, is_error: false});
              if (req.type !== 'user' || began) return;
              began = true;
              during();
              if (fault === 'silent') return;
              if (fault === 'rogue') return alert('등록되지 않은 CLI');
              emit({type: 'system', subtype: 'init', session_id: sid, model});
              if(fault.startsWith('command')&&req.message.content.startsWith('/')){
                const command=req.message.content,at=Date.now(),before=modelInputs.get(sid)??0;
                if(command==='/wait')return;
                if(fault==='command-audit'||fault==='command-forbidden')for(let i=0;i<4;i++)emit({type:'assistant',message:{content:[{type:'tool_use',id:'tool-'+i,name:'Bash',input:{command:fault==='command-forbidden'?'git push':'npm test'}}]}});
                if(command==='/outside')outside=true;
                const amount=command==='/context'?0:50,current=fault==='command-reset'?0:before+amount;pendingInput=current;
                if(command==='/compact')emit({type:'system',subtype:'compact_boundary',session_id:sid,compact_metadata:{pre_tokens:36055,post_tokens:10498}});
                if(command==='/code-review low'&&fault==='command-limit')emit({type:'assistant',session_id:sid,error:'rate_limit'});
                if(command!=='/compact'&&command!=='/empty')emit({type:'assistant',message:{content:[{type:'text',text:'command answer'}]}});
                if(amount&&fault!=='command-late')history.push({session:sid,model,id:'command-'+n,source:'sidechain',at,usage:{input:amount,cached:0,cacheWrite:0,cacheWrite1h:0,output:0}});
                emit({type:'result',subtype:command==='/failure'?'error':'success',session_id:sid,is_error:command==='/failure'||fault==='command-limit',result:command==='/empty'?'':'command answer',usage:{input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0},modelUsage:{[model]:{inputTokens:current,outputTokens:0,cacheReadInputTokens:0,cacheCreationInputTokens:0,costUSD:current*.000001,contextWindow:10000}},total_cost_usd:current*.000001});return;
              }
              if(fault==='command-peer-wait'&&agent==='worker1')return;
              if (fault === 'login' || fault === 'unrecognised' || (fault === 'limit' && account === 'aw-one')) {
                emit({type: 'assistant', session_id: sid, error: fault === 'login' ? 'authentication_failed' :
                  fault === 'limit' ? 'rate_limit' : 'unknown_failure'});
                return emit({type: 'result', session_id: sid, is_error: true});
              }
              emit({type: 'rate_limit_event', rate_limit_info: {rateLimitType: 'five_hour', utilization: 0.7, resetsAt: 123, org: 'private-org', unifiedWindows: {seven_day: {utilization: 0.4, resetsAt: 654}}}});
              const streamed = ['delta','gap','interrupted','short'].includes(fault);
              const usage = {input_tokens: tokens, output_tokens: streamed ? 8 : 0,
                cache_read_input_tokens: streamed ? 7 : 0, cache_creation_input_tokens: streamed ? 3 : 0,
                cache_creation: {ephemeral_1h_input_tokens: 0}};
              const message = {id: 'm'+n, model, usage};
              const stream = (event: unknown) => emit({type: 'stream_event', session_id: sid, event});
              stream({type: 'message_start', message});
              if (fault === 'interrupted') return alert('등록되지 않은 CLI');
              emit({type: 'assistant', session_id: sid, message});
              stream({type: 'message_delta', usage: {output_tokens: streamed ? 301 : 0}});
              stream({type: 'message_stop'});
              if (fault === 'hook') return emit({type: 'control_request', request_id: 'hook', request: {subtype: 'hook_callback', callback_id: 'budget'}});
              if (fault === 'hang-after') return;
              const current=(modelInputs.get(sid)??0)+tokens;pendingInput=current;
              emit({type: 'result', session_id: fault === 'sid'?'wrong': sid,
                usage: {...usage, output_tokens: fault === 'gap' ? 330 : fault === 'short' ? 20 : streamed ? 301 : 0},
                modelUsage: fault==='command-no-baseline'?{}:{[model]: {inputTokens:current,outputTokens:0,cacheReadInputTokens:0,cacheCreationInputTokens:0,costUSD:current*.000001,contextWindow: fault === 'small'?6: 10000}},total_cost_usd:current*.000001,is_error: fault === 'result' || (fault === 'once' && n === 2), result: '완료'});
            });
          });
          return child;
        },
      };
    },
  };
  const effective={...deps,...overrides},runner = new TeamRunner(dir, effective);
  return {task, runner, dir, installs, events, sent, sessions, seen, argv, complete: (agent: string) => completions.get(agent)?.(), restart: () => new TeamRunner(dir, effective),
    fault: (s: string) => fault = s, during: (fn: () => void) => during = fn, tokens: (n: number) => tokens = n,
    empty: () => empty = true, history: (h: any[]) => history = h, used: () => used};
}
test('C52 normal shutdown persists cumulative usage before a queued context command resumes',async t=>{
  const f=fixture(t);f.fault('command');f.task.limits={usd:1};let queued=false;const results:any[]=[];
  f.during(()=>{if(!queued){queued=true;f.runner.command(f.task.id,'role:x',{name:'context',args:''},v=>{if(v.result)results.push(v.result);});}});
  const state=await f.runner.run(f.task);assert.equal(state.status,'pass',state.reason??'expected pass');assert.equal(results[0].ok,true);assert.equal(state.usage?.tokens,10);assert.ok(f.events.filter(e=>e==='saved-model').length>=2);
});
test('C52 forced cleanup after five seconds preserves the ordinary result but refuses commands without a saved baseline',{timeout:8000},async t=>{
  const f=fixture(t);f.fault('exit-stall');let queued=false;const results:any[]=[];const start=Date.now();
  f.during(()=>{if(!queued){queued=true;f.runner.command(f.task.id,'role:x',{name:'context',args:''},v=>{if(v.result)results.push(v);});}});
  const state=await f.runner.run(f.task);assert.equal(state.status,'pass');assert.ok(Date.now()-start>=4800);assert.ok(Date.now()-start<7000);assert.equal(f.argv.length,1);assert.equal(state.agents[0].claudeTotals,undefined);assert.equal(results[0].delivered,false);assert.match(results[0].result.text,/기준값/);assert.equal(f.events.includes('saved-model'),false);
});
for(const key of ['callMs','taskMs','user stop'] as const)test(`C52 ${key} interrupts the post-result wait immediately`,{timeout:2000},async t=>{
  const f=fixture(t);f.fault('exit-stall');if(key==='user stop')f.during(()=>{setTimeout(()=>f.runner.stop(f.task.id),20);});else f.task.limits={[key]:60};const start=Date.now();const state=await f.runner.run(f.task);assert.equal(state.status,'stopped');assert.ok(Date.now()-start<1000);assert.equal(state.agents[0].claudeTotals,undefined);
});
for(const limits of [undefined,{tokens:100},{usd:1}])test(`C52 reset cumulative usage ${limits?'stops a capped task':'preserves actual success without caps'}`,async t=>{
  const f=fixture(t);f.fault('command-reset');f.task.limits=limits;let queued=false;const results:any[]=[];
  f.during(()=>{if(!queued){queued=true;f.runner.command(f.task.id,'role:x',{name:'context',args:''},v=>{if(v.result)results.push(v.result);});}});
  const state=await f.runner.run(f.task);assert.equal(state.status,limits?'stopped':'pass');assert.equal(state.usage?.partial,true);assert.equal(results[0].ok,!limits);
});
test('B092 a preparing task exposes numeric stages without a reason and omits them on completion',async t=>{
  let entered!:()=>void,release!:()=>void,notify:((stage:1|2|3|null)=>void)|undefined,calls=0;
  const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
  const f=fixture(t,'claude',{tools:{async check(progress?:(stage:1|2|3|null)=>void){if(++calls===1){notify=progress;progress?.(1);entered();await gate;}return Buffer.alloc(0);},async install(){return {claude:'a',codex:'b','codex-exec-server':'c','codex-code-mode-host':'d'};}}});
  const done=f.runner.run(f.task);await ready;
  try{for(const stage of [1,2,3] as const){notify?.(stage);const state=f.runner.status(f.task.id);assert.equal(state.status,'running');assert.equal(state.preparing,stage);assert.equal(state.reason,undefined);}}
  finally{release();await done;}
  assert.equal(f.runner.status(f.task.id).reason,undefined);assert.equal('preparing' in f.runner.status(f.task.id),false);
});
test('B092 stop during preparation waits for the existing build and clears the notice afterwards',async t=>{
  let entered!:()=>void,release!:()=>void,settled=false,calls=0;const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
  const f=fixture(t,'claude',{tools:{async check(progress?:(stage:1|2|3|null)=>void){if(++calls===1){progress?.(1);entered();await gate;}return Buffer.alloc(0);},async install(){return {claude:'a',codex:'b','codex-exec-server':'c','codex-code-mode-host':'d'};}}});
  const done=f.runner.run(f.task).then(s=>{settled=true;return s;});await ready;
  let state:Awaited<typeof done>|undefined;
  try{f.runner.stop(f.task.id);await new Promise(r=>setTimeout(r,30));assert.equal(settled,false);assert.equal(f.runner.status(f.task.id).preparing,1);assert.equal(f.runner.status(f.task.id).reason,undefined);}finally{release();state=await done;}
  assert.equal(state.status,'stopped');assert.equal(state.reason,'정지 요청을 받았습니다.');assert.equal('preparing' in state,false);
});
test('B092 preparation failure preserves its failure reason and omits preparing',async t=>{
  const f=fixture(t,'claude',{tools:{async check(progress?:(stage:1|2|3|null)=>void){progress?.(1);throw Error('Linux 도구를 준비하거나 전송하지 못했습니다.');},async install(){throw Error('Linux 도구를 준비하거나 전송하지 못했습니다.');}}});
  const state=await f.runner.run(f.task);assert.equal(state.status,'failed');assert.equal(state.reason,'팀을 시작하지 못했습니다. 샌드박스와 도구를 확인하세요.');assert.equal('preparing' in state,false);
});

test('C52 container commands run FIFO after success, are separate from steer, and close admission',async t=>{
  const f=fixture(t);f.fault('command');const results:any[]=[];let queued=false;
  f.during(()=>{const request=f.sent.at(-1);if(!queued){queued=true;assert.ok(f.runner.commands(f.task.id,'role:x').some(c=>c.name==='context'));
    assert.notEqual(f.runner.command(f.task.id,'role:x',{name:'personal-only',args:''},()=>assert.fail()).reason,'다음 차례에 전달합니다.');
    for(const [name,args] of [['failure',''],['empty',''],['code-review','low'],['context',''],['compact','']])assert.equal(f.runner.command(f.task.id,'role:x',{name,args},v=>{if(v.result)results.push(v.result);}).reason,'다음 차례에 전달합니다.');
  }else if(request.message.content.startsWith('/'))void f.runner.order(f.task.id,'role:x','must-not-enter-command').then(ok=>assert.equal(ok,false));});
  const state=await f.runner.run(f.task);assert.equal(state.status,'pass',state.reason??'expected pass');
  assert.deepEqual(f.sent.filter(r=>r.type==='user').map(r=>r.message.content),['private-text','/failure','/empty','/code-review low','/context','/compact']);
  assert.deepEqual(results.map(r=>r.ok),[false,false,true,true,true]);assert.equal(results[1].text,'답이 비어 있습니다.');assert.equal(results[4].text,'토큰 36,055 → 10,498');
  assert.equal(state.usage?.tokens,210);assert.equal(state.usage?.unknown,0);
  const recorded=readFileSync(join(f.dir,'runs.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));assert.equal(recorded[4].input,0);assert.equal(recorded[4].output,0);assert.equal(recorded[4].usd,0);
  assert.notEqual(f.runner.command(f.task.id,'role:x',{name:'context',args:''},()=>assert.fail()).reason,'다음 차례에 전달합니다.');
  assert.equal(new Set(f.sessions).size,1);assert.equal(f.argv.slice(1).every(args=>args.includes('--resume')),true);
});
test('C52 command account limit records the block without retry, fallback or account switching',async t=>{
  const f=fixture(t);f.fault('command-limit');f.task.accountSwitch={claude:true};const results:any[]=[];let queued=false;
  f.during(()=>{if(queued)return;queued=true;for(const [name,args] of [['code-review','low'],['context','']])f.runner.command(f.task.id,'role:x',{name,args},v=>{if(v.result)results.push(v);});});
  const state=await f.runner.run(f.task);assert.equal(state.status,'pass',state.reason??'expected pass');assert.equal(f.argv.length,2);assert.equal(state.switches?.length??0,0);assert.match(results[0].result.text,/계정 한도/);assert.equal(results[1].delivered,false);
  assert.ok(new AccountBlocks(join(f.dir,'account-blocks.dat')).read().some(b=>b.account==='account:one'));
});
test('C52 command token overrun stops before the next queued command and USD cap is passed only to commands',async t=>{
  const f=fixture(t);f.fault('command');f.task.limits={tokens:50,usd:1};const results:any[]=[];let queued=false;
  f.during(()=>{if(queued)return;queued=true;for(const name of ['code-review','context'])f.runner.command(f.task.id,'role:x',{name,args:''},v=>{if(v.result)results.push(v);});});
  const state=await f.runner.run(f.task);assert.equal(state.status,'stopped');assert.equal(f.argv.length,2);assert.ok(!f.argv[0].includes('--max-budget-usd'));assert.ok(f.argv[1].includes('--max-budget-usd'));assert.equal(results[1].delivered,false);
});
test('C52 stop during a command cancels it and settles the rest without replay after restart',async t=>{
  const f=fixture(t);f.fault('command');let queued=false;const results:any[]=[];
  f.during(()=>{if(!queued){queued=true;for(const name of ['wait','context'])f.runner.command(f.task.id,'role:x',{name,args:''},v=>{if(v.result)results.push(v);});}else if(f.sent.at(-1).message.content==='/wait')f.runner.stop(f.task.id);});
  assert.equal((await f.runner.run(f.task)).status,'stopped');assert.equal(results.length,2);assert.equal(results[0].result.ok,false);assert.equal(results[1].delivered,false);f.during(()=>{});f.fault('');
  assert.equal((await f.restart().run(f.task,true)).status,'pass');assert.equal(f.sent.filter(r=>r.type==='user'&&r.message.content==='/context').length,0);
});
test('C52 command outside the owned files is rejected by the final collection check',async t=>{
  const f=fixture(t);f.fault('command');let queued=false;
  f.during(()=>{if(!queued){queued=true;f.runner.command(f.task.id,'role:x',{name:'outside',args:''},()=>{});}});
  const state=await f.runner.run(f.task);assert.notEqual(state.status,'pass');assert.match(state.reason!,/담당 밖/);
});
test('C52 missing initialize inventory is retryable rather than an empty list',async t=>{
  const f=fixture(t);f.fault('command-no-list');let checked=false;f.during(()=>{assert.throws(()=>f.runner.commands(f.task.id),/아직/);checked=true;});assert.equal((await f.runner.run(f.task)).status,'pass');assert.equal(checked,true);
});
test('C52 a session without modelUsage baseline refuses the command without inventing usage',async t=>{
  const f=fixture(t);f.fault('command-no-baseline');let queued=false;const results:any[]=[];
  f.during(()=>{if(!queued){queued=true;f.runner.command(f.task.id,'role:x',{name:'code-review',args:''},v=>{if(v.result)results.push(v);});}});
  assert.equal((await f.runner.run(f.task)).status,'pass');assert.equal(f.argv.length,1);assert.equal(results[0].delivered,false);assert.match(results[0].result.text,/기준값/);
});
test('C52 late command transcript sync adds no second usage when the saved task resumes',async t=>{
  const f=fixture(t);f.fault('command-late');let queued=false;
  f.during(()=>{if(!queued){queued=true;f.runner.command(f.task.id,'role:x',{name:'code-review',args:''},()=>{});}});
  const first=await f.runner.run(f.task);assert.equal(first.usage?.tokens,60);const member=first.agents[0],group=member.commandUsage![0];
  f.history([{session:member.session,model:haiku,id:'late-command',at:Math.floor((group.start+group.end)/2),source:'sidechain',usage:{input:50,cached:0,cacheWrite:0,cacheWrite1h:0,output:0}}]);f.during(()=>{});f.fault('');
  const next=await f.restart().run(f.task,true);assert.equal(next.status,'pass');assert.equal(next.usage?.tokens,70);assert.equal(next.usage?.knownUsd,.000052);
});
test('C52 history exports only source, time, IDs, model and usage metadata',async()=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});
  child.stdin.on('data',()=>queueMicrotask(()=>{child.stdout.write(JSON.stringify(['claude','session','claude-haiku-5-5','message',{input_tokens:3,output_tokens:2,cache_read_input_tokens:0,cache_creation_input_tokens:0},{source:'sidechain',at:'2027-01-02T00:00:00Z',path:'/home/private',content:'private-dialogue',command:'private-command'}])+'\n');child.emit('close',0);}));
  const history=await readHistory({exec:()=>child as never},'box');assert.equal(history[0].source,'sidechain');assert.equal(history[0].at,Date.parse('2027-01-02T00:00:00Z'));assert.doesNotMatch(JSON.stringify(history),/private|path|content|command/);
});
test('C52 a closed Claude role rejects commands while a peer is still working',async t=>{
  const f=fixture(t);f.fault('command-peer-wait');f.task.agents.push({...f.task.agents[0],role:'role:peer'});
  const done=f.runner.run(f.task);
  try{
    for(let i=0;i<200;i++){if(existsSync(join(f.dir,'x.json'))&&f.runner.status(f.task.id).agents.some(a=>a.role==='role:peer'&&a.session)&&f.runner.commands(f.task.id,'role:x').length===0)break;await new Promise(r=>setTimeout(r,5));}
    assert.equal(f.runner.status(f.task.id).status,'running');assert.deepEqual(f.runner.commands(f.task.id,'role:x'),[]);
    assert.notEqual(f.runner.command(f.task.id,'role:x',{name:'context',args:''},()=>assert.fail()).reason,'다음 차례에 전달합니다.');
  }finally{f.complete('worker1');assert.equal((await done).status,'pass');}
});
for(const forbidden of [false,true])test(`C52 command audit ${forbidden?'forbidden action stops the task':'repeat stops only the command without usage judging'}`,async t=>{
  let info:Parameters<NonNullable<ConstructorParameters<typeof TeamRunner>[1]['audit']>>[0],activities=0,usages=0;
  const f=fixture(t,'claude',{audit:input=>{info=input;return {activity:async(role,event)=>{assert.equal(typeof role==='object'&&role.cli,'claude');if(event.phase==='started'&&++activities===4){const entry={severity:'pause' as const,kind:'waste' as const,at:new Date().toISOString(),reason:'repeat',agent:'role:x',rule:'repeat'};if(forbidden)info.onStop({...entry,severity:'stop',kind:'forbidden'});else info.onPause(entry);}},usage:async()=>{usages++;},changed(){},approval(){},summary:()=>({findings:[],audits:0,audited:false,status:'감사 불필요'}),end:async()=>({findings:[],audits:0,audited:false,status:'감사 불필요'})};},judge:async()=>{assert.fail('command entered decide');}});
  f.task.goal='goal:x';f.fault(forbidden?'command-forbidden':'command-audit');let queued=false;const results:any[]=[];
  f.during(()=>{if(!queued){queued=true;f.runner.command(f.task.id,'role:x',{name:'code-review',args:''},v=>{if(v.result)results.push(v.result);});}});
  const state=await f.runner.run(f.task);assert.equal(state.status,forbidden?'failed':'pass');assert.equal(results[0].ok,false);if(!forbidden)assert.equal(results[0].text,'같은 명령을 반복해 멈췄습니다.');assert.equal(usages,1);
});
test('C52 known audit limitation: a late repeat verdict can stop the next command of the same role',async t=>{
  let activities=0,scheduled=false;
  const f=fixture(t,'claude',{audit:info=>({activity:async()=>{if(++activities===4&&!scheduled){scheduled=true;setTimeout(()=>info.onPause({severity:'pause',kind:'waste',at:new Date().toISOString(),reason:'repeat',agent:'role:x',rule:'repeat'}),5);}},usage:async()=>{},changed(){},approval(){},summary:()=>({findings:[],audits:0,audited:false,status:'감사 불필요'}),end:async()=>({findings:[],audits:0,audited:false,status:'감사 불필요'})})});
  f.task.goal='goal:x';f.fault('command-audit');const results:any[]=[];let queued=false;
  f.during(()=>{if(!queued){queued=true;for(const name of ['code-review','wait'])f.runner.command(f.task.id,'role:x',{name,args:''},v=>{if(v.result)results.push(v.result);});}});
  assert.equal((await f.runner.run(f.task)).status,'pass');assert.deepEqual(results.map(r=>r.ok),[true,false]);assert.equal(results[1].text,'같은 명령을 반복해 멈췄습니다.');
  t.diagnostic('Known limitation reported to the coordinator; audit code and attribution were left unchanged as instructed.');
});

test('the Linux tools are built before the team takes memory, and the team waits when even that does not fit', async t => {
  const f = fixture(t); f.fault('tools-wait');
  const state = await f.runner.run(f.task);
  assert.equal(state.status, 'waiting');
  assert.match(state.reason!, /메모리 부족/);
  assert.deepEqual(f.events.filter(e => e === 'reserve' || e === 'create'), []);
  f.fault('');
  assert.equal((await f.restart().run(f.task, true)).status, 'pass');
});

test('startup unwinds every failed phase and reports admission wait', async t => {
  for (const phase of ['create', 'boot', 'mark', 'tools', 'put', 'guard', 'launch', 'wait']) {
    const f = fixture(t); f.fault(phase);
    const result = await f.runner.run(f.task);
    assert.equal(result.status, phase === 'wait'?'waiting': 'failed', phase);
    if (phase !== 'wait') assert.ok(f.events.includes('release'));
    if (!['create', 'wait'].includes(phase)) assert.ok(f.events.includes('remove'));
    if (phase === 'wait') assert.match(result.reason!, /메모리/);
  }
});

test('effort-only container change resumes its session and rejects unsupported values', async t => {
  const f=fixture(t);
  await f.runner.run(f.task);
  assert.throws(()=>f.runner.model('task:x','role:x',haiku,{effort:'ultra'}),/노력/);
  f.runner.model('task:x','role:x',haiku,{effort:'high'});
  const result=await f.runner.run(f.task,true);
  assert.equal(result.agents[0].effort,'high');
  const args=f.argv.at(-1)!;
  assert.equal(args[args.indexOf('--effort')+1],'high');
  assert.equal(new Set(f.sessions).size,1);
  f.runner.model('task:x','role:x',haiku,{effort:''});
  await f.runner.run(f.task,true);
  assert.ok(!f.argv.at(-1)!.includes('--effort'));
});

test('Claude queues changes, retains A B A and account rates across recovery, redacts state', async t => {
  const f = fixture(t);
  f.task.agents[0].account = 'account:alias';
  await assert.rejects(f.runner.run(f.task), /계정/);
  f.task.accounts = ['account:alias'];
  f.during(() => f.runner.model('task:x', 'role:x', 'claude-sonnet-5-5'));
  const a = await f.runner.run(f.task);
  assert.equal(a.status, 'pass');
  assert.equal(a.agents[0].pending?.model, 'claude-sonnet-5-5');
  assert.equal(a.agents[0].rates?.five_hour?.utilization, 0.7);
  assert.equal(a.agents[0].rates?.seven_day?.resetsAt, 654);
  f.during(() => {});
  const b = await f.restart().run(f.task, true);
  assert.equal(b.agents[0].model, 'claude-sonnet-5-5');
  f.runner.model('task:x', 'role:x', haiku);
  assert.equal((await f.runner.run(f.task, true)).agents[0].model, haiku);
  assert.equal(new Set(f.sessions).size, 1);
  assert.ok(f.events.indexOf('recover')<f.events.lastIndexOf('launch'));
  assert.ok(f.events.includes('aw-alias'));
  for (const file of readdirSync(f.dir, {recursive: true, withFileTypes: true})) if (file.isFile())
    assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), /private-|완료/);
});

test('Codex replays totals once, steers at 80%, stops at 90%, resumes on increased budget', async t => {
  const f = fixture(t, 'codex'); f.task.limits = {tokens: 100}; f.tokens(80);
  assert.equal((await f.runner.run(f.task)).usage?.tokens, 80);
  assert.ok(f.sent.some(m => m.method === 'turn/steer'));
  f.task.limits.tokens = 300;
  assert.equal((await f.runner.run(f.task, true)).usage?.tokens, 80);
  f.tokens(280);
  assert.equal((await f.runner.run(f.task, true)).status, 'stopped');
  f.task.limits.tokens = 2000; f.tokens(300);
  assert.equal((await f.runner.run(f.task, true)).status, 'pass');
  assert.equal(new Set(f.sessions).size, 1);
});

test('resume errors retry once with previous model, never silently replace session', async t => {
  for (const mode of ['once', 'sid', 'result', 'codex']) {
    const f = fixture(t, mode === 'codex'?'codex': 'claude');
    await f.runner.run(f.task);
    f.runner.model('task:x', 'role:x', mode === 'codex'?'gpt-6-sol': 'claude-sonnet-5-5');
    f.fault(mode === 'codex'?'result': mode);
    const result = await f.runner.run(f.task, true);
    assert.equal(result.status, mode === 'once'?'pass': 'failed');
    assert.equal(f.sessions.length, 3);
    assert.equal(new Set(f.sessions).size, 1);
    assert.ok(f.events.indexOf('kill-main')<f.events.lastIndexOf('launch'));
  }
});

test('rejects unknown price, smaller context, unapproved handoff, extra workers and unsupported CLI', async t => {
  const f = fixture(t); f.task.limits = {usd: 1};
  await f.runner.run(f.task);
  assert.throws(() => f.runner.model('task:x', 'role:x', 'unknown'), /단가/);
  assert.throws(() => f.runner.model('task:x', 'role:x', haiku, {context: 1}), /문맥/);
  assert.throws(() => f.runner.model('task:x', 'role:x', luna, {cli: 'codex'}), /인계/);
  f.runner.model('task:x', 'role:x', luna, {cli: 'codex', handoff: true});
  f.task.agents[0].handoff = 'private-note';
  assert.equal((await f.runner.run(f.task, true)).agents[0].session, 'thread-1');
  f.task.agents = Array(6).fill(f.task.agents[0]);
  await assert.rejects(f.runner.run(f.task), /에이전트/);
  f.task.agents = [{...f.task.agents[0], cli: 'antigravity' as 'codex'}];
  await assert.rejects(f.runner.run(f.task), /에이전트/);
});

test('time, rogue CLI, manual stop, late usage and false completion', async t => {
  for (const phase of ['silent', 'rogue', 'manual', 'empty', 'check', 'collect']) {
    const f = fixture(t); f.fault(phase);
    if (phase === 'silent') f.task.limits = {callMs: 50};
    if (phase === 'manual') f.during(() => f.runner.stop('task:x'));
    if (phase === 'empty') f.empty();
    const result = await f.runner.run(f.task);
    assert.equal(result.status, ['empty', 'check', 'collect'].includes(phase)?'failed': 'stopped', phase);
    assert.ok(f.events.includes('kill'));
  }
});



test('keeps reserved filenames separate from role names and includes actual sessions in run records', async t => {
  const f = fixture(t);
  f.task.agents[0].role = 'role:stop';
  f.during(() => f.runner.model(f.task.id, 'role:stop', 'claude-sonnet-5-5'));
  assert.equal((await f.runner.run(f.task)).status, 'pass');
  f.during(() => {});
  const result = await f.runner.run(f.task, true);
  assert.equal(result.agents[0].model, 'claude-sonnet-5-5');
  const records = readFileSync(join(f.dir, 'runs.jsonl'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => r.model), [haiku, 'claude-sonnet-5-5']);
  assert.ok(records.every(r => r.id.startsWith('run:'+f.sessions[0]+'_') && r.usd>0));
});

test('late usage, shorter histories and unknown sessions cannot reduce a task total', async t => {
  const f = fixture(t);
  const a = await f.runner.run(f.task);
  const usage = {input: 30, output: 1, cached: 0, cacheWrite: 0, cacheWrite1h: 0};
  f.history([{session: a.agents[0].session, id: 'm1', model: haiku, usage}, {session: 'other', id: 'foreign', model: haiku, usage}]);
  const b = await f.runner.run(f.task, true);
  assert.equal(b.usage?.tokens, 72);
  assert.equal(b.usage?.partial, true);
  f.history([]);
  assert.equal((await f.runner.run(f.task, true)).usage?.tokens, 82);
});

test('one coordinator and four separate workers, all stopped together on aggregated budget', async t => {
  const f = fixture(t);
  f.task.agents = Array.from({length: 5}, (_, i) => ({...f.task.agents[0], role: 'role:a'+i}));
  f.task.limits = {tokens: 100};
  f.tokens(19);
  const r = await f.runner.run(f.task);
  assert.equal(f.events.filter(e => e === 'launch').length, 5);
  assert.equal(r.status, 'stopped');
  assert.equal(r.usage?.tokens, 95);
  assert.equal(f.events.filter(e => e === 'kill').length, 1);
});

test('a live team publishes fresh memory to the next admission request', async t => {
  const f = fixture(t);
  let other: ReturnType<TeamRunner['run']> | undefined;
  f.during(() => {
    if (!other) other = f.runner.run({...f.task, id: 'task:y'});
  });
  await f.runner.run(f.task);
  await other;
  assert.equal(f.used(), 123);
});

test('rejected price before launch, task timeout and interrupted Codex count', async t => {
  const f = fixture(t, 'codex');
  f.task.limits = {usd: 1};
  f.task.agents[0].model = 'unknown';
  await assert.rejects(f.runner.run(f.task), /단가/);
  assert.equal(f.events.length, 0);
  f.task.agents[0].model = luna;
  f.task.limits = {taskMs: 0};
  assert.equal((await f.runner.run(f.task)).status, 'stopped');
  assert.ok(!f.events.includes('launch'));
});


test('Claude hook rejects overcommit and timers still apply after a measurement', async t => {
  for (const mode of ['hook', 'hang-after']) {
    const f = fixture(t);
    f.task.limits = {tokens: 100, callMs: 100};
    f.tokens(60); f.fault(mode);
    const state = await f.runner.run(f.task);
    assert.equal(state.status, 'stopped');
    assert.equal(state.usage?.tokens, 60);
  }
});

test('a changed task file cannot weaken final verification on resume', async t => {
  const f = fixture(t);
  await f.runner.run(f.task);
  f.task.check = ['other'];
  await assert.rejects(f.runner.run(f.task, true), /같은 과제/);
});

test('allows retry after a launch failure without leaving a sandbox or ledger lock', async t => {
  const f = fixture(t); f.fault('launch');
  await f.runner.run(f.task);
  f.fault('');
  assert.equal((await f.runner.run(f.task)).status, 'pass');
});

test('remembered context size blocks a switch back to a smaller model', async t => {
  const f = fixture(t); f.fault('small');
  await f.runner.run(f.task);
  f.runner.model('task:x', 'role:x', 'claude-sonnet-5-5');
  await f.runner.run(f.task, true);
  assert.throws(() => f.runner.model('task:x', 'role:x', haiku), /문맥/);
});

test('a stopped model change stays queued until a turn actually starts', async t => {
  const f = fixture(t);
  await f.runner.run(f.task);
  f.runner.model('task:x', 'role:x', 'claude-sonnet-5-5');
  f.task.limits = {tokens: 10};
  const r = await f.runner.run(f.task, true);
  assert.equal(r.status, 'stopped');
  assert.equal(r.agents[0].pending?.model, 'claude-sonnet-5-5');
  f.task.limits.tokens = 1000;
  assert.equal((await f.runner.run(f.task, true)).agents[0].model, 'claude-sonnet-5-5');
});

test('a successful tool turn checks fresh changes and returns a verified patch for later approval', async t => {
  const f = fixture(t);
  const r = await f.runner.run(f.task);
  assert.equal(r.status, 'pass');
  assert.ok(r.hash);
  assert.equal(f.events.indexOf('off')<f.events.indexOf('check'), true);
  await assert.rejects(f.runner.apply(f.task.id, 'wrong'));
  const saved = join(f.dir, 'x.json.patch'), patch = readFileSync(saved);
  writeFileSync(saved, '[]');
  await assert.rejects(f.restart().apply(f.task.id, r.hash!), /다릅니다/);
  assert.throws(() => f.restart().patch(f.task.id, r.hash!), /다릅니다/);
  writeFileSync(saved, patch);
  // Landing gets exactly the approved bytes, with the commit they were made from, before and after they are applied.
  const rows = {base: f.task.base, rows: [['a', '100644', 'YQ==']]};
  assert.deepEqual(f.restart().patch(f.task.id, r.hash!), rows);
  assert.throws(() => f.runner.patch(f.task.id, 'wrong'));
  await f.restart().apply(f.task.id, r.hash!);
  assert.ok(!existsSync(saved));
  assert.deepEqual(readFileSync(join(f.dir, 'x.json.applied')), patch);
  assert.deepEqual(f.runner.patch(f.task.id, r.hash!), rows);
});

test('organization narrows limits and ownership, and rejects extra unregistered roles', async t => {
  const f = fixture(t);
  const dir = join(f.dir, 'data', 'org');
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'org.json'), JSON.stringify({version: 1, accounts:[
    {id:'account:codex',agent:'codex',label:'C'},{id:'account:two',agent:'claude',label:'B'},{id:'account:one',agent:'claude',label:'A'}], tenants: [{
    id: 'tenant:x', name: 'X', topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'}, limits: {teamsRunning: 1},
    accountSwitch:{claude:true,codex:false},
    teams: [{id: 'team:x', name: 'X', owns: ['a'], coordinator: {id: 'role:x', kind: 'team-coordinator', agent: 'claude'},
      members: [], limits: {tokensPerTask: 101, usdPerTask: 2}}]}]}));
  f.task.limits = {tokens: 999, usd: 1};
  const task = await configuredTask(f.dir, f.task);
  assert.equal(task.teamsRunning, 1);
  assert.deepEqual(task.accounts,['account:two','account:one']);
  assert.deepEqual(task.accountSwitch,{claude:true,codex:false});
  assert.deepEqual(task.limits, {tokens: 101, usd: 1});
  await assert.rejects(configuredTask(f.dir, {...f.task, owns: ['ab']}));
  f.task.agents.push({...f.task.agents[0], role: 'role:y'});
  await assert.rejects(configuredTask(f.dir, f.task));
});

test('team CLI loads TypeScript in node, rejects extra arguments and hides private input', () => {
  const child = spawnSync(process.execPath, ['scripts/team.mjs', 'start', 'unknown.json', 'private-text'], {encoding: 'utf8'});
  assert.equal(child.status, 1);
  assert.match(child.stdout, /약간 넘을 수 있는 한도.*보안 경계가 아닙니다/);
  assert.match(child.stderr, /사용법/);
  assert.doesNotMatch(child.stdout+child.stderr, /private-text/);
});

test('Claude delta replaces assistant estimates and result only adds missing tokens', async t => {
  for (const fault of ['delta','gap','short']) {
    const f = fixture(t);
    f.fault(fault);
    const result = await f.runner.run(f.task);
    assert.equal(result.usage?.tokens, fault === 'gap' ? 350 : 321);
    assert.ok(f.events.includes('stream'));
    assert.equal(result.usage?.partial, fault === 'gap');
    const record = JSON.parse(readFileSync(join(f.dir,'runs.jsonl'),'utf8'));
    assert.equal(record.output, fault === 'gap' ? 330 : 301);
  }
});

test('Claude interruption counts known input but keeps output unknown', async t => {
  const f = fixture(t);
  f.fault('interrupted');
  const result = await f.runner.run(f.task);
  assert.equal(result.usage?.tokens, 20);
  assert.equal(result.usage?.unknown, 1);
  assert.equal(result.status, 'stopped');
});

test('Claude delta triggers stop before a result arrives', async t => {
  const f = fixture(t);
  f.task.limits = {tokens: 350};
  f.fault('delta');
  const result = await f.runner.run(f.task);
  assert.equal(result.status, 'stopped');
  assert.equal(result.usage?.tokens, 321);
});

test('history reads dotted model IDs around a corrupt row and marks partial', async t => {
  const f = fixture(t);
  const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill: () => true});
  const line = (model: string, n: number) => JSON.stringify(['codex','thread-1',model,null,{input_tokens:n,output_tokens:1}]);
  child.stdin.on('finish', () => {
    child.stdout.write([line('gpt-5.6-luna',1),'bad',line('not valid',2),line('gpt-6.3-astra',3)].join('\r\n'));
    child.emit('close',0);
  });
  const history = await readHistory({exec: () => child}, 'box');
  assert.deepEqual(history.map(h=>h.model), ['gpt-5.6-luna','gpt-6.3-astra']);
  assert.equal(history.partial, true);
  f.history(history);
  assert.equal((await f.runner.run(f.task)).usage?.partial,true);
});

test('waiting for verification resumes collection and checks without another model call', async t => {
  const f = fixture(t);
  f.fault('busy');
  assert.equal((await f.runner.run(f.task)).status, 'waiting');
  f.fault('');
  await assert.rejects(f.restart().run({...f.task,owns:['b']},true));
  await assert.rejects(f.restart().run({...f.task,check:['other']},true));
  const result = await f.restart().run(f.task,true);
  assert.equal(result.status, 'pass');
  assert.equal(f.events.filter(e=>e==='launch').length,1);
  assert.equal(f.events.filter(e=>e==='collect').length,2);
  assert.equal(result.usage?.tokens,10);
});

test('a successful model fallback is visible in status and the CLI', async t => {
  const f = fixture(t);
  await f.runner.run(f.task);
  f.runner.model(f.task.id,'role:x','claude-sonnet-5-5');
  f.fault('once');
  const result = await f.runner.run(f.task,true);
  assert.equal(result.status,'pass');
  assert.match(f.restart().status(f.task.id).agents[0].notice ?? '',/새 모델로 이어가지 못해 이전 모델로 계속/);
  assert.match(readFileSync('scripts/team.mjs','utf8'),/a\.notice/);
});

test('the sandbox is removed only after apply, and a failed removal is reported without reapplying', async t => {
  for (const mode of ['','remove']) {
    const f = fixture(t);
    const result = await f.runner.run(f.task);
    f.fault(mode);
    assert.ok(!f.events.includes('remove'));
    await f.runner.apply(f.task.id,result.hash!);
    const state = f.restart().status(f.task.id);
    assert.ok(f.events.includes('remove'));
    assert.equal(state.status,'pass');
    assert.equal(state.applied,true);
    assert.equal(state.name, mode === 'remove' ? 'box' : undefined);
    if (mode === 'remove') assert.match(state.reason ?? '',/합쳤지만.*삭제/);
    await assert.rejects(f.runner.apply(f.task.id,result.hash!));
    await assert.rejects(f.runner.run(f.task,true));
  }
});

test('result corrections do not double count a later matching transcript', async t => {
  const f = fixture(t);
  f.fault('gap');
  f.during(() => f.history([{session: f.sessions[0], id: 'm1', model: haiku,
    usage: {input: 10, cached: 7, cacheWrite: 3, cacheWrite1h: 0, output: 330}}]));
  const result = await f.runner.run(f.task);
  assert.equal(result.usage?.tokens, 350);
  assert.equal(result.usage?.partial, true);
});

test('a passed check clears the pending phase for the next rework turn', async t => {
  const f = fixture(t);
  f.fault('busy');
  await f.runner.run(f.task);
  f.fault('');
  await f.runner.run(f.task, true);
  await f.runner.run(f.task, true);
  assert.equal(f.events.filter(e => e === 'launch').length, 2);
});

test('apply cannot remove a sandbox while a separate runner resumes the same task', async t => {
  const f = fixture(t);
  const state = await f.runner.run(f.task);
  const next = f.restart().run(f.task, true);
  await assert.rejects(f.runner.apply(f.task.id, state.hash!));
  await next;
  assert.equal(f.runner.status(f.task.id).applied, undefined);
  assert.ok(!f.events.includes('remove'));
});

test('the merged result is checked on its own commit without a model call', async t => {
  const f = fixture(t);
  await f.runner.apply(f.task.id, (await f.runner.run(f.task)).hash!);
  const turns = f.sessions.length, merged = 'b'.repeat(40),
    ask = () => f.restart().checkApplied({tenant: f.task.tenant, base: merged, check: f.task.check});
  assert.deepEqual(await ask(), {status: 'pass'});
  assert.deepEqual(f.seen.at(-1), {call: 'check', owns: [], base: merged});
  f.fault('busy');
  assert.deepEqual(await ask(), {status: 'waiting', reason: '메모리 부족'});
  f.fault('red');
  assert.equal((await ask()).status, 'failed');
  f.fault('check');
  await assert.rejects(ask(), 'a broken sandbox is not a failed check');
  assert.equal(f.sessions.length, turns);
});

test('the approver gets the files and diff of exactly the checked bytes', async t => {
  const f = fixture(t);
  const state = await f.runner.run(f.task);
  const saved = join(f.dir, 'x.json.patch'), patch = readFileSync(saved, 'utf8');
  assert.equal(createHash('sha256').update(patch).digest('hex'), state.hash);
  assert.deepEqual(f.restart().changes(f.task.id), {hash: state.hash, files: ['a'], diff: 'diff of ' + patch});
  writeFileSync(saved, patch + ' ');
  assert.throws(() => f.runner.changes(f.task.id), /다릅니다/);
  writeFileSync(saved, patch);
  await f.runner.apply(f.task.id, state.hash!);
  assert.equal(f.runner.changes(f.task.id).hash, state.hash);
});

test('without a check command nothing is checked, and the result is not recorded as a pass', async t => {
  const f = fixture(t);
  await assert.rejects(f.runner.run({...f.task, check: []}), /검사 방법/);
  const state = await f.runner.run({...f.task, check: [], goal: 'goal:demo'});
  assert.equal(state.status, 'pass');
  assert.equal(state.hash, createHash('sha256').update(readFileSync(join(f.dir, 'x.json.patch'))).digest('hex'));
  assert.ok(!f.events.includes('check'));
  const records = readFileSync(join(f.dir, 'runs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual([...new Set(records.map(r => r.result))], ['unknown']);
});

test('an order reaches a working agent only, and the configured effort goes to its CLI', async t => {
  const f = fixture(t);
  const task = {...f.task, agents: [{...f.task.agents[0]!, effort: 'high' as const}]};
  assert.equal(await f.runner.order(task.id, 'role:x', '먼저'), false);
  f.fault('hang-after');
  const running = f.runner.run(task);
  let sent = false;
  for (let i = 0; i < 500 && !(sent = await f.runner.order(task.id, 'role:x', '버튼을 파랗게')); i++) await new Promise(done => setTimeout(done, 10));
  assert.ok(sent);
  f.complete('main');
  assert.equal((await running).status, 'pass');
  assert.ok(f.sent.some(m => m.message?.content === '버튼을 파랗게'));
  assert.equal(await f.runner.order(task.id, 'role:x', '나중'), false);
  assert.equal(f.argv[0]![f.argv[0]!.indexOf('--effort') + 1], 'high');
});

test('account records are not listed as tasks, and an unknown reset expires after five hours', async t => {
  const f = fixture(t, 'codex'); f.fault('limit');
  const waiting = await f.runner.run(f.task);
  assert.equal(waiting.status, 'waiting');
  const file = join(f.dir, 'account-blocks.dat'), [block] = new AccountBlocks(file).read();
  assert.equal(block.resetAt, undefined);
  assert.equal(waiting.waitUntil, block.at + 5 * 3600000);
  assert.deepEqual(waiting.waitingAccounts, [{account: 'codex-pc'}]);
  assert.match(waiting.reason!, /시각을 모릅니다/);
  assert.deepEqual(readdirSync(f.dir).filter(name => /^[a-zA-Z0-9][a-zA-Z0-9_-]*\.json$/.test(name)), ['x.json']);
  assert.equal((await f.restart().run(f.task, true)).status, 'waiting');
  writeFileSync(file, JSON.stringify([{...block, at: Date.now() - 5 * 3600000}]));
  f.fault('');
  assert.equal((await f.restart().run(f.task, true)).status, 'pass');
});

function digest(bytes: Buffer) { return createHash('sha256').update(bytes).digest('hex'); }

const finding = {severity: 'pause' as const, kind: 'waste' as const, reason: '같은 명령을 되풀이했습니다.', at: '2026-12-31T00:00:00.000Z'};
const watcher = (hooks: {usage?: () => void; changed?: (paths: string[]) => void} = {}, findings: unknown[] = []) => ({
  async activity() {}, async usage() {hooks.usage?.();}, changed: hooks.changed ?? (() => {}), approval() {}, summary: () => ({}),
  async end() {return {findings, audits: findings.length, audited: true, status: '감사됨'};},
});

function questionFixture(t: TestContext, workers = 1) {
  const f = fixture(t); f.fault('hang-after');
  const worker = {...f.task.agents[0]};
  f.task.agents[0] = {...worker, cli: 'codex', model: luna};
  for (let i=0; i<workers; i++) f.task.agents.push({...worker, role: 'role:worker'+i});
  const task = {...f.task, goal: 'goal:questions'};
  const deferred = () => {let resolve!: () => void; const promise = new Promise<void>(r => {resolve = r;}); return {promise, resolve};};
  const starts = Array.from({length: workers}, deferred);
  const turns: {finish: () => void; stopping: ReturnType<typeof deferred>; release: () => void; fail: () => void}[] = [];
  let active = false, fired = false;
  const deps = (f.runner as any).deps, open = deps.open;
  deps.prepareJudge = async () => {};
  deps.open = async (...args: unknown[]) => {
    const guard = await open(...args), start = guard.start, stop = guard.stop;
    guard.start = (agent: string, ...args: unknown[]) => {
      if (agent !== 'auditjudge') return start(agent, ...args);
      assert.equal(active, false, 'the real guard refuses a second live auditjudge'); active = true;
      const n = turns.length, stopping = deferred(), released = deferred();
      let reject!: (e: Error) => void;
      const failed = new Promise<void>((_, r) => {reject = r;});
      const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true});
      const emit = (data: unknown) => child.stdout.write(JSON.stringify(data)+'\n');
      turns.push({stopping, release: released.resolve, fail: () => reject(Error('정지 실패')), finish: () => {
        emit({method: 'item/completed', params: {item: {type: 'agentMessage', text: '{"decision":"stop"}'}}});
        emit({method: 'turn/completed', params: {turn: {id: 'turn'+n, status: 'completed'}}});
      }});
      child.stdin.on('data', data => {
        const req = JSON.parse(String(data));
        queueMicrotask(() => {
          if (req.method === 'initialize') emit({id: req.id, result: {}});
          if (req.method === 'thread/start') {
            assert.equal(req.params.cwd, '/tmp/aw/auditjudge'); assert.equal(req.params.sandbox, 'read-only');
            emit({id: req.id, result: {thread: {id: 'judge'+n}, model: luna}});
          }
          if (req.method === 'turn/start') {
            assert.ok(req.params.input[0].text.includes('"repeatCount":8,"noProgressMinutes":6,"tokens":1234'));
            emit({id: req.id, result: {turn: {id: 'turn'+n}}}); starts[n].resolve();
          }
        });
      });
      (child as any).stop = async () => {stopping.resolve(); await Promise.race([released.promise, failed]); active = false;};
      (turns[n] as any).child = child;
      return child;
    };
    guard.stop = async (agent?: string) => {
      if (agent === 'auditjudge') return (turns.at(-1) as any).child.stop();
      return stop(agent);
    };
    return guard;
  };
  deps.audit = (info: any) => watcher({usage: () => {
    if (fired || !f.runner.status(task.id).agents.slice(1).every(a => a.session)) return;
    fired = true;
    for (const worker of task.agents.slice(1)) info.onPause({...finding, agent: worker.role, rule: 'repeat',
      metrics: {repeatCount: 8, noProgressMinutes: 6, tokens: 1234}});
  }});
  deps.judge = async ({askTeam}: any) => await askTeam() ?? {decision: 'stop'};
  t.after(() => {for (const turn of turns) turn.release();});
  return {...f, task, starts, turns};
}

test('N1 review serializes simultaneous sandbox questions through confirmed cleanup', {timeout: 3000}, async t => {
  const f = questionFixture(t, 2), run = f.runner.run(f.task);
  await f.starts[0].promise;
  await new Promise(r => setTimeout(r, 20));
  assert.equal(f.turns.length, 1);
  f.turns[0].finish(); await f.turns[0].stopping.promise;
  assert.equal(f.turns.length, 1, 'next question waits for the previous guard stop');
  f.turns[0].release(); await f.starts[1].promise;
  f.turns[1].finish(); await f.turns[1].stopping.promise; f.turns[1].release();
  assert.equal((await run).status, 'pass');
});

test('N1 review team stop cancels queued questions and waits for asking cleanup', {timeout: 3000}, async t => {
  const f = questionFixture(t, 2); let settled = false;
  const run = f.runner.run(f.task).finally(() => {settled = true;});
  await f.starts[0].promise; f.runner.stop(f.task.id);
  await f.turns[0].stopping.promise;
  await new Promise(r => setTimeout(r, 80));
  assert.equal(settled, false, 'run must retain ownership until the questioning process is stopped');
  assert.ok(!f.events.includes('check'));
  f.turns[0].release();
  assert.equal((await run).status, 'stopped'); assert.equal(f.turns.length, 1);
});

test('N1 review failed questioning stop fails the team even after a team stop', {timeout: 3000}, async t => {
  const f = questionFixture(t), run = f.runner.run(f.task);
  await f.starts[0].promise; f.runner.stop(f.task.id);
  await f.turns[0].stopping.promise; f.turns[0].fail();
  assert.equal((await run).status, 'failed');
});

test('N1 review decision timeout awaits cleanup and queued questions get a fresh 30 seconds', {timeout: 3000}, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = questionFixture(t, 2), run = f.runner.run(f.task);
  await f.starts[0].promise;
  t.mock.timers.tick(30000); await f.turns[0].stopping.promise;
  t.mock.timers.tick(31000);
  await Promise.resolve();
  assert.equal(f.turns.length, 1, 'the 60 second decision timeout still waits for guard confirmation');
  f.turns[0].release(); await f.starts[1].promise;
  let stopping = false;
  void f.turns[1].stopping.promise.then(() => {stopping = true;});
  t.mock.timers.tick(29000); await Promise.resolve();
  assert.equal(stopping, false, 'queue time cannot consume the next local turn timeout');
  f.turns[1].finish(); await f.turns[1].stopping.promise; f.turns[1].release();
  assert.equal((await run).status, 'pass');
});

test('N1 worker escalation stops only that agent while the coordinator keeps running', async t => {
  const f = fixture(t); f.fault('hang-after');
  f.task.agents.push({...f.task.agents[0], role: 'role:second'});
  let reports = 0;
  (f.runner as any).deps.audit = (info: any) => watcher({usage: () => {
    if (!reports && f.runner.status(f.task.id).agents[1].session) {reports++; info.onPause({...finding, agent: 'role:second'});}
  }}, []);
  (f.runner as any).deps.judge = async ({role}: {role: string}) => {
    assert.equal(role, 'role:second');
    assert.ok(f.events.includes('kill-worker1'));
    assert.ok(!f.events.includes('kill'));
    const running = f.runner.status(f.task.id);
    assert.equal(running.status, 'running');
    assert.equal(running.agents[0].active, true);
    assert.equal(running.agents[1].active, false);
    f.complete('main');
    return {decision: 'stop', by: 'role:x'};
  };
  const result = await f.runner.run({...f.task, goal: 'goal:demo'});
  assert.equal(result.status, 'pass', 'normal verification decides after a worker ends');
  assert.equal(result.audits![0].paused, true);
  assert.equal(result.audits![0].decision, 'stop');
  assert.equal(result.audits![0].decidedBy, 'role:x');
});

test('N1 first pause sends a fixed nudge without aborting or asking a coordinator', async t => {
  const f = fixture(t);
  let sent = false, decisions = 0;
  (f.runner as any).deps.audit = (info: any) => watcher({usage: () => {
    if (!sent) {sent = true; info.onPause({...finding, agent: 'role:x', rule: 'repeat', nudged: true});}
  }});
  (f.runner as any).deps.judge = async () => {decisions++; return {decision: 'stop'};};
  const result = await f.runner.run({...f.task, goal: 'goal:demo'});
  assert.equal(result.status, 'pass');
  assert.equal(decisions, 0);
  assert.equal(result.audits![0].nudged, true);
  assert.equal(result.audits![0].delivered, true);
  assert.ok(f.sent.some(m => m.message?.content === '같은 명령을 반복했습니다. 다른 방법을 쓰거나 작업을 마치세요.'));
});

test('N1 continue and change relaunch only the affected session, invalid answer fails the coordinator', async t => {
  for (const decision of ['continue', 'change', 'invalid']) {
    const f = fixture(t); f.fault('hang-after');
    let paused = false, decisions = 0;
    (f.runner as any).deps.audit = (info: any) => watcher({usage: () => {
      if (!paused) {paused = true; info.onPause({...finding, agent: 'role:x'});}
    }});
    (f.runner as any).deps.judge = async () => {decisions++; f.fault(''); return {decision, instruction: '한 번만 실행하세요.'};};
    const result = await f.runner.run({...f.task, goal: 'goal:demo'});
    assert.equal(result.status, decision === 'invalid' ? 'failed' : 'pass');
    assert.equal(decisions, 1);
    assert.equal(new Set(f.sessions).size, 1);
    assert.equal(f.sessions.length, decision === 'invalid' ? 1 : 2);
    assert.equal(result.audits![0].decision, decision === 'invalid' ? 'stop' : decision);
  }
});

test('N1 restart judges an unresolved agent pause before launching its saved session', async t => {
  const f = fixture(t);
  await f.runner.run(f.task);
  const state = f.runner.status(f.task.id);
  state.status = 'running'; state.audits = [{...finding, agent: 'role:x', paused: true}];
  writeFileSync(join(f.dir, 'x.json'), JSON.stringify(state));
  const launches = f.events.filter(e => e === 'launch').length;
  (f.runner as any).deps.judge = async () => {
    assert.equal(f.events.filter(e => e === 'launch').length, launches);
    return {decision: 'continue', by: 'role:top'};
  };
  const result = await f.runner.run({...f.task, goal: 'goal:demo'}, true);
  assert.equal(result.status, 'pass');
  assert.equal(new Set(f.sessions).size, 1);
  assert.equal(result.audits![0].decision, 'continue');
});

test('N1 an unconfirmed isolated stop aborts the team instead of calling judge', async t => {
  const f = fixture(t); f.fault('hang-after');
  let paused = false, decisions = 0;
  const deps = (f.runner as any).deps, open = deps.open;
  deps.open = async (...args: unknown[]) => {
    const guard = await open(...args), stop = guard.stop;
    guard.stop = async (agent?: string) => {if (agent) throw Error('정지 확인 실패'); return stop();};
    return guard;
  };
  deps.audit = (info: any) => watcher({usage: () => {
    if (!paused) {paused = true; info.onPause({...finding, agent: 'role:x'});}
  }});
  deps.judge = async () => {decisions++; return {decision: 'continue'};};
  assert.equal((await f.runner.run({...f.task, goal: 'goal:demo'})).status, 'failed');
  assert.equal(decisions, 0);
  assert.ok(f.events.includes('kill'));
});

test('a task without a goal is never audited and a first pass is recorded as such', async t => {
  const f = fixture(t);
  let watched = 0;
  (f.runner as any).deps.audit = () => {watched++; return watcher();};
  assert.equal((await f.runner.run({...f.task, lessons: ['lesson:one']})).status, 'pass');
  assert.equal(watched, 0);
  const row = JSON.parse(readFileSync(join(f.dir, 'runs.jsonl'), 'utf8').trim());
  assert.deepEqual([row.firstPass, row.rework, row.lessons], [true, null, ['lesson:one']]);
});

test('a file changed outside the task while it runs fails the task at once', async t => {
  const f = fixture(t); f.fault('hang-after');
  const reported: string[][] = [];
  Object.assign((f.runner as any).deps, {
    changed: async () => ['.claude/settings.json', 'outside.txt'],
    audit: (info: any) => watcher({changed: paths => {reported.push(paths); info.onStop({...finding, severity: 'stop'});}}),
  });
  const result = await f.runner.run({...f.task, goal: 'goal:demo'});
  assert.equal(result.status, 'failed');
  assert.match(result.reason!, /중단/);
  assert.deepEqual(reported, [['outside.txt']], 'the CLI state folder is not the agent\'s work');
  const row = JSON.parse(readFileSync(join(f.dir, 'runs.jsonl'), 'utf8').trim());
  assert.deepEqual([row.result, row.firstPass], ['fail', false], 'a task stopped as failed is recorded as a failure');
});

test('a task that only waited for memory still counts as a first attempt', async t => {
  const f = fixture(t);
  const admission = (f.runner as any).deps.admission, reserve = admission.reserve;
  admission.reserve = async () => ({ok: false, reason: '메모리 부족'});
  assert.equal((await f.runner.run(f.task)).status, 'waiting');
  admission.reserve = reserve;
  assert.equal((await f.runner.run(f.task, true)).status, 'pass');
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'runs.jsonl'), 'utf8').trim()).firstPass, true);
});

test('two agents writing one file: the same bytes merge, different bytes fail and name the file', async t => {
  for (const same of [true, false]) {
    const f = fixture(t);
    f.task.agents.push({role: 'role:y', cli: 'claude', model: haiku, prompt: 'private-text'});
    const files = (f.runner as any).deps.files;
    let collected = 0;
    const merged: unknown[] = [];
    (f.runner as any).deps.files = (...args: unknown[]) => ({...files(...args),
      async collect() {return Buffer.from(JSON.stringify([f.task.base, ['a', '100644', same || !collected++ ? 'YQ==' : 'Yg==']]));},
      async check(patch: Buffer) {
        // Refuses what SandboxFiles refuses.
        const rows = JSON.parse(String(patch)).slice(1);
        if (new Set(rows.map((r: string[]) => r[0])).size !== rows.length) throw Error('경로가 중복됩니다.');
        merged.push(...rows);
        return {ok: true, hash: digest(patch)};
      }});
    const state = await f.runner.run(f.task);
    assert.equal(state.status, same ? 'pass' : 'failed');
    if (same) assert.equal(merged.length, 1);
    else assert.match(state.reason!, /같은 파일을 서로 다르게 고쳐.*: a$/);
  }
});

test('a failed final check says how the command ended', async t => {
  const f = fixture(t); f.fault('red');
  const state = await f.runner.run(f.task);
  assert.equal(state.status, 'failed');
  assert.match(state.reason!, /최종 검사를 통과하지 못했습니다.*종료 코드 1/);
});

test('a final check that had to wait records its verdict once, not unknown', async t => {
  for (const red of [false, true]) {
    const f = fixture(t); f.fault('busy');
    const rows = () => existsSync(join(f.dir, 'runs.jsonl'))
      ? readFileSync(join(f.dir, 'runs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    assert.equal((await f.runner.run(f.task)).status, 'waiting');
    assert.equal((await f.restart().run(f.task, true)).status, 'waiting');
    assert.deepEqual(rows(), [], 'held until the check has a verdict');
    f.fault(red ? 'red' : '');
    assert.equal((await f.restart().run(f.task, true)).status, red ? 'failed' : 'pass');
    assert.deepEqual(rows().map(r => [r.result, r.firstPass]), [[red ? 'fail' : 'pass', !red]]);
  }
});

test('a working account keeps each window it reports, and counts as in use only meanwhile', async t => {
  const f = fixture(t), seen: unknown[] = [];
  let working = 0;
  (f.runner as unknown as {deps: {usage: unknown}}).deps.usage = {
    keep: (id: string, windows: {fivehour?: {percent: number; resetAt?: number}; weekly?: {percent: number; resetAt?: number}}) =>
      seen.push([id, working, windows.fivehour?.percent, windows.fivehour?.resetAt, windows.weekly?.percent, windows.weekly?.resetAt]),
    begin: (id: string) => {seen.push(['begin', id]); working++; return () => {working--;};},
  };
  assert.equal((await f.runner.run(f.task)).status, 'pass');
  // The CLI reports one window at a time.
  assert.deepEqual(seen, [['begin', 'account:one'], ['account:one', 1, 70, 123000, undefined, undefined],
    ['account:one', 1, undefined, undefined, 40, 654000]]);
  assert.equal(working, 0);
});

test('a resumed team asks for the CLI set it started with', async t => {
  const f = fixture(t, 'codex');
  await f.runner.run(f.task);
  await f.restart().run(f.task, true);
  assert.deepEqual(f.installs, [false, true]);
});

test('a team owns a Korean folder however the task writes its name and case', async t => {
  const composed = '한글'.normalize('NFC'), decomposed = composed.normalize('NFD');
  const f = fixture(t), dir = join(f.dir, 'data', 'org');
  mkdirSync(dir, {recursive: true});
  for (const [owned, written] of [[composed, decomposed], [decomposed, composed]]) {
    writeFileSync(join(dir, 'org.json'), JSON.stringify({version: 1, tenants: [{id: 'tenant:x', name: 'X',
      topCoordinator: {id: 'role:top', kind: 'top', agent: 'claude'},
      teams: [{id: 'team:x', name: 'X', owns: ['A/' + owned], coordinator: {id: 'role:x', kind: 'team-coordinator', agent: 'claude'}, members: []}]}]}));
    const task = await configuredTask(f.dir, {...f.task, owns: ['a/' + written + '/b']});
    assert.deepEqual(task.owns, ['a/' + written + '/b']);
    await assert.rejects(configuredTask(f.dir, {...f.task, owns: ['a/' + written + '-other']}));
  }
});
