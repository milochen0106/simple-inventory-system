import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import {
  createPurchase,
  getPurchase,
  updatePurchase,
  deletePurchase,
  assertPurchaseMutable,
} from '../src/repo/purchases.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', {
    name: '義烏供應商',
    payment_type: 'monthly',
  });
  const customerId = createParty(db, 'customer', { name: '台中客戶' });
  const productId = createProduct(db, { name: 'O-Ring', spec: '20*30*4' });
  return { db, supplierId, customerId, productId };
}

function basePayload(supplierId, items, overrides = {}) {
  return {
    supplier_id: supplierId,
    date: '2026-12-03',
    exchange_rate: 4.35,
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: 0,
    freight_twd: 0,
    note: '',
    items,
    ...overrides,
  };
}

function count(db, table) {
  return Number(db.prepare(`select count(*) as c from ${table}`).get().c);
}

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('預期要拋出錯誤，但沒有');
}

test('delete purchase with unsold stock restores previous stock/avg', () => {
  const { db, supplierId, productId } = setup();

  createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 10000 }],
      { exchange_rate: 1, date: '2026-12-01' },
    ),
  );
  const p2 = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 12000 }],
      { exchange_rate: 1, date: '2026-12-02' },
    ),
  );

  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_twd: p.avg_cost_twd }))(getProduct(db, productId)),
    { stock_qty: 20, avg_cost_twd: 11000 },
  );

  deletePurchase(db, p2.id);

  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_twd: p.avg_cost_twd }))(getProduct(db, productId)),
    { stock_qty: 10, avg_cost_twd: 10000 },
  );
  assert.equal(count(db, 'purchases'), 1);
  assert.equal(count(db, 'purchase_items'), 1);

  const audit = db.prepare(
    "select record_id, before_json, after_json, action, table_name from audit_log where action = 'delete'",
  ).all();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].table_name, 'purchases');
  assert.equal(audit[0].record_id, p2.id);
  assert.equal(audit[0].after_json, null);
  const before = JSON.parse(audit[0].before_json);
  assert.equal(before.header.id, p2.id);
  assert.equal(before.items.length, 1);
  assert.equal(before.items[0].qty, 10);
});

test('delete blocked when stock already sold below required qty', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 10000 }],
      { exchange_rate: 1 },
    ),
  );

  // Simulate sold 6 units: only 4 remain, cannot reverse 10.
  db.prepare('update products set stock_qty = 4 where id = ?').run(productId);

  const err = captureError(() => deletePurchase(db, created.id));
  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /庫存不足|無法/);

  // No partial write.
  assert.equal(count(db, 'purchases'), 1);
  assert.equal(count(db, 'purchase_items'), 1);
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_twd: p.avg_cost_twd }))(getProduct(db, productId)),
    { stock_qty: 4, avg_cost_twd: 10000 },
  );
  assert.equal(
    Number(db.prepare("select count(*) as c from audit_log where action = 'delete'").get().c),
    0,
  );
});

test('edit cost-affecting fields recalculates avg correctly', () => {
  const { db, supplierId, productId } = setup();
  createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 10000 }],
      { exchange_rate: 1, date: '2026-12-01' },
    ),
  );
  const p2 = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 12000 }],
      { exchange_rate: 1, date: '2026-12-02' },
    ),
  );
  assert.equal(getProduct(db, productId).avg_cost_twd, 11000);

  // Change second purchase from 10@12000 to 10@14000. New avg should be 12000.
  updatePurchase(db, p2.id, {
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 14000 }],
  });

  const product = getProduct(db, productId);
  assert.equal(product.stock_qty, 20);
  assert.equal(product.avg_cost_twd, 12000);

  const { header, items } = getPurchase(db, p2.id);
  assert.equal(header.total_cost_twd, 140000);
  assert.equal(items[0].landed_unit_cost_twd, 14000);
});

test('edit item note allowed even when stock low', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 10000, note: '舊備註' }],
      { exchange_rate: 1 },
    ),
  );

  db.prepare('update products set stock_qty = 0 where id = ?').run(productId);

  updatePurchase(db, created.id, {
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 10000, note: '新備註' }],
  });

  const { header, items } = getPurchase(db, created.id);
  assert.equal(items[0].note, '新備註');
  assert.equal(header.total_cost_twd, 100000);
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_twd: p.avg_cost_twd }))(getProduct(db, productId)),
    { stock_qty: 0, avg_cost_twd: 10000 },
  );
});

test('edit non-cost fields allowed even when stock low', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 10000 }],
      { exchange_rate: 1 },
    ),
  );

  // Simulate all sold.
  db.prepare('update products set stock_qty = 0 where id = ?').run(productId);

  updatePurchase(db, created.id, { note: '備註更新', paid: 1 });

  const { header } = getPurchase(db, created.id);
  assert.equal(header.note, '備註更新');
  assert.equal(header.paid, 1);
  assert.equal(typeof header.paid_at, 'string');
  assert.ok(header.paid_at.length > 0);

  // Cost/stock untouched.
  assert.equal(header.total_cost_twd, 100000);
  const product = getProduct(db, productId);
  assert.equal(product.stock_qty, 0);
  assert.equal(product.avg_cost_twd, 10000);

  // Can toggle paid back.
  updatePurchase(db, created.id, { paid: 0 });
  const after = getPurchase(db, created.id);
  assert.equal(after.header.paid, 0);
  assert.equal(after.header.paid_at, null);
  assert.equal(after.header.note, '備註更新');
});

test('same-product multi-line reversal in reverse order', () => {
  const { db, supplierId, productId } = setup();
  // Seed base stock: 1@10
  createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_cny: 10 }],
      { exchange_rate: 1, date: '2026-12-01' },
    ),
  );
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_twd: p.avg_cost_twd }))(getProduct(db, productId)),
    { stock_qty: 1, avg_cost_twd: 10 },
  );

  // Purchase with 2 lines same product in order: L1=+1@20, L2=+1@11
  // After L1: qty 2, avg roundHalfUp((10+20)/2)=15
  // After L2: qty 3, avg roundHalfUp((30+11)/3)=14
  const p2 = createPurchase(
    db,
    basePayload(
      supplierId,
      [
        { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_cny: 20 },
        { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_cny: 11 },
      ],
      { exchange_rate: 1, date: '2026-12-02' },
    ),
  );
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_twd: p.avg_cost_twd }))(getProduct(db, productId)),
    { stock_qty: 3, avg_cost_twd: 14 },
  );

  // Delete p2: must reverse in reverse order (L2 then L1)
  // L2: remain 2, avg roundHalfUp((42-11)/2)=16
  // L1: remain 1, avg roundHalfUp((32-20)/1)=12
  deletePurchase(db, p2.id);
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_twd: p.avg_cost_twd }))(getProduct(db, productId)),
    { stock_qty: 1, avg_cost_twd: 12 },
  );
});

test('cost-affecting edit blocked when stock already sold below required qty', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 10000 }],
      { exchange_rate: 1 },
    ),
  );
  db.prepare('update products set stock_qty = 3 where id = ?').run(productId);

  const err = captureError(() => updatePurchase(db, created.id, {
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 9000 }],
  }));
  assert.equal(err.code, 'CONFLICT');

  const { header } = getPurchase(db, created.id);
  assert.equal(header.total_cost_twd, 100000);
  assert.equal(getProduct(db, productId).stock_qty, 3);
});

test('assertPurchaseMutable rejects when stock insufficient for reversal', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 10000 }],
      { exchange_rate: 1 },
    ),
  );
  db.prepare('update products set stock_qty = 2 where id = ?').run(productId);

  const err = captureError(() => assertPurchaseMutable(db, created.id));
  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /庫存不足|無法/);
});

test('reversal guard rejects negative remain_avg with CONFLICT and rollback', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_cny: 10000 }],
      { exchange_rate: 1 },
    ),
  );

  // Construct inconsistent state: remain_qty=1 but remain_avg would be
  // roundHalfUp((11*50 - 10*100)/1) = -450.
  db.prepare('update products set stock_qty = 11, avg_cost_twd = 50 where id = ?').run(productId);

  const before = getPurchase(db, created.id);
  const err = captureError(() => deletePurchase(db, created.id));
  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /移動平均成本異常|回滾/);

  // Rollback: purchase and product state unchanged.
  const after = getPurchase(db, created.id);
  assert.deepEqual(after.header, before.header);
  assert.deepEqual(after.items, before.items);
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_twd: p.avg_cost_twd }))(getProduct(db, productId)),
    { stock_qty: 11, avg_cost_twd: 50 },
  );
});

test('reversal tolerates tiny negative floating-point remain_avg as zero', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 0.1, price_unit: 'pcs', unit_price_cny: 3 }],
      { exchange_rate: 1, tax_rate: 0, tax_in_cost: false, customs_duty_twd: 0, freight_twd: 0 },
    ),
  );

  // Construct boundary state: (0.3*1 - 0.1*3) / (0.3-0.1) yields a tiny negative
  // float due to IEEE-754 representation; mathematically it is 0.
  db.prepare(
    'update purchase_items set landed_unit_cost_twd = 3 where purchase_id = ?',
  ).run(created.id);
  db.prepare(
    'update products set stock_qty = 0.3, avg_cost_twd = 1 where id = ?',
  ).run(productId);

  deletePurchase(db, created.id);

  const product = getProduct(db, productId);
  assert.ok(Math.abs(product.stock_qty - 0.2) < 1e-9);
  assert.equal(product.avg_cost_twd, 0);
});
