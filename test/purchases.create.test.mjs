import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createSale } from '../src/repo/sales.mjs';
import {
  createPurchase,
  getPurchase,
  listPurchases,
} from '../src/repo/purchases.mjs';
import * as purchasesRepo from '../src/repo/purchases.mjs';

function setup({ payment_type = 'monthly' } = {}) {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', {
    name: '義烏供應商',
    payment_type,
  });
  const productId = createProduct(db, { name: 'O-Ring', spec: '20*30*4' });
  return { db, supplierId, productId };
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

function countPurchases(db) {
  return Number(db.prepare('select count(*) as c from purchases').get().c);
}

test('single item moving average: old 0/0 buy 10 @ landed 10000 => stock 10 avg 10000', () => {
  const { db, supplierId, productId } = setup();

  createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 }],
      { customs_duty_twd: 0, freight_twd: 0 },
    ),
  );

  const p = getProduct(db, productId);
  assert.equal(p.stock_qty, 10);
  assert.equal(p.avg_cost_milli, 10000000);
});

test('second purchase updates moving average: 10@10000 + 10@12000 => 20@11000', () => {
  const { db, supplierId, productId } = setup();

  createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 }],
      {},
    ),
  );
  createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 12000 }],
      { date: '2026-12-04' },
    ),
  );

  const p = getProduct(db, productId);
  assert.equal(p.stock_qty, 20);
  assert.equal(p.avg_cost_milli, 11000000);
});

test('backdated purchase recomputes later sale cost and current average', () => {
  const { db, supplierId, productId } = setup();
  createPurchase(db, basePayload(supplierId, [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 },
  ], { date: '2026-12-01' }));
  const customerId = createParty(db, 'customer', { name: '台中客戶' });
  createSale(db, {
    customer_id: customerId,
    date: '2026-12-03',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 2, price_unit: 'pcs', unit_price_twd: 20000 }],
  });

  createPurchase(db, basePayload(supplierId, [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 12000 },
  ], { date: '2026-12-02' }));
  assert.equal(countPurchases(db), 2);
  assert.equal(getProduct(db, productId).stock_qty, 18);
  assert.equal(getProduct(db, productId).avg_cost_milli, 11000000);
  assert.equal(Number(db.prepare('select cost_twd from sales').get().cost_twd), 22000);
});

test('same purchase multiple lines same product apply in line order', () => {
  const { db, supplierId, productId } = setup();

  createPurchase(
    db,
    basePayload(
      supplierId,
      [
        { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 },
        { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 12000 },
      ],
      {},
    ),
  );

  const p = getProduct(db, productId);
  assert.equal(p.stock_qty, 20);
  assert.equal(p.avg_cost_milli, 11000000);
});

test('same purchase line order matters with intermediate rounding', () => {
  const { db, supplierId, productId } = setup();

  // Seed old state: 1@1
  createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1 }],
      { date: '2026-12-01' },
    ),
  );
  assert.equal(getProduct(db, productId).stock_qty, 1);
  assert.equal(getProduct(db, productId).avg_cost_milli, 1000);

  // Same purchase, two lines in order [1@2分, 1@1分]（毫分精確，M4）:
  // after line1: qty=2, avg=(1000+2000)/2=1500 毫分
  // after line2: qty=3, avg=roundHalfUp((2*1500 + 1000)/3)=1333 毫分（舊整數分捨入為 2 分）
  createPurchase(
    db,
    basePayload(
      supplierId,
      [
        { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 2 },
        { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1 },
      ],
      { date: '2026-12-02' },
    ),
  );

  const p = getProduct(db, productId);
  assert.equal(p.stock_qty, 3);
  assert.equal(p.avg_cost_milli, 1333);
});

test('creates purchase, computes totals and updates product stock/avg', () => {
  const { db, supplierId, productId } = setup();

  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 500, price_unit: 'pcs', unit_price_twd: 522 }],
      { customs_duty_twd: 30000, freight_twd: 15000 },
    ),
  );

  assert.equal(created.doc_no, 'P20261203-001');

  const { header, items } = getPurchase(db, created.id);
  assert.equal(header.doc_no, 'P20261203-001');
  assert.equal(header.supplier_name, '義烏供應商');
  assert.equal(header.import_mode, 'overseas');
  assert.equal(header.subtotal_twd, 261000);
  assert.equal(header.tax_twd, 0);
  assert.equal(header.total_twd, 261000);
  assert.equal(header.customs_duty_twd, 30000);
  assert.equal(header.freight_twd, 15000);
  assert.equal(header.total_cost_twd, 306000);

  assert.equal(items.length, 1);
  assert.equal(items[0].qty, 500);
  assert.equal(items[0].amount_twd, 261000);
  assert.equal(items[0].landed_unit_cost_milli, 612000);
  assert.equal(items[0].lot, undefined);

  const product = getProduct(db, productId);
  assert.equal(product.stock_qty, 500);
  assert.equal(product.avg_cost_milli, 612000);

  const rows = listPurchases(db, { supplier_id: supplierId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].doc_no, 'P20261203-001');
  assert.equal(rows[0].supplier_name, '義烏供應商');
  assert.equal(rows[0].item_count, 1);
  assert.equal(rows[0].total_cost_twd, 306000);

  // 本土單稅額計入成本：小計 261000 × 5% = 13050，總成本 261000 + 13050 = 274050。
  const taxed = createPurchase(
    db,
    basePayload(
      supplierId,
      [{ product_id: productId, qty: 500, price_unit: 'pcs', unit_price_twd: 522 }],
      { import_mode: 'local', tax_rate: 0.05, tax_in_cost: 1 },
    ),
  );
  const taxedDoc = getPurchase(db, taxed.id);
  assert.equal(taxedDoc.header.import_mode, 'local');
  assert.equal(taxedDoc.header.subtotal_twd, 261000);
  assert.equal(taxedDoc.header.tax_twd, 13050);
  assert.equal(taxedDoc.header.total_twd, 274050);
  assert.equal(taxedDoc.header.total_cost_twd, 274050);
  assert.equal(taxedDoc.items[0].landed_unit_cost_milli, 548100); // 274050 分 ÷ 500 = 548.1 分 = 548100 毫分
  const taxedProduct = getProduct(db, productId);
  assert.equal(taxedProduct.stock_qty, 1000);
  // weighted avg（毫分）: old 500@612000, in 500@548100 => 580050 毫分（580.05 分，舊捨入 580 分）
  assert.equal(taxedProduct.avg_cost_milli, 580050);
});

test('apportions overhead across two lines and yields correct landed cost', () => {
  const { db, supplierId, productId } = setup();
  const productId2 = createProduct(db, { name: 'Seal', spec: '10*20*3' });

  const created = createPurchase(
    db,
    basePayload(
      supplierId,
      [
        { product_id: productId, qty: 500, price_unit: 'pcs', unit_price_twd: 522 },
        { product_id: productId2, qty: 1000, price_unit: 'pcs', unit_price_twd: 174 },
      ],
      { customs_duty_twd: 30000, freight_twd: 15000 },
    ),
  );

  const { header, items } = getPurchase(db, created.id);
  assert.equal(header.subtotal_twd, 435000);
  assert.equal(header.total_cost_twd, 480000);
  assert.equal(items.length, 2);

  // 權重 60% / 40%：分攤 27000 / 18000，單位成本各為 576 / 192。
  assert.equal(items[0].landed_unit_cost_milli, 576000);
  assert.equal(items[1].landed_unit_cost_milli, 192000);
  assert.notEqual(items[0].landed_unit_cost_milli, items[1].landed_unit_cost_milli);

  assert.equal(getProduct(db, productId).stock_qty, 500);
  assert.equal(getProduct(db, productId).avg_cost_milli, 576000);
  assert.equal(getProduct(db, productId2).stock_qty, 1000);
  assert.equal(getProduct(db, productId2).avg_cost_milli, 192000);
});

test('prepaid supplier purchase is created as paid', () => {
  const prepaid = setup({ payment_type: 'prepaid' });
  const created = createPurchase(
    prepaid.db,
    basePayload(prepaid.supplierId, [
      { product_id: prepaid.productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 },
    ]),
  );
  const { header } = getPurchase(prepaid.db, created.id);
  assert.equal(header.paid, 1);
  assert.equal(typeof header.paid_at, 'string');
  assert.ok(header.paid_at.length > 0);

  const monthly = setup({ payment_type: 'monthly' });
  const unpaid = createPurchase(
    monthly.db,
    basePayload(monthly.supplierId, [
      { product_id: monthly.productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 },
    ]),
  );
  const { header: monthlyHeader } = getPurchase(monthly.db, unpaid.id);
  assert.equal(monthlyHeader.paid, 0);
  assert.equal(monthlyHeader.paid_at, null);
});

test('rejects zero or negative quantity and price', () => {
  const { db, supplierId, productId } = setup();

  assert.throws(
    () => createPurchase(db, basePayload(supplierId, [
      { product_id: productId, qty: 0, price_unit: 'pcs', unit_price_twd: 100 },
    ])),
    /數量必須大於 0/,
  );

  assert.throws(
    () => createPurchase(db, basePayload(supplierId, [
      { product_id: productId, qty: -5, price_unit: 'pcs', unit_price_twd: 100 },
    ])),
    /數量必須大於 0/,
  );

  assert.throws(
    () => createPurchase(db, basePayload(supplierId, [
      { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: -1 },
    ])),
    /單價不可為負/,
  );

  assert.equal(countPurchases(db), 0);
  assert.equal(getProduct(db, productId).stock_qty, 0);
  assert.equal(getProduct(db, productId).avg_cost_milli, 0);
});

test('rejects empty item list', () => {
  const { db, supplierId } = setup();

  assert.throws(
    () => createPurchase(db, basePayload(supplierId, [])),
    /至少需要一個品項/,
  );

  assert.equal(countPurchases(db), 0);
});

test('rejects invalid import_mode', () => {
  const { db, supplierId, productId } = setup();
  const items = [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 100 },
  ];

  assert.throws(
    () => createPurchase(db, basePayload(supplierId, items, { import_mode: 'cn' })),
    /進貨模式/,
  );

  assert.throws(
    () => createPurchase(db, basePayload(supplierId, items, { import_mode: 123 })),
    /進貨模式/,
  );

  assert.equal(countPurchases(db), 0);
});

test('purchases module no longer exports lastExchangeRate (all-TWD)', () => {
  const { db, supplierId, productId } = setup();
  const items = [
    { product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 100 },
  ];

  createPurchase(db, basePayload(supplierId, items, {
    date: '2026-11-20',
  }));
  createPurchase(db, basePayload(supplierId, items, {
    date: '2026-12-03',
  }));

  assert.equal(purchasesRepo.lastExchangeRate, undefined);
  assert.equal('lastExchangeRate' in purchasesRepo, false);

  const rows = listPurchases(db, {
    from: '2026-12-01',
    to: '2026-12-31',
    supplier_id: supplierId,
    q: 'P2026',
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].doc_no, 'P20261203-001');
});

test('listPurchases filters by exact date (date/on) and combines with range', () => {
  const { db, supplierId, productId } = setup();
  const items = [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }];
  createPurchase(db, basePayload(supplierId, items, { date: '2026-12-01' }));
  createPurchase(db, basePayload(supplierId, items, { date: '2026-12-03' }));
  createPurchase(db, basePayload(supplierId, items, { date: '2026-12-05' }));

  const byDate = listPurchases(db, { date: '2026-12-03' });
  assert.deepEqual(byDate.map((r) => r.date), ['2026-12-03']);

  const byOn = listPurchases(db, { on: '2026-12-01' });
  assert.deepEqual(byOn.map((r) => r.date), ['2026-12-01']);

  // exact date takes precedence as an AND-compatible constraint (same day within range)
  const combo = listPurchases(db, { from: '2026-12-01', to: '2026-12-04', date: '2026-12-03' });
  assert.deepEqual(combo.map((r) => r.date), ['2026-12-03']);
});

test('listPurchases filters by paid status', () => {
  const { db, supplierId, productId } = setup();
  const items = [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }];
  createPurchase(db, basePayload(supplierId, items, { date: '2026-12-01' })); // monthly default unpaid
  createPurchase(db, basePayload(supplierId, items, { date: '2026-12-02' }));
  db.prepare("update purchases set paid = 1, paid_at = '2026-12-02T00:00:00Z' where date = '2026-12-02'").run();

  const unpaid = listPurchases(db, { paid: 0 });
  assert.deepEqual(unpaid.map((r) => r.date), ['2026-12-01']);
  const paid = listPurchases(db, { paid: 1 });
  assert.deepEqual(paid.map((r) => r.date), ['2026-12-02']);
  const paidStr = listPurchases(db, { paid: 'false' });
  assert.deepEqual(paidStr.map((r) => r.date), ['2026-12-01']);
});

test('listPurchases sorts by amount and respects dir with whitelist', () => {
  const { db, supplierId, productId } = setup();
  const items100 = [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }];
  const items300 = [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 300 }];
  const items200 = [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 200 }];
  createPurchase(db, basePayload(supplierId, items100, { date: '2026-12-01' }));
  createPurchase(db, basePayload(supplierId, items300, { date: '2026-12-02' }));
  createPurchase(db, basePayload(supplierId, items200, { date: '2026-12-03' }));

  const asc = listPurchases(db, { sort: 'total_cost_twd', dir: 'asc' });
  assert.deepEqual(asc.map((r) => r.total_cost_twd), [100, 200, 300]);

  const desc = listPurchases(db, { sort: 'total_cost_twd', dir: 'desc' });
  assert.deepEqual(desc.map((r) => r.total_cost_twd), [300, 200, 100]);

  // unknown sort falls back to default (date desc, id desc)
  const fallback = listPurchases(db, { sort: 'bad_column;drop table', dir: 'asc' });
  assert.deepEqual(fallback.map((r) => r.date), ['2026-12-03', '2026-12-02', '2026-12-01']);
});

test('listPurchases paid filter: empty paid does not shadow status', () => {
  const { db, supplierId, productId } = setup();
  const items = [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }];
  createPurchase(db, basePayload(supplierId, items, { date: '2026-12-01' })); // unpaid
  createPurchase(db, basePayload(supplierId, items, { date: '2026-12-02' }));
  db.prepare("update purchases set paid = 1, paid_at = '2026-12-02T00:00:00Z' where date = '2026-12-02'").run();

  assert.deepEqual(listPurchases(db, { paid: '', status: 'paid' }).map((r) => r.date), ['2026-12-02']);
  assert.deepEqual(listPurchases(db, { paid: '', status: 'unpaid' }).map((r) => r.date), ['2026-12-01']);
  // explicit paid takes precedence over status
  assert.deepEqual(listPurchases(db, { paid: 0, status: 'paid' }).map((r) => r.date), ['2026-12-01']);
});
