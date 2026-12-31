// What the usage icons may claim: unknown stays unknown, and no owner's logo is in the repository.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readdirSync} from 'node:fs';
import type {AccountView, AccountWindow} from '../shared/app-api.js';
import {clockText, fit, left, level, readTime, shown} from '../frontend/usage/logic.js';
import {LOGOS} from '../frontend/usage/logos.js';

const now = new Date(2027, 0, 1, 12, 0).getTime(), iso = (at: number) => new Date(at).toISOString();
const window = (usedPercent: number, until = now + 3600_000, readAt = now): AccountWindow =>
  ({usedPercent, resetsAt: iso(until), validUntil: iso(until), readAt: iso(readAt)});

test('percent left is unknown without a reading that still counts, and never rounds up', () => {
  assert.equal(left(null, now), null);
  assert.equal(left({readAt: iso(now)}, now), null);
  assert.equal(left(window(40, now), now), null, 'the reset time passed since the server answered');
  assert.equal(left(window(0), now), 100);
  assert.equal(left(window(70.00000000000001), now), 30);
  assert.equal(left(window(79.5), now), 20);
  assert.equal(left(window(100), now), 0);
  assert.deepEqual([21, 20, 6, 5, 0].map(level), ['normal', 'warn', 'warn', 'bad', 'bad']);
});

test('of two limits the one with less left is shown, as a whole', () => {
  const view = (first: [AccountWindow, AccountWindow], second: [AccountWindow, AccountWindow]): AccountView =>
    ({number: 1, label: '이 PC', inUse: false,
      limits: [{name: 'first', fivehour: first[0], weekly: first[1]}, {name: 'second', fivehour: second[0], weekly: second[1]}]});
  assert.equal(shown(view([window(10), window(10)], [window(20), window(5)]), now).name, 'second');
  assert.equal(shown(view([window(10), window(99)], [window(50), window(5)]), now).name, 'first');
  assert.equal(shown(view([null, null], [window(1), null]), now).name, 'second', 'a known one before an unknown one');
  assert.equal(shown(view([null, null], [null, null]), now).name, 'first');
  assert.deepEqual(shown(undefined, now), {fivehour: null, weekly: null}, 'an AI without a login has no windows');
});

test('up to four fit as listed; with more, the four with the least left come first', () => {
  const same = (n: number) => n;
  assert.deepEqual(fit([9, 1, 5, 3], same), {rows: [9, 1, 5, 3], hidden: 0});
  assert.deepEqual(fit([Infinity, 72, 0, Infinity, 18, 4, 94, 50], same), {rows: [0, 4, 18, 50], hidden: 4});
  assert.deepEqual(fit([Infinity, 72, Infinity, Infinity, Infinity], same).rows.slice(0, 2), [72, Infinity]);
});

test('a reading says its oldest time, and a reset on another day says the date', () => {
  assert.equal(readTime({fivehour: window(1, now + 1, now - 5000), weekly: window(1, now + 1, now - 9000)}), now - 9000);
  assert.equal(readTime({fivehour: {readAt: iso(now - 1)}, weekly: null}), now - 1);
  assert.equal(readTime({fivehour: null, weekly: null}), null);
  assert.equal(clockText(iso(new Date(2027, 0, 1, 16, 40).getTime()), now, 'ko'), '16:40');
  assert.match(clockText(iso(new Date(2027, 0, 3, 9, 5).getTime()), now, 'ko'), /1월 3일.*09:05/);
  assert.match(clockText(iso(new Date(2027, 0, 3, 9, 5).getTime()), now, 'en'), /Jan 3.*09:05/);
});

test('no logo ships until the user decides: the table is empty and there is no picture beside it', () => {
  assert.deepEqual(LOGOS, {});
  const folder = new URL('../frontend/usage/', import.meta.url);
  assert.equal(existsSync(new URL('logos/', folder)), false);
  assert.deepEqual(readdirSync(folder).filter(name => /\.(svg|png|jpe?g|webp|ico|md)$/i.test(name)), []);
});
