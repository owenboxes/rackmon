// Throwaway app: can an unsigned (ad-hoc) mac app replace itself in /Applications? docs/specs/macos.md
const {app}=require('electron'),{spawn,execFileSync}=require('node:child_process'),fs=require('node:fs'),path=require('node:path');
const out='/tmp/swap',version=JSON.parse(fs.readFileSync(path.join(__dirname,'package.json'))).version;
const log=o=>fs.appendFileSync(out+'/log.jsonl',JSON.stringify({version,pid:process.pid,...o})+'\n');
const sh=(f,...a)=>execFileSync(f,a,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
app.whenReady().then(()=>{
 const bundle=path.resolve(process.execPath,'../../..');
 log({step:'started',bundle,translocated:bundle.includes('/AppTranslocation/')});
 if(version!=='1.0.0'||!fs.existsSync(out+'/go')){setTimeout(()=>app.quit(),3000);return;}
 try{
  const stage=fs.mkdtempSync(path.join(path.dirname(bundle),'.swap-'));
  sh('/usr/bin/ditto','-x','-k',out+'/new.zip',stage);
  const next=path.join(stage,'Swap Test.app');
  sh('/usr/bin/codesign','--verify','--deep','--strict',next);
  const plist=k=>sh('/usr/libexec/PlistBuddy','-c','Print '+k,next+'/Contents/Info.plist');
  log({step:'staged',id:plist('CFBundleIdentifier'),quarantine:sh('/usr/bin/xattr',next).includes('quarantine')});
  const helper=path.join(app.getPath('temp'),'swap-helper.sh');fs.copyFileSync(path.join(__dirname,'helper.sh'),helper);
  spawn('/bin/sh',[helper,String(process.pid),bundle,next,stage,out],{detached:true,stdio:'ignore'}).unref();
  app.quit();
 }catch(e){log({step:'failed',error:String(e.stderr||e.message).slice(0,500)});app.quit();}
});
