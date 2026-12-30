import {subtotal} from '../price/index.mjs';

export function totalAmount(items) {
  return subtotal(items);
}

// Missing feature: return {itemCount, total, text} where itemCount is total qty,
// total is subtotal(items), and text is `${itemCount} items: ${total} ${currency}`.
export function summarizeOrder(items, currency = 'KRW') {
  return {itemCount: 0, total: subtotal(items), text: ''};
}
