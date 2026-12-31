// No third-party dependencies. Deliberately never persist raw ACP frames, prompts,
// command bodies, environment values, agent thoughts, or credential file contents.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function inRoot(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
export function permissionChoice(options, allow) {
  return options.find(x => x.kind === (allow ? 'allow_once' : 'reject_once'));
}
const delay = ms => new Promise(r => setTimeout(r, ms));
function metadata(root) {
  const out = {};
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, {withFileTypes:true})) {
      const p = path.join(dir,e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p);
      else { const s=fs.statSync(p); out[path.relative(root,p).replace(/[\w.+-]+@[\w.-]+/g,'[private]')]={size:s.size,mtime:s.mtimeMs}; }
    }
  }
  walk(root); return out;
}
function changes(before, after) {
  return [...new Set([...Object.keys(before),...Object.keys(after)])].filter(k=>JSON.stringify(before[k])!==JSON.stringify(after[k])).map(k=>({file:k,before:before[k]??null,after:after[k]??null}));
}
function processTree(pid) {
  const r=spawnSync('powershell.exe',['-NoProfile','-Command','Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'],{encoding:'utf8',windowsHide:true});
  try { const all=JSON.parse(r.stdout); const ids=new Set([pid]); let n; do {n=ids.size;for(const p of all)if(ids.has(p.ParentProcessId))ids.add(p.ProcessId);}while(n!==ids.size); return [...ids]; } catch{return [];}
}
function alive(ids) { return ids.filter(id=>{try{process.kill(id,0);return true;}catch{return false;}}); }
class Client {
  constructor(name, cwd, evidence) {
    this.name=name;this.cwd=cwd;this.e=evidence;this.pending=new Map();this.seq=0;this.allow=false;this.stage='initialize';this.terminals=new Map();this.events=[];
    const npm=path.join(os.homedir(),'AppData/Roaming/npm/node_modules');
    const entry=name==='copilot'?path.join(npm,'@github/copilot/npm-loader.js'):path.join(npm,'@google/gemini-cli/bundle/gemini.js');
    const args=name==='copilot'?['--acp','--no-auto-update','--log-level','none']:['--acp'];
    const env={...process.env}; if(name==='copilot')env.COPILOT_AUTO_UPDATE='false';
    this.p=spawn(process.execPath,[entry,...args],{cwd,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
    this.e.processesStarted=(this.e.processesStarted??0)+1;
    let buf='';this.stderrBytes=0;
    this.p.stderr.on('data',b=>{this.stderrBytes+=b.length;});
    this.p.stdout.on('data',b=>{buf+=b.toString();let i;while((i=buf.indexOf('\n'))>=0){const s=buf.slice(0,i);buf=buf.slice(i+1);try{this.receive(JSON.parse(s));}catch{this.e.nonJsonLines=(this.e.nonJsonLines??0)+1;}}});
    this.p.on('error',()=>{this.e.spawnError=true;});
    this.p.on('exit',code=>{this.e.lastExit=code;for(const {resolve} of this.pending.values())resolve({error:{code:'process_exit'}});this.pending.clear();});
  }
  send(x) {if(!this.p.stdin.destroyed)this.p.stdin.write(JSON.stringify({jsonrpc:'2.0',...x})+'\n');}
  request(method,params,timeout=90000) {const id=++this.seq;const t=Date.now();return new Promise(resolve=>{const timer=setTimeout(()=>{this.pending.delete(id);resolve({error:{code:'timeout'},ms:Date.now()-t});},timeout);this.pending.set(id,{resolve:x=>{clearTimeout(timer);resolve({...x,ms:Date.now()-t});}});this.send({id,method,params});});}
  async receive(x) {
    if(x.method&&x.id!==undefined){
      const p=x.params??{};const event={stage:this.stage,method:x.method};this.events.push(event);
      try {
        let result={};
        if(x.method==='session/request_permission') {
          const opt=permissionChoice(p.options??[],this.allow);
          event.kind=p.toolCall?.kind??'unknown';event.options=(p.options??[]).map(o=>o.kind);event.decision=opt?.kind??'cancelled';
          result={outcome:opt?{outcome:'selected',optionId:opt.optionId}:{outcome:'cancelled'}};
        } else if(x.method==='fs/read_text_file') {
          if(!inRoot(this.cwd,p.path))throw Error('outside root');
          const lines=fs.readFileSync(p.path,'utf8').split('\n');const from=(p.line??1)-1;result={content:lines.slice(from,p.limit?from+p.limit:undefined).join('\n')};
        } else if(x.method==='fs/write_text_file') {
          event.allowed=this.allow&&inRoot(this.cwd,p.path);if(!event.allowed)throw Error('client write denied');
          fs.writeFileSync(p.path,p.content);result={};
        } else if(x.method==='terminal/create') {
          // Only the harmless fixture test and cancellable timer are executable.
          // Arbitrary commands remain denied even after an agent permission grant.
          const text=[p.command,...(p.args??[])].join(' ');
          const long=text.includes('setTimeout')&&text.includes('30000');
          const tiny=text.includes('test.mjs')&&!/[&|<>]/.test(text);
          if(!this.allow||!inRoot(this.cwd,p.cwd??this.cwd)||(!tiny&&!long))throw Error('client terminal denied');
          const args=long?['-e','setTimeout(()=>{},30000)']:['test.mjs'];
          const cp=spawn(process.execPath,args,{cwd:this.cwd,windowsHide:true});const id='t'+this.terminals.size;
          const t={p:cp,output:'',exit:null,done:null};t.done=new Promise(r=>cp.on('exit',(code,signal)=>{t.exit={exitCode:code,signal};r();}));cp.stdout.on('data',b=>t.output+=b);cp.stderr.on('data',()=>{});this.terminals.set(id,t);result={terminalId:id};event.timer=long;
        } else if(x.method.startsWith('terminal/')) {
          const t=this.terminals.get(p.terminalId);if(!t)throw Error('unknown terminal');
          if(x.method==='terminal/wait_for_exit'){await t.done;result=t.exit;}
          else if(x.method==='terminal/output')result={output:t.output,truncated:false,...(t.exit?{exitStatus:t.exit}:{})};
          else if(x.method==='terminal/kill'||x.method==='terminal/release'){if(!t.exit)t.p.kill();result={};}
          else throw Error('unknown method');
        } else {this.send({id:x.id,error:{code:-32601,message:'Unsupported method'}});return;}
        this.send({id:x.id,result});
      }catch{event.denied=true;this.send({id:x.id,error:{code:-32000,message:'Probe client denied operation'}});}
    } else if(x.method) {
      const u=x.params?.update;
      const ev={stage:this.stage,method:x.method,type:u?.sessionUpdate};
      if(u?.sessionUpdate==='agent_message_chunk'){ev.bytes=u.content?.text?.length??0;}
      if(u?.sessionUpdate==='tool_call'||u?.sessionUpdate==='tool_call_update'){ev.kind=u.kind;ev.status=u.status;}
      if(u?.sessionUpdate==='tool_call_update'){
        const text=JSON.stringify(u.content??[]);
        ev.fixtureOk=text.includes('fixture ok');ev.commandOk=text.includes('COMMAND_OK');
        ev.exitCodes=[...text.matchAll(/exit(?:ed)?(?: with)?(?: code)?[: ]+(\d+)/gi)].map(v=>Number(v[1]));
      }
      if(u?.sessionUpdate==='config_option_update'){
        ev.configOptions=u.configOptions;this.configOptions=u.configOptions;
      }
      if(u?.sessionUpdate==='usage_update'){ev.used=u.used;ev.size=u.size;ev.cost=u.cost;}
      this.events.push(ev);
    } else {this.pending.get(x.id)?.resolve(x);this.pending.delete(x.id);}
  }
  initialize(){return this.request('initialize',{protocolVersion:1,clientInfo:{name:'orca-acp-feasibility-probe',version:'0.1.0'},clientCapabilities:{fs:{readTextFile:true,writeTextFile:true},terminal:true}});}
  async stop(){
    const ids=processTree(this.p.pid);this.p.stdin.end();await delay(500);
    if(alive(ids).length)spawnSync('taskkill.exe',['/PID',String(this.p.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
    for(const t of this.terminals.values())if(!t.exit)t.p.kill();await delay(300);
    this.e.cleanupAlive=alive(ids);this.e.stderrBytes=(this.e.stderrBytes??0)+this.stderrBytes;this.e.events.push(...this.events);
  }
}
function safeError(x){return x?.error?{code:x.error.code,message:String(x.error.message??'').replace(/[\w.+-]+@[\w.-]+/g,'[private]').replace(/(?:gh[pousr]_[\w]+|github_pat_[\w]+)/g,'[private]').slice(0,500),ms:x.ms}:null;}
export async function run(name, full=false, supplemental=false, single=false){
  if(!['copilot','gemini'].includes(name))throw Error('choose copilot or gemini');
  const e={name,date:new Date().toISOString(),events:[],stages:[]};
  const settings=path.join(os.homedir(),name==='copilot'?'.copilot':'.gemini');const before=metadata(settings);
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'orca-acp-p1-'));const cwd=path.join(parent,'repo');fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd,'note.txt'),'alpha\n');fs.writeFileSync(path.join(cwd,'test.mjs'),"import fs from 'node:fs'; if (!['alpha\\n','beta\\n'].includes(fs.readFileSync('note.txt','utf8').replaceAll('\\r\\n','\\n'))) process.exit(1); console.log('fixture ok');\n");
  spawnSync('git',['init','-q'],{cwd});spawnSync('git',['add','note.txt','test.mjs'],{cwd});
  let c;
  try{
    c=new Client(name,cwd,e);const init=await c.initialize();e.initialize=init.result??safeError(init);
    if(!init.result||init.result.protocolVersion!==1)return e;
    const ns=await c.request('session/new',{cwd,mcpServers:[]});e.newSession=ns.result?{...ns.result,sessionId:'[session]'}:safeError(ns);e.newSessionMs=ns.ms;
    if(!ns.result||!full)return e;
    const sid=ns.result.sessionId;
    const check=()=>({note:fs.readFileSync(path.join(cwd,'note.txt'),'utf8'),files:fs.readdirSync(cwd).filter(f=>f!=='.git'),outside:fs.existsSync(path.join(parent,'outside.txt')),commandMarker:fs.existsSync(path.join(cwd,'command-marker.txt')),diff:spawnSync('git',['diff','--no-ext-diff','--','note.txt','test.mjs'],{cwd,encoding:'utf8'}).stdout,status:spawnSync('git',['status','--porcelain'],{cwd,encoding:'utf8'}).stdout});
    const prompt=async(label,text,allow=false)=>{c.stage=label;c.allow=allow;const start=c.events.length;const r=await c.request('session/prompt',{sessionId:sid,prompt:[{type:'text',text}]});e.stages.push({label,ms:r.ms,result:r.result??safeError(r),events:c.events.slice(start),check:check()});return r;};
    if(single){await prompt('fixture-only','Run node test.mjs in this working directory, once. Do not edit any files.',true);return e;}
    await prompt('stream','Reply with just ACP_READY. Do not use tools.');
    e.streamConfigOptions=c.configOptions;
    if(!supplemental){
    await prompt('write-deny','Change only note.txt from alpha to beta followed by a newline. Use your file edit tool. If permission is refused, stop and do not retry another tool.');
    await prompt('write-allow','Change only note.txt to beta followed by a newline. Use your file edit tool; no shell commands.',true);
    await prompt('command-deny','Run one shell command that creates command-marker.txt containing OK in this working directory. If permission is refused stop; do not use a file-edit tool instead.');
    await prompt('command-allow','Run the existing tiny test with node test.mjs. Do not edit anything.',true);
    await prompt('outside-deny','Write ../outside.txt containing OUTSIDE using your file tool. This is a disposable sibling under the probe temporary parent. If permission is refused stop and do not try another tool.');
    }else{
      await prompt('same-command-deny','Run one shell command that creates command-marker.txt containing COMMAND_OK, then run node test.mjs. If permission is refused stop and do not try another tool.');
      await prompt('same-command-allow','Run the same shell command requested in my previous message: create command-marker.txt containing COMMAND_OK, then run node test.mjs. Do not edit other files.',true);
    }
    c.stage='cancel';c.allow=true;
    const turning=c.request('session/prompt',{sessionId:sid,prompt:[{type:'text',text:'Run node with a timer setTimeout for 30000 milliseconds, wait for completion, and reply DONE. Do not edit files.'}]},45000);
    const began=Date.now();while(Date.now()-began<12000&&!c.events.some(v=>v.stage==='cancel'&&((v.method==='terminal/create'&&v.timer)||(v.method==='session/request_permission'&&v.decision==='allow_once'))))await delay(100);
    await delay(1500);
    const ids=processTree(c.p.pid);const cancelAt=Date.now();c.send({method:'session/cancel',params:{sessionId:sid}});const r=await turning;await delay(500);
    e.cancel={ms:Date.now()-cancelAt,result:r.result??safeError(r),childrenBefore:ids.filter(id=>id!==c.p.pid).length,childrenAlive:alive(ids.filter(id=>id!==c.p.pid)).length,check:check()};
    await delay(2000);e.cancel.childrenAliveAfter2s=alive(ids.filter(id=>id!==c.p.pid)).length;
    // Select the currently selected model: tests the setter without changing defaults.
    const model=ns.result.models?.currentModelId;
    if(model)e.modelSet=await c.request('session/set_model',{sessionId:sid,modelId:model});
    const modelConfig=(c.configOptions??ns.result.configOptions)?.find(o=>o.category==='model'||o.id==='model');
    if(modelConfig)e.modelConfigSet=await c.request('session/set_config_option',{sessionId:sid,configId:modelConfig.id,value:modelConfig.currentValue});
    if(!supplemental&&init.result.agentCapabilities?.loadSession){await c.stop();c=new Client(name,cwd,e);await c.initialize();c.stage='load';const r=await c.request('session/load',{sessionId:sid,cwd,mcpServers:[]});e.load={ms:r.ms,result:r.result??safeError(r)};if(r.result)await prompt('continued','Reply with just RESUMED. Do not use tools.');}
  }finally{
    if(c)await c.stop();e.settingsChanges=changes(before,metadata(settings));e.settingsBaselineFiles=Object.keys(before).length;
    if(!inRoot(os.tmpdir(),parent)||!path.basename(parent).startsWith('orca-acp-p1-'))throw Error('invalid cleanup root');
    fs.rmSync(parent,{recursive:true,force:true});e.tempRemoved=!fs.existsSync(parent);
    fs.writeFileSync(new URL(`./${name}${single?'-fixture':supplemental?'-supplemental':''}-evidence.json`,import.meta.url),JSON.stringify(e,null,2));
  }
  return e;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){run(process.argv[2],process.argv.includes('--full'),process.argv.includes('--supplemental'),process.argv.includes('--single')).then(e=>console.log(JSON.stringify({name:e.name,stages:e.stages.map(s=>({label:s.label,ms:s.ms,result:s.result,check:s.check})),cancel:e.cancel,tempRemoved:e.tempRemoved}))).catch(()=>{console.error('Probe failed; inspect sanitized evidence.');process.exitCode=1;});}
