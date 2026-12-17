import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { createSale } from '../src/repo/sales.mjs';
import { createStatement, setStatementStatus } from '../src/repo/statements.mjs';
import {
  createInventoryAdjustment,
  deleteInventoryAdjustment,
  getInventoryAdjustment,
  listInventoryAdjustments,
  updateInventoryAdjustment,
} from '../src/repo/inventory-adjustments.mjs';

function setup() {
  const db = openDb();
  const productId = createProduct(db, { name: 'O-Ring', spec: '10*2' });
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  return { db, productId, supplierId, customerId };
}

function purchase(db, supplierId, productId, date, qty, cost) {
  return createPurchase(db, {
    supplier_id: supplierId,
    date,
    import_mode: 'overseas',
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [{ product_id: productId, qty, price_unit: 'pcs', unit_price_twd: cost }],
  });
}

function adjustment(db, productId, date, qtyDelta, unitCost, reason = 'count') {
  return createInventoryAdjustment(db, {
    product_id: productId,
    date,
    qty_delta: qtyDelta,
    unit_cost_milli: unitCost,
    reason,
    note: '盤點調整',
  });
}

test('opening adjustment adds stock at a supplied unit cost and is listed in history', () => {
  const { db, productId } = setup();
  const created = adjustment(db, productId, '2026-12-01', 10, 15000000, 'opening'); // 單位成本 15000 分 = 15000000 毫分
  assert.equal(created.doc_no, 'A20261201-001');
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 10, avg_cost_milli: 15000000 },
  );
  assert.equal(getInventoryAdjustment(db, created.id).reason, 'opening');
  assert.equal(listInventoryAdjustments(db, { product_id: productId }).length, 1);
  assert.equal(db.prepare("select action from audit_log where table_name='inventory_adjustments'").get().action, 'create');
});

test('positive and negative adjustments replay chronologically without changing average on removal', () => {
  const { db, productId } = setup();
  purchase(db, setupSupplier(db), productId, '2026-12-01', 10, 10000);
  const negative = adjustment(db, productId, '2026-12-02', -2, null);
  adjustment(db, productId, '2026-12-03', 10, 20000000); // 20000 分 = 20000000 毫分
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 18, avg_cost_milli: 15555556 }, // (8×10000000+10×20000000)÷18=15555.556 分→15555556 毫分
  );
  assert.equal(getInventoryAdjustment(db, negative.id).qty_delta, -2);
});

function setupSupplier(db) {
  return createParty(db, 'supplier', { name: '進貨來源' });
}

test('negative adjustment cannot create historical negative stock and rolls back', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-12-01', 10, 10000);
  createSale(db, {
    customer_id: customerId,
    date: '2026-12-03',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 8, price_unit: 'pcs', unit_price_twd: 20000 }],
  });
  assert.throws(() => adjustment(db, productId, '2026-12-02', -5, null), (err) => err.code === 'CONFLICT');
  assert.equal(db.prepare('select count(*) c from inventory_adjustments').get().c, 0);
  assert.equal(getProduct(db, productId).stock_qty, 2);
});

test('adjustment edit and delete replay later sale costs and audit before/after', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-12-01', 10, 10000);
  const sale = createSale(db, {
    customer_id: customerId,
    date: '2026-12-04',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 2, price_unit: 'pcs', unit_price_twd: 20000 }],
  });
  const adj = adjustment(db, productId, '2026-12-02', 10, 20000000);
  assert.equal(db.prepare('select cost_twd from sales where id=?').get(sale.id).cost_twd, 30000);
  updateInventoryAdjustment(db, adj.id, { qty_delta: 10, unit_cost_milli: 30000000 });
  assert.equal(db.prepare('select cost_twd from sales where id=?').get(sale.id).cost_twd, 40000);
  deleteInventoryAdjustment(db, adj.id);
  assert.equal(db.prepare('select cost_twd from sales where id=?').get(sale.id).cost_twd, 20000);
  const updates = db.prepare("select before_json, after_json from audit_log where action='update' and table_name='inventory_adjustments'").get();
  assert.equal(JSON.parse(updates.before_json).unit_cost_milli, 20000000);
  assert.equal(JSON.parse(updates.after_json).unit_cost_milli, 30000000);
});

test('adjustment in a locked period is rejected 409 PERIOD_LOCKED with period and statement', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-12-01', 10, 10000);
  createSale(db, {
    customer_id: customerId,
    date: '2026-12-03',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 2, price_unit: 'pcs', unit_price_twd: 20000 }],
  });
  const statementId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-12-01', period_end: '2026-12-31',
  });
  setStatementStatus(db, statementId, 'issued');
  assert.throws(() => adjustment(db, productId, '2026-12-02', 10, 20000000), (err) => {
    assert.equal(err.code, 'PERIOD_LOCKED');
    assert.equal(err.details.period_start, '2026-12-01');
    assert.equal(err.details.period_end, '2026-12-31');
    assert.equal(err.details.statement_status, 'issued');
    assert.match(err.details.doc_no, /ST202612-C-001/);
    return true;
  });
  assert.equal(db.prepare('select count(*) c from inventory_adjustments').get().c, 0);
  assert.equal(getProduct(db, productId).stock_qty, 8);
});

test('adjustment requires non-zero qty and unit cost for positive qty', () => {
  const { db, productId } = setup();
  assert.throws(() => adjustment(db, productId, '2026-12-01', 0, 100), /不可為 0/);
  assert.throws(() => adjustment(db, productId, '2026-12-01', 1, null), /單位成本/);
});
