import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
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

/** 建立一筆進貨；overhead 全部放在關稅。 */
function receiveLot(db, supplierId, productId, {
  date,
  qty,
  unitPriceTwd,
  overhead = 0,
}) {
  return createPurchase(db, {
    supplier_id: supplierId,
    date,
    import_mode: 'overseas',
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: overhead,
    freight_twd: 0,
    items: [
      {
        product_id: productId,
        qty,
        price_unit: 'pcs',
        unit_price_twd: unitPriceTwd,
      },
    ],
  });
}

/**
 * 兩筆進貨建立移動平均庫存：
 * A 2026-10-08 500 個 landed 612 分
 * B 2026-11-18 300 個 landed 655 分
 * => stock 800, avg (500*612000 + 300*655000) / 800 = 628125 毫分（628.125 分，M4 精確保留）
 */
function seedMovingAverageStock(db, supplierId, productId) {
  receiveLot(db, supplierId, productId, {
    date: '2026-10-08',
    qty: 500,
    unitPriceTwd: 522,
    overhead: 45000,
  });
  receiveLot(db, supplierId, productId, {
    date: '2026-11-18',
    qty: 300,
    unitPriceTwd: 652,
    overhead: 900,
  });
  const p = getProduct(db, productId);
  assert.equal(p.stock_qty, 800);
  assert.equal(p.avg_cost_milli, 628125);
  return p;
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

test('sale dated between purchases uses the chronological average cost', () => {
  const { db, supplierId, customerId, productId } = setup();
  receiveLot(db, supplierId, productId, {
    date: '2026-10-18', qty: 100, unitPriceTwd: 435,
  });
  receiveLot(db, supplierId, productId, {
    date: '2026-11-18', qty: 100, unitPriceTwd: 870,
  });
  const sale = createSale(db, payload(customerId, [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 800 },
  ], { date: '2026-11-01' }));
  assert.equal(getSale(db, sale.id).header.cost_twd, 4350);
  assert.equal(availableStock(db, productId).total, 190);
});

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return assert.fail('預期會丟出錯誤，但沒有');
}

test('sale cost uses current avg cost; stock decreases; avg unchanged', () => {
  const { db, supplierId, customerId, productId } = setup();
  seedMovingAverageStock(db, supplierId, productId);

  assert.deepEqual(availableStock(db, productId), { total: 800 });

  const created = createSale(db, payload(customerId, [
    { product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 800 },
  ]));

  assert.equal(created.doc_no, 'S20261203-001');

  const { header, items } = getSale(db, created.id);
  assert.equal(header.doc_no, 'S20261203-001');
  assert.equal(header.customer_name, '台中客戶');
  assert.equal(header.paid, 0);
  assert.equal(header.subtotal_twd, 96000);
  assert.equal(header.tax_twd, 4800);
  assert.equal(header.total_twd, 100800);
  // moving average 彙總至分: 120 × 628125 毫分 ÷ 1000 = 75375 分
  assert.equal(header.cost_twd, 75375);

  assert.equal(items.length, 1);
  assert.equal(items[0].amount_twd, 96000);
  assert.equal(items[0].cost_twd, 75375);
  assert.equal(items[0].allocations, undefined);

  const after = getProduct(db, productId);
  assert.equal(after.stock_qty, 680);
  assert.equal(after.avg_cost_milli, 628125); // avg unchanged by sale

  assert.deepEqual(availableStock(db, productId), { total: 680 });

  const rows = listSales(db, { customer_id: customerId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].doc_no, 'S20261203-001');
  assert.equal(rows[0].customer_name, '台中客戶');
  assert.equal(rows[0].item_count, 1);
  assert.equal(rows[0].total_twd, 100800);
});

test('multiple sale lines same product use avg cost per line and decrement stock', () => {
  const { db, supplierId, customerId, productId } = setup();
  seedMovingAverageStock(db, supplierId, productId);

  const created = createSale(db, payload(customerId, [
    { product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 900 },
    { product_id: productId, qty: 50, price_unit: 'pcs', unit_price_twd: 950 },
  ]));

  const { header, items } = getSale(db, created.id);
  assert.equal(items.length, 2);
  assert.equal(items[0].cost_twd, 62813); // 100 × 628.125 分 = 62812.5 → half-up 62813
  assert.equal(items[1].cost_twd, 31406); // 50 × 628.125 分 = 31406.25 → 31406
  assert.equal(header.cost_twd, 94219); // 62813 + 31406

  const after = getProduct(db, productId);
  assert.equal(after.stock_qty, 650);
  assert.equal(after.avg_cost_milli, 628125);
});

test('insufficient stock blocked with CONFLICT; no partial writes (same product multiple lines aggregate check)', () => {
  const { db, supplierId, customerId, productId } = setup();
  receiveLot(db, supplierId, productId, {
    date: '2026-10-08',
    qty: 420,
    unitPriceTwd: 435,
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
  const p = getProduct(db, productId);
  assert.equal(p.stock_qty, 420); // untouched
});

test('rejects when total stock is insufficient and reports the shortfall', () => {
  const { db, supplierId, customerId, productId } = setup();
  seedMovingAverageStock(db, supplierId, productId);

  const err = captureError(() => createSale(db, payload(customerId, [
    { product_id: productId, qty: 9999, price_unit: 'pcs', unit_price_twd: 800 },
  ])));

  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /需要 9999 個/);
  assert.match(err.message, /現有 800 個/);
  assert.equal(count(db, 'sales'), 0);
  assert.equal(getProduct(db, productId).stock_qty, 800);
});

test('rejects a sale when the product has no stock at all', () => {
  const { db, customerId, productId } = setup();
  const line = { product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 800 };

  const err = captureError(() => createSale(db, payload(customerId, [line])));
  assert.match(err.message, /庫存不足/);
  assert.equal(err.details[0].have, 0);

  // 極小但合法的數量（3 位小數內）也不得繞過零庫存檢查。
  const tiny = captureError(() => createSale(db, payload(customerId, [
    { ...line, qty: 0.001 },
  ])));
  assert.match(tiny.message, /庫存不足/);

  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
});

test('computes tax on the document total (avg cost model)', () => {
  const { db, supplierId, customerId, productId } = setup();
  seedMovingAverageStock(db, supplierId, productId);

  // pcs 報價：120 個 × 800 分/個 = 96000 分。
  const created = createSale(db, payload(customerId, [
    {
      product_id: productId,
      qty: 120,
      price_unit: 'pcs',
      unit_price_twd: 800,
    },
  ]));

  const { header, items } = getSale(db, created.id);
  assert.equal(items[0].amount_twd, 96000);
  assert.equal(header.subtotal_twd, 96000);
  assert.equal(header.tax_twd, 4800);
  assert.equal(header.total_twd, 100800);
  assert.equal(header.cost_twd, 75375); // 120 × 628.125 分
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

test('a rejected sale leaves no rows and product stock/avg untouched (multi-product)', () => {
  const { db, supplierId, customerId, productId } = setup();
  const otherProductId = createProduct(db, { name: 'O-Ring', spec: '20*30*4' });
  seedMovingAverageStock(db, supplierId, productId);

  const before = getProduct(db, productId);
  const beforeOther = getProduct(db, otherProductId);

  // 第一列庫存足夠、第二列不足：整張單都不可寫入。
  const err = captureError(() => createSale(db, payload(customerId, [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 800 },
    { product_id: otherProductId, qty: 50, price_unit: 'pcs', unit_price_twd: 800 },
  ])));

  assert.match(err.message, /庫存不足/);
  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
  const after = getProduct(db, productId);
  const afterOther = getProduct(db, otherProductId);
  assert.equal(after.stock_qty, before.stock_qty);
  assert.equal(after.avg_cost_milli, before.avg_cost_milli);
  assert.equal(afterOther.stock_qty, beforeOther.stock_qty);
  assert.equal(afterOther.avg_cost_milli, beforeOther.avg_cost_milli);
});

test('listSales filters by exact date (date/on) and date range', () => {
  const { db, supplierId, customerId, productId } = setup();
  seedMovingAverageStock(db, supplierId, productId);
  const line = [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }];
  createSale(db, payload(customerId, line, { date: '2026-12-01' }));
  createSale(db, payload(customerId, line, { date: '2026-12-03' }));
  createSale(db, payload(customerId, line, { date: '2026-12-05' }));

  assert.deepEqual(listSales(db, { date: '2026-12-03' }).map((r) => r.date), ['2026-12-03']);
  assert.deepEqual(listSales(db, { on: '2026-12-05' }).map((r) => r.date), ['2026-12-05']);
  assert.deepEqual(
    listSales(db, { from: '2026-12-02', to: '2026-12-04' }).map((r) => r.date),
    ['2026-12-03'],
  );
});

test('listSales filters by paid status', () => {
  const { db, supplierId, customerId, productId } = setup();
  seedMovingAverageStock(db, supplierId, productId);
  const line = [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }];
  createSale(db, payload(customerId, line, { date: '2026-12-01' }));
  createSale(db, payload(customerId, line, { date: '2026-12-02' }));
  db.prepare("update sales set paid = 1, paid_at = '2026-12-02T00:00:00Z' where date = '2026-12-02'").run();

  assert.deepEqual(listSales(db, { paid: 1 }).map((r) => r.date), ['2026-12-02']);
  assert.deepEqual(listSales(db, { paid: 0 }).map((r) => r.date), ['2026-12-01']);
});

test('listSales sorts by amount asc/desc with whitelist fallback', () => {
  const { db, supplierId, customerId, productId } = setup();
  seedMovingAverageStock(db, supplierId, productId);
  createSale(db, payload(customerId, [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }], { date: '2026-12-01', tax_rate: 0 }));
  createSale(db, payload(customerId, [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 300 }], { date: '2026-12-02', tax_rate: 0 }));
  createSale(db, payload(customerId, [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 200 }], { date: '2026-12-03', tax_rate: 0 }));

  assert.deepEqual(listSales(db, { sort: 'total_twd', dir: 'asc' }).map((r) => r.total_twd), [100, 200, 300]);
  assert.deepEqual(listSales(db, { sort: 'total_twd', dir: 'desc' }).map((r) => r.total_twd), [300, 200, 100]);
  // injection/unknown falls back to default date desc
  assert.deepEqual(listSales(db, { sort: 'total_twd; DROP TABLE sales', dir: 'asc' }).map((r) => r.date), ['2026-12-03', '2026-12-02', '2026-12-01']);
});

test('listSales paid filter: empty paid does not shadow status', () => {
  const { db, supplierId, customerId, productId } = setup();
  seedMovingAverageStock(db, supplierId, productId);
  const line = [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }];
  createSale(db, payload(customerId, line, { date: '2026-12-01' }));
  createSale(db, payload(customerId, line, { date: '2026-12-02' }));
  db.prepare("update sales set paid = 1, paid_at = '2026-12-02T00:00:00Z' where date = '2026-12-02'").run();

  assert.deepEqual(listSales(db, { paid: '', status: 'paid' }).map((r) => r.date), ['2026-12-02']);
  assert.deepEqual(listSales(db, { paid: '', status: 'unpaid' }).map((r) => r.date), ['2026-12-01']);
  assert.deepEqual(listSales(db, { paid: 0, status: 'paid' }).map((r) => r.date), ['2026-12-01']);
});
