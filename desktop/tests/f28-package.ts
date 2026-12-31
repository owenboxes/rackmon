import assert from 'node:assert/strict';
import {extractFile} from '@electron/asar';
import {RELEASES} from '../update-feed.js';
const code=extractFile('release/win-unpacked/resources/app.asar','build/main.cjs').toString();
assert.deepEqual(RELEASES,{provider:'github',owner:'owenboxes',repo:'agent-world',private:false});
assert.ok(/provider:\s*"github",\s*owner:\s*"owenboxes",\s*repo:\s*"agent-world",\s*private:\s*false/.test(code),'fixed production GitHub feed');
assert.ok(!/F23_CONFIG|F28_CONFIG|f28-install|f23-Setup|f28-update/.test(code),'no test switch in production main');
assert.ok(/new URL\(details.url\).protocol !== "https:"/.test(code),'HTTPS-only production updater');
console.log(JSON.stringify({productionFeed:RELEASES,testSwitchesFound:false,httpsOnlyUpdater:true}));
