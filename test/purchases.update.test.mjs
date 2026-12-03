import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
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

/**
 * 基準進貨單：500 個 × 120.00 元/100 個 = 60000 分，
 * 貨款 60000 × 4.35 = 261000，運費 15000 → 總成本 276000、
 * 每個成本 552 分（整除，方便斷言）。
 */
function createBasePurchase(db, supplierId, productId) {
  return createPurchase(db, basePayload(
    supplierId,
    [{ product_id: productId, qty: 500, price_unit: '100pcs', unit_price_cny: 12000 }],
    { freight_twd: 15000 },
  ));
}

function count(db, table) {
  return Number(db.prepare(`select count(*) as c from ${table}`).get().c);
}

function getLotId(db, purchaseId) {
  return db.prepare(
    `select l.id
       from stock_lots l
       join purchase_items pi on pi.id = l.purchase_item_id
      where pi.purchase_id = ?
      order by l.id
      limit 1`,
  ).get(purchaseId).id;
}

/**
 * 直接以 SQL 模擬「已售出」：Task 6 尚未實作，這裡手動建立銷貨單、
 * 明細與批次分配，並扣減 qty_remaining。
 */
function seedSale(db, { customerId, productId, lotId, qty, unitCostTwd }) {
  const saleId = Number(db.prepare(
    `insert into sales
       (doc_no, customer_id, date, tax_rate, subtotal_twd, tax_twd, total_twd, cost_twd)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'S-20261203-01',
    customerId,
    '2026-12-03',
    0.05,
    qty * 1000,
    qty * 50,
    qty * 1050,
    qty * unitCostTwd,
  ).lastInsertRowid);

  const saleItemId = Number(db.prepare(
    `insert into sale_items
       (sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd)
     values (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    saleId,
    productId,
    qty,
    'pcs',
    1000,
    qty * 1000,
    qty * unitCostTwd,
  ).lastInsertRowid);

  db.prepare(
    `insert into sale_allocations (sale_item_id, lot_id, qty, unit_cost_twd)
     values (?, ?, ?, ?)`,
  ).run(saleItemId, lotId, qty, unitCostTwd);

  db.prepare('update stock_lots set qty_remaining = qty_remaining - ? where id = ?')
    .run(qty, lotId);

  return { saleId, saleItemId };
}

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('預期要拋出錯誤，但沒有');
}

test('can edit note and paid after the batch has been partially sold', () => {
  const { db, supplierId, customerId, productId } = setup();
  const created = createBasePurchase(db, supplierId, productId);
  const lotId = getLotId(db, created.id);
  seedSale(db, { customerId, productId, lotId, qty: 120, unitCostTwd: 552 });

  updatePurchase(db, created.id, { note: '客戶反映包裝破損，備註更正', paid: 1 });

  const { header, items } = getPurchase(db, created.id);
  assert.equal(header.note, '客戶反映包裝破損，備註更正');
  assert.equal(header.paid, 1);
  assert.equal(typeof header.paid_at, 'string');
  assert.ok(header.paid_at.length > 0);

  // 成本欄位與批次完全沒被動到。
  assert.equal(header.exchange_rate, 4.35);
  assert.equal(header.freight_twd, 15000);
  assert.equal(header.total_cost_twd, 276000);
  assert.equal(items[0].qty, 500);
  assert.equal(items[0].landed_unit_cost_twd, 552);
  assert.equal(items[0].lot.qty_remaining, 380);
  assert.equal(items[0].lot.unit_cost_twd, 552);

  // 付款狀態可以復原，paid_at 一併清空。
  updatePurchase(db, created.id, { paid: 0 });
  const after = getPurchase(db, created.id);
  assert.equal(after.header.paid, 0);
  assert.equal(after.header.paid_at, null);
  assert.equal(after.header.note, '客戶反映包裝破損，備註更正');
});

test('rejects changing items once the batch is partially sold, message names the sold qty', () => {
  const { db, supplierId, customerId, productId } = setup();
  const created = createBasePurchase(db, supplierId, productId);
  const lotId = getLotId(db, created.id);
  seedSale(db, { customerId, productId, lotId, qty: 120, unitCostTwd: 552 });

  const err = captureError(() => updatePurchase(db, created.id, {
    items: [{ product_id: productId, qty: 600, price_unit: '100pcs', unit_price_cny: 12000 }],
  }));

  assert.match(err.message, /已售出 120 個/);
  assert.match(err.message, /無法修改成本/);
  assert.equal(err.code, 'CONFLICT');

  // 其他成本欄位同樣被擋。
  const rateErr = captureError(() => updatePurchase(db, created.id, { exchange_rate: 4.5 }));
  assert.match(rateErr.message, /已售出 120 個/);
  assert.equal(rateErr.code, 'CONFLICT');

  const dateErr = captureError(() => updatePurchase(db, created.id, { date: '2026-12-05' }));
  assert.equal(dateErr.code, 'CONFLICT');

  // 原單與批次完全沒被動到。
  const { header, items } = getPurchase(db, created.id);
  assert.equal(header.exchange_rate, 4.35);
  assert.equal(header.date, '2026-12-03');
  assert.equal(header.total_cost_twd, 276000);
  assert.equal(items[0].qty, 500);
  assert.equal(items[0].lot.qty_remaining, 380);
  assert.equal(items[0].lot.unit_cost_twd, 552);
});

test('allows full edit while nothing has been sold and recomputes lot cost', () => {
  const { db, supplierId, productId } = setup();
  const created = createBasePurchase(db, supplierId, productId);
  const oldLotId = getLotId(db, created.id);

  updatePurchase(db, created.id, {
    date: '2026-12-10',
    freight_twd: 30000,
    items: [{ product_id: productId, qty: 600, price_unit: '100pcs', unit_price_cny: 12000 }],
  });

  // 72000 × 4.35 = 313200；313200 + 30000 = 343200；343200 / 600 = 572。
  const { header, items } = getPurchase(db, created.id);
  assert.equal(header.doc_no, 'P-20261203-01');
  assert.equal(header.date, '2026-12-10');
  assert.equal(header.subtotal_cny, 72000);
  assert.equal(header.tax_cny, 0);
  assert.equal(header.total_cny, 72000);
  assert.equal(header.freight_twd, 30000);
  assert.equal(header.total_cost_twd, 343200);
  assert.equal(header.paid, 0);

  assert.equal(items.length, 1);
  assert.equal(items[0].qty, 600);
  assert.equal(items[0].amount_cny, 72000);
  assert.equal(items[0].landed_unit_cost_twd, 572);
  assert.equal(items[0].lot.qty_in, 600);
  assert.equal(items[0].lot.qty_remaining, 600);
  assert.equal(items[0].lot.unit_cost_twd, 572);

  // 舊批次被刪、新批次重新建立並帶新進貨日。
  const newLotId = getLotId(db, created.id);
  assert.notEqual(newLotId, oldLotId);
  assert.equal(
    db.prepare('select received_date as d from stock_lots where id = ?').get(newLotId).d,
    '2026-12-10',
  );
  assert.equal(count(db, 'stock_lots'), 1);
  assert.equal(count(db, 'purchase_items'), 1);
});

test('delete removes purchase, items and lots when unsold', () => {
  const { db, supplierId, productId } = setup();
  const created = createBasePurchase(db, supplierId, productId);

  deletePurchase(db, created.id);

  assert.equal(count(db, 'purchases'), 0);
  assert.equal(count(db, 'purchase_items'), 0);
  assert.equal(count(db, 'stock_lots'), 0);

  const audit = db.prepare(
    `select record_id, before_json, after_json, table_name
       from audit_log
      where action = 'delete'`,
  ).all();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].table_name, 'purchases');
  assert.equal(audit[0].record_id, created.id);
  assert.equal(audit[0].after_json, null);

  const before = JSON.parse(audit[0].before_json);
  assert.equal(before.header.doc_no, 'P-20261203-01');
  assert.equal(before.header.total_cost_twd, 276000);
  assert.equal(before.items.length, 1);
  assert.equal(before.items[0].qty, 500);
  assert.equal(before.items[0].lot.unit_cost_twd, 552);

  assert.throws(() => getPurchase(db, created.id), /找不到進貨單/);
});

test('delete is refused when the batch is partially sold', () => {
  const { db, supplierId, customerId, productId } = setup();
  const created = createBasePurchase(db, supplierId, productId);
  const lotId = getLotId(db, created.id);
  seedSale(db, { customerId, productId, lotId, qty: 120, unitCostTwd: 552 });

  const err = captureError(() => deletePurchase(db, created.id));
  assert.match(err.message, /已售出 120 個/);
  assert.equal(err.code, 'CONFLICT');

  // 匯出的守門函式本身也要擋。
  const guardErr = captureError(() => assertPurchaseMutable(db, created.id));
  assert.match(guardErr.message, /已售出 120 個/);
  assert.equal(guardErr.code, 'CONFLICT');

  assert.equal(count(db, 'purchases'), 1);
  assert.equal(count(db, 'purchase_items'), 1);
  assert.equal(count(db, 'stock_lots'), 1);
  assert.equal(
    Number(db.prepare("select count(*) as c from audit_log where action = 'delete'").get().c),
    0,
  );
});

test('editing a purchase does not change existing sale allocations', () => {
  const { db, supplierId, customerId, productId } = setup();
  const created = createBasePurchase(db, supplierId, productId);
  const lotId = getLotId(db, created.id);
  const { saleItemId } = seedSale(db, {
    customerId, productId, lotId, qty: 120, unitCostTwd: 552,
  });

  const readAllocations = () => db.prepare(
    `select id, sale_item_id, lot_id, qty, unit_cost_twd
       from sale_allocations
      order by id`,
  ).all();

  const before = readAllocations();
  assert.equal(before.length, 1);

  updatePurchase(db, created.id, { note: '只改備註' });
  assert.deepEqual(readAllocations(), before);

  captureError(() => updatePurchase(db, created.id, {
    items: [{ product_id: productId, qty: 500, price_unit: '100pcs', unit_price_cny: 13000 }],
  }));
  assert.deepEqual(readAllocations(), before);

  const saleItem = db.prepare(
    'select amount_twd, cost_twd from sale_items where id = ?',
  ).get(saleItemId);
  assert.equal(saleItem.amount_twd, 120000);
  assert.equal(saleItem.cost_twd, 66240);

  const lot = db.prepare(
    'select qty_in, qty_remaining, unit_cost_twd from stock_lots where id = ?',
  ).get(lotId);
  assert.deepEqual(
    { qty_in: lot.qty_in, qty_remaining: lot.qty_remaining, unit_cost_twd: lot.unit_cost_twd },
    { qty_in: 500, qty_remaining: 380, unit_cost_twd: 552 },
  );
});
