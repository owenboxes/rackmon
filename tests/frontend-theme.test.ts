// The colours of frontend/base.css: the teal of docs/design/team-rack.html, readable in both themes.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {statusKind} from '../frontend/core/format.js';

const css = await readFile(new URL('../frontend/base.css', import.meta.url), 'utf8');
const tokens = new Map([...css.matchAll(/--([a-z]+):light-dark\((#[0-9a-f]{3,6}),(#[0-9a-f]{3,6})\)/g)].map(m => [m[1]!, [m[2]!, m[3]!]]));
const luminance = (hex: string) => {
  const full = hex.length === 4 ? hex.replace(/[0-9a-f]/g, '$&$&') : hex;
  const [r, g, b] = [1, 3, 5].map(at => parseInt(full.slice(at, at + 2), 16) / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y); return (light! + 0.05) / (dark! + 0.05);};

test('the accent is the teal of the rack design', () => {
  assert.deepEqual(tokens.get('on'), ['#0a7567', '#5fe0c8']);
  assert.deepEqual(tokens.get('onbg'), ['#d6efea', '#1d3a36']);
});
test('every text colour reads at 4.5:1 or more on every surface it is used on, in both themes', () => {
  const surfaces = ['bg', 'side', 'card', 'field', 'hover'];
  const pairs: [string, string[]][] = [['ink', [...surfaces, 'onbg']], ['mute', surfaces], ['on', [...surfaces, 'onbg']], ['warn', surfaces], ['bad', surfaces], ['btnink', ['btn']]];
  const low: string[] = [];
  for (const theme of [0, 1]) for (const [text, on] of pairs) for (const surface of on) {
    const ratio = contrast(tokens.get(text)![theme]!, tokens.get(surface)![theme]!);
    if (ratio < 4.5) low.push(`${theme ? 'dark' : 'light'} ${text} on ${surface}: ${ratio.toFixed(2)}`);
  }
  assert.deepEqual(low, []);
});
test('teal is for what runs now, warn for what needs the user, and done is a hollow dot', () => {
  assert.match(css, /\.st\.work:before,\.dot\.work\{background:var\(--on\)\}/);
  assert.match(css, /\.st\.done:before,\.dot\.done\{background:none;box-shadow:inset 0 0 0 1\.5px var\(--mute\)\}/);
  assert.match(css, /\.st\.wait:before,\.dot\.wait\{background:var\(--warn\)\}/);
  // Connected and signed in are not finished work: they keep a filled dot.
  assert.match(css, /\.st\.ok:before,\.dot\.ok\{background:var\(--ok\)\}/);
});
test('a passed check that is not merged yet does not look running or done', () => {
  assert.equal(statusKind('checked'), 'idle');
  assert.equal(statusKind('running'), 'work');
});
test('no style outside running state and the keyboard focus ring uses the teal', async () => {
  const used: string[] = [];
  for (const file of ['base.css', 'chat/chat.css', 'project/project.css', 'run/run.css', 'settings/settings.css', 'team/team.css']) {
    const text = (await readFile(new URL('../frontend/' + file, import.meta.url), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selector, body] of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) if (/var\(--onb?g?\)/.test(body!)) used.push(selector!.trim());
  }
  assert.deepEqual(used.sort(), ['.comp:has(textarea:focus)', '.prj-comp:has(textarea:focus)', '.prog.work i', '.st.work:before,.dot.work', ':focus-visible']);
});
