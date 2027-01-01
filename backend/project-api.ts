import type {IncomingMessage,ServerResponse} from 'node:http';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {createTeamApi,type TeamApi} from './team-api.js';
import type {RuntimeManager} from './runtime.js';
import {ProjectError,gitState,initProjectGit,projectFields,suggestCheck,type StoredProject} from './project-store.js';
import {readOrg} from './org-store.js';
import {teamSummary,type AppEvent,type ErrorCode} from '../shared/app-api.js';
import {tokenEquals} from './token-compare.js';
import {shareAdmission} from './admission.js';
import type {Deps as HostDeps} from './host-runner.js';
export const projectData=(appData:string,id:string)=>join(appData,'projects',createHash('sha256').update(id).digest('hex'));
export function createProjectApi(runtime:RuntimeManager,appData:string,makeTeam:typeof createTeamApi=createTeamApi,prepareLocal?:HostDeps['prepareLocal'],acpEvent?:HostDeps['acpEvent']){
 const teams=new Map<string,{repo:string;api:TeamApi}>();let closed=false;let announce=(event:AppEvent)=>{};
 const mutations=new Set<string>();
 const emit=(event:AppEvent)=>announce(event);
 // The start folder of the old scripts keeps the settings it already has in its own data folder.
 const own=new Map<string,string>();
 const data=(id:string)=>own.get(id)??projectData(appData,id);
 const register=(project:StoredProject)=>shareAdmission(data(project.id),appData,join(project.rootCwd,'data'));
 for(const project of runtime.projectList())register(project);
 async function info(project:StoredProject){return {...project,git:await gitState(project.rootCwd),suggestedCheck:await suggestCheck(project.rootCwd),team:teamSummary((await readOrg(join(data(project.id),'org','org.json'))).org)};}
 function team(project:StoredProject){
  let item=teams.get(project.id);
  if(!item){const settings=()=>runtime.projectList().find(p=>p.id===project.id);const api=makeTeam({repo:project.rootCwd,data:data(project.id),admissionData:appData,settings,prepareLocal,acpEvent});api.subscribeGoals((goal,status)=>emit({type:'goal',project:project.id,goal,status}));item={repo:project.rootCwd,api};teams.set(project.id,item);}
  return item.api;
 }
 const code=(status:number):ErrorCode=>({400:'INVALID',403:'FORBIDDEN',404:'NOT_FOUND',405:'METHOD',409:'BUSY',413:'TOO_LARGE',415:'CONTENT_TYPE'} as Record<number,ErrorCode>)[status]??'INTERNAL';
 return {
  // Only the server's start folder comes this way (lifecycle.ts).
  forProject(project:StoredProject){
   const legacy=join(project.rootCwd,'data');
   if(!teams.has(project.id)&&existsSync(join(legacy,'org','org.json'))&&!existsSync(join(data(project.id),'org','org.json'))){own.set(project.id,legacy);register(project);}
   return team(project);
  },
  subscribe(listener:(event:AppEvent)=>void){announce=listener;},
  // Only projects already opened can be running something; counting opens none.
  activityCount(){return [...teams.values()].reduce((sum,item)=>sum+item.api.activityCount(),0);},
  async request(req:IncomingMessage,res:ServerResponse,path:string,params:URLSearchParams,token:string){
   if(path!=='/api/projects'&&!path.startsWith('/api/projects/'))return false;
   const respond=(status:number,value:unknown)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
   let mutation:string|undefined;
   try{
    if(!tokenEquals(req.headers['x-agent-world-token'],token)||req.headers.origin&&req.headers.origin!==`http://${req.headers.host}`||req.method!=='GET'&&req.headers.origin!==`http://${req.headers.host}`)throw new ProjectError('FORBIDDEN','허용되지 않은 요청입니다.',403);
    if(closed)throw new ProjectError('BUSY','앱을 종료하고 있습니다.',409);
    if(req.method==='PATCH'&&/^\/api\/projects\/[^/]+$/.test(path)||req.method==='POST'&&/^\/api\/projects\/[^/]+\/git$/.test(path)||req.method==='PUT'&&/^\/api\/projects\/[^/]+\/org$/.test(path)){mutation=path.split('/').slice(0,4).join('/');if(mutations.has(mutation)){mutation=undefined;throw new ProjectError('BUSY','프로젝트 요청을 처리하고 있습니다.',409);}mutations.add(mutation);}
    const method=req.method;
    const body=async()=>{
     if(!req.headers['content-type']?.startsWith('application/json'))throw new ProjectError('CONTENT_TYPE','JSON만 허용합니다.',415);
     const chunks:Buffer[]=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>128*1024)throw new ProjectError('TOO_LARGE','요청 크기를 줄이세요.',413);chunks.push(chunk);}
     try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new ProjectError('INVALID','JSON을 확인하세요.');}
    };
    if(path==='/api/projects'){
     if(method==='GET'){respond(200,{projects:await Promise.all(runtime.projectList().map(info))});return true;}
     if(method!=='POST')throw new ProjectError('METHOD','허용되지 않은 메서드입니다.',405);
     const input=projectFields(await body());if(Object.keys(input).some(k=>!['name','rootCwd'].includes(k))||!input.name||!input.rootCwd)throw new ProjectError('INVALID','이름과 폴더를 선택하세요.');
     const project=await runtime.addProject(input as {name:string;rootCwd:string});register(project);emit({type:'project',project:project.id});respond(201,await info(project));return true;
    }
    const match=/^\/api\/projects\/([^/]+)(.*)$/.exec(path)!;let id:string;try{id=decodeURIComponent(match[1]);}catch{throw new ProjectError('INVALID','프로젝트 번호를 확인하세요.');}
    let project=runtime.projectList().find(p=>p.id===id);if(!project)throw new ProjectError('NOT_FOUND','프로젝트를 찾을 수 없습니다.',404);
    const suffix=match[2];
    if(!suffix){
     if(method!=='PATCH')throw new ProjectError('METHOD','허용되지 않은 메서드입니다.',405);
     const patch=projectFields(await body());
     if(patch.rootCwd!==undefined&&teams.has(id)){
      const api=teams.get(id)!.api;if(await api.busy())throw new ProjectError('BUSY','실행 중에는 폴더를 바꿀 수 없습니다.',409);
      await api.close();teams.delete(id);own.delete(id);
     }
     project=await runtime.patchProject(id,patch);register(project);emit({type:'project',project:id});respond(200,await info(project));return true;
    }
    if(suffix==='/git'){
     if(method!=='POST')throw new ProjectError('METHOD','허용되지 않은 메서드입니다.',405);
     const input=await body();
     if(input?.action==='land'){
      if(typeof input.goal!=='string'||Object.keys(input).length!==2)throw new ProjectError('INVALID','작업을 확인하세요.');
      try{await team(project).land(input.goal);}
      catch(error){const e=error as {code?:ErrorCode;status?:number;message:string};
       throw new ProjectError(e.code==='UNSAVED_FILES'||e.code==='NOT_HELD'?e.code:e.code==='NOT_FOUND'?'NOT_HELD':e.code??'NOT_HELD',/^[가-힣]/.test(e.message)?e.message:'결과를 합치지 못했습니다.',e.status??409);}
      emit({type:'project',project:id});respond(200,await info(project));return true;
     }
     if(!input||input.action!=='init'||Object.keys(input).length!==1)throw new ProjectError('INVALID','작업을 확인하세요.');
     if(teams.has(id)&&await teams.get(id)!.api.busy())throw new ProjectError('BUSY','실행 중에는 저장소를 만들 수 없습니다.',409);
     await initProjectGit(project.rootCwd);emit({type:'project',project:id});respond(200,await info(project));return true;
    }
    if(!/^\/(org|goals(?:\/.*)?|roi)$/.test(suffix))throw new ProjectError('NOT_FOUND','API를 찾을 수 없습니다.',404);
    // Adapt old error bodies at the project boundary without changing the legacy API.
    const end=res.end.bind(res);res.end=((chunk:any,...args:any[])=>{
     if(typeof chunk==='string'){try{const row=JSON.parse(chunk);if(row.error&&!row.code)chunk=JSON.stringify({...row,code:code(res.statusCode)});}catch{}}
     return (end as any)(chunk,...args);
    }) as typeof res.end;
    const handled=await team(project).request(req,res,'/api'+suffix,params,token);
    if(handled&&method!=='GET')emit(suffix==='/org'?{type:'org',project:id}:{type:'project',project:id});
    return handled;
   }catch(error){const e=error instanceof ProjectError?error:new ProjectError('INVALID','프로젝트 요청을 처리하지 못했습니다.');respond(e.status,{error:e.message,code:e.code});return true;}
   finally{if(mutation)mutations.delete(mutation);}
  },
  async close(){closed=true;await Promise.all([...teams.values()].map(t=>t.api.close()));},
 };
}
export type ProjectApi=ReturnType<typeof createProjectApi>;
