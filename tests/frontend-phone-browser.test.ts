// Phone layouts in installed Edge (touch on, 360x740, 390x844, 844x390). AW_SHOTS=<folder> saves screenshots.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import type {GoalView} from '../shared/app-api.js';
import {buildUi} from '../frontend/build.js';
import {FAKE_PROJECT, startFakeApi, type Scenario} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so phone screens are not tested in a browser';
let browser: Browser, dist: string;

before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-phone-'));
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
  {
    lang = 'ko',
    theme = 'dark' as 'dark' | 'light',
    width = 390,
    height = 844,
    touch = true,
    hash = '',
  } = {},
) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs: 50});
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

async function shot(page: Page, name: string) {
  const folder = process.env.AW_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.screenshot({path: join(folder, name + '.png')});
}

const fitsNoSideScroll = (page: Page) => page.evaluate(() => {
  const doc = document.documentElement;
  if (doc.scrollWidth > doc.clientWidth + 1) return `document ${doc.scrollWidth} > ${doc.clientWidth}`;
  for (const sel of ['.aw', '.main', '.side:not([hidden])', '[data-screen]']) {
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') continue;
      if (el.scrollWidth > el.clientWidth + 1) return `${sel} ${el.scrollWidth} > ${el.clientWidth}`;
    }
  }
  return '';
});

const checkTouchAndInputs = (page: Page) => page.evaluate(() => {
  const bad: string[] = [];
  for (const el of document.querySelectorAll<HTMLElement>('button, summary, label.sw, label.choice')) {
    // Customizable select's inner face is inert; the select itself is measured below.
    if (el.closest('select')) continue;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    if (r.height < 43.5 || r.width < 43.5) {
      bad.push(`target<44: ${el.tagName}.${el.className} "${el.textContent?.trim().slice(0, 20)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
  }
  for (const el of document.querySelectorAll<HTMLElement>('input:not([type=checkbox],[type=radio]), select, textarea')) {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const fs = parseFloat(st.fontSize);
    if (fs < 16) bad.push(`font<16: ${el.tagName} ${el.getAttribute('aria-label') ?? ''} ${fs}px`);
    if (r.height < 43.5) bad.push(`input<44: ${el.tagName} ${el.getAttribute('aria-label') ?? ''} ${Math.round(r.height)}px`);
  }
  return bad;
});

const projectHash = `#project/${FAKE_PROJECT}`;
const buildHash = `#build/${FAKE_PROJECT}`;
const runHash = (goal: string) => `#run/${FAKE_PROJECT}/${encodeURIComponent('goal:g-' + goal)}`;

test('drawer: opens by button, closes by choosing, Escape and backdrop; focus goes in and comes back', {skip}, async t => {
  const {page, go} = await open(t, 'working', {width: 360, height: 740, lang: 'ko', theme: 'dark'});
  await go();
  await page.getByText('무엇을 도와드릴까요?').waitFor();

  // Left list starts closed; menu button is visible and touch-sized.
  assert.equal(await page.locator('nav.side').isVisible(), false);
  const menuBtn = page.getByRole('button', {name: '목록 열기'});
  await menuBtn.waitFor();
  assert.equal(await fitsNoSideScroll(page), '');
  assert.deepEqual(await checkTouchAndInputs(page), []);

  // Open drawer -> focus moves inside nav.side.
  await menuBtn.tap();
  await page.locator('nav.side').waitFor({state: 'visible'});
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('nav.side')), true, 'focus enters drawer');
  assert.deepEqual(await checkTouchAndInputs(page), []);
  await shot(page, '01-drawer-chat-360-ko-dark');

  // Escape while row menu is open closes row menu first, second Escape closes drawer and returns focus.
  await page.getByRole('button', {name: /배포 순서를 알려 줘 메뉴/}).click();
  await page.getByRole('button', {name: '이름 바꾸기'}).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('nav.side').isVisible(), true, 'first Escape closes only row menu');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('nav.side').isVisible(), false, 'second Escape closes drawer');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '목록 열기');

  // Reopen and close by tapping outside backdrop -> focus comes back.
  await menuBtn.tap();
  await page.locator('nav.side').waitFor({state: 'visible'});
  const box = await page.locator('.aw-backdrop').boundingBox();
  assert.ok(box && box.width > 300);
  await page.touchscreen.tap(box.x + box.width - 10, box.y + box.height / 2);
  assert.equal(await page.locator('nav.side').isVisible(), false, 'tapping outside closes drawer');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '목록 열기');

  // Reopen, switch to Work tab (drawer stays open so user can pick), choose project -> drawer closes, focus returns.
  await menuBtn.tap();
  await page.locator('nav.side').waitFor({state: 'visible'});
  await page.locator('.tabs button', {hasText: 'Work'}).tap();
  await page.locator('.side .item', {hasText: '쇼핑몰'}).waitFor();
  assert.equal(await page.locator('nav.side').isVisible(), true, 'tab switch keeps drawer open to pick');
  await shot(page, '02-drawer-work-360-ko-dark');
  await page.locator('.side .item button.grow', {hasText: '쇼핑몰'}).tap();
  await page.waitForURL(/#project\//);
  assert.equal(await page.locator('nav.side').isVisible(), false, 'choosing project closes drawer');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '목록 열기');
});

test('chat on phone: composer reachable above keyboard, long code scrolls in box, no sideways scroll', {skip}, async t => {
  const {page, go} = await open(t, 'working', {width: 390, height: 844, lang: 'en', theme: 'light'});
  await page.routeWebSocket(/\/api\/workplace\/events$/, socket => {
    const server = socket.connectToServer();
    server.onMessage(data => {
      const message = JSON.parse(String(data));
      const desk = message.snapshot.desks.find((d: any) => d.chat?.items.some((i: any) => i.role === 'assistant'));
      if (desk) {
        desk.chat.items.push({
          role: 'assistant',
          text: 'Here is a long line:\n```ts\nconst veryLongIdentifier = "' + 'abcdefghij'.repeat(25) + '";\n```',
        });
      }
      socket.send(JSON.stringify(message));
    });
  });
  await go();
  await page.getByText('What can I help with?').waitFor();
  assert.equal(await fitsNoSideScroll(page), '');
  assert.deepEqual(await checkTouchAndInputs(page), []);
  await shot(page, '03-chat-new-390-en-light');

  await page.locator('textarea').fill('Show me long code');
  await page.getByRole('button', {name: 'Send'}).tap();
  await page.locator('.chat pre code').waitFor();
  assert.equal(await fitsNoSideScroll(page), '');
  const codeScroll = await page.locator('.chat pre').evaluate(e => ({sw: e.scrollWidth, cw: e.clientWidth}));
  assert.ok(codeScroll.sw > codeScroll.cw + 20, `long code scrolls inside its pre box: ${JSON.stringify(codeScroll)}`);
  await shot(page, '04-chat-code-390-en-light');

  // Simulate on-screen keyboard shrinking dvh to 420px: composer stays visible inside viewport.
  await page.setViewportSize({width: 390, height: 420});
  const compRect = await page.locator('.comp').boundingBox();
  assert.ok(compRect && compRect.y >= 0 && compRect.y + compRect.height <= 421, `composer stays reachable above keyboard: ${JSON.stringify(compRect)}`);
  assert.equal(await fitsNoSideScroll(page), '');

  // Landscape phone 844x390: still phone layout, composer reachable, no sideways scroll.
  await page.setViewportSize({width: 844, height: 390});
  await page.getByRole('button', {name: 'Open menu'}).waitFor();
  const landComp = await page.locator('.comp').boundingBox();
  assert.ok(landComp && landComp.y >= 0 && landComp.y + landComp.height <= 391, `landscape composer reachable: ${JSON.stringify(landComp)}`);
  assert.equal(await fitsNoSideScroll(page), '');
  assert.deepEqual(await checkTouchAndInputs(page), []);
  await shot(page, '05-chat-landscape-844x390-en-light');
});

test('project on phone: composer then decisions, settings below works, buttons reachable, all scenarios fit', {skip}, async t => {
  // F22: needs-user at 360x740 light Korean: decisions follow the composer, settings follow works.
  {
    const {page, go} = await open(t, 'needs-user', {width: 360, height: 740, lang: 'ko', theme: 'light'});
    await go(projectHash);
    await page.locator('[data-screen=project]').waitFor();
    await page.getByRole('heading', {name: '확인이 필요해요'}).waitFor();

    const pos = await page.evaluate(() => {
      const decisions = document.querySelector('[data-screen=project] section.sect')!.getBoundingClientRect();
      const composer = document.querySelector('[data-screen=project] .prj-comp')!.getBoundingClientRect();
      const works = document.querySelector('[data-screen=project] .prj-cols > div > div.sect')!.getBoundingClientRect();
      const settings = document.querySelector('[data-screen=project] aside')!.getBoundingClientRect();
      return {decisions, composer, works, settings};
    });
    assert.ok(pos.composer.bottom <= pos.decisions.top + 2, `composer before decisions: ${pos.composer.bottom} <= ${pos.decisions.top}`);
    assert.ok(pos.decisions.bottom <= pos.works.top + 2, `decisions before works: ${pos.decisions.bottom} <= ${pos.works.top}`);
    assert.ok(pos.settings.top >= pos.works.bottom - 2, `settings below works: ${pos.settings.top} >= ${pos.works.bottom}`);
    assert.equal(await fitsNoSideScroll(page), '');
    assert.deepEqual(await checkTouchAndInputs(page), []);
    await shot(page, '06-project-decisions-360-ko-light');

    // View diff in approval card: diff scrolls inside its box, page never scrolls sideways.
    const aCard = page.locator('[data-decision=approval]');
    await aCard.getByRole('button', {name: '바뀐 파일 보기'}).tap();
    await aCard.locator('.prj-diff').waitFor();
    assert.equal(await fitsNoSideScroll(page), '');
    await shot(page, '07-project-diff-360-ko-light');
  }

  // large + long name + XSS in English dark at 390x844 and landscape 844x390.
  {
    const {page, go} = await open(t, 'large', {width: 390, height: 844, lang: 'en', theme: 'dark'});
    await page.route('**/api/projects', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      const data = await res.json();
      data.projects[0].name = '<img src=x onerror=alert(1)> ' + 'VeryLongProjectNameWithoutSpaces'.repeat(2);
      return route.fulfill({response: res, json: data});
    });
    await go(projectHash);
    await page.locator('[data-screen=project]').waitFor();
    assert.equal(await page.locator('[data-screen=project] img').count(), 0);
    assert.equal(await fitsNoSideScroll(page), '');
    assert.deepEqual(await checkTouchAndInputs(page), []);
    await shot(page, '08-project-large-390-en-dark');

    await page.setViewportSize({width: 844, height: 390});
    assert.equal(await fitsNoSideScroll(page), '');
    await shot(page, '09-project-landscape-844x390-en-dark');
  }

  // failed & limit-paused & empty scenarios fit cleanly at 360x740.
  for (const [scenario, lang, theme, shotName] of [
    ['failed', 'en', 'light', '18-project-failed-360-en-light'],
    ['limit-paused', 'ko', 'dark', '19-project-limit-360-ko-dark'],
    ['empty', 'ko', 'dark', '20-chat-empty-360-ko-dark'],
  ] as const) {
    const {page, go} = await open(t, scenario, {width: 360, height: 740, lang, theme});
    await go(scenario === 'empty' ? '' : projectHash);
    if (scenario === 'empty') await page.getByText('무엇을 도와드릴까요?').waitFor();
    else await page.locator('[data-screen=project]').waitFor();
    assert.equal(await fitsNoSideScroll(page), '', scenario);
    assert.deepEqual(await checkTouchAndInputs(page), [], scenario);
    await shot(page, shotName);
  }
});

test('team screen on phone: settings above, the flow runs down, no sideways scroll, 16px inputs', {skip}, async t => {
  const {page, go} = await open(t, 'working', {width: 360, height: 740, lang: 'ko', theme: 'dark'});
  await go(buildHash);
  await page.locator('.fl-map').waitFor();
  const map = page.locator('.fl-map');
  const inOrder = async () => {
    const [settings, flow, goal, coordinator, team, merge] = await page.evaluate(() =>
      ['.tb-top', '.tb-flow', '.fl-box.goal', '.fl-box.coordinator', '.fl-box.card', '.fl-box.merge']
        .map(selector => document.querySelector(selector)!.getBoundingClientRect().toJSON() as {top: number; bottom: number}));
    const at = {settings: settings!.bottom, flow: flow!.top, goal: goal!.top, coordinator: coordinator!.top, team: team!.top, merge: merge!.top};
    assert.ok(at.flow >= at.settings, 'the flow is below the settings');
    assert.ok(at.goal < at.coordinator && at.coordinator < at.team && at.team < at.merge, 'the flow runs down: ' + JSON.stringify(at));
  };
  assert.equal(await map.getAttribute('data-direction'), 'down');
  await inOrder();
  assert.equal(await fitsNoSideScroll(page), '');
  assert.deepEqual(await checkTouchAndInputs(page), []);
  await shot(page, '10-team-360-ko-dark');
  await map.getByRole('button', {name: '코디네이터 설정', exact: true}).tap();
  assert.deepEqual(await checkTouchAndInputs(page), []);
  await page.getByRole('button', {name: '+ 추가', exact: true}).tap();
  assert.deepEqual(await checkTouchAndInputs(page), []);
  await page.locator('.tb-list').getByRole('button', {name: '난이도로 나누기 (추천)'}).tap();
  await map.getByRole('button', {name: '난이도 설정', exact: true}).tap();
  assert.deepEqual(await checkTouchAndInputs(page), []);
  assert.equal(await fitsNoSideScroll(page), '');

  // Landscape 844x390: the same, and the direction chosen on entry stays.
  await page.setViewportSize({width: 844, height: 390});
  assert.equal(await map.getAttribute('data-direction'), 'down');
  assert.equal(await fitsNoSideScroll(page), '');
  assert.deepEqual(await checkTouchAndInputs(page), []);
  await shot(page, '11-team-landscape-844x390-ko-dark');
});

test('work graph on phone: stacked column, picked agent opens over screen with clear way back', {skip}, async t => {
  // working scenario at 390x844 Korean dark
  {
    const {page, go} = await open(t, 'working', {width: 390, height: 844, lang: 'ko', theme: 'dark'});
    await go(runHash('run'));
    await page.getByRole('group', {name: 'web', exact: true}).waitFor();

    const layout = await page.evaluate(() => {
      const scroll = document.querySelector('.tm-scroll')!;
      const top = document.querySelector('.tm-topnode')!.getBoundingClientRect();
      const boxes = [...document.querySelectorAll('.tm-col .tm-box')].map(e => e.getBoundingClientRect());
      return {scrollOverflow: scroll.scrollWidth - scroll.clientWidth, top, boxes};
    });
    assert.ok(layout.scrollOverflow <= 1, `no sideways scroll in work graph: ${layout.scrollOverflow}`);
    assert.ok(layout.boxes[0]!.top >= layout.top.bottom - 1, 'team 1 below coordinator');
    assert.ok(layout.boxes[1]!.top >= layout.boxes[0]!.bottom - 1, 'team 2 below team 1');
    assert.equal(await fitsNoSideScroll(page), '');
    assert.deepEqual(await checkTouchAndInputs(page), []);
    await shot(page, '12-run-graph-390-ko-dark');

    // Tap an agent -> overlay opens over screen with Back button, focus enters overlay.
    const builder = page.getByRole('group', {name: 'api 작업', exact: true}).getByRole('button', {name: /web-1/});
    await builder.tap();
    const backBtn = page.getByRole('button', {name: /그래프로 돌아가기/});
    await backBtn.waitFor();
    const panelPos = await page.locator('.rn-panel').evaluate(e => ({
      position: getComputedStyle(e).position,
      rect: e.getBoundingClientRect(),
    }));
    assert.equal(panelPos.position, 'fixed', 'picked agent panel opens over the screen');
    assert.ok(panelPos.rect.width >= 380, `panel fills screen width: ${panelPos.rect.width}`);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.includes('그래프로 돌아가기')), true);
    assert.equal(await fitsNoSideScroll(page), '');
    assert.deepEqual(await checkTouchAndInputs(page), []);
    await shot(page, '13-run-overlay-390-ko-dark');

    // Close via Back button -> graph returns, focus returns to tapped agent.
    await backBtn.tap();
    await backBtn.waitFor({state: 'detached'});
    assert.equal(await page.locator('.rn-panel').isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.includes('web-1')), true);

    // Tap the same agent again -> overlay opens again; Escape closes it.
    await builder.tap();
    await backBtn.waitFor();
    await page.keyboard.press('Escape');
    await backBtn.waitFor({state: 'detached'});
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.includes('web-1')), true);

    // Top coordinator also opens overlay cleanly.
    await page.locator('.rn-graph .tm-topnode').tap();
    await backBtn.waitFor();
    await page.locator('.rn-panel').getByRole('heading', {name: '최상위 코디네이터'}).waitFor();
    await backBtn.tap();
    await backBtn.waitFor({state: 'detached'});
  }

  // needs-user at 360x740 English light: "See the changes and decide" opens overlay directly with diff.
  {
    const {page, go} = await open(t, 'needs-user', {width: 360, height: 740, lang: 'en', theme: 'light'});
    await go(runHash('approve'));
    await page.getByRole('button', {name: 'See the changes and decide'}).tap();
    const backBtn = page.getByRole('button', {name: /Back to graph/});
    await backBtn.waitFor();
    await page.locator('.rn-panel .rn-diff').waitFor();
    assert.equal(await fitsNoSideScroll(page), '');
    assert.deepEqual(await checkTouchAndInputs(page), []);
    await shot(page, '14-run-approve-overlay-360-en-light');
    await backBtn.tap();
    await backBtn.waitFor({state: 'detached'});
  }

  // large + very long unbroken names at 360x740 and 844x390 landscape.
  {
    const {page, go} = await open(t, 'large', {width: 360, height: 740, lang: 'ko', theme: 'dark'});
    const long = '아주긴이름'.repeat(12) + 'x'.repeat(80);
    await page.route('**/goals/goal%3Ag-a', async route => {
      const goal = await (await route.fetch()).json() as GoalView;
      goal.text = long;
      goal.tasks[0]!.title = long;
      goal.tasks[0]!.agents[0]!.doing = long;
      await route.fulfill({json: goal});
    });
    await go(runHash('a'));
    await page.locator('.rn-task .rn-node').first().waitFor();
    assert.equal(await fitsNoSideScroll(page), '');
    await page.setViewportSize({width: 844, height: 390});
    assert.equal(await fitsNoSideScroll(page), '');
    await page.locator('.rn-task .rn-node').first().tap();
    await page.getByRole('button', {name: /그래프로 돌아가기/}).waitFor();
    assert.equal(await fitsNoSideScroll(page), '');
    await shot(page, '15-run-overlay-landscape-844x390-ko-dark');
  }
});

test('settings on phone and desktop 780px non-regression', {skip}, async t => {
  // Settings on phone portrait 360x740 and landscape 844x390 including sign-in terminal modal.
  {
    const {page, go} = await open(t, 'working', {width: 360, height: 740, lang: 'ko', theme: 'light', hash: '#settings'});
    await page.route('**/api/workplace/auth/status', route => {
      if (route.request().postDataJSON().provider !== 'antigravity') return route.continue();
      return route.fulfill({json: {ok: true, provider: 'antigravity', status: 'loggedOut'}});
    });
    await go();
    await page.getByRole('heading', {name: '설정'}).waitFor();
    await page.getByRole('button', {name: '보기'}).first().tap();
    assert.equal(await fitsNoSideScroll(page), '');
    assert.deepEqual(await checkTouchAndInputs(page), []);
    await shot(page, '16-settings-360-ko-light');

    await page.setViewportSize({width: 844, height: 390});
    await page.locator('[data-ai=antigravity]').getByRole('button', {name: '로그인'}).tap();
    const dlg = page.getByRole('dialog');
    await dlg.waitFor();
    const box = await dlg.boundingBox();
    assert.ok(box && box.height <= 390, `sign-in dialog fits 390px landscape height: ${JSON.stringify(box)}`);
    assert.equal(await fitsNoSideScroll(page), '');
    await shot(page, '17-settings-modal-844x390-ko-light');
  }

  // Desktop 780x800 (no touch): side stays permanent, no phone bar; across is kept when picked and scrolls inside the map.
  {
    const {page, go} = await open(t, 'working', {width: 780, height: 800, touch: false, lang: 'en', theme: 'dark'});
    await go(buildHash);
    await page.locator('.fl-map').waitFor();
    assert.equal(await page.locator('.aw-bar').count(), 0, 'no phone bar at 780px');
    assert.equal(await page.locator('nav.side').isVisible(), true, 'left list stays visible at 780px');
    await page.getByRole('button', {name: 'Across', exact: true}).click();
    assert.equal(await page.locator('.fl-map').getAttribute('data-direction'), 'across');
    assert.equal(await fitsNoSideScroll(page), '');
  }
});
