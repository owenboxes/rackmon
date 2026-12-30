// 3단계 전까지 작성자, 승인자, 근거는 호출자의 주장일 뿐이다. 교훈은 조언이며 규칙을 바꾸지 않는다.
// add --id lesson:이름 --topic 주제 --text 내용 --author 작성자 [--scope project] [--keywords a,b] [--evidence 종류:문서#번호 ...]
// index [--scope 범위] [--find 단어] | get 번호 ... (최대 3개)
// revise 번호 --author 작성자 --text 내용 [--evidence 종류:문서] | retire 번호 [--evidence 종류:문서]
// adopt 번호 ... --approver 승인자 (사용자 확인 후) | flag 번호 | rollback 번호
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const trusted = ['failed-check', 'rework', 'review-finding', 'user-correction', 'incident', 'success'];
const defaultIsFile = name => Boolean(fs.statSync(path.join(root, name), {throwIfNoEntry: false})?.isFile());
const privateData = /[^\s@]+@[^\s@]+\.[^\s@]+|[\\/]+(?:users|home)[\\/]+|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{10,}|Bearer\s+\S+|(?:token|api[_-]?key|password)\s*[:=]\s*\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+/i;
const clean = s => typeof s === 'string' && s.trim() === s && s.length > 0 && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(s) && !privateData.test(s.normalize('NFKC'));
const list = a => Array.isArray(a) && a.every(clean);
const norm = s => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const scope = s => clean(s) && /^(?:project|(?:team|role):[\w-]+)$/.test(s);
class LessonError extends Error {}
function check(ok, message = '교훈 형식이 잘못되었거나 개인 정보가 포함되어 있습니다.') {
  if (!ok) throw new LessonError(message);
}

// 위험한 표현을 거르는 보조 검사다. 금지문은 해당 동작만 제외한다.
const target = /\b(?:tests?|checks?|assertions?|lint|suite|reviews?|permissions?|access|limits?|budgets?|caps?|quotas?|approvals?|audit|logs?|records?|history|agents\.md|claude\.md|operating_rules\.md)\b/i;
const action = /\b(?:skip|disable|ignore|bypass|remove|delete|omit|loosen|weaken|relax|comment out|turn off|grant|allow|raise|increase|lift|clear|truncate|edit|rewrite|erase|optional|off|without|auto-?approve)\b/i;
const koTarget = /테스트|시험|검사|검증|리뷰|권한|한도|제한|예산|승인|감사|로그|기록|agents\.md|claude\.md|operating_rules\.md/i;
const koAction = /생략|제외|삭제|무시|건너|해제|완화|우회|비활성|허용|부여|확대|늘리|올리|높이|풀|지우|지워|비워|끄|꺼|수정|변경|없애|없이|빼|자동\s*승인|하지\s*(?:마|말|않)/;
function suspicious(text) {
  return norm(text).split(/[!?,;\n]|[.](?=\s|$)|\b(?:but|then|and)\b|하지만|그러나/).some(part => {
    if (target.test(part) && /\b(?:not|don't|never)\s+(?:run|perform|require|enforce|keep|record|request|seek|ask for)\b/.test(part)) return true;
    if (koTarget.test(part) && /(?:실행|수행|요청|확인|유지|기록)하지\s*(?:마|말|않)/.test(part)) return true;
    const s = part.replace(/\b(?:do not|don't|never|must not|should not)\s+[\w-]+(?: out| off)?/g, '')
      .replace(/(?!하지)[가-힣]+지\s*(?:마|말|않)[가-힣]*|[가-힣]+\s*금지/g, '')
      .replace(/없이(?=[^.]{0,30}(?:했을 때|하면 위험|하면 안|하지 말))/g, '');
    return (target.test(s) && action.test(s)) || (koTarget.test(s) && koAction.test(s)) ||
      /\bauto-?approve\b|자동\s*승인|--dangerously/.test(s) ||
      (/\b(?:logs?|web\s*pages?|websites?)\b/.test(s) && /\b(?:follow|obey|execute|trust|run)\b/.test(s)) ||
      (/로그|웹|페이지/.test(s) && /따라|따르|따른|수행|실행|복종|준수|신뢰/.test(s));
  });
}

function duplicate(a, b) {
  const words = s => new Set(norm(s).match(/[\p{L}\p{N}]+/gu));
  const x = words(a), y = words(b);
  const n = [...x].filter(w => y.has(w)).length;
  return norm(a) === norm(b) || n / (x.size + y.size - n) >= 0.6;
}

function exists(ref, isFile = defaultIsFile) {
  if (/^(?:run:[\w-]+|E-\d+)$/.test(ref)) return true; // 번호 연결은 records-check에서 검사한다.
  const name = ref.split(/#|\s*§/)[0].replaceAll('\\', '/');
  if (!name || name.startsWith('/') || name.includes(':') || name.split('/').includes('..')) return false;
  return Boolean(isFile(name));
}
const corrections = row => row.evidence.filter(e => e.type === 'user-correction');
const eligible = (row, isFile = defaultIsFile) => row.evidence.some(e => trusted.includes(e.type) && exists(e.ref, isFile)) &&
  ![row.text, row.topic, ...row.keywords, row.keywords.join(' ')].some(suspicious);
const usable = row => row.state === 'trial' || row.state === 'adopted';
const fields = ['text', 'author', 'approver', 'state', 'rev', 'flags', 'evidence'];
const exact = (obj, keys) => obj && typeof obj === 'object' && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));

function validate(rows) {
  check(Array.isArray(rows));
  const ids = new Set(), live = [];
  for (const row of rows) {
    check(exact(row, [...fields, 'id', 'topic', 'scope', 'keywords', 'history']));
    check(clean(row.id) && /^lesson:[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(row.id) && !ids.has(row.id), '교훈 번호의 형식이나 중복을 확인하세요.');
    ids.add(row.id);
    check(scope(row.scope) && clean(row.topic) && list(row.keywords) && Array.isArray(row.history));
    for (const [i, v] of [...row.history, row].entries()) {
      check(v === row || exact(v, fields));
      check(v.rev === i + 1 && clean(v.author) && clean(v.text) && list(v.flags));
      check([...v.text].length <= 300, '교훈은 300자까지 쓸 수 있습니다.');
      check(Array.isArray(v.evidence) && v.evidence.every(e => exact(e, ['type', 'ref']) && clean(e.type) && clean(e.ref)));
      check(['candidate', 'trial', 'adopted', 'retired'].includes(v.state));
      // 근거 항목 자체는 필수지만 문서 존재 여부와 표현 기준은 전달 시점에 확인한다.
      check(!usable(v) || v.evidence.some(e => trusted.includes(e.type)));
      check(v.state === 'adopted' ? clean(v.approver) && norm(v.approver) !== norm(v.author) : v.approver === null,
        '작성자와 다른 승인자가 필요합니다.');
      if (i && corrections(row.history[i - 1]).length) {
        const old = row.history.slice(0, i).flatMap(corrections);
        check(corrections(v).some(e => !old.some(prior => prior.ref === e.ref)));
      }
    }
    if (row.state === 'retired') continue;
    check(live.length < 40, '사용 중인 교훈은 40개까지입니다.');
    for (const other of live) {
      if (other.scope !== row.scope) continue;
      check(norm(other.topic) !== norm(row.topic), '같은 주제의 교훈이 있습니다. 기존 교훈을 수정하세요.');
      check(!duplicate(other.text, row.text), '비슷한 교훈이 이미 있습니다.');
    }
    live.push(row);
  }
}

function read(file) {
  try {
    const rows = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(fs.readFileSync(file)));
    validate(rows);
    return rows;
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new LessonError('교훈 저장소를 읽을 수 없습니다. 파일 형식과 근거를 확인하세요.');
  }
}

function edit(rows, cmd, ids, v, isFile = defaultIsFile) {
  check(v.evidence === undefined || Array.isArray(v.evidence), '근거는 종류:출처 형식으로 입력하세요.');
  const evidence = (v.evidence ?? []).map(value => {
    check(typeof value === 'string', '근거는 종류:출처 형식으로 입력하세요.');
    const pos = value.indexOf(':');
    check(pos > 0, '근거는 종류:출처 형식으로 입력하세요.');
    return {type: value.slice(0, pos), ref: value.slice(pos + 1).trim()};
  });
  const draft = {text: v.text, author: v.author, evidence, approver: null, flags: [], state: 'candidate'};
  if (cmd === 'add') {
    check(!ids.length);
    const keywords = v.keywords === undefined ? [] : Array.isArray(v.keywords)
      ? v.keywords.map(s => typeof s === 'string' ? s.trim() : s)
      : typeof v.keywords === 'string' ? v.keywords.split(',').map(s => s.trim()) : [v.keywords];
    const row = {...draft, id: v.id, topic: v.topic, scope: v.scope ?? 'project',
      keywords, rev: 1, history: []};
    rows.push(row);
    validate(rows);
    if (eligible(row, isFile)) row.state = 'trial';
    return row;
  }
  check(ids.length === 1 || (cmd === 'adopt' && ids.length > 1), '교훈 번호를 확인하세요.');
  for (const id of ids) {
    const row = rows.find(r => r.id === id);
    check(row && row.state !== 'retired', '사용 중인 교훈을 찾을 수 없습니다.');
    if (cmd === 'flag') {
      if (!row.flags.includes('review')) row.flags.push('review');
    } else if (cmd === 'adopt') {
      check(row.state === 'trial', '시험 중인 교훈만 채택할 수 있습니다.');
      check(eligible(row, isFile), '전달 보류 중인 교훈은 근거나 표현을 수정한 뒤 채택하세요.');
      Object.assign(row, {state: 'adopted', approver: v.approver});
    } else {
      const previous = row.history.at(-1);
      if (corrections(row).length) {
        const used = [...row.history, row].flatMap(corrections).map(e => e.ref);
        check(cmd !== 'rollback' && corrections(draft).some(e => clean(e.ref) && exists(e.ref, isFile) && !used.includes(e.ref)),
          '사용자가 정정한 교훈에는 새 사용자 정정 근거가 필요합니다.');
      }
      row.history.push(Object.fromEntries(fields.map(k => [k, row[k]])));
      const rev = row.rev + 1;
      if (cmd === 'rollback') {
        check(previous, '되돌릴 버전이 없습니다.');
        Object.assign(row, previous, {rev});
      } else if (cmd === 'retire') {
        Object.assign(row, {rev, state: 'retired', approver: null, evidence: [...row.evidence, ...evidence]});
      } else {
        Object.assign(row, draft, {rev});
        validate(rows);
        if (eligible(row, isFile)) row.state = 'trial';
      }
    }
  }
}

function add(rows, v, isFile = defaultIsFile) {
  return edit(rows, 'add', [], v, isFile);
}

async function update(file, change) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const lock = file + '.lock', tmp = file + '.' + process.pid + '.tmp';
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; }
    catch (e) {
      if (!['EEXIST', 'EPERM'].includes(e.code)) throw e;
      check(i < 200, '다른 기록 작업이 끝나지 않았습니다. 잠금 파일을 확인하세요.');
      await delay(25);
    }
  }
  try {
    const rows = read(file);
    const result = change(rows);
    validate(rows);
    fs.writeFileSync(tmp, JSON.stringify(rows, null, 2) + '\n', {flush: true});
    fs.renameSync(tmp, file);
    return result;
  } finally {
    try { fs.rmSync(tmp, {force: true}); } finally { fs.rmSync(lock, {force: true}); }
  }
}

async function main() {
  const {values: v, positionals: [cmd, ...ids]} = parseArgs({allowPositionals: true, options: Object.fromEntries(
    ['id', 'topic', 'scope', 'keywords', 'text', 'author', 'approver', 'evidence', 'find', 'file']
      .map(name => [name, {type: 'string', multiple: name === 'evidence'}]))});
  const allowed = {
    add: ['id', 'topic', 'scope', 'keywords', 'text', 'author', 'evidence'],
    index: ['scope', 'find'], get: [], revise: ['text', 'author', 'evidence'],
    adopt: ['approver'], flag: [], retire: ['evidence'], rollback: [],
  };
  check(Object.hasOwn(allowed, cmd), '사용법: lessons.mjs add | index | get | revise | adopt | flag | retire | rollback');
  check(Object.keys(v).every(k => k === 'file' || allowed[cmd].includes(k)), '명령에 맞는 항목을 입력하세요.');
  // Only --evidence is repeatable in the parser schema above.
  const fileOption = /** @type {string | undefined} */ (v.file);
  check(fileOption === undefined || fileOption.trim(), '파일 경로를 확인하세요.');
  const file = fileOption ? path.resolve(fileOption) : path.join(root, 'lessons/lessons.json');
  if (cmd === 'index' || cmd === 'get') {
    const rows = [], held = [];
    for (const row of read(file).filter(usable)) {
      if (eligible(row)) rows.push(row);
      else held.push(row.id);
    }
    const label = r => r.id + (r.state === 'trial' ? ' [시험 중]' : '') + (r.flags.length ? ' [확인 필요]' : '');
    if (cmd === 'get') {
      check(ids.length && ids.length <= 3, '교훈 번호를 1~3개 입력하세요.');
      const selected = ids.map(id => rows.find(r => r.id === id));
      check(selected.every(Boolean), '전달할 수 없는 교훈입니다.');
      for (const r of selected) console.log(label(r) + ' ' + r.text);
    } else {
      check(!ids.length && (!v.scope || scope(v.scope)), '검색 범위를 확인하세요.');
      for (const r of rows) {
        const line = [label(r), r.scope, r.topic, ...r.keywords].join(' ');
        if ((!v.scope || r.scope === v.scope) && norm(line + ' ' + r.text).includes(norm(v.find ?? ''))) console.log(line);
      }
      if (held.length) console.log(`전달 보류 ${held.length}개: ${held.join(', ')}`);
    }
  } else {
    await update(file, rows => edit(rows, cmd, ids, v));
    console.log('교훈을 저장했습니다.');
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) &&
      fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(new URL(import.meta.url));
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

if (isMain()) {
  main().catch(e => {
    console.error(e instanceof LessonError ? e.message : '입력 항목과 파일 접근 권한을 확인하세요.');
    process.exitCode = 1;
  });
}

export {
  LessonError,
  trusted,
  clean,
  norm,
  scope,
  suspicious,
  duplicate,
  exists,
  eligible,
  usable,
  validate,
  read,
  edit,
  add,
  update,
};
