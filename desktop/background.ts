interface Power {start(type:'prevent-app-suspension'):number;stop(id:number):void}
export class Background {
 count=0;known=false;private blocker:number|undefined;private noticed=false;
 constructor(private power:Power,noticed=false){this.noticed=noticed;}
 update(count:number){
  if(!Number.isSafeInteger(count)||count<0)return;
  this.count=count;this.known=true;
  if(count>0&&this.blocker===undefined)this.blocker=this.power.start('prevent-app-suspension');
  if(count===0&&this.blocker!==undefined){this.power.stop(this.blocker);this.blocker=undefined;}
 }
 hide(){if(this.noticed)return false;this.noticed=true;return true;}
 unknown(){this.known=false;}
 get needsConfirmation(){return !this.known||this.count>0;}
 fail(){this.update(0);}
}
interface Login {getLoginItemSettings(options:{path:string;args:string[]}):{openAtLogin:boolean};setLoginItemSettings(options:{openAtLogin:boolean;path:string;args:string[]}):void}
export function loginSetting(app:Login,path:string,enabled?:boolean){
 const options={path,args:['--hidden']};
 if(enabled!==undefined)app.setLoginItemSettings({...options,openAtLogin:enabled});
 return enabled??app.getLoginItemSettings(options).openAtLogin;
}
