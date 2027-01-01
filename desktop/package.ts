import {build as pack,Platform,Arch} from 'electron-builder';
import {build} from './build.js';
import {builderConfig,buildPlan} from './package-config.js';
import {PRODUCT} from './product.js';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const dir=fileURLToPath(new URL('.',import.meta.url));
process.env.ELECTRON_BUILDER_CACHE=join(dir,'.cache/builder');
process.env.ELECTRON_CACHE=join(dir,'.cache/electron');
// The builder's tools are CommonJS programs. Under this "type":"module" folder node would read their .js files as ES modules.
mkdirSync(join(dir,'.cache'),{recursive:true});writeFileSync(join(dir,'.cache/package.json'),'{"type":"commonjs"}\n');
// Refuses here, with the reason, before anything is built.
const plan=buildPlan(process.platform,process.arch,process.argv.slice(2),process.env);
// A certificate found by itself is never used: signing takes CSC_LINK or CSC_NAME.
if(!plan.signed)process.env.CSC_IDENTITY_AUTO_DISCOVERY='false';
await build(plan);
const {target,config}=builderConfig(plan,dir);
const mac=plan.platform==='darwin';
await pack({projectDir:dir,targets:mac?Platform.MAC.createTarget(target,Arch[plan.arch]):Platform.WINDOWS.createTarget(target),publish:'never',config});
if(mac){
 // Says what the signature really is, not what was asked for.
 const app=join(dir,'release',plan.arch==='x64'?'mac':'mac-'+plan.arch,PRODUCT+'.app');
 execFileSync('codesign',['--verify','--deep','--strict',app],{stdio:'inherit'});
 const adhoc=/Signature=adhoc/.test(spawnSync('codesign',['--display','--verbose=2',app],{encoding:'utf8'}).stderr);
 console.log(adhoc?'서명 정보가 없어 임시 서명(ad-hoc)으로 만들었어요. 다른 맥에서 처음 열 때는 시스템 설정에서 직접 허용해야 해요. / Signed ad-hoc: no developer identity. Not notarized.'
  :'개발자 인증서로 서명했어요. / Signed with a developer identity (notarization is not checked here).');
}
