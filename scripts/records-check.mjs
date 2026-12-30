// 결정·근거·교훈의 연결을 읽기 전용으로 검사한다.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--root' || !args[1])) {
  console.error('사용법: node scripts/records-check.mjs [--root 폴더]');
  process.exit(1);
}
const root = path.resolve(args[1] ?? fileURLToPath(new URL('../', import.meta.url)));
const decisions = 'docs/DECISIONS.md';
const evidence = 'docs/FEASIBILITY.md';
const lessons = 'lessons/lessons.json';
const ids = new Map();
const replaces = new Map();
const refs = [];
let lessonCount = 0, unchecked = 0;

function error(at, reason) {
  console.error(`${at}: ${reason}`);
  process.exitCode = 1;
}

function read(file) {
  try {
    const text = new TextDecoder('utf-8', {fatal: true}).decode(fs.readFileSync(path.join(root, file)));
    if (text.trim()) return text;
    error(file + ':1', '빈 파일입니다.');
  } catch {
    error(file + ':1', '파일을 읽을 수 없습니다.');
  }
  return '';
}

function define(id, at) {
  if (ids.has(id)) error(at, `중복 번호 ${id} (처음 등록한 위치 ${ids.get(id)})`);
  else ids.set(id, at);
}

function decision(line, at) {
  const cells = line.replace(/\|$/, '').split(/(?<!\\)\|/).map(s => s.trim());
  const id = cells[1];
  if (!/^D-/.test(id) && (cells.length < 5 || id === '번호' || /^:?-+:?$/.test(id))) return;
  if (!/^D-\d{3}$/.test(id)) return error(at, '결정 번호 형식이 잘못되었습니다.');
  define(id, at);
  const [basis, targets] = (cells[4] ?? '').split(/\s*[(,;]?\s*대체\s*:\s*/);
  if (!/^(?:사용자 결정|E-\d{2}(?:\s*,\s*E-\d{2})*)$/.test(basis)) {
    error(at, `${id}의 근거가 없거나 형식이 잘못되었습니다.`);
  }
  if (targets === undefined) return;
  const links = targets.replace(/\)$/, '').split(',').map(s => s.trim());
  for (const target of links) {
    if (!/^D-\d{3}$/.test(target)) error(at, '대체 번호 형식이 잘못되었습니다.');
    else if (target === id) error(at, `${id}가 자기 자신을 대체합니다.`);
    else {
      if (!replaces.has(id)) replaces.set(id, []);
      replaces.get(id).push(target);
    }
  }
}

function markdown(file) {
  const lines = read(file).split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const at = `${file}:${index + 1}`;
    const raw = lines[index].trim();
    const marker = raw.match(/^(`{3,}|~{3,})/)?.[1];
    if (marker && !raw.includes(marker, marker.length)) {
      const close = new RegExp('^' + marker[0] + '{' + marker.length + ',}$');
      let end = index + 1;
      while (end < lines.length && !close.test(lines[end].trim())) end++;
      if (end === lines.length) error(at, '코드 블록이 닫히지 않았습니다.');
      else index = end;
      continue;
    }
    const line = raw.replace(/(`+|~{3,}).*?\1/g, ' ').trim();
    if (file === decisions && line.startsWith('|')) decision(line, at);
    if (file === evidence && /^##\s+/.test(line)) {
      const id = line.match(/^##\s+(E-\d{2})\.\s+./)?.[1];
      if (id) define(id, at);
      else error(at, '근거 절 번호 형식이 잘못되었습니다.');
    }
    for (const [id] of line.matchAll(/\b[DE]-\d\w*/g)) {
      if (/^(D-\d{3}|E-\d{2})$/.test(id)) refs.push({id, at});
      else error(at, '참조 번호 형식이 잘못되었습니다.');
    }
  }
}

function scan(dir) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), {withFileTypes: true});
  } catch {
    return error(dir + ':1', '문서 폴더를 읽을 수 없습니다.');
  }
  for (const entry of entries) {
    const file = dir + '/' + entry.name;
    if (entry.isDirectory()) scan(file);
    else if (entry.isFile() && /\.md$/i.test(file) && file !== decisions && file !== evidence) markdown(file);
  }
}

function checkLessons() {
  const text = read(lessons);
  if (!text) return;
  // 같은 ref가 변경 이력에도 있을 수 있어 JSON 순서대로 위치를 연결한다.
  const positions = {
    ref: text.matchAll(/"ref"\s*:/g),
    evidence: text.matchAll(/"evidence"\s*:/g),
  };
  const locations = new WeakMap();
  let rows;
  try {
    rows = JSON.parse(text, function(key, value) {
      if (key === 'ref' || key === 'evidence') {
        locations.set(this, text.slice(0, positions[key].next().value?.index).split('\n').length);
      }
      return value;
    });
  } catch (err) {
    const line = err.message.match(/line (\d+)/)?.[1] ?? 1;
    return error(lessons + ':' + line, 'JSON 형식이 잘못되었습니다.');
  }
  if (!Array.isArray(rows) || !rows.length) return error(lessons + ':1', '교훈 목록이 없거나 비었습니다.');
  for (const row of rows) {
    if (!Array.isArray(row?.evidence)) {
      error(lessons + ':1', '교훈 근거 목록이 없습니다.');
      continue;
    }
    lessonCount++;
    if (!row.evidence.length && row.state !== 'candidate') {
      const id = /^lesson:[\w-]+$/.test(row.id) ? row.id : '교훈';
      error(lessons + ':' + (locations.get(row) ?? 1), `${id}의 근거가 없습니다.`);
    }
    for (const item of row.evidence) {
      const at = lessons + ':' + (locations.get(item) ?? 1);
      const ref = typeof item?.ref === 'string' ? item.ref.trim() : '';
      if (/^run:[\w-]+$/.test(ref)) unchecked++;
      else if (/^E-\d{2}$/.test(ref)) refs.push({id: ref, at});
      else if (!ref || /^(?:[DE]-|run:)/.test(ref)) error(at, '교훈 근거 번호 형식이 잘못되었습니다.');
      else {
        const name = ref.split(/[§#]/)[0].trim().replaceAll('\\', '/');
        try {
          if (name.startsWith('/') || name.includes(':') || name.split('/').includes('..')) throw new Error();
          const file = path.join(root, name);
          const stat = fs.statSync(file);
          if (!stat.isFile() || !stat.size) throw new Error();
          fs.accessSync(file, fs.constants.R_OK);
        } catch {
          error(at, '근거 파일이 없거나 비었거나 읽을 수 없습니다.');
        }
      }
    }
  }
}

const active = new Set(), done = new Set();
function visit(id) {
  if (done.has(id)) return;
  active.add(id);
  for (const target of replaces.get(id) ?? []) {
    if (active.has(target)) error(ids.get(id), `대체 관계가 순환합니다. ${id} → ${target}`);
    else visit(target);
  }
  active.delete(id);
  done.add(id);
}

markdown(decisions);
markdown(evidence);
scan('docs');
checkLessons();
for (const {id, at} of refs) if (!ids.has(id)) error(at, `없는 번호입니다. ${id}`);
for (const id of replaces.keys()) visit(id);
const d = [...ids.keys()].filter(id => id.startsWith('D-')).length;
const e = ids.size - d;
if (!d) error(decisions + ':1', '결정 번호가 없습니다.');
if (!e) error(evidence + ':1', '근거 번호가 없습니다.');
console.log(`검사: 결정 ${d}개, 근거 ${e}개, 교훈 ${lessonCount}개, 실행 기록 미확인 ${unchecked}개`);
