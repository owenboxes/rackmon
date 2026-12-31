type Service={exitCode:number|null;stdin:{end:(text:string)=>unknown};once:(event:'exit',listener:(code:number|null)=>void)=>unknown;removeListener:(event:'exit',listener:(code:number|null)=>void)=>unknown};
// A timeout is a failure, never permission to run an installer that kills a live service.
export async function cleanStop(service:Service,timeout=15000){
 if(service.exitCode!==null)throw Error('service already stopped');
 await new Promise<void>((resolve,reject)=>{
  const finish=(code:number|null)=>{clearTimeout(timer);if(code===0)resolve();else reject(Error('service stop failed'));};
  const timer=setTimeout(()=>{service.removeListener('exit',finish);reject(Error('service stop timed out'));},timeout);
  service.once('exit',finish);
  try{service.stdin.end('quit\n');}catch{clearTimeout(timer);service.removeListener('exit',finish);reject(Error('service stop failed'));}
 });
}
