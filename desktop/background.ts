interface Power {start(type:'prevent-app-suspension'):number;stop(id:number):void}
export class Background {
 count=0;known=false;private blocker:number|undefined;private noticed=false;
 /** The CLIs being updated. They are part of the count, and are not work that quitting could stop. */
 updating:string[]=[];
 constructor(private power:Power,noticed=false){this.noticed=noticed;}
 update(count:number,updating:string[]=this.updating){
  if(!Number.isSafeInteger(count)||count<0)return;
  this.count=count;this.known=true;this.updating=updating;
  if(count>0&&this.blocker===undefined)this.blocker=this.power.start('prevent-app-suspension');
  if(count===0&&this.blocker!==undefined){this.power.stop(this.blocker);this.blocker=undefined;}
 }
 hide(){if(this.noticed)return false;this.noticed=true;return true;}
 unknown(){this.known=false;}
 get others(){return Math.max(0,this.count-this.updating.length);}
 get needsConfirmation(){return !this.known||this.others>0;}
 fail(){this.update(0,[]);}
}
interface Login {getLoginItemSettings(options:{path:string;args:string[]}):{openAtLogin:boolean};setLoginItemSettings(options:{openAtLogin:boolean;path:string;args:string[]}):void}
export function loginSetting(app:Login,path:string,enabled?:boolean){
 const options={path,args:['--hidden']};
 if(enabled!==undefined)app.setLoginItemSettings({...options,openAtLogin:enabled});
 return enabled??app.getLoginItemSettings(options).openAtLogin;
}
interface MacLogin {getLoginItemSettings():{openAtLogin:boolean;status?:string};setLoginItemSettings(options:{openAtLogin:boolean}):void}
// macOS may leave a login item off without an error (an unsigned app, or approval still to be given), so what it says
// afterwards is what is shown. problem: the user asked for it and it is not on.
export function macLoginSetting(app:MacLogin,enabled?:boolean){
 if(enabled!==undefined)app.setLoginItemSettings({openAtLogin:enabled});
 const {openAtLogin,status}=app.getLoginItemSettings(),on=openAtLogin&&status!=='requires-approval';
 return {on,problem:enabled===true&&!on};
}
// Entries made before the app set its own id are named after Electron. The same entry moves to today's name once,
// and only if it starts this very exe: a copy of the app elsewhere never takes it over.
export const OLD_LOGIN_NAME='electron.app.Electron';
interface Entries {getLoginItemSettings(options:{path:string;args:string[]}):{launchItems?:{name:string;path:string;scope:string;enabled:boolean}[]};setLoginItemSettings(options:{openAtLogin:boolean;path?:string;args?:string[];enabled?:boolean;name?:string}):void}
export function keepLoginEntry(app:Entries,path:string){
 const options={path,args:['--hidden']};
 const old=app.getLoginItemSettings(options).launchItems?.find(item=>item.name===OLD_LOGIN_NAME&&item.scope==='user'&&item.path.toLowerCase()===path.toLowerCase());
 if(!old)return;
 app.setLoginItemSettings({...options,openAtLogin:true,enabled:old.enabled});
 app.setLoginItemSettings({openAtLogin:false,name:OLD_LOGIN_NAME});
}
