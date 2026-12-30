import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const project = process.env.SUPERVISOR_FIXTURE_PROJECT;
const agent = process.argv[2];
const schemaAt = process.argv.indexOf('--json-schema');
const required = schemaAt < 0 ? [] : JSON.parse(process.argv[schemaAt + 1]).required;
if (agent === 'agy' && process.argv.includes('--model') && process.argv.includes('--effort')) {
  const level = process.argv[process.argv.indexOf('--model') + 1].match(/-(low|medium|high|xhigh|max)$/)?.[1];
  if (level && level !== process.argv[process.argv.indexOf('--effort') + 1]) {
    console.log(JSON.stringify({status:'ERROR', error:'invalid model selection conflicts with --effort'}));
    process.exit(1);
  }
}
const prompt = process.argv[process.argv.indexOf('-p') + 1];
const phase = agent === 'codex' ? 'codex' : required.includes('findings') ? 'review' : required.includes('report') ? 'audit' : required.includes('ready') ? 'prep' : 'judge';
if (phase === 'prep' || phase === 'judge') {
  const conversation = path.join(os.homedir(), 'fixture-agy.session');
  const index = process.argv.indexOf('--conversation');
  if (index < 0) {
    fs.mkdirSync(os.homedir(), {recursive: true});
    fs.writeFileSync(conversation, 'fixture-agy');
  } else if (!fs.existsSync(conversation) || fs.readFileSync(conversation, 'utf8') !== process.argv[index + 1]) {
    console.log(JSON.stringify({status: 'ERROR', error: 'missing fixture conversation'}));
    process.exit(1);
  }
}
if (process.env.SUPERVISOR_FIXTURE_QA_TURNS && ['prep', 'judge'].includes(phase)) {
  const convAt = process.argv.indexOf('--conversation');
  fs.appendFileSync(process.env.SUPERVISOR_FIXTURE_QA_TURNS, JSON.stringify({phase,
    prompt: prompt.includes('신뢰할 수 없는 실행 출력') ? null : prompt,
    conv: convAt < 0 ? null : process.argv[convAt + 1]}) + '\n');
}
const gate = process.env.SUPERVISOR_FIXTURE_QA_GATE;
if (phase === 'prep' && gate) {
  fs.writeFileSync(gate + '.started', String(process.pid));
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(gate + '.release')) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for QA release');
    await delay(25);
  }
}
if (process.env.SUPERVISOR_FIXTURE_QA_REPORT && ['prep', 'judge'].includes(phase)) {
  const {mode} = JSON.parse(process.env.SUPERVISOR_FIXTURE_QA_REPORT);
  const convAt = process.argv.indexOf('--conversation');
  const artifacts = path.join(project, 'artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  fs.appendFileSync(path.join(artifacts, 'qa-fixture-turns.jsonl'), JSON.stringify({prompt: mode === 'crash' ? null : prompt,
    conv: convAt < 0 ? null : process.argv[convAt + 1]}) + '\n');
}
for (const edit of JSON.parse(process.env.SUPERVISOR_FIXTURE_EDITS || '[]')) {
  if (edit.phase !== phase) continue;
  const file = path.join(project, edit.file);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  if (edit.remove) fs.rmSync(file);
  else fs.writeFileSync(file, edit.content || 'fixture changed contents\n');
}
if (agent === 'codex') {
  const {thread_id = 'fixture-thread', model, fail, usage, only} = JSON.parse(process.env.SUPERVISOR_FIXTURE_TURN || '{}');
  console.log(JSON.stringify({type: 'thread.started', thread_id, model}));
  if (fail && (!only || process.argv.includes(only))) {
    console.log(JSON.stringify({type: 'turn.failed', error: fail}));
    process.exit(1);
  }
  console.log(JSON.stringify({type: 'turn.completed', usage: usage ?? {input_tokens: 0, output_tokens: 0}}));
} else {
  const {conversation_id = 'fixture-agy', usage, model} = JSON.parse(process.env.SUPERVISOR_FIXTURE_TURN || '{}');
  const {mode} = JSON.parse(process.env.SUPERVISOR_FIXTURE_QA_REPORT || '{}');
  if (mode === 'crash' && (prompt.includes('QA exit 1') || prompt.includes('Supervisor 검사')) &&
      (!prompt.includes('fixture-crash-detail') || !prompt.includes('신뢰할 수 없는'))) process.exit(1);
  if (mode === 'crash' && prompt.includes('QA exit 0') && prompt.includes('fixture-crash-detail')) process.exit(1);
  if (phase === 'review' && prompt.includes('b/../../../owned.txt')) process.exit(1);
  if (fs.readdirSync('.').length) process.exit(1);
  console.log(JSON.stringify({status: 'SUCCESS', conversation_id, usage, model, denied_actions: mode === 'denied' ? ['blocked'] : [], structured_output:
    mode === 'empty' ? null : mode === 'malformed' ? {ready: 'true'} :
    phase === 'review' ? mode === 'reviewFail' ? null : {findings:'fixture finding'} :
    phase === 'audit' ? {report:'# fixture audit'} :

    phase === 'prep' ? {ready: true, note: 'fixture ready', script: mode === 'browser' ? 'import playwright' : mode === 'large' ? 'x'.repeat(65537) : '// fixture proposal'} :
    mode === 'split' && prompt.includes('first-group-evidence') ? {verdict:'PRODUCT_DEFECT', reason:'first group defect', evidence:[]} :
    mode === 'crash' && prompt.includes('QA exit 1') ? {verdict:'SCRIPT_ERROR', reason:'repair required fixture-crash-detail', evidence:[]} :
    {verdict: process.env.SUPERVISOR_FIXTURE_QA_VERDICT || 'PASS', reason: 'fixture passed', evidence: []}}));
}
