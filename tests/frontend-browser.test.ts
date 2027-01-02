// The screens in the installed Edge against the fake server. AW_SHOTS=<folder> also saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
let browser: Browser, dist: string;
before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-ui-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

async function open(t: TestContext, scenario: Scenario, {lang = 'ko', hash = '', replyMs = 100, theme = 'dark' as 'dark' | 'light', width = 1200, chunks = 1} = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs, chunks});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height: 800}, colorScheme: theme, locale: 'ko-KR'});
  t.after(() => context.close());
  context.setDefaultTimeout(30_000);
  await context.addInitScript(value => {if (!localStorage.getItem('agent-world.lang')) localStorage.setItem('agent-world.lang', value);}, lang);
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  t.after(() => assert.deepEqual(errors, []));
  return {fake, page, start: () => page.goto(fake.url + '/' + hash)};
}
async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.screenshot({path: join(folder, name + '.png')});
}
const sees = (page: Page, text: string | RegExp) => page.getByText(text).first().waitFor();
const count = async (page: Page, text: string) => page.locator('.chat .msg', {hasText: text}).count();
const say = async (page: Page, text: string) => {
  await page.locator('textarea').fill(text);
  // Enter does nothing until the screen can send (the first snapshot has come), so wait for that as a person would.
  await page.locator('.composer button.pri:enabled').waitFor();
  await page.locator('textarea').press('Enter');
};
const fits = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.aw, .main, .side')].every(e => e.scrollWidth <= e.clientWidth + 1));

test('chat without a project: unusable AIs say why, a chat is kept, resumed, renamed and deleted', {skip}, async t => {
  const {page, start} = await open(t, 'empty', {replyMs: 800});
  await start();
  await sees(page, '무엇을 도와드릴까요?');
  const ai = page.getByRole('button', {name: 'AI 설정', exact: true});
  await sees(page, 'Codex: 로그인해야 쓸 수 있습니다.');
  await sees(page, 'Antigravity: 이 컴퓨터에 설치되어 있지 않아 고를 수 없습니다.');
  await ai.click();await page.getByRole('dialog').getByRole('button',{name:'에이전트',exact:true}).click();
  assert.deepEqual(await page.getByRole('dialog').locator('.ai-setting-options button:disabled').allTextContents(), ['Codex로그인 필요', 'Antigravity설치되지 않음']);
  await page.getByRole('dialog').press('Escape');
  await shot(page, '01-chat-new-ko-dark');

  await page.locator('.chat').getByRole('button',{name:'AI 설정',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'모델',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Haiku 5.5',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'완료',exact:true}).click();
  await page.getByRole('dialog').waitFor({state:'detached'});
  await say(page, '첫 질문');
  await page.getByRole('button', {name: '중지'}).waitFor();
  await sees(page, '응답 중…');
  await sees(page, '가짜 서버의 답입니다.');
  await page.waitForURL(/#chat\/[0-9a-f-]+$/);
  assert.equal(await page.locator('textarea').inputValue(), '');
  await page.locator('.side .item', {hasText: '첫 질문'}).waitFor();
  await ai.click();assert.ok(await page.getByRole('dialog').getByRole('button',{name:'에이전트',exact:true}).isDisabled());await page.getByRole('dialog').press('Escape');
  await shot(page, '02-chat-reply-ko-dark');

  // Reload: history and the open run overlap, and each line shows once. The model choice was saved.
  await page.reload();
  await sees(page, '가짜 서버의 답입니다.');
  assert.deepEqual([await count(page, '첫 질문'), await count(page, '가짜 서버의 답입니다.')], [1, 1]);
  assert.ok((await ai.textContent())!.includes('Haiku 5.5'));

  await say(page, '둘째 질문');
  await page.getByRole('button', {name: '중지'}).click();
  await sees(page, '사용자가 중지했어요');
  await say(page, '셋째 질문');
  await page.locator('.chat .msg', {hasText: '가짜 서버의 답입니다.'}).nth(1).waitFor();
  assert.deepEqual([await count(page, '첫 질문'), await count(page, '둘째 질문'), await count(page, '셋째 질문')], [1, 1, 1]);
  assert.equal(await page.locator('.side .item').count(), 1);

  const menu = page.getByRole('button', {name: '첫 질문 메뉴'});
  await menu.click();
  await page.getByRole('button', {name: '이름 바꾸기'}).click();
  await page.getByLabel('대화 이름').fill('배포 상담');
  await page.getByLabel('대화 이름').press('Enter');
  await page.locator('.side .item', {hasText: '배포 상담'}).waitFor();

  await page.getByRole('button', {name: '+ 새 대화'}).click();
  await sees(page, '무엇을 도와드릴까요?');
  await page.locator('.side .item button.grow', {hasText: '배포 상담'}).click();
  await sees(page, '셋째 질문');

  await page.getByRole('button', {name: '배포 상담 메뉴'}).click();
  await page.getByRole('button', {name: '삭제'}).click();
  await shot(page, '03-chat-delete-ko-dark');
  const widths = await page.getByRole('dialog').getByRole('button').evaluateAll(buttons => buttons.map(b => b.getBoundingClientRect().width));
  assert.ok(widths.every(width => width < 200), `dialog buttons keep their own size: ${widths}`);
  await page.getByRole('dialog').getByRole('button', {name: '취소'}).click();
  assert.equal(await page.locator('.side .item').count(), 1);
  await page.getByRole('button', {name: '배포 상담 메뉴'}).click();
  await page.getByRole('button', {name: '삭제'}).click();
  await page.getByRole('dialog').getByRole('button', {name: '삭제'}).click();
  await sees(page, '아직 대화가 없습니다.');
  await sees(page, '무엇을 도와드릴까요?');
});

test('a reply that streams in several snapshots shows once', {skip}, async t => {
  const {page, start} = await open(t, 'empty', {replyMs: 800, chunks: 4});
  await start();
  // Every text the reply had on screen, to show it really came in parts.
  await page.evaluate(() => {
    const seen = new Set<string>();
    (window as any).seen = seen;
    new MutationObserver(() => {for (const e of document.querySelectorAll('.chat .msg:not(.u)')) seen.add(e.textContent!);})
      .observe(document.body, {subtree: true, childList: true, characterData: true});
  });
  const answer = '가짜 서버의 답입니다.';
  for (const [n, question] of ['첫 질문', '둘째 질문'].entries()) {
    await say(page, question);
    await page.locator('.chat .msg:not(.u)').getByText(answer, {exact: true}).nth(n).waitFor();
    await page.getByRole('button', {name: '보내기'}).waitFor();
  }
  assert.deepEqual(await page.locator('.chat .msg').allTextContents(), ['첫 질문', answer, '둘째 질문', answer]);
  assert.ok(await page.evaluate(() => (window as any).seen.size) >= 3);
});

test('a failed send keeps the text, and typed text survives another screen', {skip}, async t => {
  const {page, start} = await open(t, 'working', {lang: 'en', theme: 'light'});
  await start();
  await page.route('**/api/workplace/desk-chat/send', route => route.fulfill({status: 400, json: {error: '보낼 수 없는 내용이에요.'}}));
  await say(page, 'keep me');
  await sees(page, '보낼 수 없는 내용이에요.');
  assert.equal(await page.locator('textarea').inputValue(), 'keep me');
  await shot(page, '04-chat-failed-en-light');
  await page.getByRole('button', {name: 'Settings', exact: true}).click();
  await page.getByRole('heading', {name: 'Settings'}).waitFor();
  await page.goBack();
  assert.equal(await page.locator('textarea').inputValue(), 'keep me');
  await page.unroute('**/api/workplace/desk-chat/send');
  await page.locator('textarea').press('Enter');
  await sees(page, '가짜 서버의 답입니다.');
  assert.equal(await count(page, 'keep me'), 1);
  assert.equal(await page.locator('textarea').inputValue(), '');
});

test('AI text stays text; code, tools, rotation and questions show and are answered', {skip}, async t => {
  const {page, start} = await open(t, 'working');
  const answers: unknown[] = [];
  await page.route('**/api/workplace/approval', route => {answers.push(route.request().postDataJSON()); return route.fulfill({json: {notice: 'ok'}});});
  // The fake never sends these, so they are added to its snapshots on the way.
  await page.routeWebSocket(/\/api\/workplace\/events$/, socket => {
    const server = socket.connectToServer();
    server.onMessage(data => {
      const message = JSON.parse(String(data));
      const desk = message.snapshot.desks.find((d: any) => d.chat?.items.some((i: any) => i.role === 'assistant'));
      if (desk) {
        desk.chat.items.push({role: 'tool', name: 'Read', summary: ''}, {role: 'rotation', number: 2, completed: '로그인 화면'},
          {role: 'system-note', text: '모델 변경 대기 중이에요.'},
          {role: 'assistant', text: '<img src=x onerror=alert(1)>\n```ts\nconst answer = 1;\n```'});
        message.snapshot.approvals = [{id: 'a1', terminalId: desk.terminalId, responseToken: 'r', tool: 'AskUserQuestion', createdAt: 0,
          content: '{}', questions: [{question: '어느 쪽으로 할까요?', options: [{label: '이메일', description: '간단합니다'}, {label: 'Google'}]}]}];
      }
      // Late on purpose: under load the first snapshot arrives after the screen is already drawn. Same delay for all, so the order holds.
      setTimeout(() => socket.send(JSON.stringify(message)), 1500);
    });
  });
  await start();
  await say(page, '물어봐 줘');
  await sees(page, '어느 쪽으로 할까요?');
  await sees(page, '<img src=x onerror=alert(1)>');
  assert.equal(await page.locator('.chat img').count(), 0);
  assert.equal(await page.locator('.chat pre code').textContent(), 'const answer = 1;');
  await sees(page, '새 세션으로 이어받았습니다 (2번째)');
  await sees(page, '도구 사용 1건');
  const send = page.getByRole('button', {name: '답 보내기'});
  assert.ok(await send.isDisabled());
  await page.getByRole('radio', {name: /이메일/}).check();
  await shot(page, '05-chat-question-ko-dark');
  await send.click();
  for (let i = 0; i < 50 && !answers.length; i++) await page.waitForTimeout(20);
  assert.deepEqual(answers, [{id: 'a1', terminalId: (answers[0] as any).terminalId, responseToken: 'r', decision: 'allow',
    answers: {'어느 쪽으로 할까요?': '이메일'}}]);
});

test('settings in both languages: look, accounts, sign-in and limits', {skip}, async t => {
  const {page, start} = await open(t, 'empty', {hash: '#settings'});
  await start();
  await page.getByRole('heading', {name: '설정'}).waitFor();
  const codex = page.locator('[data-ai=codex]');
  await codex.getByText('로그인 안 됨').waitFor();
  await page.locator('[data-ai=antigravity]').getByText('설치되지 않음').waitFor();
  await shot(page, '06-settings-ko-dark');
  await codex.getByRole('button', {name: '로그인'}).click();
  await codex.getByText('로그인됨').waitFor();
  await codex.getByRole('button', {name: '로그아웃'}).click();
  await page.getByRole('dialog').getByRole('button', {name: '로그아웃'}).click();
  await codex.getByText('로그인 안 됨').waitFor();

  await page.getByLabel('언어').selectOption('en');
  await page.getByRole('heading', {name: 'Settings'}).waitFor();
  await page.getByLabel('Appearance').selectOption('light');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
  await shot(page, '07-settings-en-light');
  await page.reload();
  await page.getByRole('heading', {name: 'Settings'}).waitFor();
  assert.deepEqual(await page.evaluate(() => [document.documentElement.lang, document.documentElement.dataset.theme]), ['en', 'light']);
  await page.getByLabel('Appearance').selectOption('system');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), undefined);
});

test('usage limits and the Antigravity sign-in terminal', {skip}, async t => {
  const {page, start} = await open(t, 'working', {hash: '#settings'});
  let signedIn = false;
  await page.route('**/api/workplace/auth/status', route => {
    if (route.request().postDataJSON().provider !== 'antigravity' || signedIn) return route.continue();
    signedIn = true;
    return route.fulfill({json: {ok: true, provider: 'antigravity', status: 'loggedOut'}});
  });
  await start();
  await page.getByRole('button', {name: '보기'}).first().click();
  await sees(page, /5시간 82% 남음/);
  await shot(page, '08-settings-limits-ko-dark');
  const agy = page.locator('[data-ai=antigravity]');
  await agy.getByRole('button', {name: '로그인'}).click();
  await sees(page, '가짜 로그인입니다. Enter를 누르세요.');
  await shot(page, '09-sign-in-terminal-ko-dark');
  await page.getByRole('dialog').getByRole('button', {name: 'Enter'}).click();
  await sees(page, '로그인 창이 끝났습니다.');
  await page.getByRole('dialog').getByRole('button', {name: '닫기'}).click();
  await agy.getByText('로그인됨').waitFor();
  await agy.getByRole('button', {name: '로그아웃'}).click();
  await page.getByRole('dialog').getByRole('button', {name: '로그아웃'}).click();
  await sees(page, '터미널에서 Antigravity CLI를 실행해 직접 로그아웃해 주세요.');
});

test('the Work list: new project, pin, rename, works, reload and back, at 780px', {skip}, async t => {
  const {page, start} = await open(t, 'working', {width: 780, theme: 'light'});
  await start();
  await page.getByRole('button', {name: 'Work'}).click();
  await page.locator('.side .item', {hasText: '쇼핑몰'}).waitFor();
  await page.getByRole('button', {name: '+ 새 프로젝트'}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('이름').fill('포트폴리오');
  await dialog.getByLabel('폴더', {exact: true}).fill('relative');
  await dialog.getByRole('button', {name: '만들기'}).click();
  await dialog.getByRole('alert').waitFor();
  assert.equal(await dialog.getByLabel('이름').inputValue(), '포트폴리오');
  await shot(page, '10-new-project-ko-light-780');
  await dialog.getByLabel('폴더', {exact: true}).fill('C:/fake/portfolio');
  await dialog.getByRole('button', {name: '만들기'}).click();
  await page.waitForURL(/#project\//);
  await page.locator('[data-screen=project] h1', {hasText: '포트폴리오'}).waitFor();

  await page.getByRole('button', {name: '포트폴리오 메뉴'}).click();
  await page.getByRole('button', {name: '고정', exact: true}).click();
  await page.waitForFunction(() => document.querySelectorAll('.side .group').length === 1);
  await page.getByRole('button', {name: '포트폴리오 메뉴'}).click();
  await page.getByRole('button', {name: '이름 바꾸기'}).click();
  await page.locator('.side form input').fill('작품 모음');
  await page.locator('.side form input').press('Enter');
  await page.locator('.side .item', {hasText: '작품 모음'}).waitFor();

  await page.locator('.side .item button.grow', {hasText: '쇼핑몰'}).click();
  await page.locator('.side .nest', {hasText: 'run 목표'}).waitFor();
  const project = page.url();
  await page.locator('.side .nest', {hasText: 'run 목표'}).click();
  await page.waitForURL(/#run\//);
  await page.reload();
  await page.locator('[data-screen=run][data-goal="goal:g-run"]').waitFor({state: 'attached'});
  await page.locator('.side .nest.cur', {hasText: 'run 목표'}).waitFor();
  await shot(page, '11-work-list-ko-light-780');
  await page.goBack();
  assert.equal(page.url(), project);
  assert.ok(await fits(page));
  await page.locator('.tabs button', {hasText: 'Chat'}).click();
  await sees(page, '무엇을 도와드릴까요?');
  assert.ok(await fits(page));
  await shot(page, '12-chat-ko-light-780');
  await page.getByRole('button', {name: '설정', exact: true}).click();
  await page.getByRole('heading', {name: '설정'}).waitFor();
  assert.ok(await fits(page));
});

test('English at 780px: chat, Work and settings fit', {skip}, async t => {
  const {page, start} = await open(t, 'working', {lang: 'en', width: 780});
  await start();
  await page.locator('.side .item', {hasText: '배포 순서를 알려 줘'}).locator('button.grow').click();
  await sees(page, '검사, 커밋, 배포 순서입니다.');
  assert.ok(await fits(page));
  await shot(page, '13-chat-history-en-dark-780');
  await page.getByRole('button', {name: 'Work'}).click();
  await sees(page, 'Recent projects');
  assert.ok(await fits(page));
  await page.locator('.side .item button.grow', {hasText: '쇼핑몰'}).click();
  await page.locator('.side .nest').first().waitFor();
  assert.ok(await fits(page));
  await shot(page, '14-work-en-dark-780');
  await page.getByRole('button', {name: 'Settings', exact: true}).click();
  await page.getByRole('button', {name: 'View'}).first().click();
  await sees(page, /5-hour 82% left/);
  assert.ok(await fits(page));
  await shot(page, '15-settings-en-dark-780');
});

test('the keyboard reaches the frame and the chat input', {skip}, async t => {
  const {page, start} = await open(t, 'working', {lang: 'en'});
  await start();
  await sees(page, 'What can I help with?');
  await page.locator('.side .item').first().waitFor();
  const seen: string[] = [];
  // The three usage rows above Settings are three more stops.
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press('Tab');
    seen.push(await page.evaluate(() => {
      const e = document.activeElement as HTMLElement;
      if (e === document.body) return '';
      // The message box shows its focus on the frame around it.
      if (getComputedStyle(e.closest('textarea') ? e.closest('.comp')! : e).outlineStyle === 'none') return 'no outline: ' + e.outerHTML.slice(0, 80);
      return e.getAttribute('aria-label') ?? e.textContent ?? '';
    }));
  }
  assert.deepEqual(seen.filter(x => x.startsWith('no outline')), []);
  for (const name of ['Chat', 'Work', '+ New chat', 'Settings', 'Message', 'AI settings']) assert.ok(seen.includes(name), `${name}: ${seen.join(' | ')}`);
});
