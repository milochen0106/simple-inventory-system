import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { AppError } from '../src/errors.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { createSale } from '../src/repo/sales.mjs';
import { createStatement, setStatementStatus } from '../src/repo/statements.mjs';
import {
  createInventoryAdjustment,
  deleteInventoryAdjustment,
  getInventoryAdjustment,
  updateInventoryAdjustment,
} from '../src/repo/inventory-adjustments.mjs';
import { startServer } from '../server.mjs';
import { setupAdmin } from './auth-helper.mjs';

function setup() {
  const db = openDb();
  const productId = createProduct(db, { name: 'O-Ring', spec: '10*2' });
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  return { db, productId, supplierId, customerId };
}

function purchase(db, supplierId, productId, date, qty, cost) {
  return createPurchase(db, {
    supplier_id: supplierId, date, import_mode: 'overseas', tax_rate: 0, tax_in_cost: 0,
    customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productId, qty, price_unit: 'pcs', unit_price_twd: cost }],
  });
}

function adjustment(db, productId, date, qtyDelta, unitCost, reason = 'count') {
  return createInventoryAdjustment(db, {
    product_id: productId, date, qty_delta: qtyDelta, unit_cost_milli: unitCost, reason, note: '盤點調整',
  });
}

/** 建立已開立帳單，鎖定 2026-12-01～2026-12-31（客戶對帳單）。 */
function lockDecember(db, customerId) {
  const statementId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-12-01', period_end: '2026-12-31',
  });
  setStatementStatus(db, statementId, 'issued');
  return statementId;
}

function expectPeriodLocked(fn, { start = '2026-12-01', end = '2026-12-31', docNo = /ST202612-C-001/ } = {}) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof AppError, '應為 AppError');
    assert.equal(err.code, 'PERIOD_LOCKED');
    assert.equal(err.details.period_start, start);
    assert.equal(err.details.period_end, end);
    assert.equal(err.details.statement_status, 'issued');
    assert.match(err.message, new RegExp(`${start}～${end}`));
    assert.match(err.message, docNo);
    assert.match(err.details.doc_no, docNo);
    return true;
  });
}

test('D5-T1: unlocked period adjustment succeeds (normal case)', () => {
  const { db, productId } = setup();
  const created = adjustment(db, productId, '2026-12-01', 10, 15000, 'opening');
  assert.equal(getProduct(db, productId).stock_qty, 10);
  assert.equal(getInventoryAdjustment(db, created.id).doc_no, 'A20261201-001');
});

test('D5-T2: create in a locked period is rejected 409 PERIOD_LOCKED', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-12-01', 10, 10000);
  lockDecember(db, customerId);
  expectPeriodLocked(() => adjustment(db, productId, '2026-12-02', 10, 20000));
  assert.equal(db.prepare('select count(*) c from inventory_adjustments').get().c, 0);
});

test('D5-T3: negative adjustment in a locked period is also rejected (D5-4 loophole)', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-12-01', 10, 10000);
  lockDecember(db, customerId);
  // 負調整不改變平均成本：舊重播邏輯不會觸發鎖定，D5 檢查必須先擋下。
  expectPeriodLocked(() => adjustment(db, productId, '2026-12-02', -2, null));
  assert.equal(getProduct(db, productId).stock_qty, 10);
});

test('D5-T4: update checks both the original and the new period', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-11-01', 10, 10000);
  const adj = adjustment(db, productId, '2026-11-02', 5, 10000);
  lockDecember(db, customerId);
  // 移入鎖定期間 → 拒絕
  expectPeriodLocked(() => updateInventoryAdjustment(db, adj.id, { date: '2026-12-02' }));
  // 原日期已鎖定，改數量亦拒絕
  const lockedAdj = adjustment(db, productId, '2026-11-03', 2, 10000);
  const lockedId = createStatement(db, {
    type: 'supplier', party_id: supplierId,
    period_start: '2026-11-01', period_end: '2026-11-30',
  });
  setStatementStatus(db, lockedId, 'issued');
  assert.throws(() => updateInventoryAdjustment(db, lockedAdj.id, { qty_delta: 3 }),
    (err) => err.code === 'PERIOD_LOCKED' && err.details.period_start === '2026-11-01');
  // 未鎖定日期（2026-10 月，不在 11 月或 12 月鎖定期間內）的修改仍可進行
  const freeAdj = adjustment(db, productId, '2026-10-15', 2, 10000);
  const ok = updateInventoryAdjustment(db, freeAdj.id, { qty_delta: 6 });
  assert.equal(ok.qty_delta, 6);
});

test('D5-T5: delete in a locked period is rejected; delete in an unlocked period works', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-11-01', 10, 10000);
  const lockedAdj = adjustment(db, productId, '2026-11-02', 5, 10000);
  const freeAdj = adjustment(db, productId, '2026-12-05', 2, 10000);
  const lockedId = createStatement(db, {
    type: 'supplier', party_id: supplierId,
    period_start: '2026-11-01', period_end: '2026-11-30',
  });
  setStatementStatus(db, lockedId, 'issued');
  assert.throws(() => deleteInventoryAdjustment(db, lockedAdj.id),
    (err) => err.code === 'PERIOD_LOCKED');
  assert.ok(getInventoryAdjustment(db, lockedAdj.id));
  deleteInventoryAdjustment(db, freeAdj.id);
  assert.throws(() => getInventoryAdjustment(db, freeAdj.id),
    (err) => err.code === 'NOT_FOUND');
});

test('D5-T6: a supplier statement also locks adjustments (strict rule, no party on adjustments)', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-12-01', 10, 10000);
  const statementId = createStatement(db, {
    type: 'supplier', party_id: supplierId,
    period_start: '2026-12-01', period_end: '2026-12-31',
  });
  setStatementStatus(db, statementId, 'issued');
  expectPeriodLocked(() => adjustment(db, productId, '2026-12-15', 1, 10000), { docNo: /ST202612-S-001/ });
  // 草稿帳單不鎖定
  const draftId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2027-01-01', period_end: '2027-01-31',
  });
  assert.equal(db.prepare('select status from statements where id=?').get(draftId).status, 'draft');
  const ok = adjustment(db, productId, '2027-01-15', 1, 10000);
  assert.ok(ok.id);
});

test('D5-T7: rejected attempts are written to audit_log with period and locking statement', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-12-01', 10, 10000);
  lockDecember(db, customerId);
  assert.throws(() => adjustment(db, productId, '2026-12-02', 10, 20000));
  const rejects = db.prepare(
    "select * from audit_log where action='reject' and table_name='inventory_adjustments'",
  ).all();
  assert.equal(rejects.length, 1);
  assert.match(rejects[0].note, /2026-12-01～2026-12-31/);
  assert.match(rejects[0].note, /ST202612-C-001/);
  const payload = JSON.parse(rejects[0].before_json);
  assert.equal(payload.qty_delta, 10);
  assert.equal(payload.date, '2026-12-02');
});

test('D5-T8: legal correction path — correction adjustment in an unlocked period works', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-11-01', 10, 10000);
  const original = adjustment(db, productId, '2026-11-02', 5, 10000);
  const lockedId = createStatement(db, {
    type: 'supplier', party_id: supplierId,
    period_start: '2026-11-01', period_end: '2026-11-30',
  });
  setStatementStatus(db, lockedId, 'issued');
  // 已鎖定期間的原調整不可改；改在未鎖定的 12 月以 correction 更正，備註註明原單號
  assert.throws(() => updateInventoryAdjustment(db, original.id, { qty_delta: 3 }),
    (err) => err.code === 'PERIOD_LOCKED');
  const correction = createInventoryAdjustment(db, {
    product_id: productId, date: '2026-12-01', qty_delta: -2, unit_cost_milli: null,
    reason: 'correction', note: `更正 ${original.doc_no}（數量 5 改為 3）`,
  });
  assert.equal(getInventoryAdjustment(db, correction.id).reason, 'correction');
  assert.match(getInventoryAdjustment(db, correction.id).note, new RegExp(original.doc_no));
  assert.equal(getProduct(db, productId).stock_qty, 13);
});

test('D5-T9: period boundaries — 26th (first day) and 25th (last day) follow periodFor()', () => {
  const { db, productId, supplierId, customerId } = setup();
  purchase(db, supplierId, productId, '2026-11-26', 10, 10000);
  // 帳務期間 2026-11-26～2026-12-25（periodFor('2026-12-10') 的期間）
  const statementId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25',
  });
  setStatementStatus(db, statementId, 'issued');
  // 期間首日 26 日、末日 25 日皆在鎖定期間內
  assert.throws(() => adjustment(db, productId, '2026-11-26', 1, 10000),
    (err) => err.code === 'PERIOD_LOCKED');
  assert.throws(() => adjustment(db, productId, '2026-12-25', 1, 10000),
    (err) => err.code === 'PERIOD_LOCKED');
  // 期間外一日（2026-12-26，屬下一期間）可正常建立
  const ok = adjustment(db, productId, '2026-12-26', 1, 10000);
  assert.ok(ok.id);
  assert.equal(getProduct(db, productId).stock_qty, 11);
});

test('D5-HTTP: locked adjustment create returns HTTP 409 with period and statement details', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-adj-http-'));
  const { port, close } = await startServer({ dbFile: join(tmpDir, 'test.db'), port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // D1：以管理者身分登入後執行。
    const { cookie } = await setupAdmin(baseUrl);
    const post = (path, body) => fetch(`${baseUrl}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
    });
    const productId = (await (await post('/api/products', { name: 'O-Ring', spec: '10*2' })).json()).data.id;
    const supplierId = (await (await post('/api/suppliers', { name: '供應商', payment_type: 'monthly' })).json()).data.id;
    const customerId = (await (await post('/api/customers', { name: '客戶' })).json()).data.id;
    const purchaseRes = await post('/api/purchases', {
      supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas', tax_rate: 0,
      tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
      items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 10000 }],
    });
    assert.equal(purchaseRes.status, 200);
    const statementId = (await (await post('/api/statements', {
      type: 'customer', party_id: customerId,
      period_start: '2026-12-01', period_end: '2026-12-31',
    })).json()).data.id;
    const issueRes = await post(`/api/statements/${statementId}/status`, { status: 'issued' });
    assert.equal(issueRes.status, 200);

    const res = await post('/api/inventory-adjustments', {
      product_id: productId, date: '2026-12-02', qty_delta: 5, unit_cost_milli: 10000, reason: 'count',
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.match(body.error, /2026-12-01～2026-12-31/);
    assert.equal(body.details.period_start, '2026-12-01');
    assert.equal(body.details.statement_status, 'issued');
    assert.ok(body.details.doc_no);
  } finally {
    await close();
  }
});
