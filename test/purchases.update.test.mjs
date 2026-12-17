import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createSale } from '../src/repo/sales.mjs';
import {
  createPurchase,
  getPurchase,
  updatePurchase,
  deletePurchase,
} from '../src/repo/purchases.mjs';
import { createStatement, setStatementStatus } from '../src/repo/statements.mjs';
import { deletePayment, listPayments } from '../src/repo/payments.mjs';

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
    import_mode: 'overseas',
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
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 }],
      { date: '2026-12-01' },
    ),
  );
  const p2 = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 12000 }],
      { date: '2026-12-02' },
    ),
  );

  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 20, avg_cost_milli: 11000000 },
  );

  deletePurchase(db, p2.id);

  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 10, avg_cost_milli: 10000000 },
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

test('delete blocked when replay would leave a historical sale without stock', () => {
  const { db, supplierId, customerId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 }],
      {},
    ),
  );
  createSale(db, {
    customer_id: customerId,
    date: '2026-12-04',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 6, price_unit: 'pcs', unit_price_twd: 10000 }],
  });

  const err = captureError(() => deletePurchase(db, created.id));
  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /庫存不足|無法/);

  // No partial write.
  assert.equal(count(db, 'purchases'), 1);
  assert.equal(count(db, 'purchase_items'), 1);
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 4, avg_cost_milli: 10000000 },
  );
  assert.equal(
    Number(db.prepare("select count(*) as c from audit_log where action = 'delete'").get().c),
    0,
  );
});

test('backdated cost edits and deletes recompute downstream sale costs', () => {
  const { db, supplierId, customerId, productId } = setup();
  const original = createPurchase(db, basePayload(supplierId, [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 },
  ], { date: '2026-12-01' }));
  createPurchase(db, basePayload(supplierId, [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 20000 },
  ], { date: '2026-12-02' }));
  createSale(db, {
    customer_id: customerId,
    date: '2026-12-03',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 30000 }],
  });

  updatePurchase(db, original.id, {
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 12000 }],
  });
  assert.equal(getSaleById(db).cost_twd, 80000);
  assert.equal(getProduct(db, productId).avg_cost_milli, 16000000);

  deletePurchase(db, original.id);
  assert.equal(getSaleById(db).cost_twd, 100000);
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 5, avg_cost_milli: 20000000 },
  );
});

test('purchase replay cannot change the cost of a sale in a locked statement period', () => {
  const { db, supplierId, customerId, productId } = setup();
  createPurchase(db, basePayload(supplierId, [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 },
  ], { date: '2026-12-01' }));
  createSale(db, {
    customer_id: customerId,
    date: '2026-12-02',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 10000 }],
  });
  const statementId = createStatement(db, {
    type: 'customer',
    party_id: customerId,
    period_start: '2026-12-01',
    period_end: '2026-12-31',
    label: '2026-12 月結',
  });
  setStatementStatus(db, statementId, 'issued');

  assert.throws(() => createPurchase(db, basePayload(supplierId, [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 20000 },
  ], { date: '2026-12-01' })), (err) => err.code === 'LOCKED');
  assert.equal(count(db, 'purchases'), 1);
  assert.equal(getProduct(db, productId).stock_qty, 5);
  assert.equal(db.prepare('select cost_twd from sales').get().cost_twd, 50000);
});

function getSaleById(db) {
  return db.prepare('select cost_twd from sales').get();
}

test('edit cost-affecting fields recalculates avg correctly', () => {
  const { db, supplierId, productId } = setup();
  createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 }],
      { date: '2026-12-01' },
    ),
  );
  const p2 = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 12000 }],
      { date: '2026-12-02' },
    ),
  );
  assert.equal(getProduct(db, productId).avg_cost_milli, 11000000);

  // Change second purchase from 10@12000 to 10@14000. New avg should be 12000.
  updatePurchase(db, p2.id, {
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 14000 }],
  });

  const product = getProduct(db, productId);
  assert.equal(product.stock_qty, 20);
  assert.equal(product.avg_cost_milli, 12000000);

  const { header, items } = getPurchase(db, p2.id);
  assert.equal(header.total_cost_twd, 140000);
  assert.equal(items[0].landed_unit_cost_milli, 14000000);
});

test('edit item note allowed even when stock low', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000, note: '舊備註' }],
      {},
    ),
  );

  db.prepare('update products set stock_qty = 0 where id = ?').run(productId);

  updatePurchase(db, created.id, {
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000, note: '新備註' }],
  });

  const { header, items } = getPurchase(db, created.id);
  assert.equal(items[0].note, '新備註');
  assert.equal(header.total_cost_twd, 100000);
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 0, avg_cost_milli: 10000000 },
  );
});

test('edit non-cost fields allowed even when stock low', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 }],
      {},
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
  assert.equal(product.avg_cost_milli, 10000000);

  // D10：有付款紀錄不能直接標記未付款，須刪除付款紀錄。
  assert.throws(() => updatePurchase(db, created.id, { paid: 0 }), /付款紀錄/);
  for (const pay of listPayments(db, 'purchase', created.id)) deletePayment(db, pay.id);
  const after = getPurchase(db, created.id);
  assert.equal(after.header.paid, 0);
  assert.equal(after.header.paid_at, null);
  assert.equal(after.header.note, '備註更新');
});

test('deleting a multi-line purchase replays the remaining timeline', () => {
  const { db, supplierId, productId } = setup();
  // Seed base stock: 1@10
  createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 10 }],
      { date: '2026-12-01' },
    ),
  );
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 1, avg_cost_milli: 10000 },
  );

  // Purchase with 2 lines same product in order: L1=+1@20分, L2=+1@11分（毫分精確，M4）
  // After L1: qty 2, avg (10000+20000)/2=15000 毫分
  // After L2: qty 3, avg roundHalfUp((30000+11000)/3)=13667 毫分（舊整數分捨入為 14 分）
  const p2 = createPurchase(
    db,
    basePayload(
      supplierId,
      [
        { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 20 },
        { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 11 },
      ],
      { date: '2026-12-02' },
    ),
  );
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 3, avg_cost_milli: 13667 }, // (30000+11000)÷3=13666.67→13667 毫分
  );

  // Deleting p2 replays the remaining dated purchase history.
  deletePurchase(db, p2.id);
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 1, avg_cost_milli: 10000 },
  );
});


test('deleting the only purchase rebuilds zero stock and zero average cleanly', () => {
  const { db, supplierId, productId } = setup();
  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 3 }],
      { tax_rate: 0, tax_in_cost: false, customs_duty_twd: 0, freight_twd: 0 },
    ),
  );

  deletePurchase(db, created.id);

  const product = getProduct(db, productId);
  assert.equal(product.stock_qty, 0);
  assert.equal(product.avg_cost_milli, 0);
});
