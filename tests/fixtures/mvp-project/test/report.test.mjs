import test from 'node:test';
import assert from 'node:assert/strict';
import {totalAmount, summarizeOrder} from '../src/report/index.mjs';

test('totalAmount delegates to price.subtotal', () => {
  assert.equal(totalAmount([{unitPrice: 1000, qty: 2}, {unitPrice: 500, qty: 1}]), 2500);
});

test('summarizeOrder formats item count, total and currency', () => {
  assert.deepEqual(
    summarizeOrder([{name: 'pen', unitPrice: 1000, qty: 2}, {name: 'book', unitPrice: 500, qty: 1}]),
    {itemCount: 3, total: 2500, text: '3 items: 2500 KRW'},
  );
  assert.deepEqual(
    summarizeOrder([], 'USD'),
    {itemCount: 0, total: 0, text: '0 items: 0 USD'},
  );
});
