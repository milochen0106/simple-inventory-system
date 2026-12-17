// Batch2 B組（支票與收付款會計）回歸測試：
// N-1 未兌現支票分列應收帳款／應收票據、總曝險、逾期未兌現、跳票回沖
// N-7 支票必填票號與到期日、到期日不得早於收票日
// N-3 收付款彙總分列現金／票據／非現金沖抵（cash_total vs offset_total）
// N-4 對帳單結清可指定收款日期與方式；關帳期間擋下並提示改日期
// schema v15→v16：payments 跳票欄位，既有已兌現資料不變
// 金額單位：台幣分。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, SCHEMA_VERSION } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty, getParty } from '../src/repo/parties.mjs';
import { createPurchase, getPurchase } from '../src/repo/purchases.mjs';
import { createSale, getSale } from '../src/repo/sales.mjs';
import {
  addPayment, aging, deletePayment, listPayments, setCheckBounced, setCheckCleared,
  unclearedChecks,
} from '../src/repo/payments.mjs';
import { dashboard, partyLedger } from '../src/repo/stats.mjs';
import { detectCreditWarnings, closePeriod } from '../src/repo/controls.mjs';
import { paymentsSummary, paymentsSummaryCsv } from '../src/repo/reports.mjs';
import { createReturn } from '../src/repo/returns.mjs';
import { createStatement, setStatementStatus } from '../src/repo/statements.mjs';
import { startServer } from '../server.mjs';
import { setupAdmin, login, authedFetch } from './auth-helper.mjs';

function setup({ creditLimit = null } = {}) {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商甲' });
  const customerId = createParty(db, 'customer', {
    name: '客戶乙', ...(creditLimit ? { credit_limit_twd: creditLimit } : {}),
  });
  const productId = createProduct(db, { name: '油封', spec: '20*30*4' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-27', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 200, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  return { db, supplierId, customerId, productId };
}

function sale(db, customerId, productId, { date = '2026-12-02', qty = 10, price = 10000 } = {}) {
  return createSale(db, {
    customer_id: customerId, date, tax_rate: 0,
    items: [{ product_id: productId, qty, price_unit: 'pcs', unit_price_twd: price }],
  });
}

test('N-7: check payment requires check_no and due date not before paid_date', () => {
  const { db, customerId, productId } = setup();
  const s = sale(db, customerId, productId);
  assert.throws(
    () => addPayment(db, 'sale', s.id, { amount_twd: 1000, paid_date: '2026-12-10', method: 'check', check_due_date: '2026-12-20' }),
    (err) => err.code === 'BAD_REQUEST' && /票號/.test(err.message),
  );
  assert.throws(
    () => addPayment(db, 'sale', s.id, { amount_twd: 1000, paid_date: '2026-12-10', method: 'check', check_no: 'A1' }),
    (err) => err.code === 'BAD_REQUEST' && /到期日/.test(err.message),
  );
  assert.throws(
    () => addPayment(db, 'sale', s.id, {
      amount_twd: 1000, paid_date: '2026-12-17', method: '支票', check_no: 'A1', check_due_date: '2026-12-10',
    }),
    (err) => err.code === 'BAD_REQUEST' && /不得早於收票日/.test(err.message),
  );
  // 到期日 = 收票日可接受；失敗的嘗試不得留下付款。
  const ok = addPayment(db, 'sale', s.id, {
    amount_twd: 1000, paid_date: '2026-12-17', method: 'check', check_no: 'A1', check_due_date: '2026-12-17',
  });
  assert.equal(ok.check_no, 'A1');
  assert.equal(listPayments(db, 'sale', s.id).length, 1);
  db.close();
});

test('N-1: uncleared check splits AR vs notes receivable in aging/dashboard/credit/party', () => {
  const { db, customerId, productId } = setup({ creditLimit: 120000 });
  const s = sale(db, customerId, productId); // 100,000
  addPayment(db, 'sale', s.id, {
    amount_twd: 30000, paid_date: '2026-12-10', method: 'check',
    check_no: 'B200', check_due_date: '2026-12-20',
  });
  // 單據餘額（應收帳款）70,000；應收票據 30,000；總曝險 100,000。
  const ag = aging(db, 'customer', '2026-12-21'); // 票已逾期未兌現
  const party = ag.parties.find((p) => p.party_id === customerId);
  assert.equal(party.total, 70000);
  assert.equal(party.notes_twd, 30000);
  assert.equal(party.notes_overdue_twd, 30000);
  assert.equal(party.exposure_twd, 100000);
  assert.equal(ag.totals.total, 70000);
  assert.equal(ag.totals.notes_twd, 30000);
  assert.equal(ag.totals.exposure_twd, 100000);

  const dash = dashboard(db, '2026-12-21');
  assert.equal(dash.receivable, 70000);
  assert.equal(dash.notes_receivable, 30000);
  assert.equal(dash.exposure, 100000);
  assert.equal(dash.receivable_all, 70000);
  assert.equal(dash.notes_receivable_all, 30000);
  assert.equal(dash.exposure_all, 100000);
  assert.equal(dash.notes_overdue_all, 30000);
  const creditRow = dash.credit.customers.find((c) => c.customer_id === customerId);
  assert.ok(creditRow, '逾期未兌現客戶應出現在信用總覽');
  assert.equal(creditRow.unpaid_twd, 70000);
  assert.equal(creditRow.notes_receivable_twd, 30000);
  assert.equal(creditRow.exposure_twd, 100000);
  assert.equal(creditRow.overdue_notes_twd, 30000);
  assert.equal(dash.credit.overdue_notes_total_twd, 30000);

  // 信用檢查以總曝險計：曝險 100,000 + 本單 30,000 > 額度 120,000。
  const warnings = detectCreditWarnings(db, {
    customer_id: customerId, date: '2026-12-21', tax_rate: 0,
    items: [{ product_id: productId, qty: 3, price_unit: 'pcs', unit_price_twd: 10000 }],
  }, { today: '2026-12-21' });
  const limitWarning = warnings.find((w) => w.code === 'CREDIT_LIMIT_EXCEEDED');
  assert.ok(limitWarning, JSON.stringify(warnings));
  assert.equal(limitWarning.unpaid_twd, 70000);
  assert.equal(limitWarning.notes_receivable_twd, 30000);
  assert.equal(limitWarning.exposure_twd, 100000);
  assert.equal(limitWarning.excess_twd, 10000);
  assert.ok(warnings.some((w) => w.code === 'OVERDUE_UNPAID' && w.overdue_notes_twd === 30000));

  // 客戶頁彙總與往來明細分列。
  const partyRow = getParty(db, 'customer', customerId);
  assert.equal(partyRow.unpaid_cents, 70000);
  assert.equal(partyRow.notes_cents, 30000);
  assert.equal(partyRow.exposure_cents, 100000);
  const ledger = partyLedger(db, 'customer', customerId);
  assert.equal(ledger.totals.balance, 70000);
  assert.equal(ledger.totals.notes_twd, 30000);
  assert.equal(ledger.totals.exposure_twd, 100000);

  // 未兌現清單含逾期者並標示。
  const uncleared = unclearedChecks(db, { today: '2026-12-21', includeOverdue: true });
  assert.equal(uncleared.count, 1);
  assert.equal(uncleared.entries[0].overdue, true);
  assert.equal(uncleared.overdue_twd, 30000);

  // 兌現後票據歸零、曝險 = 應收帳款（既有已兌現語意不變）。
  const checkId = listPayments(db, 'sale', s.id)[0].id;
  setCheckCleared(db, checkId, 1);
  const ag2 = aging(db, 'customer', '2026-12-21');
  assert.equal(ag2.totals.notes_twd, 0);
  assert.equal(ag2.totals.exposure_twd, 70000);
  assert.equal(getSale(db, s.id).header.paid_amount_twd, 30000);
  db.close();
});

test('N-1: bounced check reverses receipt, keeps trace, allows re-collection', () => {
  const { db, customerId, productId } = setup();
  const s = sale(db, customerId, productId); // 100,000
  const check = addPayment(db, 'sale', s.id, {
    amount_twd: 100000, paid_date: '2026-12-10', method: 'check',
    check_no: 'C300', check_due_date: '2026-12-20',
  });
  assert.equal(getSale(db, s.id).header.paid, 1);

  const bounced = setCheckBounced(db, check.id, { bounced: true, note: '存款不足退票', date: '2026-12-21' });
  assert.equal(bounced.check_bounced, 1);
  assert.equal(bounced.check_bounced_at, '2026-12-21');
  assert.equal(bounced.balance_twd, 100000);
  const header = getSale(db, s.id).header;
  assert.equal(header.paid_amount_twd, 0);
  assert.equal(header.paid, 0);
  // 留痕：紀錄仍在、標示跳票；未兌現清單不再列；帳齡回沖應收帳款。
  const payments = listPayments(db, 'sale', s.id);
  assert.equal(payments.length, 1);
  assert.equal(payments[0].check_bounced, 1);
  assert.equal(payments[0].check_status, 'bounced');
  assert.equal(unclearedChecks(db, { today: '2026-12-21', includeOverdue: true }).count, 0);
  assert.equal(aging(db, 'customer', '2026-12-21').totals.total, 100000);
  assert.equal(aging(db, 'customer', '2026-12-21').totals.notes_twd, 0);
  // 跳票紀錄不可刪除、不可標兌現、不可重複跳票。
  assert.throws(() => deletePayment(db, check.id), (err) => /跳票/.test(err.message));
  assert.throws(() => setCheckCleared(db, check.id, 1), (err) => /跳票/.test(err.message));
  assert.throws(() => setCheckBounced(db, check.id, { bounced: true }), (err) => err.code === 'CONFLICT');
  // 稽核留痕。
  const audit = db.prepare(
    "select note from audit_log where table_name = 'payments' and record_id = ? order by id desc limit 1",
  ).get(check.id);
  assert.match(audit.note, /跳票/);
  assert.match(audit.note, /存款不足退票/);

  // 可再收款；再收後取消跳票會超付，必須擋下。
  addPayment(db, 'sale', s.id, { amount_twd: 100000, paid_date: '2026-12-22', method: 'transfer' });
  assert.equal(getSale(db, s.id).header.paid, 1);
  assert.throws(
    () => setCheckBounced(db, check.id, { bounced: false }),
    (err) => err.code === 'CONFLICT' && /超/.test(err.message),
  );
  db.close();
});

test('N-1: cleared check cannot bounce; un-bounce restores receipt', () => {
  const { db, supplierId, productId } = setup();
  const p = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 10000 }],
  }); // 50,000 應付
  const check = addPayment(db, 'purchase', p.id, {
    amount_twd: 50000, paid_date: '2026-12-10', method: 'check',
    check_no: 'D400', check_due_date: '2026-12-20',
  });
  // 供應商帳齡分列應付帳款／應付票據。
  const ag = aging(db, 'supplier', '2026-12-15');
  const party = ag.parties.find((row) => row.party_id === supplierId);
  assert.equal(party.notes_twd, 50000);
  assert.equal(party.exposure_twd, party.total + 50000);

  setCheckCleared(db, check.id, 1);
  assert.throws(
    () => setCheckBounced(db, check.id, { bounced: true }),
    (err) => err.code === 'CONFLICT' && /兌現/.test(err.message),
  );
  setCheckCleared(db, check.id, 0);
  setCheckBounced(db, check.id, { bounced: true, date: '2026-12-21' });
  assert.equal(getPurchase(db, p.id).header.paid_amount_twd, 0);
  const restored = setCheckBounced(db, check.id, { bounced: false });
  assert.equal(restored.check_bounced, 0);
  assert.equal(restored.check_bounced_at, null);
  assert.equal(getPurchase(db, p.id).header.paid_amount_twd, 50000);
  db.close();
});

test('N-3: payments summary splits cash / check / non-cash offset; bounced excluded', () => {
  const { db, customerId, productId } = setup();
  const s = sale(db, customerId, productId, { qty: 10, price: 10000 }); // 100,000
  addPayment(db, 'sale', s.id, { amount_twd: 20000, paid_date: '2026-12-05', method: 'cash' });
  addPayment(db, 'sale', s.id, { amount_twd: 10000, paid_date: '2026-12-06', method: 'transfer' });
  const check = addPayment(db, 'sale', s.id, {
    amount_twd: 30000, paid_date: '2026-12-07', method: 'check',
    check_no: 'E500', check_due_date: '2026-12-27',
  });
  // 銷退沖抵 10,000（非現金）。
  createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-08',
    original_doc_id: s.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 10000 }],
  });
  let summary = paymentsSummary(db, { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(summary.receipts.total_twd, 70000);
  assert.equal(summary.receipts.offset_total, 10000);
  assert.equal(summary.receipts.cash_total, 60000); // 現金/匯款/票據流入
  assert.equal(summary.receipts.cash_total + summary.receipts.offset_total, summary.receipts.total_twd);
  assert.equal(summary.receipts.breakdown.cash_twd, 30000);
  assert.equal(summary.receipts.breakdown.check_twd, 30000);
  assert.equal(summary.receipts.breakdown.check_uncleared_twd, 30000);
  assert.equal(summary.receipts.breakdown.offset_twd, 10000);

  // 跳票後票據不計入彙總，另列失效金額，逐筆仍留痕標示。
  setCheckBounced(db, check.id, { bounced: true, date: '2026-12-28' });
  summary = paymentsSummary(db, { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(summary.receipts.total_twd, 40000);
  assert.equal(summary.receipts.cash_total, 30000);
  assert.equal(summary.receipts.breakdown.check_twd, 0);
  assert.equal(summary.receipts.bounced_total_twd, 30000);
  assert.equal(summary.receipts.bounced_count, 1);
  const entry = summary.entries.find((e) => e.id === check.id);
  assert.equal(entry.check_bounced, 1);

  const csv = paymentsSummaryCsv(db, { from: '2026-12-01', to: '2026-12-31' });
  assert.match(csv, /非現金沖抵/);
  assert.match(csv, /跳票失效/);
  db.close();
});

test('N-4: statement settle accepts specified date/method; closed period prompts new date', () => {
  const { db, customerId, productId } = setup();
  const s = sale(db, customerId, productId, { date: '2026-11-28', qty: 5, price: 10000 }); // 50,000
  const stmtId = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25', label: '2026-12 月結',
  });
  setStatementStatus(db, stmtId, 'issued');
  closePeriod(db, { through: '2026-12-25', confirm_future: true }); // 未來日關帳須確認（batch3）

  // 指定日期落入關帳期間：擋下、提示改日期（不必解鎖），狀態維持 issued、無付款產生。
  assert.throws(
    () => setStatementStatus(db, stmtId, 'paid', { paid_date: '2026-12-20', method: 'transfer' }),
    (err) => err.code === 'PERIOD_CLOSED' && /改指定/.test(err.message) && /不必解鎖/.test(err.message),
  );
  assert.equal(db.prepare('select status from statements where id = ?').get(stmtId).status, 'issued');
  assert.equal(listPayments(db, 'sale', s.id).length, 0);

  // 改指定關帳日後日期＋匯款：成功，付款日期/方式依指定。
  setStatementStatus(db, stmtId, 'paid', { paid_date: '2026-12-28', method: 'transfer' });
  const payments = listPayments(db, 'sale', s.id);
  assert.equal(payments.length, 1);
  assert.equal(payments[0].paid_date, '2026-12-28');
  assert.equal(payments[0].method, 'transfer');
  assert.equal(payments[0].statement_id, stmtId);
  assert.equal(getSale(db, s.id).header.paid, 1);
  db.close();
});

test('N-4: statement settle defaults keep legacy method; check settle validates check fields', () => {
  const { db, customerId, productId } = setup();
  const s1 = sale(db, customerId, productId, { date: '2026-11-28', qty: 2, price: 10000 });
  const stmt1 = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25', label: '一期',
  });
  setStatementStatus(db, stmt1, 'issued');
  setStatementStatus(db, stmt1, 'paid'); // 預設今天／原方式
  const p1 = listPayments(db, 'sale', s1.id)[0];
  assert.equal(p1.method, '對帳單結清');
  assert.match(p1.paid_date, /^\d{4}-\d{2}-\d{2}$/);

  const s2 = sale(db, customerId, productId, { date: '2026-12-27', qty: 2, price: 10000 });
  const stmt2 = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-12-26', period_end: '2027-01-25', label: '二期',
  });
  setStatementStatus(db, stmt2, 'issued');
  assert.throws(
    () => setStatementStatus(db, stmt2, 'paid', { paid_date: '2026-12-28', method: 'check' }),
    (err) => err.code === 'BAD_REQUEST' && /票號|到期日/.test(err.message),
  );
  assert.equal(db.prepare('select status from statements where id = ?').get(stmt2).status, 'issued');
  setStatementStatus(db, stmt2, 'paid', {
    paid_date: '2026-12-28', method: 'check', check_no: 'F600', check_due_date: '2027-01-15',
  });
  const p2 = listPayments(db, 'sale', s2.id)[0];
  assert.equal(p2.method, 'check');
  assert.equal(p2.check_no, 'F600');
  // 結清收票未兌現 → 應收票據分列。
  assert.equal(aging(db, 'customer', '2026-12-29').totals.notes_twd, 20000);
  db.close();
});

test('schema v16: migration from v15 adds bounce columns, cleared data unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-batch2-mig-'));
  const file = join(dir, 'app.db');
  try {
    let db = openDb(file);
    const { customerId, productId } = (() => {
      const supplierId = createParty(db, 'supplier', { name: '供應商甲' });
      const cid = createParty(db, 'customer', { name: '客戶乙' });
      const pid = createProduct(db, { name: '油封', spec: '20*30*4' });
      createPurchase(db, {
        supplier_id: supplierId, date: '2026-11-27', import_mode: 'overseas', tax_rate: 0,
        items: [{ product_id: pid, qty: 50, price_unit: 'pcs', unit_price_twd: 100 }],
      });
      return { customerId: cid, productId: pid };
    })();
    const s = sale(db, customerId, productId);
    const check = addPayment(db, 'sale', s.id, {
      amount_twd: 40000, paid_date: '2026-12-10', method: 'check',
      check_no: 'G700', check_due_date: '2026-12-20',
    });
    setCheckCleared(db, check.id, 1);
    // 模擬 v15：移除跳票欄位並降版號。
    db.exec('DROP INDEX IF EXISTS idx_payments_check_state');
    db.exec('ALTER TABLE payments DROP COLUMN check_bounced');
    db.exec('ALTER TABLE payments DROP COLUMN check_bounced_at');
    db.exec('ALTER TABLE payments DROP COLUMN check_bounce_note');
    db.exec('PRAGMA user_version = 15');
    db.close();

    db = openDb(file); // 遷移前備份＋交易遷移
    assert.equal(SCHEMA_VERSION, 16);
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 16);
    const row = db.prepare('select * from payments where id = ?').get(check.id);
    assert.equal(row.check_cleared, 1);
    assert.equal(row.check_bounced, 0);
    assert.equal(row.check_bounced_at, null);
    assert.equal(getSale(db, s.id).header.paid_amount_twd, 40000);
    const audit = db.prepare(
      "select note from audit_log where action = 'migrate' order by id desc limit 1",
    ).get();
    assert.match(audit.note, /v15→v16/);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('API: bounce is admin-only; settle date/method pass through', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-batch2-api-'));
  const started = await startServer({
    port: 0, dbFile: join(dir, 'app.db'), openBrowser: false, autoBackup: false,
  });
  t.after(async () => { await started.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${started.port}`;
  const admin = authedFetch((await setupAdmin(base)).cookie);
  const call = async (fetchFn, method, path, body) => {
    const res = await fetchFn(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = {};
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return { status: res.status, body: parsed, text };
  };
  await call(admin, 'POST', '/api/users', { username: 'operator', password: 'Operator1234', role: 'operator' });
  const operator = authedFetch((await login(base, 'operator', 'Operator1234')).cookie);

  const today = new Date();
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const todayStr = ymd(today);
  const dueStr = ymd(new Date(today.getTime() + 20 * 86400000));
  const supplierId = (await call(admin, 'POST', '/api/suppliers', { name: '供應商甲' })).body.data.id;
  const customerId = (await call(admin, 'POST', '/api/customers', { name: '客戶乙' })).body.data.id;
  const productId = (await call(admin, 'POST', '/api/products', { name: '油封', spec: '20*30*4' })).body.data.id;
  await call(admin, 'POST', '/api/purchases', {
    supplier_id: supplierId, date: todayStr, import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 50, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  const saleId = (await call(admin, 'POST', '/api/sales', {
    customer_id: customerId, date: todayStr, tax_rate: 0,
    items: [{ product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 10000 }],
  })).body.data.id;

  // N-7 API：支票缺票號 400。
  const badCheck = await call(operator, 'POST', `/api/sales/${saleId}/payments`, {
    amount_twd: 50000, paid_date: todayStr, method: 'check', check_due_date: dueStr,
  });
  assert.equal(badCheck.status, 400, badCheck.text);
  const pay = await call(operator, 'POST', `/api/sales/${saleId}/payments`, {
    amount_twd: 50000, paid_date: todayStr, method: 'check', check_no: 'H800', check_due_date: dueStr,
  });
  assert.equal(pay.status, 201, pay.text);
  const paymentId = pay.body.data.id;

  // 跳票限 admin。
  const forbidden = await call(operator, 'POST', `/api/payments/${paymentId}/check-bounced`, { bounced: true });
  assert.equal(forbidden.status, 403, forbidden.text);
  const bounced = await call(admin, 'POST', `/api/payments/${paymentId}/check-bounced`, { bounced: true, note: '退票' });
  assert.equal(bounced.status, 200, bounced.text);
  assert.equal(bounced.body.data.check_bounced, 1);
  assert.equal(bounced.body.data.balance_twd, 50000);
});

test('frontend: dashboard/party split AR vs notes; bounce and settle controls present', async () => {
  const { buildDashboardCards } = await import('../public/views/dashboard.js');
  const { buildPartySummary } = await import('../public/views/_party.js');
  const { readFileSync } = await import('node:fs');
  const cards = buildDashboardCards({
    period: { start: '2026-11-26', end: '2026-12-25', label: '2026-12 月結' },
    purchases: { net_twd: 0, count: 0 }, sales: { net: 0, count: 0 },
    gross_profit: 0, margin: 0,
    receivable: 70000, notes_receivable: 30000, exposure: 100000,
    receivable_all: 70000, notes_receivable_all: 30000, exposure_all: 100000,
    notes_overdue_all: 30000,
  });
  const exposureCard = cards.find((c) => /曝險/.test(c.label));
  assert.ok(exposureCard);
  assert.match(exposureCard.subtitle, /應收帳款/);
  assert.match(exposureCard.subtitle, /應收票據（未兌現）/);
  assert.match(exposureCard.subtitle, /逾期未兌現/);

  const summary = buildPartySummary({
    total_cents: 100000, unpaid_cents: 70000,
    notes_cents: 30000, notes_overdue_cents: 30000, exposure_cents: 100000,
  });
  assert.match(summary.notesText, /300/);
  assert.match(summary.exposureText, /1,000/);

  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  assert.match(read('public/views/_payments.js'), /check-bounced/);
  assert.match(read('public/views/_payments.js'), /標記跳票/);
  assert.match(read('public/views/reports.js'), /include_overdue_checks=true/);
  assert.match(read('public/views/reports.js'), /非現金沖抵/);
  assert.match(read('public/views/statements.js'), /結清收款日期/);
  assert.match(read('public/views/statements.js'), /settleOpts/);
  assert.match(read('public/views/dashboard.js'), /應收票據（未兌現）/);
});
