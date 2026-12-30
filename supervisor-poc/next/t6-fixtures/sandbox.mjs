import {admittedCheck} from '../qa-sandbox.mjs';

// Return guest output without ever evaluating the proposed source on the host.
export async function sandboxQa({task, script, fix, waiting, signal}) {
  const qa = JSON.parse(process.env.SUPERVISOR_FIXTURE_QA_REPORT || '{}');
  let checks = 0;
  await admittedCheck(async () => qa.mode === 'wait' && checks++ < 2 ? {ok:false, reason:'메모리 부족'} : {ok:true},
    waiting, signal, async () => {});
  const report = fix && qa.repairReport ? qa.repairReport : qa.report === undefined
    ? {items:[{id:'check',expected:1,measured:1,pass:true,evidence:['artifacts/qa-' + task.id + '-proof.txt']}]} : qa.report;
  if (qa.mode === 'crash' && !fix) return {code:1, browser:false, files:{}, errors:'', tail:'fixture-crash-detail'};
  const files = {};
  if (report) {
    files[task.verify.report] = Buffer.from(JSON.stringify(report)).toString('base64');
    for (const item of report.items || []) for (const file of item.evidence || []) files[file] = Buffer.from(qa.mode === 'split' ? (file.includes('first') ? 'first-group-evidence' : 'later') + 'x'.repeat(14500) : 'proof').toString('base64');
  }
  return {tail:'', code:qa.exitCode ?? 0, files, browser:false, errors: script.includes('TYPE_ERROR') ? task.verify.script + '(3,1) TS2322\nother.ts TS2322' : ''};
}
