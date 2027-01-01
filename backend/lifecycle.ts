import {dataFolder,withToolPath} from './platform.js';
import { resolve,join,dirname } from 'node:path';
import {mkdir,readFile,writeFile,stat,realpath} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createLocalModels} from './local-models.js';
import {createSetup,realSystem,type SetupSystem} from './setup.js';
import {createLocalChat} from './local-chat.js';
import type {AcpEvent} from './acp-agent.js';
import type {createGoalApi} from './goal-api.js';
import {createProjectApi,projectData} from './project-api.js';
import {createTeamApi,type TeamApi} from './team-api.js';
import { WorldStore } from './store.js';
import { RuntimeManager, sameFolder, type RuntimeOptions } from './runtime.js';
import {normalizeProjectRoot} from '../shared/workplace.js';
import { createWorldServer, type Options } from './server.js';
import { limitedErrorLog } from './crash-log.js';
export interface StartOptions {
  port:number;store?:WorldStore;staticRoot?:string;supervisorDir?:string;layoutFile?:string;layoutStore?:'app-data'|'project';appData?:string;
  supervisorDispatchFile?:string;supervisorNodePath?:string;dashboardActionsFile?:string;supervisorRequestsFile?:string;projectRoot?:string;approvalDataRoot?:string;approvalEndpointRoot?:string;
  providers?:RuntimeOptions['providers'];hookScript?:string;agySettingsFile?:string;
  onboarding?:RuntimeOptions['onboarding'];
  devMiddleware?:Options['devMiddleware'];
  errorLog?:(kind:string,detail:unknown)=>void;
  /** What stands for the PC when programs are set up: the desktop app's, which runs installers outside its guard, or a
   * check's pretend one. */
  setupSystem?:SetupSystem;
  /** Checks only: tool kinds and names of a local agent's permission requests, never their content. */
  acpEvent?:(event:AcpEvent)=>void;
  /** Checks only: a goal API with its own planner, so that no paid model is asked. */
  goals?:typeof createGoalApi;
}
export async function countActivity(terminals:readonly {state:string}[],projects:{activityCount?:()=>number},fallback:()=>Promise<number>){
  return terminals.filter(t=>t.state==='running').length+(projects.activityCount?projects.activityCount():await fallback());
}
export async function startWorld(options:StartOptions){
  if(!Number.isInteger(options.port)||options.port<0||options.port>65535)throw Error('Invalid local port');
  const store=options.store||new WorldStore();
  const errorLog=options.errorLog?limitedErrorLog(options.errorLog):undefined;
  // Opened from its icon on macOS, the app has a short PATH. Programs started without childEnvironment need this too.
  if(process.platform==='darwin')process.env.PATH=withToolPath(process.env.PATH);
  const appData=options.appData??(options.layoutFile&&options.layoutStore!=='project'?dirname(options.layoutFile):dataFolder());
  const empty=join(appData,'chat');await mkdir(empty,{recursive:true});
  if(options.layoutStore==='project'&&options.layoutFile){
    const target=join(appData,'workplace.json');
    try{await stat(target);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
      try{const saved=await readFile(options.layoutFile);await writeFile(target,saved,{flag:'wx',mode:0o600});}catch(error){if(!['ENOENT','EEXIST'].includes((error as NodeJS.ErrnoException).code!))throw error;}
    }
  }
  const runtime=new RuntimeManager({defaultCwd:empty,providers:options.providers,layoutFile:options.layoutStore==='project'?join(appData,'workplace.json'):options.layoutFile??join(appData,'workplace.json'),layoutStore:'app-data',hookScript:options.hookScript,agySettingsFile:options.agySettingsFile,onboarding:options.onboarding,errorLog});
  await runtime.initialize();
  // A project keeps the real path of its folder, and the start folder may be given through a link (/var on macOS).
  const folderKey=async(path:string)=>normalizeProjectRoot(await realpath(path).catch(()=>resolve(path)));
  let startProject:ReturnType<typeof runtime.projectList>[number]|undefined;
  if(options.projectRoot){
    const folder=resolve(options.projectRoot);
    const find=async()=>{
      const key=await folderKey(folder);
      for(const project of runtime.projectList())if(await folderKey(project.rootCwd)===key||await sameFolder(project.rootCwd,folder))return project;
      return undefined;
    };
    startProject=await find();
    if(!startProject){await runtime.addProject({name:'프로젝트',rootCwd:folder});startProject=await find();}
  }
  // As text, now: a project that moves to another folder later is no longer the start folder's.
  const startRoot=startProject&&resolve(startProject.rootCwd);
  const liveTeams=new Set<TeamApi>();
  const projects=createProjectApi(runtime,appData,team=>{
    const api=createTeamApi(options.goals?{...team,goals:options.goals}:team),close=api.close.bind(api);liveTeams.add(api);
    api.close=()=>{liveTeams.delete(api);return close();};return api;
  },model=>models.prepareModel(model),options.acpEvent);
  const teams=startProject?projects.forProject(startProject):undefined;
  // Nothing is asked of a model server until the screen or a team needs it.
  const models=createLocalModels({data:join(appData,'models'),busy:()=>projects.activityCount()+localChat.active(),organisations:()=>runtime.projectList().map(project=>{
    // The start folder may keep its settings in its own data folder, as createProjectApi's forProject does.
    const own=join(projectData(appData,project.id),'org','org.json'),old=join(project.rootCwd,'data','org','org.json');
    const legacy=startRoot!==undefined&&resolve(project.rootCwd)===startRoot&&!existsSync(own)&&existsSync(old);
    return {project:project.name,file:legacy?old:own};
  })});
  const localChat=createLocalChat({dir:join(appData,'local-chats'),models});
  // Only looks for the two programs here, and adds their folders to PATH. Installing waits for the user.
  const setup=createSetup(options.setupSystem??realSystem());
  setup.refreshPath();
  const server=createWorldServer({store,runtime,teams,projects,models,localChat,setup,supervisorDir:options.supervisorDir,supervisorDispatchFile:options.supervisorDispatchFile,supervisorNodePath:options.supervisorNodePath,dashboardActionsFile:options.dashboardActionsFile,supervisorRequestsFile:options.supervisorRequestsFile,projectRoot:options.projectRoot,approvalDataRoot:options.approvalDataRoot,approvalEndpointRoot:options.approvalEndpointRoot,staticRoot:options.staticRoot?resolve(options.staticRoot):undefined,devMiddleware:options.devMiddleware,errorLog});
  await server.supervisorReady();
  let closing:Promise<void>|undefined;
  try{await new Promise<void>((accept,reject)=>{server.once('error',reject);server.listen(options.port,'127.0.0.1',()=>{server.removeListener('error',reject);accept();});});}
  catch(error){runtime.close();throw error;}
  const address=server.address() as {port:number};const url=`http://127.0.0.1:${address.port}`;
  try{await server.userApproval.writeEndpoint(address.port);}catch(error){runtime.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));throw error;}
  // Count from live owners, never persisted statuses (a crashed run is not active).
  const activityCount=async()=>{
    const source=projects as typeof projects&{activityCount?:()=>number};
    const work=localChat.active()+await countActivity(runtime.snapshot().terminals,source,async()=>(await Promise.all([...liveTeams].map(api=>api.busy()))).filter(Boolean).length);
    // So is a program being set up. Its installer goes on when the app quits, the steps after it do not.
    // A CLI that is being updated is activity too. Read last, so that it matches what the caller reads next.
    return work+(setup.busy()?1:0)+(server.agentUpdates?.running().length??0);
  };
  return{store,runtime,server,url,activityCount,agentUpdates:server.agentUpdates,userApproval:server.userApproval,get supervisorActions(){return server.supervisorActions;},get supervisorRequests(){return server.supervisorRequests;},supervisorState:()=>server.supervisorState(),updateProjectRoot:()=>server.updateProjectRoot(),close(){return closing??=(async()=>{const stoppedTeams=projects.close(),stoppedModels=models.close(),stoppedChat=localChat.close();try{server.supervisorActions?.close();runtime.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await runtime.cleanup();await server.userApproval.removeEndpoint();}finally{await stoppedTeams;await stoppedModels;await stoppedChat;}})();}};
}
