// The check RackMon runs on a result: types first, then the test files named as arguments.
// node scripts/check.mjs [tests/a.test.ts ...]
import {spawnSync} from 'node:child_process';
const run = (...args) => {const {status} = spawnSync(process.execPath, args, {stdio: 'inherit', windowsHide: true}); if (status !== 0) process.exit(status ?? 1);};
const files = process.argv.slice(2).filter(arg => arg !== '--');
if (files.some(file => !/^tests\/[\w.-]+\.test\.ts$/.test(file))) {console.error('tests/*.test.ts 파일만 받을 수 있습니다.'); process.exit(2);}
run('node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.json');
run('node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.supervisor.json');
if (files.length) run('node_modules/tsx/dist/cli.mjs', '--test', '--test-concurrency=3', ...new Set(files));
