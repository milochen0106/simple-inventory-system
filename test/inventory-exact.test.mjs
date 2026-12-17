// 2b：數量 3 位小數、庫存整數重播、負庫存、預覽與存檔一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import {
  createPurchase,
  deletePurchase,
  getPurchase,
  updatePurchase,
} from '../src/repo/purchases.mjs';
import {
  createSale,
  deleteSale,
  getSale,
  updateSale,
} from '../src/repo/sales.mjs';
import { createInventoryAdjustment } from '../src/repo/inventory-adjustments.mjs';
import { rebuildInventory } from '../src/repo/inventory.mjs';
import { buildPurchaseTotals, validatePurchaseForm } from '../public/views/purchases.js';
import { buildSaleTotals, validateSaleForm } from '../public/views/sales.js';

function capture(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  const productId = createProduct(db, { name: 'O-Ring', spec: '10*2', price_unit: 'pcs' });
  const otherProductId = createProduct(db, { name: 'Y-Ring', spec: '20*3', price_unit: 'pcs' });
  return { db, supplierId, customerId, productId, otherProductId };
}

function purchasePayload(supplierId, items, overrides = {}) {
  return {
    supplier_id: supplierId,
    date: '2026-12-01',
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

function receive(db, supplierId, productId, { date, qty, unitPriceTwd }) {
  return createPurchase(db, purchasePayload(supplierId, [
    { product_id: productId, qty, price_unit: 'pcs', unit_price_twd: unitPriceTwd },
  ], { date }));
}

function count(db, table) {
  return Number(db.prepare(`select count(*) as c from ${table}`).get().c);
}

/** 只比較與精度修正相關的狀態（updated_at 會因重播而變動，不列入）。 */
function stateSnapshot(db, productIds) {
  return {
    products: productIds.map((id) => {
      const row = db.prepare('select id, stock_qty, avg_cost_milli from products where id = ?').get(id);
      return { id: row.id, stock_qty: row.stock_qty, avg_cost_milli: row.avg_cost_milli };
    }),
    sales: db.prepare(
      'select id, subtotal_twd, tax_twd, total_twd, cost_twd from sales order by id',
    ).all().map((row) => ({
      id: row.id,
      subtotal_twd: row.subtotal_twd,
      tax_twd: row.tax_twd,
      total_twd: row.total_twd,
      cost_twd: row.cost_twd,
    })),
    saleItems: db.prepare(
      'select sale_id, qty, amount_twd, cost_twd from sale_items order by sale_id, id',
    ).all().map((row) => ({
      sale_id: row.sale_id,
      qty: row.qty,
      amount_twd: row.amount_twd,
      cost_twd: row.cost_twd,
    })),
  };
}

test('purchases reject a line with more than 3 decimal places and roll back', () => {
  const { db, supplierId, productId } = setup();
  const err = capture(() => createPurchase(db, purchasePayload(supplierId, [
    { product_id: productId, qty: 1.0001, price_unit: 'pcs', unit_price_twd: 100 },
  ])));
  assert.ok(err, '應丟出錯誤');
  assert.equal(err.code, 'BAD_REQUEST');
  assert.match(err.message, /第 1 列數量最多只能有 3 位小數/);
  assert.equal(count(db, 'purchases'), 0);
});

test('purchases report the correct line number for an over-precision quantity', () => {
  const { db, supplierId, productId } = setup();
  const err = capture(() => createPurchase(db, purchasePayload(supplierId, [
    { product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 },
    { product_id: productId, qty: 0.0001, price_unit: 'pcs', unit_price_twd: 100 },
  ])));
  assert.ok(err);
  assert.match(err.message, /第 2 列數量最多只能有 3 位小數/);
});

test('sales reject a line with more than 3 decimal places and write nothing', () => {
  const { db, supplierId, customerId, productId } = setup();
  receive(db, supplierId, productId, { date: '2026-12-01', qty: 10, unitPriceTwd: 100 });
  const err = capture(() => createSale(db, {
    customer_id: customerId,
    date: '2026-12-02',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 0.0001, price_unit: 'pcs', unit_price_twd: 100 }],
  }));
  assert.ok(err);
  assert.equal(err.code, 'BAD_REQUEST');
  assert.match(err.message, /第 1 列數量最多只能有 3 位小數/);
  assert.equal(count(db, 'sales'), 0);
  assert.equal(getProduct(db, productId).stock_qty, 10);
});

test('inventory adjustments reject qty_delta with more than 3 decimal places', () => {
  const { db, productId } = setup();
  const err = capture(() => createInventoryAdjustment(db, {
    product_id: productId,
    date: '2026-12-01',
    qty_delta: 0.0001,
    unit_cost_milli: 100,
    reason: 'count',
  }));
  assert.ok(err);
  assert.equal(err.code, 'BAD_REQUEST');
  assert.match(err.message, /3 位小數/);
  assert.equal(count(db, 'inventory_adjustments'), 0);
});

test('fractional quantities accumulate exactly in thousandths (2.3 + 0.7 = 3)', () => {
  const { db, supplierId, productId } = setup();
  receive(db, supplierId, productId, { date: '2026-12-01', qty: 2.3, unitPriceTwd: 1000 });
  receive(db, supplierId, productId, { date: '2026-12-02', qty: 0.7, unitPriceTwd: 1000 });
  assert.equal(getProduct(db, productId).stock_qty, 3);
});

test('0.1 x 3 does not leave a floating point residue in stock', () => {
  const { db, supplierId, productId } = setup();
  receive(db, supplierId, productId, { date: '2026-12-01', qty: 0.1, unitPriceTwd: 1000 });
  receive(db, supplierId, productId, { date: '2026-12-02', qty: 0.1, unitPriceTwd: 1000 });
  receive(db, supplierId, productId, { date: '2026-12-03', qty: 0.1, unitPriceTwd: 1000 });
  assert.equal(getProduct(db, productId).stock_qty, 0.3);
});

test('sale lines of 0.1 decrement stock exactly', () => {
  const { db, supplierId, customerId, productId } = setup();
  receive(db, supplierId, productId, { date: '2026-12-01', qty: 1, unitPriceTwd: 1000 });
  createSale(db, {
    customer_id: customerId,
    date: '2026-12-02',
    tax_rate: 0,
    items: [
      { product_id: productId, qty: 0.1, price_unit: 'pcs', unit_price_twd: 2000 },
      { product_id: productId, qty: 0.1, price_unit: 'pcs', unit_price_twd: 2000 },
      { product_id: productId, qty: 0.1, price_unit: 'pcs', unit_price_twd: 2000 },
    ],
  });
  assert.equal(getProduct(db, productId).stock_qty, 0.7);
});

test('fractional sale exceeding stock fails with CONFLICT and leaves no partial document', () => {
  const { db, supplierId, customerId, productId } = setup();
  receive(db, supplierId, productId, { date: '2026-12-01', qty: 0.3, unitPriceTwd: 1000 });
  const err = capture(() => createSale(db, {
    customer_id: customerId,
    date: '2026-12-02',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 0.301, price_unit: 'pcs', unit_price_twd: 2000 }],
  }));
  assert.ok(err);
  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /庫存不足/);
  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
  assert.equal(getProduct(db, productId).stock_qty, 0.3);
});

test('deleting an earlier purchase that would starve a later sale rolls back with CONFLICT', () => {
  const { db, supplierId, customerId, productId } = setup();
  const purchase = receive(db, supplierId, productId, {
    date: '2026-12-01', qty: 0.3, unitPriceTwd: 1000,
  });
  createSale(db, {
    customer_id: customerId,
    date: '2026-12-05',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 0.2, price_unit: 'pcs', unit_price_twd: 2000 }],
  });

  const err = capture(() => deletePurchase(db, purchase.id));
  assert.ok(err);
  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /庫存不足|無法/);
  assert.equal(count(db, 'purchases'), 1);
  assert.equal(getProduct(db, productId).stock_qty, 0.1);
});

test('purchase preview totals equal the stored purchase document', () => {
  const { db, supplierId, productId } = setup();
  const form = {
    tax_rate: 0.05,
    tax_in_cost: 1,
    import_mode: 'local',
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [
      { product_id: productId, qty: 50, unit_price_twd: 1, price_unit: 'pcs' },
    ],
  };
  const preview = buildPurchaseTotals(form);
  // 全台幣手算：小計 50、稅 halfUp(50×5%)=3、含稅 53、稅入成本總成本 53。
  assert.equal(preview.subtotal_twd, 50);
  assert.equal(preview.tax_twd, 3);
  assert.equal(preview.total_twd, 53);
  assert.equal(preview.total_cost_twd, 53);
  assert.equal(preview.lines[0].amount_twd, 50);
  assert.equal(preview.lines[0].landed_unit_cost_milli, 1060); // 總成本 53 分 ÷ 50 = 1.06 分 = 1060 毫分（舊捨入 1 分）
  const created = createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-01',
    import_mode: form.import_mode,
    tax_rate: form.tax_rate,
    tax_in_cost: form.tax_in_cost,
    customs_duty_twd: form.customs_duty_twd,
    freight_twd: form.freight_twd,
    items: form.items,
  });
  const stored = getPurchase(db, created.id);

  assert.equal(preview.subtotal_twd, stored.header.subtotal_twd);
  assert.equal(preview.tax_twd, stored.header.tax_twd);
  assert.equal(preview.total_twd, stored.header.total_twd);
  assert.equal(preview.total_cost_twd, stored.header.total_cost_twd);
  assert.equal(preview.lines[0].amount_twd, stored.items[0].amount_twd);
  assert.equal(preview.lines[0].landed_unit_cost_milli, stored.items[0].landed_unit_cost_milli);
});

test('purchase preview matches stored totals with several fractional lines', () => {
  const { db, supplierId, productId } = setup();
  const items = [
    { product_id: productId, qty: 0.1, unit_price_twd: 777, price_unit: 'pcs' },
    { product_id: productId, qty: 2.3, unit_price_twd: 30, price_unit: 'pcs' },
  ];
  const form = {
    tax_rate: 0.05,
    tax_in_cost: 1,
    import_mode: 'local',
    customs_duty_twd: 333,
    freight_twd: 777,
    items,
  };
  const preview = buildPurchaseTotals(form);
  // 全台幣手算：列金額 halfUp(0.1×777)=78、halfUp(2.3×2995÷100)=69；
  // 小計 147、稅 halfUp(147×5%)=7、含稅 154；
  // overhead 333+777+7=1117，總成本 147+1117=1264。
  assert.equal(preview.subtotal_twd, 147);
  assert.equal(preview.tax_twd, 7);
  assert.equal(preview.total_twd, 154);
  assert.equal(preview.total_cost_twd, 1264);
  assert.deepEqual(preview.lines.map((line) => line.amount_twd), [78, 69]);
  assert.deepEqual(preview.lines.map((line) => line.landed_unit_cost_milli), [6710000, 257826]); // (78+593)÷0.1=6710 分；(69+524)÷2.3=257.826… 分→257826 毫分
  const created = createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-01',
    import_mode: form.import_mode,
    tax_rate: form.tax_rate,
    tax_in_cost: form.tax_in_cost,
    customs_duty_twd: form.customs_duty_twd,
    freight_twd: form.freight_twd,
    items,
  });
  const stored = getPurchase(db, created.id);

  assert.equal(preview.subtotal_twd, stored.header.subtotal_twd);
  assert.equal(preview.tax_twd, stored.header.tax_twd);
  assert.equal(preview.total_twd, stored.header.total_twd);
  assert.equal(preview.total_cost_twd, stored.header.total_cost_twd);
  preview.lines.forEach((line, i) => {
    assert.equal(line.amount_twd, stored.items[i].amount_twd);
    assert.equal(line.landed_unit_cost_milli, stored.items[i].landed_unit_cost_milli);
  });
});

test('sale form validation compares fractional stock exactly', () => {
  const form = {
    customer_id: 1,
    date: '2026-12-02',
    items: [
      { product_id: 1, qty: 0.1 },
      { product_id: 1, qty: 0.2 },
    ],
  };
  const v = validateSaleForm(form, { 1: 0.3 });
  assert.deepEqual(v, { ok: true, errors: [] });

  const tooMuch = validateSaleForm(form, { 1: 0.299 });
  assert.equal(tooMuch.ok, false);
  assert.match(tooMuch.errors[0], /庫存不足/);
});

test('sale form validation rejects more than 3 decimal places', () => {
  const v = validateSaleForm({
    customer_id: 1,
    date: '2026-12-02',
    items: [{ product_id: 1, qty: 1.2345 }],
  }, { 1: 100 });
  assert.equal(v.ok, false);
  assert.match(v.errors[0], /第 1 列數量最多只能有 3 位小數/);
});

test('purchase form validation rejects more than 3 decimal places', () => {
  const v = validatePurchaseForm({
    supplier_id: 1,
    date: '2026-12-02',
    import_mode: 'overseas',
    items: [{ product_id: 1, qty: 1.2345, unit_price_twd: 100, price_unit: 'pcs' }],
  });
  assert.equal(v.ok, false);
  assert.equal(v.errors['items[0].qty'], '數量最多只能有 3 位小數');
});

test('sale preview totals equal the stored sale document', () => {
  const { db, supplierId, customerId, productId } = setup();
  receive(db, supplierId, productId, { date: '2026-12-01', qty: 10, unitPriceTwd: 1000 });
  const form = {
    tax_rate: 0.05,
    items: [
      { product_id: productId, qty: 2.3, unit_price_twd: 2995, price_unit: 'pcs' },
      { product_id: productId, qty: 0.1, unit_price_twd: 1000, price_unit: 'pcs' },
    ],
  };
  const preview = buildSaleTotals(form);
  const created = createSale(db, {
    customer_id: customerId,
    date: '2026-12-02',
    tax_rate: form.tax_rate,
    items: form.items,
  });
  const stored = getSale(db, created.id);

  assert.equal(preview.subtotal_twd, stored.header.subtotal_twd);
  assert.equal(preview.tax_twd, stored.header.tax_twd);
  assert.equal(preview.total_twd, stored.header.total_twd);
  preview.lines.forEach((line, i) => {
    assert.equal(line.amount_twd, stored.items[i].amount_twd);
  });
});

test('editing a purchase and reverting restores the exact stock, average and COGS', () => {
  const { db, supplierId, customerId, productId } = setup();
  const original = receive(db, supplierId, productId, {
    date: '2026-12-01', qty: 10, unitPriceTwd: 10000,
  });
  createSale(db, {
    customer_id: customerId,
    date: '2026-12-02',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 3, price_unit: 'pcs', unit_price_twd: 20000 }],
  });
  receive(db, supplierId, productId, { date: '2026-12-03', qty: 5, unitPriceTwd: 20000 });

  const before = stateSnapshot(db, [productId]);
  const beforeDoc = getPurchase(db, original.id);

  updatePurchase(db, original.id, {
    items: [{ product_id: productId, qty: 7, price_unit: 'pcs', unit_price_twd: 12345, note: '變更' }],
  });
  updatePurchase(db, original.id, {
    date: beforeDoc.header.date,
    import_mode: beforeDoc.header.import_mode,
    tax_rate: beforeDoc.header.tax_rate,
    tax_in_cost: beforeDoc.header.tax_in_cost,
    customs_duty_twd: beforeDoc.header.customs_duty_twd,
    freight_twd: beforeDoc.header.freight_twd,
    items: beforeDoc.items.map((item) => ({
      product_id: item.product_id,
      qty: item.qty,
      price_unit: item.price_unit,
      unit_price_twd: item.unit_price_twd,
      note: item.note,
    })),
  });

  assert.deepEqual(stateSnapshot(db, [productId]), before);
});

test('editing a sale and reverting restores the exact stock, average and COGS', () => {
  const { db, supplierId, customerId, productId } = setup();
  receive(db, supplierId, productId, { date: '2026-12-01', qty: 10, unitPriceTwd: 10000 });
  const sale = createSale(db, {
    customer_id: customerId,
    date: '2026-12-02',
    tax_rate: 0,
    items: [{ product_id: productId, qty: 3, price_unit: 'pcs', unit_price_twd: 20000 }],
  });
  receive(db, supplierId, productId, { date: '2026-12-03', qty: 5, unitPriceTwd: 20000 });

  const before = stateSnapshot(db, [productId]);
  const beforeDoc = getSale(db, sale.id);

  updateSale(db, sale.id, {
    items: [{ product_id: productId, qty: 7, price_unit: 'pcs', unit_price_twd: 30000 }],
  });
  updateSale(db, sale.id, {
    date: beforeDoc.header.date,
    tax_rate: beforeDoc.header.tax_rate,
    items: beforeDoc.items.map((item) => ({
      product_id: item.product_id,
      qty: item.qty,
      price_unit: item.price_unit,
      unit_price_twd: item.unit_price_twd,
      note: item.note,
    })),
  });

  assert.deepEqual(stateSnapshot(db, [productId]), before);
});

// 固定種子的偽隨機，讓不變量測試可重現。
function mulberry32(seed) {
  let a = seed;
  return function next() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const QTY_CHOICES = [0.001, 0.1, 0.3, 0.7, 1, 2.3, 5];
const DATES = [
  '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05',
  '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10',
];

test('full replay after a seeded random operation sequence equals current state, twice', () => {
  const { db, supplierId, customerId, productId, otherProductId } = setup();
  const products = [productId, otherProductId];
  const rng = mulberry32(20261206);
  const pick = (list) => list[Math.floor(rng() * list.length)];
  const purchaseIds = [];
  const saleIds = [];

  for (let i = 0; i < 60; i++) {
    const roll = rng();
    const product = pick(products);
    const date = pick(DATES);
    try {
      if (roll < 0.4) {
        const created = createPurchase(db, purchasePayload(supplierId, [
          { product_id: product, qty: pick(QTY_CHOICES), price_unit: 'pcs', unit_price_twd: (100 + Math.floor(rng() * 9000)) * (1 + Math.floor(rng() * 4)) },
        ], { date }));
        purchaseIds.push(created.id);
      } else if (roll < 0.7) {
        const created = createSale(db, {
          customer_id: customerId,
          date,
          tax_rate: 0,
          items: [{ product_id: product, qty: pick(QTY_CHOICES), price_unit: 'pcs', unit_price_twd: 1000 + Math.floor(rng() * 9000) }],
        });
        saleIds.push(created.id);
      } else if (roll < 0.85) {
        const qtyDelta = pick([-1 * pick(QTY_CHOICES), pick(QTY_CHOICES)]);
        createInventoryAdjustment(db, {
          product_id: product,
          date,
          qty_delta: qtyDelta,
          unit_cost_milli: qtyDelta > 0 ? 100 + Math.floor(rng() * 9000) : null,
          reason: qtyDelta > 0 ? 'opening' : 'count',
        });
      } else if (roll < 0.95 && purchaseIds.length > 0) {
        const id = pick(purchaseIds);
        updatePurchase(db, id, {
          items: [{ product_id: product, qty: pick(QTY_CHOICES), price_unit: 'pcs', unit_price_twd: 100 + Math.floor(rng() * 9000) }],
        });
      } else if (saleIds.length > 0) {
        deleteSale(db, pick(saleIds));
      }
    } catch (err) {
      // 負庫存、鎖定等預期中的拒絕：交易已回滾，序列繼續。
      if (!err || !err.code) throw err;
    }
  }

  const expected = stateSnapshot(db, products);
  rebuildInventory(db, products);
  const firstReplay = stateSnapshot(db, products);
  rebuildInventory(db, products);
  const secondReplay = stateSnapshot(db, products);

  assert.deepEqual(firstReplay, expected);
  assert.deepEqual(secondReplay, expected);
});
