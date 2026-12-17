// Sprint 10 驗收：F4 客戶別價生效日/歷史、M2 到期日/付款條件/帳齡/支票、
// M3 信用額度警示（409＋備註必填、不硬擋、稽核留痕）、reader 遮蔽、v11→v12 遷移。
//
// 手算（單位：分）：
//  F4：預設價 50,000；客戶別價 2026-12-01 生效 45,000、2027-01-01 生效 48,000。
//      2026-11-30 帶價→預設 50,000；12-15→45,000；2027-01-01→48,000。
//  M2 到期：月結 25 日結帳、次月月底：12-10 單→期末 12-25→2027-01-31；
//      12-26 單→期末 2027-01-25→2027-02-28。次月 15 日：12-10→2027-01-15。
//      結帳日後 30 天：12-10→12-25+30=2027-01-24。自訂 45 天：12-10+45=2027-01-24。
//  帳齡（today=2026-12-14，到期日基準）：
//      未到期 10,000（due 12-31）；逾期14天 20,000（due 11-30）；
//      逾期55天 30,000（due 10-20）；逾期85天 40,000（due 09-20）；
//      逾期135天 50,000（due 08-01）；合計 150,000，單據日基準合計相同。
//  M3：額度 100,000、既有未收 80,000、本單 30,000→合計 110,000 超額 10,000。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty, getParty, listParties, updateParty } from '../src/repo/parties.mjs';
import { createPurchase, getPurchase } from '../src/repo/purchases.mjs';
import { createSale, getSale, updateSale } from '../src/repo/sales.mjs';
import {
  deleteCustomerPrice, listCustomerPriceHistory, resolveCustomerPrice, upsertCustomerPrice,
} from '../src/repo/customer-prices.mjs';
import { computeDueDate } from '../src/repo/payment-terms.mjs';
import {
  addPayment, aging, listPayments, setCheckCleared, unclearedChecks,
} from '../src/repo/payments.mjs';
import { detectCreditWarnings, todayTaipei } from '../src/repo/controls.mjs';
import { paymentsSummary } from '../src/repo/reports.mjs';
import { startServer } from '../server.mjs';
import { login, setupAdmin, authedFetch, downgradeUnitCostColumns } from './auth-helper.mjs';

function setup() {
  const db = openDb(':memory:');
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  const productId = createProduct(db, {
    name: '油封A', spec: 'A', default_sale_price_twd: 50000,
  });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-08-01', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1000, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  return { db, supplierId, customerId, productId };
}

test('F4: effective-date pricing, future price not applied early, history traces all changes', () => {
  const { db, customerId, productId } = setup();
  upsertCustomerPrice(db, {
    customer_id: customerId, product_id: productId, price_twd: 45000,
    effective_from: '2026-12-01', note: '12月起',
  });
  const future = upsertCustomerPrice(db, {
    customer_id: customerId, product_id: productId, price_twd: 48000,
    effective_from: '2027-01-01', note: '明年調漲',
  });
  // 生效日前後帶價
  assert.deepEqual(
    (({ price_twd, source }) => ({ price_twd, source }))(
      resolveCustomerPrice(db, customerId, productId, '2026-11-30')),
    { price_twd: 50000, source: 'default' },
  );
  assert.equal(resolveCustomerPrice(db, customerId, productId, '2026-12-15').price_twd, 45000);
  assert.equal(resolveCustomerPrice(db, customerId, productId, '2026-12-31').price_twd, 45000);
  assert.equal(resolveCustomerPrice(db, customerId, productId, '2027-01-01').price_twd, 48000);
  // 銷貨依單據日帶價；手動覆寫不變
  const saleDec = createSale(db, {
    customer_id: customerId, date: '2026-12-15', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs' }],
  });
  assert.equal(getSale(db, saleDec.id).items[0].unit_price_twd, 45000);
  const saleJan = createSale(db, {
    customer_id: customerId, date: '2027-01-05', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs' }],
  });
  assert.equal(getSale(db, saleJan.id).items[0].unit_price_twd, 48000);
  const saleManual = createSale(db, {
    customer_id: customerId, date: '2026-12-15', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 12345 }],
  });
  assert.equal(getSale(db, saleManual.id).items[0].unit_price_twd, 12345);
  // 修改同生效日價格、刪除未來價：歷史全留痕
  upsertCustomerPrice(db, {
    customer_id: customerId, product_id: productId, price_twd: 46000,
    effective_from: '2026-12-01', note: '更正',
  });
  deleteCustomerPrice(db, future.id, { note: '取消調漲' });
  const history = listCustomerPriceHistory(db, { customer_id: customerId });
  assert.deepEqual(history.map((h) => h.action), ['delete', 'update', 'create', 'create']);
  const update = history.find((h) => h.action === 'update');
  assert.equal(update.old_price_twd, 45000);
  assert.equal(update.new_price_twd, 46000);
  assert.equal(update.effective_from, '2026-12-01');
  const del = history.find((h) => h.action === 'delete');
  assert.equal(del.old_price_twd, 48000);
  assert.equal(del.new_price_twd, null);
  // 刪除後 2027 年帶價回到 12 月生效價
  assert.equal(resolveCustomerPrice(db, customerId, productId, '2027-02-01').price_twd, 46000);
  // 商品維度查詢亦可
  assert.equal(listCustomerPriceHistory(db, { product_id: productId }).length, 4);
  db.close();
});

test('M2: due-date computation for monthly/prepaid/custom rules', () => {
  const monthly = {
    payment_term_type: 'monthly', payment_cutoff_day: 25,
    payment_due_rule: 'next_month_end',
  };
  assert.equal(computeDueDate(monthly, '2026-12-10'), '2027-01-31');
  assert.equal(computeDueDate(monthly, '2026-12-25'), '2027-01-31');
  assert.equal(computeDueDate(monthly, '2026-12-26'), '2027-02-28');
  assert.equal(computeDueDate(
    { ...monthly, payment_due_rule: 'next_month_day', payment_due_day: 15 }, '2026-12-10',
  ), '2027-01-15');
  assert.equal(computeDueDate(
    { ...monthly, payment_due_rule: 'next_month_day', payment_due_day: 31 }, '2026-12-26',
  ), '2027-02-28');
  assert.equal(computeDueDate(
    { ...monthly, payment_due_rule: 'days_after_cutoff', payment_custom_days: 30 }, '2026-12-10',
  ), '2027-01-24');
  assert.equal(computeDueDate(
    { payment_term_type: 'custom', payment_custom_days: 45 }, '2026-12-10',
  ), '2027-01-24');
  assert.equal(computeDueDate({ payment_term_type: 'prepaid' }, '2026-12-10'), '2026-12-10');
  // 結帳日 31 遇 2 月取月底
  assert.equal(computeDueDate(
    { ...monthly, payment_cutoff_day: 31 }, '2027-02-10',
  ), '2027-03-31');
});

test('M2: party terms snapshot on docs, per-doc due override audited, master change not retroactive', () => {
  const { db, supplierId, customerId, productId } = setup();
  // 預設月結 25/次月月底
  const sale1 = createSale(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.equal(getSale(db, sale1.id).header.due_date, '2027-01-31');
  assert.equal(getSale(db, sale1.id).header.due_date_estimated, 0);
  // 改主檔條件：舊單不回溯、新單套新條件
  updateParty(db, 'customer', customerId, {
    payment_term_type: 'custom', payment_custom_days: 10,
  });
  assert.equal(getSale(db, sale1.id).header.due_date, '2027-01-31');
  const sale2 = createSale(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.equal(getSale(db, sale2.id).header.due_date, '2026-12-20');
  // 逐單改到期日留稽核
  updateSale(db, sale2.id, { due_date: '2027-03-15' });
  assert.equal(getSale(db, sale2.id).header.due_date, '2027-03-15');
  const audit = db.prepare(
    "select note from audit_log where table_name = 'sales' and record_id = ? order by id desc",
  ).get(sale2.id);
  assert.match(audit.note, /到期日修改：2026-12-20 → 2027-03-15/);
  // 供應商預付：到期=單據日且自動付款
  updateParty(db, 'supplier', supplierId, { payment_term_type: 'prepaid' });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-12', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  assert.equal(getPurchase(db, purchase.id).header.due_date, '2026-12-12');
  assert.equal(getPurchase(db, purchase.id).header.paid, 1);
  db.close();
});

test('M2: aging by due date buckets and doc-basis total reconcile', () => {
  const { db, customerId, productId } = setup();
  const mk = (date, due, amount) => createSale(db, {
    customer_id: customerId, date, due_date: due, tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: amount }],
  });
  mk('2026-11-10', '2026-12-31', 10000);
  mk('2026-10-01', '2026-11-30', 20000);
  mk('2026-09-01', '2026-10-20', 30000);
  mk('2026-08-15', '2026-09-20', 40000);
  mk('2026-08-02', '2026-08-01', 50000);
  const due = aging(db, 'customer', '2026-12-14');
  assert.equal(due.basis, 'due');
  assert.deepEqual(
    [due.totals.not_due, due.totals.overdue_1_30, due.totals.overdue_31_60,
      due.totals.overdue_61_90, due.totals.overdue_90_plus, due.totals.total],
    [10000, 20000, 30000, 40000, 50000, 150000],
  );
  const doc = aging(db, 'customer', '2026-12-14', { basis: 'doc' });
  assert.equal(doc.totals.total, due.totals.total);
  db.close();
});

test('M2: structured payment method, check fields, uncleared filter and cleared marking', () => {
  const { db, customerId, productId } = setup();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100000 }],
  });
  const check = addPayment(db, 'sale', sale.id, {
    amount_twd: 40000, paid_date: '2026-12-10', method: '支票',
    check_no: 'A123456', check_due_date: '2026-12-20',
  });
  assert.equal(check.method, 'check');
  assert.equal(check.check_no, 'A123456');
  addPayment(db, 'sale', sale.id, {
    amount_twd: 10000, paid_date: '2026-12-11', method: 'transfer',
  });
  const payments = listPayments(db, 'sale', sale.id);
  assert.deepEqual(payments.map((p) => p.method_label), ['支票', '匯款']);
  // 未兌現支票（票到期日 >= 今天）
  let uncleared = unclearedChecks(db, { today: '2026-12-14' });
  assert.equal(uncleared.count, 1);
  assert.equal(uncleared.receipts_twd, 40000);
  // 票到期日已過（預設不列；includeOverdue 才列）
  assert.equal(unclearedChecks(db, { today: '2026-12-21' }).count, 0);
  assert.equal(
    unclearedChecks(db, { today: '2026-12-21', includeOverdue: true }).entries[0].overdue, true,
  );
  // 結帳報表篩未兌現支票
  const summary = paymentsSummary(db, {
    from: '2026-12-01', to: '2026-12-31', uncleared_checks: true, today: '2026-12-14',
  });
  assert.equal(summary.uncleared_checks.count, 1);
  assert.equal(summary.entries.find((e) => e.method === 'check').check_no, 'A123456');
  // 標記兌現後不再列入
  setCheckCleared(db, check.id, 1);
  uncleared = unclearedChecks(db, { today: '2026-12-14' });
  assert.equal(uncleared.count, 0);
  db.close();
});

test('M3: credit limit and overdue detection with amounts', () => {
  const { db, customerId, productId } = setup();
  updateParty(db, 'customer', customerId, { credit_limit_twd: 100000 });
  createSale(db, {
    customer_id: customerId, date: '2026-12-01', due_date: '2027-01-31', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 80000 }],
  });
  const warnings = detectCreditWarnings(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 30000 }],
  }, { today: '2026-12-14' });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'CREDIT_LIMIT_EXCEEDED');
  assert.equal(warnings[0].excess_twd, 10000);
  assert.equal(warnings[0].unpaid_twd, 80000);
  // 額度內不警示
  assert.equal(detectCreditWarnings(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 20000 }],
  }, { today: '2026-12-14' }).length, 0);
  // 逾期未收警示（與額度無關）
  createSale(db, {
    customer_id: customerId, date: '2026-10-01', due_date: '2026-11-30', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 5000 }],
  });
  const overdueWarnings = detectCreditWarnings(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  }, { today: '2026-12-14' });
  assert.ok(overdueWarnings.some((w) => w.code === 'OVERDUE_UNPAID' && w.overdue_twd === 5000));
  // 客戶列表額度使用率與逾期金額
  const row = listParties(db, 'customer').find((p) => p.id === customerId);
  assert.equal(row.credit_limit_twd, 100000);
  assert.equal(row.unpaid_cents, 85000);
  assert.equal(row.credit_usage_ratio, 0.85);
  assert.equal(row.overdue_cents, 5000);
  assert.equal(getParty(db, 'customer', customerId).overdue_count, 1);
  db.close();
});

test('M3 HTTP: 409 credit warning, note required, release with audit; reader masking', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-sprint10-'));
  const { port, close } = await startServer({
    dbFile: join(tmpDir, 'test.db'), port: 0, openBrowser: false, autoBackup: false,
  });
  t.after(async () => { await close(); rmSync(tmpDir, { recursive: true, force: true }); });
  const baseUrl = `http://127.0.0.1:${port}`;
  const { cookie } = await setupAdmin(baseUrl);
  const admin = authedFetch(cookie);
  const call = async (fetchFn, method, path, body) => {
    const res = await fetchFn(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = {};
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return { status: res.status, body: parsed };
  };
  const today = todayTaipei();
  const supplierId = (await call(admin, 'POST', '/api/suppliers', { name: '供應商' })).body.data.id;
  const customerId = (await call(admin, 'POST', '/api/customers', {
    name: '客戶', credit_limit_twd: 100000,
  })).body.data.id;
  const productId = (await call(admin, 'POST', '/api/products', {
    name: '油封A', spec: 'A', default_sale_price_twd: 50000,
  })).body.data.id;
  await call(admin, 'POST', '/api/purchases', {
    supplier_id: supplierId, date: today, import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  await call(admin, 'POST', '/api/customer-prices', {
    customer_id: customerId, product_id: productId, price_twd: 45000,
    effective_from: today, note: '測試價',
  });
  // 第一張 80,000（額度內）通過
  const sale1 = await call(admin, 'POST', '/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 80000 }],
  });
  assert.equal(sale1.status, 200, JSON.stringify(sale1.body));
  // 第二張 30,000 超額 → 409 附警示明細
  const blocked = await call(admin, 'POST', '/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 30000 }],
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.details.code, 'CREDIT_CONFIRM_REQUIRED');
  assert.equal(blocked.body.details.credit_warnings[0].excess_twd, 10000);
  // 備註空白仍攔；填備註放行（不硬擋）
  const blank = await call(admin, 'POST', '/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0, credit_note: '   ',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 30000 }],
  });
  assert.equal(blank.status, 409);
  const released = await call(admin, 'POST', '/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0, credit_note: '老客戶急單，月底結清',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 30000 }],
  });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  // 稽核留痕
  const audit = await call(admin, 'GET', '/api/settings/audit');
  const auditText = JSON.stringify(audit.body.data);
  assert.match(auditText, /CREDIT_LIMIT_EXCEEDED/);
  assert.match(auditText, /老客戶急單/);
  // reader 遮蔽：額度、價格歷史金額、客戶別價
  await call(admin, 'POST', '/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' });
  const reader = authedFetch((await login(baseUrl, 'reader', 'Reader1234')).cookie);
  const readerCustomers = await call(reader, 'GET', '/api/customers');
  assert.equal(readerCustomers.body.data[0].credit_limit_twd, null);
  assert.equal(readerCustomers.body.data[0].credit_usage_ratio, null);
  const readerHistory = await call(reader, 'GET', `/api/customer-prices/history?customer_id=${customerId}`);
  assert.equal(readerHistory.body.data[0].new_price_twd, null);
  const readerPrices = await call(reader, 'GET', `/api/customer-prices?customer_id=${customerId}`);
  assert.equal(readerPrices.body.data[0].price_twd, null);
  const adminHistory = await call(admin, 'GET', `/api/customer-prices/history?customer_id=${customerId}`);
  assert.equal(adminHistory.body.data[0].new_price_twd, 45000);
  // 總覽信用區塊
  const dashboard = await call(admin, 'GET', `/api/dashboard?today=${today}`);
  assert.equal(dashboard.body.data.credit.over_limit_count, 1);
});

test('v11→v12 migration: terms defaults, due backfill estimated, price history start, amounts unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-sprint10-mig-'));
  const file = join(dir, 'legacy.db');
  try {
    // 以目前 schema 建庫後降版並移除 v12 欄位效果，模擬 v11 資料：
    // 直接手建最小 v11 表集合較脆弱，改用：建庫→寫入→user_version=11→
    // 清空 v12 回填欄位後重跑 migrate，驗證回填與冪等。
    const db = openDb(file);
    const supplierId = createParty(db, 'supplier', { name: '供應商', payment_type: 'prepaid' });
    const customerId = createParty(db, 'customer', { name: '客戶' });
    const productId = createProduct(db, { name: '油封A', spec: 'A' });
    createPurchase(db, {
      supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas', tax_rate: 0,
      items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 100 }],
    });
    const sale = createSale(db, {
      customer_id: customerId, date: '2026-12-10', tax_rate: 0,
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 45000 }],
    });
    upsertCustomerPrice(db, {
      customer_id: customerId, product_id: productId, price_twd: 45000,
      effective_from: '2026-12-01',
    });
    const totalsBefore = db.prepare('select total_twd from sales where id = ?').get(sale.id).total_twd;
    // 模擬 v11：清掉 v12 產物後降版重遷
    db.exec(`
      update sales set due_date = null, due_date_estimated = 0;
      update purchases set due_date = null, due_date_estimated = 0;
      delete from customer_price_history;
      update customers set payment_term_type = 'monthly', credit_limit_twd = null;
      PRAGMA user_version = 11;
    `);
    downgradeUnitCostColumns(db); // v14 前單位成本為分（*_twd）
    migrate(db);
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 14);
    const migratedSale = getSale(db, sale.id).header;
    assert.equal(migratedSale.due_date, '2027-01-31'); // 月結25/次月月底推算
    assert.equal(migratedSale.due_date_estimated, 1);
    assert.equal(migratedSale.total_twd, totalsBefore);
    const purchase = db.prepare('select due_date, due_date_estimated from purchases').get();
    assert.equal(purchase.due_date, '2026-12-01'); // 預付供應商
    assert.equal(purchase.due_date_estimated, 1);
    // 再次 migrate 冪等（版本已 12，不重複回填/歷史）
    migrate(db);
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 14);
    db.close();
    // 檔案重開不重跑遷移
    const reopened = openDb(file);
    assert.equal(getSale(reopened, sale.id).header.due_date, '2027-01-31');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v12 migration from raw v11 tables: customer_prices rebuild + history start', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, spec TEXT, material TEXT,
      product_type TEXT NOT NULL DEFAULT 'part', price_unit TEXT NOT NULL DEFAULT 'pcs',
      default_sale_price_twd INTEGER, safety_stock REAL NOT NULL DEFAULT 0,
      stock_qty REAL NOT NULL DEFAULT 0, avg_cost_twd INTEGER NOT NULL DEFAULT 0,
      note TEXT, is_active INTEGER NOT NULL DEFAULT 1, sku TEXT, barcode TEXT, norm_key TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE suppliers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, contact TEXT, phone TEXT,
      mobile TEXT, fax TEXT, address TEXT, tax_id TEXT,
      payment_type TEXT NOT NULL DEFAULT 'monthly', note TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, contact TEXT, phone TEXT,
      mobile TEXT, fax TEXT, address TEXT, tax_id TEXT,
      payment_type TEXT NOT NULL DEFAULT 'monthly', note TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE purchases (id INTEGER PRIMARY KEY, doc_no TEXT NOT NULL UNIQUE, source_doc_no TEXT,
      supplier_id INTEGER NOT NULL, date TEXT NOT NULL, import_mode TEXT NOT NULL DEFAULT 'overseas',
      tax_rate REAL NOT NULL DEFAULT 0, tax_in_cost INTEGER NOT NULL DEFAULT 0,
      subtotal_twd INTEGER NOT NULL DEFAULT 0, tax_twd INTEGER NOT NULL DEFAULT 0,
      total_twd INTEGER NOT NULL DEFAULT 0, customs_duty_twd INTEGER NOT NULL DEFAULT 0,
      freight_twd INTEGER NOT NULL DEFAULT 0, total_cost_twd INTEGER NOT NULL DEFAULT 0,
      source_currency TEXT, source_amount TEXT, source_exchange_rate TEXT,
      paid INTEGER NOT NULL DEFAULT 0, paid_amount_twd INTEGER NOT NULL DEFAULT 0, paid_at TEXT,
      supplier_invoice_no TEXT, supplier_invoice_date TEXT, note TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE purchase_items (id INTEGER PRIMARY KEY, purchase_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL, qty REAL NOT NULL, price_unit TEXT NOT NULL DEFAULT 'pcs',
      unit_price_twd INTEGER NOT NULL, amount_twd INTEGER NOT NULL,
      landed_unit_cost_twd INTEGER NOT NULL, note TEXT);
    CREATE TABLE sales (id INTEGER PRIMARY KEY, doc_no TEXT NOT NULL UNIQUE, source_doc_no TEXT,
      customer_id INTEGER NOT NULL, date TEXT NOT NULL, tax_rate REAL NOT NULL DEFAULT 0.05,
      subtotal_twd INTEGER NOT NULL DEFAULT 0, tax_twd INTEGER NOT NULL DEFAULT 0,
      total_twd INTEGER NOT NULL DEFAULT 0, cost_twd INTEGER NOT NULL DEFAULT 0,
      paid INTEGER NOT NULL DEFAULT 0, paid_amount_twd INTEGER NOT NULL DEFAULT 0, paid_at TEXT,
      invoice_no TEXT, invoice_date TEXT, invoice_status TEXT NOT NULL DEFAULT 'not_issued',
      note TEXT, created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE sale_items (id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL, qty REAL NOT NULL, price_unit TEXT NOT NULL DEFAULT 'pcs',
      unit_price_twd INTEGER NOT NULL, amount_twd INTEGER NOT NULL,
      cost_twd INTEGER NOT NULL DEFAULT 0, note TEXT);
    CREATE TABLE statements (id INTEGER PRIMARY KEY, type TEXT NOT NULL, party_id INTEGER NOT NULL,
      period_start TEXT NOT NULL, period_end TEXT NOT NULL, label TEXT NOT NULL, doc_no TEXT,
      status TEXT NOT NULL DEFAULT 'draft', issued_at TEXT, paid_at TEXT, note TEXT,
      snapshot_json TEXT, created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE doc_sequences (prefix TEXT NOT NULL, date TEXT NOT NULL,
      last_no INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (prefix, date));
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, at TEXT NOT NULL, action TEXT NOT NULL,
      table_name TEXT NOT NULL, record_id INTEGER, before_json TEXT, after_json TEXT,
      note TEXT, user_id INTEGER);
    CREATE TABLE payments (id INTEGER PRIMARY KEY, doc_type TEXT NOT NULL, doc_id INTEGER NOT NULL,
      amount_twd INTEGER NOT NULL, paid_date TEXT NOT NULL, method TEXT, note TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', created_by INTEGER);
    CREATE TABLE customer_prices (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL, price_twd INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      UNIQUE (customer_id, product_id));
    INSERT INTO products (id, name, stock_qty, avg_cost_twd) VALUES (1, '油封A', 9, 100);
    INSERT INTO suppliers (id, name, payment_type) VALUES (1, '供應商', 'weekly');
    INSERT INTO customers (id, name) VALUES (1, '客戶');
    INSERT INTO purchases (id, doc_no, supplier_id, date, subtotal_twd, total_twd, total_cost_twd)
      VALUES (1, 'P1', 1, '2026-12-01', 1000, 1000, 1000);
    INSERT INTO purchase_items (purchase_id, product_id, qty, unit_price_twd, amount_twd, landed_unit_cost_twd)
      VALUES (1, 1, 10, 100, 1000, 100);
    INSERT INTO sales (id, doc_no, customer_id, date, tax_rate, subtotal_twd, total_twd, cost_twd)
      VALUES (1, 'S1', 1, '2026-12-10', 0, 45000, 45000, 100);
    INSERT INTO sale_items (sale_id, product_id, qty, unit_price_twd, amount_twd, cost_twd)
      VALUES (1, 1, 1, 45000, 45000, 100);
    INSERT INTO payments (doc_type, doc_id, amount_twd, paid_date, method)
      VALUES ('sale', 1, 10000, '2026-12-11', '匯款');
    INSERT INTO customer_prices (customer_id, product_id, price_twd) VALUES (1, 1, 45000);
    PRAGMA user_version = 11;
  `);
  migrate(db);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 14);
  const price = db.prepare('select * from customer_prices').get();
  assert.equal(price.price_twd, 45000);
  assert.equal(price.effective_from, todayTaipei());
  const history = db.prepare('select * from customer_price_history').all();
  assert.equal(history.length, 1);
  assert.equal(history[0].action, 'migration');
  assert.equal(history[0].new_price_twd, 45000);
  assert.match(history[0].note, /遷移前既有價格/);
  const sale = db.prepare('select due_date, due_date_estimated, total_twd from sales').get();
  assert.equal(sale.due_date, '2027-01-31');
  assert.equal(sale.due_date_estimated, 1);
  assert.equal(sale.total_twd, 45000);
  // 供應商 weekly → custom 30 天：2026-12-01 + 30 = 2026-12-31
  const supplier = db.prepare('select payment_term_type, payment_custom_days from suppliers').get();
  assert.equal(supplier.payment_term_type, 'custom');
  assert.equal(supplier.payment_custom_days, 30);
  assert.equal(db.prepare('select due_date from purchases').get().due_date, '2026-12-31');
  // 舊 method 中文正規化為代碼
  assert.equal(db.prepare('select method from payments').get().method, 'transfer');
  db.close();
});
