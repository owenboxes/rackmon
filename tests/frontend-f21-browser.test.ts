// F21 layout and interaction checks for Chat, Work (run) and Settings in installed Edge.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so F21 screens are not tested in a browser';
let browser: Browser, dist: string;

before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-f21-'));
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
  {lang = 'ko', theme = 'dark' as 'dark' | 'light', width = 1280, height = 850, touch = false, hash = ''} = {},
) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs: 40});
  t.after(() => fake.close());
  const context = await browser.newContext({
    viewport: {width, height},
    hasTouch: touch,
    isMobile: touch,
    colorScheme: theme,
    locale: lang === 'ko' ? 'ko-KR' : 'en-US',
  });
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
  return {fake, page, go: (next = hash) => page.goto(fake.url + '/' + next)};
}

/** Simulates F20 closing or opening the left list on desktop. */
async function setListClosed(page: Page, closed: boolean) {
  await page.evaluate(isClosed => {
    const aw = document.querySelector<HTMLElement>('.aw')!;
    const side = document.querySelector<HTMLElement>('.side')!;
    if (isClosed) {
      aw.dataset.list = 'closed';
      aw.style.gridTemplateColumns = 'minmax(0, 1fr)';
      side.hidden = true;
    } else {
      delete aw.dataset.list;
      aw.style.gridTemplateColumns = '';
      side.hidden = false;
    }
  }, closed);
}

const fits = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll('.aw, .main, .side:not([hidden])')].every(e => e.scrollWidth <= e.clientWidth + 1));

const runHash = (goal: string) => `#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-' + goal)}`;

test('chat: empty stays centred; talking fills height with bottom input and widens full-width when list closed', {skip}, async t => {
  const {page, go} = await open(t, 'working', {width: 1720, height: 1000, theme: 'dark'});
  await go();
  await page.getByText('무엇을 도와드릴까요?').waitFor();
  // The widths below are those of the screen with the command panel folded.
  await page.getByRole('button', {name: '명령어', exact: true}).click();

  // Empty chat: centred column with list open AND with list closed.
  const emptyOpen = await page.locator('.comp').boundingBox();
  const mainOpen = await page.locator('.main').boundingBox();
  assert.ok(emptyOpen && mainOpen);
  assert.ok(emptyOpen.width <= 760, `empty chat keeps centred width: ${emptyOpen.width}`);
  const centerOpen = emptyOpen.x + emptyOpen.width / 2;
  assert.ok(Math.abs(centerOpen - (mainOpen.x + mainOpen.width / 2)) < 20, 'empty chat horizontally centred');
  assert.ok(emptyOpen.y > 200 && emptyOpen.y < mainOpen.height - 200, `empty chat vertically centred: y=${emptyOpen.y}`);

  await setListClosed(page, true);
  const emptyClosed = await page.locator('.comp').boundingBox();
  assert.ok(emptyClosed);
  assert.ok(emptyClosed.width <= 760, `empty chat stays centred even when list closed: ${emptyClosed.width}`);
  assert.ok(Math.abs(emptyClosed.x + emptyClosed.width / 2 - 1720 / 2) < 20, 'empty chat centred in full window');

  // Open a conversation (talking): with list open -> centred column, fills height, input at bottom.
  await setListClosed(page, false);
  await page.locator('.side .item', {hasText: '배포 순서를 알려 줘'}).locator('button.grow').click();
  await page.getByText('검사, 커밋, 배포 순서입니다.').waitFor();

  const talkOpen = await page.evaluate(() => {
    const main = document.querySelector('.main')!.getBoundingClientRect();
    const chat = document.querySelector('.chat.talking')!.getBoundingClientRect();
    const comp = document.querySelector('.comp')!.getBoundingClientRect();
    return {main, chat, comp};
  });
  assert.ok(talkOpen.chat.width <= 780, `talking chat with list open uses centred column: ${talkOpen.chat.width}`);
  assert.ok(talkOpen.comp.bottom >= talkOpen.main.bottom - 48, `input stays at bottom: comp.bottom=${talkOpen.comp.bottom}, main.bottom=${talkOpen.main.bottom}`);
  assert.ok(await fits(page));

  // With data-list="closed": conversation and input use full width (~32px side padding, no max-width).
  await setListClosed(page, true);
  const talkClosed = await page.evaluate(() => {
    const chat = document.querySelector('.chat.talking')!.getBoundingClientRect();
    const comp = document.querySelector('.comp')!.getBoundingClientRect();
    const msg = document.querySelector('.chat.talking .msg:not(.u)')!.getBoundingClientRect();
    return {chat, comp, msg, vw: window.innerWidth};
  });
  assert.ok(talkClosed.comp.width >= talkClosed.vw - 80, `composer fills full width when list closed: ${talkClosed.comp.width} in ${talkClosed.vw}`);
  assert.ok(talkClosed.comp.left >= 24 && talkClosed.comp.left <= 44, `side padding ~32px: left=${talkClosed.comp.left}`);
  assert.ok(talkClosed.msg.width >= talkClosed.vw - 80, `assistant message fills full width without max-width cap: ${talkClosed.msg.width}`);
  assert.ok(await fits(page));
});

test('run: panel appears only when picked, closes, expands to full main area, keeps session/scroll/typed text', {skip}, async t => {
  const {page, go} = await open(t, 'working', {width: 1280, height: 850, theme: 'dark'});
  await go(runHash('run'));
  await page.getByRole('group', {name: 'web', exact: true}).waitFor();

  // No session picked -> no .rn-panel, graph spans full width of .rn-cols.
  assert.equal(await page.locator('.rn-panel').count(), 0, 'panel absent before picking a session');
  const fullGraph = await page.evaluate(() => ({
    cols: document.querySelector('.rn-cols')!.getBoundingClientRect().width,
    graph: document.querySelector('.rn-graph')!.getBoundingClientRect().width,
  }));
  assert.ok(Math.abs(fullGraph.cols - fullGraph.graph) <= 2, `graph uses full width: ${JSON.stringify(fullGraph)}`);

  // With list closed, graph widens further.
  await setListClosed(page, true);
  const wideGraph = await page.locator('.rn-graph').evaluate(e => e.getBoundingClientRect().width);
  assert.ok(wideGraph > fullGraph.graph + 180, `graph widens with list closed: ${wideGraph} vs ${fullGraph.graph}`);
  await setListClosed(page, false);

  // Pick a session -> panel appears on right with close and expand buttons.
  const builder = page.getByRole('group', {name: 'api 작업', exact: true}).getByRole('button', {name: /web-1/});
  await builder.click();
  const panel = page.locator('.rn-panel');
  await panel.getByRole('heading', {name: 'web-1'}).waitFor();
  const closeBtn = panel.getByRole('button', {name: '세션 창 닫기'});
  const expandBtn = panel.getByRole('button', {name: '전체 화면으로 보기'});
  await closeBtn.waitFor();
  await expandBtn.waitFor();

  const splitWidths = await page.evaluate(() => ({
    graph: document.querySelector('.rn-detail')!.getBoundingClientRect().width,
    panel: document.querySelector('.rn-panel')!.getBoundingClientRect().width,
  }));
  assert.ok(splitWidths.panel >= 300 && splitWidths.panel <= 420, `side panel width: ${splitWidths.panel}`);
  assert.ok(splitWidths.graph < fullGraph.graph - 250, 'graph shares space with side panel');

  // Type text and scroll .main so we can verify both survive expand -> back.
  const input = panel.getByRole('combobox', {name: '지시'});
  await input.fill('초안 메시지입니다');
  await page.setViewportSize({width: 1280, height: 560});
  await page.locator('.main').evaluate(e => {e.scrollTop = 140;});
  const savedScroll = await page.locator('.main').evaluate(e => e.scrollTop);
  assert.ok(savedScroll > 40, `main scrolled: ${savedScroll}`);

  // Expand -> session fills whole main area, graph hidden, clear way back visible, typed text kept.
  await expandBtn.click();
  const backBtn = panel.getByRole('button', {name: '흐름으로 돌아가기'});
  await backBtn.waitFor();
  assert.equal(await page.locator('.rn-graph').isVisible(), false, 'graph hidden while expanded');
  assert.equal(await input.inputValue(), '초안 메시지입니다', 'typed text kept on expand');
  const expandedBox = await page.evaluate(() => ({
    main: document.querySelector('.main')!.getBoundingClientRect().width,
    panel: document.querySelector('.rn-panel')!.getBoundingClientRect().width,
  }));
  assert.ok(expandedBox.panel >= expandedBox.main - 80, `expanded panel fills main area: ${JSON.stringify(expandedBox)}`);

  // Closing the left list widens expanded panel too.
  await setListClosed(page, true);
  const expandedWide = await panel.evaluate(e => e.getBoundingClientRect().width);
  assert.ok(expandedWide > expandedBox.panel + 180, `expanded panel widens with list closed: ${expandedWide} vs ${expandedBox.panel}`);
  await setListClosed(page, false);

  // Edit text while expanded, then press Escape -> returns to graph, keeps picked session, scroll, and edited text.
  await input.fill('확대 중 수정한 메시지');
  await page.keyboard.press('Escape');
  await backBtn.waitFor({state: 'detached'});
  assert.equal(await page.locator('.rn-graph').isVisible(), true, 'graph visible after Escape');
  assert.equal(await panel.getByRole('heading', {name: 'web-1'}).isVisible(), true, 'picked session kept after Escape');
  assert.equal(await builder.getAttribute('aria-pressed'), 'true');
  assert.equal(await input.inputValue(), '확대 중 수정한 메시지', 'typed text kept on shrink');
  const restoredScroll = await page.locator('.main').evaluate(e => e.scrollTop);
  assert.ok(Math.abs(restoredScroll - savedScroll) <= 2, `scroll position restored: ${restoredScroll} vs ${savedScroll}`);

  // Expand again and return via Back button -> same preservation.
  await expandBtn.click();
  await backBtn.waitFor();
  await backBtn.click();
  await backBtn.waitFor({state: 'detached'});
  assert.equal(await input.inputValue(), '확대 중 수정한 메시지');
  assert.equal(await builder.getAttribute('aria-pressed'), 'true');

  // Close panel -> panel gone, graph full width again; re-picking restores typed text.
  await closeBtn.click();
  assert.equal(await page.locator('.rn-panel').count(), 0, 'panel removed after close');
  assert.equal(await builder.getAttribute('aria-pressed'), 'false');
  await builder.click();
  await panel.getByRole('heading', {name: 'web-1'}).waitFor();
  assert.equal(await input.inputValue(), '확대 중 수정한 메시지', 'typed text survives closing and reopening panel');
  assert.ok(await fits(page));
});

test('settings: grouped surfaces without row bottom borders, readable column in both themes and phone', {skip}, async t => {
  const {page, go} = await open(t, 'working', {width: 1720, height: 1000, theme: 'light', hash: '#settings'});
  await go();
  await page.getByRole('heading', {name: '설정'}).waitFor();
  // No .list divider class on settings groups; column stays comfortably readable.
  assert.equal(await page.locator('[data-screen=settings] .list').count(), 0, 'settings uses surface groups, not row divider lines');
  const box = await page.locator('[data-screen=settings]').boundingBox();
  assert.ok(box && box.width <= 720, `settings keeps readable column: ${box?.width}`);
  assert.ok(await fits(page));

  // Phone layout keeps clean fit and touch targets.
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await fits(page));
});

test('smallest desktop window: picking an agent brings the panel input into view', {skip}, async t => {
  const {page, go} = await open(t, 'working', {width: 720, height: 540});
  // The desktop keeps its desktop layout at this size; only the bridge tells the page so.
  await page.addInitScript({content: 'window.agentWorldDesktop={pickFolder:async()=>null,setTheme:async()=>{}}'});
  await go(runHash('run'));
  await page.locator('.rn-node').nth(1).click();
  const input = page.locator('.rn-panel textarea'), send = page.locator('.rn-panel').getByRole('button', {name: '보내기'});
  await input.waitFor();
  for (const [name, part] of [['input', input], ['send', send]] as const) {
    await page.waitForFunction(node => {const r = node!.getBoundingClientRect(); return r.top >= 40 && r.bottom <= innerHeight;},
      await part.elementHandle(), {timeout: 3000}).catch(() => assert.fail(`the panel ${name} is off screen`));
  }
});
