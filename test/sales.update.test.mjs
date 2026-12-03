import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import {
  createSale,
  deleteSale,
  getSale,
  updateSale,
} from '../src/repo/sales.mjs';
import { createStatement, setStatementStatus } from '../src/repo/statements.mjs';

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

/** 建立一筆進貨；單價以「每 100 個」人民幣分表示，overhead 全部放在關稅。 */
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

test('editing quantity down returns the difference to the original lot', () => {
  const {
    db, supplierId, customerId, productId,
  } = setup();
  const [lotA, lotB] = twoLots(db, supplierId, productId);

  const created = createSale(db, salePayload(customerId, [line(productId, 120)]));
  const before = getSale(db, created.id);
  assert.equal(remaining(db, lotA.id), 380);
  assert.equal(remaining(db, lotB.id), 300);

  updateSale(db, created.id, {
    items: [line(productId, 100)],
  });

  const after = getSale(db, created.id);

  // 同一張單：單號、建立時間不動，內容與金額重算。
  assert.equal(after.header.id, created.id);
  assert.equal(after.header.doc_no, before.header.doc_no);
  assert.equal(after.header.created_at, before.header.created_at);
  assert.ok(after.header.updated_at >= before.header.updated_at);

  assert.equal(after.header.subtotal_twd, 80000);
  assert.equal(after.header.tax_twd, 4000);
  assert.equal(after.header.total_twd, 84000);
  assert.equal(after.header.cost_twd, 61200);

  // 舊明細被取代，不是多一列。
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].qty, 100);
  assert.equal(after.items[0].cost_twd, 61200);
  assert.deepEqual(
    after.items[0].allocations.map((alloc) => ({
      lot_id: alloc.lot_id,
      qty: alloc.qty,
      unit_cost_twd: alloc.unit_cost_twd,
    })),
    [{ lot_id: lotA.id, qty: 100, unit_cost_twd: 612 }],
  );
  assert.equal(count(db, 'sale_items'), 1);
  assert.equal(count(db, 'sale_allocations'), 1);

  // 少掉的 20 個回到原本的批次 A。
  assert.equal(remaining(db, lotA.id), 400);
  assert.equal(remaining(db, lotB.id), 300);
});

test('deleting a sale restores every allocation', () => {
  const {
    db, supplierId, customerId, productId,
  } = setup();
  const [lotA, lotB] = twoLots(db, supplierId, productId);

  const created = createSale(db, salePayload(customerId, [line(productId, 600)]));
  assert.equal(remaining(db, lotA.id), 0);
  assert.equal(remaining(db, lotB.id), 200);

  const before = getSale(db, created.id);
  assert.equal(before.items[0].allocations.length, 2);

  deleteSale(db, created.id);

  assert.equal(remaining(db, lotA.id), 500);
  assert.equal(remaining(db, lotB.id), 300);
  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
  assert.equal(count(db, 'sale_allocations'), 0);

  // 刪除前的完整內容留在稽核紀錄，after 為 null。
  const audit = db.prepare(
    "select * from audit_log where action = 'delete' and table_name = 'sales'",
  ).get();
  assert.ok(audit, '應寫入一筆刪除稽核');
  assert.equal(audit.record_id, created.id);
  assert.equal(audit.after_json, null);
  const auditedBefore = JSON.parse(audit.before_json);
  assert.equal(auditedBefore.header.doc_no, before.header.doc_no);
  assert.equal(auditedBefore.items.length, 1);
  assert.equal(auditedBefore.items[0].allocations.length, 2);
});

test('failed edit leaves the original sale and stock untouched', () => {
  const {
    db, supplierId, customerId, productId,
  } = setup();
  const [lotA, lotB] = twoLots(db, supplierId, productId);

  const created = createSale(db, salePayload(customerId, [line(productId, 120)]));

  const saleBefore = getSale(db, created.id);
  const lotsBefore = lotSnapshot(db);

  const err = captureError(() => updateSale(db, created.id, {
    items: [line(productId, 9999)],
  }));

  assert.equal(err.code, 'CONFLICT');
  assert.match(err.message, /庫存不足/);
  assert.match(err.message, /需要 9999 個/);
  // 自己的 120 個已先回沖，因此可用量是 800 而不是 680。
  assert.match(err.message, /現有 800 個/);
  assert.deepEqual(err.details, [
    {
      product_id: productId,
      product_name: 'UN 27*35*5',
      need: 9999,
      have: 800,
    },
  ]);

  // 整筆回滾：舊單、舊明細、舊分配、批次數量全部原封不動。
  assert.deepEqual(getSale(db, created.id), saleBefore);
  assert.deepEqual(lotSnapshot(db), lotsBefore);
  assert.equal(remaining(db, lotA.id), 380);
  assert.equal(remaining(db, lotB.id), 300);
  assert.equal(count(db, 'sale_items'), 1);
  assert.equal(count(db, 'sale_allocations'), 1);
});

test('a header-only edit leaves every allocation and lot quantity untouched', () => {
  const {
    db, supplierId, customerId, otherCustomerId, productId,
  } = setup();
  const [lotA] = twoLots(db, supplierId, productId);

  const created = createSale(db, salePayload(customerId, [line(productId, 120)]));
  const before = getSale(db, created.id);
  const lotsBefore = lotSnapshot(db);

  // 只改單頭：備註、客戶、日期、稅率、收款狀態，完全不帶 items。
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
  // 改日期不會換單號。
  assert.equal(after.header.doc_no, before.header.doc_no);
  assert.equal(after.header.created_at, before.header.created_at);

  // 稅率 5% → 0：未稅小計不動，稅額與總額重算。
  assert.equal(after.header.tax_rate, 0);
  assert.equal(after.header.subtotal_twd, 96000);
  assert.equal(after.header.tax_twd, 0);
  assert.equal(after.header.total_twd, 96000);

  // 0 → 1 自動補 paid_at；1 → 0 清回 null。
  assert.equal(after.header.paid, 1);
  assert.equal(typeof after.header.paid_at, 'string');
  updateSale(db, created.id, { paid: 0 });
  assert.equal(getSale(db, created.id).header.paid_at, null);

  // 明細、批次分配、庫存數量都必須原封不動。
  assert.deepEqual(getSale(db, created.id).items, before.items);
  assert.deepEqual(lotSnapshot(db), lotsBefore);
  assert.equal(remaining(db, lotA.id), 380);
  assert.equal(count(db, 'sale_items'), 1);
  assert.equal(count(db, 'sale_allocations'), 1);
});

test('editing and deleting an unknown sale reports NOT_FOUND', () => {
  const { db } = setup();

  const updateErr = captureError(() => updateSale(db, 999, { note: 'x' }));
  assert.equal(updateErr.code, 'NOT_FOUND');
  assert.match(updateErr.message, /找不到銷貨單/);

  const deleteErr = captureError(() => deleteSale(db, 999));
  assert.equal(deleteErr.code, 'NOT_FOUND');
  assert.match(deleteErr.message, /找不到銷貨單/);

  // 驗證不會意外建立任何資料。
  assert.equal(count(db, 'sales'), 0);
  assert.equal(count(db, 'sale_items'), 0);
});


test('editing a sale whose period is locked by an issued statement is refused', () => {
  const { db, supplierId, customerId, productId } = setup();
  twoLots(db, supplierId, productId);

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

