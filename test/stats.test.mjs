import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { createSale } from '../src/repo/sales.mjs';
import { dashboard, productHistory, partyLedger } from '../src/repo/stats.mjs';
import { getParty } from '../src/repo/parties.mjs';
import { createInventoryAdjustment } from '../src/repo/inventory-adjustments.mjs';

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

// unitPriceTwd 為台幣分/100pcs；舊 CNY 單價已 × 匯率 4.35 等值換算
// （12000×4.35=52200、15000×4.35=65250）。
function receiveLot(db, supplierId, productId, { date, qty, unitPriceTwd, overhead = 0 }) {
  return createPurchase(db, {
    supplier_id: supplierId, date, import_mode: 'overseas',
    tax_rate: 0, tax_in_cost: 0, customs_duty_twd: overhead, freight_twd: 0,
    items: [{ product_id: productId, qty, price_unit: '100pcs', unit_price_twd: unitPriceTwd }],
  });
}

function count(db, table) {
  return Number(db.prepare(`select count(*) as c from ${table}`).get().c);
}

test('dashboard uses the 26-25 accounting period, not the calendar month', () => {
  const { db, supplierId, customerId, productId } = setup();

  // 需要庫存才能銷貨：先進一筆批次。
  receiveLot(db, supplierId, productId, {
    date: '2026-10-15', qty: 1000, unitPriceTwd: 52200, overhead: 0,
  });

  // 11/28 屬於 12/03 的期（11/26~12/25）；10/20 屬於上一期（10/26~11/25）。
  createSale(db, {
    customer_id: customerId, date: '2026-10-20', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  createSale(db, {
    customer_id: customerId, date: '2026-11-28', tax_rate: 0,
    items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 1000 }],
  });

  const d = dashboard(db, '2026-12-03');
  assert.equal(d.period.start, '2026-11-26');
  assert.equal(d.period.end, '2026-12-25');
  assert.equal(d.period.label, '2026-12 月結');
  assert.equal(d.sales.count, 1);
  assert.equal(d.sales.net, 20000);
  assert.equal(d.sales.gross, 20000);
});

test('dashboard returns zeroes on an empty database without throwing', () => {
  const { db } = setup();
  const d = dashboard(db, '2026-12-03');
  assert.equal(d.purchases.net, 0);
  assert.equal(d.purchases.net_twd, 0);
  assert.equal(d.purchases.count, 0);
  assert.equal(d.sales.net, 0);
  assert.equal(d.sales.gross, 0);
  assert.equal(d.sales.count, 0);
  assert.equal(d.gross_profit, 0);
  assert.equal(d.margin, 0); // 不得 NaN
  assert.equal(d.receivable, 0);
});

test('dashboard computes gross_profit and margin from allocations', () => {
  const { db, supplierId, customerId, productId } = setup();

  // 進貨：500 個 @52200 台幣分/100pcs（舊 CNY 12000×4.35），overhead 45000 → unit_cost 612
  receiveLot(db, supplierId, productId, {
    date: '2026-11-28', qty: 500, unitPriceTwd: 52200, overhead: 45000,
  });

  // 銷貨 120 個 @800 分/個，稅率 0 → net 96000，成本 120×612 = 73440
  createSale(db, {
    customer_id: customerId, date: '2026-11-28', tax_rate: 0,
    items: [{ product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 800 }],
  });

  const d = dashboard(db, '2026-12-03');
  // 進貨小計 net = 500×52200÷100 = 261000；總成本 net_twd = 261000 + 45000 開銷 = 306000
  assert.equal(d.purchases.net, 261000);
  assert.equal(d.purchases.net_twd, 306000);
  assert.equal(d.purchases.count, 1);
  assert.equal(d.sales.net, 96000);
  assert.equal(d.gross_profit, 96000 - 73440);
  // margin = 22560 / 96000 = 23.5% → 2350 / 100 = 23.5
  assert.equal(d.margin, 23.5);
});

test('productHistory returns purchase/sale rows with moving-average model', () => {
  const { db, supplierId, customerId, productId } = setup();

  receiveLot(db, supplierId, productId, {
    date: '2026-10-08', qty: 500, unitPriceTwd: 52200, overhead: 45000,
  });
  receiveLot(db, supplierId, productId, {
    date: '2026-11-18', qty: 300, unitPriceTwd: 65250, overhead: 750,
  });
  createSale(db, {
    customer_id: customerId, date: '2026-11-28', tax_rate: 0,
    items: [{ product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 800 }],
  });

  const h = productHistory(db, productId);
  assert.equal('lots' in h, false);
  assert.equal(h.purchases.length, 2);
  assert.equal(h.sales.length, 1);
  assert.equal(h.purchases[0].date, '2026-10-08');
  assert.equal(h.purchases[1].date, '2026-11-18');
  assert.equal(h.sales[0].date, '2026-11-28');
});

test('productHistory sales include per-sale profit from allocations', () => {
  const { db, supplierId, customerId, productId } = setup();

  receiveLot(db, supplierId, productId, {
    date: '2026-10-08', qty: 500, unitPriceTwd: 52200, overhead: 45000,
  });
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-11-28', tax_rate: 0,
    items: [{ product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 800 }],
  });

  const h = productHistory(db, productId);
  assert.equal(h.sales.length, 1);
  assert.equal(h.sales[0].date, '2026-11-28');
  assert.equal(h.sales[0].customer_name, '台中客戶');
  assert.equal(h.sales[0].qty, 120);
  assert.equal(h.sales[0].unit_price_twd, 800);
  // cost = 120 × 612 = 73440，profit = 96000 − 73440 = 22560
  assert.equal(h.sales[0].cost_twd, 73440);
  assert.equal(h.sales[0].profit_cents, 22560);
});

test('productHistory purchases include TWD unit price and unit cost, no exchange rate', () => {
  const { db, supplierId, productId } = setup();

  receiveLot(db, supplierId, productId, {
    date: '2026-10-08', qty: 500, unitPriceTwd: 52200, overhead: 45000,
  });

  const h = productHistory(db, productId);
  assert.equal(h.purchases.length, 1);
  assert.equal(h.purchases[0].exchange_rate, undefined);
  assert.equal(h.purchases[0].unit_price_twd, 52200);
  // 到岸成本 (261000 + 45000) ÷ 500 = 612 分/個
  assert.equal(h.purchases[0].unit_cost_twd, 612);
  assert.equal(h.purchases[0].supplier_name, '義烏供應商');
});

test('productHistory includes opening and stock adjustment events', () => {
  const { db, productId } = setup();
  createInventoryAdjustment(db, { product_id: productId, date: '2026-10-01', qty_delta: 25, unit_cost_twd: 500, reason: 'opening' });
  createInventoryAdjustment(db, { product_id: productId, date: '2026-10-02', qty_delta: -2, reason: 'count' });
  const history = productHistory(db, productId);
  assert.equal(history.adjustments.length, 2);
  assert.equal(history.adjustments[0].qty_delta, 25);
  assert.equal(history.adjustments[1].unit_cost_twd, null);
});

test('partyLedger totals reconcile with getParty totals', () => {
  const { db, supplierId, productId } = setup();

  receiveLot(db, supplierId, productId, {
    date: '2026-11-28', qty: 500, unitPriceTwd: 52200, overhead: 45000,
  });

  const ledger = partyLedger(db, 'supplier', supplierId);
  const party = getParty(db, 'supplier', supplierId);

  // 應付 = 500 × 52200 ÷ 100 = 261000（台幣分，舊 CNY 60000×4.35 等值）
  assert.equal(ledger.rows[0].currency, 'TWD');
  assert.equal(ledger.rows[0].rate, undefined);
  assert.equal(ledger.rows[0].twd, ledger.rows[0].gross);
  assert.equal(ledger.totals.net, 261000);
  assert.equal(ledger.totals.tax, 0);
  assert.equal(ledger.totals.gross, 261000);
  assert.equal(ledger.totals.paid, 0);
  assert.equal(ledger.totals.balance, 261000);
  assert.equal(ledger.totals.currency, 'TWD');
  assert.equal(party.total_cents, 261000);
  assert.equal(party.unpaid_cents, 261000);
});

test('partyLedger customer rows with date filter', () => {
  const { db, supplierId, customerId, productId } = setup();

  receiveLot(db, supplierId, productId, {
    date: '2026-11-20', qty: 1000, unitPriceTwd: 52200, overhead: 0,
  });

  createSale(db, {
    customer_id: customerId, date: '2026-11-28', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 800 }],
  });
  createSale(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 60, price_unit: 'pcs', unit_price_twd: 800 }],
  });

  const ledger = partyLedger(db, 'customer', customerId, {
    from: '2026-12-01', to: '2026-12-31',
  });
  assert.equal(ledger.rows.length, 1);
  assert.equal(ledger.rows[0].date, '2026-12-10');
  assert.equal(ledger.rows[0].net, 48000);
  assert.equal(ledger.rows[0].tax, 0);
  assert.equal(ledger.rows[0].gross, 48000);
  assert.equal(ledger.totals.net, 48000);
  assert.equal(ledger.totals.balance, 48000);
});

test('partyLedger returns rows newest first by date desc, id desc', () => {
  const { db, supplierId, customerId, productId } = setup();

  receiveLot(db, supplierId, productId, {
    date: '2026-11-20', qty: 1000, unitPriceTwd: 52200, overhead: 0,
  });

  createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 800 }],
  });
  createSale(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 800 }],
  });
  createSale(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 800 }],
  });

  const ledger = partyLedger(db, 'customer', customerId);
  assert.equal(ledger.rows.length, 3);
  assert.deepEqual(
    ledger.rows.map((r) => [r.date, r.net]),
    [
      ['2026-12-10', 4000],
      ['2026-12-10', 16000],
      ['2026-12-01', 8000],
    ],
  );
  assert.ok(ledger.rows[0].id === undefined || typeof ledger.rows[0].doc_no === 'string');
});

test('partyLedger supplier returns rows newest first by date desc, id desc', () => {
  const { db, supplierId, productId } = setup();

  receiveLot(db, supplierId, productId, {
    date: '2026-11-20', qty: 100, unitPriceTwd: 52200, overhead: 0,
  });
  receiveLot(db, supplierId, productId, {
    date: '2026-12-05', qty: 100, unitPriceTwd: 52200, overhead: 0,
  });

  const ledger = partyLedger(db, 'supplier', supplierId);
  assert.deepEqual(ledger.rows.map((r) => r.date), ['2026-12-05', '2026-11-20']);
});

test('partyLedger rejects unknown kind', () => {
  const { db } = setup();
  const err = captureError(() => partyLedger(db, 'unknown', 1));
  assert.equal(err.code, 'BAD_REQUEST');
});

function captureError(fn) {
  try { fn(); } catch (err) { return err; }
  return assert.fail('預期會丟出錯誤，但沒有');
}
