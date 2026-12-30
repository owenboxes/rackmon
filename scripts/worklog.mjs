// 작업 기록. 새 항목을 맨 위에 넣고, 기존 내용은 출력하지 않는다.
//   node scripts/worklog.mjs add --title "제목" --type 작업|결정|검증|문제 --done "한 일" --next "다음 일" [--why "이유"] [--files "경로"] [--tags "a,b"]
//   node scripts/worklog.mjs top [개수=3]     최근 항목만 읽기
//   node scripts/worklog.mjs find <단어> [개수=3]  단어가 들어간 항목만 읽기
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const MARK = '<!-- newest -->\n';
const HEAD = `# 작업 기록\n\n새 항목이 맨 위에 온다. 직접 편집하지 말고 \`node scripts/worklog.mjs add\`를 쓴다.\n읽을 때는 \`top\`이나 \`find\`로 필요한 항목만 본다.\n\n${MARK}`;
const TYPES = ['작업', '결정', '검증', '문제'];
// The repository is public, so entries must not carry accounts, home paths or credentials.
const PRIVATE = [/[\w.%+-]+@[\w-]+\.[a-z]{2,}/i, /[a-z]:[\\/]+users[\\/]/i, /\/(?:home|Users)\/[^/\s]+/, /\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{12,}/, /\bBearer\s+\S{12,}/i];

const fail = message => { console.error(message); process.exit(1); };
const {values: v, positionals: [cmd, a, b]} = parseArgs({allowPositionals: true, options: Object.fromEntries(
  ['title', 'type', 'done', 'next', 'why', 'files', 'tags', 'file'].map(name => [name, {type: 'string'}]))});
const file = path.resolve(v.file ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '../docs/WORKLOG.md'));
// Git may check the file out with CRLF on Windows.
const read = () => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const entries = () => fs.existsSync(file) ? read().split(MARK)[1].split(/(?=^## )/m).filter(Boolean) : [];
const count = value => Math.max(1, Number.parseInt(value ?? '3', 10) || 3);

async function add() {
  for (const key of ['title', 'type', 'done', 'next']) if (!v[key]?.trim()) fail(`필수 항목 없음: --${key}`);
  if (!TYPES.includes(v.type)) fail(`--type: ${TYPES.join(', ')} 중 하나`);
  const line = text => text.replace(/\s+/g, ' ').trim();
  const rows = [['한 일', v.done], ['이유', v.why], ['다음', v.next], ['파일', v.files], ['태그', v.tags]];
  const at = new Date().toLocaleString('sv-SE', {timeZone: 'Asia/Seoul'}).slice(0, 16);
  const entry = `## ${at} · ${v.type} · ${line(v.title)}\n${rows.filter(([, text]) => text?.trim()).map(([name, text]) => `- ${name}: ${line(text)}`).join('\n')}\n\n`;
  if (PRIVATE.some(pattern => pattern.test(entry))) fail('개인 정보나 비밀 값으로 보이는 내용이 있어 저장하지 않았습니다.');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const lock = file + '.lock', temporary = `${file}.${process.pid}.tmp`;
  let held = false;
  for (let i = 0; i < 200 && !held; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); held = true; }
    catch (error) { if (!['EEXIST', 'EPERM'].includes(error.code)) throw error; await delay(25); }
  }
  if (!held) fail(`다른 기록 작업이 끝나지 않았습니다. 진행 중인 작업이 없으면 ${path.basename(lock)} 파일을 지우세요.`);
  try {
    const text = fs.existsSync(file) ? read() : HEAD;
    if (!text.includes(MARK)) throw Error('기록 파일에 <!-- newest --> 표시가 없습니다.');
    fs.writeFileSync(temporary, text.replace(MARK, () => MARK + entry));
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, {force: true}); fs.rmSync(lock, {force: true}); }
  console.log(`기록함: ${line(v.title)}`);
}

if (cmd === 'add') await add().catch(error => fail(error.message));
else if (cmd === 'top') process.stdout.write(entries().slice(0, count(a)).join('') || '기록 없음\n');
else if (cmd === 'find' && a) process.stdout.write(entries().filter(e => e.toLowerCase().includes(a.toLowerCase())).slice(0, count(b)).join('') || '일치하는 기록 없음\n');
else fail('사용법: worklog.mjs add | top [개수] | find <단어> [개수]');
