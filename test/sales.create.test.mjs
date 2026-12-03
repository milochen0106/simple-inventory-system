import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import {
  availableStock,
  createSale,
  getSale,
  listSales,
} from '../src/repo/sales.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '義烏供應商' });
  const customerId = createParty(db, 'customer', { name: '台中客戶' });
  const productId = createProduct(db, {
    name: 'UN 27*35*5',
    material: 'PU',
    price_unit: 'pcs',
  });
  return { db, supplierId, customerId, productId };
}

/** 建立一筆進貨，換算成「每 100 個」單價；overhead 全部放在關稅。 */
function receiveLot(db, supplierId, productId, {
  date,
  qty,
  unitPriceCny,
  overhead = 0,
}) {
  return createPurchase(db, {
    supplier_id: supplierId,
    date,
    exchange_rate: 4.35,
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: overhead,
    freight_twd: 0,
    items: [
      {
        product_id: productId,
        qty,
        price_unit: '100pcs',
        unit_price_cny: unitPriceCny,
      },
    ],
  });
}

/**
 * 兩個批次：A 2026-10-08 500 個 @612、B 2026-11-18 300 個 @655。
 * 成本推導：A (60000×4.35 + 45000)/500 = 612；B (45000×4.35 + 750)/300 = 655。
 */
function twoLots(db, supplierId, productId) {
  receiveLot(db, supplierId, productId, {
    date: '2026-10-08',
    qty: 500,
    unitPriceCny: 12000,
    overhead: 45000,
  });
  receiveLot(db, supplierId, productId, {
    date: '2026-11-18',
    qty: 300,
    unitPriceCny: 15000,
    overhead: 750,
  });

  const lots = db.prepare(
    'select id, received_date, unit_cost_twd from stock_lots order by received_date, id',
  ).all();
  assert.deepEqual(lots.map((lot) => lot.unit_cost_twd), [612, 655]);
  return lots;
}

function payload(customerId, items, overrides = {}) {
  return {
    customer_id: customerId,
    date: '2026-12-03',
    tax_rate: 0.05,
    note: '',
    items,
    ...overrides,
  };
}

function count(db, table) {
  return Number(db.prepare(`select count(*) as c from ${table}`).get().c);
}

function remaining(db, lotId) {
  return Number(
    db.prepare('select qty_remaining from stock_lots where id = ?').get(lotId)
      .qty_remaining,
  );
}

function lotSnapshot(db) {
  return db.prepare('select id, qty_remaining from stock_lots order by id').all();
}

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return assert.fail('預期會丟出錯誤，但沒有');
}

test('deducts stock and records allocations from the oldest lot first', () => {
  const { db, supplierId, customerId, productId } = setup();
  const [lotA, lotB] = twoLots(db, supplierId, productId);

  assert.deepEqual(availableStock(db, productId), { total: 800, lots: 2 });

  const created = createSale(db, payload(customerId, [
    { product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 800 },
  ]));

  assert.equal(created.doc_no, 'S-20261203-01');

  const { header, items } = getSale(db, created.id);
  assert.equal(header.doc_no, 'S-20261203-01');
  assert.equal(header.customer_name, '台中客戶');
  assert.equal(header.paid, 0);
  assert.equal(header.subtotal_twd, 96000);
  assert.equal(header.tax_twd, 4800);
  assert.equal(header.total_twd, 100800);
  assert.equal(header.cost_twd, 73440);

  assert.equal(items.length, 1);
  assert.equal(items[0].amount_twd, 96000);
  assert.equal(items[0].cost_twd, 73440);
  assert.deepEqual(items[0].allocations, [
    { lot_id: lotA.id, received_date: '2026-10-08', qty: 120, unit_cost_twd: 612 },
  ]);

  assert.equal(remaining(db, lotA.id), 380);
  assert.equal(remaining(db, lotB.id), 300);
  assert.deepEqual(availableStock(db, productId), { total: 680, lots: 2 });

  const rows = listSales(db, { customer_id: customerId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].doc_no, 'S-20261203-01');
  assert.equal(rows[0].customer_name, '台中客戶');
  assert.equal(rows[0].item_count, 1);
  assert.equal(rows[0].total_twd, 100800);
});

test('spans multiple lots when the first lot is not enough', () => {
  const { db, supplierId, customerId, productId } = setup();
  const [lotA, lotB] = twoLots(db, supplierId, productId);

  const created = createSale(db, payload(customerId, [
    { product_id: productId, qty: 600, price_unit: 'pcs', unit_price_twd: 800 },
  ]));

  const { header, items } = getSale(db, created.id);
  assert.equal(header.subtotal_twd, 480000);
  assert.equal(header.cost_twd, 371500);
  assert.equal(items[0].cost_twd, 371500);

  assert.equal(items[0].allocations.length, 2);
  assert.deepEqual(
    items[0].allocations.map((alloc) => ({
      lot_id: alloc.lot_id,
      qty: alloc.qty,
      unit_cost_twd: alloc.unit_cost_twd,
    })),
    [
      { lot_id: lotA.id, qty: 500, unit_cost_twd: 612 },
      { lot_id: lotB.id, qty: 100, unit_cost_twd: 655 },
    ],
  );

  assert.equal(remaining(db, lotA.id), 0);
  assert.equal(remaining(db, lotB.id), 200);
  assert.deepEqual(availableStock(db, productId), { total: 200, lots: 1 });
});

test('rejects the whole document when two lines of the same product exceed stock', () => {
  const { db, supplierId, customerId, productId } = setup();
  receiveLot(db, supplierId, productId, {
    date: '2026-10-08',
    qty: 420,
    unitPriceCny: 10000,
  });

  const err = captureError(() => createSale(db, payload(customerId, [
    { product_id: productId, qty: 400, price_unit: 'pcs', unit_price_twd: 800 },
    { product_id: productId, qty: 400, price_unit: 'pcs', unit_price_twd: 800 },
  ])));

  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /庫存不足/);
  assert.match(err.message, /需要 800 個/);
  assert.match(err.message, /現有 420 個/);
  assert.ok(err.message.includes('「UN 27*35*5（PU）」'));
  assert.deepEqual(err.details, [
    {
      product_id: productId,
      product_name: 'UN 27*35*5',
      need: 800,
      have: 420,
    },
  ]);

  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
  assert.equal(count(db, 'sale_allocations'), 0);
});

test('rejects when total stock is insufficient and reports the shortfall', () => {
  const { db, supplierId, customerId, productId } = setup();
  twoLots(db, supplierId, productId);

  const err = captureError(() => createSale(db, payload(customerId, [
    { product_id: productId, qty: 9999, price_unit: 'pcs', unit_price_twd: 800 },
  ])));

  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /需要 9999 個/);
  assert.match(err.message, /現有 800 個/);
  assert.equal(count(db, 'sales'), 0);
});

test('rejects a sale when the product has no stock at all', () => {
  const { db, customerId, productId } = setup();
  const line = { product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 800 };

  const err = captureError(() => createSale(db, payload(customerId, [line])));
  assert.match(err.message, /庫存不足/);
  assert.equal(err.details[0].have, 0);

  // 極小數量也不得因浮點容差而繞過零庫存檢查。
  const tiny = captureError(() => createSale(db, payload(customerId, [
    { ...line, qty: 1e-12 },
  ])));
  assert.match(tiny.message, /庫存不足/);

  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
});

test('computes tax on the document total', () => {
  const { db, supplierId, customerId, productId } = setup();
  twoLots(db, supplierId, productId);

  // 100pcs 報價：120 個 × 80000 分/100 個 = 96000 分。
  const created = createSale(db, payload(customerId, [
    {
      product_id: productId,
      qty: 120,
      price_unit: '100pcs',
      unit_price_twd: 80000,
    },
  ]));

  const { header, items } = getSale(db, created.id);
  assert.equal(items[0].amount_twd, 96000);
  assert.equal(header.subtotal_twd, 96000);
  assert.equal(header.tax_twd, 4800);
  assert.equal(header.total_twd, 100800);
});

test('rejects empty items, zero qty, negative price and bad price unit', () => {
  const { db, customerId, productId } = setup();
  const line = { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 800 };

  assert.throws(
    () => createSale(db, payload(customerId, [])),
    /至少需要一個品項/,
  );
  assert.throws(
    () => createSale(db, payload(customerId, [{ ...line, qty: 0 }])),
    /數量必須大於 0/,
  );
  assert.throws(
    () => createSale(db, payload(customerId, [{ ...line, qty: -5 }])),
    /數量必須大於 0/,
  );
  assert.throws(
    () => createSale(db, payload(customerId, [{ ...line, unit_price_twd: -1 }])),
    /單價不可為負/,
  );
  assert.throws(
    () => createSale(db, payload(customerId, [{ ...line, price_unit: 'box' }])),
    /計價單位/,
  );

  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
});

test('a rejected sale leaves no rows and every lot untouched', () => {
  const { db, supplierId, customerId, productId } = setup();
  const otherProductId = createProduct(db, { name: 'O-Ring', spec: '20*30*4' });
  twoLots(db, supplierId, productId);

  const before = lotSnapshot(db);

  // 第一列庫存足夠、第二列不足：整張單都不可寫入。
  const err = captureError(() => createSale(db, payload(customerId, [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 800 },
    { product_id: otherProductId, qty: 50, price_unit: 'pcs', unit_price_twd: 800 },
  ])));

  assert.match(err.message, /庫存不足/);
  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
  assert.equal(count(db, 'sale_allocations'), 0);
  assert.deepEqual(lotSnapshot(db), before);
});
