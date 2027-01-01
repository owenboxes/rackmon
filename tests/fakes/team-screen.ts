// How the browser tests work the team screen: its map boxes, its "+ 추가" menu, its AI buttons and saving.
import type {Locator, Page} from 'playwright-core';

type Lang = 'ko' | 'en';
const ROWS = {ko: {agent: '에이전트', model: '모델', effort: '추론 수준', done: '완료'}, en: {agent: 'Agent', model: 'Model', effort: 'Reasoning', done: 'Done'}};

/** A box of the map by its name. A team's box is its name button. */
export const box = (page: Page, name: string) => page.locator('.fl-map').getByRole('button', {name, exact: true});
/** The settings of the chosen box. */
export const settings = (page: Page) => page.locator('.tb-top');
/** Opens the settings of a team by pressing its box. */
export const openTeam = (page: Page, name: string, lang: Lang = 'ko') => box(page, lang === 'ko' ? `${name} 설정` : `${name} settings`).click();
/** One agent of the team the settings show. */
export const agentRow = (page: Page, name: string) => page.locator('.tb-top').getByRole('group', {name, exact: true});

export const saveButton = (page: Page, lang: Lang = 'ko') => page.getByRole('button', {name: lang === 'ko' ? '저장' : 'Save', exact: true});
export async function save(page: Page, lang: Lang = 'ko') {
  await saveButton(page, lang).click();
  await page.getByText(lang === 'ko' ? '팀을 저장했습니다. 다음 작업부터 적용됩니다.' : 'Team saved. Applies from the next work.').waitFor();
}
/** An item of "+ 추가" or "구성 고르기" by its title. */
export async function choose(page: Page, menu: string, item: string) {
  await page.getByRole('button', {name: menu, exact: true}).click();
  await page.locator('.tb-list').getByRole('button', {name: item, exact: true}).click();
}

export const aiButton = (page: Page, label: string) => page.locator('[data-screen=team]').getByRole('button', {name: label, exact: true});
export const aiDialog = (page: Page) => page.locator('dialog.ai-settings-box');
/** Sets one role through its AI box. Each value is the saved one, such as 'codex', a model id or 'high'. */
export async function setAi(page: Page, label: string, next: {agent?: string; model?: string; effort?: string}, lang: Lang = 'ko') {
  await aiButton(page, label).click();
  const dialog = aiDialog(page), rows = ROWS[lang];
  for (const key of ['agent', 'model', 'effort'] as const) {
    const value = next[key];
    if (value === undefined) continue;
    await dialog.getByRole('button', {name: rows[key], exact: true}).click();
    await dialog.locator(`.ai-setting-options button[title="${value}"]`).click();
  }
  await dialog.getByRole('button', {name: rows.done, exact: true}).click();
  await dialog.waitFor({state: 'detached'});
}
export type Offered = {text: string; disabled: boolean; pressed: boolean};
/** What one row of an AI box offers; the box is closed again without a change. */
export async function offered(page: Page, label: string, row: 'agent' | 'model' | 'effort', lang: Lang = 'ko',
  ready?: (list: Locator) => Promise<unknown>): Promise<Offered[]> {
  await aiButton(page, label).click();
  const dialog = aiDialog(page);
  await dialog.getByRole('button', {name: ROWS[lang][row], exact: true}).click();
  const list = dialog.locator('.ai-setting-options button');
  await ready?.(list);
  const all = await list.evaluateAll(buttons => buttons.map(b => ({
    text: (b.querySelector('span')!.firstChild?.textContent ?? '') + (b.querySelector('small') ? ` (${b.querySelector('small')!.textContent})` : ''),
    disabled: (b as HTMLButtonElement).disabled, pressed: b.getAttribute('aria-pressed') === 'true'})));
  await page.keyboard.press('Escape');
  await dialog.waitFor({state: 'detached'});
  return all;
}
