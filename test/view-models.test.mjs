import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProductRows } from '../public/views/products.js';
import { buildPurchaseTotals, validatePurchaseForm } from '../public/views/purchases.js';

test('buildProductRows marks low stock with a warning flag', () => {
  const rows = buildProductRows([{ id: 1, name: 'O-Ring', stock_qty: 80, safety_stock: 100 }]);
  assert.equal(rows[0].isLow, true);
});

test('buildProductRows shows 0 stock without crashing when there are no lots', () => {
  const rows = buildProductRows([{ id: 1, stock_qty: 0, safety_stock: 0 }]);
  assert.equal(rows[0].stockText, '0');
  assert.equal(rows[0].isLow, false);
});

test('rows sort by stock ascending when requested', () => {
  const rows = buildProductRows(
    [
      { id: 1, name: 'A', stock_qty: 50, safety_stock: 10 },
      { id: 2, name: 'B', stock_qty: 10, safety_stock: 10 },
      { id: 3, name: 'C', stock_qty: 100, safety_stock: 10 },
    ],
    { sortBy: 'stock_qty', sortDir: 'asc' }
  );
  assert.equal(rows[0].id, 2);
  assert.equal(rows[1].id, 1);
  assert.equal(rows[2].id, 3);
});

test('rows sort by stock descending when requested', () => {
  const rows = buildProductRows(
    [
      { id: 1, name: 'A', stock_qty: 50, safety_stock: 10 },
      { id: 2, name: 'B', stock_qty: 10, safety_stock: 10 },
    ],
    { sortBy: 'stock_qty', sortDir: 'desc' }
  );
  assert.equal(rows[0].id, 1);
  assert.equal(rows[1].id, 2);
});

test('buildProductRows handles missing stock_qty safely', () => {
  const rows = buildProductRows([{ id: 1, name: 'A' }]);
  assert.equal(rows[0].stock_qty, 0);
  assert.equal(rows[0].stockText, '0');
});

test('buildProductRows preserves product fields', () => {
  const rows = buildProductRows([{
    id: 7, name: 'UN 27*35*5', spec: 'UN', material: 'PU',
    stock_qty: 420, safety_stock: 100, note: '常用',
  }]);
  assert.equal(rows[0].name, 'UN 27*35*5');
  assert.equal(rows[0].spec, 'UN');
  assert.equal(rows[0].material, 'PU');
  assert.equal(rows[0].isLow, false);
  assert.equal(rows[0].note, '常用');
});

test('buildPurchaseTotals matches the spec example exactly', () => {
  const t = buildPurchaseTotals({
    exchange_rate: 4.35, tax_rate: 0, tax_in_cost: false,
    customs_duty_twd: 30000, freight_twd: 15000,
    items: [{ qty: 500, unit_price_cny: 12000, price_unit: '100pcs' }],
  });
  assert.equal(t.subtotal_cny, 60000);
  assert.equal(t.total_cost_twd, 306000);
});

test('buildPurchaseTotals adds tax into cost when tax_in_cost is true', () => {
  const t = buildPurchaseTotals({ exchange_rate: 4.3, tax_rate: 0.05, tax_in_cost: true,
    customs_duty_twd: 0, freight_twd: 0, items: [{ qty: 100, unit_price_cny: 100, price_unit: 'pcs' }] });
  // subtotal 10000, tax 500 → overhead 500*4.3 = 2150
  assert.equal(t.total_cost_twd, 10000 * 4.3 + 2150);
});

test('form rejects a line with qty 0 before sending', () => {
  const result = validatePurchaseForm({ items: [{ qty: 0 }] });
  assert.equal(result.ok, false);
});

test('form rejects negative unit price', () => {
  const result = validatePurchaseForm({ items: [{ qty: 10, unit_price_cny: -5 }] });
  assert.equal(result.ok, false);
});

test('form rejects exchange_rate <= 0', () => {
  const result = validatePurchaseForm({ exchange_rate: 0, items: [{ qty: 10, unit_price_cny: 100 }] });
  assert.equal(result.ok, false);
});

test('form accepts valid purchase', () => {
  const result = validatePurchaseForm({
    supplier_id: 1,
    date: '2026-12-03',
    exchange_rate: 4.35,
    items: [{ product_id: 1, qty: 10, unit_price_cny: 1000, price_unit: 'pcs' }],
  });
  assert.equal(result.ok, true);
});
