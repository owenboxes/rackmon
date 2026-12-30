import test from 'node:test';
import assert from 'node:assert/strict';
import {subtotal, applyDiscount} from '../src/price/index.mjs';

test('subtotal sums unitPrice * qty', () => {
  assert.equal(subtotal([{unitPrice: 1000, qty: 2}, {unitPrice: 500, qty: 1}]), 2500);
  assert.equal(subtotal([]), 0);
});

test('applyDiscount deducts percentage and validates inputs', () => {
  assert.equal(applyDiscount(1000, 10), 900);
  assert.equal(applyDiscount(1000, 0), 1000);
  assert.equal(applyDiscount(1000, 50), 500);
  assert.equal(applyDiscount(1000, 100), 0);
  assert.throws(() => applyDiscount(1000, -1), RangeError);
  assert.throws(() => applyDiscount(1000, 101), RangeError);
  assert.throws(() => applyDiscount(-100, 10), RangeError);
});
