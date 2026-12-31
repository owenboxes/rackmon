import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,readdir,lstat,realpath,appendFile,mkdir} from 'node:fs/promises';
import {join,dirname,isAbsolute} from 'node:path';
import type {Project} from '../shared/workplace.js';
import type {ErrorCode,GitState,ProjectPatch} from '../shared/app-api.js';
import {PRODUCT} from '../shared/product.js';
export type StoredProject=Project&{pinned:boolean;instructions:string;setup:string[]|null;check:string[]|null};
export class ProjectError extends Error{constructor(readonly code:ErrorCode,message:string,readonly status=400){super(message);}}
export function projectFields(value:unknown):ProjectPatch{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new ProjectError('INVALID','프로젝트 설정을 확인하세요.');
 const row=value as Record<string,unknown>;
 for(const [key,v] of Object.entries(row)){
  if(!['name','rootCwd','pinned','instructions','setup','check'].includes(key))throw new ProjectError('INVALID','프로젝트 설정을 확인하세요.');
  const valid=key==='pinned'?typeof v==='boolean':key==='setup'||key==='check'?v===null||Array.isArray(v)&&v.length>0&&v.length<=100&&v.every(x=>typeof x==='string'&&x.length>0&&x.length<=4096&&!x.includes('\0')):typeof v==='string'&&!v.includes('\0')&&v.length<=(key==='instructions'?32000:key==='rootCwd'?1024:80)&&(key==='instructions'||!!v.trim());
  if(!valid)throw new ProjectError('INVALID','프로젝트 설정을 확인하세요.');
 }
 return row as ProjectPatch;
}
export function storedProject(project:Project,value:unknown={}):StoredProject{
 const row=value as Partial<StoredProject>;
 return {...project,pinned:row.pinned===true,instructions:typeof row.instructions==='string'?row.instructions:'',setup:Array.isArray(row.setup)?row.setup:null,check:Array.isArray(row.check)?row.check:null};
}
const exec=promisify(execFile);
async function git(repo:string,args:string[]){return (await exec('git',['--no-replace-objects','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{cwd:repo,windowsHide:true,maxBuffer:1024*1024})).stdout.trim();}
export async function gitState(repo:string):Promise<GitState>{
 try{if(!(await lstat(repo)).isDirectory())return {state:'missing'};}catch{return {state:'missing'};}
 try{await git(repo,['rev-parse','--git-dir']);}catch{return {state:'none'};}
 try{await git(repo,['rev-parse','HEAD']);}catch{return {state:'empty'};}
 return {state:'ready',branch:await git(repo,['symbolic-ref','--short','HEAD']).catch(()=>null),dirty:!!await git(repo,['status','--porcelain'])};
}
export async function suggestCheck(repo:string):Promise<string[]|null>{
 try{const pkg=JSON.parse(await readFile(join(repo,'package.json'),'utf8'));if(typeof pkg.scripts?.test==='string')return ['npm','test'];}catch{}
 for(const [file,command] of [['Cargo.toml',['cargo','test']],['go.mod',['go','test','./...']],['pytest.ini',['python','-m','pytest']],['Makefile',['make','test']]] as const){try{const text=await readFile(join(repo,file),'utf8');if(file!=='Makefile'||/^test\s*:/m.test(text))return [...command];}catch{}}
 return null;
}
export async function initProjectGit(repo:string){
 let repository=false;try{await git(repo,['rev-parse','--git-dir']);repository=true;}catch{}
 if(repository){
  const root=await git(repo,['rev-parse','--show-toplevel']).catch(()=>null);
  const key=(path:string)=>process.platform==='win32'?path.toLowerCase():path;
  if(!root||key(await realpath(root))!==key(await realpath(repo))||await git(repo,['rev-list','--all','--max-count=1']).catch(()=>'unknown'))throw new ProjectError('GIT_READY','이미 저장소이거나 저장소 안에 있는 폴더입니다.',409);
 }
 const excluded=['node_modules','dist','build','.venv','venv','__pycache__','target','.next','.nuxt','coverage','.cache'];
 const secrets:string[]=[];
 async function scan(folder:string,prefix=''){
  for(const row of await readdir(folder,{withFileTypes:true})){
   if(excluded.includes(row.name)||row.name==='.git'&&folder===repo)continue;
   const path=prefix+row.name;
   if(/^(?:\.env(?:[.-].*)?|.*\.(?:pem|key|p12|pfx)|credentials(?:\..*)?)$/i.test(row.name))secrets.push(path);
   if(row.isSymbolicLink())throw new ProjectError('INVALID','바로 가기 파일을 확인한 뒤 변경 기록을 시작하세요.');
   if(row.isDirectory())await scan(join(folder,row.name),path+'/');
  }
 }
 await scan(repo);
 if(secrets.length)throw new ProjectError('INVALID','비밀 설정 파일을 먼저 확인하세요: '+secrets.join(', '));
 try{
  if(!repository)await git(repo,['init']);
  const location=await git(repo,['rev-parse','--git-path','info/exclude']),file=isAbsolute(location)?location:join(repo,location);
  try{if((await lstat(file)).isSymbolicLink())throw Error();}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  await mkdir(dirname(file),{recursive:true});await appendFile(file,'\n'+excluded.join('\n')+'\n',{mode:0o600});
  const identity:string[]=[];
  try{await git(repo,['var','GIT_AUTHOR_IDENT']);await git(repo,['var','GIT_COMMITTER_IDENT']);}
  catch{identity.push('-c','user.name='+PRODUCT,'-c','user.email=local');}
  await git(repo,['add','--all']);await git(repo,[...identity,'-c','commit.gpgsign=false','commit','--allow-empty','-m','Initial project']);
 }
 catch{throw new ProjectError('WRITE_FAILED','변경 기록을 시작하지 못했습니다. 저장소 상태를 확인하세요.',409);}
}
