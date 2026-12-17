// Sprint 6 驗收：D9 退貨折讓、發票登錄勾稽、統編檢核。
// 手算（台幣分）：銷貨 100×1000=100000，稅 5%=5000，含稅 105000；
// 退貨 20×1000=20000，稅 1000，含稅 21000；沖抵後餘額 105000-21000=84000。
// 超額沖抵：餘額 5000，退貨含稅 21000 → 沖抵 5000、待處理 16000。
// 統編 25004046：乘積 2,10,0,0,4,0,16,6，數字和 20，可被 10 整除。
// 統編 12345678：數字和 42，不可整除。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty, updateParty } from '../src/repo/parties.mjs';
import { createPurchase, getPurchase } from '../src/repo/purchases.mjs';
import { createSale, getSale, listSales, updateSale } from '../src/repo/sales.mjs';
import { addPayment, aging, listPayments } from '../src/repo/payments.mjs';
import { createReturn, deleteReturn, getReturn, listReturns, updateReturn } from '../src/repo/returns.mjs';
import { invoiceSummaryCsv } from '../src/repo/reports.mjs';
import { downgradeUnitCostColumns } from './auth-helper.mjs';
import { isValidTaxId } from '../src/repo/tax-id.mjs';
import { previewStatement, createStatement, setStatementStatus } from '../src/repo/statements.mjs';
import { dashboard } from '../src/repo/stats.mjs';
import { startServer } from '../server.mjs';
import { login, setupAdmin } from './auth-helper.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商', tax_id: '25004046' });
  const customerId = createParty(db, 'customer', { name: '客戶', tax_id: '22099131' });
  const productId = createProduct(db, { name: '油封', spec: '20*30*4' });
  // 進貨 1000 個 × 500 分，平均成本 500 分/個。
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-08-01', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1000, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  return { db, supplierId, customerId, productId };
}

function sale105k(db, customerId, productId, extra = {}) {
  return createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 1000 }],
    ...extra,
  });
}

test('D9-T1 sales return offsets balance and restores stock at original cost', () => {
  const { db, customerId, productId } = setup();
  const sale = sale105k(db, customerId, productId);
  assert.equal(getProduct(db, productId).stock_qty, 900);

  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-05',
    original_doc_id: sale.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.equal(ret.doc_no, 'SR202612-001');
  assert.equal(ret.total_twd, 21000);
  assert.equal(ret.offset_amount_twd, 21000);
  assert.equal(ret.pending_amount_twd, 0);

  const header = getSale(db, sale.id).header;
  assert.equal(header.paid_amount_twd, 21000);
  assert.equal(header.total_twd - header.paid_amount_twd, 84000);
  const payments = listPayments(db, 'sale', sale.id);
  assert.equal(payments.length, 1);
  assert.equal(payments[0].method, '退貨沖抵');
  assert.match(payments[0].note, /SR202612-001/);

  // 庫存回補 20 個，成本以原銷貨快照 500 分/個。
  assert.equal(getProduct(db, productId).stock_qty, 920);
  const detail = getReturn(db, ret.id);
  assert.equal(detail.items[0].unit_cost_milli, 500000); // 500 分
  assert.equal(detail.items[0].cost_twd, 10000);
  assert.equal(detail.header.cost_twd, 10000);
  assert.equal(detail.header.tax_rate, 0.05);

  // D9-6：對帳單預覽與總覽顯示期間退貨，餘額不重複扣減。
  const preview = previewStatement(db, {
    type: 'customer', party_id: customerId, start: '2026-11-26', end: '2026-12-25',
  });
  assert.equal(preview.returns.length, 1);
  assert.equal(preview.totals.returns_gross, 21000);
  assert.equal(preview.totals.balance, 84000);
  const dash = dashboard(db, '2026-12-14');
  assert.equal(dash.returns.sales_return_total, 21000);
  assert.equal(dash.returns.count, 1);
});

test('D9-T2 over-return rejected and offset excess becomes pending', () => {
  const { db, customerId, productId } = setup();
  const sale = sale105k(db, customerId, productId);
  createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-05',
    original_doc_id: sale.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 20, unit_price_twd: 1000 }],
  });
  // 已退 20、可退 80，再退 90 被拒。
  assert.throws(() => createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-06',
    original_doc_id: sale.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 90, unit_price_twd: 1000 }],
  }), (err) => err.code === 'BAD_REQUEST' && err.details.returnable_qty === 80
    && err.details.already_returned_qty === 20);

  // 另一張單先收款至餘額 5000，退貨含稅 21000 → 沖抵 5000、待處理 16000。
  const sale2 = sale105k(db, customerId, productId, { date: '2026-12-02' });
  addPayment(db, 'sale', sale2.id, { amount_twd: 100000, paid_date: '2026-12-03' });
  assert.equal(getSale(db, sale2.id).header.total_twd - 100000, 5000);
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-07',
    original_doc_id: sale2.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 20, unit_price_twd: 1000 }],
  });
  assert.equal(ret.offset_amount_twd, 5000);
  assert.equal(ret.pending_amount_twd, 16000);
  assert.equal(getSale(db, sale2.id).header.paid_amount_twd, 105000);

  // 帳齡另列待處理退貨提示。
  const result = aging(db, 'customer', '2026-12-14');
  assert.equal(result.totals.pending_returns, 16000);
  assert.equal(result.pending_returns[0].amount, 16000);

  // 無原單不可 offset；退貨日期早於原單被拒；鎖定期間退貨被拒。
  assert.throws(() => createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-08', settlement: 'offset',
    items: [{ product_id: productId, qty: 1, unit_price_twd: 1000 }],
  }), /必須連結原單據/);
  const stmt = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25',
  });
  setStatementStatus(db, stmt, 'issued');
  assert.throws(() => createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-10',
    original_doc_id: sale.id, settlement: 'pending',
    items: [{ product_id: productId, qty: 1, unit_price_twd: 1000 }],
  }), /鎖定/);
});

test('D9-T3 purchase return limited by stock and offsets payable', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const productId = createProduct(db, { name: '油封' });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 50, unit_price_twd: 1000 }],
  });
  // 含稅應付 50×1000×1.05 = 52500。
  assert.equal(getPurchase(db, purchase.id).header.total_twd, 52500);
  assert.throws(() => createReturn(db, {
    type: 'purchase_return', party_id: supplierId, date: '2026-12-05',
    original_doc_id: purchase.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 60, unit_price_twd: 1000 }],
  }), (err) => err.code === 'BAD_REQUEST' && err.details.have === 50 && /現有庫存 50/.test(err.message));

  const ret = createReturn(db, {
    type: 'purchase_return', party_id: supplierId, date: '2026-12-05',
    original_doc_id: purchase.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 50, unit_price_twd: 1000 }],
  });
  assert.equal(ret.doc_no, 'PR202612-001');
  assert.equal(ret.total_twd, 52500);
  assert.equal(ret.offset_amount_twd, 52500);
  assert.equal(getProduct(db, productId).stock_qty, 0);
  assert.equal(getPurchase(db, purchase.id).header.paid_amount_twd, 52500);
  assert.equal(getPurchase(db, purchase.id).header.paid, 1);
  assert.equal(listReturns(db, { type: 'purchase_return' }).length, 1);
});

test('D9-T4 deleting return rolls back offset and stock; allowance guard', () => {
  const { db, customerId, productId } = setup();
  const sale = sale105k(db, customerId, productId);
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-05',
    original_doc_id: sale.id, settlement: 'offset',
    items: [{ product_id: productId, qty: 20, unit_price_twd: 1000 }],
  });
  assert.equal(getProduct(db, productId).stock_qty, 920);

  // 已回填折讓單號不可直接刪除；清空後可刪。
  updateReturn(db, ret.id, { allowance_no: 'AL202612001', allowance_date: '2026-12-06' });
  assert.throws(() => deleteReturn(db, ret.id), (err) => err.code === 'CONFLICT' && /折讓單號/.test(err.message));
  updateReturn(db, ret.id, { allowance_no: null, allowance_date: null, note: '誤建，刪除' });

  deleteReturn(db, ret.id);
  assert.equal(getSale(db, sale.id).header.paid_amount_twd, 0);
  assert.equal(listPayments(db, 'sale', sale.id).length, 0);
  assert.equal(getProduct(db, productId).stock_qty, 900);
  assert.throws(() => getReturn(db, ret.id), /找不到退貨單/);
  const audit = db.prepare("select count(*) as c from audit_log where table_name = 'returns' and action = 'delete'").get();
  assert.equal(Number(audit.c), 1);
});

test('D9-T4b return deletion is admin-only over HTTP; reader masking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint6-http-'));
  const { port, close } = await startServer({ dbFile: join(dir, 'app.db'), port: 0, openBrowser: false, autoBackup: false });
  try {
    const base = `http://127.0.0.1:${port}`;
    const { cookie: adminCookie } = await setupAdmin(base);
    const post = async (path, body, cookie) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    await post('/api/users', { username: 'operator', password: 'Operator1234', role: 'operator' }, adminCookie);
    await post('/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' }, adminCookie);
    const operatorCookie = (await login(base, 'operator', 'Operator1234')).cookie;
    const readerCookie = (await login(base, 'reader', 'Reader1234')).cookie;

    const supplier = (await post('/api/suppliers', { name: '供應商' }, adminCookie)).body.data.id;
    const customer = (await post('/api/customers', { name: '客戶' }, adminCookie)).body.data.id;
    const product = (await post('/api/products', { name: '油封' }, adminCookie)).body.data.id;
    const purchase = (await post('/api/purchases', {
      supplier_id: supplier, date: '2026-12-01', import_mode: 'overseas',
      items: [{ product_id: product, qty: 100, unit_price_twd: 500 }],
    }, adminCookie)).body.data;
    const sale = (await post('/api/sales', {
      customer_id: customer, date: '2026-12-01', tax_rate: 0.05,
      items: [{ product_id: product, qty: 10, unit_price_twd: 1000 }],
    }, adminCookie)).body.data;
    const ret = await post('/api/returns', {
      type: 'sales_return', party_id: customer, date: '2026-12-05',
      original_doc_id: sale.id, settlement: 'offset',
      items: [{ product_id: product, qty: 2, unit_price_twd: 1000 }],
    }, operatorCookie);
    assert.equal(ret.status, 201);
    const returnId = ret.body.data.id;

    const operatorDelete = await fetch(`${base}/api/returns/${returnId}`, {
      method: 'DELETE', headers: { Cookie: operatorCookie },
    });
    assert.equal(operatorDelete.status, 403);

    // 進貨退貨：reader 金額遮蔽；銷貨退貨可見。
    const purchaseReturn = await post('/api/returns', {
      type: 'purchase_return', party_id: supplier, date: '2026-12-05',
      original_doc_id: purchase.id, settlement: 'pending',
      items: [{ product_id: product, qty: 5, unit_price_twd: 500 }],
    }, adminCookie);
    assert.equal(purchaseReturn.status, 201);
    const readerList = await (await fetch(`${base}/api/returns?page=1&page_size=50`, {
      headers: { Cookie: readerCookie },
    })).json();
    const masked = readerList.data.find((row) => row.type === 'purchase_return');
    assert.equal(masked.total_twd, null);
    assert.equal(masked.pending_amount_twd, null);
    const visible = readerList.data.find((row) => row.type === 'sales_return');
    assert.equal(visible.total_twd, 2100);

    // reader 發票彙總不含進貨段。
    const summary = await (await fetch(`${base}/api/reports/invoice-summary?from=2026-12-01&to=2026-12-31`, {
      headers: { Cookie: readerCookie },
    })).text();
    assert.match(summary, /\[銷貨\]/);
    assert.doesNotMatch(summary, /\[進貨\]/);
    assert.doesNotMatch(summary, /進貨退貨/);

    const adminDelete = await fetch(`${base}/api/returns/${returnId}`, {
      method: 'DELETE', headers: { Cookie: adminCookie },
    });
    assert.equal(adminDelete.status, 200);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('INV-T1 invoice recording format, uniqueness and status filter', () => {
  const { db, supplierId, customerId, productId } = setup();
  const sale = sale105k(db, customerId, productId, {
    invoice_no: 'ab12345678', invoice_date: '2026-12-02',
  });
  let header = getSale(db, sale.id).header;
  assert.equal(header.invoice_no, 'AB12345678');
  assert.equal(header.invoice_status, 'issued');

  // 重複號碼 409 列既有單號；格式錯誤 400。
  assert.throws(() => sale105k(db, customerId, productId, {
    date: '2026-12-03', invoice_no: 'AB12345678',
  }), (err) => err.code === 'CONFLICT' && /S20261201-001/.test(err.message));
  assert.throws(() => sale105k(db, customerId, productId, {
    date: '2026-12-03', invoice_no: 'ABC123',
  }), (err) => err.code === 'BAD_REQUEST' && /2 碼英文加 8 碼數字/.test(err.message));

  // 未開立篩選；作廢保留號碼且不可重用。
  const unissued = sale105k(db, customerId, productId, { date: '2026-12-04' });
  assert.equal(getSale(db, unissued.id).header.invoice_status, 'not_issued');
  const filtered = listSales(db, { invoice_status: 'not_issued' });
  assert.deepEqual(filtered.map((row) => row.id), [unissued.id]);
  updateSale(db, sale.id, { invoice_status: 'void' });
  header = getSale(db, sale.id).header;
  assert.equal(header.invoice_status, 'void');
  assert.equal(header.invoice_no, 'AB12345678');
  assert.throws(() => updateSale(db, unissued.id, { invoice_no: 'AB12345678' }), /不可重複登錄/);

  // 進貨供應商發票分開檢核唯一（與銷貨同號不衝突）。
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-05', import_mode: 'local', tax_rate: 0.05,
    supplier_invoice_no: 'AB12345678', supplier_invoice_date: '2026-12-05',
    items: [{ product_id: productId, qty: 1, unit_price_twd: 1000 }],
  });
  assert.equal(getPurchase(db, purchase.id).header.supplier_invoice_no, 'AB12345678');
  assert.throws(() => createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-06', import_mode: 'local', tax_rate: 0.05,
    supplier_invoice_no: 'AB12345678',
    items: [{ product_id: productId, qty: 1, unit_price_twd: 1000 }],
  }), (err) => err.code === 'CONFLICT');
});

test('INV-T2 invoice summary CSV sections and totals', () => {
  const { db, customerId, productId } = setup();
  const issued = sale105k(db, customerId, productId, {
    invoice_no: 'AB12345678', invoice_date: '2026-12-02',
  });
  sale105k(db, customerId, productId, { date: '2026-12-10' }); // 未開立
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-12',
    original_doc_id: issued.id, settlement: 'offset',
    allowance_no: 'AL202612001', allowance_date: '2026-12-13',
    items: [{ product_id: productId, qty: 20, unit_price_twd: 1000 }],
  });
  assert.ok(ret.id > 0);

  const csv = invoiceSummaryCsv(db, { from: '2026-12-01', to: '2026-12-31' });
  assert.match(csv, /金額單位：新台幣元/);
  assert.match(csv, /\[銷貨\]/);
  assert.match(csv, /2026-12-01,S20261201-001,客戶,22099131,1000\.00,50\.00,1050\.00,AB12345678,2026-12-02,已開立/);
  assert.match(csv, /未開立/);
  // 銷貨合計：未稅 2000.00、稅 100.00、含稅 2100.00。
  assert.match(csv, /銷貨合計,,,,2000\.00,100\.00,2100\.00/);
  assert.match(csv, /\[進貨\]/);
  assert.match(csv, /\[退貨折讓\]/);
  assert.match(csv, /SR202612-001,銷貨退貨,客戶,22099131,200\.00,10\.00,210\.00,AL202612001,2026-12-13,S20261201-001/);
  assert.match(csv, /退貨折讓合計,,,,,200\.00,10\.00,210\.00/);

  const readerCsv = invoiceSummaryCsv(db, { from: '2026-12-01', to: '2026-12-31', includePurchases: false });
  assert.doesNotMatch(readerCsv, /\[進貨\]/);
});

test('TAX-T1 tax id checksum validation and legacy tolerance', () => {
  assert.equal(isValidTaxId('25004046'), true);
  assert.equal(isValidTaxId('12345678'), false);
  assert.equal(isValidTaxId('1234567'), false);
  // 第 7 碼為 7 的特殊規則：10000078 數字和 19，(19+1) 可被 10 整除。
  assert.equal(isValidTaxId('10000078'), true);

  const db = openDb();
  const ok = createParty(db, 'customer', { name: '正確統編', tax_id: '25004046' });
  assert.ok(ok > 0);
  assert.throws(() => createParty(db, 'customer', { name: '錯誤統編', tax_id: '12345678' }),
    (err) => err.code === 'BAD_REQUEST' && /統一編號「12345678」檢核不通過/.test(err.message));
  assert.throws(() => createParty(db, 'supplier', { name: '七碼', tax_id: '1234567' }), /檢核不通過/);
  const blank = createParty(db, 'customer', { name: '個人客戶', tax_id: '' });
  assert.ok(blank > 0);

  // 既有不合規資料：直接寫入模擬舊資料，編輯其他欄位不阻擋，變更統編才檢核。
  db.prepare("insert into customers (name, tax_id) values ('舊資料客戶', '12345678')").run();
  const legacyId = Number(db.prepare("select id from customers where name = '舊資料客戶'").get().id);
  const updated = updateParty(db, 'customer', legacyId, { phone: '06-1234567', tax_id: '12345678' });
  assert.equal(updated.phone, '06-1234567');
  assert.equal(updated.tax_id, '12345678');
  assert.throws(() => updateParty(db, 'customer', legacyId, { tax_id: '87654321' }), /檢核不通過/);
  const fixed = updateParty(db, 'customer', legacyId, { tax_id: '22099131' });
  assert.equal(fixed.tax_id, '22099131');
});

test('migration v9 to current adds returns and invoice columns idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint6-migrate-'));
  try {
    const file = join(dir, 'app.db');
    const db = openDb(file);
    const supplierId = createParty(db, 'supplier', { name: '供應商' });
    const productId = createProduct(db, { name: '油封' });
    createPurchase(db, {
      supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas',
      items: [{ product_id: productId, qty: 10, unit_price_twd: 500 }],
    });
    db.close();

    // 模擬 v9：移除 v10 物件並降版號，重新開啟應遷移且資料保留。
    const raw = new DatabaseSync(file);
    raw.exec(`
      DROP TABLE return_items;
      DROP TABLE returns;
      DROP INDEX idx_sales_invoice_no;
      DROP INDEX idx_purchases_supplier_invoice_no;
      ALTER TABLE sales DROP COLUMN invoice_no;
      ALTER TABLE sales DROP COLUMN invoice_date;
      ALTER TABLE sales DROP COLUMN invoice_status;
      ALTER TABLE purchases DROP COLUMN supplier_invoice_no;
      ALTER TABLE purchases DROP COLUMN supplier_invoice_date;
      PRAGMA user_version = 9;
    `);
    downgradeUnitCostColumns(raw); // v14 前單位成本為分（*_twd）
    raw.close();

    const migrated = openDb(file);
    assert.equal(Number(migrated.prepare('PRAGMA user_version').get().user_version), 14);
    assert.equal(Number(migrated.prepare('select count(*) as c from purchases').get().c), 1);
    assert.ok(migrated.prepare("select name from sqlite_master where type = 'table' and name = 'returns'").get());
    const saleCols = migrated.prepare('PRAGMA table_info(sales)').all().map((row) => row.name);
    assert.ok(saleCols.includes('invoice_no') && saleCols.includes('invoice_status'));
    migrated.close();

    const again = openDb(file);
    assert.equal(Number(again.prepare('PRAGMA user_version').get().user_version), 14);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
