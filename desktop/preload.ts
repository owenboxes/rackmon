// All the page gets from the desktop app: one function that opens the folder dialog. A sandboxed preload may load electron only.
import {contextBridge,ipcRenderer} from 'electron';
import {PICK_CHANNEL} from './policy.js';
contextBridge.exposeInMainWorld('agentWorldDesktop',Object.freeze({pickFolder:(options?:{start?:string}):Promise<string|null>=>ipcRenderer.invoke(PICK_CHANNEL,options)}));
