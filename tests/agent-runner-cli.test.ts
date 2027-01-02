import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {runCli, type Activity} from '../backend/agent-runner-cli.js';
import type {CliCommandInfo} from '../shared/app-api.js';
test('C52 ordinary Claude waits for normal exit and ignores output after its first result',async()=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});let settled=false;const totals:(number|undefined)[]=[],exits:boolean[]=[],activity:Activity[]=[];
  const options:Parameters<typeof runCli>[0]&{gracefulExit:(ok:boolean)=>void}={cli:'claude',model:'model',initial:'session',prompt:'work',signal:new AbortController().signal,ready(){},rate(){},window(){},measure(){},begin(){},finalUsage(){},allow:()=>true,launch:()=>child as never,warning(){},totals:(_m,usd)=>totals.push(usd),gracefulExit:ok=>exits.push(ok),activity:value=>activity.push(value)};
  const done=runCli(options).then(ok=>{settled=true;return ok;});
  for(const event of [{type:'system',subtype:'init',session_id:'session',model:'model'},{type:'result',session_id:'session',subtype:'success',is_error:false,total_cost_usd:.01},{type:'result',session_id:'session',subtype:'error',is_error:true,total_cost_usd:99}])child.stdout.write(JSON.stringify(event)+'\n');
  child.stdout.write(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'late-tool',name:'Bash',input:{command:'git push'}}]}})+'\n');
  await new Promise<void>(r=>setImmediate(r));assert.equal(settled,false);child.emit('close',0);assert.equal(await done,true);assert.deepEqual(totals,[.01]);assert.deepEqual(exits,[true]);assert.equal(activity.some(e=>e.gitWrite),true);
});
test('C52 nonzero exit preserves the ordinary verdict but cannot commit its baseline',async()=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});const exits:boolean[]=[];
  const done=runCli({cli:'claude',model:'model',initial:'session',prompt:'work',signal:new AbortController().signal,ready(){},rate(){},window(){},measure(){},begin(){},finalUsage(){},allow:()=>true,launch:()=>child as never,warning(){},gracefulExit:ok=>exits.push(ok)});
  for(const event of [{type:'system',subtype:'init',session_id:'session',model:'model'},{type:'result',subtype:'success',session_id:'session',is_error:false}])child.stdout.write(JSON.stringify(event)+'\n');child.emit('close',7);assert.equal(await done,true);assert.deepEqual(exits,[false]);
});

test('C52 initialize publishes the installed role command list without launching another process',async()=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});
  let commands:CliCommandInfo[]|undefined,launches=0;
  const options:Parameters<typeof runCli>[0]&{commands:(value:CliCommandInfo[])=>void}={
    cli:'claude',model:'model',initial:'session',prompt:'work',signal:new AbortController().signal,
    ready(){},rate(){},window(){},measure(){},begin(){},finalUsage(){},allow:()=>true,warning(){},
    commands:value=>commands=value,launch:()=>{launches++;return child as never;}};
  child.stdin.on('data',data=>{const request=JSON.parse(String(data));if(request.type==='control_request')queueMicrotask(()=>child.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:request.request_id,response:{commands:[{name:'context',builtin:true},{name:'compact',builtin:true},{name:'model',builtin:true},{name:'project:skill',source:'project'}]}}})+'\n'));});
  const done=runCli(options);await new Promise<void>(resolve=>setImmediate(resolve));
  child.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'session',model:'model'})+'\n');
  child.stdout.write(JSON.stringify({type:'result',subtype:'success',session_id:'session',is_error:false})+'\n');
  child.emit('close',0);
  assert.equal(await done,true);assert.equal(launches,1);assert.deepEqual(commands?.map(c=>c.name),['context','compact','project:skill']);
});
for(const code of [0,2])test(`C52 command waits for exit ${code}, sends exact content, and registers no steer or warning`,async()=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});const sent:any[]=[];let settled=false;
  child.stdin.on('data',b=>sent.push(JSON.parse(String(b))));
  const done=runCli({cli:'claude',model:'model',initial:'session',session:'session',prompt:'must not be used',command:{name:'context',args:'one'},signal:new AbortController().signal,ready(){},rate(){},window(){},measure(){},begin(){},finalUsage(){},allow:()=>true,launch:()=>child as never,warning:()=>assert.fail('warning registered'),message:()=>assert.fail('steer registered')}).then(ok=>{settled=true;return ok;});
  const emit=(e:object)=>child.stdout.write(JSON.stringify(e)+'\n');emit({type:'system',subtype:'init',session_id:'session',model:'model'});emit({type:'assistant',message:{content:[{type:'text',text:'answer'}]}});emit({type:'result',session_id:'session',subtype:'success',is_error:false,result:'answer'});
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(settled,false);child.emit('close',code);assert.equal(await done,code===0);assert.deepEqual(sent.filter(e=>e.type==='user').map(e=>e.message.content),['/context one']);
});
for(const boundary of [false,true])test(`C52 compact success requires a matching boundary (${boundary})`,async()=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});let result:any;
  const done=runCli({cli:'claude',model:'model',initial:'session',session:'session',prompt:'',command:{name:'compact',args:''},signal:new AbortController().signal,ready(){},rate(){},window(){},measure(){},begin(){},finalUsage(){},allow:()=>true,launch:()=>child as never,warning(){},commandResult:value=>result=value});
  const emit=(value:object)=>child.stdout.write(JSON.stringify(value)+'\n');emit({type:'system',subtype:'init',session_id:'session',model:'model'});if(boundary)emit({type:'system',subtype:'compact_boundary',session_id:'session',compact_metadata:{pre_tokens:36055,post_tokens:10498}});emit({type:'result',session_id:'session',is_error:false,subtype:'success',result:''});child.emit('close',0);
  assert.equal(await done,boundary);assert.equal(result.text,boundary?'토큰 36,055 → 10,498':'압축 완료를 확인하지 못했습니다.');
});
test('C52 a command result without its session cannot confirm success',async()=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});
  const done=runCli({cli:'claude',model:'model',initial:'session',session:'session',prompt:'',command:{name:'context',args:''},signal:new AbortController().signal,ready(){},rate(){},window(){},measure(){},begin(){},finalUsage(){},allow:()=>true,launch:()=>child as never,warning(){}});
  for(const event of [{type:'system',subtype:'init',session_id:'session',model:'model'},{type:'result',subtype:'success',is_error:false,result:'answer'}])child.stdout.write(JSON.stringify(event)+'\n');child.emit('close',0);assert.equal(await done,false);
});

test('Codex nudge requires an open turn and records the real steer acknowledgement', async () => {
  for (const accepted of [true, false]) {
    const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true});
    let message!: (text: string) => Promise<boolean>;
    const emit = (data: unknown) => child.stdout.write(JSON.stringify(data)+'\n');
    child.stdin.on('data', data => {
      const request = JSON.parse(String(data));
      if (request.method === 'turn/steer') {
        assert.equal(request.params.expectedTurnId, 'turn');
        emit(accepted ? {id: request.id, result: {}} : {id: request.id, error: {code: -32600}});
      }
    });
    const done = runCli({cli: 'codex', model: 'model', initial: 'session', prompt: '', signal: new AbortController().signal,
      ready() {}, rate() {}, window() {}, measure() {}, begin() {}, finalUsage() {}, allow: () => true,
      launch: () => child as never, warning() {}, message: send => {message = send;}});
    assert.equal(await message('알림'), false);
    emit({id: 2, result: {thread: {id: 'session'}, model: 'model'}});
    assert.equal(await message('알림'), false);
    emit({id: 3, result: {turn: {id: 'turn'}}});
    assert.equal(await message('알림'), accepted);
    child.emit('close', 0); await done;
    assert.equal(await message('알림'), false);
  }
});

async function stream(cli: 'claude'|'codex', events: object[], activity?: (event: Activity) => void) {
  const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true});
  const done = runCli({cli, model: 'model', initial: 'session', prompt: '', signal: new AbortController().signal,
    ready() {}, rate() {}, window() {}, measure() {}, begin() {}, finalUsage() {}, allow: () => true,
    launch: () => child as never, warning() {}, activity, workFolder: '/work'});
  // The real app-server refuses unknown client requests; this fixture only emits server notifications.
  for (const event of events) child.stdout.write(JSON.stringify(event)+'\n');
  child.emit('close', 0); return done;
}
test('Codex item lifecycle exposes only reduced command, salted hash, relative paths and outcome', async () => {
  const events: Activity[] = [];
  const item = {id: 'item1', type: 'commandExecution', command: 'npm test --token=private', status: 'inProgress'};
  await stream('codex', [
    {method: 'item/started', params: {item}},
    {method: 'item/completed', params: {item: {...item, status: 'failed', exitCode: 1}}},
    {method: 'item/completed', params: {item: {id: 'file1', type: 'fileChange', status: 'completed', changes: [{path: '/work/src/a.ts'}, {path: '/home/private/file'}]}}},
  ], e => events.push(e));
  assert.equal(events[0].command, 'npm test'); assert.match(events[0].hash!, /^[a-f0-9]{16}$/);
  assert.equal(events[0].hash, events[1].hash); assert.equal(events[1].failed, true);
  assert.deepEqual(events.find(e => e.phase === 'finished' && e.tool === 'edit')?.files, ['src/a.ts']); assert.doesNotMatch(JSON.stringify(events), /private|token/);
  const other: Activity[] = []; await stream('codex', [{method: 'item/started', params: {item}}], e => other.push(e));
  assert.notEqual(events[0].hash, other[0].hash);
});
test('Claude tool use/result is deduplicated and never forwards arguments or result text', async () => {
  const events: Activity[] = [];
  const call = {type: 'tool_use', id: 'tool1', name: 'Bash', input: {command: 'node secret.js --password=hidden'}};
  await stream('claude', [
    {type: 'assistant', message: {content: [call]}}, {type: 'assistant', message: {content: [call]}},
    {type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'tool1', is_error: true, content: 'private result'}]}},
  ], e => events.push(e));
  assert.equal(events.length, 2); assert.equal(events[0].command, 'node <script>'); assert.equal(events[1].failed, true);
  assert.doesNotMatch(JSON.stringify(events), /secret|hidden|private/);
});
test('without activity callback existing stream completion is unchanged', async () => {
  assert.equal(await stream('claude', [{type: 'system', subtype: 'init', session_id: 'session', model: 'model'},
    {type: 'result', session_id: 'session', is_error: false}]), true);
});
test('Claude permission denials survive a preceding failed tool result, without duplicate denial events', async () => {
  const events: Activity[] = [];
  const denial = {tool_use_id: 't', tool_name: 'Bash', tool_input: {command: 'git -C src push'}};
  await stream('claude', [
    {type: 'assistant', message: {content: [{type: 'tool_use', id: 't', name: 'Bash', input: denial.tool_input}]}},
    {type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 't', is_error: true}]}},
    {type: 'result', permission_denials: [denial, denial]},
  ], e => events.push(e));
  assert.equal(events.filter(e => e.denied).length, 1); assert.equal(events[0].gitWrite, true);
  assert.equal(events.find(e => e.denied)?.tool, 'command');
});

async function commandEvent(command: string) {
  const events: Activity[] = [];
  await stream('codex', [{method: 'item/started', params: {item: {id: 'cmd', type: 'commandExecution', command}}}], e => events.push(e));
  return events[0];
}
test('git and hook mentions in read commands or quoted arguments never count as writes', async () => {
  for (const command of [
    'git log --grep="fix commit"', 'git diff -S "git push"', 'grep -rn "git commit" docs', 'cat .git/hooks/x',
    'echo "git push; husky install"', 'git config --get core.hooksPath', 'git config core.hooksPath',
    'cp .git/hooks/x /tmp/x', 'git push-info', 'bash -lc \'git log --grep="fix commit"\'',
  ]) {
    const event = await commandEvent(command);
    assert.equal(event.gitWrite, false, command); assert.equal(event.hook, false, command);
  }
});
test('actual git write subcommands are detected across shell boundaries, wrappers and global options', async () => {
  for (const command of [
    'git push', 'git commit -m fix', 'npm test; git push', 'npm test && git commit', 'false || git push',
    'echo x | git push', 'npm test\ngit commit', 'X=1 git -C dir -c key=value --no-pager push',
    'bash -lc \'X=1 git -C dir -c key=value --no-pager commit\'',
  ]) assert.equal((await commandEvent(command)).gitWrite, true, command);
});
test('hook flags require an installer invocation, a config assignment or an actual hook destination', async () => {
  for (const command of [
    'husky install', 'npx husky init', 'npx --yes husky init', 'npm exec husky init', 'npm exec -- husky init',
    'git -C dir config core.hooksPath .githooks', 'git config --global core.hooksPath .githooks',
    'cp source .git/hooks/x', 'install -m 755 source .git/hooks/x', 'cat source > .git/hooks/x',
    'printf x >> .git/hooks/x', 'tee .git/hooks/x', 'bash -lc \'npx husky init\'',
  ]) assert.equal((await commandEvent(command)).hook, true, command);
});
