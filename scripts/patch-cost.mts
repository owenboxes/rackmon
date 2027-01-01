// npx tsx scripts/patch-cost.mts --out <new system temporary directory>
// Existing app connections only; no new dependencies.
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join, relative, resolve, isAbsolute, sep} from 'node:path';
import {Readable} from 'node:stream';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {createGoalApi} from '../backend/goal-api.js';
import {createHostRunner, type Deps as HostDeps} from '../backend/host-runner.js';
import {type Ask} from '../backend/top-agent.js';
import {validateOrg} from '../shared/org.mjs';
import {BRANCHES} from './classify-eval.mjs';
export type RunSpec = {key:string; phase:'pilot'|'measure'; goal:string; classified:boolean};
type Used = {withCache:number|null; withoutCache:number|null; usd:number|null; calls:number; unknownTokens:number; unknownUsd:number};
type Result = RunSpec & {status:string; correct:boolean|null; route:string; seconds:number; usage:Used; reason:string|null; root:string};
const MODEL='claude-sonnet-5-6', CLASSIFIER='claude-haiku-5-5';
const files: Record<string,string> = {
  'src/strings.mjs': "export const title = s => s.split(' ').map(w => w[0].toUpperCase()+w.slice(1)).join(' ');\n",
  'src/numbers.mjs': 'export const clamp = (n, min, max) => Math.min(max, Math.max(min,n));\n',
  'src/arrays.mjs': 'export const unique = xs => [...new Set(xs)];\n',
  'src/date.mjs': "export const dateKey = date => date.toISOString().slice(0,10);\n",
  'src/parse.mjs': "export const parseRow = line => {const [name,qty,price] = line.split(',');return {name,qty:Number(qty),price:Number(price)};};\n",
  'src/calculate.mjs': 'export const subtotal = row => row.qty*row.price;\n',
  'src/report.mjs': "import {subtotal} from './calculate.mjs';\nexport const report = rows => rows.map(row => ({name:row.name,total:subtotal(row)}));\n",
  'src/index.mjs': "import {parseRow} from './parse.mjs';\nimport {report} from './report.mjs';\nexport const invoice = text => report(text.split('\\n').filter(Boolean).map(parseRow));\n",
  'tests/base.test.mjs': "import {test} from 'node:test';import assert from 'node:assert/strict';import {invoice} from '../src/index.mjs';import {title} from '../src/strings.mjs';import {clamp} from '../src/numbers.mjs';import {unique} from '../src/arrays.mjs';import {dateKey} from '../src/date.mjs';test('base',()=>{assert.deepEqual(invoice('pen,2,3'),[{name:'pen',total:6}]);assert.equal(title('hello world'),'Hello World');assert.equal(clamp(4,0,3),3);assert.deepEqual(unique([1,1]),[1]);assert.equal(dateKey(new Date('2020-01-02T00:00:00Z')),'2020-01-02');});\n",
};
// Oracles stay outside all model-visible repositories and prompts.
const goals = [
  {id:'e1',text:'Fix title in src/strings.mjs so empty or whitespace-only input returns an empty string, and arbitrary surrounding/repeated whitespace is normalized to a single space. Keep capitalization of the first letter of each word and leave other letters unchanged.',
    check:"const {title}=await load('strings');assert.equal(title(''),'');assert.equal(title('  \\t '),'');assert.equal(title('  hello \\t wORLD  '),'Hello WORLD');"},
  {id:'e2',text:'Update clamp in src/numbers.mjs to accept bounds in either order: clamp(n,10,0) must behave like clamp(n,0,10). Preserve ordered bounds behavior.',
    check:"const {clamp}=await load('numbers');for(const n of [-4,0,4,10,20])assert.equal(clamp(n,10,0),Math.min(10,Math.max(0,n)));assert.equal(clamp(1.5,2,-2),1.5);"},
  {id:'e3',text:'Add exported chunk(xs,size) in src/arrays.mjs. Return consecutive arrays of at most size items without mutating xs. Empty input gives []. Reject nonpositive or noninteger size with RangeError. Preserve unique.',
    check:"const {chunk,unique}=await load('arrays');const xs=[1,2,3,4,5];assert.deepEqual(chunk(xs,2),[[1,2],[3,4],[5]]);assert.deepEqual(xs,[1,2,3,4,5]);assert.deepEqual(chunk([],3),[]);for(const n of [0,-1,1.5,NaN])assert.throws(()=>chunk(xs,n),RangeError);assert.deepEqual(unique([1,1]),[1]);"},
  {id:'e4',text:'Add exported addDays(date,days) in src/date.mjs. Return a new Date offset by integer UTC calendar days, keeping UTC time of day, without mutating input. Reject noninteger days with RangeError. Preserve dateKey.',
    check:"const {addDays,dateKey}=await load('date');const d=new Date('2024-02-28T18:30:00Z');assert.equal(addDays(d,2).toISOString(),'2024-03-01T18:30:00.000Z');assert.equal(addDays(d,-1).toISOString(),'2024-02-27T18:30:00.000Z');assert.equal(d.toISOString(),'2024-02-28T18:30:00.000Z');assert.throws(()=>addDays(d,.5),RangeError);assert.equal(dateKey(d),'2024-02-28');"},
  {id:'h1',text:'Extend invoice pipeline across parse.mjs, calculate.mjs, report.mjs and index.mjs to support optional fourth CSV column discountPercent (default 0). parseRow exposes discountPercent; subtotal applies it to qty*price and rounds to two decimals. Reject discounts outside 0..100 or nonfinite with RangeError. invoice(text,{discountPercent}) uses that value only when a row omits its fourth column; omitted options mean 0. report returns only {name,total}. Preserve three-column inputs. Update visible tests.',
    check:"const {invoice}=await load('index');const {parseRow}=await load('parse');const {subtotal}=await load('calculate');const {report}=await load('report');assert.equal(parseRow('a,2,5').discountPercent,0);assert.equal(subtotal({qty:3,price:1.99,discountPercent:10}),5.37);assert.deepEqual(report([{name:'x',qty:2,price:10,discountPercent:25}]),[{name:'x',total:15}]);assert.deepEqual(invoice('a,2,5\\nb,1,10,0',{discountPercent:20}),[{name:'a',total:8},{name:'b',total:10}]);for(const v of [-1,101,NaN])assert.throws(()=>subtotal({qty:1,price:1,discountPercent:v}),RangeError);"},
  {id:'h2',text:'Implement integer minor-unit arithmetic throughout invoice pipeline. parseRow preserves price and adds unitCents by parsing original decimal text exactly (zero, one or two fractional digits; negatives allowed); reject invalid prices or more than two decimals with RangeError. subtotal uses unitCents when supplied and otherwise price converted to cents; qty must be a nonnegative safe integer or throw RangeError. Keep subtotal returning dollars. report(rows,{minorUnits:true}) returns {name,totalCents} instead of {name,total}; default shape unchanged. invoice(text,options) forwards this option. Update visible tests.',
    check:"const {invoice}=await load('index');const {parseRow}=await load('parse');const {subtotal}=await load('calculate');const {report}=await load('report');assert.equal(parseRow('x,3,0.29').unitCents,29);assert.equal(parseRow('x,1,-1.2').unitCents,-120);assert.equal(subtotal({qty:3,price:.29}),.87);assert.equal(subtotal({qty:2,price:99,unitCents:29}),.58);assert.deepEqual(report([{name:'a',qty:3,price:.29}],{minorUnits:true}),[{name:'a',totalCents:87}]);assert.deepEqual(invoice('x,3,0.29',{minorUnits:true}),[{name:'x',totalCents:87}]);for(const price of ['1.001','abc','Infinity'])assert.throws(()=>parseRow('x,1,'+price),RangeError);for(const qty of [-1,.5,NaN])assert.throws(()=>subtotal({qty,price:1}),RangeError);"},
];
export function schedule():RunSpec[] {
  return [{key:'pilot-on',phase:'pilot',goal:'e1',classified:true},{key:'pilot-off',phase:'pilot',goal:'e1',classified:false},
    ...['e3','h1','e1','e4','h2','e2'].flatMap((goal,i) => [true,false].map(classified =>
      ({key:`m${i+1}-${classified?'on':'off'}`,phase:'measure' as const,goal,classified})))];
}
export function aggregate(rows:any[]):Used {
  const sum=(keys:string[]) => rows.length && rows.every(r=>keys.every(k=>typeof r[k]==='number'&&Number.isFinite(r[k])&&r[k]>=0))
    ? rows.reduce((s,r)=>s+keys.reduce((a,k)=>a+r[k],0),0) : null;
  return {withCache:sum(['input','cached','cacheWrite','output']),withoutCache:sum(['input','cacheWrite','output']),usd:sum(['usd']),calls:rows.length,
    unknownTokens:rows.filter(r=>['input','cached','cacheWrite','output'].some(k=>r[k]==null)).length,unknownUsd:rows.filter(r=>r.usd==null).length};
}
function save(file:string,value:unknown) {mkdirSync(dirname(file),{recursive:true});writeFileSync(file+'.tmp',JSON.stringify(value,null,2),{flush:true});renameSync(file+'.tmp',file);}
function read(file:string):any {return JSON.parse(readFileSync(file,'utf8'));}
function inside(parent:string,path:string) {const rel=relative(resolve(parent),resolve(path));return rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel));}
// Where a path that may not exist yet really is: links are followed in the part that does. A link to nowhere throws.
function realPlace(path:string):string {
  try{lstatSync(path);}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT'||dirname(path)===path)throw error;return join(realPlace(dirname(path)),basename(path));}
  return realpathSync(path);
}
function safeRoot(root:string) {
  const product=realpathSync(fileURLToPath(new URL('..',import.meta.url))),temp=realpathSync(tmpdir());
  // Real places on both sides (the temporary folder of macOS is behind a link), and before anything is made.
  const place=realPlace(resolve(root));
  if(inside(product,place)||!inside(temp,place)) throw Error('Output must be separate under system temp.');
  mkdirSync(place,{recursive:true});
  if(!inside(temp,realpathSync(root))||inside(product,realpathSync(root)))throw Error('Unsafe output junction.');
}
function git(repo:string,...args:string[]) {
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  return execFileSync('git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{cwd:repo,env,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
}
function initRepo(repo:string) {
  mkdirSync(repo,{recursive:true});if(existsSync(join(repo,'.git')))throw Error('Existing repository');
  git(repo,'init','-q','-b','main');
  if(realpathSync(git(repo,'rev-parse','--absolute-git-dir'))!==realpathSync(join(repo,'.git')))throw Error('Git directory escaped');
  git(repo,'config','--local','user.name','Cost Fixture');git(repo,'config','--local','user.email','fixture@localhost');
  for(const [name,body] of Object.entries(files)){mkdirSync(dirname(join(repo,name)),{recursive:true});writeFileSync(join(repo,name),body);}
  git(repo,'add','--all');git(repo,'commit','-q','-m','fixture');
}
function org(classified:boolean) {
  const role=(id:string,kind:string)=>({id,kind,agent:'claude',model:MODEL});
  const tenant:any={id:'tenant:cost',name:'Cost fixture',topCoordinator:role('role:top','top'),teams:[{id:'team:code',name:'Code',owns:['src','tests'],container:false,
    coordinator:role('role:lead','team-coordinator'),members:[role('role:worker','worker')]}]};
  if(classified)tenant.patch={version:1,modules:[{id:'classify:cost',kind:'classify',name:'Cost routing',branches:BRANCHES,by:{type:'model',agent:'claude',model:CLASSIFIER}}],
    cables:[{from:'goal',to:'classify:cost'},{from:'classify:cost',out:'easy',to:'team:code'},{from:'classify:cost',out:'hard',to:'coordinator'}]};
  const result={version:1,tenants:[tenant]};
  const errors=validateOrg(result).errors;if(errors.length)throw Error(JSON.stringify(errors));return result;
}
async function request(api:ReturnType<typeof createGoalApi>,method:string,path:string,body?:unknown):Promise<any> {
  // Real handler, in memory: no HTTP listener, credentials or external endpoint.
  const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]) as IncomingMessage;
  req.method=method;req.headers={'x-agent-world-token':'',host:'fixture.local',origin:'http://fixture.local','content-type':'application/json'};
  let code=0,value='';
  const res={writeHead:(n:number)=>{code=n;},end:(s:string)=>{value=s;}} as unknown as ServerResponse;
  await api.request(req,res,path,'');
  if(code>=400)throw Error(`Goal API ${code}: ${JSON.parse(value).code}`);return JSON.parse(value);
}
function logs(data:string) {
  const names=[join(data,'teams','runs.jsonl'),...(existsSync(join(data,'goals'))?readdirSync(join(data,'goals')).filter(n=>n.endsWith('.runs.jsonl')).map(n=>join(data,'goals',n)):[])];
  return names.flatMap(name=>existsSync(name)?readFileSync(name,'utf8').split('\n').filter(Boolean).map(line=>{
    try{return JSON.parse(line);}catch{return {input:null,cached:null,cacheWrite:null,output:null,usd:null};}
  }):[]);
}
function verify(repo:string,goal:typeof goals[number]) {
  const code=`import assert from 'node:assert/strict';import {pathToFileURL} from 'node:url';const load = name => import(pathToFileURL(process.cwd()+'/src/'+name+'.mjs'));${goal.check}`;
  return spawnSync(process.execPath,['--input-type=module','-e',code],{cwd:repo,windowsHide:true,timeout:30000,stdio:'pipe'}).status===0;
}
export async function runOne(root:string,spec:RunSpec,injected:{ask?:Ask;host?:Partial<HostDeps>}={}):Promise<Result> {
  safeRoot(root);
  if(!/^[a-z0-9-]+$/.test(spec.key))throw Error('Invalid run key');
  const goal=goals.find(g=>g.id===spec.goal);if(!goal)throw Error('Unknown goal');
  const dir=join(root,spec.key),resultFile=join(dir,'result.json');
  if(existsSync(resultFile)) {
    const previous=read(resultFile);
    if(Object.keys(spec).some(k=>previous[k]!==spec[k as keyof RunSpec]))throw Error('Completed run configuration changed');
    return previous;
  }
  const repo=join(dir,'repo'),data=join(dir,'data'),stateFile=join(dir,'state.json');
  // Landing inherits Git variables; refuse rather than changing the caller environment.
  if(Object.keys(process.env).some(k=>/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(k)))throw Error('Inherited Git overrides are not allowed');
  if(!existsSync(stateFile)) {
    if(existsSync(dir))throw Error('Incomplete initialization; inspect before continuing.');
    initRepo(repo);save(join(data,'org','org.json'),org(spec.classified));save(stateFile,{spec,elapsed:0,id:null});
  }
  const state=read(stateFile);if(JSON.stringify(state.spec)!==JSON.stringify(spec))throw Error('Run configuration changed');
  if(realpathSync(git(repo,'rev-parse','--absolute-git-dir'))!==realpathSync(join(repo,'.git')))throw Error('Unsafe resumed Git directory');
  const host=createHostRunner({data:join(data,'teams'),folder:task=>{if(!task.folder)throw Error('Missing host folder');return task.folder;},...injected.host});
  const unused=():never=>{throw Error('Container runner must not be used');};
  const api=createGoalApi({repo,data,landingDir:join(dir,'landing'),host,ask:injected.ask,
    runner:()=>({run:unused,status:unused,stop:unused,patch:unused,apply:unused,checkApplied:unused,changes:unused,recordAudit:unused,order:unused,model:unused}),
    settings:()=>({instructions:'Use only src/ and tests/. No dependencies, hooks, settings, network access, or git commands. Preserve existing APIs except requested changes. Run node --test tests/base.test.mjs.',check:['node','--test','tests/base.test.mjs']})});
  const started=performance.now(),elapsedBefore=state.elapsed;
  let view:any,status='error',reason:string|null=null;
  const resuming=!!state.id;
  try {
    if(!state.id) {
      const stored=existsSync(join(data,'goals'))?readdirSync(join(data,'goals')).filter(n=>n.endsWith('.json')):[];
      if(stored.length>1)throw Error('Ambiguous saved goal');
      state.id=stored.length?read(join(data,'goals',stored[0]!)).id:(await request(api,'POST','/api/goals',{tenant:'tenant:cost',text:goal.text})).id;
      save(stateFile,state);
    }
    view=await request(api,'GET','/api/goals/'+state.id);
    if(resuming&&view.status==='stopped')state.interrupted=true;
    if(view.status==='stopped'&&!view.limit)await request(api,'POST','/api/goals/'+state.id+'/resume',{});
    while(true) {
      view=await request(api,'GET','/api/goals/'+state.id);
      state.elapsed=elapsedBefore+(performance.now()-started)/1000;save(stateFile,state);
      if(['done','unchecked','failed','stopped','needs-user','waiting'].includes(view.status))break;
      if(performance.now()-started>20*60*1000){await request(api,'POST','/api/goals/'+state.id+'/stop',{});status='timeout';break;}
      await delay(500);
    }
    if(status!=='timeout')status=view.status;
    reason=view.reason??view.question??null;
  } catch(e) {reason=(e as Error).message.startsWith('Goal API')?(e as Error).message:'Tool failed; inspect isolated app records.';}
  finally {await api.close();}
  const recorded=logs(data);
  // An interrupted invocation may have been billed without a completed run record.
  if(state.interrupted||view?.cost?.partial)recorded.push({input:null,cached:null,cacheWrite:null,output:null,usd:null});
  const row:Result={...spec,status,reason,root:dir,route:view?.route?.at(-1)?.to??'coordinator',correct:view?.status==='done'?verify(repo,goal):null,
    seconds:elapsedBefore+(performance.now()-started)/1000,usage:aggregate(recorded)};
  save(resultFile,row);return row;
}
export function report(root:string,rows:Result[]) {
  const measured=rows.filter(r=>r.phase==='measure');
  const totals=(classified:boolean)=>{const arm=measured.filter(r=>r.classified===classified);const sum=(k:'withCache'|'withoutCache'|'usd')=>arm.length===6&&arm.every(r=>r.usage[k]!==null)?arm.reduce((n,r)=>n+r.usage[k]!,0):null;
    return {runs:arm.length,correct:arm.filter(r=>r.correct===true).length,withCache:sum('withCache'),withoutCache:sum('withoutCache'),usd:sum('usd'),seconds:arm.reduce((s,r)=>s+r.seconds,0)};};
  const on=totals(true),off=totals(false),saving=(a:number|null,b:number|null)=>a!==null&&b!==null&&b>0?1-a/b:null;
  const savings={withCache:saving(on.withCache,off.withCache),withoutCache:saving(on.withoutCache,off.withoutCache),usd:saving(on.usd,off.usd)};
  const passed=measured.length!==12||on.withCache===null||off.withCache===null||off.withCache<=0?null:
    measured.every(r=>r.status==='done'&&r.correct===true)&&on.withCache<=off.withCache*.8;
  save(join(root,'summary.json'),{model:MODEL,classifier:CLASSIFIER,approvalPolicy:'stop-and-record',on,off,savings,passed,rows});
  const n=(v:number|null)=>v===null?'unknown':String(v);
  writeFileSync(join(root,'report.md'),'# P2 cost comparison\n\n|Goal|Condition|Route|Status|Correct|Tokens incl cache|Tokens excl cache|USD|Seconds|\n|---|---|---|---|---|---|---|---|---|\n'+
    measured.map(r=>`|${r.goal}|${r.classified?'on':'off'}|${r.route}|${r.status}|${r.correct??'unknown'}|${n(r.usage.withCache)}|${n(r.usage.withoutCache)}|${n(r.usage.usd)}|${r.seconds.toFixed(1)}|`).join('\n')+
    `\n\nTotals: on ${JSON.stringify(on)}; off ${JSON.stringify(off)}.\n\nSavings: ${JSON.stringify(savings)}. 20% token criterion: ${passed===null?'unverified':passed?'PASS':'FAIL'}.\n\nLimits: six synthetic goals, one repetition, fixed alternating order, no statistical significance; caching and machine contention may affect measurements. Missing usage is unknown. USD from app records, not billing invoices. Pilots excluded. Human approval stops the run. One concurrent run (maximum allowed: two). Interrupted in-flight calls may lack usage. Cost criterion only; overall P2 accuracy not assessed. Product behavior: the direct path passes only the team lead to the host runner, so the configured worker does not run on that path. The baseline planner chooses its own role assignment.\n`);
  return {on,off,savings,passed};
}
async function main() {
  const {values}=parseArgs({options:{out:{type:'string'}}});if(!values.out)throw Error('--out required');
  const root=resolve(values.out);safeRoot(root);
  const manifest={version:1,model:MODEL,classifier:CLASSIFIER,branches:BRANCHES,goals,files,schedule:schedule(),approvalPolicy:'stop-and-record'};
  const fingerprint=createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),manifestFile=join(root,'manifest.json');
  if(existsSync(manifestFile)&&read(manifestFile).fingerprint!==fingerprint)throw Error('Manifest changed; use a new directory');
  if(!existsSync(manifestFile))save(manifestFile,{fingerprint,...manifest});
  const lock=join(root,'measurement.lock');
  if(existsSync(lock)) {
    const owner=read(lock).pid;
    if(!Number.isSafeInteger(owner)||owner<=1)throw Error('Unverifiable measurement lock');
    let alive=true;try{process.kill(owner,0);}catch(e){if((e as NodeJS.ErrnoException).code==='ESRCH')alive=false;}
    if(alive)throw Error('Measurement already has a live owner');
    unlinkSync(lock);
  }
  const fd=openSync(lock,'wx');writeFileSync(fd,JSON.stringify({pid:process.pid}));closeSync(fd);
  try {
    const rows:Result[]=[];
    for(const spec of schedule()) {
      const row=await runOne(root,spec);rows.push(row);report(root,rows);
      console.log(JSON.stringify({key:row.key,status:row.status,correct:row.correct,usage:row.usage,seconds:row.seconds}));
      if((spec.phase==='pilot'&&(row.status!=='done'||row.correct!==true))||['needs-user','waiting','stopped','timeout','error'].includes(row.status)){
        console.log('Stopped: inspect isolated app records.');break;
      }
    }
  } finally {unlinkSync(lock);}
  console.log(join(root,'report.md'));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
