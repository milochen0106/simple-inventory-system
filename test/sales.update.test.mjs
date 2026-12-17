import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import {
  createSale,
  deleteSale,
  getSale,
  updateSale,
} from '../src/repo/sales.mjs';
import { createStatement, setStatementStatus } from '../src/repo/statements.mjs';
import { deletePayment, listPayments } from '../src/repo/payments.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '義烏供應商' });
  const customerId = createParty(db, 'customer', { name: '台中客戶' });
  const otherCustomerId = createParty(db, 'customer', { name: '高雄客戶' });
  const productId = createProduct(db, {
    name: 'UN 27*35*5',
    material: 'PU',
    price_unit: 'pcs',
  });
  return {
    db, supplierId, customerId, otherCustomerId, productId,
  };
}

/** 建立一筆進貨；單價以「每 100 個」台幣分表示，overhead 全部放在關稅。 */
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

function salePayload(customerId, items, overrides = {}) {
  return {
    customer_id: customerId,
    date: '2026-12-03',
    tax_rate: 0.05,
    note: '',
    items,
    ...overrides,
  };
}

function line(productId, qty, overrides = {}) {
  return {
    product_id: productId,
    qty,
    price_unit: 'pcs',
    unit_price_twd: 800,
    ...overrides,
  };
}

function count(db, table) {
  return Number(db.prepare(`select count(*) as c from ${table}`).get().c);
}

test('sale edits and deletion replay stock after later purchases', () => {
  const { db, supplierId, customerId, productId } = setup();
  receiveLot(db, supplierId, productId, {
    date: '2026-12-01', qty: 10, unitPriceTwd: 435,
  });
  const sale = createSale(db, salePayload(customerId, [line(productId, 2)], { date: '2026-12-02' }));
  receiveLot(db, supplierId, productId, {
    date: '2026-12-03', qty: 10, unitPriceTwd: 870,
  });

  updateSale(db, sale.id, { items: [line(productId, 3)] });
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 17, avg_cost_milli: 690882 }, // (7×435000+10×870000)÷17=690882.35→690882 毫分
  );
  deleteSale(db, sale.id);
  assert.deepEqual(
    ((p) => ({ stock_qty: p.stock_qty, avg_cost_milli: p.avg_cost_milli }))(getProduct(db, productId)),
    { stock_qty: 20, avg_cost_milli: 652500 }, // (10×435+10×870)÷20=652.5 分=652500 毫分
  );
});

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return assert.fail('預期會丟出錯誤，但沒有');
}

test('editing sale qty/items restores stock then reapplies with current avg cost', () => {
  const {
    db, supplierId, customerId, productId,
  } = setup();
  seedMovingAverageStock(db, supplierId, productId);

  const created = createSale(db, salePayload(customerId, [line(productId, 120)]));
  const before = getSale(db, created.id);
  assert.equal(getProduct(db, productId).stock_qty, 680);
  assert.equal(before.header.cost_twd, 75375); // 120 × 628.125 分

  updateSale(db, created.id, {
    items: [line(productId, 100, { unit_price_twd: 900 })],
  });

  const after = getSale(db, created.id);
  const product = getProduct(db, productId);

  // 同一張單：單號、建立時間不動，內容與金額重算。
  assert.equal(after.header.id, created.id);
  assert.equal(after.header.doc_no, before.header.doc_no);
  assert.equal(after.header.created_at, before.header.created_at);
  assert.ok(after.header.updated_at >= before.header.updated_at);

  assert.equal(after.header.subtotal_twd, 90000); // 100*900
  assert.equal(after.header.tax_twd, 4500);
  assert.equal(after.header.total_twd, 94500);
  assert.equal(after.header.cost_twd, 62813); // 100 × 628.125 分 half-up, avg unchanged

  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].qty, 100);
  assert.equal(after.items[0].unit_price_twd, 900);
  assert.equal(after.items[0].cost_twd, 62813);
  assert.equal(count(db, 'sale_items'), 1);

  // 120 sold -> restored then 100 sold = net 100 sold from 800
  assert.equal(product.stock_qty, 700);
  assert.equal(product.avg_cost_milli, 628125);
});

test('delete sale restores stock; avg cost unchanged', () => {
  const {
    db, supplierId, customerId, productId,
  } = setup();
  seedMovingAverageStock(db, supplierId, productId);

  const created = createSale(db, salePayload(customerId, [line(productId, 120)]));
  assert.equal(getProduct(db, productId).stock_qty, 680);

  const before = getSale(db, created.id);
  deleteSale(db, created.id);

  const product = getProduct(db, productId);
  assert.equal(product.stock_qty, 800);
  assert.equal(product.avg_cost_milli, 628125);
  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);

  const audit = db.prepare(
    "select * from audit_log where action = 'delete' and table_name = 'sales'",
  ).get();
  assert.ok(audit, '應寫入一筆刪除稽核');
  assert.equal(audit.record_id, created.id);
  assert.equal(audit.after_json, null);
  const auditedBefore = JSON.parse(audit.before_json);
  assert.equal(auditedBefore.header.doc_no, before.header.doc_no);
  assert.equal(auditedBefore.items.length, 1);
  assert.equal(auditedBefore.items[0].qty, 120);
});

test('edit blocked when new qty exceeds available stock including restored qty; state unchanged', () => {
  const {
    db, supplierId, customerId, productId,
  } = setup();
  seedMovingAverageStock(db, supplierId, productId);

  const created = createSale(db, salePayload(customerId, [line(productId, 120)]));
  const saleBefore = getSale(db, created.id);
  const productBefore = getProduct(db, productId);

  const err = captureError(() => updateSale(db, created.id, {
    items: [line(productId, 801)],
  }));

  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /庫存不足/);
  assert.match(err.message, /需要 801 個/);
  assert.match(err.message, /現有 800 個/); // 680 on hand + 120 restored
  assert.deepEqual(err.details, [
    {
      product_id: productId,
      product_name: 'UN 27*35*5',
      need: 801,
      have: 800,
    },
  ]);

  assert.deepEqual(getSale(db, created.id), saleBefore);
  const productAfter = getProduct(db, productId);
  assert.equal(productAfter.stock_qty, productBefore.stock_qty);
  assert.equal(productAfter.avg_cost_milli, productBefore.avg_cost_milli);
  assert.equal(count(db, 'sale_items'), 1);
});

test('editing an earlier purchase recomputes an existing sale cost', () => {
  const {
    db, supplierId, customerId, productId,
  } = setup();
  seedMovingAverageStock(db, supplierId, productId); // avg 628125 毫分

  const created = createSale(db, salePayload(customerId, [line(productId, 100)]));
  assert.equal(getSale(db, created.id).header.cost_twd, 62813);

  createPurchase(db, {
    supplier_id: supplierId,
    date: '2026-12-04',
    tax_rate: 0,
    tax_in_cost: 0,
    customs_duty_twd: 0,
    freight_twd: 0,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  updateSale(db, created.id, { items: [line(productId, 100)] });

  const after = getSale(db, created.id);
  assert.equal(after.header.cost_twd, 62813);
  assert.equal(after.items[0].cost_twd, 62813);
  updateSale(db, created.id, { date: '2026-12-05' });
  assert.equal(getSale(db, created.id).header.cost_twd, 56944); // avg 569444 毫分 × 100 ÷ 1000 = 56944.4 → 56944
  const product = getProduct(db, productId);
  assert.equal(product.stock_qty, 800);
  assert.equal(product.avg_cost_milli, 569444); // (800×628125+100×100000)÷900=569444.44→569444 毫分
});

test('a header-only edit leaves stock and cost snapshots untouched', () => {
  const {
    db, supplierId, customerId, otherCustomerId, productId,
  } = setup();
  seedMovingAverageStock(db, supplierId, productId);

  const created = createSale(db, salePayload(customerId, [line(productId, 120)]));
  const before = getSale(db, created.id);
  const productBefore = getProduct(db, productId);

  updateSale(db, created.id, {
    note: '客戶要求補開三聯式',
    customer_id: otherCustomerId,
    date: '2026-12-10',
    tax_rate: 0,
    paid: 1,
  });

  const after = getSale(db, created.id);
  assert.equal(after.header.note, '客戶要求補開三聯式');
  assert.equal(after.header.customer_id, otherCustomerId);
  assert.equal(after.header.customer_name, '高雄客戶');
  assert.equal(after.header.date, '2026-12-10');
  assert.equal(after.header.doc_no, before.header.doc_no);
  assert.equal(after.header.created_at, before.header.created_at);

  assert.equal(after.header.tax_rate, 0);
  assert.equal(after.header.subtotal_twd, 96000);
  assert.equal(after.header.tax_twd, 0);
  assert.equal(after.header.total_twd, 96000);
  assert.equal(after.header.cost_twd, before.header.cost_twd);

  assert.equal(after.header.paid, 1);
  assert.equal(typeof after.header.paid_at, 'string');
  assert.throws(() => updateSale(db, created.id, { paid: 0 }), /付款紀錄/);
  for (const pay of listPayments(db, 'sale', created.id)) deletePayment(db, pay.id);
  assert.equal(getSale(db, created.id).header.paid_at, null);

  const final = getSale(db, created.id);
  assert.deepEqual(final.items, before.items);
  const productAfter = getProduct(db, productId);
  assert.equal(productAfter.stock_qty, productBefore.stock_qty);
  assert.equal(productAfter.avg_cost_milli, productBefore.avg_cost_milli);
});

test('editing and deleting an unknown sale reports NOT_FOUND', () => {
  const { db } = setup();

  const updateErr = captureError(() => updateSale(db, 999, { note: 'x' }));
  assert.equal(updateErr.code, 'NOT_FOUND');
  assert.match(updateErr.message, /找不到銷貨單/);

  const deleteErr = captureError(() => deleteSale(db, 999));
  assert.equal(deleteErr.code, 'NOT_FOUND');
  assert.match(deleteErr.message, /找不到銷貨單/);

  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
});

test('editing a sale whose period is locked by an issued statement is refused', () => {
  const { db, supplierId, customerId, productId } = setup();
  seedMovingAverageStock(db, supplierId, productId);

  const created = createSale(db, salePayload(customerId, [line(productId, 120)]));

  const stmtId = createStatement(db, {
    type: 'customer',
    party_id: customerId,
    period_start: '2026-11-26',
    period_end: '2026-12-25',
    label: '2026-12 月結',
  });
  setStatementStatus(db, stmtId, 'issued');

  const err = captureError(() => updateSale(db, created.id, {
    note: '嘗試修改鎖定期間內的單',
  }));
  assert.equal(err.code, 'LOCKED');
  assert.match(err.message, /已被帳單.*鎖定/);
  assert.match(err.message, /請先作廢該帳單/);

  const after = getSale(db, created.id);
  assert.equal(after.header.note, null);
});
