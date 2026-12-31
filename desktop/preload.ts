// All the page gets from the desktop app: the folder dialog, and the theme for the window's frame. A sandboxed preload may load electron only.
import {contextBridge,ipcRenderer} from 'electron';
import {PICK_CHANNEL,THEME_CHANNEL} from './policy.js';
contextBridge.exposeInMainWorld('agentWorldDesktop',Object.freeze({
 pickFolder:(options?:{start?:string}):Promise<string|null>=>ipcRenderer.invoke(PICK_CHANNEL,options),
 setTheme:(theme:string):Promise<void>=>ipcRenderer.invoke(THEME_CHANNEL,theme),
 updateState:(automatic?:boolean)=>ipcRenderer.invoke('agent-world:update-state',automatic),
 checkUpdate:()=>ipcRenderer.invoke('agent-world:update-check'),
 downloadUpdate:()=>ipcRenderer.invoke('agent-world:update-download'),
 installUpdate:()=>ipcRenderer.invoke('agent-world:update-install'),
}));
