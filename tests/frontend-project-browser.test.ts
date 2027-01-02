// Project screen in installed Edge against the fake server. AW_SHOTS=<folder> saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the project screen is not tested in a browser';
let browser: Browser, dist: string;

before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-proj-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

async function open(
  t: TestContext,
  scenario: Scenario,
  {lang = 'ko', hash = `#project/${FAKE_PROJECT}`, theme = 'dark' as 'dark' | 'light', width = 1200} = {},
) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs: 50});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height: 860}, colorScheme: theme, locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  await context.addInitScript(value => {
    if (!localStorage.getItem('agent-world.lang')) localStorage.setItem('agent-world.lang', value);
  }, lang);
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());
  });
  t.after(() => assert.deepEqual(errors, []));
  return {fake, page, start: () => page.goto(fake.url + '/' + hash)};
}

async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.screenshot({path: join(folder, name + '.png'), fullPage: true});
}

const sees = (page: Page, text: string | RegExp) => page.locator('[data-screen=project]').getByText(text).first().waitFor();
/** The right column. A save has really ended only when its editor is gone: an app event can refresh the summary first. */
function sidebar(page: Page) {
  const row = (id: string) => page.locator(`aside [data-setting=${id}]`), edit = (id: string) => row(id).locator('.edit');
  return {
    row, edit,
    toggle: (id: string) => row(id).locator('.row button').click(),
    save: (id: string) => row(id).getByRole('button', {name: '저장'}).click(),
    closed: (id: string) => edit(id).waitFor({state: 'detached'}),
    savedNotice: () => page.getByRole('status').filter({hasText: '저장했습니다'}).waitFor(),
  };
}
/** Keeps requests of one method waiting until the returned function lets them through, or fails them. */
async function hold(page: Page, url: string, method: string) {
  let release!: (ok: boolean) => void;
  const gate = new Promise<boolean>(resolve => {release = resolve;});
  await page.route(url, async route => {
    if (route.request().method() !== method) return route.fallback();
    if (await gate) return route.fallback();
    return route.fulfill({status: 500, json: {error: '서버가 바쁩니다.', code: 'INTERNAL'}});
  });
  return (ok = true) => release(ok);
}
const fits = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll('.aw, .main, .side, [data-screen=project]')].every(e => e.scrollWidth <= e.clientWidth + 1),
);

test('working scenario: layout, Ctrl+Enter start, unchecked is not green, right-column in-place edits and org conflict', {skip}, async t => {
  const {fake, page, start} = await open(t, 'working');
  await start();
  await page.locator('[data-screen=project]').waitFor();
  await page.getByRole('heading', {name: '쇼핑몰'}).waitFor();

  // No pending decisions -> section is hidden
  assert.equal(await page.getByRole('heading', {name: '확인이 필요해요'}).count(), 0);
  // Composer shows folder and top coordinator model in English
  await sees(page, /폴더:\s*shop/);
  await sees(page, 'Opus 5.6');
  // Waiting reason in one line & unchecked is not green
  await sees(page, '먼저 맡긴 작업이 같은 파일을 고치고 있습니다.');
  const uncheckedRow = page.locator('.prj-rowb', {hasText: 'nocheck 목표'});
  await uncheckedRow.getByText('끝남, 검사 안 함').waitFor();
  assert.equal(await uncheckedRow.locator('.st.done').count(), 0, 'unchecked must never look done');
  const doneRow = page.locator('.prj-rowb', {hasText: 'done 목표'});
  assert.equal(await doneRow.locator('.st.done').count(), 1, 'done has the done dot');
  await shot(page, '01-project-working-ko-dark');

  // Ctrl+Enter starts a new work
  const box = page.getByLabel('새 작업');
  await box.fill('배송 추적 화면 만들기');
  await box.press('Control+Enter');
  await page.locator('.prj-rowb', {hasText: '배송 추적 화면 만들기'}).waitFor();
  assert.equal(await box.inputValue(), '');

  // Failed start keeps typed text
  await page.route('**/api/projects/*/goals', route => {
    if (route.request().method() === 'POST') return route.fulfill({status: 500, json: {error: '서버가 바쁩니다.', code: 'INTERNAL'}});
    return route.continue();
  });
  await box.fill('유지되어야 할 작업');
  await page.getByRole('button', {name: '맡기기'}).click();
  await sees(page, '서버가 바쁩니다.');
  assert.equal(await box.inputValue(), '유지되어야 할 작업');
  await page.unroute('**/api/projects/*/goals');

  // Right column: instructions
  const aside = page.locator('aside'), {closed} = sidebar(page);
  await aside.locator('[data-setting=instructions] button').click();
  await aside.getByLabel('지침').fill('작은 단위로 변경하세요.');
  await aside.locator('[data-setting=instructions]').getByRole('button', {name: '저장'}).click();
  await closed('instructions');
  await sees(page, '작은 단위로 변경하세요.');

  // Right column: check command - refuse unparseable, clear -> not checked, one-click suggestion
  await aside.locator('[data-setting=check] button').click();
  const checkInput = aside.getByLabel('검사 명령');
  await checkInput.fill('npm "unclosed');
  await aside.locator('[data-setting=check]').getByRole('button', {name: '저장'}).click();
  await aside.locator('[data-setting=check] [role=alert]').waitFor();
  assert.equal(await checkInput.inputValue(), 'npm "unclosed');
  await checkInput.fill('');
  await aside.locator('[data-setting=check]').getByRole('button', {name: '저장'}).click();
  await closed('check');
  await aside.locator('[data-setting=check]').getByText('없음 (검사 안 함)').waitFor();
  await aside.locator('[data-setting=check] button').click();
  await aside.locator('[data-setting=check]').getByRole('button', {name: /추천 적용/}).click();
  assert.equal(await aside.getByLabel('검사 명령').inputValue(), 'npm test');
  await aside.locator('[data-setting=check]').getByRole('button', {name: '저장'}).click();
  await closed('check');
  await aside.locator('[data-setting=check]').getByText('npm test').waitFor();

  // Right column: setup command with quotes
  await aside.locator('[data-setting=setup] button').click();
  await aside.getByLabel('준비 명령').fill('node "scripts/prep step.mjs"');
  await aside.locator('[data-setting=setup]').getByRole('button', {name: '저장'}).click();
  await closed('setup');
  await aside.locator('[data-setting=setup]').getByText('node "scripts/prep step.mjs"').waitFor();

  // Right column: limits - only container team shown, host team explained, ORG_CONFLICT reloads & keeps typed value
  await aside.locator('[data-setting=limits] button').click();
  await aside.locator('[data-setting=limits]').getByText(/한 차례 안에서는/).waitFor();
  assert.equal(await aside.locator('[data-setting=limits]').getByText('docs', {exact:true}).count(), 1, 'host team has limit inputs');
  const usdInput = aside.locator('[data-setting=limits]').getByLabel(/작업당 비용/).first();
  await usdInput.fill('12');

  // Bump org revision on server concurrently via API (change preset to strict)
  const boot = await (await fetch(fake.url + '/api/bootstrap', {headers: {origin: fake.url}})).json() as {token: string};
  const orgRes = await (await fetch(`${fake.url}/api/projects/${FAKE_PROJECT}/org`, {
    headers: {origin: fake.url, 'x-agent-world-token': boot.token},
  })).json() as {org: any; revision: string};
  orgRes.org.tenants[0].preset = 'strict';
  await fetch(`${fake.url}/api/projects/${FAKE_PROJECT}/org`, {
    method: 'PUT',
    headers: {origin: fake.url, 'x-agent-world-token': boot.token, 'content-type': 'application/json'},
    body: JSON.stringify({org: orgRes.org, revision: orgRes.revision}),
  });

  await aside.locator('[data-setting=limits]').getByRole('button', {name: '저장'}).click();
  await aside.locator('[data-setting=limits] [role=alert]').waitFor();
  assert.equal(await usdInput.inputValue(), '12', 'typed value survives ORG_CONFLICT reload');
  await shot(page, '02-project-limits-conflict-ko-dark');
  // Retry save now succeeds with fresh revision and keeps concurrent strict preset
  await aside.locator('[data-setting=limits]').getByRole('button', {name: '저장'}).click();
  await closed('limits');
  await aside.locator('[data-setting=limits]').getByText(/팀별 설정/).waitFor();
  await aside.locator('[data-setting=approval]').getByText('꼼꼼하게').waitFor();

  // Right column: approval rule mentions container-only guarantee
  await aside.locator('[data-setting=approval] button').click();
  await aside.locator('[data-setting=approval]').getByText(/컨테이너 팀에서는 외부 전송과 되돌릴 수 없는 삭제/).waitFor();
  await aside.locator('[data-setting=approval] select').selectOption('autonomous');
  await aside.locator('[data-setting=approval]').getByRole('button', {name: '저장'}).click();
  await closed('approval');
  await aside.locator('[data-setting=approval] .prj-rowhead').getByText('자율').waitFor();

  // Right column: folder failure keeps typed path
  await aside.locator('[data-setting=folder] button').click();
  await aside.getByLabel('폴더').fill('relative/bad');
  await aside.locator('[data-setting=folder]').getByRole('button', {name: '저장'}).click();
  await aside.locator('[data-setting=folder] [role=alert]').waitFor();
  assert.equal(await aside.getByLabel('폴더').inputValue(), 'relative/bad');
  await aside.locator('[data-setting=folder]').getByRole('button', {name: '닫기'}).click();

  // Right column: usage view
  await aside.locator('[data-setting=usage] button').click();
  await aside.locator('[data-setting=usage]').getByText(/성공률 100%/).waitFor();

  // Team button navigates to team page
  await aside.getByRole('button', {name: '팀 구성'}).click();
  await page.waitForURL(/#build\//);
  await page.goBack();
  await page.locator('[data-screen=project]').waitFor();

  // Clicking a work opens run page
  await page.locator('.prj-rowb', {hasText: 'run 목표'}).click();
  await page.waitForURL(/#run\//);
  assert.ok(await fits(page));
});

test('a save that finishes late leaves another open editor and its typed text alone', {skip}, async t => {
  const {page, start} = await open(t, 'working');
  await start();
  const {row, edit, toggle, save, closed, savedNotice} = sidebar(page);
  const release = await hold(page, '**/api/projects/*', 'PATCH');
  await toggle('check');
  await row('check').getByLabel('검사 명령').fill('npm run check');
  await save('check');
  await toggle('setup');
  await row('setup').getByLabel('준비 명령').fill('npm ci');
  release();
  await savedNotice();
  assert.equal(await edit('setup').count(), 1, 'the setup editor stays open');
  assert.equal(await row('setup').getByLabel('준비 명령').inputValue(), 'npm ci');
  await row('check').locator('.prj-rowhead').getByText('npm run check').waitFor();
  await save('setup');
  await closed('setup');
  await row('setup').locator('.prj-rowhead').getByText('npm ci').waitFor();
});

test('a save that fails late reports under its own setting and keeps the typed text', {skip}, async t => {
  const {page, start} = await open(t, 'working');
  await start();
  const {row, edit, toggle, save} = sidebar(page);
  const release = await hold(page, '**/api/projects/*', 'PATCH');
  await toggle('check');
  await row('check').getByLabel('검사 명령').fill('npm run check');
  await save('check');
  await toggle('setup');
  await row('setup').getByLabel('준비 명령').fill('npm ci');
  release(false);
  await page.locator('aside [role=alert]').waitFor();
  assert.equal(await row('setup').getByRole('alert').count(), 0, 'no error under another editor');
  assert.equal(await row('check').getByRole('alert').count(), 1, 'the closed setting says its save failed');
  assert.equal(await row('setup').getByLabel('준비 명령').inputValue(), 'npm ci');
  await toggle('check');
  assert.equal(await row('check').getByLabel('검사 명령').inputValue(), 'npm run check');
  assert.equal(await edit('check').getByRole('alert').count(), 1);
  // Closing it gives the failed text up, as before.
  await toggle('check');
  assert.equal(await row('check').getByRole('alert').count(), 0);
});

test('an editor cannot change during its own save, and reopening it then keeps the text', {skip}, async t => {
  const {page, start} = await open(t, 'working');
  await start();
  const {row, edit, toggle, save, closed, savedNotice} = sidebar(page);
  const release = await hold(page, '**/api/projects/*', 'PATCH');
  await toggle('instructions');
  await row('instructions').getByLabel('지침').fill('작게 나눠 주세요.');
  await save('instructions');
  assert.equal(await edit('instructions').getAttribute('inert'), '', 'nothing can be typed that the closing would drop');
  await toggle('instructions');
  await toggle('instructions');
  assert.equal(await row('instructions').getByLabel('지침').inputValue(), '작게 나눠 주세요.');
  // A checkbox that saves at once cannot be pressed while another save runs.
  await toggle('approval');
  const box = row('approval').getByRole('checkbox');
  assert.equal(await box.isDisabled(), true);
  release();
  await savedNotice();
  assert.equal(await edit('approval').count(), 1);
  assert.equal(await box.isDisabled(), false);
  await toggle('instructions');
  assert.equal(await row('instructions').getByLabel('지침').inputValue(), '작게 나눠 주세요.');
  await save('instructions');
  await closed('instructions');
});

test('the other team editor saves at once after a late team save, without undoing it', {skip}, async t => {
  const {page, start} = await open(t, 'working');
  await start();
  const {row, edit, toggle, save, closed, savedNotice} = sidebar(page);
  const release = await hold(page, '**/api/projects/*/org', 'PUT');
  await toggle('limits');
  await row('limits').getByLabel(/작업당 비용/).first().fill('7');
  await save('limits');
  await toggle('approval');
  await row('approval').locator('select').selectOption('autonomous');
  release();
  await savedNotice();
  assert.equal(await edit('approval').count(), 1, 'the approval editor stays open');
  assert.equal(await row('approval').locator('select').inputValue(), 'autonomous');
  await save('approval');
  await closed('approval');
  assert.equal(await page.locator('aside [role=alert]').count(), 0, 'our own save is not a conflict');
  await row('approval').locator('.prj-rowhead').getByText('자율').waitFor();
  await toggle('limits');
  assert.equal(await row('limits').getByLabel(/작업당 비용/).first().inputValue(), '7');
});

test('needs-user scenario: dirty folder notice, question, hash-bound approval after diff, held merge', {skip}, async t => {
  const {page, start} = await open(t, 'needs-user', {theme: 'light'});
  await start();
  await page.locator('[data-screen=project]').waitFor();
  await page.getByRole('heading', {name: '확인이 필요해요'}).waitFor();

  // Dirty folder note shown, does not block starting
  await sees(page, /저장하지 않은 변경/);
  assert.equal(await page.getByRole('button', {name: '맡기기'}).isDisabled(), true, 'disabled only because composer is empty');
  await page.getByLabel('새 작업').fill('테스트');
  assert.equal(await page.getByRole('button', {name: '맡기기'}).isDisabled(), false, 'dirty folder does not block start');
  await page.getByLabel('새 작업').fill('');
  await shot(page, '03-project-needs-user-ko-light');

  // 1) Question with free answer
  const qCard = page.locator('[data-decision=question]');
  await qCard.getByText('결제 화면을 새로 만들까요, 지금 화면을 고칠까요?').waitFor();
  await qCard.locator('textarea').fill('지금 화면을 고쳐 주세요');
  await qCard.getByRole('button', {name: '답 보내기'}).click();
  await qCard.waitFor({state: 'detached'});

  // 2) Task approval: approve/reject disabled until viewing changed files
  const aCard = page.locator('[data-decision=approval]');
  assert.equal(await aCard.getByRole('button', {name: '승인'}).isDisabled(), true);
  assert.equal(await aCard.getByRole('button', {name: '반려'}).isDisabled(), true);
  await aCard.getByRole('button', {name: '바뀐 파일 보기'}).click();
  await aCard.getByText('web/payment.ts', {exact: true}).waitFor();
  await aCard.locator('pre').waitFor();
  await shot(page, '04-project-approval-diff-ko-light');
  assert.equal(await aCard.getByRole('button', {name: '승인'}).isDisabled(), false);

  // HASH_MISMATCH keeps diff visible and shows error
  let failOnce = true;
  await page.route('**/decision', route => {
    if (failOnce) {
      failOnce = false;
      return route.fulfill({status: 409, json: {error: '보여 준 결과와 다릅니다. 다시 확인하세요.', code: 'HASH_MISMATCH'}});
    }
    return route.continue();
  });
  await aCard.getByRole('button', {name: '승인'}).click();
  await aCard.locator('[role=alert]').waitFor();
  await page.unroute('**/decision');
  await aCard.getByRole('button', {name: '승인'}).click();
  await aCard.waitFor({state: 'detached'});

  // 3) Held finished result: UNSAVED_FILES keeps it held, then succeeds
  const hCard = page.locator('[data-decision=hold]');
  await hCard.getByText('web/header.ts').waitFor();
  // As the real server does it: the work is "running" while it tries to merge, so the card goes away and comes back
  // before the refusal arrives. The card that comes back still has to say why.
  let merging = false, unsavedOnce = true;
  await page.route('**/api/projects/*/goals', async route => {
    if (!merging || route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch(), body = await response.json();
    for (const goal of body.goals) if (goal.hold) Object.assign(goal, {status: 'running', hold: null});
    return route.fulfill({response, json: body});
  });
  // Any change of a goal makes the page read the list again.
  const announce = () => page.evaluate(async project => {
    const {token} = await (await fetch('/api/bootstrap')).json();
    const base = `/api/projects/${encodeURIComponent(project)}`, headers = {'x-agent-world-token': token, 'content-type': 'application/json'};
    const {org} = await (await fetch(base + '/org', {headers})).json();
    const made = await fetch(base + '/goals', {method: 'POST', headers, body: JSON.stringify({tenant: org.tenants[0].id, text: '다른 작업'})});
    if (!made.ok) throw Error('goal ' + made.status);
  }, FAKE_PROJECT);
  await page.route('**/api/projects/*/git', async route => {
    if (!unsavedOnce) return route.continue();
    unsavedOnce = false;
    merging = true;
    await announce();
    await hCard.waitFor({state: 'detached'});
    merging = false;
    await announce();
    await hCard.waitFor();
    await route.fulfill({status: 409, json: {error: '저장하지 않은 파일이 남아 있습니다.', code: 'UNSAVED_FILES'}});
  });
  await hCard.getByRole('button', {name: '저장한 뒤 합치기'}).click();
  await hCard.locator('[role=alert]').waitFor();
  await page.unroute('**/api/projects/*/git');
  await page.unroute('**/api/projects/*/goals');
  await hCard.getByRole('button', {name: '저장한 뒤 합치기'}).click();
  await hCard.waitFor({state: 'detached'});
  // All decisions cleared -> section disappears
  assert.equal(await page.getByRole('heading', {name: '확인이 필요해요'}).count(), 0);
});

test('empty / new project: no team yet leads to team page, not-git init confirm, missing folder, host-only no approval', {skip}, async t => {
  const {page, start} = await open(t, 'empty', {hash: '#work'});
  await start();
  await page.getByRole('button', {name: '+ 새 프로젝트'}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('이름').fill('새 앱');
  await dialog.getByLabel('폴더', {exact: true}).fill('C:/fake/new-app');
  await dialog.getByRole('button', {name: '만들기'}).click();
  await page.waitForURL(/#project\//);
  await page.locator('[data-screen=project]').waitFor();

  // No team yet + not a git folder + empty works
  await sees(page, /아직 팀이 없습니다/);
  await sees(page, '아직 맡긴 일이 없습니다. 위에 적으면 바로 시작합니다.');
  await sees(page, /변경 기록\(git\)/);
  assert.equal(await page.getByRole('button', {name: '맡기기'}).isDisabled(), true);
  await shot(page, '05-project-empty-nogit-ko-dark');

  // "변경 기록 시작하기" opens confirm dialog, then initializes git
  await page.getByRole('button', {name: '변경 기록 시작하기'}).click();
  const confirm = page.getByRole('dialog');
  await confirm.getByRole('heading', {name: '변경 기록 시작하기'}).waitFor();
  await confirm.getByRole('button', {name: '변경 기록 시작하기'}).click();
  await confirm.waitFor({state: 'detached'});
  assert.equal(await page.getByRole('button', {name: '변경 기록 시작하기'}).count(), 0);

  // Missing folder case via route override
  await page.route('**/api/projects', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const data = await res.json();
    for (const p of data.projects) p.git = {state: 'missing'};
    return route.fulfill({response: res, json: data});
  });
  await page.reload();
  await page.locator('[data-screen=project]').waitFor();
  await sees(page, /폴더를 찾을 수 없습니다/);
  assert.equal(await page.getByRole('button', {name: '변경 기록 시작하기'}).count(), 0);
  await shot(page, '06-project-missing-folder-ko-dark');
});

test('failed, limit-paused, large and host-only scenarios in English/light and at 780px width', {skip}, async t => {
  // Failed scenario (English, light, 780px)
  {
    const {page, start} = await open(t, 'failed', {lang: 'en', theme: 'light', width: 780});
    await start();
    await page.locator('[data-screen=project]').waitFor();
    await sees(page, 'Failed');
    await sees(page, /과제를 마치지 못했습니다/);
    assert.ok(await fits(page), 'failed scenario fits 780px');
    await shot(page, '07-project-failed-en-light-780');
  }
  // Limit-paused scenario (Korean, dark)
  {
    const {page, start} = await open(t, 'limit-paused', {lang: 'ko', theme: 'dark'});
    await start();
    await page.locator('[data-screen=project]').waitFor();
    await sees(page, /모든 Claude 계정이 한도에 도달했습니다/);
    await sees(page, /한도에 도달했습니다\. 한도를 올릴까요/);
    await shot(page, '08-project-limit-paused-ko-dark');
  }
  // Large scenario (English, dark, 780px) + plain-text XSS safety + long text
  {
    const {page, start} = await open(t, 'large', {lang: 'en', theme: 'dark', width: 780});
    await page.route('**/api/projects', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      const data = await res.json();
      data.projects[0].name = '<img src=x onerror=alert(1)> ' + 'LongProjectNameWithoutSpaces'.repeat(3);
      return route.fulfill({response: res, json: data});
    });
    await start();
    await page.locator('[data-screen=project]').waitFor();
    await sees(page, '<img src=x onerror=alert(1)>');
    assert.equal(await page.locator('[data-screen=project] img').count(), 0, 'server text stays plain text');
    await sees(page, 'Finished, not checked');
    assert.ok(await fits(page), 'large scenario with long name fits 780px');
    await shot(page, '09-project-large-en-dark-780');
  }
  // Host-only team: no approval editor, limits says usage only
  {
    const {page, start} = await open(t, 'working', {lang: 'en', theme: 'light'});
    await page.route('**/api/projects/*/org', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      const data = await res.json();
      data.org.tenants[0].teams = data.org.tenants[0].teams.filter((x: any) => x.container === false);
      return route.fulfill({response: res, json: data});
    });
    await page.route('**/api/projects', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      const data = await res.json();
      data.projects[0].team = {teams: 1, agents: 1, containerTeams: 0};
      return route.fulfill({response: res, json: data});
    });
    await start();
    await page.locator('[data-screen=project]').waitFor();
    const aside = page.locator('aside');
    await aside.locator('[data-setting=limits] button').click();
    await aside.locator('[data-setting=limits]').getByText(/one turn can go over/i).waitFor();
    assert.equal(await aside.locator('[data-setting=limits] input').count(), 3);
    await aside.locator('[data-setting=approval] button').click();
    await aside.locator('[data-setting=approval]').getByText(/Enable pre-merge approval per host team/i).waitFor();
    assert.equal(await aside.locator('[data-setting=approval] input[type=checkbox]').count(), 1);
    await shot(page, '10-project-host-only-en-light');
  }
});

test('keyboard reaches composer, work items and right-column controls with visible focus', {skip}, async t => {
  const {page, start} = await open(t, 'needs-user', {lang: 'en'});
  await start();
  await page.locator('[data-screen=project]').waitFor();
  await page.locator('[data-screen=project] textarea').first().focus();
  const seen: string[] = [];
  for (let i = 0; i < 16; i++) {
    seen.push(await page.evaluate(() => {
      const e = document.activeElement as HTMLElement;
      if (!e || e === document.body) return '';
      const target = e.closest('.prj-comp') && e.tagName === 'TEXTAREA' ? e.closest('.prj-comp')! : e;
      if (getComputedStyle(target).outlineStyle === 'none') return 'no outline: ' + e.outerHTML.slice(0, 80);
      return e.getAttribute('aria-label') ?? e.textContent?.trim().slice(0, 30) ?? e.tagName;
    }));
    await page.keyboard.press('Tab');
  }
  assert.deepEqual(seen.filter(x => x.startsWith('no outline')), []);
  assert.ok(seen.some(x => x.includes('New work')), seen.join(' | '));
});

test('a long work text never scrolls a screen sideways: list, project and run screens at 1280, 780 and 390 px', {skip}, async t => {
  const {fake, page, start} = await open(t, 'working', {width: 1280});
  const headers = {origin: fake.url, 'content-type': 'application/json'};
  const {token} = await (await fetch(fake.url + '/api/bootstrap', {headers})).json() as {token: string};
  const api = async (path: string, body?: unknown) => (await fetch(`${fake.url}/api/projects/${FAKE_PROJECT}${path}`, {
    method: body ? 'POST' : 'GET', headers: {...headers, 'x-agent-world-token': token}, body: body ? JSON.stringify(body) : undefined,
  })).json() as Promise<any>;
  const tenant = (await api('/org')).org.tenants[0].id;
  const texts = ['아주 긴 작업 설명을 띄어쓰기와 함께 적습니다 '.repeat(8).trim(), 'x'.repeat(220)];
  for (const text of texts) await api('/goals', {tenant, text});
  const ids = (await api('/goals')).goals.filter((g: {text: string}) => texts.includes(g.text)).map((g: {id: string}) => g.id) as string[];
  assert.equal(ids.length, 2);
  // Task titles of a run are as long as the server lets them be.
  await page.route('**/api/projects/*/goals/*', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const goal = await (await route.fetch()).json() as {tasks: {title: string}[]};
    goal.tasks.forEach((task, i) => {task.title = texts[i % 2]!.slice(0, 200);});
    await route.fulfill({json: goal});
  });
  await start();
  // The page itself and every part that may scroll on its own.
  const wide = () => page.evaluate(() => [
    ...document.documentElement.scrollWidth > innerWidth ? [`page ${document.documentElement.scrollWidth}`] : [],
    ...[...document.querySelectorAll('.aw, .main, .side, [data-screen]')].filter(e => e.scrollWidth > e.clientWidth + 1)
      // Names what sticks out: this has failed on a Mac only, where nobody can look.
      .map(e => `${e.className || e.getAttribute('data-screen')} ${e.scrollWidth}/${e.clientWidth}: ${[...e.querySelectorAll('*')]
        .filter(x => x.getBoundingClientRect().right > e.getBoundingClientRect().right + 1 || x.scrollWidth > x.clientWidth + 1 && x.clientWidth > 300)
        .slice(0, 12).map(x => `${x.tagName}.${x.getAttribute('class') ?? ''} ${Math.round(x.getBoundingClientRect().left)}-${Math.round(x.getBoundingClientRect().right)} sw${x.scrollWidth}`).join(', ')}`),
  ]);
  const screens: [string, string, string][] = [
    ['project', `#project/${FAKE_PROJECT}`, '[data-screen=project] .prj-rowb'],
    ...[...ids, 'goal:g-run'].map((id): [string, string, string] =>
      [`run ${id}`, `#run/${FAKE_PROJECT}/${encodeURIComponent(id)}`, '[data-screen=run] h1']),
  ];
  for (const width of [1280, 780, 390]) {
    await page.setViewportSize({width, height: 860});
    for (const [name, hash, ready] of screens) {
      await page.goto(`${fake.url}/${hash}`);
      await page.locator(ready).first().waitFor();
      if (name === 'run goal:g-run') await page.locator('.rn-task').first().waitFor();
      assert.deepEqual(await wide(), [], `${name} ${width}px`);
      // On a phone the list is a drawer.
      if (width < 780) await page.locator('.aw-menu').click();
      await page.locator('.side .nest', {hasText: texts[1]}).waitFor();
      assert.deepEqual(await wide(), [], `${name} ${width}px, list`);
      await shot(page, `long-${name.replace(/\W+/g, '-')}-${width}`);
      if (width < 780) await page.keyboard.press('Escape');
    }
  }
});

test('project goal input grows with text, scrolls internally only past window height, and resets on clear and submit', {skip}, async t => {
  const {page, start} = await open(t, 'working');
  await start();
  await page.locator('[data-screen=project]').waitFor();
  const box = page.getByLabel('새 작업');
  await box.waitFor();
  const measure = () => page.evaluate(() => {
    const el = document.querySelector<HTMLTextAreaElement>('.prj-comp textarea')!;
    const comp = document.querySelector<HTMLElement>('.prj-comp')!.getBoundingClientRect();
    const main = document.querySelector<HTMLElement>('main')!.getBoundingClientRect();
    return {
      height: el.getBoundingClientRect().height,
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      overflowY: getComputedStyle(el).overflowY,
      compHeight: comp.height, mainHeight: main.height,
    };
  });

  const initial = await measure();
  const medium = Array.from({length: 10}, (_, i) => `프로젝트 목표 줄 ${i + 1}`).join('\n');
  await box.fill(medium);
  const expanded = await measure();
  assert.ok(expanded.height > initial.height + 80, `grows with 10 lines (${expanded.height} vs ${initial.height})`);
  assert.ok(expanded.scrollHeight <= expanded.clientHeight + 1, `shows all text without internal scroll (${expanded.scrollHeight}/${expanded.clientHeight})`);

  const huge = Array.from({length: 60}, (_, i) => `아주 긴 프로젝트 목표 줄 ${i + 1}`).join('\n');
  await box.fill(huge);
  const capped = await measure();
  assert.ok(capped.height > expanded.height, `grows further up to window cap (${capped.height} vs ${expanded.height})`);
  assert.ok(capped.compHeight <= capped.mainHeight + 1, `composer stays within window height (${capped.compHeight} vs ${capped.mainHeight})`);
  assert.ok(capped.scrollHeight > capped.clientHeight + 10, `scrolls internally past window height (${capped.scrollHeight}/${capped.clientHeight})`);
  assert.equal(capped.overflowY, 'auto');

  await box.fill('');
  const cleared = await measure();
  assert.ok(Math.abs(cleared.height - initial.height) <= 1.5, `resets height on clear (${cleared.height} vs ${initial.height})`);
  assert.ok(cleared.scrollHeight <= cleared.clientHeight + 1, `no scroll after clear (${cleared.scrollHeight}/${cleared.clientHeight})`);

  await box.fill(medium);
  assert.ok((await measure()).height > initial.height + 80);
  await box.press('Control+Enter');
  await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('.prj-comp textarea')?.value ?? '') === '');
  const submitted = await measure();
  assert.ok(Math.abs(submitted.height - initial.height) <= 1.5, `resets height on submit (${submitted.height} vs ${initial.height})`);
});
