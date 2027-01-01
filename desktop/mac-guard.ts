// The mac form of job-guard.cs, run by the packaged node: job-guard.mjs <app pid> <program> [arguments].
// It keeps the same promise: however the app ends, the program and everything it started end too, without a grace
// period. macOS has no job object, so the guard watches its parent and remembers the program's process tree:
// by parent, and by process group for those whose parent is gone. It never reads a command line.
// What it cannot do: a process that leaves both its parent and its group between two looks is not found, and nothing
// is stopped if the guard itself is killed by force (the backend then closes itself when its input ends).
import {execFile,spawn} from 'node:child_process';

export type Row={pid:number;ppid:number;pgid:number;stat:string;start:string};
// One -o per column: after "=" the rest of an argument is a heading. "=" alone prints no heading. (ps(1))
export const PS_ARGS=['-A','-o','pid=','-o','ppid=','-o','pgid=','-o','stat=','-o','lstart='];
export function parsePs(text:string):Row[]{
 const rows:Row[]=[];
 for(const line of text.split('\n')){
  const found=/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s*$/.exec(line);
  if(found)rows.push({pid:Number(found[1]),ppid:Number(found[2]),pgid:Number(found[3]),stat:found[4]!,start:found[5]!});
 }
 return rows;
}

export class Family{
 // pid -> start time: the two together name one process, so a number used again is not taken for it.
 private known=new Map<number,string>();
 private groups:Set<number>;
 private seen=false;
 /** root leads its own process group (spawned detached). spare: the guard and the app, never touched. */
 constructor(private root:number,private spare:number[]){this.groups=new Set([root]);}
 update(rows:Row[]):Row[]{
  const spare=new Set([0,1,...this.spare]),spareGroups=new Set(spare);
  for(const row of rows)if(spare.has(row.pid))spareGroups.add(row.pgid);
  const live=rows.filter(row=>!spare.has(row.pid)&&!row.stat.startsWith('Z'));
  const members=new Map<number,Row>();
  for(let grew=true;grew;){
   grew=false;
   for(const row of live){
    if(members.has(row.pid))continue;
    const ours=this.known.get(row.pid)===row.start||!this.seen&&row.pid===this.root||members.has(row.ppid)||this.groups.has(row.pgid)&&!spareGroups.has(row.pgid);
    if(!ours)continue;
    members.set(row.pid,row);grew=true;
    if(!spareGroups.has(row.pgid))this.groups.add(row.pgid);
   }
  }
  this.seen=true;
  this.known=new Map([...members.values()].map(row=>[row.pid,row.start]));
  // A group with nobody left is forgotten: its number may be given out again.
  this.groups=new Set([...members.values()].map(row=>row.pgid).filter(group=>!spareGroups.has(group)));
  return [...members.values()];
 }
 /** What was seen last, for when the list cannot be read. */
 remembered(){
  const spare=new Set([0,1,...this.spare]);
  return {pids:[...this.known.keys()].filter(pid=>!spare.has(pid)),groups:[...this.groups].filter(group=>!spare.has(group))};
 }
}

export type Io={list():Promise<Row[]>;signal(pid:number,signal:'SIGSTOP'|'SIGKILL'):void;wait(ms:number):Promise<unknown>};
const ROUNDS=100;
/** Freezes the tree until a look finds nothing new, so nothing is started while it is killed. true: all gone. */
export async function sweep(family:Family,io:Io):Promise<boolean>{
 const send=(pid:number,signal:'SIGSTOP'|'SIGKILL')=>{try{io.signal(pid,signal);}catch{}};
 const stopped=new Set<string>();
 let unread=0;
 for(let round=0;round<ROUNDS;round++){
  let members:Row[];
  try{members=family.update(await io.list());}
  catch{
   // Not knowing is not "nothing is left": kill what was known, and try to look again.
   const {pids,groups}=family.remembered();
   for(const group of groups)send(-group,'SIGKILL');
   for(const pid of pids)send(pid,'SIGKILL');
   if(++unread>=3)return false;
   await io.wait(100);continue;
  }
  if(!members.length)return true;
  const fresh=members.filter(row=>!stopped.has(row.pid+' '+row.start));
  if(fresh.length){for(const row of fresh){send(row.pid,'SIGSTOP');stopped.add(row.pid+' '+row.start);}continue;}
  for(const row of members)send(row.pid,'SIGKILL');
  await io.wait(50);
 }
 return false;
}

const list=()=>new Promise<Row[]>((accept,reject)=>execFile('/bin/ps',PS_ARGS,{env:{LC_ALL:'C'},timeout:5000,maxBuffer:8*1024*1024},
 (error,out)=>{const rows=error?[]:parsePs(out);if(rows.length)accept(rows);else reject(Error('process list'));}));
const pause=(ms:number)=>new Promise<void>(done=>setTimeout(done,ms));
const LOOK=1000,APP=100;
/** Exit codes as job-guard.cs: the program's own if it ends first, 0 if the app is gone; 3 no app, 4 cannot watch, 5 cannot start, 8 could not stop. */
export async function guard(argv:string[]):Promise<number>{
 const app=Number(argv[0]),[,program,...args]=argv;
 if(!program||!Number.isSafeInteger(app)||app<2)return 2;
 if(process.ppid!==app)return 3;
 // Without a process list the promise cannot be kept, so nothing is started.
 try{await list();}catch{return 4;}
 let end=(_code:number)=>{};
 const ended=new Promise<number>(done=>{end=done;});
 for(const signal of ['SIGTERM','SIGINT','SIGHUP','SIGQUIT'] as const)process.on(signal,()=>end(1));
 process.on('uncaughtException',()=>end(8));
 // Its own session: its whole group can be told apart from ours. The app's pipes go straight to it.
 const child=spawn(program,args,{stdio:'inherit',detached:true});
 const started=await new Promise<boolean>(done=>{child.once('spawn',()=>done(true));child.once('error',()=>done(false));});
 if(!started||!child.pid)return 5;
 child.once('exit',code=>end(code??1));
 const family=new Family(child.pid,[process.pid,app]);
 // process.ppid is read from the system each time: it changes when the app is gone.
 const orphaned=setInterval(()=>{if(process.ppid!==app)end(0);},APP);
 let over=false,looking:Promise<unknown>=Promise.resolve(),next:ReturnType<typeof setTimeout>|undefined;
 const look=()=>{looking=list().then(rows=>{family.update(rows);},()=>{}).then(()=>{if(!over)next=setTimeout(look,LOOK);});};
 look();
 if(child.exitCode!==null||child.signalCode!==null)end(child.exitCode??1);
 const code=await ended;
 over=true;clearInterval(orphaned);clearTimeout(next);await looking;
 const done=await sweep(family,{list,signal:(pid,signal)=>{process.kill(pid,signal);},wait:pause});
 return done?code:8;
}
