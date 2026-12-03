import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProductRows } from '../public/views/products.js';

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
