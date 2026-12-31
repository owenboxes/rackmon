// "npm run dev:ui": rebuild on change and serve the result from the fake server. Reload the page to see a change.
import {startFakeApi, type Scenario} from '../tests/fakes/app-api.js';
import {DIST, watchUi} from './build.js';

const option = (name: string) => {const i = process.argv.indexOf('--' + name); return i < 0 ? undefined : process.argv[i + 1];};
const scenario = (option('scenario') ?? 'working') as Scenario;
const fake = await startFakeApi({scenario, port: Number(option('port') ?? 5178), staticRoot: DIST, replyMs: 1500, chunks: 5});
watchUi(DIST, error => console.log(error ? `빌드 실패: ${error.message}` : `빌드 완료 · ${fake.url} (시나리오: ${scenario})`));
