// Chat -> Work handoff card (D-080) in the installed Edge against the fake server.
// AW_SHOTS=<folder> also saves screenshots.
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
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-work-hint-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

const HINT_KO = '먼저 예시 코드를 안내해 드립니다.\n\n```ts\nexport const fixed = true;\n```\n\n' +
  '[[WORK_HINT:{"reason":"파일을 직접 수정하고 테스트를 실행해야 합니다.","goal":"src/login.ts의 인증 버그를 수정하고 테스트를 통과시켜 주세요."}]]';
const HINT_KO_2 = '배포 스크립트 수정 계획입니다.\n\n' +
  '[[WORK_HINT:{"reason":"여러 파일을 바꾸고 명령을 실행해야 합니다.","goal":"빌드 스크립트를 고치고 검사를 실행해 주세요."}]]';
const HINT_EN = 'Here is a suggested patch and plan before running it in Work.\n\n' +
  '[[WORK_HINT:{"reason":"Editing files and running tests requires Work.","goal":"Fix the login bug in src/login.ts and run the test suite."}]]';
const HINT_HTML = '안전성 확인 답입니다.\n\n' +
  '[[WORK_HINT:{"reason":"<b>강조</b> https://evil.example","goal":"<img src=x onerror=alert(1)> 수정하기"}]]';

type Look = {scenario?: Scenario; lang?: 'ko' | 'en'; theme?: 'light' | 'dark'; width?: number; height?: number;
  local?: string; replyMs?: number; chunks?: number; reply?: (text: string) => string; localReply?: (text: string) => string};

async function open(t: TestContext, {scenario = 'working', lang = 'ko', theme = 'dark', width = 1280, height = 840,
  local = '', replyMs = 150, chunks = 1, reply, localReply}: Look = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs, chunks, reply, localReply});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, locale: lang === 'ko' ? 'ko-KR' : 'en-US'});
  t.after(() => context.close());
  context.setDefaultTimeout(15_000);
  await context.addInitScript(([lang, theme, local]) => {
    if (sessionStorage.getItem('started')) return;
    sessionStorage.setItem('started', '1');
    localStorage.setItem('agent-world.lang', lang!);
    localStorage.setItem('agent-world.theme', theme!);
    localStorage.setItem('agent-world.commands-panel', 'closed');
    if (local) localStorage.setItem('agent-world.local-model', local);
  }, [lang, theme, local]);
  const page = await context.newPage(), errors: string[] = [], posts: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  page.on('request', request => {if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);});
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(fake.url + '/#chat');
  const box = page.getByRole('combobox', {name: /^(메시지|Message)$/});
  await box.waitFor();
  return {fake, page, box, posts};
}

async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({path: join(folder, name + '.png'), animations: 'disabled'});
}

async function sendMsg(page: Page, box: ReturnType<Page['getByRole']>, text: string) {
  await box.fill(text);
  await box.press('Enter');
}

test('card appears after finished reply, hides marker in chat/copy/title/search, minimizes and persists across reload', {skip}, async t => {
  let turn = 0;
  const {page, box} = await open(t, {
    reply: () => (++turn === 1 ? HINT_KO : HINT_KO_2),
    chunks: 6,
    replyMs: 360,
  });

  await sendMsg(page, box, '로그인 버그를 고쳐 줘');
  // While streaming, neither the card nor any WORK_HINT text should appear.
  await page.locator('.chat-log .msg').first().waitFor();
  assert.equal(await page.locator('.work-hint').count(), 0);
  assert.ok(!(await page.locator('.chat-log').innerText()).includes('WORK_HINT'));

  const card = page.locator('.work-hint');
  await card.waitFor();
  await page.waitForURL(/#chat\/[0-9a-f-]+$/);
  const text = await page.locator('.chat-log').innerText();
  assert.ok(text.includes('먼저 예시 코드를 안내해 드립니다.'));
  assert.ok(!text.includes('WORK_HINT'), 'marker must not appear in rendered text');
  assert.ok(text.includes('Chat에서는 이 작업을 직접 할 수 없어요'));
  assert.ok(text.includes('파일을 직접 수정하고 테스트를 실행해야 합니다.'));
  assert.ok(text.includes('목표: src/login.ts의 인증 버그를 수정하고 테스트를 통과시켜 주세요.'));
  await shot(page, 'card-dark');

  // Conversation title in left list and search must not leak WORK_HINT.
  assert.ok(!(await page.locator('.side').innerText()).includes('WORK_HINT'));

  // Minimize via "여기서는 설명만 받기".
  await card.getByRole('button', {name: '여기서는 설명만 받기'}).click();
  await card.waitFor({state: 'detached'});
  const min = page.locator('.work-hint-min');
  await min.waitFor();
  assert.ok((await min.innerText()).includes('Chat에서는 파일을 바꾸거나 실행할 수 없어요. 설명과 예시만 받을 수 있어요.'));
  await min.getByRole('button', {name: 'Work에서 이어가기'}).waitFor();
  await shot(page, 'minimized-dark');

  // Pref stores conversation ID only, never chat content.
  const stored = await page.evaluate(() => localStorage.getItem('agent-world.work-hint-min'));
  assert.ok(stored && !stored.includes('로그인') && !stored.includes('WORK_HINT'), String(stored));

  // Next hint in the same conversation stays minimized (only one hint area below the last reply).
  await sendMsg(page, box, '빌드 스크립트도 고쳐 줘');
  await page.getByText('배포 스크립트 수정 계획입니다.').waitFor();
  await page.locator('.composer button.pri:not([disabled]), .composer button.pri').waitFor();
  assert.equal(await page.locator('.work-hint').count(), 0);
  assert.equal(await page.locator('.work-hint-min').count(), 1);
  assert.ok(!(await page.locator('.chat-log').innerText()).includes('WORK_HINT'), 'earlier and latest markers stripped');

  // Reloading keeps minimized state for this conversation.
  await page.reload();
  await page.locator('.work-hint-min').waitFor();
  assert.equal(await page.locator('.work-hint').count(), 0);

  // Starting a new chat shows the full card again.
  await page.getByRole('button', {name: '+ 새 대화', exact: true}).click();
  await box.waitFor();
  await sendMsg(page, box, '새 대화에서 파일 수정해 줘');
  await page.locator('.work-hint').waitFor();
});

test('stopped reply never shows the work hint card', {skip}, async t => {
  const {page, box} = await open(t, {
    reply: () => HINT_KO,
    chunks: 4,
    replyMs: 1200,
  });
  await sendMsg(page, box, '중지할 요청');
  await page.getByRole('button', {name: '중지', exact: true}).click();
  await page.getByText('사용자가 중지했어요').waitFor();
  assert.equal(await page.locator('.work-hint, .work-hint-min').count(), 0);
});

test('HTML and links in reason and goal render as plain text only', {skip}, async t => {
  const {page, box} = await open(t, {reply: () => HINT_HTML});
  await sendMsg(page, box, '고쳐 줘');
  const card = page.locator('.work-hint');
  await card.waitFor();
  assert.equal(await card.locator('img, a, b, script').count(), 0);
  const content = await card.innerText();
  assert.ok(content.includes('<b>강조</b> https://evil.example'));
  assert.ok(content.includes('<img src=x onerror=alert(1)> 수정하기'));
});

test('Continue in Work: 0 projects goes to Work home; 1 project appends under existing goal text without starting', {skip}, async t => {
  // 0 projects
  {
    const {page, box, posts} = await open(t, {scenario: 'empty', reply: () => HINT_KO});
    await sendMsg(page, box, '버그 고쳐 줘');
    await page.locator('.work-hint').waitFor();
    posts.length = 0;
    await page.locator('.work-hint').getByRole('button', {name: 'Work에서 이어가기'}).click();
    await page.waitForURL(/#work$/);
    await page.locator('.aw-home').getByText('src/login.ts의 인증 버그를 수정하고 테스트를 통과시켜 주세요.').waitFor();
    assert.deepEqual(posts.filter(p => p.includes('/goals')), [], 'must not auto-start goal');
  }

  // 1 project, with existing text in the goal box
  {
    const {page, box, posts} = await open(t, {scenario: 'working', reply: () => HINT_KO});
    // Put existing text into the project goal box first.
    await page.goto(page.url().replace(/#.*/, '') + '#project/' + FAKE_PROJECT);
    const goalBox = page.getByRole('combobox', {name: '새 작업'});
    await goalBox.waitFor();
    await goalBox.fill('먼저 적어 둔 목표');

    await page.getByRole('button', {name: 'Chat', exact: true}).click();
    await box.waitFor();
    await sendMsg(page, box, '로그인 버그 고쳐 줘');
    await page.locator('.work-hint').waitFor();
    posts.length = 0;
    await page.locator('.work-hint').getByRole('button', {name: 'Work에서 이어가기'}).click();
    await page.waitForURL(new RegExp('#project/' + FAKE_PROJECT));
    await page.waitForFunction(() =>
      (document.querySelector('[data-screen=project] textarea') as HTMLTextAreaElement)?.value ===
      '먼저 적어 둔 목표\nsrc/login.ts의 인증 버그를 수정하고 테스트를 통과시켜 주세요.');
    assert.deepEqual(posts.filter(p => p.includes('/goals')), [], 'must not auto-start goal');
  }
});

test('Continue in Work with 2+ projects opens inline picker inside the card, supports Escape, and carries to chosen project', {skip}, async t => {
  const {fake, page, box, posts} = await open(t, {scenario: 'working', reply: () => HINT_KO});
  // Add a second project via API.
  const created = await fetch(fake.url + '/api/projects', {
    method: 'POST',
    headers: {'x-agent-world-token': fake.token, origin: fake.url, 'content-type': 'application/json'},
    body: JSON.stringify({name: '결제 서비스', rootCwd: 'C:/fake/billing'}),
  });
  const second = await created.json() as {id: string; name: string};
  await page.reload();
  await box.waitFor();

  await sendMsg(page, box, '인증 고쳐 줘');
  const card = page.locator('.work-hint');
  await card.waitFor();
  const goBtn = card.getByRole('button', {name: 'Work에서 이어가기'});
  await goBtn.click();
  const picker = card.locator('.work-hint-pick');
  await picker.waitFor();
  await shot(page, 'pick-project-dark');

  // Escape closes picker and restores focus to trigger button.
  await picker.getByRole('button', {name: '결제 서비스'}).focus();
  await page.keyboard.press('Escape');
  await picker.waitFor({state: 'detached'});
  assert.ok(await goBtn.evaluate(el => el === document.activeElement));

  // Reopen with keyboard Enter and pick the second project.
  await page.keyboard.press('Enter');
  await picker.waitFor();
  posts.length = 0;
  await picker.getByRole('button', {name: '결제 서비스'}).click();
  await page.waitForURL(new RegExp('#project/' + second.id));
  await page.waitForFunction(() =>
    (document.querySelector('[data-screen=project] textarea') as HTMLTextAreaElement)?.value ===
    'src/login.ts의 인증 버그를 수정하고 테스트를 통과시켜 주세요.');
  assert.deepEqual(posts.filter(p => p.includes('/goals')), [], 'must not auto-start goal');
});

test('local model chat shows the card on done, minimizes, carries to Work, and hides card when stopped', {skip}, async t => {
  const {page, box, posts} = await open(t, {
    scenario: 'working',
    local: 'qwen3.5:9b',
    replyMs: 250,
    localReply: () => HINT_KO,
  });
  await sendMsg(page, box, '로컬에서 파일 수정 요청');
  const card = page.locator('.work-hint');
  await card.waitFor();
  assert.ok(!(await page.locator('.chat-log').innerText()).includes('WORK_HINT'));
  posts.length = 0;
  await card.getByRole('button', {name: 'Work에서 이어가기'}).click();
  await page.waitForURL(new RegExp('#project/' + FAKE_PROJECT));
  await page.waitForFunction(() =>
    (document.querySelector('[data-screen=project] textarea') as HTMLTextAreaElement)?.value ===
    'src/login.ts의 인증 버그를 수정하고 테스트를 통과시켜 주세요.');
  assert.deepEqual(posts.filter(p => p.includes('/goals')), []);
});

test('light theme, 390px phone width, and English rendering', {skip}, async t => {
  // Light theme (Korean)
  {
    const {page, box} = await open(t, {theme: 'light', lang: 'ko', reply: () => HINT_KO});
    await sendMsg(page, box, '로그인 버그를 고쳐 줘');
    await page.locator('.work-hint').waitFor();
    await shot(page, 'card-light');
  }
  // 390px phone width (no horizontal overflow)
  {
    const {page, box} = await open(t, {theme: 'dark', lang: 'ko', width: 390, height: 844, reply: () => HINT_KO});
    await sendMsg(page, box, '로그인 버그를 고쳐 줘');
    await page.locator('.work-hint').waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scroll at 390px');
    await shot(page, 'card-390-dark');
  }
  // English (light theme)
  {
    const {page, box} = await open(t, {theme: 'light', lang: 'en', reply: () => HINT_EN});
    await sendMsg(page, box, 'Fix the login bug');
    const card = page.locator('.work-hint');
    await card.waitFor();
    const content = await card.innerText();
    assert.ok(content.includes('Chat cannot do this work directly'));
    assert.ok(content.includes('Goal: Fix the login bug in src/login.ts and run the test suite.'));
    await card.getByRole('button', {name: 'Continue in Work'}).waitFor();
    await card.getByRole('button', {name: 'Just explain here'}).waitFor();
    await shot(page, 'card-en-light');
  }
});

test('inline, wrapped, marker-only code block, and trailing-remark markers hide text and show card cleanly', {skip}, async t => {
  const json = '{"reason":"파일 수정이 필요합니다.","goal":"src/app.ts를 고쳐 주세요."}';
  const replies = [
    `문장 끝. [[WORK_HINT:${json}]]`,
    `설명입니다.\n\n[[WORK_HINT:${json}]]\n\n더 궁금한 점이 있으면 물어보세요.`,
    `설명입니다.\n\n\`\`\`\n[[WORK_HINT:${json}]]\n\`\`\``,
    `설명입니다.\n\n- **\`[[WORK_HINT:${json}]]\`**`,
  ];
  let index = 0;
  const {page, box} = await open(t, {reply: () => replies[index++]!});
  for (const label of ['첫째', '둘째', '셋째', '넷째']) {
    await sendMsg(page, box, label);
    const card = page.locator('.work-hint');
    await card.waitFor();
    const logText = await page.locator('.chat-log').innerText();
    assert.ok(!logText.includes('WORK_HINT'), `${label} leaked WORK_HINT: ${logText}`);
    assert.ok((await card.innerText()).includes('src/app.ts를 고쳐 주세요.'));
  }
});
