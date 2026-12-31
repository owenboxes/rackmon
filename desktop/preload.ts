// All the page gets from the desktop app: the folder dialog, and the theme for the window's frame. A sandboxed preload may load electron only.
import {contextBridge,ipcRenderer} from 'electron';
import {PICK_CHANNEL,THEME_CHANNEL} from './policy.js';
contextBridge.exposeInMainWorld('agentWorldDesktop',Object.freeze({
 pickFolder:(options?:{start?:string}):Promise<string|null>=>ipcRenderer.invoke(PICK_CHANNEL,options),
 setTheme:(theme:string):Promise<void>=>ipcRenderer.invoke(THEME_CHANNEL,theme),
}));
