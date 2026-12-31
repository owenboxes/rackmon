import {build as pack,Platform} from 'electron-builder';
import {build} from './build.js';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const dir=fileURLToPath(new URL('.',import.meta.url));
process.env.ELECTRON_BUILDER_CACHE=join(dir,'.cache/builder');
process.env.ELECTRON_CACHE=join(dir,'.cache/electron');
process.env.CSC_IDENTITY_AUTO_DISCOVERY='false';
await build();
await pack({projectDir:dir,targets:Platform.WINDOWS.createTarget([process.argv.includes('--dir')?'dir':'nsis']),publish:'never',config:{appId:'org.agentworld.desktop',productName:'Agent World',electronVersion:'45.8.3',directories:{output:'release'},files:['build/main.cjs','build/preload.cjs','package.json'],extraResources:[{from:'build/runtime',to:'runtime'},{from:'build/runtime/node_modules',to:'runtime/node_modules'}],asar:true,npmRebuild:false,win:{target:'nsis',signAndEditExecutable:false},nsis:{oneClick:false,perMachine:false,allowElevation:false,allowToChangeInstallationDirectory:false,deleteAppDataOnUninstall:false,runAfterFinish:false,artifactName:'Agent-World-${version}-Setup.${ext}'}}});

