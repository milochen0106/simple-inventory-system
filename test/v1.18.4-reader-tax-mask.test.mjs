// v1.18.4 回歸測試：外部審查發現的 reader 統編外洩（2 重大）＋ instance-lock 原子寫入（1 低）。
// 重大1：GET /api/returns/:id header.party_tax_id 未遮蔽（銷貨/進貨退貨皆然）。
// 重大2：發票彙總 CSV 退貨折讓段 tax_id 未套 maskTaxId。
// 低1：instance-lock setPort/heartbeat 直接覆寫非原子，並行讀取可能讀到半截 JSON。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server.mjs';
import { setupAdmin, login, authedFetch } from './auth-helper.mjs';
import { todayTaipei } from '../src/repo/controls.mjs';
import { acquireInstanceLock } from '../src/instance-lock.mjs';

const TAX_ID = '22099131';

test('v1.18.4: reader returns detail + invoice-summary CSV tax id masked; admin/operator visible', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-v1184-'));
  const started = await startServer({
    dbFile: join(dir, 'test.db'), port: 0, openBrowser: false, autoBackup: false,
  });
  t.after(async () => { await started.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${started.port}`;
  const today = todayTaipei();
  const { cookie: adminCookie } = await setupAdmin(base);
  const admin = authedFetch(adminCookie);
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

  await call(admin, 'POST', '/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' });
  await call(admin, 'POST', '/api/users', { username: 'operator', password: 'Operator1234', role: 'operator' });
  const reader = authedFetch((await login(base, 'reader', 'Reader1234')).cookie);
  const operator = authedFetch((await login(base, 'operator', 'Operator1234')).cookie);

  const supplierId = (await call(admin, 'POST', '/api/suppliers', {
    name: '供應商甲', tax_id: TAX_ID,
  })).body.data.id;
  const customerId = (await call(admin, 'POST', '/api/customers', {
    name: '客戶甲', tax_id: TAX_ID,
  })).body.data.id;
  const productId = (await call(admin, 'POST', '/api/products', { name: '商品甲', spec: 'X' })).body.data.id;
  const purchaseId = (await call(admin, 'POST', '/api/purchases', {
    supplier_id: supplierId, date: today, import_mode: 'local', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 10000 }],
  })).body.data.id;
  const saleId = (await call(admin, 'POST', '/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0.05,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 20000 }],
  })).body.data.id;
  const salesReturnId = (await call(admin, 'POST', '/api/returns', {
    type: 'sales_return', party_id: customerId, date: today,
    original_doc_id: saleId, settlement: 'pending',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 20000 }],
  })).body.data.id;
  const purchaseReturnId = (await call(admin, 'POST', '/api/returns', {
    type: 'purchase_return', party_id: supplierId, date: today,
    original_doc_id: purchaseId, settlement: 'pending',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 10000 }],
  })).body.data.id;

  // 重大1：reader GET 詳情（銷貨/進貨退貨）party_tax_id 必須為 null，且全文不含統編。
  for (const id of [salesReturnId, purchaseReturnId]) {
    const detail = await call(reader, 'GET', `/api/returns/${id}`);
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.body.data.header.party_tax_id, null, `return ${id}`);
    assert.ok(!detail.text.includes(TAX_ID), `return ${id} 全文不得含統編`);
  }
  // reader 列表同樣不得含統編。
  const list = await call(reader, 'GET', '/api/returns?page=1&page_size=50');
  assert.ok(!list.text.includes(TAX_ID), 'reader 退貨列表不得含統編');
  // reader PUT 為寫入操作應 403，且回應不含統編（遮蔽函式本身亦覆蓋 PUT 回傳形狀）。
  const put = await call(reader, 'PUT', `/api/returns/${salesReturnId}`, { note: 'x' });
  assert.equal(put.status, 403, put.text);
  assert.ok(!put.text.includes(TAX_ID));
  // admin/operator 不誤遮：詳情與 PUT 回應 party_tax_id 正常可見。
  for (const fetchFn of [admin, operator]) {
    const detail = await call(fetchFn, 'GET', `/api/returns/${salesReturnId}`);
    assert.equal(detail.body.data.header.party_tax_id, TAX_ID);
    const detailPr = await call(fetchFn, 'GET', `/api/returns/${purchaseReturnId}`);
    assert.equal(detailPr.body.data.header.party_tax_id, TAX_ID);
  }
  const putOperator = await call(operator, 'PUT', `/api/returns/${salesReturnId}`, { note: '勾稽' });
  assert.equal(putOperator.status, 200, putOperator.text);
  assert.equal(putOperator.body.data.header.party_tax_id, TAX_ID);

  // 重大2：reader 發票彙總 CSV 銷貨段與退貨折讓段統編欄皆空（全文不含統編）。
  const readerCsv = await call(reader, 'GET', '/api/reports/invoice-summary');
  assert.equal(readerCsv.status, 200);
  assert.ok(readerCsv.text.includes('[銷貨]') && readerCsv.text.includes('[退貨折讓]'));
  assert.ok(!readerCsv.text.includes(TAX_ID), 'reader CSV 全文不得含統編');
  // admin/operator CSV 統編正常輸出（銷貨、進貨、退貨段皆有）。
  for (const fetchFn of [admin, operator]) {
    const csv = await call(fetchFn, 'GET', '/api/reports/invoice-summary');
    assert.ok(csv.text.includes(TAX_ID), 'admin/operator CSV 應含統編');
    const returnsSection = csv.text.split('[退貨折讓]')[1] ?? '';
    assert.ok(returnsSection.includes(TAX_ID), '退貨段應含統編');
  }
});

test('v1.18.4: instance lock atomic write keeps parseable content, no tmp residue', () => {
  const dir = mkdtempSync(join(tmpdir(), 'erp-lock-atomic-'));
  try {
    const dbFile = join(dir, 'inventory.db');
    const lock = acquireInstanceLock(dbFile, { pid: 4242, isAlive: () => true });
    lock.setPort(3847);
    let content = JSON.parse(readFileSync(lock.path, 'utf8'));
    assert.equal(content.pid, 4242);
    assert.equal(content.port, 3847);
    for (let i = 0; i < 20; i++) {
      lock.heartbeat();
      content = JSON.parse(readFileSync(lock.path, 'utf8'));
      assert.equal(content.pid, 4242);
      assert.equal(content.port, 3847);
      assert.ok(content.heartbeat_at);
    }
    // 原子替換不應殘留 tmp 檔。
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
    lock.release();
    assert.equal(existsSync(lock.path), false);

    // 既有行為不回歸：新鮮損壞不搶、逾時接管、死 pid 接管。
    writeFileSync(`${dbFile}.lock`, 'not-json');
    assert.throws(() => acquireInstanceLock(dbFile, { pid: 5555, isAlive: () => true }),
      (e) => e.code === 'CONFLICT');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(`${dbFile}.lock`, old, old);
    const taken = acquireInstanceLock(dbFile, { pid: 5555, isAlive: () => true });
    assert.equal(taken.takeover, true);
    taken.setPort(4000);
    assert.equal(JSON.parse(readFileSync(taken.path, 'utf8')).port, 4000);
    taken.release();
    assert.equal(existsSync(taken.path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
