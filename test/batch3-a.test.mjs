// Batch3 A組（會計/輸入中低項）回歸測試：
// N-6 折讓單號唯一；L-1 pcs/set 整數數量；L-2 發票日期無號拒絕；
// L-3 列印補關稅/運費/總成本/已收餘額/抬頭提醒；L-4 成本漂移（總值重播）；
// L-5 對象統計改 26–25 月結期口徑；關帳未來日確認；
// B-12 壞 JSON 400；B-13 極端日期與到期溢位；B-14 CSV `|` 注入與 0 元進貨警示；
// B-15 並發編輯樂觀鎖（expected_updated_at）與改備註不被信用警示擋。
// N-2（關稅應付/進口營業稅）依任務除外，待會計確認。
// 金額單位：台幣分；單位成本毫分。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty, getParty, listParties } from '../src/repo/parties.mjs';
import { createPurchase, getPurchase, updatePurchase } from '../src/repo/purchases.mjs';
import { createSale, getSale, updateSale } from '../src/repo/sales.mjs';
import { createReturn, updateReturn } from '../src/repo/returns.mjs';
import { addPayment } from '../src/repo/payments.mjs';
import { closePeriod, detectAnomalies, getPeriodClose, reopenPeriod } from '../src/repo/controls.mjs';
import { purchasePrintDocument, salePrintDocument } from '../src/repo/print.mjs';
import { invoiceSummaryCsv } from '../src/repo/reports.mjs';
import { periodFor } from '../shared/domain.mjs';
import { todayTaipei } from '../src/repo/payment-terms.mjs';
import { startServer } from '../server.mjs';
import { setupAdmin, authedFetch } from './auth-helper.mjs';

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

test('N-6: allowance_no must be unique across returns (create + update, case-insensitive)', () => {
  const { db, customerId, productId } = setup();
  const s = sale(db, customerId, productId);
  const r1 = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-05',
    original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
    allowance_no: 'AL0001', allowance_date: '2026-12-06',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 10000 }],
  });
  assert.throws(
    () => createReturn(db, {
      type: 'sales_return', party_id: customerId, date: '2026-12-07',
      original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
      allowance_no: 'al0001',
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 10000 }],
    }),
    (err) => err.code === 'CONFLICT' && /折讓單號/.test(err.message)
      && err.details?.existing_doc_no === r1.doc_no,
  );
  assert.equal(db.prepare('select count(*) c from returns').get().c, 1);

  const r2 = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-07',
    original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 10000 }],
  });
  assert.throws(
    () => updateReturn(db, r2.id, { allowance_no: 'AL0001' }),
    (err) => err.code === 'CONFLICT' && /AL0001/.test(err.message),
  );
  updateReturn(db, r1.id, { allowance_no: 'AL0001', note: '同號重存' });
  updateReturn(db, r1.id, { allowance_no: null, allowance_date: null, note: '誤填清空' });
  const filled = updateReturn(db, r2.id, { allowance_no: 'AL0001', allowance_date: '2026-12-08' });
  assert.equal(filled.header.allowance_no, 'AL0001');
  db.close();
});

test('L-1: pcs and set quantities must be integers on purchase/sale/return', () => {
  const { db, supplierId, customerId, productId } = setup();
  const setId = createProduct(db, {
    name: '套件S', product_type: 'set', default_sale_price_twd: 50000,
    components: [{ component_product_id: productId, qty_per_set: 2 }],
  });
  const fractional = (fn) => assert.throws(fn,
    (err) => err.code === 'BAD_REQUEST' && /整數/.test(err.message));
  fractional(() => createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1.5, price_unit: 'pcs', unit_price_twd: 100 }],
  }));
  fractional(() => createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: productId, qty: 1.5, price_unit: 'pcs', unit_price_twd: 1000 }],
  }));
  fractional(() => createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 0.5, price_unit: 'set', unit_price_twd: 50000 }],
  }));
  const s = sale(db, customerId, productId);
  fractional(() => createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-05',
    original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 1.5, price_unit: 'pcs', unit_price_twd: 10000 }],
  }));
  fractional(() => updateSale(db, s.id, {
    items: [{ product_id: productId, qty: 2.5, price_unit: 'pcs', unit_price_twd: 10000 }],
  }));
  const ok = createSale(db, {
    customer_id: customerId, date: '2026-12-03', tax_rate: 0,
    items: [{ product_id: setId, qty: 3, price_unit: 'set', unit_price_twd: 50000 }],
  });
  assert.ok(ok.id);
  assert.equal(Number.isInteger(getProduct(db, productId).stock_qty), true);
  db.close();
});

test('L-2: invoice_date without invoice_no is rejected, not silently dropped', () => {
  const { db, supplierId, customerId, productId } = setup();
  assert.throws(
    () => createSale(db, {
      customer_id: customerId, date: '2026-12-02', tax_rate: 0,
      invoice_date: '2026-12-02',
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
    }),
    (err) => err.code === 'BAD_REQUEST' && /發票日期/.test(err.message) && /發票號碼/.test(err.message),
  );
  assert.throws(
    () => createPurchase(db, {
      supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0.05,
      supplier_invoice_date: '2026-12-01',
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }],
    }),
    (err) => err.code === 'BAD_REQUEST' && /供應商發票日期/.test(err.message),
  );
  const s = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    invoice_no: 'AB12345678', invoice_date: '2026-12-02',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.throws(
    () => updateSale(db, s.id, { invoice_no: null, invoice_status: 'not_issued' }),
    (err) => err.code === 'BAD_REQUEST' && /發票日期/.test(err.message),
  );
  const p = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0.05,
    supplier_invoice_no: 'CD12345678', supplier_invoice_date: '2026-12-01',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  assert.throws(
    () => updatePurchase(db, p.id, { supplier_invoice_no: null }),
    (err) => err.code === 'BAD_REQUEST' && /供應商發票日期/.test(err.message),
  );
  updatePurchase(db, p.id, { supplier_invoice_no: null, supplier_invoice_date: null });
  assert.equal(getPurchase(db, p.id).header.supplier_invoice_date, null);
  const r = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-05',
    original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.throws(
    () => updateReturn(db, r.id, { allowance_date: '2026-12-06' }),
    (err) => err.code === 'BAD_REQUEST' && /折讓日期/.test(err.message),
  );
  db.close();
});

test('L-3: print documents include customs/freight/total cost, paid/balance, header warning', () => {
  const { db, supplierId, customerId, productId } = setup();
  const p = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas', tax_rate: 0,
    customs_duty_twd: 1000, freight_twd: 2345,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  addPayment(db, 'purchase', p.id, { amount_twd: 4000, paid_date: '2026-12-03', method: 'transfer' });
  const purchaseDoc = purchasePrintDocument(db, p.id);
  assert.equal(purchaseDoc.customs_duty_twd, 1000);
  assert.equal(purchaseDoc.freight_twd, 2345);
  assert.equal(purchaseDoc.total_cost_twd, 10000 + 3345);
  assert.equal(purchaseDoc.paid_amount_twd, 4000);
  assert.equal(purchaseDoc.balance_twd, 10000 - 4000);
  assert.ok(purchaseDoc.warnings?.some((w) => /公司名稱未設定/.test(w)), JSON.stringify(purchaseDoc.warnings));

  const s = sale(db, customerId, productId, { qty: 2, price: 5000 });
  addPayment(db, 'sale', s.id, { amount_twd: 3000, paid_date: '2026-12-04', method: 'cash' });
  const saleDoc = salePrintDocument(db, s.id);
  assert.equal(saleDoc.paid_amount_twd, 3000);
  assert.equal(saleDoc.balance_twd, 7000);
  const saleJson = JSON.stringify(saleDoc);
  for (const forbidden of ['cost', 'landed', 'customs', 'freight']) {
    assert.ok(!saleJson.includes(forbidden), `出貨單列印不得含 ${forbidden}`);
  }

  for (const [key, value] of [['company_name', 'MILO 油封'], ['company_tax_id', '12345678']]) {
    db.prepare('insert into settings (key, value) values (?, ?) '
      + 'on conflict(key) do update set value = excluded.value').run(key, value);
  }
  assert.deepEqual(salePrintDocument(db, s.id).warnings, []);
  db.close();
});

test('L-4: average cost replay uses exact total value (no milli rounding drift)', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商甲' });
  const customerId = createParty(db, 'customer', { name: '客戶乙' });
  const productId = createProduct(db, { name: '油封' });
  // P1: 1 個總成本 1 分；P2: 6 個總成本 2 分（landed 333 毫分，6×333=1998≠2000）。
  // 精確平均 = 3 分 ÷ 7 = 428.571… 毫分 → 429；舊逐步捨入得 428。
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1 }],
  });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-02', import_mode: 'overseas', tax_rate: 0,
    freight_twd: 2,
    items: [{ product_id: productId, qty: 6, price_unit: 'pcs', unit_price_twd: 0 }],
  });
  assert.equal(getProduct(db, productId).stock_qty, 7);
  assert.equal(getProduct(db, productId).avg_cost_milli, 429);
  const s = createSale(db, {
    customer_id: customerId, date: '2026-12-03', tax_rate: 0,
    items: [{ product_id: productId, qty: 7, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  assert.equal(getSale(db, s.id).header.cost_twd, 3);
  createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-04',
    original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 7, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  assert.equal(getProduct(db, productId).stock_qty, 7);
  assert.equal(getProduct(db, productId).avg_cost_milli, 429);
  db.close();
});

test('L-5: party this/last month stats use 26-25 period, with period bounds exposed', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商甲' });
  const productId = createProduct(db, { name: '油封' });
  const cur = periodFor(todayTaipei());
  const prevEnd = new Date(Date.UTC(
    Number(cur.start.slice(0, 4)), Number(cur.start.slice(5, 7)) - 1,
    Number(cur.start.slice(8, 10)) - 1,
  )).toISOString().slice(0, 10);
  const prev = periodFor(prevEnd);
  createPurchase(db, {
    supplier_id: supplierId, date: cur.start, import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 10000 }],
  });
  createPurchase(db, {
    supplier_id: supplierId, date: prevEnd, import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 20000 }],
  });
  const party = getParty(db, 'supplier', supplierId);
  assert.equal(party.this_month_total, 10000);
  assert.equal(party.last_month_unreceived, 20000);
  assert.equal(party.stats_period_start, cur.start);
  assert.equal(party.stats_period_end, cur.end);
  assert.equal(party.stats_last_period_start, prev.start);
  assert.equal(party.stats_last_period_end, prev.end);
  const listed = listParties(db, 'supplier').find((p) => p.id === supplierId);
  assert.equal(listed.this_month_total, 10000);
  assert.equal(listed.stats_period_start, cur.start);
  db.close();
});

test('close period to a future date requires explicit confirmation', () => {
  const { db } = setup();
  const future = '2099-12-25';
  assert.throws(
    () => closePeriod(db, { through: future }),
    (err) => err.code === 'CONFLICT'
      && err.details?.code === 'PERIOD_CLOSE_FUTURE_CONFIRM_REQUIRED'
      && /未來/.test(err.message),
  );
  assert.equal(getPeriodClose(db).closed_through, null);
  const closed = closePeriod(db, { through: future, confirm_future: true });
  assert.equal(closed.closed_through, future);
  reopenPeriod(db, { reason: '測試解鎖' });
  closePeriod(db, { through: todayTaipei() });
  assert.equal(getPeriodClose(db).closed_through, todayTaipei());
  db.close();
});

test('B-13: extreme dates rejected and due date does not overflow', () => {
  const { db, supplierId, customerId, productId } = setup();
  for (const date of ['9999-12-31', '1999-12-31', '2101-01-01', '0001-01-01']) {
    assert.throws(
      () => createSale(db, {
        customer_id: customerId, date, tax_rate: 0,
        items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
      }),
      (err) => err.code === 'BAD_REQUEST' && /2000/.test(err.message),
      date,
    );
    assert.throws(
      () => createPurchase(db, {
        supplier_id: supplierId, date, import_mode: 'overseas', tax_rate: 0,
        items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }],
      }),
      (err) => err.code === 'BAD_REQUEST',
      date,
    );
  }
  const s = createSale(db, {
    customer_id: customerId, date: '2100-12-20', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.match(getSale(db, s.id).header.due_date, /^2101-01-31$/);
  assert.throws(
    () => addPayment(db, 'sale', s.id, { amount_twd: 100, paid_date: '9999-01-01', method: 'cash' }),
    (err) => err.code === 'BAD_REQUEST',
  );
  assert.throws(
    () => createSale(db, {
      customer_id: customerId, date: '2026-12-02', tax_rate: 0,
      invoice_no: 'AB12345678', invoice_date: '9999-12-31',
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
    }),
    (err) => err.code === 'BAD_REQUEST',
  );
  db.close();
});

test('B-14: CSV pipe formula injection prefixed; zero-amount purchase warned', () => {
  const { db, productId } = setup();
  const pipeCustomer = createParty(db, 'customer', { name: '|calc' });
  createSale(db, {
    customer_id: pipeCustomer, date: '2026-12-02', tax_rate: 0,
    invoice_no: 'AB12345678', invoice_date: '2026-12-02',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  const csv = invoiceSummaryCsv(db, {});
  assert.ok(csv.includes("'|calc"), csv);
  assert.ok(!/(^|,)\|calc/m.test(csv), csv);

  const anomalies = detectAnomalies(db, 'purchase', {
    date: todayTaipei(), import_mode: 'overseas',
    items: [{ product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 0 }],
  });
  assert.ok(anomalies.some((a) => a.code === 'ZERO_AMOUNT_PURCHASE'), JSON.stringify(anomalies));
  const ok = detectAnomalies(db, 'purchase', {
    date: todayTaipei(), import_mode: 'overseas',
    items: [{ product_id: productId, qty: 5, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  assert.ok(!ok.some((a) => a.code === 'ZERO_AMOUNT_PURCHASE'));
  db.close();
});

test('B-15: optimistic lock via expected_updated_at on sale/purchase/return edits', () => {
  const { db, customerId, productId } = setup();
  const s = sale(db, customerId, productId);
  const v1 = getSale(db, s.id).header.updated_at;
  updateSale(db, s.id, { note: '第一次編輯', expected_updated_at: v1 });
  const v2 = getSale(db, s.id).header.updated_at;
  assert.notEqual(v2, v1);
  assert.throws(
    () => updateSale(db, s.id, { note: '舊版本覆寫', expected_updated_at: v1 }),
    (err) => err.code === 'CONFLICT' && err.details?.code === 'VERSION_CONFLICT'
      && err.details?.current_updated_at === v2,
  );
  assert.equal(getSale(db, s.id).header.note, '第一次編輯');
  updateSale(db, s.id, { note: '無版本編輯' });

  const p = getPurchase(db, db.prepare('select id from purchases order by id limit 1').get().id);
  const pv = p.header.updated_at;
  updatePurchase(db, p.header.id, { note: '進貨備註', expected_updated_at: pv });
  assert.throws(
    () => updatePurchase(db, p.header.id, { note: '舊版', expected_updated_at: pv }),
    (err) => err.details?.code === 'VERSION_CONFLICT',
  );

  const r = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-05',
    original_doc_id: s.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 10000 }],
  });
  const rv = db.prepare('select updated_at from returns where id = ?').get(r.id).updated_at;
  updateReturn(db, r.id, { note: '退貨備註', expected_updated_at: rv });
  assert.throws(
    () => updateReturn(db, r.id, { note: '舊版', expected_updated_at: rv }),
    (err) => err.details?.code === 'VERSION_CONFLICT',
  );
  db.close();
});

test('B-12/B-15 HTTP: bad JSON is 400; note-only sale edit not blocked by credit warning', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-batch3a-'));
  const started = await startServer({
    port: 0, dbFile: join(dir, 'app.db'), openBrowser: false, autoBackup: false,
  });
  t.after(async () => { await started.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${started.port}`;
  const admin = authedFetch((await setupAdmin(base)).cookie);
  const call = async (method, path, body, rawBody = null) => {
    const res = await admin(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* keep */ }
    return { status: res.status, json, text };
  };

  const bad = await call('POST', '/api/products', undefined, '{bad json');
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.json.error ?? '', /JSON/);

  const supplier = (await call('POST', '/api/suppliers', { name: '供應商甲' })).json.data;
  const customer = (await call('POST', '/api/customers', {
    name: '客戶乙', credit_limit_twd: 10000,
  })).json.data;
  const product = (await call('POST', '/api/products', { name: '油封', spec: '20*30*4' })).json.data;
  const today = todayTaipei();
  await call('POST', '/api/purchases', {
    supplier_id: supplier.id, date: today, import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: product.id, qty: 100, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  const created = await call('POST', '/api/sales', {
    customer_id: customer.id, date: today, tax_rate: 0, anomaly_note: '核准超額',
    items: [{ product_id: product.id, qty: 5, price_unit: 'pcs', unit_price_twd: 10000 }],
  });
  assert.ok([200, 201].includes(created.status), created.text);
  const saleId = created.json.data.id;
  const detail = (await call('GET', `/api/sales/${saleId}`)).json.data;

  const noteOnly = await call('PUT', `/api/sales/${saleId}`, {
    customer_id: customer.id, date: today, tax_rate: 0, note: '只改備註',
    expected_updated_at: detail.header.updated_at,
    items: [{ product_id: product.id, qty: 5, price_unit: 'pcs', unit_price_twd: 10000 }],
  });
  assert.equal(noteOnly.status, 200, noteOnly.text);

  const amountEdit = await call('PUT', `/api/sales/${saleId}`, {
    customer_id: customer.id, date: today, tax_rate: 0, note: '改量',
    items: [{ product_id: product.id, qty: 6, price_unit: 'pcs', unit_price_twd: 10000 }],
  });
  assert.equal(amountEdit.status, 409, amountEdit.text);
  assert.equal(amountEdit.json.details?.code, 'CREDIT_CONFIRM_REQUIRED');

  const stale = await call('PUT', `/api/sales/${saleId}`, {
    note: '舊版本', expected_updated_at: detail.header.updated_at,
  });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.json.details?.code, 'VERSION_CONFLICT');

  const zeroPurchase = await call('POST', '/api/purchases', {
    supplier_id: supplier.id, date: today, import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: product.id, qty: 5, price_unit: 'pcs', unit_price_twd: 0 }],
  });
  assert.equal(zeroPurchase.status, 409, zeroPurchase.text);
  assert.ok(zeroPurchase.json.details?.anomalies?.some((a) => a.code === 'ZERO_AMOUNT_PURCHASE'),
    zeroPurchase.text);
});
