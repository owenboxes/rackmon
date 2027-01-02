import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {FAKE_PROJECT, startFakeApi} from './fakes/app-api.js';

const edge = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
  .map(root => root && join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .concat('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/microsoft-edge')
  .find(path => path && existsSync(path));
const skip = edge ? false : 'Microsoft Edge is not installed, so the screens are not tested in a browser';
const SAVED_CHAT = '00000000-0000-4000-8000-0000000000c1';
let browser: Browser, dist: string;

before(async () => {
  if (!edge) return;
  dist = await mkdtemp(join(tmpdir(), 'aw-upd-ui-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

type MockState = {
  current: string; automatic: boolean; phase: string; version?: string; notes?: string;
  progress?: number; code?: string; manual?: 'location' | 'permission';
};

async function open(t: TestContext, options: {
  desktop?: boolean; lang?: 'ko' | 'en'; state?: MockState; hash?: string; width?: number; height?: number;
} = {}) {
  const {desktop = true, lang = 'ko', hash = '#chat', width = 1280, height = 800} = options;
  const state: MockState = options.state ?? {current: '1.0.0', automatic: true, phase: 'downloaded', version: '1.2.0', notes: 'Release notes'};
  const fake = await startFakeApi({scenario: 'working', staticRoot: dist, askAgents: false});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, locale: lang === 'ko' ? 'ko-KR' : 'en-US'});
  t.after(() => context.close());
  context.setDefaultTimeout(10_000);
  await context.addInitScript({content: `
    localStorage.setItem('agent-world.lang', ${JSON.stringify(lang)});
    ${desktop ? `
      window.__upd = {
        state: ${JSON.stringify(state)},
        reads: 0, checks: 0, downloads: 0, installs: 0,
      };
      window.agentWorldDesktop = {
        pickFolder: async () => null,
        updateState: async value => {
          window.__upd.reads++;
          if (value !== undefined) window.__upd.state.automatic = value;
          return {...window.__upd.state};
        },
        checkUpdate: async () => { window.__upd.checks++; return {...window.__upd.state}; },
        downloadUpdate: async () => { window.__upd.downloads++; return {...window.__upd.state}; },
        installUpdate: async () => {
          window.__upd.installs++;
          window.__upd.state = {...window.__upd.state, phase: 'installing'};
          return {...window.__upd.state};
        },
      };
    ` : ''}
  `});
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(fake.url + '/' + hash);
  await page.locator('.side, .aw-bar').first().waitFor();
  return {page, fake};
}

const toast = (page: Page) => page.locator('[data-update-toast]');
const overlaps = (a: {x: number; y: number; width: number; height: number}, b: {x: number; y: number; width: number; height: number}) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

async function assertBottomRight(page: Page) {
  const box = (await toast(page).boundingBox())!, view = page.viewportSize()!;
  assert.ok(box, 'update toast should be visible');
  assert.ok(box.x >= view.width / 2, `toast left ${box.x} should be on the right half of ${view.width}`);
  assert.ok(box.x + box.width <= view.width, `toast right ${box.x + box.width} fits in ${view.width}`);
  assert.ok(box.y + box.height >= view.height / 2, `toast bottom ${box.y + box.height} should be in the lower half of ${view.height}`);
  assert.ok(box.y + box.height <= view.height, `toast bottom ${box.y + box.height} fits in ${view.height}`);
  return box;
}

test('downloaded update shows bottom-right box on every screen and "Update now" installs (ko & en)', {skip}, async t => {
  for (const lang of ['ko', 'en'] as const) {
    const {page} = await open(t, {lang, hash: '#chat'});
    const nowLabel = lang === 'ko' ? '지금 업데이트' : 'Update now';
    const laterLabel = lang === 'ko' ? '나중에' : 'Later';
    for (const hash of ['#chat', '#work', '#models', '#settings', `#project/${FAKE_PROJECT}`]) {
      await page.evaluate(next => {location.hash = next;}, hash);
      await toast(page).waitFor();
      await assertBottomRight(page);
      assert.match(await toast(page).innerText(), /1\.2\.0/);
      await toast(page).getByRole('button', {name: nowLabel, exact: true}).waitFor();
      await toast(page).getByRole('button', {name: laterLabel, exact: true}).waitFor();
    }
    await toast(page).getByRole('button', {name: nowLabel, exact: true}).click();
    await toast(page).waitFor({state: 'detached'});
    assert.equal(await page.evaluate(() => (window as unknown as {__upd: {installs: number}}).__upd.installs), 1);
  }
});

test('non-desktop browser never shows the update box', {skip}, async t => {
  const {page} = await open(t, {desktop: false, hash: '#chat'});
  for (const hash of ['#chat', '#work', '#models', '#settings']) {
    await page.evaluate(next => {location.hash = next;}, hash);
    await page.waitForTimeout(150);
    assert.equal(await toast(page).count(), 0);
  }
});

test('"Later" hides the box for that version until restart, keeps small notice, and shows again on reload or newer version', {skip}, async t => {
  const {page} = await open(t, {hash: '#chat'});
  await toast(page).waitFor();
  const notice = page.locator('.side').getByRole('button', {name: '새 업데이트 1.2.0', exact: true});
  await notice.waitFor();
  await toast(page).getByRole('button', {name: '나중에', exact: true}).click();
  await toast(page).waitFor({state: 'detached'});
  // Small sidebar notice stays visible.
  await notice.waitFor();
  // Navigating across screens does not bring the dismissed version back.
  for (const hash of ['#work', '#settings', '#chat']) {
    await page.evaluate(next => {location.hash = next;}, hash);
    await page.waitForTimeout(100);
    assert.equal(await toast(page).count(), 0);
    await notice.waitFor();
  }
  // A newer downloaded version appears again without restart.
  await page.evaluate(() => {
    const upd = (window as unknown as {__upd: {state: MockState}}).__upd;
    upd.state = {...upd.state, version: '1.3.0', phase: 'downloaded'};
  });
  await page.evaluate(() => {location.hash = '#settings';});
  await page.getByRole('button', {name: '업데이트 확인', exact: true}).click();
  await toast(page).waitFor();
  assert.match(await toast(page).innerText(), /1\.3\.0/);
  // Restarting the app (reload) shows the box again for the initial version.
  await page.reload();
  await toast(page).waitFor();
  assert.match(await toast(page).innerText(), /1\.2\.0/);
});

test('box does not steal focus or cover the active input field', {skip}, async t => {
  const {page} = await open(t, {
    hash: `#chat/${SAVED_CHAT}`,
    state: {current: '1.0.0', automatic: true, phase: 'downloading', version: '1.2.0', progress: 80},
    width: 1280,
    height: 800,
  });
  const textarea = page.locator('.chat.talking .comp textarea');
  await textarea.waitFor();
  await textarea.click();
  await textarea.type('hello ');
  assert.equal(await toast(page).count(), 0);

  // Busy state ('downloading') polls every second; transition to 'downloaded' while typing.
  await page.evaluate(() => {
    const upd = (window as unknown as {__upd: {state: MockState}}).__upd;
    upd.state = {...upd.state, phase: 'downloaded', progress: 100};
  });
  await toast(page).waitFor();

  // Focus stayed on the textarea and typing continues uninterrupted.
  assert.equal(await textarea.evaluate(el => document.activeElement === el), true, 'focus must stay on textarea');
  await page.keyboard.type('world');
  assert.equal(await textarea.inputValue(), 'hello world');

  // Toast stays in bottom-right area and does not overlap the active composer or textarea.
  const toastBox = await assertBottomRight(page);
  const compBox = (await page.locator('.chat.talking .comp').boundingBox())!;
  const areaBox = (await textarea.boundingBox())!;
  assert.equal(overlaps(toastBox, areaBox), false, `toast ${JSON.stringify(toastBox)} overlaps textarea ${JSON.stringify(areaBox)}`);
  assert.equal(overlaps(toastBox, compBox), false, `toast ${JSON.stringify(toastBox)} overlaps composer ${JSON.stringify(compBox)}`);
});

test('manual location and permission reasons show why in-app install is unavailable and open download page', {skip}, async t => {
  for (const lang of ['ko', 'en'] as const) {
    for (const manual of ['location', 'permission'] as const) {
      const {page} = await open(t, {
        lang,
        hash: '#settings',
        state: {current: '1.0.0', automatic: true, phase: 'available', version: '1.2.0', manual},
      });
      await page.getByRole('heading', {name: lang === 'ko' ? '앱 업데이트' : 'App updates', exact: true}).waitFor();
      const reason = lang === 'ko'
        ? (manual === 'location' ? /응용 프로그램 폴더/ : /권한/)
        : (manual === 'location' ? /Applications folder/ : /permission/i);
      await page.locator('.st-group').filter({hasText: lang === 'ko' ? '앱 업데이트' : 'App updates'}).getByText(reason).waitFor();
      const openBtn = page.getByRole('button', {name: lang === 'ko' ? '받는 곳 열기' : 'Open download page', exact: true});
      await openBtn.waitFor();
      assert.equal(await page.getByRole('button', {name: lang === 'ko' ? '업데이트 받기' : 'Download update', exact: true}).count(), 0);
      await openBtn.click();
      assert.equal(await page.evaluate(() => (window as unknown as {__upd: {downloads: number}}).__upd.downloads), 1);
    }
  }
});

test('downloaded state with manual reason shows reason and "Open download page" in the box too', {skip}, async t => {
  const {page} = await open(t, {
    lang: 'ko',
    hash: '#work',
    state: {current: '1.0.0', automatic: true, phase: 'downloaded', version: '1.2.0', manual: 'permission'},
  });
  await toast(page).waitFor();
  assert.match(await toast(page).innerText(), /권한/);
  await toast(page).getByRole('button', {name: '받는 곳 열기', exact: true}).click();
  assert.equal(await page.evaluate(() => (window as unknown as {__upd: {downloads: number}}).__upd.downloads), 1);
});

test('install-failed shows bottom-right box once with "Download again" and "Later" and avoids active input (ko & en)', {skip}, async t => {
  for (const lang of ['ko', 'en'] as const) {
    const {page} = await open(t, {
      lang,
      hash: `#chat/${SAVED_CHAT}`,
      state: {current: '1.0.0', automatic: true, phase: 'failed', code: 'install-failed', version: '1.2.0'},
      width: 1280,
      height: 800,
    });
    const retryLabel = lang === 'ko' ? '다시 받기' : 'Download again';
    const laterLabel = lang === 'ko' ? '나중에' : 'Later';
    const failedPattern = lang === 'ko' ? /설치하지 못/ : /Could not install/i;

    // A saved chat draws its composer after the box may already be there; the box moves away in the next frame.
    await page.locator('.chat.talking .comp').waitFor();
    await toast(page).waitFor();
    await page.waitForTimeout(150);
    const toastBox = await assertBottomRight(page);
    assert.match(await toast(page).innerText(), failedPattern);
    assert.match(await toast(page).innerText(), /1\.2\.0/);
    await toast(page).getByRole('button', {name: retryLabel, exact: true}).waitFor();
    await toast(page).getByRole('button', {name: laterLabel, exact: true}).waitFor();

    // Positioning rule: does not cover the composer.
    const compBox = (await page.locator('.chat.talking .comp').boundingBox())!;
    assert.equal(overlaps(toastBox, compBox), false, `toast ${JSON.stringify(toastBox)} overlaps composer ${JSON.stringify(compBox)}`);

    // "Later" dismisses once across screen switches until restart.
    await toast(page).getByRole('button', {name: laterLabel, exact: true}).click();
    await toast(page).waitFor({state: 'detached'});
    for (const hash of ['#work', '#settings', '#chat']) {
      await page.evaluate(next => {location.hash = next;}, hash);
      await page.waitForTimeout(100);
      assert.equal(await toast(page).count(), 0);
    }

    // Restart (reload) shows it again, and "Download again" triggers downloadUpdate.
    await page.reload();
    await toast(page).waitFor();
    await page.evaluate(() => {
      const win = window as unknown as {
        agentWorldDesktop: {downloadUpdate: () => Promise<MockState>};
        __upd: {state: MockState};
      };
      const orig = win.agentWorldDesktop.downloadUpdate;
      win.agentWorldDesktop.downloadUpdate = async () => {
        await orig();
        win.__upd.state = {...win.__upd.state, phase: 'downloading', progress: 0, code: undefined};
        return {...win.__upd.state};
      };
    });
    await toast(page).getByRole('button', {name: retryLabel, exact: true}).click();
    await toast(page).waitFor({state: 'detached'});
    assert.equal(await page.evaluate(() => (window as unknown as {__upd: {downloads: number}}).__upd.downloads), 1);
  }
});

test('install-failed with manual reason shows reason, "Open download page" and "Later" (ko & en)', {skip}, async t => {
  for (const lang of ['ko', 'en'] as const) {
    for (const manual of ['location', 'permission'] as const) {
      const {page} = await open(t, {
        lang,
        hash: '#work',
        state: {current: '1.0.0', automatic: true, phase: 'failed', code: 'install-failed', version: '1.2.0', manual},
      });
      await toast(page).waitFor();
      await assertBottomRight(page);
      const failedPattern = lang === 'ko' ? /설치하지 못/ : /Could not install/i;
      const reason = lang === 'ko'
        ? (manual === 'location' ? /응용 프로그램 폴더/ : /권한/)
        : (manual === 'location' ? /Applications folder/ : /permission/i);
      const text = await toast(page).innerText();
      assert.match(text, failedPattern);
      assert.match(text, reason);
      const openLabel = lang === 'ko' ? '받는 곳 열기' : 'Open download page';
      const retryLabel = lang === 'ko' ? '다시 받기' : 'Download again';
      const laterLabel = lang === 'ko' ? '나중에' : 'Later';
      assert.equal(await toast(page).getByRole('button', {name: retryLabel, exact: true}).count(), 0);
      await toast(page).getByRole('button', {name: laterLabel, exact: true}).waitFor();
      await toast(page).getByRole('button', {name: openLabel, exact: true}).click();
      assert.equal(await page.evaluate(() => (window as unknown as {__upd: {downloads: number}}).__upd.downloads), 1);
    }
  }
});

test('other failure codes and non-desktop install-failed never show the update box', {skip}, async t => {
  for (const code of ['check-failed', 'download-failed', 'file-invalid'] as const) {
    const {page} = await open(t, {
      hash: '#chat',
      state: {current: '1.0.0', automatic: true, phase: 'failed', code, version: '1.2.0'},
    });
    await page.waitForTimeout(150);
    assert.equal(await toast(page).count(), 0);
  }
  const {page} = await open(t, {
    desktop: false,
    hash: '#chat',
    state: {current: '1.0.0', automatic: true, phase: 'failed', code: 'install-failed', version: '1.2.0'},
  });
  await page.waitForTimeout(150);
  assert.equal(await toast(page).count(), 0);
});
