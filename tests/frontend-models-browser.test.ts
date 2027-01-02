// Browser tests for the Models screen in installed Edge against the fake server.
// Set AW_MODELS_SHOTS=<folder> to save screenshots for visual comparison against docs/design/model-screen.html.
import {after, before, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright-core';
import type {ModelsView} from '../shared/models.js';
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
  dist = await mkdtemp(join(tmpdir(), 'aw-models-'));
  await buildUi(dist);
  browser = await chromium.launch({executablePath: edge});
});
after(async () => {
  await browser?.close();
  if (dist) await rm(dist, {recursive: true, force: true});
});

async function open(t: TestContext, scenario: Scenario,
  {lang = 'ko', theme = 'dark' as 'dark' | 'light', width = 1200, height = 900, replyMs = 120} = {}) {
  const fake = await startFakeApi({scenario, staticRoot: dist, replyMs});
  t.after(() => fake.close());
  const context = await browser.newContext({viewport: {width, height}, colorScheme: theme, locale: lang === 'ko' ? 'ko-KR' : 'en-US'});
  t.after(() => context.close());
  context.setDefaultTimeout(25_000);
  await context.addInitScript(value => {if (!localStorage.getItem('agent-world.lang')) localStorage.setItem('agent-world.lang', value);}, lang);
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (/Content Security Policy|Warning:/.test(message.text())) errors.push(message.text());});
  t.after(() => assert.deepEqual(errors, []));
  return {fake, page, go: (hash = '#models') => page.goto(fake.url + '/' + hash)};
}
async function shot(page: Page, name: string, fullPage = false) {
  const folder = process.env.AW_MODELS_SHOTS;
  if (!folder) return;
  await mkdir(folder, {recursive: true});
  await page.screenshot({path: join(folder, name + '.png'), fullPage});
}
const fits = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.aw, .main, .side, .md-page')].every(e => e.scrollWidth <= e.clientWidth + 1));

test('navigation: Models sits above Settings, has its own route and title, Chat and Work stay top two', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go('#work');
  const tabs = await page.locator('.side .tabs button').allTextContents();
  assert.deepEqual(tabs, ['Chat', 'Work']);
  const modelsBtn = page.locator('.side button', {hasText: '모델'});
  const settingsBtn = page.locator('.side button.end', {hasText: '설정'});
  const [mb, sb] = [await modelsBtn.boundingBox(), await settingsBtn.boundingBox()];
  assert.ok(mb && sb && mb.y + mb.height <= sb.y + 1, '모델 sits directly above 설정');
  await modelsBtn.click();
  await page.waitForURL(/#models$/);
  await page.locator('.aw-crumb b', {hasText: '모델'}).waitFor();
  assert.equal(await modelsBtn.getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('.side .tabs [aria-current]').count(), 0);
  await page.locator('[data-screen=models] h1', {hasText: '모델'}).waitFor();
  await shot(page, '00-models-top-ko-dark-1200');
  // Expand ornith-1.5:9b to match docs/design/model-screen.html for side-by-side comparison.
  await page.locator('[data-model="ornith-1.5:9b"] > button').click();
  await page.locator('[data-model="ornith-1.5:9b"] .md-dt').waitFor();
  await shot(page, '01-models-ko-dark-1200');

  // Run test on an installed model and verify measured results update.
  await page.locator('[data-downloaded="ollama:granite4.2:3b"]').getByRole('button', {name: '시험 실행'}).click();
  await page.locator('[data-model="granite4.2:3b"] > button').click();
  await page.locator('[data-model="granite4.2:3b"] .md-dt').getByText(/초당 42토큰/).waitFor();
});

test('sections, filters, sort, details, null facts, scores disclaimer, coding warning, and LM Studio read-only', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go('#models');
  await page.locator('[data-screen=models]').waitFor();

  // PC summary.
  const pc = page.locator('.md-pc');
  await pc.getByText(/RTX 5060 Laptop/).waitFor();
  await pc.getByText('31GB').waitFor();
  await pc.getByText('618GB').waitFor();
  await pc.getByText(/Ollama 연결됨/).waitFor();

  // Recommended section shows release time, Ollama downloads, and Hugging Face likes without opening.
  assert.equal(await page.locator('.md-rec .md-card').count(), 3);
  const recQwen = page.locator('.md-rec .md-card', {hasText: 'qwen3.5:9b'});
  await recQwen.getByText(/2026\.02 출시/).waitFor();
  await recQwen.locator('[data-stat=downloads]').getByText(/3,290만/).waitFor();
  await recQwen.locator('[data-stat=likes]').getByText(/2,647/).waitFor();

  // Downloaded section includes Ollama installed models + LM Studio read-only model with note.
  const downloaded = page.locator('[data-section=downloaded]');
  await downloaded.getByText('granite4.2:3b').waitFor();
  await downloaded.getByText('ornith-1.5:9b').waitFor();
  const lm = downloaded.locator('[data-downloaded="lmstudio:lmstudio-community/qwen3-4b"]');
  await lm.getByText(/LM Studio/).waitFor();
  await lm.getByText(/팀에서는 아직 쓸 수 없습니다/).waitFor();
  assert.equal(await lm.getByRole('button').count(), 0, 'LM Studio model is read-only');

  // Row shows release time (출시 vs 등록), Ollama downloads, and Hugging Face likes; read date stays in details.
  const ornith = page.locator('[data-model="ornith-1.5:9b"]');
  const ornithBtn = ornith.locator('> button');
  await ornithBtn.locator('.md-rel').getByText('2026.08 출시').waitFor();
  await page.locator('[data-model="lfm3:1.7b"] > button .md-rel').getByText('2026.10 등록').waitFor();
  const dnStat = ornithBtn.locator('[data-stat=downloads]'), lkStat = ornithBtn.locator('[data-stat=likes]');
  await dnStat.getByText(/66만/).waitFor();
  await lkStat.getByText(/630/).waitFor();
  assert.equal(await dnStat.getAttribute('title'), 'Ollama 다운로드(모든 크기)');
  assert.equal(await lkStat.getAttribute('title'), 'Hugging Face 좋아요');
  assert.match(await ornithBtn.textContent() ?? '', /Ollama 다운로드\(모든 크기\)/);
  assert.match(await ornithBtn.textContent() ?? '', /Hugging Face 좋아요/);
  assert.doesNotMatch(await ornithBtn.textContent() ?? '', /2027-01-01/, 'read date stays in details');

  // Null popularity is omitted in the row and shown as 자료 없음 in the details.
  const lmRow = page.locator('[data-model="lmstudio-community/qwen3-4b"]');
  assert.equal(await lmRow.locator('> button [data-stat]').count(), 0, 'null stats omitted in row');
  await lmRow.locator('> button').click();
  await lmRow.locator('.md-dt').getByText('자료 없음').first().waitFor();

  await ornithBtn.click();
  const dt = ornith.locator('.md-dt');
  await dt.getByText('자료 없음').waitFor();
  await dt.getByText(/630/).waitFor();
  await dt.getByText('2027-01-01').first().waitFor();
  await dt.getByText(/Ornith 측정/).first().waitFor();
  await dt.getByText(/참고로만 비교하세요/).waitFor();
  await dt.getByText(/6번 중 6번 성공/).first().waitFor();
  await dt.getByText(/초당 28토큰/).waitFor();

  // Model that failed most coding runs shows warning and "fits entirely" memory group (normal memory: 쓰지 않음).
  const granite = page.locator('[data-model="granite4.2:3b"]');
  await granite.locator('> button').click();
  await granite.locator('.md-dt .md-warn').getByText(/코딩 팀에는 권하지 않습니다/).waitFor();
  const graniteMem = granite.locator('[data-section=memory]');
  await graniteMem.getByText('약 4GB').waitFor();
  await graniteMem.getByText('모델 크기 + 대화 길이 32K + 여유분').waitFor();
  await graniteMem.getByText('사용 4GB · 지금 6GB 비어 있음 (전체 8GB)').waitFor();
  await graniteMem.getByText('쓰지 않음').waitFor();

  // Split across GPU and normal memory (ornith-1.5:9b: 7.4GB -> 6GB GPU + 1.4GB RAM), while measured group remains separate.
  await ornith.locator('> button').click();
  const ornithMem = ornith.locator('[data-section=memory]');
  await ornithMem.getByText('약 7.4GB').waitFor();
  await ornithMem.getByText('사용 6GB · 지금 6GB 비어 있음 (전체 8GB)').waitFor();
  await ornithMem.getByText('추가로 1.4GB 사용 · 전체 31GB').waitFor();
  assert.equal(await ornithMem.locator('[data-memory-hard]').count(), 0);

  // Does not fit (fit 'hard'): plain notice without an exact shortage number.
  const huge = page.locator('[data-model="gpt-oss:120b"]');
  await huge.locator('> button').click();
  const hugeMem = huge.locator('[data-section=memory]');
  await hugeMem.locator('[data-memory-hard]').getByText('이 컴퓨터에는 메모리가 모자랍니다.').waitFor();

  // Filters: use, vision, search, and sort (fit, downloads, likes with null last, newest).
  const rows = () => page.locator('.md-all-list .md-row').evaluateAll(els => els.map(e => e.getAttribute('data-model')));
  const byFit = await rows();
  assert.equal(byFit.at(-1), 'gpt-oss:120b');
  await page.getByLabel('정렬').selectOption('downloads');
  const byDownloads = await rows();
  assert.equal(byDownloads[0], 'gemma4:e4b');
  assert.equal(byDownloads.at(-1), 'lmstudio-community/qwen3-4b', 'null downloads come last');
  await page.getByLabel('정렬').selectOption('likes');
  const byLikes = await rows();
  assert.equal(byLikes[0], 'qwen3.8:27b');
  assert.equal(byLikes.at(-1), 'lmstudio-community/qwen3-4b', 'null likes come last');
  await page.getByLabel('정렬').selectOption('newest');
  const byNewest = await rows();
  assert.equal(byNewest[0], 'lfm3:1.7b');

  await page.locator('.md-filters button', {hasText: '코딩'}).click();
  assert.ok((await rows()).every(id => ['ornith-1.5:9b', 'mimo-v2.6:9b', 'gpt-oss:20b', 'qwen3.8:27b', 'gpt-oss:120b'].includes(id!)));
  await page.locator('.md-filters button', {hasText: '이미지 이해'}).click();
  // Sort is still 'newest': mimo-v2.6:9b (2026-09) > ornith-1.5:9b (2026-08-19) > qwen3.8:27b (2026-08).
  assert.deepEqual(await rows(), ['mimo-v2.6:9b', 'ornith-1.5:9b', 'qwen3.8:27b']);
  await page.locator('.md-filters button', {hasText: '전체'}).click();
  await page.locator('.md-filters button', {hasText: '이미지 이해'}).click();

  // Custom model name not in list can be downloaded by exact name.
  await page.getByLabel('모델 이름 찾기').fill('custom-model:7b');
  await page.getByRole('button', {name: '이 이름으로 받기'}).click();
  await page.locator('[data-model="custom-model:7b"]').waitFor();
});

test('download progress, stop, continue, failure, and unfinished download NEVER looks downloaded', {skip}, async t => {
  const {page, go} = await open(t, 'working', {replyMs: 600});
  let mode: 'live' | 'running' | 'stopped' | 'failed' = 'live';
  await page.route('**/api/models', async route => {
    if (route.request().method() !== 'GET' || mode === 'live') return route.fallback();
    const res = await route.fetch(), data = await res.json() as ModelsView;
    const target = data.models.find(m => m.id === 'qwen3.5:9b')!;
    // Intentionally inject stale installed alongside unfinished download to verify UI never treats it as downloaded.
    target.installed = {bytes: 6_600_000_000, vision: true, tools: true, context: 262144};
    target.download = mode === 'running'
      ? {state: 'running', done: 2_640_000_000, total: 6_600_000_000, secondsLeft: 75, reason: null}
      : mode === 'stopped'
      ? {state: 'stopped', done: 2_640_000_000, total: 6_600_000_000, secondsLeft: null, reason: null}
      : {state: 'failed', done: 1_000_000_000, total: 6_600_000_000, secondsLeft: null, reason: '연결이 끊겼습니다.'};
    await route.fulfill({response: res, json: data});
  });

  mode = 'running';
  await go('#models');
  const recCard = page.locator('.md-rec .md-card', {hasText: 'qwen3.5:9b'});
  await recCard.getByRole('progressbar').waitFor();
  await recCard.getByText(/1분 15초 남음/).waitFor();
  await recCard.getByRole('button', {name: '멈추기'}).waitFor();
  assert.equal(await page.locator('[data-section=downloaded] [data-downloaded="ollama:qwen3.5:9b"]').count(), 0, 'running download never looks downloaded');
  assert.equal(await recCard.getByText(/^받음 ·/).count(), 0);

  mode = 'stopped';
  await page.reload();
  await recCard.getByRole('button', {name: '이어받기'}).waitFor();
  assert.equal(await page.locator('[data-section=downloaded] [data-downloaded="ollama:qwen3.5:9b"]').count(), 0, 'stopped download never looks downloaded');

  mode = 'failed';
  await page.reload();
  await recCard.getByRole('alert').getByText(/연결이 끊겼습니다/).waitFor();
  assert.equal(await page.locator('[data-section=downloaded] [data-downloaded="ollama:qwen3.5:9b"]').count(), 0, 'failed download never looks downloaded');

  // Real flow against fake server: start, stop, continue, finish.
  mode = 'live';
  await page.reload();
  await recCard.getByRole('button', {name: /받기/}).click();
  await recCard.getByRole('button', {name: '멈추기'}).click();
  await recCard.getByRole('button', {name: '이어받기'}).waitFor();
  await recCard.getByRole('button', {name: '이어받기'}).click();
  await page.locator('[data-section=downloaded] [data-downloaded="ollama:qwen3.5:9b"]').waitFor();
});

test('delete asks first; 409 IN_USE lists teams and asks again; confirmed delete removes model', {skip}, async t => {
  const {page, go} = await open(t, 'working');
  await go('#models');
  const downloaded = page.locator('[data-section=downloaded]');

  // Unused model: single confirmation deletes it.
  await downloaded.locator('[data-downloaded="ollama:granite4.2:3b"]').getByRole('button', {name: '지우기'}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/granite4\.2:3b/).waitFor();
  await dialog.getByRole('button', {name: '취소'}).click();
  await dialog.waitFor({state: 'detached'});
  assert.equal(await downloaded.locator('[data-downloaded="ollama:granite4.2:3b"]').count(), 1);

  await downloaded.locator('[data-downloaded="ollama:granite4.2:3b"]').getByRole('button', {name: '지우기'}).click();
  await dialog.getByRole('button', {name: '지우기'}).click();
  await dialog.waitFor({state: 'detached'});
  await downloaded.locator('[data-downloaded="ollama:granite4.2:3b"]').waitFor({state: 'detached'});

  // Model used by team (쇼핑몰 / web): 409 IN_USE shows which team and asks again.
  await downloaded.locator('[data-downloaded="ollama:ornith-1.5:9b"]').getByRole('button', {name: '지우기'}).click();
  await dialog.getByRole('button', {name: '지우기'}).click();
  await dialog.getByText(/쇼핑몰/).waitFor();
  await dialog.getByText(/web/).waitFor();
  await dialog.getByRole('button', {name: '그래도 지우기'}).click();
  await dialog.waitFor({state: 'detached'});
  await downloaded.locator('[data-downloaded="ollama:ornith-1.5:9b"]').waitFor({state: 'detached'});
});

test('server missing opens https://ollama.com/download; server stopped tells user to start Ollama; unknown PC values say unknown', {skip}, async t => {
  const {page, go} = await open(t, 'empty');
  await page.addInitScript(() => {
    (window as any).__opened = [];
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      (window as any).__opened.push({url: String(url), target, features});
      return null;
    }) as typeof window.open;
  });
  await go('#models');
  await page.getByRole('heading', {name: '먼저 Ollama가 필요합니다'}).waitFor();
  await shot(page, '02-models-missing-ko-dark-1200', true);
  await page.getByRole('button', {name: '설치 페이지 열기'}).click();
  const opened = await page.evaluate(() => (window as any).__opened);
  assert.deepEqual(opened.map((x: any) => x.url), ['https://ollama.com/download']);

  // Switch response to stopped Ollama + unknown PC values (no graphics card) + no fitting recommendation + null needBytes model, then click "다시 확인".
  await page.route('**/api/models', async route => {
    const res = await route.fetch(), data = await res.json() as ModelsView;
    data.pc = {gpu: null, memory: 0, diskFree: null};
    data.servers = [{id: 'ollama', state: 'stopped', version: null}];
    data.recommended = [{use: 'coding', model: null, why: {ko: '이 컴퓨터 메모리에 맞는 코딩 모델이 없습니다.', en: 'No coding model fits this computer.'}}];
    const noNeed = data.models.find(m => m.id === 'lfm3:1.7b');
    if (noNeed) noNeed.needBytes = null;
    await route.fulfill({response: res, json: data});
  });
  await page.getByRole('button', {name: '다시 확인'}).click();
  await page.getByRole('heading', {name: 'Ollama가 실행되고 있지 않습니다'}).waitFor();
  assert.ok((await page.locator('.md-pc').getByText('알 수 없음').count()) >= 3, 'unknown GPU, memory, and disk say unknown');
  await page.locator('.md-rec').getByText('추천할 모델이 없습니다').waitFor();
  await page.locator('.md-rec').getByText('이 컴퓨터 메모리에 맞는 코딩 모델이 없습니다.').waitFor();

  // No graphics card read: says "그래픽 카드 정보를 읽지 못함" and puts everything under normal memory.
  await page.locator('[data-model="ornith-1.5:9b"] > button').click();
  const noGpuMem = page.locator('[data-model="ornith-1.5:9b"] [data-section=memory]');
  await noGpuMem.getByText('그래픽 카드 정보를 읽지 못함').waitFor();
  await noGpuMem.getByText(/7\.4GB 사용/).waitFor();

  // needBytes null: shows "자료 없음" in the memory group.
  await page.locator('[data-model="lfm3:1.7b"] > button').click();
  await page.locator('[data-model="lfm3:1.7b"] [data-section=memory]').getByText('자료 없음').waitFor();
});

test('polling runs once per second ONLY while active and visible; focus, scroll, and search survive refresh', {skip}, async t => {
  const {page, go} = await open(t, 'working', {replyMs: 4000, height: 600});
  let gets = 0;
  await page.route('**/api/models', async route => {
    if (route.request().method() === 'GET') gets++;
    await route.fallback();
  });
  await go('#models');
  await page.locator('.md-pc').waitFor();
  const afterOpen = gets;
  assert.ok(afterOpen >= 1, 'read once on opening');
  await page.waitForTimeout(2200);
  assert.equal(gets, afterOpen, 'no polling while idle');

  // Focus event triggers one read.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(200);
  assert.ok(gets > afterOpen, 'focus reloads once');

  // Start a download -> polling runs ~1/sec, while search input keeps text and focus and main keeps scrollTop.
  await page.locator('.md-rec .md-card', {hasText: 'qwen3.5:9b'}).getByRole('button', {name: /받기/}).click();
  const beforePoll = gets;
  const search = page.getByLabel('모델 이름 찾기');
  await search.focus();
  await search.fill('qwen');
  const scrolled = await page.locator('main').evaluate(el => {el.scrollTop = 240; return el.scrollTop;});
  assert.ok(scrolled >= 100, `scrollable before poll: ${scrolled}`);
  await page.waitForTimeout(2300);
  assert.ok(gets >= beforePoll + 2, `polled while downloading: ${gets - beforePoll}`);
  assert.equal(await search.inputValue(), 'qwen', 'search text survives refresh');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '모델 이름 찾기', 'focus survives refresh');
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), scrolled, 'scroll survives refresh');
});

test('both themes, English, keyboard, and widths 420px to 1400px with list open and closed fit without overflow', {skip}, async t => {
  // Light theme at 1200px (Korean) for side-by-side comparison with design.
  {
    const {page, go} = await open(t, 'working', {lang: 'ko', theme: 'light', width: 1200, height: 900});
    await go('#models');
    await page.locator('[data-model="ornith-1.5:9b"] > button').click();
    await page.locator('[data-model="ornith-1.5:9b"] .md-dt').waitFor();
    assert.ok(await fits(page));
    await shot(page, '03-models-ko-light-1200', true);
  }
  // Narrow 420px (Korean dark): release time stays visible after maker, and downloads/likes move to a second line.
  {
    const {page, go} = await open(t, 'working', {lang: 'ko', theme: 'dark', width: 420, height: 900});
    await go('#models');
    await page.locator('.aw-bar-title', {hasText: '모델'}).waitFor();
    const rowBtn = page.locator('[data-model="ornith-1.5:9b"] > button');
    await rowBtn.locator('.md-nw').getByText(/2026\.08 출시/).waitFor();
    await page.locator('[data-model="lfm3:1.7b"] > button .md-nw').getByText(/2026\.10 등록/).waitFor();
    const nameBox = (await rowBtn.locator('.md-cell-name').boundingBox())!;
    const popBox = (await rowBtn.locator('.md-pop').boundingBox())!;
    assert.ok(popBox.height > 0 && popBox.y >= nameBox.y + nameBox.height - 8, 'downloads & likes move to second line at 420px');
    await rowBtn.click();
    await page.locator('[data-model="ornith-1.5:9b"] .md-dt').waitFor();
    assert.ok(await fits(page), 'fits at 420px');
    await shot(page, '04-models-ko-dark-420', true);
  }
  // English, 1400px and 820px with list open & closed, keyboard toggle, and English release time labels.
  {
    const {page, go} = await open(t, 'working', {lang: 'en', theme: 'light', width: 1400, height: 900});
    await go('#models');
    await page.locator('[data-screen=models] h1', {hasText: 'Models'}).waitFor();
    await page.locator('.aw-crumb b', {hasText: 'Models'}).waitFor();
    await page.locator('[data-model="ornith-1.5:9b"] > button .md-rel').getByText('Released Aug 2026').waitFor();
    await page.locator('[data-model="lfm3:1.7b"] > button .md-rel').getByText('Listed Oct 2026').waitFor();
    assert.ok(await fits(page), 'fits at 1400px open');
    await page.getByRole('button', {name: 'Hide list', exact: true}).click();
    assert.ok(await fits(page), 'fits at 1400px closed');
    await page.setViewportSize({width: 820, height: 800});
    await page.getByRole('button', {name: 'Show list', exact: true}).click();
    assert.ok(await fits(page), 'fits at 820px open');
    await page.getByRole('button', {name: 'Hide list', exact: true}).click();
    assert.ok(await fits(page), 'fits at 820px closed');
    // Keyboard tabs into the first model row, shows visible focus outline, and expands it.
    await page.getByLabel('Sort').focus();
    await page.keyboard.press('Tab');
    const firstRow = page.locator('.md-all-list .md-row > button').first();
    assert.equal(await firstRow.evaluate(e => e === document.activeElement), true);
    assert.notEqual(await firstRow.evaluate(e => getComputedStyle(e).outlineStyle), 'none');
    await page.keyboard.press('Enter');
    assert.equal(await firstRow.getAttribute('aria-expanded'), 'true');
    await page.locator('.md-all-list .md-row').first().locator('[data-section=memory]').getByText('Memory needed').waitFor();
    await shot(page, '05-models-en-light-820', true);
  }
});

test('column headers align within 1px across widths, stick on scroll without hiding focus, and adapt cleanly at 390px', {skip}, async t => {
  async function assertColumnsAligned(page: Page, label: string) {
    const result = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.md-all-list .md-cols');
      if (!header) return {ok: false, reason: 'missing .md-cols'};
      const hStyle = getComputedStyle(header);
      if (hStyle.display === 'none') return {ok: false, reason: '.md-cols is hidden'};
      const hCells = [...header.children] as HTMLElement[];
      const hLefts = hCells.map(el => el.getBoundingClientRect().left);
      const rows = [...document.querySelectorAll<HTMLElement>('.md-all-list .md-row > button')];
      if (!rows.length) return {ok: false, reason: 'no rows'};
      const diffs: {row: number; col: number; headerLeft: number; cellLeft: number; diff: number}[] = [];
      let maxDiff = 0;
      for (let r = 0; r < rows.length; r++) {
        const cells = [...rows[r]!.children] as HTMLElement[];
        if (cells.length !== hCells.length) {
          return {ok: false, reason: `row ${r} has ${cells.length} cells, header has ${hCells.length}`};
        }
        for (let c = 0; c < cells.length; c++) {
          const cellLeft = cells[c]!.getBoundingClientRect().left;
          const diff = Math.abs(cellLeft - hLefts[c]!);
          if (diff > maxDiff) maxDiff = diff;
          if (diff > 1) diffs.push({row: r, col: c, headerLeft: hLefts[c]!, cellLeft, diff});
        }
      }
      return {ok: diffs.length === 0, count: hCells.length, rows: rows.length, maxDiff, diffs};
    });
    assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`);
  }

  // 1. Desktop 1280px (ko dark): header presence, titles, screen-reader labels, alignment, sticky scroll, focus safety, expanded row, command panel.
  {
    const {page, go} = await open(t, 'working', {lang: 'ko', theme: 'dark', width: 1280, height: 560});
    await go('#models');
    const cols = page.locator('.md-all-list .md-cols');
    await cols.waitFor();
    assert.equal(await cols.getAttribute('aria-hidden'), 'true', 'header row is aria-hidden so screen readers do not double-read');
    assert.equal(await cols.locator('> span').count(), 7, 'all 7 visible columns have headers');

    // Explanatory title attributes on columns that are hard to infer from values alone (size, popularity, fit).
    const titles = await cols.locator('> span').evaluateAll(els => els.map(e => e.getAttribute('title') ?? ''));
    assert.ok(titles[4]!.length > 0, `size column has title: ${titles[4]}`);
    assert.ok(titles[5]!.length > 0, `popularity column has title: ${titles[5]}`);
    assert.ok(titles[6]!.length > 0, `fit column has title: ${titles[6]}`);

    // Screen reader text on a row button includes every column name alongside its value.
    const rowText = await page.locator('[data-model="ornith-1.5:9b"] > button').textContent() ?? '';
    for (const label of ['모델', '만든 곳', '용도', '이미지 지원', '출시', '크기', 'Ollama 다운로드(모든 크기)', 'Hugging Face 좋아요', '맞는 정도']) {
      assert.ok(rowText.includes(label), `row button accessible text includes "${label}": ${rowText}`);
    }

    assert.ok(await fits(page), 'no horizontal overflow at 1280px');
    await assertColumnsAligned(page, '1280px initial');

    // Capture initial view showing the all-models heading, filters, unpinned column header row, and rows.
    await page.setViewportSize({width: 1280, height: 760});
    await page.locator('[data-section=all]').evaluate(el => el.scrollIntoView({block: 'start'}));
    await shot(page, '01-initial');

    // Scroll down into the list at 560px height so rows actually scroll behind the sticky header.
    await page.setViewportSize({width: 1280, height: 560});
    const main = page.locator('main');
    await main.evaluate(el => {el.scrollTop = el.scrollHeight;});
    await page.waitForTimeout(50);
    const stickyCheck = await page.evaluate(() => {
      const title = document.querySelector<HTMLElement>('.aw-title')!.getBoundingClientRect();
      const mainRect = document.querySelector<HTMLElement>('main')!.getBoundingClientRect();
      const header = document.querySelector<HTMLElement>('.md-all-list .md-cols')!;
      const firstRow = document.querySelector<HTMLElement>('.md-all-list .md-row')!;
      const hRect = header.getBoundingClientRect();
      const style = getComputedStyle(header);
      const hit = document.elementFromPoint(hRect.left + hRect.width / 2, hRect.top + hRect.height / 2);
      const hitTopEdge = document.elementFromPoint(hRect.left + hRect.width / 2, mainRect.top + 3);
      return {
        titleBottom: title.bottom,
        mainTop: mainRect.top,
        headerTop: hRect.top,
        headerBottom: hRect.bottom,
        headerHeight: hRect.height,
        firstRowTop: firstRow.getBoundingClientRect().top,
        position: style.position,
        bg: style.backgroundColor,
        opaque: style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent',
        hitIsHeader: !!hit && (hit === header || header.contains(hit)),
        topEdgeIsHeader: !!hitTopEdge && (hitTopEdge === header || header.contains(hitTopEdge)),
      };
    });
    assert.equal(stickyCheck.position, 'sticky');
    assert.equal(stickyCheck.opaque, true, `header background is opaque: ${stickyCheck.bg}`);
    assert.ok(stickyCheck.firstRowTop < stickyCheck.headerTop, `rows actually scrolled behind sticky header: ${JSON.stringify(stickyCheck)}`);
    assert.ok(stickyCheck.headerTop >= stickyCheck.titleBottom - 1, `does not overlap title bar: ${JSON.stringify(stickyCheck)}`);
    assert.ok(stickyCheck.headerTop >= stickyCheck.mainTop - 1 && stickyCheck.headerTop <= stickyCheck.mainTop + 2,
      `pinned flush at top of main: ${JSON.stringify(stickyCheck)}`);
    assert.equal(stickyCheck.hitIsHeader, true, 'sticky header sits above scrolled rows');
    assert.equal(stickyCheck.topEdgeIsHeader, true, `no scrolled row peeks above sticky header at main top edge: ${JSON.stringify(stickyCheck)}`);
    await shot(page, '02-scrolled');

    // Keyboard navigation upward (Shift+Tab) must never leave focused row covered by the sticky header.
    const rowBtns = page.locator('.md-all-list .md-row > button');
    const rowCount = await rowBtns.count();
    await rowBtns.nth(rowCount - 1).focus();
    await main.evaluate(el => {el.scrollTop = el.scrollHeight;});
    for (let step = 0; step < Math.min(rowCount - 1, 8); step++) {
      await page.keyboard.press('Shift+Tab');
      const focusCheck = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        const header = document.querySelector<HTMLElement>('.md-all-list .md-cols')!.getBoundingClientRect();
        const rect = active?.getBoundingClientRect();
        return {
          isRowBtn: !!active?.matches('.md-all-list .md-row > button'),
          btnTop: rect?.top ?? 0,
          headerBottom: header.bottom,
        };
      });
      if (focusCheck.isRowBtn) {
        assert.ok(focusCheck.btnTop >= focusCheck.headerBottom - 1,
          `focused row not covered by sticky header at step ${step}: ${JSON.stringify(focusCheck)}`);
      }
    }

    // When the list ends, the sticky header scrolls away with the list (does not remain stuck over later content).
    const leavesWithList = await page.evaluate(() => {
      const pageEl = document.querySelector<HTMLElement>('.md-page')!;
      const mainEl = document.querySelector<HTMLElement>('main')!;
      const spacer = document.createElement('div');
      spacer.style.height = '1200px';
      pageEl.appendChild(spacer);
      mainEl.scrollTop = mainEl.scrollHeight;
      const hBottom = document.querySelector<HTMLElement>('.md-all-list .md-cols')!.getBoundingClientRect().bottom;
      const mainTop = mainEl.getBoundingClientRect().top;
      spacer.remove();
      return {hBottom, mainTop};
    });
    assert.ok(leavesWithList.hBottom <= leavesWithList.mainTop + 1,
      `sticky header leaves viewport once list ends: ${JSON.stringify(leavesWithList)}`);

    await page.setViewportSize({width: 1280, height: 760});

    // Expanded details keep columns aligned and sticky header working.
    await page.locator('[data-model="ornith-1.5:9b"] > button').click();
    await page.locator('[data-model="ornith-1.5:9b"] .md-dt').waitFor();
    await assertColumnsAligned(page, '1280px with expanded details');
    assert.ok(await fits(page), 'no overflow with expanded details');

    // Command panel open beside main at 1280px keeps columns aligned and no overflow.
    await page.evaluate(() => document.querySelector('.aw')!.setAttribute('data-commands', ''));
    await page.waitForTimeout(50);
    await assertColumnsAligned(page, '1280px with command panel open');
    assert.ok(await fits(page), 'no overflow with command panel open at 1280px');
    await page.evaluate(() => document.querySelector('.aw')!.removeAttribute('data-commands'));

    // Width 1000px (sidebar open): still desktop layout, columns aligned <= 1px, no overflow.
    await page.setViewportSize({width: 1000, height: 760});
    await page.waitForTimeout(50);
    await assertColumnsAligned(page, '1000px sidebar open');
    assert.ok(await fits(page), 'no overflow at 1000px');
  }

  // 2. Light theme at 1280px (ko).
  {
    const {page, go} = await open(t, 'working', {lang: 'ko', theme: 'light', width: 1280, height: 760});
    await go('#models');
    await page.locator('.md-all-list .md-cols').waitFor();
    await assertColumnsAligned(page, '1280px ko light');
    await page.locator('[data-section=all]').evaluate(el => el.scrollIntoView({block: 'start'}));
    await shot(page, '03-light');
  }

  // 3. English at 1280px and 1000px.
  {
    const {page, go} = await open(t, 'working', {lang: 'en', theme: 'dark', width: 1280, height: 760});
    await go('#models');
    const cols = page.locator('.md-all-list .md-cols');
    await cols.waitFor();
    await assertColumnsAligned(page, '1280px en');
    assert.ok(await fits(page), 'no overflow at 1280px en');
    await page.locator('[data-section=all]').evaluate(el => el.scrollIntoView({block: 'start'}));
    await shot(page, '04-english');

    await page.setViewportSize({width: 1000, height: 760});
    await page.waitForTimeout(50);
    await assertColumnsAligned(page, '1000px en');
    assert.ok(await fits(page), 'no overflow at 1000px en');
  }

  // 4. Narrow 390px: header row hidden, no horizontal overflow, visible short labels on values.
  {
    const {page, go} = await open(t, 'working', {lang: 'ko', theme: 'dark', width: 390, height: 844});
    await go('#models');
    const rowBtn = page.locator('[data-model="ornith-1.5:9b"] > button');
    await rowBtn.waitFor();
    assert.equal(await page.locator('.md-all-list .md-cols').evaluate(el => getComputedStyle(el).display), 'none',
      'column header row hidden at 390px');
    // Visible inline labels on fit and popularity values.
    const visibleFitLabel = await rowBtn.locator('.md-cell-fit .md-k').evaluate(el => {
      const r = el.getBoundingClientRect();
      return {text: el.textContent?.trim(), w: r.width, h: r.height};
    });
    assert.ok(visibleFitLabel.w > 10 && visibleFitLabel.h > 8 && visibleFitLabel.text?.includes('맞는 정도'),
      `fit label visible at 390px: ${JSON.stringify(visibleFitLabel)}`);
    const visiblePopLabels = await rowBtn.locator('.md-pop .md-nw-k').evaluateAll(els =>
      els.map(el => ({text: el.textContent?.trim(), w: el.getBoundingClientRect().width, hidden: el.getAttribute('aria-hidden')})));
    assert.equal(visiblePopLabels.length, 2, 'downloads and likes both show narrow labels');
    assert.ok(visiblePopLabels.every(l => l.w > 10 && l.hidden === 'true'),
      `narrow pop labels visible and aria-hidden to prevent double-reading: ${JSON.stringify(visiblePopLabels)}`);
    assert.ok(await fits(page), 'no horizontal overflow at 390px');
    await page.locator('[data-section=all]').evaluate(el => el.scrollIntoView({block: 'start'}));
    await shot(page, '05-narrow-390');
  }
});

test('shared memory PC shows chip, GPU cores, shared label, and single-pool memory in ko/en while Intel Mac stays unchanged', {skip}, async t => {
  const gib = (n: number) => Math.round(n * 1024 ** 3);

  // 1. Korean: shared memory with GPU cores (fit good + fit hard), no separate GPU/RAM split.
  {
    const {page, go} = await open(t, 'working', {lang: 'ko', theme: 'dark', width: 1200, height: 900});
    await page.route('**/api/models', async route => {
      if (route.request().method() !== 'GET') return route.fallback();
      const res = await route.fetch(), data = await res.json() as ModelsView;
      data.pc = {
        gpu: {name: 'Apple M4 Pro', total: gib(24), free: gib(24), shared: true, cores: 20},
        memory: gib(36),
        diskFree: gib(500),
      };
      const good = data.models.find(m => m.id === 'ornith-1.5:9b');
      if (good) {good.fit = 'good'; good.needBytes = gib(7.4);}
      const huge = data.models.find(m => m.id === 'gpt-oss:120b');
      if (huge) {huge.fit = 'hard'; huge.needBytes = gib(30);}
      await route.fulfill({response: res, json: data});
    });
    await go('#models');
    const pc = page.locator('.md-pc');
    await pc.getByText('Apple M4 Pro · GPU 20코어 · 메모리 공유').waitFor();
    await pc.getByText('36GB').waitFor();
    assert.equal(await pc.getByText(/비어 있음/).count(), 0, 'shared memory PC summary does not claim separate free VRAM');

    // Fit good: single shared memory row, no separate 그래픽 메모리 / 일반 메모리 rows.
    const ornith = page.locator('[data-model="ornith-1.5:9b"]');
    await ornith.locator('> button').click();
    const ornithMem = ornith.locator('[data-section=memory]');
    await ornithMem.getByText('공유 메모리').waitFor();
    await ornithMem.getByText('사용 7.4GB · 그래픽 최대 24GB (전체 36GB)').waitFor();
    assert.equal(await ornithMem.locator('.md-measure').count(), 2, 'only total + shared memory rows');
    assert.equal(await ornithMem.getByText('그래픽 메모리').count(), 0);
    assert.equal(await ornithMem.getByText('일반 메모리').count(), 0);
    assert.equal(await ornithMem.getByText('쓰지 않음').count(), 0);
    assert.equal(await ornithMem.locator('[data-memory-hard]').count(), 0);

    // Fit hard: no spillover into additional RAM, shows shortage notice.
    const huge = page.locator('[data-model="gpt-oss:120b"]');
    await huge.locator('> button').click();
    const hugeMem = huge.locator('[data-section=memory]');
    await hugeMem.getByText('사용 30GB · 그래픽 최대 24GB (전체 36GB)').waitFor();
    assert.equal(await hugeMem.getByText(/추가로/).count(), 0, 'never double-counts into separate normal memory');
    await hugeMem.locator('[data-memory-hard]').getByText('이 컴퓨터에는 메모리가 모자랍니다.').waitFor();
    assert.ok(await fits(page), 'fits without horizontal overflow');
  }

  // 2. English: shared memory with and without GPU cores, plus Intel Mac fallback.
  {
    const {page, go} = await open(t, 'working', {lang: 'en', theme: 'light', width: 1200, height: 900});
    let mode: 'shared-cores' | 'shared-nocores' | 'intel' = 'shared-cores';
    await page.route('**/api/models', async route => {
      if (route.request().method() !== 'GET') return route.fallback();
      const res = await route.fetch(), data = await res.json() as ModelsView;
      if (mode === 'shared-cores') {
        data.pc = {gpu: {name: 'Apple M4 Pro', total: gib(24), free: gib(24), shared: true, cores: 20}, memory: gib(36), diskFree: gib(500)};
      } else if (mode === 'shared-nocores') {
        data.pc = {gpu: {name: 'Apple M4', total: gib(24), free: gib(24), shared: true}, memory: gib(36), diskFree: gib(500)};
      } else {
        data.pc = {gpu: {name: 'Intel Iris Plus', total: 0, free: 0}, memory: gib(16), diskFree: gib(200)};
      }
      const row = data.models.find(m => m.id === 'ornith-1.5:9b');
      if (row) {row.fit = mode === 'intel' ? 'slow' : 'good'; row.needBytes = gib(7.4);}
      await route.fulfill({response: res, json: data});
    });

    await go('#models');
    const pc = page.locator('.md-pc');
    await pc.getByText('Apple M4 Pro · 20-core GPU · Shared memory').waitFor();
    const ornith = page.locator('[data-model="ornith-1.5:9b"]');
    await ornith.locator('> button').click();
    const ornithMem = ornith.locator('[data-section=memory]');
    await ornithMem.getByText('Shared memory').waitFor();
    await ornithMem.getByText('Uses 7.4GB · up to 24GB for GPU (36GB total)').waitFor();
    assert.equal(await ornithMem.getByText('Graphics memory').count(), 0);
    assert.equal(await ornithMem.getByText('Normal memory').count(), 0);

    // Without cores: omits core count cleanly.
    mode = 'shared-nocores';
    await page.reload();
    await pc.getByText('Apple M4 · Shared memory').waitFor();
    assert.equal(await pc.getByText(/core/i).count(), 0);

    // Intel Mac (total: 0, not shared): shows GPU name only, without shared label or free VRAM text.
    mode = 'intel';
    await page.reload();
    await pc.getByText('Intel Iris Plus', {exact: true}).waitFor();
    assert.equal(await pc.getByText(/Shared memory/i).count(), 0);
    assert.equal(await pc.getByText(/free of/i).count(), 0);
  }
});
