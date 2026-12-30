export function subtotal(items) {
  return items.reduce((sum, item) => sum + item.unitPrice * item.qty, 0);
}

// Missing feature: apply percent discount (0..100), rounded to integer.
// Throw RangeError if amount < 0 or percent < 0 or percent > 100.
export function applyDiscount(amount, percent) {
  return amount;
}
