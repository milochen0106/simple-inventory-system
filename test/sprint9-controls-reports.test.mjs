// Sprint 9 驗收：L1 異常警示、F1 期間關帳、F2 收付款彙總、F3 存貨評價/進銷存彙總。
//
// F2/F3 手算（獨立驗算，單位：分；期間 2026-10-26～2026-11-25）：
//  零件 A、B；set S = A×2 + B×1。
//  進貨1（海外 11-01）：A 100@1,000 + B 50@2,000 → 未稅 200,000。
//  進貨2（本土 11-05）：A 50@1,300 → 未稅 65,000、稅 3,250、含稅 68,250。
//    A 平均成本 = (100×1,000 + 50×1,300) / 150 = 1,100；B 平均成本 2,000。
//  銷貨1（11-10）：S 10@5,000 + A 20@2,000 → 未稅 90,000、稅 4,500、含稅 94,500。
//    庫存 A = 150 − 20（set 用量）− 20 = 110；B = 50 − 10 = 40。
//  銷貨2（11-12）：B 5@3,000 零稅 → 未稅 15,000。B 庫存 35。
//  銷貨退貨（11-15）：A 5@2,000 → 未稅 10,000、含稅 10,500，沖抵付款 10,500。A 庫存 115。
//  進貨退貨（11-16）：B 5@2,000 → 未稅 10,000。B 庫存 35 − 5 = 30。
//  調整：A +10@1,100（11-18，平均成本不變 1,100）A 庫存 125；B −5（11-19）B 庫存 25。
//  收款：銷貨1 30,000 匯款（11-20）＋銷貨2 15,000 現金（11-21）＋退貨沖抵 10,500
//        = 55,500（3 筆）。
//  付款：進貨1 100,000 匯款（11-22）＋進貨2 68,250 支票（11-23）= 168,250（2 筆）。
//  存貨評價：A 125×1,100 = 137,500；B 25×2,000 = 50,000；合計 187,500。
//    set 可組數 = min(floor(125/2), 25) = 25；組成本 = 2×1,100 + 2,000 = 4,200（不計入合計）。
//  進銷存彙總：進貨 2 筆 200 pcs 未稅 265,000；銷貨 2 筆 25 pcs + 10 set 未稅 105,000；
//    銷退 5 pcs 未稅 10,000；進退 5 pcs 未稅 10,000；調整 2 筆淨 +5、入庫金額 11,000。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase, updatePurchase, deletePurchase } from '../src/repo/purchases.mjs';
import { createSale, updateSale, deleteSale } from '../src/repo/sales.mjs';
import { createReturn, updateReturn, deleteReturn } from '../src/repo/returns.mjs';
import {
  createInventoryAdjustment, updateInventoryAdjustment, deleteInventoryAdjustment,
} from '../src/repo/inventory-adjustments.mjs';
import { addPayment, deletePayment } from '../src/repo/payments.mjs';
import {
  closePeriod, reopenPeriod, getPeriodClose, todayTaipei, defaultCloseThrough,
} from '../src/repo/controls.mjs';
import {
  paymentsSummary, paymentsSummaryCsv, inventoryValuation, inventoryValuationCsv,
  inventoryFlowSummary, inventoryFlowCsv,
} from '../src/repo/reports.mjs';
import { periodFor } from '../shared/domain.mjs';
import { startServer } from '../server.mjs';
import { login, setupAdmin, authedFetch } from './auth-helper.mjs';

function shiftDate(ymd, days) {
  const d = new Date(Date.UTC(
    Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)) + days,
  ));
  return d.toISOString().slice(0, 10);
}

async function startTestServer(t) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-sprint9-'));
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
    return { status: res.status, body: parsed, text };
  };
  return { baseUrl, admin, call };
}

test('L1 HTTP: six anomalies blocked with 409, note required, audit recorded, normal docs pass', async (t) => {
  const { admin, call } = await startTestServer(t);
  const post = (path, body) => call(admin, 'POST', path, body);
  const today = todayTaipei();
  const periodStart = periodFor(today).start;
  const backdated = shiftDate(periodStart, -1);
  const future = shiftDate(today, 30);

  const supplierId = (await post('/api/suppliers', { name: '供應商' })).body.data.id;
  const customerId = (await post('/api/customers', { name: '客戶' })).body.data.id;
  const partId = (await post('/api/products', { name: '油封A', spec: 'A' })).body.data.id;
  // 正常進貨不攔：海外＋關稅、本期日期。A 庫存 200、平均成本 (100,000+0)/100… 見下。
  const normalPurchase = await post('/api/purchases', {
    supplier_id: supplierId, date: periodStart, import_mode: 'overseas', tax_rate: 0,
    customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: partId, qty: 200, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.equal(normalPurchase.status, 200, JSON.stringify(normalPurchase.body));
  const setId = (await post('/api/products', {
    name: '尾門組', product_type: 'set',
    components: [{ component_product_id: partId, qty_per_set: 2 }],
  })).body.data.id;

  const codes = (res) => (res.body.details?.anomalies ?? []).map((a) => a.code);
  const expectBlocked = async (path, body, code) => {
    const res = await post(path, body);
    assert.equal(res.status, 409, `${code}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.details.code, 'ANOMALY_CONFIRM_REQUIRED');
    assert.ok(codes(res).includes(code), `${code} in ${codes(res)}`);
    // 備註空白仍攔截。
    const blank = await post(path, { ...body, anomaly_note: '   ' });
    assert.equal(blank.status, 409);
    const ok = await post(path, { ...body, anomaly_note: `確認原因-${code}` });
    assert.ok([200, 201].includes(ok.status), `${code} resend: ${JSON.stringify(ok.body)}`);
    return ok;
  };

  // 1 未來日期（銷貨）
  await expectBlocked('/api/sales', {
    customer_id: customerId, date: future, tax_rate: 0,
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 2000 }],
  }, 'FUTURE_DATE');
  // 2 補登舊單（進貨，早於本月結期起日）
  await expectBlocked('/api/purchases', {
    supplier_id: supplierId, date: backdated, import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: partId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  }, 'BACKDATED');
  // 3 0 元銷貨
  await expectBlocked('/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0,
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 0 }],
  }, 'ZERO_AMOUNT_SALE');
  // 4 低於成本（零件平均成本 1,000，賣 500）
  const below = await post('/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0,
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  assert.deepEqual(codes(below), ['BELOW_COST']);
  assert.equal(below.body.details.anomalies[0].cost_milli, 1000000); // 平均成本 1000 分 = 1000000 毫分
  await post('/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0, anomaly_note: '確認原因-BELOW_COST',
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  // 4b 低於成本（set 組成本 = 2×1,000 = 2,000，賣 1,500）
  const belowSet = await post('/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0,
    items: [{ product_id: setId, qty: 1, price_unit: 'set', unit_price_twd: 1500 }],
  });
  assert.equal(belowSet.status, 409);
  assert.equal(belowSet.body.details.anomalies[0].code, 'BELOW_COST');
  assert.equal(belowSet.body.details.anomalies[0].cost_milli, 2000000); // 組成本 2000 分
  // 5 本土進貨填關稅
  await expectBlocked('/api/purchases', {
    supplier_id: supplierId, date: today, import_mode: 'local', tax_rate: 0.05,
    customs_duty_twd: 1000,
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  }, 'LOCAL_CUSTOMS_DUTY');
  // 6 收付款無方式（正常銷貨先建立，再收款不填方式）
  const normalSale = await post('/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0,
    items: [{ product_id: partId, qty: 10, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  assert.equal(normalSale.status, 200, '正常銷貨不跳警示');
  await expectBlocked(`/api/sales/${normalSale.body.data.id}/payments`, {
    amount_twd: 5000, paid_date: today, method: null,
  }, 'MISSING_PAYMENT_METHOD');
  // 未來日期收款亦攔（方式有填）。
  const futurePay = await post(`/api/sales/${normalSale.body.data.id}/payments`, {
    amount_twd: 1000, paid_date: future, method: '匯款',
  });
  assert.equal(futurePay.status, 409);
  assert.ok(codes(futurePay).includes('FUTURE_DATE'));

  // 退貨/調整未來日期攔截。
  const futureReturn = await post('/api/returns', {
    type: 'sales_return', party_id: customerId, date: future, settlement: 'pending',
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  assert.equal(futureReturn.status, 409);
  assert.ok(codes(futureReturn).includes('FUTURE_DATE'));
  const futureAdj = await post('/api/inventory-adjustments', {
    product_id: partId, date: future, qty_delta: 1, unit_cost_milli: 1000000, reason: 'count',
  });
  assert.equal(futureAdj.status, 409);
  assert.ok(codes(futureAdj).includes('FUTURE_DATE'));

  // B-15：編輯舊單只改備註不攔；改金額才攔，帶備註放行。
  const oldSale = await post('/api/sales', {
    customer_id: customerId, date: backdated, tax_rate: 0, anomaly_note: '補登確認',
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  assert.equal(oldSale.status, 200);
  const putNoteOnly = await call(admin, 'PUT', `/api/sales/${oldSale.body.data.id}`, { note: '改備註' });
  assert.equal(putNoteOnly.status, 200, '只改備註不被補登警示擋');
  const putBlocked = await call(admin, 'PUT', `/api/sales/${oldSale.body.data.id}`, {
    items: [{ product_id: partId, qty: 2, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  assert.equal(putBlocked.status, 409);
  assert.ok(codes(putBlocked).includes('BACKDATED'));
  const putOk = await call(admin, 'PUT', `/api/sales/${oldSale.body.data.id}`, {
    items: [{ product_id: partId, qty: 2, price_unit: 'pcs', unit_price_twd: 2000 }],
    anomaly_note: '編輯舊單確認',
  });
  assert.equal(putOk.status, 200);

  // 稽核可查：異常項＋備註寫入 note。
  const audit = await call(admin, 'GET', `/api/settings/audit?q=${encodeURIComponent('異常確認')}&limit=100`);
  assert.equal(audit.status, 200);
  const notes = audit.body.data.map((row) => row.note ?? '').join('\n');
  for (const code of ['FUTURE_DATE', 'BACKDATED', 'ZERO_AMOUNT_SALE', 'BELOW_COST', 'LOCAL_CUSTOMS_DUTY', 'MISSING_PAYMENT_METHOD']) {
    assert.ok(notes.includes(code), `audit contains ${code}`);
    assert.ok(notes.includes(`確認原因-${code}`), `audit note for ${code}`);
  }
});

test('F1 repo: period close blocks create/update/delete/payment for all doc kinds, reopen needs reason', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  const partId = createProduct(db, { name: '油封', spec: 'X' });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-10', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: partId, qty: 100, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-11-12', tax_rate: 0,
    items: [{ product_id: partId, qty: 10, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-11-15',
    original_doc_id: sale.id, settlement: 'pending',
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  const adj = createInventoryAdjustment(db, {
    product_id: partId, date: '2026-11-16', qty_delta: 5, unit_cost_milli: 1000000, reason: 'count',
  });
  const payment = addPayment(db, 'sale', sale.id, {
    amount_twd: 5000, paid_date: '2026-11-20', method: '匯款',
  });

  assert.equal(defaultCloseThrough('2026-12-17'), '2026-11-25');
  assert.equal(defaultCloseThrough('2026-12-26'), '2026-12-25');
  closePeriod(db, { through: '2026-11-25' });
  assert.deepEqual(getPeriodClose(db), { closed_through: '2026-11-25' });
  // 不可直接往前縮（等同部分解鎖）。
  assert.throws(() => closePeriod(db, { through: '2026-11-20' }), /解鎖/);

  const blocked = (fn) => assert.throws(fn, (err) => {
    assert.equal(err.code, 'PERIOD_CLOSED');
    assert.match(err.message, /2026-11-25/);
    return true;
  });
  blocked(() => createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-25', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  }));
  blocked(() => updatePurchase(db, purchase.id, { note: '改' }));
  blocked(() => deletePurchase(db, purchase.id));
  blocked(() => createSale(db, {
    customer_id: customerId, date: '2026-11-01', tax_rate: 0,
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 2000 }],
  }));
  blocked(() => updateSale(db, sale.id, { note: '改' }));
  blocked(() => deleteSale(db, sale.id));
  blocked(() => createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-11-20', settlement: 'pending',
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 2000 }],
  }));
  blocked(() => updateReturn(db, ret.id, { allowance_no: 'AB12345678' }));
  blocked(() => deleteReturn(db, ret.id));
  blocked(() => createInventoryAdjustment(db, {
    product_id: partId, date: '2026-11-20', qty_delta: 1, unit_cost_milli: 1000000, reason: 'count',
  }));
  blocked(() => updateInventoryAdjustment(db, adj.id, { note: '改' }));
  blocked(() => deleteInventoryAdjustment(db, adj.id));
  blocked(() => addPayment(db, 'sale', sale.id, {
    amount_twd: 1000, paid_date: '2026-11-25', method: '現金',
  }));
  blocked(() => deletePayment(db, payment.id));
  // 關帳日之後可建單。
  const after = createSale(db, {
    customer_id: customerId, date: '2026-11-26', tax_rate: 0,
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  assert.ok(after.id);

  // 解鎖必填原因；解鎖後舊期可改，稽核留痕。
  assert.throws(() => reopenPeriod(db, { reason: '  ' }), /原因/);
  reopenPeriod(db, { reason: '補登漏單' });
  assert.deepEqual(getPeriodClose(db), { closed_through: null });
  updateSale(db, sale.id, { note: '解鎖後可改' });
  const audit = db.prepare(
    "select action, note from audit_log where action in ('close', 'reopen') order by id",
  ).all();
  assert.deepEqual(audit.map((r) => r.action), ['close', 'reopen']);
  assert.match(audit[0].note, /關帳至 2026-11-25/);
  assert.match(audit[1].note, /補登漏單/);
  db.close();
});

test('F1 HTTP: only admin closes/reopens, dashboard shows close status', async (t) => {
  const { baseUrl, admin, call } = await startTestServer(t);
  const post = (path, body, fetchFn = admin) => call(fetchFn, 'POST', path, body);
  await post('/api/users', { username: 'operator', password: 'Operator1', role: 'operator' });
  await post('/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' });
  const operator = authedFetch((await login(baseUrl, 'operator', 'Operator1')).cookie);
  const reader = authedFetch((await login(baseUrl, 'reader', 'Reader1234')).cookie);

  const status = await call(reader, 'GET', '/api/settings/period-close');
  assert.equal(status.status, 200);
  assert.equal(status.body.data.closed_through, null);
  assert.equal(status.body.data.default_through, defaultCloseThrough());

  assert.equal((await post('/api/settings/period-close', { through: '2026-11-25' }, operator)).status, 403);
  assert.equal((await post('/api/settings/period-close', { through: '2026-11-25' }, reader)).status, 403);
  const closed = await post('/api/settings/period-close', { through: '2026-11-25' });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.data.closed_through, '2026-11-25');

  const dashboard = await call(admin, 'GET', '/api/dashboard');
  assert.equal(dashboard.body.data.period_close.closed_through, '2026-11-25');

  assert.equal((await post('/api/settings/period-close/reopen', { reason: 'x' }, operator)).status, 403);
  assert.equal((await post('/api/settings/period-close/reopen', { reason: '' })).status, 400);
  const reopened = await post('/api/settings/period-close/reopen', { reason: '會計更正' });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.data.closed_through, null);
  const audit = await call(admin, 'GET', `/api/settings/audit?q=${encodeURIComponent('解鎖')}`);
  assert.ok(audit.body.data.some((row) => row.action === 'reopen' && /會計更正/.test(row.note ?? '')));
});

function seedFlowScenario(db) {
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  const aId = createProduct(db, { name: '零件A', spec: 'A' });
  const bId = createProduct(db, { name: '零件B', spec: 'B' });
  const setId = createProduct(db, {
    name: '尾門組', product_type: 'set',
    components: [
      { component_product_id: aId, qty_per_set: 2 },
      { component_product_id: bId, qty_per_set: 1 },
    ],
  });
  const purchase1 = createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-01', import_mode: 'overseas', tax_rate: 0,
    items: [
      { product_id: aId, qty: 100, price_unit: 'pcs', unit_price_twd: 1000 },
      { product_id: bId, qty: 50, price_unit: 'pcs', unit_price_twd: 2000 },
    ],
  });
  const purchase2 = createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-05', import_mode: 'local', tax_rate: 0.05,
    items: [{ product_id: aId, qty: 50, price_unit: 'pcs', unit_price_twd: 1300 }],
  });
  const sale1 = createSale(db, {
    customer_id: customerId, date: '2026-11-10', tax_rate: 0.05,
    items: [
      { product_id: setId, qty: 10, price_unit: 'set', unit_price_twd: 5000 },
      { product_id: aId, qty: 20, price_unit: 'pcs', unit_price_twd: 2000 },
    ],
  });
  const sale2 = createSale(db, {
    customer_id: customerId, date: '2026-11-12', tax_rate: 0,
    items: [{ product_id: bId, qty: 5, price_unit: 'pcs', unit_price_twd: 3000 }],
  });
  createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-11-15',
    original_doc_id: sale1.id, settlement: 'offset',
    items: [{ product_id: aId, qty: 5, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  createReturn(db, {
    type: 'purchase_return', party_id: supplierId, date: '2026-11-16',
    original_doc_id: purchase1.id, settlement: 'pending',
    items: [{ product_id: bId, qty: 5, price_unit: 'pcs', unit_price_twd: 2000 }],
  });
  createInventoryAdjustment(db, {
    product_id: aId, date: '2026-11-18', qty_delta: 10, unit_cost_milli: 1100000, reason: 'count',
  });
  createInventoryAdjustment(db, {
    product_id: bId, date: '2026-11-19', qty_delta: -5, reason: 'damage',
  });
  addPayment(db, 'sale', sale1.id, { amount_twd: 30000, paid_date: '2026-11-20', method: '匯款' });
  addPayment(db, 'sale', sale2.id, { amount_twd: 15000, paid_date: '2026-11-21', method: '現金' });
  addPayment(db, 'purchase', purchase1.id, { amount_twd: 100000, paid_date: '2026-11-22', method: '匯款' });
  addPayment(db, 'purchase', purchase2.id, { amount_twd: 68250, paid_date: '2026-11-23', method: '支票', check_no: 'S9001', check_due_date: '2026-12-23' });
  return { supplierId, customerId, aId, bId, setId };
}

test('F2/F3 repo: payments summary, valuation and flow reconcile with hand calc', () => {
  const db = openDb();
  const { aId, bId, setId } = seedFlowScenario(db);
  const period = { from: '2026-10-26', to: '2026-11-25' };

  const summary = paymentsSummary(db, period);
  assert.equal(summary.receipts.total_twd, 55500);
  assert.equal(summary.receipts.count, 3);
  assert.deepEqual(summary.receipts.by_party.map((r) => r.amount_twd), [55500]);
  assert.deepEqual(
    Object.fromEntries(summary.receipts.by_method.map((r) => [r.method_label, r.amount_twd])),
    { 匯款: 30000, 現金: 15000, 退貨沖抵: 10500 },
  );
  assert.equal(summary.payments_out.total_twd, 168250);
  assert.equal(summary.payments_out.count, 2);
  assert.deepEqual(
    Object.fromEntries(summary.payments_out.by_method.map((r) => [r.method_label, r.amount_twd])),
    { 匯款: 100000, 支票: 68250 },
  );
  // 逐筆加總與 payments 表直接加總勾稽。
  const direct = db.prepare(`
    select doc_type, coalesce(sum(amount_twd), 0) as total, count(*) as count
      from payments where paid_date >= ? and paid_date <= ? group by doc_type
  `).all(period.from, period.to);
  for (const row of direct) {
    const group = row.doc_type === 'sale' ? summary.receipts : summary.payments_out;
    assert.equal(group.total_twd, Number(row.total));
    assert.equal(group.count, Number(row.count));
  }
  assert.equal(
    summary.entries.filter((r) => r.kind === 'receipt').reduce((s, r) => s + r.amount_twd, 0),
    55500,
  );

  const valuation = inventoryValuation(db);
  const partA = valuation.parts.find((r) => r.product_id === aId);
  const partB = valuation.parts.find((r) => r.product_id === bId);
  assert.deepEqual([partA.stock_qty, partA.avg_cost_milli, partA.value_twd], [125, 1100000, 137500]);
  assert.deepEqual([partB.stock_qty, partB.avg_cost_milli, partB.value_twd], [25, 2000000, 50000]);
  assert.equal(valuation.total_value_twd, 187500);
  const setRow = valuation.sets.find((r) => r.product_id === setId);
  assert.equal(setRow.buildable_qty, 25);
  assert.equal(setRow.set_cost_milli, 4200000); // 組成本 4200 分

  const flow = inventoryFlowSummary(db, period);
  assert.deepEqual(
    [flow.purchases.count, flow.purchases.qty_pcs, flow.purchases.net_twd, flow.purchases.tax_twd],
    [2, 200, 265000, 3250],
  );
  assert.deepEqual(
    [flow.sales.count, flow.sales.qty_pcs, flow.sales.qty_set, flow.sales.net_twd],
    [2, 25, 10, 105000],
  );
  assert.deepEqual([flow.sales_returns.qty_pcs, flow.sales_returns.net_twd], [5, 10000]);
  assert.deepEqual([flow.purchase_returns.qty_pcs, flow.purchase_returns.net_twd], [5, 10000]);
  assert.deepEqual(
    [flow.adjustments.count, flow.adjustments.qty_delta, flow.adjustments.amount_in_twd, flow.adjustments.amount_out_twd],
    [2, 5, 11000, null],
  );
  // 明細金額與單頭未稅勾稽。
  for (const section of [flow.purchases, flow.sales, flow.sales_returns, flow.purchase_returns]) {
    assert.equal(section.items_amount_twd, section.net_twd);
  }
  const flowA = flow.by_product.find((r) => r.product_id === aId);
  // Batch1 B組：零件銷貨量含 set 扣料（直接 20＋set 10 組×2＝40），
  // 金額仍僅直接銷貨 40000（不分攤 set 售價）；扣料量另列揭露。
  assert.deepEqual(
    [flowA.purchase_qty, flowA.purchase_amount_twd, flowA.sales_qty, flowA.sales_amount_twd,
      flowA.sales_return_qty, flowA.adjustment_qty_delta],
    [150, 165000, 40, 40000, 5, 10],
  );
  assert.equal(flowA.sales_component_qty, 20);

  // CSV 金額（元，2 位小數）與手算一致。
  const paymentsCsv = paymentsSummaryCsv(db, period);
  assert.match(paymentsCsv, /收款合計,3,555\.00/);
  assert.match(paymentsCsv, /付款合計,2,1682\.50/);
  const valuationCsv = inventoryValuationCsv(db);
  assert.match(valuationCsv, /期末存貨合計,,,,,,1875\.00/);
  assert.match(valuationCsv, /,25,42\.00/);
  const flowCsv = inventoryFlowCsv(db, period);
  assert.match(flowCsv, /進貨,2,200,0,2650\.00,32\.50,2682\.50/);
  assert.match(flowCsv, /銷貨,2,25,10,1050\.00,45\.00,1095\.00/);
  db.close();
});

test('F2/F3 HTTP: reader masking on JSON and CSV reports', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-sprint9-reader-'));
  const dbFile = join(tmpDir, 'test.db');
  const seedDb = openDb(dbFile);
  seedFlowScenario(seedDb);
  seedDb.close();
  const { port, close } = await startServer({
    dbFile, port: 0, openBrowser: false, autoBackup: false,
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
    return { status: res.status, body: parsed, text };
  };
  await call(admin, 'POST', '/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' });
  const reader = authedFetch((await login(baseUrl, 'reader', 'Reader1234')).cookie);
  const periodQuery = 'from=2026-10-26&to=2026-11-25';

  const adminSummary = await call(admin, 'GET', `/api/reports/payments-summary?${periodQuery}`);
  assert.equal(adminSummary.body.data.payments_out.total_twd, 168250);
  const readerSummary = await call(reader, 'GET', `/api/reports/payments-summary?${periodQuery}`);
  assert.equal(readerSummary.body.data.receipts.total_twd, 55500, 'reader 收款可見');
  assert.equal(readerSummary.body.data.payments_out.total_twd, null, 'reader 付款合計遮蔽');
  assert.ok(readerSummary.body.data.payments_out.by_party.every((r) => r.amount_twd === null));
  assert.ok(readerSummary.body.data.entries
    .filter((r) => r.kind === 'payment').every((r) => r.amount_twd === null));
  assert.ok(readerSummary.body.data.entries
    .filter((r) => r.kind === 'receipt').every((r) => r.amount_twd > 0));

  const readerValuation = await call(reader, 'GET', '/api/reports/inventory-valuation');
  assert.equal(readerValuation.body.data.total_value_twd, null);
  assert.ok(readerValuation.body.data.parts.every((r) => r.avg_cost_milli === null && r.value_twd === null));
  assert.ok(readerValuation.body.data.sets.every((r) => r.set_cost_milli === null));
  assert.ok(readerValuation.body.data.parts.every((r) => r.stock_qty >= 0), '庫存量可見');

  const readerFlow = await call(reader, 'GET', `/api/reports/inventory-flow?${periodQuery}`);
  assert.equal(readerFlow.body.data.purchases.net_twd, null);
  assert.equal(readerFlow.body.data.purchase_returns.net_twd, null);
  assert.equal(readerFlow.body.data.sales.net_twd, 105000);
  assert.ok(readerFlow.body.data.by_product.every((r) => r.purchase_amount_twd === null));

  const readerPaymentsCsv = await call(reader, 'GET', `/api/reports/payments-summary?format=csv&${periodQuery}`);
  assert.match(readerPaymentsCsv.text, /收款合計,3,555\.00/);
  assert.doesNotMatch(readerPaymentsCsv.text, /1682\.50/);
  assert.match(readerPaymentsCsv.text, /付款合計,2,\r?\n/);
  const readerValuationCsv = await call(reader, 'GET', '/api/reports/inventory-valuation?format=csv');
  assert.doesNotMatch(readerValuationCsv.text, /1875\.00/);
  const readerFlowCsv = await call(reader, 'GET', `/api/reports/inventory-flow?format=csv&${periodQuery}`);
  assert.doesNotMatch(readerFlowCsv.text, /2650\.00/);
  assert.match(readerFlowCsv.text, /1050\.00/);
});
