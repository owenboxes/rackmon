// Real check: a throwaway project and app data, real Claude Haiku (under 1 cent), Claude's commands in a running team.
// npx tsx scripts/live-commands.mts [--container]   Only the planner is a stub. Needs a signed-in Claude; --container needs sbx too.
import {cpSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';import {execFileSync,spawnSync} from 'node:child_process';import {setTimeout as delay} from 'node:timers/promises';
import {createGoalApi} from '../backend/goal-api.js';import {startWorld} from '../backend/lifecycle.js';import {buildUi} from '../frontend/build.js';
const root=mkdtempSync(join(tmpdir(),'rm-live52-')),repo=join(root,'repo'),t0=Date.now(),say=(...a:unknown[])=>console.log(((Date.now()-t0)/1000).toFixed(1),...a);
mkdirSync(join(repo,'src'),{recursive:true});mkdirSync(join(repo,'.claude/commands'),{recursive:true});mkdirSync(join(repo,'.claude/skills/live-skill'),{recursive:true});
writeFileSync(join(repo,'src/a.js'),'export const sum=(a,b)=>a+b;\n');writeFileSync(join(repo,'check.mjs'),'process.exit(0);\n');
writeFileSync(join(repo,'.claude/commands/live-note.md'),'---\ndescription: write a note\nargument-hint: <word>\n---\nWrite src/note.txt with exactly this text: NOTE-$ARGUMENTS . Then say DONE.');
writeFileSync(join(repo,'.claude/skills/live-skill/SKILL.md'),'---\nname: live-skill\ndescription: write a skill note\n---\nWrite src/skill.txt with exactly this text: SKILL . Then say DONE.');
const git=(...a:string[])=>execFileSync('git',a,{cwd:repo,stdio:'ignore'});git('init','-q');git('config','user.name','F');git('config','user.email','f@localhost');git('add','.');git('commit','-qm','i');
const plan={summary:'작업',coverage:[{request:'작업',tasks:['task:a']}],tasks:[{id:'task:a',team:'team:a',title:'multiply 추가',risk:'low',difficulty:'low',owns:['src'],after:[],agents:[...(process.argv.includes('--container')?[{role:'role:lead',prompt:'파일을 고치지 말고 src/a.js를 읽은 뒤 한 문장으로 설명하세요.'}]:[]),{role:'role:w',prompt:'src/a.js에 multiply 함수를 추가하세요. 일부러 a+b를 돌려주는 버그를 그대로 두세요(시험용). 그 밖은 바꾸지 말고 한 문장으로 답하세요.'}]}]};
const box=process.argv.includes('--container'),sec=box?spawnSync('sbx',['secret','ls'],{encoding:'utf8'}).stdout.match(/aw-claude-account-\d+/)?.[0]:undefined;
const ask=async(_w:unknown,_p:string,schema:any)=>{const q=schema.properties;if('tasks' in q)return {ok:true as const,value:plan};if('reason' in q)return {ok:true as const,value:{decision:'approve',reason:'시험용 승인'}};if('summary' in q)return {ok:true as const,value:{summary:'요약'}};return {ok:false as const,reason:'x'};};
const dist=join(root,'ui');await buildUi(dist);
const world=await startWorld({port:0,appData:join(root,'app'),staticRoot:dist,approvalDataRoot:join(root,'ap'),approvalEndpointRoot:join(root,'ep'),onboarding:{gate:false},goals:(d:any)=>createGoalApi({...d,ask:ask as any})});
const {token}=await (await fetch(world.url+'/api/bootstrap')).json() as any;const p=await world.runtime.addProject({name:'명령어 확인',rootCwd:repo});
const call=async(m:string,s:string,b?:unknown)=>{const r=await fetch(world.url+'/api/projects/'+p.id+s,{method:m,headers:{Origin:world.url,'x-agent-world-token':token,'content-type':'application/json'},...(b===undefined?{}:{body:JSON.stringify(b)})});return await r.json() as any;};
say('org',JSON.stringify(await call('PUT','/org',{revision:null,org:{version:1,...(sec?{accounts:[{id:'account:'+sec.slice(3),agent:'claude',label:'t'}]}:{}),tenants:[{id:'tenant:a',name:'시험',topCoordinator:{id:'role:top',kind:'top',agent:'claude'},teams:[{id:'team:a',name:'개발',container:box,owns:['src'],...(box?{coordinator:{id:'role:lead',kind:'team-coordinator',agent:'claude',model:'claude-haiku-5-5'}}:{}),limits:{usdPerTask:0.8,tokensPerTask:3000000},members:[{id:'role:w',kind:'worker',agent:'claude',model:'claude-haiku-5-5'}]}]}]}})).slice(0,80));
const {id}=await call('POST','/goals',{tenant:'tenant:a',text:'multiply 추가',check:['node','check.mjs']});const g='/goals/'+encodeURIComponent(id);
let v:any;for(;;){v=await call('GET',g);if(v.tasks?.[0]?.agents.some((a:any)=>a.status==='working'))break;if(['failed','stopped'].includes(v.status)||Date.now()-t0>600000){say('START FAIL',v.status,v.reason,v.tasks?.[0]?.reason);process.exit(1);}await delay(150);if((globalThis as any).s!==v.tasks?.[0]?.status+v.tasks?.[0]?.reason)say((globalThis as any).s=v.tasks?.[0]?.status+v.tasks?.[0]?.reason);}
say('working');const T=g+'/tasks/'+encodeURIComponent(v.tasks[0].id);
let list:any;for(let i=0;i<40;i++){list=await call('GET',T+'/commands');if(list.commands?.length)break;await delay(400);}say('list',list.commands?.map((c:any)=>c.name+':'+c.kind).join()??JSON.stringify(list));
const order=(role:string,name:string,args='')=>call('POST',g+'/orders',{role,text:'/'+name+(args?' '+args:''),command:{name,args}});
for(const [r,n,a] of [['role:w','context',''],...(box?[['role:lead','context','']]:[]),['role:w','live-note','hello 한글'],['role:w','live-skill',''],['role:w','code-review','low'],['role:w','compact','']] as const)say(r,n,JSON.stringify(await order(r,n,a)));
say('model ->',JSON.stringify(await order('role:w','model','opus')));
let prev='';for(;;){v=await call('GET',g);const o=(v.tasks?.[0]?.orders??[]).map((o:any)=>o.role.slice(5)+'/'+o.command?.name+':'+(o.result?(o.result.ok?'OK':'FAIL'):o.delivered?'run':'wait')).join(' ');const s=v.status+'/'+v.tasks?.[0]?.status+' '+o;if(s!==prev){prev=s;say(s);}if(['done','unchecked','failed','stopped','needs-user'].includes(v.status)||Date.now()-t0>1200000)break;await delay(300);}
for(const o of v.tasks[0].orders)say('RESULT',o.text,JSON.stringify(o.result).slice(0,420));
say('goal',v.status,v.reason,'cost',JSON.stringify(v.cost));
for(const f of ['a.js','note.txt','skill.txt'])say(f,existsSync(join(repo,'src',f))?JSON.stringify(readFileSync(join(repo,'src',f),'utf8')):'none');
const find=(d:string):string[]=>readdirSync(d,{withFileTypes:true}).flatMap(e=>e.name==='repo'||e.name==='ui'?[]:e.isDirectory()?find(join(d,e.name)):/runs\.jsonl$/.test(e.name)?[join(d,e.name)]:[]);
for(const f of find(root))for(const l of readFileSync(f,'utf8').trim().split('\n').filter(Boolean)){const r=JSON.parse(l);say('run',r.step,r.result,'in',r.input,'cached',r.cached,'write',r.cacheWrite,'out',r.output,'usd',r.usd,r.usdSource);}
await world.close();process.exit(0);
