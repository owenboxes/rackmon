import {createHash, randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import fs from 'node:fs/promises';
import {dirname} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {effectiveLimits, validateOrg} from '../shared/org.mjs';

class OrgError extends Error {}
const issue = ({path, message}) => `${path} — ${message}`;
function validate(org) {
  const {errors, warnings} = validateOrg(org);
  if (errors.length) throw new OrgError(errors.map(issue).join('\n'));
  return warnings;
}

async function snapshot(file) {
  try {
    const bytes = await fs.readFile(file);
    return {bytes, revision: createHash('sha256').update(bytes).digest('hex')};
  } catch (error) {
    if (error.code === 'ENOENT') return {bytes: null, revision: null};
    throw new OrgError('설정 파일을 읽을 수 없습니다. 경로와 읽기 권한을 확인하세요.');
  }
}

async function load(file) {
  const {bytes, revision} = await snapshot(file);
  if (!bytes) return {org: null, revision};
  let org;
  try {
    org = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  } catch {
    throw new OrgError('설정 파일의 UTF-8 인코딩과 JSON 형식을 확인하세요.');
  }
  return {org, revision, warnings: validate(org)};
}

export async function readOrg(file) {
  const {org, revision} = await load(file);
  return {org, revision};
}

async function acquire(lock) {
  for (let remaining = 40; remaining > 0; remaining--) {
    try {
      return await fs.open(lock, 'wx', 0o600);
    } catch (error) {
      // Windows can return EPERM while another process removes its lock.
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
      if (remaining === 1 && error.code === 'EPERM') {
        throw new OrgError('설정 잠금 파일을 만들 수 없습니다. 폴더의 쓰기 권한을 확인하세요.');
      }
      await delay(50);
    }
  }
  throw new OrgError('설정 잠금 대기 시간이 지났습니다. 다른 저장 작업이 끝났는지와 남은 잠금 파일을 확인하세요.');
}

export async function saveOrg(file, org, expectedRevision) {
  validate(org);
  const data = JSON.stringify(org, null, 2) + '\n';
  // Inherited properties can pass validation but disappear during serialization.
  validate(JSON.parse(data));
  const lock = file + '.lock';
  const temp = file + '.' + randomUUID() + '.tmp';
  await fs.mkdir(dirname(file), {recursive: true});
  const handle = await acquire(lock);
  try {
    if ((await snapshot(file)).revision !== expectedRevision) {
      throw new OrgError('저장 충돌이 발생했습니다. 설정을 다시 읽고 시도하세요.');
    }
    const output = await fs.open(temp, 'wx', 0o600);
    try {
      try {
        await output.writeFile(data);
        await output.sync();
      } finally {
        await output.close();
      }
      await fs.rename(temp, file);
    } catch (error) {
      await fs.unlink(temp);
      throw error;
    }
  } finally {
    await handle.close();
    await fs.unlink(lock);
  }
}

const states = {set: '설정', released: '해제', default: '기본값', undecided: '미정'};
function showLimit(key, {state, value}) {
  let note = '';
  if (key === 'teamsRunning') note = ' (2단계부터 여유 메모리가 부족하면 더 적게 실행)';
  if (key === 'agents') note = ' (팀 코디네이터 제외)';
  if (value !== null && ['tokensPerTask', 'usdPerTask'].includes(key)) note = ' (약간 넘을 수 있는 한도)';
  console.log(`    ${key} ${states[state]}${value === null ? '' : ' ' + value}${note}`);
}
function showRole(role) {
  console.log(`    역할 ${role.id} (${role.kind}, ${role.agent})`);
}
function show(org) {
  for (const tenant of org.tenants) {
    console.log(`테넌트 ${tenant.name} (${tenant.id})`);
    showRole(tenant.topCoordinator);
    for (const agent of ['claude', 'codex']) {
      console.log(`  계정 전환 ${agent} ${tenant.accountSwitch?.[agent] ? '켜짐' : '꺼짐'}`);
    }
    // The shared resolver needs a team ID even for a tenant with no teams.
    const teams = tenant.teams.length ? tenant.teams : [{id: ''}];
    const scope = {tenants: [{...tenant, teams}]};
    for (const team of teams) {
      const {teamsRunning, ...limits} = effectiveLimits(scope, team.id);
      if (team === teams[0]) showLimit('teamsRunning', teamsRunning);
      if (!tenant.teams.length) continue;
      console.log(`  팀 ${team.name} (${team.id})`);
      showRole(team.coordinator);
      team.members.forEach(showRole);
      for (const [key, limit] of Object.entries(limits)) showLimit(key, limit);
    }
  }
}

async function main() {
  const usage = '사용법은 check [파일], show, apply <파일> 중 하나이며 --org 뒤에 설정 경로를 지정할 수 있습니다.';
  let args;
  try {
    args = parseArgs({allowPositionals: true, options: {org: {type: 'string'}}});
  } catch {
    throw new OrgError(usage);
  }
  const {values, positionals: [command, input, extra]} = args;
  if (!['check', 'show', 'apply'].includes(command) || extra !== undefined ||
      (command === 'show' && input !== undefined) || (command === 'apply' && !input) ||
      values.org === '' || input === '') throw new OrgError(usage);
  const file = values.org ?? fileURLToPath(new URL('../data/org/org.json', import.meta.url));
  const expected = command === 'apply' ? (await snapshot(file)).revision : null;
  const {org, warnings} = await load(input ?? file);
  if (!org) throw new OrgError('설정 파일이 없습니다. 파일 경로를 확인하세요.');
  if (command === 'show') return show(org);
  for (const warning of warnings) console.error('경고 ' + issue(warning));
  if (command === 'apply') await saveOrg(file, org, expected);
  console.log(command === 'apply' ? '설정을 저장했습니다.' : '설정 검사를 통과했습니다.');
}

function isMain() {
  try {
    return process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(new URL(import.meta.url));
  } catch (error) {
    // Imports from stdin or eval may have no file-backed entry point.
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

if (isMain()) {
  main().catch(error => {
    console.error(error instanceof OrgError ? error.message : '설정을 처리하지 못했습니다. 경로와 권한을 확인하세요.');
    process.exitCode = 1;
  });
}
