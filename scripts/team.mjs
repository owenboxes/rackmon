import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {tsImport} from 'tsx/esm/api';

const repo = fileURLToPath(new URL('../', import.meta.url));
const labels = {running: '실행 중', waiting: '대기 중', stopped: '정지됨', failed: '실패', pass: '검사 통과'};
const help = '사용법은 start|resume 과제.json [resume에서만 --login-changed], status|stop 과제번호, model 과제번호 역할번호 모델 [문맥크기] [--handoff=claude|codex]입니다.';
console.log('약간 넘을 수 있는 한도입니다. 보안 경계가 아닙니다. 수정한 CLI나 직접 호출은 감지하지 못할 수 있습니다.');

try {
  const {createRunner, configuredTask} = await tsImport('../backend/agent-runner.ts', import.meta.url);
  const runner = createRunner(repo);
  const [action, target, ...args] = process.argv.slice(2);
  if (!target) throw Error(help);
  let state;
  if (['start', 'resume'].includes(action) && (!args.length ||
      (action === 'resume' && args.length === 1 && args[0] === '--login-changed'))) {
    const task = await configuredTask(repo, JSON.parse((await readFile(target, 'utf8')).replace(/^\uFEFF/, '')));
    if (task.accountSwitch?.claude || task.accountSwitch?.codex)
      console.log('계정 자동 전환은 서비스 약관에 어긋나 계정이 제한될 수 있습니다. 팀의 대화와 코드가 개인 계정으로도 전송될 수 있습니다.');
    const stop = () => {try {runner.stop(task.id);} catch {}};
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    if (args[0] === '--login-changed') await runner.confirmCodexLogin(task.id);
    state = await runner.run(task, action === 'resume');
  } else if (action === 'model' && args.length >= 2 && args.length <= 4) {
    const [role, model, ...options] = args;
    if (options.some(v => !/^([1-9]\d*|--handoff=(claude|codex))$/.test(v))) throw Error(help);
    const context = options.find(v => /^\d/.test(v));
    const cli = options.find(v => v.startsWith('--handoff='))?.split('=')[1];
    state = runner.model(target, role, model, {context: context ? Number(context) : undefined, cli, handoff: !!cli});
  } else if (action === 'status' && !args.length) state = runner.status(target);
  else if (action === 'stop' && !args.length) {
    runner.stop(target);
    console.log('실행 중인 팀에 정지를 요청했습니다.');
  } else throw Error(help);
  if (state) {
    console.log(labels[state.status], state.reason ?? '');
    for (const change of state.switches ?? [])
      console.log('계정 전환', new Date(change.at).toISOString(), change.from, '→', change.to, '계정 한도');
    for (const blocked of state.waitingAccounts ?? [])
      console.log('계정 대기', blocked.account, '초기화', blocked.resetAt === undefined ? '시각 모름' : new Date(blocked.resetAt).toISOString());
    if (state.waitUntil !== undefined) console.log('가장 이른 재개 시각', new Date(state.waitUntil).toISOString());
    if (state.continueWith) console.log('계속하는 방법', state.continueWith);
    for (const a of state.agents) {
      console.log(a.role, a.model, a.pending ? '다음 차례 변경 대기 중 '+a.pending.model : '');
      if (a.notice) console.log(a.notice);
      for (const [key, r] of Object.entries(a.rates ?? {})) {
        console.log(a.account ?? '기본 계정', key === 'five_hour'?'5시간': '주간',
          Math.round(r.utilization*100)+'%', '초기화', r.resetsAt === undefined ? '시각 모름' : new Date(r.resetsAt*1000).toLocaleString('ko-KR'));
      }
    }
    if (state.usage) console.log('토큰', state.usage.tokens, '비용(달러)', state.usage.usd ?? '모름',
      state.usage.partial?'일부만 측정됨': '');
    if (state.status === 'failed') process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message === help || /^(?:[가-힣 .,?]|Claude|Codex|accounts|sbx)+$/.test(error.message) ||
    /^같은 Codex 로그인을 쓰는 팀의 차례가 끝날 때까지 기다리세요: task:[a-zA-Z0-9_-]+(?:, task:[a-zA-Z0-9_-]+)*$/.test(error.message)
    ? error.message : '과제 파일과 실행 상태를 확인하세요.');
  process.exitCode = 1;
}
