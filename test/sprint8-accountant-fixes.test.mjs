// Sprint 8 驗收：會計師實跑修正（E1–E6、L2–L7、U1–U3、U6）。
// 流水手算（台幣分）：期初前銷貨 105,000 － 收款 30,000 ＝ 期初 75,000；
// 本期銷貨 52,500 － 退貨 10,500 － 收款 20,000 → 期末 97,000。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readBackupBundle } from '../src/backup-bundle.mjs';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty, findPartyDuplicates } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { createSale, deleteSale, updateSale } from '../src/repo/sales.mjs';
import { addPayment } from '../src/repo/payments.mjs';
import { createReturn, getReturn } from '../src/repo/returns.mjs';
import { invoiceSummaryCsv } from '../src/repo/reports.mjs';
import { previewStatement, draftStatementWarnings, createStatement } from '../src/repo/statements.mjs';
import { dashboard, partyLedger } from '../src/repo/stats.mjs';
import { fmtMoney, fmtTwdMoney } from '../shared/domain.mjs';
import { twdMoney, partyOptionLabel, fmtTaipeiTime } from '../public/lib/dom.mjs';
import { setCurrentRole, canWrite, isAdmin } from '../public/lib/role.mjs';
import { buildDashboardCards } from '../public/views/dashboard.js';
import { startServer } from '../server.mjs';
import { login, setupAdmin, authedFetch } from './auth-helper.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商', tax_id: '25004046' });
  const customerId = createParty(db, 'customer', { name: '客戶', tax_id: '22099131' });
  const productId = createProduct(db, { name: '油封', spec: '20*30*4' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-08-01', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1000, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  return { db, supplierId, customerId, productId };
}

test('U1/L2 money display is fixed 2 decimals and rows reconcile', () => {
  assert.equal(fmtTwdMoney(30), '0.30');
  assert.equal(twdMoney(30), 'NT$0.30');
  assert.equal(twdMoney(28850), 'NT$288.50');
  assert.equal(twdMoney(0), 'NT$0.00');
  assert.equal(fmtMoney(603750), '6,037.50');
  // 未稅 5,750.00 ＋ 稅額 287.50 ＝ 含稅 6,037.50（顯示值可逐列驗算）。
  const parse = (s) => Number(s.replace(/NT\$|,/g, ''));
  assert.equal(parse(twdMoney(575000)) + parse(twdMoney(28750)), parse(twdMoney(603750)));
});

test('L3 statement and ledger entries reconcile opening to closing (hand calc)', () => {
  const { db, customerId, productId } = setup();
  const saleA = createSale(db, {
    customer_id: customerId, date: '2026-10-10', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  addPayment(db, 'sale', saleA.id, { amount_twd: 30000, paid_date: '2026-10-15' });
  const saleB = createSale(db, {
    customer_id: customerId, date: '2026-11-01', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 50, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-11-05',
    original_doc_id: saleB.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  addPayment(db, 'sale', saleB.id, { amount_twd: 20000, paid_date: '2026-11-10' });

  const preview = previewStatement(db, {
    type: 'customer', party_id: customerId, start: '2026-10-26', end: '2026-11-25',
  });
  assert.equal(preview.totals.opening_balance, 75000);
  assert.equal(preview.totals.gross, 52500);
  assert.equal(preview.totals.returns_gross, 10500);
  assert.equal(preview.totals.payments_total, 20000);
  assert.equal(preview.totals.closing_balance, 97000);
  assert.deepEqual(
    preview.entries.map((e) => [e.type, e.amount, e.balance]),
    [
      ['opening', 75000, 75000],
      ['sale', 52500, 127500],
      ['return', -10500, 117000],
      ['payment', -20000, 97000],
    ],
  );

  const ledger = partyLedger(db, 'customer', customerId, { from: '2026-10-26', to: '2026-11-25' });
  assert.equal(ledger.totals.opening_balance, 75000);
  assert.equal(ledger.totals.closing_balance, 97000);
  assert.deepEqual(ledger.entries.map((e) => e.balance), [75000, 127500, 117000, 97000]);

  const full = partyLedger(db, 'customer', customerId);
  assert.equal(full.totals.opening_balance, 0);
  assert.equal(full.totals.closing_balance, 97000);
  db.close();
});

test('L3 refund return entries bring a paid sale back to zero', () => {
  const { db, customerId, productId } = setup();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-11-01', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  addPayment(db, 'sale', sale.id, { amount_twd: 10500, paid_date: '2026-11-02' });
  createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-11-03',
    original_doc_id: sale.id, settlement: 'refund',
    items: [{ product_id: productId, qty: 2, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  const ledger = partyLedger(db, 'customer', customerId);
  assert.deepEqual(
    ledger.entries.map((e) => [e.type, e.amount, e.balance]),
    [
      ['opening', 0, 0],
      ['sale', 10500, 10500],
      ['payment', -10500, 0],
      ['return', -2100, -2100],
      ['refund', 2100, 0],
    ],
  );
  assert.equal(ledger.totals.closing_balance, 0);
  db.close();
});

test('L4 invoice summary totals split by status and allowance type', () => {
  const { db, supplierId, customerId, productId } = setup();
  createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0.05,
    invoice_no: 'AB12345678', invoice_date: '2026-12-01',
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 50, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  const voidSale = createSale(db, {
    customer_id: customerId, date: '2026-12-03', tax_rate: 0.05,
    invoice_no: 'AB87654321', invoice_date: '2026-12-03',
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  updateSale(db, voidSale.id, { invoice_status: 'void' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-04', import_mode: 'local', tax_rate: 0.05,
    supplier_invoice_no: 'CD12345678', supplier_invoice_date: '2026-12-04',
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-05', import_mode: 'local', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 500 }],
  });

  const csv = invoiceSummaryCsv(db, { from: '2026-12-01', to: '2026-12-31' });
  assert.match(csv, /銷貨合計（已開立）,,,,1000\.00,50\.00,1050\.00/);
  assert.match(csv, /銷貨合計（未開立）,,,,500\.00,25\.00,525\.00/);
  assert.match(csv, /銷貨合計（已作廢）,,,,100\.00,5\.00,105\.00/);
  assert.match(csv, /銷貨合計,,,,1600\.00,80\.00,1680\.00/);
  assert.match(csv, /進貨合計（有供應商發票）,,,,50\.00,2\.50,52\.50/);
  assert.match(csv, /進貨合計（無供應商發票）,,,,100\.00,5\.00,105\.00/);
  assert.match(csv, /銷貨退貨折讓合計,,,,,0\.00,0\.00,0\.00/);
  assert.match(csv, /進貨退貨折讓合計,,,,,0\.00,0\.00,0\.00/);
  db.close();
});

test('E5 return at a different price warns and detail shows the diff', () => {
  const { db, customerId, productId } = setup();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 2500 }],
  });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-05',
    original_doc_id: sale.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 9999 }],
  });
  assert.equal(ret.price_warnings.length, 1);
  assert.equal(ret.price_warnings[0].original_unit_price_twd, 2500);
  assert.equal(ret.price_warnings[0].price_diff_twd, 7499);
  const detail = getReturn(db, ret.id);
  assert.equal(detail.items[0].original_unit_price_twd, 2500);
  assert.equal(detail.items[0].price_diff_twd, 7499);
  db.close();
});

test('L5 duplicate party detection by name or tax id; select label shows tax suffix', () => {
  const { db, customerId } = setup();
  const dupId = createParty(db, 'customer', { name: '客戶', tax_id: '25004046' });
  const byName = findPartyDuplicates(db, 'customer', { name: '客戶', tax_id: '', excludeId: dupId });
  assert.equal(byName.length, 1);
  assert.equal(byName[0].id, customerId);
  assert.equal(byName[0].same_name, true);
  const byTax = findPartyDuplicates(db, 'customer', { name: '別家', tax_id: '22099131' });
  assert.equal(byTax.length, 1);
  assert.equal(byTax[0].same_tax_id, true);
  assert.equal(partyOptionLabel({ name: '客戶', tax_id: '22099131' }), '客戶（統編末4碼 9131）');
  assert.equal(partyOptionLabel({ name: '個人', tax_id: null }), '個人');
  db.close();
});

test('L7 sale with an invoice number (incl. void) cannot be deleted', () => {
  const { db, customerId, productId } = setup();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0.05,
    invoice_no: 'AB12345678', invoice_date: '2026-12-01',
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.throws(() => deleteSale(db, sale.id), /已有發票號碼，不可刪除/);
  updateSale(db, sale.id, { invoice_status: 'void' });
  assert.throws(() => deleteSale(db, sale.id), /已作廢.*已有發票號碼，不可刪除/);
  const plain = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  deleteSale(db, plain.id);
  db.close();
});

test('E6 draft statement warnings and L6 dashboard all-unpaid', () => {
  const { db, customerId, productId } = setup();
  createSale(db, {
    customer_id: customerId, date: '2026-10-10', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-10-26', period_end: '2026-11-25', label: '2026-11 月結',
  });
  const warnings = draftStatementWarnings(db, 'customer', customerId, '2026-11-01');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /草稿未定版，數字可能變動/);
  assert.equal(draftStatementWarnings(db, 'customer', customerId, '2026-12-01').length, 0);

  // 本期（2026-11-26～12-25）無銷貨未收 0；全部未收含 10 月單 10,000 分。
  const dash = dashboard(db, '2026-12-14');
  assert.equal(dash.receivable, 0);
  assert.equal(dash.receivable_all, 10000);
  const cards = buildDashboardCards(dash);
  assert.equal(cards[3].label, '本期銷貨未收');
  assert.match(cards[3].subtitle, /全部未收 NT\$100\.00/);
  db.close();
});

test('U3 overpayment error amounts are in yuan; U6 audit time is Asia/Taipei', () => {
  const { db, customerId, productId } = setup();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.throws(
    () => addPayment(db, 'sale', sale.id, { amount_twd: 99999999, paid_date: '2026-12-02' }),
    /付款金額 NT\$999,999\.99 超過未付餘額 NT\$100\.00/,
  );
  assert.equal(fmtTaipeiTime('2026-12-17T05:09:45.000Z'), '2026-12-17 13:09:45');
  db.close();
});

test('U2 role helper gates write and admin buttons', () => {
  setCurrentRole('reader');
  assert.equal(canWrite(), false);
  assert.equal(isAdmin(), false);
  setCurrentRole('operator');
  assert.equal(canWrite(), true);
  assert.equal(isAdmin(), false);
  setCurrentRole('admin');
  assert.equal(canWrite(), true);
  assert.equal(isAdmin(), true);
  setCurrentRole(null);
  assert.equal(canWrite(), false);
});

test('E1/E3/E4 HTTP: audit admin-only, reader CSV masking, formula guard, instant backup', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-sprint8-'));
  const dbFile = join(tmpDir, 'test.db');
  const { port, close } = await startServer({ dbFile, port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const { cookie: adminCookie } = await setupAdmin(baseUrl);
    const admin = authedFetch(adminCookie);
    const post = async (path, body, fetchFn = admin) => {
      const res = await fetchFn(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    await post('/api/users', { username: 'operator', password: 'Operator1', role: 'operator' });
    await post('/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' });
    const operator = authedFetch((await login(baseUrl, 'operator', 'Operator1')).cookie);
    const reader = authedFetch((await login(baseUrl, 'reader', 'Reader1234')).cookie);

    const supplierId = (await post('/api/suppliers', { name: '成本供應商' })).body.data.id;
    const customerId = (await post('/api/customers', { name: '客戶甲', tax_id: '22099131' })).body.data.id;
    const productId = (await post('/api/products', { name: '=2+5+cmd', spec: 'X' })).body.data.id;
    const purchase = await post('/api/purchases', {
      supplier_id: supplierId, date: '2026-10-01', import_mode: 'overseas', tax_rate: 0,
      customs_duty_twd: 98000, freight_twd: 60000,
      source_currency: 'USD', source_amount: '100', source_exchange_rate: '31.5',
      items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 34800 }],
      anomaly_note: '測試補登舊單（Sprint 9 異常確認）',
    });
    assert.equal(purchase.status, 200);

    // E1：audit 限 admin。
    assert.equal((await reader(`${baseUrl}/api/settings/audit`)).status, 403);
    assert.equal((await operator(`${baseUrl}/api/settings/audit`)).status, 403);
    assert.equal((await admin(`${baseUrl}/api/settings/audit`)).status, 200);

    // E1：reader 進貨 CSV 成本欄全遮蔽（關稅/運費/原幣/匯率/單價/已付）。
    const readerCsv = await (await reader(`${baseUrl}/api/settings/csv/export?type=purchases`)).text();
    const [headerLine, rowLine] = readerCsv.replace(/^\uFEFF/, '').split('\r\n');
    const headers = headerLine.split(',');
    const cells = rowLine.split(',');
    for (const field of ['customs_duty_twd', 'freight_twd', 'unit_price_twd', 'paid_amount_twd', 'source_amount', 'source_exchange_rate']) {
      assert.equal(cells[headers.indexOf(field)], '', `${field} 應遮蔽`);
    }
    const adminCsv = await (await admin(`${baseUrl}/api/settings/csv/export?type=purchases`)).text();
    assert.match(adminCsv, /98000/);
    assert.match(adminCsv, /60000/);

    // E4：公式注入前綴。
    const productsCsv = await (await admin(`${baseUrl}/api/settings/csv/export?type=products`)).text();
    assert.match(productsCsv, /'=2\+5\+cmd/);
    assert.doesNotMatch(productsCsv, /,=2\+5/);

    // L5：同名建立回 duplicate_warnings。
    const dup = await post('/api/customers', { name: '客戶甲' });
    assert.equal(dup.body.data.duplicate_warnings.length, 1);
    assert.equal(dup.body.data.duplicate_warnings[0].same_name, true);

    // E6：草稿期間內改單回 warnings。
    const sale = await post('/api/sales', {
      customer_id: customerId, date: '2026-11-01', tax_rate: 0,
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
      anomaly_note: '測試補登舊單（Sprint 9 異常確認）',
    });
    assert.equal(sale.status, 200);
    await post('/api/statements', {
      type: 'customer', party_id: customerId,
      period_start: '2026-10-26', period_end: '2026-11-25', label: '2026-11 月結',
    });
    const putRes = await admin(`${baseUrl}/api/sales/${sale.body.data.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: '改備註', anomaly_note: '測試編輯舊單（Sprint 9 異常確認）' }),
    });
    const putBody = await putRes.json();
    assert.equal(putBody.data.warnings.length, 1);
    assert.match(putBody.data.warnings[0], /草稿未定版/);

    // E3：下載備份即時產生，含下載前剛建立的單據；檔名含時間。
    const download = await admin(`${baseUrl}/api/settings/backup/download`);
    assert.equal(download.status, 200);
    const disposition = download.headers.get('content-disposition') || '';
    assert.match(decodeURIComponent(disposition), /進銷存-\d{8}-\d{6}/);
    // Sprint 11：下載備份為 zip 包（DB+附件），解出 inventory.db 驗證即時性。
    const bundle = readBackupBundle(Buffer.from(await download.arrayBuffer()));
    const backupFile = join(tmpDir, 'downloaded.db');
    writeFileSync(backupFile, bundle.dbData);
    const restored = new DatabaseSync(backupFile, { readOnly: true });
    const saleCount = Number(restored.prepare('select count(*) as c from sales').get().c);
    restored.close();
    assert.equal(saleCount, 1);
  } finally {
    await close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
