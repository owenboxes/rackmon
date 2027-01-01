import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright-core';
import {buildUi} from '../frontend/build.js';
import {FAKE_PROJECT, startFakeApi} from './fakes/app-api.js';

test('project and team layout: responsive rows, editing, warnings and expanding graph', async () => {
  const dist = await mkdtemp(join(tmpdir(), 'aw-f22-build-'));
  const browser = await chromium.launch({channel: 'msedge'});
  const fake = await startFakeApi({scenario: 'needs-user', staticRoot: dist});
  try {
    await buildUi(dist);
    const shots = process.env.AW_F22_SHOTS;
    if (shots) await mkdir(shots, {recursive: true});
    const mock = await browser.newPage({viewport: {width: 1280, height: 850}});
    await mock.goto(pathToFileURL(resolve('docs/design/app-shell.html')).href);
    await mock.locator('[data-k=s] [data-v=proj]').click();
    if (shots) for (const theme of ['dark', 'light']) {
      await mock.locator(`[data-k=t] [data-v=${theme}]`).click();
      await mock.screenshot({path: join(shots, `mock-${theme}.png`)});
    }
    await mock.close();
    for (const theme of ['dark', 'light'] as const) for (const [width, height] of [[1280, 850], [1720, 1000], [390, 844]]) {
      const page = await browser.newPage({viewport: {width, height}, colorScheme: theme});
      await page.addInitScript(() => localStorage.setItem('agent-world.lang', 'ko'));
      await page.goto(`${fake.url}/#project/${FAKE_PROJECT}`);
      await page.locator('.prj-comp').waitFor();
      assert.equal(await page.locator('.prj-rowb').first().evaluate(e => getComputedStyle(e).borderBottomWidth), '0px');
      const composer = await page.locator('.prj-comp').boundingBox(), decisions = await page.locator('.prj-cols section.sect').boundingBox();
      assert.ok(composer && decisions && decisions.y > composer.y, 'composer precedes decisions on phones too');
      await page.locator('[data-setting=check] button').click();
      await page.locator('aside input[aria-label]').first().waitFor();
      await page.locator('[data-setting=check] button').first().click();
      await page.locator('.main').evaluate(e => e.scrollTop = 0);
      if (shots) await page.screenshot({path: join(shots, `project-${width}-${theme}.png`)});
      await page.goto(`${fake.url}/#build/${FAKE_PROJECT}`);
      // With saved teams the builder opens on the Flow tab; the team rows are on the Team tab.
      await page.getByRole('tab', {name: /^(팀|Team)$/}).click();
      await page.locator('.tm-box').first().waitFor();
      assert.ok(await page.locator('.tm-box:not(.on) .note').first().isVisible());
      assert.ok(await page.evaluate(() => document.querySelector('.main')!.scrollWidth <= document.querySelector('.main')!.clientWidth + 1));
      if (shots) await page.screenshot({path: join(shots, `team-${width}-${theme}.png`)});
      if (width >= 780) {
        const before = await page.locator('.tm-teams').evaluate(e => e.getBoundingClientRect().width);
        await page.locator('.aw').evaluate(e => {e.setAttribute('data-list', 'closed'); (e as HTMLElement).style.gridTemplateColumns = 'minmax(0,1fr)';});
        await page.locator('.side').evaluate(e => (e as HTMLElement).style.display = 'none');
        assert.ok(await page.locator('.tm-teams').evaluate(e => e.getBoundingClientRect().width) > before);
        if (shots) await page.screenshot({path: join(shots, `team-closed-${width}-${theme}.png`)});
      }
      await page.close();
    }
  } finally {
    await fake.close();
    await browser.close();
    await rm(dist, {recursive: true, force: true});
  }
});
