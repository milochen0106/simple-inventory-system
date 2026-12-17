// Batch1 B組（帳務）回歸測試：
// 3 無原單退貨上限（歷史量/價上限＋警示留痕，超限僅 admin）
// 5 對帳單作廢改 statement_id 來源欄位（schema v15）；刪付款與沖抵/結清脫鉤
// 6 總覽/進銷存彙總/對帳單 totals 扣退貨（set 零件扣料計入 by_product）
// 7 銷退成本快照隨重播更新；退貨數量浮點加總誤擋
// 金額單位：台幣分；單位成本：毫分。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, SCHEMA_VERSION } from '../src/db.mjs';
import { runAuthContext } from '../src/auth-context.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase, updatePurchase } from '../src/repo/purchases.mjs';
import { createSale, getSale, updateSale } from '../src/repo/sales.mjs';
import { addPayment, deletePayment, listPayments } from '../src/repo/payments.mjs';
import { createReturn, deleteReturn, getReturn } from '../src/repo/returns.mjs';
import {
  createStatement, previewStatement, setStatementStatus,
} from '../src/repo/statements.mjs';
import { dashboard } from '../src/repo/stats.mjs';
import { inventoryFlowSummary } from '../src/repo/reports.mjs';

const operator = { id: 2, username: 'op', role: 'operator' };
const admin = { id: 1, username: 'admin', role: 'admin' };
const asOperator = (fn) => runAuthContext(operator, fn);
const asAdmin = (fn) => runAuthContext(admin, fn);

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  const productId = createProduct(db, { name: '油封', spec: '20*30*4' });
  return { db, supplierId, customerId, productId };
}

function purchase(db, supplierId, productId, { date = '2026-12-01', qty = 100, price = 500 } = {}) {
  return createPurchase(db, {
    supplier_id: supplierId, date, import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty, price_unit: 'pcs', unit_price_twd: price }],
  });
}

function sale(db, customerId, productId, { date = '2026-12-02', qty = 50, price = 1000, tax = 0 } = {}) {
  return createSale(db, {
    customer_id: customerId, date, tax_rate: tax,
    items: [{ product_id: productId, qty, price_unit: 'pcs', unit_price_twd: price }],
  });
}

// ───────────────────────── 3 無原單退貨上限 ─────────────────────────

test('B3: operator no-original sales return beyond history is forbidden, stock unchanged', () => {
  const { db, supplierId, customerId, productId } = setup();
  purchase(db, supplierId, productId, { qty: 101, price: 500 });
  // 無任何銷貨歷史：憑空退 9999 個 @2000（審查 B-02 重現）必須被擋。
  assert.throws(
    () => asOperator(() => createReturn(db, {
      type: 'sales_return', party_id: customerId, date: '2026-12-03',
      settlement: 'refund', tax_rate: 0, anomaly_note: '歷史單補登',
      items: [{ product_id: productId, qty: 9999, price_unit: 'pcs', unit_price_twd: 2000 }],
    })),
    (err) => err.code === 'FORBIDDEN' && /無原單退貨/.test(err.message),
  );
  assert.equal(getProduct(db, productId).stock_qty, 101);
  db.close();
});

test('B3: operator no-original return within history needs anomaly note, then succeeds with audit trace', () => {
  const { db, supplierId, customerId, productId } = setup();
  purchase(db, supplierId, productId);
  sale(db, customerId, productId, { qty: 100, price: 1000 });
  const body = {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  };
  // 無警示備註 → 409 ANOMALY_CONFIRM_REQUIRED（前端跳警示 modal 後帶備註重送）。
  assert.throws(
    () => asOperator(() => createReturn(db, body)),
    (err) => err.code === 'ANOMALY_CONFIRM_REQUIRED',
  );
  const ret = asOperator(() => createReturn(db, { ...body, anomaly_note: '原單遺失，客戶簽收單核對' }));
  assert.equal(ret.total_twd, 10000);
  const audit = db.prepare(
    "select note from audit_log where table_name = 'returns' and record_id = ? and action = 'create'",
  ).get(ret.id);
  assert.match(audit.note, /無原單退貨/);
  assert.match(audit.note, /原單遺失/);
  // 累計再退 95 個超過歷史可退 90 個 → operator 被擋。
  assert.throws(
    () => asOperator(() => createReturn(db, {
      ...body, anomaly_note: '再退',
      items: [{ product_id: productId, qty: 95, price_unit: 'pcs', unit_price_twd: 1000 }],
    })),
    (err) => err.code === 'FORBIDDEN',
  );
  // 單價超過歷史最高售價（1000）→ operator 被擋。
  assert.throws(
    () => asOperator(() => createReturn(db, {
      ...body, anomaly_note: '異價',
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 9999 }],
    })),
    (err) => err.code === 'FORBIDDEN',
  );
  db.close();
});

test('B3: purchase return without original capped by supplier history qty and price', () => {
  const { db, supplierId, productId } = setup();
  purchase(db, supplierId, productId, { qty: 50, price: 1234 });
  // 審查 B-02：無原單退 50 個 @9999（原進價 1234）不可。
  assert.throws(
    () => asOperator(() => createReturn(db, {
      type: 'purchase_return', party_id: supplierId, date: '2026-12-03',
      settlement: 'pending', tax_rate: 0, anomaly_note: '補登',
      items: [{ product_id: productId, qty: 50, price_unit: 'pcs', unit_price_twd: 9999 }],
    })),
    (err) => err.code === 'FORBIDDEN',
  );
  const ok = asOperator(() => createReturn(db, {
    type: 'purchase_return', party_id: supplierId, date: '2026-12-03',
    settlement: 'pending', tax_rate: 0, anomaly_note: '原單遺失，送貨單核對',
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1234 }],
  }));
  assert.equal(ok.total_twd, 12340);
  assert.equal(getProduct(db, productId).stock_qty, 40);
  db.close();
});

test('B3: admin may exceed history cap only with anomaly note (legit backfill)', () => {
  const { db, supplierId, customerId, productId } = setup();
  purchase(db, supplierId, productId, { qty: 10, price: 500 });
  const body = {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 1000 }],
  };
  assert.throws(
    () => asAdmin(() => createReturn(db, body)),
    (err) => err.code === 'ANOMALY_CONFIRM_REQUIRED',
  );
  const ret = asAdmin(() => createReturn(db, { ...body, anomaly_note: '系統上線前歷史銷貨退回' }));
  assert.equal(ret.total_twd, 5000);
  assert.equal(getProduct(db, productId).stock_qty, 15);
  db.close();
});

// ───────────────────────── 5 statement_id 與刪付款脫鉤 ─────────────────────────

test('B5: voiding statement removes only its own payments, manual same-note payment survives', () => {
  const { db, supplierId, customerId, productId } = setup();
  purchase(db, supplierId, productId);
  const s = sale(db, customerId, productId, { qty: 10, price: 1000 }); // 總額 10000
  const stmtId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25',
  });
  const docNo = db.prepare('select doc_no from statements where id = ?').get(stmtId).doc_no;
  // 手動收款 100 分，備註恰與系統結清文字相同（審查 M-2 重現）。
  const manual = addPayment(db, 'sale', s.id, {
    amount_twd: 100, paid_date: '2026-12-05', method: 'cash', note: `對帳單結清 ${docNo}`,
  });
  assert.equal(manual.statement_id ?? null, null);
  setStatementStatus(db, stmtId, 'issued');
  setStatementStatus(db, stmtId, 'paid');
  const payments = listPayments(db, 'sale', s.id);
  assert.equal(payments.length, 2);
  const auto = payments.find((p) => p.id !== manual.id);
  assert.equal(auto.statement_id, stmtId);
  assert.equal(auto.amount_twd, 9900);
  assert.equal(getSale(db, s.id).header.paid_amount_twd, 10000);

  setStatementStatus(db, stmtId, 'void');
  const after = listPayments(db, 'sale', s.id);
  assert.equal(after.length, 1);
  assert.equal(after[0].id, manual.id);
  assert.equal(getSale(db, s.id).header.paid_amount_twd, 100);
  db.close();
});

test('B5: deletePayment blocked for return-offset and statement payments, manual ok', () => {
  const { db, supplierId, customerId, productId } = setup();
  purchase(db, supplierId, productId);
  const s = sale(db, customerId, productId, { qty: 10, price: 1000 }); // 10000
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: s.id, settlement: 'offset', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  const offsetId = getReturn(db, ret.id).header.offset_payment_id;
  assert.ok(offsetId);
  assert.throws(
    () => deletePayment(db, offsetId),
    (err) => err.code === 'CONFLICT' && /退貨沖抵/.test(err.message),
  );
  // 脫鉤未發生：退貨仍已沖抵、原單已收不變。
  assert.equal(getReturn(db, ret.id).header.pending_amount_twd, 0);
  assert.equal(getSale(db, s.id).header.paid_amount_twd, 1000);
  // 刪除退貨單仍可連帶移除沖抵付款（內部路徑）。
  deleteReturn(db, ret.id);
  assert.equal(getSale(db, s.id).header.paid_amount_twd, 0);

  // 對帳單結清付款不可單獨刪除。
  const stmtId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25',
  });
  setStatementStatus(db, stmtId, 'issued');
  setStatementStatus(db, stmtId, 'paid');
  const auto = listPayments(db, 'sale', s.id)[0];
  assert.equal(auto.statement_id, stmtId);
  assert.throws(
    () => deletePayment(db, auto.id),
    (err) => err.code === 'CONFLICT' && /對帳單結清/.test(err.message),
  );
  assert.equal(getSale(db, s.id).header.paid_amount_twd, 10000);
  db.close();
});

test('B5: migration v14->v15 adds statement_id and backfills only system statement payments', () => {
  const { db, supplierId, customerId, productId } = setup();
  purchase(db, supplierId, productId);
  const s = sale(db, customerId, productId, { qty: 10, price: 1000 });
  const stmtId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25',
  });
  const docNo = db.prepare('select doc_no from statements where id = ?').get(stmtId).doc_no;
  const manual = addPayment(db, 'sale', s.id, {
    amount_twd: 100, paid_date: '2026-12-05', method: 'cash', note: `對帳單結清 ${docNo}`,
  });
  setStatementStatus(db, stmtId, 'issued');
  setStatementStatus(db, stmtId, 'paid');
  const auto = listPayments(db, 'sale', s.id).find((p) => p.id !== manual.id);

  // 降回 v14 形狀（無 statement_id 欄與索引）後重跑遷移。
  db.exec('DROP INDEX IF EXISTS idx_payments_statement');
  db.exec('ALTER TABLE payments DROP COLUMN statement_id');
  db.exec('PRAGMA user_version = 14');
  migrate(db);
  assert.equal(SCHEMA_VERSION, 16);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 16);
  const rows = listPayments(db, 'sale', s.id);
  assert.equal(rows.find((p) => p.id === auto.id).statement_id, stmtId);
  assert.equal(rows.find((p) => p.id === manual.id).statement_id, null);
  // 遷移冪等：再跑一次不重複回填/不報錯。
  migrate(db);
  assert.equal(listPayments(db, 'sale', s.id).find((p) => p.id === auto.id).statement_id, stmtId);
  db.close();
});

// ───────────────────────── 6 報表扣退貨 ─────────────────────────

test('B6: dashboard sales/purchases/gross profit are net of returns', () => {
  const { db, supplierId, customerId, productId } = setup();
  purchase(db, supplierId, productId, { qty: 100, price: 500 }); // 進貨未稅 50000
  const s = sale(db, customerId, productId, { qty: 50, price: 1000 }); // 銷貨 50000 成本 25000
  createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: s.id, settlement: 'offset', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  }); // 銷退未稅 10000 成本 5000
  const p2 = purchase(db, supplierId, productId, { date: '2026-12-04', qty: 10, price: 500 });
  createReturn(db, {
    type: 'purchase_return', party_id: supplierId, date: '2026-12-05',
    original_doc_id: p2.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 500 }],
  }); // 進退未稅 2500
  const dash = dashboard(db, '2026-12-14');
  assert.equal(dash.sales.net, 40000); // 50000 - 10000
  assert.equal(dash.sales.gross, 40000);
  assert.equal(dash.purchases.net, 52500); // (50000+5000) - 2500
  assert.equal(dash.gross_profit, 20000); // 40000 - (25000-5000)
  assert.equal(dash.margin, 50);
  assert.equal(dash.returns.sales_return_total, 10000);
  db.close();
});

test('B6: inventory-flow by_product includes set component deduction and return restock', () => {
  const { db, supplierId, customerId } = setup();
  const a = createProduct(db, { name: '油封A' });
  const b = createProduct(db, { name: '油封B' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas', tax_rate: 0,
    items: [
      { product_id: a, qty: 150, price_unit: 'pcs', unit_price_twd: 500 },
      { product_id: b, qty: 100, price_unit: 'pcs', unit_price_twd: 500 },
    ],
  });
  const setId = createProduct(db, {
    name: '套件', product_type: 'set',
    components: [
      { component_product_id: a, qty_per_set: 2 },
      { component_product_id: b, qty_per_set: 3 },
    ],
  });
  const setSale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 15, price_unit: 'set', unit_price_twd: 5000 }],
  });
  sale(db, customerId, a, { date: '2026-12-02', qty: 20, price: 1000 });
  createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: setSale.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: setId, qty: 2, price_unit: 'set', unit_price_twd: 5000 }],
  });
  const flow = inventoryFlowSummary(db, { from: '2026-11-26', to: '2026-12-25' });
  const rowA = flow.by_product.find((r) => r.product_id === a);
  const rowB = flow.by_product.find((r) => r.product_id === b);
  const rowSet = flow.by_product.find((r) => r.product_id === setId);
  // A：進 150、銷 20＋set 扣料 30＝50、銷退回補 4 → 期末 104 與庫存勾稽。
  assert.equal(rowA.purchase_qty, 150);
  assert.equal(rowA.sales_qty, 50);
  assert.equal(rowA.sales_component_qty, 30);
  assert.equal(rowA.sales_return_qty, 4);
  assert.equal(rowA.sales_return_component_qty, 4);
  assert.equal(rowA.purchase_qty - rowA.sales_qty + rowA.sales_return_qty, getProduct(db, a).stock_qty);
  assert.equal(getProduct(db, a).stock_qty, 104);
  // B：僅被 set 扣料 45、回補 6。
  assert.equal(rowB.sales_qty, 45);
  assert.equal(rowB.sales_return_qty, 6);
  assert.equal(rowB.purchase_qty - rowB.sales_qty + rowB.sales_return_qty, getProduct(db, b).stock_qty);
  // set 列維持組數；零件金額不含 set 內含（避免與 set 列重複計金額）。
  assert.equal(rowSet.sales_qty, 15);
  assert.equal(rowSet.sales_return_qty, 2);
  assert.equal(rowA.sales_amount_twd, 20000);
  db.close();
});

test('B6: statement totals net/tax/gross are net of returns, balance unchanged', () => {
  const { db, supplierId, customerId, productId } = setup();
  purchase(db, supplierId, productId, { qty: 200, price: 500 });
  const s = sale(db, customerId, productId, { qty: 100, price: 1000, tax: 0.05 }); // 未稅100000 稅5000 含稅105000
  createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: s.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  }); // 銷退未稅10000 稅500 含稅10500 沖抵
  addPayment(db, 'sale', s.id, { amount_twd: 20000, paid_date: '2026-12-04', method: 'cash' });
  const preview = previewStatement(db, {
    type: 'customer', party_id: customerId, start: '2026-11-26', end: '2026-12-25',
  });
  assert.equal(preview.totals.net, 90000);
  assert.equal(preview.totals.tax, 4500);
  assert.equal(preview.totals.gross, 94500);
  assert.equal(preview.totals.docs_gross, 105000);
  assert.equal(preview.totals.returns_gross, 10500);
  assert.equal(preview.totals.paid, 30500); // 沖抵10500＋現金20000
  assert.equal(preview.totals.balance, 74500); // 105000-30500，與 closing 一致
  assert.equal(preview.totals.closing_balance, 74500);
  db.close();
});

// ───────────────────────── 7 銷退成本重播＋浮點 ─────────────────────────

test('B7: sales return cost snapshot follows replay after early purchase correction (part)', () => {
  const { db, supplierId, customerId, productId } = setup();
  const p = purchase(db, supplierId, productId, { qty: 100, price: 1000 }); // @NT$10
  const s = sale(db, customerId, productId, { qty: 10, price: 2000 });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  assert.equal(getReturn(db, ret.id).header.cost_twd, 10000);
  // 更正進貨單價 1000 → 3000 分：銷貨成本與銷退成本須同步變 30000。
  updatePurchase(db, p.id, {
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 3000 }],
  });
  assert.equal(getSale(db, s.id).header.cost_twd, 30000);
  const retAfter = getReturn(db, ret.id);
  assert.equal(retAfter.header.cost_twd, 30000);
  assert.equal(retAfter.items[0].unit_cost_milli, 3000000);
  assert.equal(retAfter.items[0].cost_twd, 30000);
  const product = getProduct(db, productId);
  assert.equal(product.stock_qty, 100);
  assert.equal(product.avg_cost_milli, 3000000); // 貨全數在庫，平均成本應為 3000 分
  db.close();
});

test('B7: sales return cost snapshot follows replay after early purchase correction (set)', () => {
  const { db, supplierId, customerId } = setup();
  const a = createProduct(db, { name: '油封A' });
  const p = purchase(db, supplierId, a, { qty: 100, price: 1000 });
  const setId = createProduct(db, {
    name: '套件', product_type: 'set',
    components: [{ component_product_id: a, qty_per_set: 2 }],
  });
  const s = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 10, price_unit: 'set', unit_price_twd: 5000 }],
  });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: setId, qty: 10, price_unit: 'set', unit_price_twd: 5000 }],
  });
  assert.equal(getReturn(db, ret.id).header.cost_twd, 20000); // 10組×2×1000
  updatePurchase(db, p.id, {
    items: [{ product_id: a, qty: 100, price_unit: 'pcs', unit_price_twd: 3000 }],
  });
  assert.equal(getSale(db, s.id).header.cost_twd, 60000);
  const retAfter = getReturn(db, ret.id);
  assert.equal(retAfter.header.cost_twd, 60000);
  assert.equal(retAfter.items[0].components[0].unit_cost_milli, 3000000);
  assert.equal(retAfter.items[0].components[0].cost_twd, 60000);
  assert.equal(retAfter.items[0].cost_twd, 60000);
  const product = getProduct(db, a);
  assert.equal(product.stock_qty, 100);
  assert.equal(product.avg_cost_milli, 3000000);
  db.close();
});

test('B7: fractional return quantities 0.1+0.2 do not falsely block later returns or sale edit', () => {
  const { db, supplierId, customerId, productId } = setup();
  purchase(db, supplierId, productId, { qty: 100, price: 500 });
  const s = sale(db, customerId, productId, { qty: 10, price: 1000 });
  for (const qty of [0.1, 0.2]) {
    createReturn(db, {
      type: 'sales_return', party_id: customerId, date: '2026-12-03',
      original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
      items: [{ product_id: productId, qty, price_unit: 'pcs', unit_price_twd: 1000 }],
    });
  }
  // 第三次退 0.1：舊版 sum(ri.qty)=0.30000000000000004 被誤擋「超過 3 位小數」。
  const third = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-04',
    original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 0.1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.ok(third.id);
  // 編輯原銷貨（數量不變）同樣不可誤擋。
  updateSale(db, s.id, {
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  db.close();
});

test('B3 HTTP: operator no-original return 409 without note, 201 within history, 403 beyond', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { startServer } = await import('../server.mjs');
  const { setupAdmin, login, authedFetch } = await import('./auth-helper.mjs');
  const { todayTaipei } = await import('../src/repo/controls.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'inv-accounting-batch1-'));
  const started = await startServer({
    dbFile: join(dir, 'test.db'), port: 0, openBrowser: false, autoBackup: false,
  });
  t.after(async () => { await started.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${started.port}`;
  const today = todayTaipei();
  const { cookie } = await setupAdmin(base);
  const adminFetch = authedFetch(cookie);
  const call = async (fetchFn, method, path, body) => {
    const res = await fetchFn(`${base}${path}`, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  await call(adminFetch, 'POST', '/api/users',
    { username: 'operator', password: 'Operator1234', role: 'operator' });
  const opFetch = authedFetch((await login(base, 'operator', 'Operator1234')).cookie);
  const supplierId = (await call(adminFetch, 'POST', '/api/suppliers', { name: '供應商' })).body.data.id;
  const customerId = (await call(adminFetch, 'POST', '/api/customers', { name: '客戶' })).body.data.id;
  const productId = (await call(adminFetch, 'POST', '/api/products', { name: '油封' })).body.data.id;
  await call(adminFetch, 'POST', '/api/purchases', {
    supplier_id: supplierId, date: today, import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  await call(adminFetch, 'POST', '/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  const body = {
    type: 'sales_return', party_id: customerId, date: today,
    settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 2, price_unit: 'pcs', unit_price_twd: 1000 }],
  };
  const noNote = await call(opFetch, 'POST', '/api/returns', body);
  assert.equal(noNote.status, 409);
  assert.equal(noNote.body.details?.code, 'ANOMALY_CONFIRM_REQUIRED');
  assert.equal(noNote.body.details?.anomalies?.[0]?.code, 'NO_ORIGINAL_RETURN');
  const ok = await call(opFetch, 'POST', '/api/returns',
    { ...body, anomaly_note: '原單遺失，簽收單核對' });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const beyond = await call(opFetch, 'POST', '/api/returns', {
    ...body, anomaly_note: '超量',
    items: [{ product_id: productId, qty: 9999, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.equal(beyond.status, 403);
});
