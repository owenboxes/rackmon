// The screens remember their choices per address, so the service asks for its last port again and takes another if it is taken.
import {createServer} from 'node:net';
export function reusablePort(saved:string):Promise<number>{
 const port=Number(saved.trim());
 if(!Number.isInteger(port)||port<1024||port>65535)return Promise.resolve(0);
 return new Promise(done=>{const probe=createServer();probe.once('error',()=>done(0));probe.listen(port,'127.0.0.1',()=>probe.close(()=>done(port)));});
}
