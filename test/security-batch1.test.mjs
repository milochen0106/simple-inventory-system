// Batch1 A組（安全）回歸測試：
// 1 未登入畸形 URL/cookie 不可 crash；全域錯誤邊界、decode 安全、prune 容錯。
// 2 reader 遮蔽全端點掃描（供應商/對帳單/settings/匯出個資）。
// 8 冪等擴及收付款/退貨/調整＋信用警示 hash 不誤判衝突。
// 另含安全掃描：Host 守門、安全標頭、慢連線 timeout、CSV 公式注入 |、
// 壞 JSON 400、密碼長度上限、靜態檔路徑穿越。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { startServer } from '../server.mjs';
import { setupAdmin, login, authedFetch } from './auth-helper.mjs';
import { parseSessionCookie } from '../src/http/auth-routes.mjs';
import { createRouter } from '../src/http/router.mjs';
import { parsePagination, parseQuery, readJsonBody, sendError } from '../src/http/routes.mjs';
import { openDb } from '../src/db.mjs';
import { login as authLogin, setupFirstAdmin, validateSession } from '../src/auth.mjs';
import { pruneBackups } from '../src/backup.mjs';
import { AppError } from '../src/errors.mjs';
import { todayTaipei } from '../src/repo/controls.mjs';

function rawRequest(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

test('A1 unit: malformed cookie/query/JSON decode safely, sendError never throws', async () => {
  assert.equal(parseSessionCookie({ headers: { cookie: 'session=%E0%A4%A' } }), null);
  assert.equal(parseSessionCookie({ headers: { cookie: 'other=1; session=abc%20def' } }), 'abc def');

  const router = createRouter();
  router.add('GET', '/api/products/:id', async () => {});
  assert.throws(
    () => router.match('GET', '/api/products/%E0%A4%A'),
    (err) => err instanceof AppError && err.code === 'BAD_REQUEST',
  );
  assert.throws(
    () => parseQuery('q=%E0%A4%A'),
    (err) => err instanceof AppError && err.code === 'BAD_REQUEST',
  );
  assert.deepEqual(parseQuery('q=a%3Db&x=1'), { q: 'a=b', x: '1' });

  const badJson = Readable.from([Buffer.from('{bad json')]);
  badJson.headers = {};
  await assert.rejects(readJsonBody(badJson),
    (err) => err instanceof AppError && err.code === 'BAD_REQUEST');
  for (const payload of ['null', '[1,2]', '"str"', '42']) {
    const req = Readable.from([Buffer.from(payload)]);
    req.headers = {};
    await assert.rejects(readJsonBody(req),
      (err) => err instanceof AppError && err.code === 'BAD_REQUEST', payload);
  }

  // sendError：未知 code 不洩漏訊息；details 含 BigInt 不可拋錯。
  const mockRes = () => ({
    status: null, body: null, headersSent: false, writableEnded: false,
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(body) { this.body = body; this.writableEnded = true; },
  });
  const r1 = mockRes();
  sendError(r1, new AppError('內部細節 secret', 'SOME_UNKNOWN_CODE'));
  assert.equal(r1.status, 500);
  assert.doesNotMatch(r1.body, /secret/);
  const r2 = mockRes();
  sendError(r2, new AppError('衝突', 'CONFLICT', { amount: 10n }));
  assert.equal(r2.status, 409);
  assert.match(r2.body, /衝突/);
});

test('security unit: pagination cap and session write throttling', () => {
  assert.throws(() => parsePagination({ page: '999999999999999999' }),
    (err) => err instanceof AppError && err.code === 'BAD_REQUEST');
  assert.deepEqual(parsePagination({ page: '2', page_size: '50' }), { page: 2, page_size: 50 });

  const db = openDb();
  try {
    setupFirstAdmin(db, { username: 'admin', password: 'Admin1234' });
    const { token } = authLogin(db, { username: 'admin', password: 'Admin1234' });
    const first = validateSession(db, token);
    assert.ok(first);
    const seen1 = db.prepare('select last_seen_at from sessions').get().last_seen_at;
    // 立即再驗證不應再寫 DB（last_seen 不變）。
    validateSession(db, token);
    const seen2 = db.prepare('select last_seen_at from sessions').get().last_seen_at;
    assert.equal(seen2, seen1);
  } finally {
    db.close();
  }
});

test('A1 unit: pruneBackups tolerates vanished/dangling files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-prune-'));
  try {
    symlinkSync(join(dir, 'does-not-exist.zip'), join(dir, '進銷存-20260101-000000.zip'));
    assert.doesNotThrow(() => pruneBackups(dir, 7));
    assert.doesNotThrow(() => pruneBackups(join(dir, 'no-such-dir'), 7));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A security HTTP: crash guards, reader masking sweep, idempotency', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-security-batch1-'));
  const started = await startServer({
    dbFile: join(dir, 'test.db'), port: 0, openBrowser: false, autoBackup: false,
  });
  t.after(async () => { await started.close(); rmSync(dir, { recursive: true, force: true }); });
  const { port } = started;
  const base = `http://127.0.0.1:${port}`;
  const today = todayTaipei();

  await t.test('A1: malformed URL/cookie before login does not crash server', async () => {
    const bad = await rawRequest(port, { path: '/api/products/%E0%A4%A' });
    assert.equal(bad.status, 400);
    const badCookie = await rawRequest(port, {
      path: '/api/health', headers: { Cookie: 'session=%E0%A4%A' },
    });
    assert.equal(badCookie.status, 200);
    const badCookieApi = await rawRequest(port, {
      path: '/api/products', headers: { Cookie: 'session=%E0%A4%A' },
    });
    assert.ok([401, 409].includes(badCookieApi.status), `got ${badCookieApi.status}`);
    const health = await rawRequest(port, { path: '/api/health' });
    assert.equal(health.status, 200, 'server 仍存活');
  });

  const { cookie: adminCookie } = await setupAdmin(base);
  const admin = authedFetch(adminCookie);
  const call = async (fetchFn, method, path, body, headers = {}) => {
    const res = await fetchFn(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = {};
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return { status: res.status, body: parsed, text, headers: res.headers };
  };

  await call(admin, 'POST', '/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' });
  await call(admin, 'POST', '/api/users', { username: 'operator', password: 'Operator1234', role: 'operator' });
  const reader = authedFetch((await login(base, 'reader', 'Reader1234')).cookie);
  const operator = authedFetch((await login(base, 'operator', 'Operator1234')).cookie);

  // 種子：進價 12345 分 ×10 = 123450 分（特徵值，reader 不得在任何回應看到）。
  const supplierId = (await call(admin, 'POST', '/api/suppliers', {
    name: '供應商甲', phone: '0900000001', tax_id: '22099131', address: '台南市',
  })).body.data.id;
  const customerId = (await call(admin, 'POST', '/api/customers', {
    name: '客戶甲', phone: '0900000002', tax_id: '22099131', credit_limit_twd: 10000,
  })).body.data.id;
  const productId = (await call(admin, 'POST', '/api/products', { name: '|calc', spec: 'X' })).body.data.id;
  const purchase = await call(admin, 'POST', '/api/purchases', {
    supplier_id: supplierId, date: today, import_mode: 'overseas', tax_rate: 0,
    source_currency: 'USD', source_amount: '987.65', source_exchange_rate: '31.25',
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 12345 }],
  });
  assert.equal(purchase.status, 200, purchase.text);
  const purchaseId = purchase.body.data.id;
  const sale = await call(admin, 'POST', '/api/sales', {
    customer_id: customerId, date: today, tax_rate: 0,
    items: [{ product_id: productId, qty: 2, price_unit: 'pcs', unit_price_twd: 54321 }],
    credit_note: '測試信用警示放行',
  });
  assert.equal(sale.status, 200, sale.text);
  const saleId = sale.body.data.id;
  const monthStart = `${today.slice(0, 8)}01`;
  const stmt = await call(admin, 'POST', '/api/statements', {
    type: 'supplier', party_id: supplierId, period_start: monthStart, period_end: today,
  });
  assert.equal(stmt.status, 200, stmt.text);
  const statementId = stmt.body.data.id;
  await call(admin, 'PUT', '/api/settings', { backup_dir: 'secret-backup-dir', company_name: '測試公司' });

  await t.test('A1: malformed query/bad JSON/null body -> 400, server alive', async () => {
    const badQuery = await rawRequest(port, {
      path: '/api/products?q=%E0%A4%A', headers: { Cookie: adminCookie },
    });
    assert.equal(badQuery.status, 400);
    const badJson = await rawRequest(port, {
      method: 'POST', path: '/api/products',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJson.status, 400);
    const nullBody = await rawRequest(port, {
      method: 'POST', path: '/api/products',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: 'null',
    });
    assert.equal(nullBody.status, 400);
    assert.equal((await rawRequest(port, { path: '/api/health' })).status, 200);
  });

  await t.test('security: Host guard, security headers, timeouts, traversal', async () => {
    const evilHost = await rawRequest(port, {
      path: '/api/products', headers: { Host: 'evil.example.com', Cookie: adminCookie },
    });
    assert.equal(evilHost.status, 403);
    const health = await rawRequest(port, { path: '/api/health' });
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.equal(health.headers['x-frame-options'], 'DENY');
    assert.match(health.headers['cache-control'] ?? '', /no-store/);
    assert.ok(started.server.headersTimeout > 0 && started.server.headersTimeout <= 30000,
      `headersTimeout=${started.server.headersTimeout}`);
    assert.ok(started.server.requestTimeout > 0 && started.server.requestTimeout <= 600000,
      `requestTimeout=${started.server.requestTimeout}`);
    for (const path of ['/../server.mjs', '/%2e%2e/server.mjs', '/..%2fserver.mjs', '/shared/../server.mjs']) {
      const res = await rawRequest(port, { path });
      assert.equal(res.status, 404, path);
      assert.doesNotMatch(res.text, /createApp/);
    }
  });

  await t.test('A2: reader supplier/statement/settings masking', async () => {
    const suppliers = await call(reader, 'GET', '/api/suppliers');
    assert.equal(suppliers.status, 200);
    for (const f of ['total_cents', 'unpaid_cents', 'this_month_total',
      'last_month_unreceived', 'this_month_received', 'overdue_cents']) {
      assert.equal(suppliers.body.data[0][f], null, `suppliers.${f}`);
    }
    const supplier = await call(reader, 'GET', `/api/suppliers/${supplierId}`);
    assert.equal(supplier.body.data.total_cents, null);
    assert.equal(supplier.body.data.unpaid_cents, null);

    const preview = await call(reader, 'GET',
      `/api/statements/preview?type=supplier&party_id=${supplierId}&start=${monthStart}&end=${today}`);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.body.data.rows[0].unit_price, null);
    assert.equal(preview.body.data.rows[0].net, null);
    assert.equal(preview.body.data.rows[0].gross, null);
    assert.equal(preview.body.data.rows[0].twd, null);
    assert.equal(preview.body.data.totals.balance, null);
    assert.equal(preview.body.data.totals.closing_balance, null);
    assert.equal(preview.body.data.header.party.total_cents, null);
    assert.equal(preview.body.data.header.party.unpaid_cents, null);
    for (const entry of preview.body.data.entries) {
      assert.equal(entry.amount, null);
      assert.equal(entry.balance, null);
    }

    const detail = await call(reader, 'GET', `/api/statements/${statementId}`);
    assert.equal(detail.body.data.rows[0].unit_price, null);
    assert.equal(detail.body.data.totals.gross, null);

    // 客戶對帳單為銷貨金額，reader 本可見，不可過度遮蔽。
    const custPreview = await call(reader, 'GET',
      `/api/statements/preview?type=customer&party_id=${customerId}&start=${monthStart}&end=${today}`);
    assert.equal(custPreview.body.data.rows[0].unit_price, 54321);

    const settings = await call(reader, 'GET', '/api/settings');
    assert.equal(settings.body.data.company_name, '測試公司');
    for (const k of ['backup_dir', 'backup_dir_resolved', 'backup_secondary_dir',
      'backup_secondary_dir_resolved', 'backup_keep', 'auto_backup_enabled',
      'last_auto_backup_at', 'migration_v11_deletion_list']) {
      assert.ok(!(k in settings.body.data), `reader settings 不得含 ${k}`);
    }
    const opSettings = await call(operator, 'GET', '/api/settings');
    assert.ok(!('backup_dir_resolved' in opSettings.body.data), 'operator 不得看備份絕對路徑');
    const adminSettings = await call(admin, 'GET', '/api/settings');
    assert.ok('backup_dir_resolved' in adminSettings.body.data, 'admin 仍可看備份路徑');
  });

  await t.test('A2: reader CSV export forbidden (bulk PII/cost), admin formula guard', async () => {
    for (const type of ['products', 'suppliers', 'customers', 'purchases', 'sales']) {
      const res = await call(reader, 'GET', `/api/settings/csv/export?type=${type}`);
      assert.equal(res.status, 403, type);
    }
    const adminCsv = await call(admin, 'GET', '/api/settings/csv/export?type=products');
    assert.match(adminCsv.text, /'\|calc/, 'CSV 公式注入 | 須前綴單引號');
  });

  await t.test('A2: reader full GET sweep never leaks purchase cost markers', async () => {
    const paths = [
      '/api/products', `/api/products/${productId}`, `/api/products/${productId}/history`,
      '/api/products/duplicates', '/api/inventory-adjustments',
      '/api/suppliers', `/api/suppliers/${supplierId}`,
      '/api/purchases', `/api/purchases/${purchaseId}`, `/api/purchases/${purchaseId}/payments`,
      '/api/sales', `/api/sales/${saleId}`, `/api/sales/${saleId}/payments`,
      '/api/returns', '/api/aging?type=supplier', '/api/aging?type=customer',
      `/api/ledger/supplier/${supplierId}`, `/api/ledger/customer/${customerId}`,
      '/api/statements',
      `/api/statements/preview?type=supplier&party_id=${supplierId}&start=${monthStart}&end=${today}`,
      `/api/statements/${statementId}`,
      '/api/dashboard', '/api/settings', '/api/settings/period-close',
      '/api/reports/payments-summary', '/api/reports/inventory-valuation',
      '/api/reports/inventory-flow', '/api/reports/invoice-summary',
      '/api/customer-prices', '/api/customers', `/api/customers/${customerId}`,
      `/api/customer-prices/resolve?customer_id=${customerId}&product_id=${productId}`,
      `/api/customer-prices/history?customer_id=${customerId}`,
      `/api/sales/${saleId}/print`, '/api/auth/me', '/api/auth/sessions',
      '/api/reports/payments-summary?format=csv',
      '/api/reports/inventory-valuation?format=csv',
      '/api/reports/inventory-flow?format=csv',
    ];
    for (const path of paths) {
      const res = await call(reader, 'GET', path);
      assert.equal(res.status, 200, `${path}: ${res.text.slice(0, 200)}`);
      assert.ok(!res.text.includes('123450'), `${path} 洩漏進貨總額`);
      assert.ok(!res.text.includes('12345'), `${path} 洩漏進價`);
      assert.ok(!res.text.includes('987.65'), `${path} 洩漏原幣金額`);
      assert.ok(!res.text.includes('secret-backup-dir'), `${path} 洩漏備份路徑`);
    }
    // 進貨詳情原幣欄位明確遮蔽。
    const readerPurchase = await call(reader, 'GET', `/api/purchases/${purchaseId}`);
    assert.equal(readerPurchase.body.data.header.source_amount, null);
    assert.equal(readerPurchase.body.data.header.source_exchange_rate, null);
  });

  await t.test('A8: payments idempotent (sale + purchase), conflict on different body', async () => {
    const payBody = { amount_twd: 10000, paid_date: today, method: 'cash' };
    const first = await call(admin, 'POST', `/api/sales/${saleId}/payments`, payBody,
      { 'Idempotency-Key': 'pay-sale-1' });
    assert.equal(first.status, 201, first.text);
    const replay = await call(admin, 'POST', `/api/sales/${saleId}/payments`, payBody,
      { 'Idempotency-Key': 'pay-sale-1' });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotent-replay'), 'true');
    assert.equal(replay.body.data.id, first.body.data.id);
    const payments = await call(admin, 'GET', `/api/sales/${saleId}/payments`);
    assert.equal(payments.body.data.length, 1, '收款只入帳一次');
    const conflict = await call(admin, 'POST', `/api/sales/${saleId}/payments`,
      { ...payBody, amount_twd: 20000 }, { 'Idempotency-Key': 'pay-sale-1' });
    assert.equal(conflict.status, 409);

    const pFirst = await call(admin, 'POST', `/api/purchases/${purchaseId}/payments`, payBody,
      { 'Idempotency-Key': 'pay-purchase-1' });
    const pReplay = await call(admin, 'POST', `/api/purchases/${purchaseId}/payments`, payBody,
      { 'Idempotency-Key': 'pay-purchase-1' });
    assert.equal(pFirst.status, 201, pFirst.text);
    assert.equal(pReplay.headers.get('idempotent-replay'), 'true');
    const pPayments = await call(admin, 'GET', `/api/purchases/${purchaseId}/payments`);
    assert.equal(pPayments.body.data.length, 1, '付款只入帳一次');
  });

  await t.test('A8: returns and inventory adjustments idempotent', async () => {
    const returnBody = {
      type: 'sales_return', party_id: customerId, date: today,
      original_doc_id: saleId, settlement: 'pending',
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 54321 }],
    };
    const first = await call(admin, 'POST', '/api/returns', returnBody,
      { 'Idempotency-Key': 'return-1' });
    assert.equal(first.status, 201, first.text);
    const replay = await call(admin, 'POST', '/api/returns', returnBody,
      { 'Idempotency-Key': 'return-1' });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotent-replay'), 'true');
    assert.equal(replay.body.data.id, first.body.data.id);
    const returns = await call(admin, 'GET', '/api/returns?page=1&page_size=50');
    assert.equal(returns.body.meta.total, 1, '退貨只建一張');

    const stockBefore = (await call(admin, 'GET', `/api/products/${productId}`)).body.data.stock_qty;
    const adjBody = {
      product_id: productId, date: today, qty_delta: 5, reason: 'count',
      unit_cost_milli: 12345000, note: '盤點',
    };
    const aFirst = await call(admin, 'POST', '/api/inventory-adjustments', adjBody,
      { 'Idempotency-Key': 'adj-1' });
    assert.equal(aFirst.status, 201, aFirst.text);
    const aReplay = await call(admin, 'POST', '/api/inventory-adjustments', adjBody,
      { 'Idempotency-Key': 'adj-1' });
    assert.equal(aReplay.headers.get('idempotent-replay'), 'true');
    assert.equal(aReplay.body.data.id, aFirst.body.data.id);
    const stockAfter = (await call(admin, 'GET', `/api/products/${productId}`)).body.data.stock_qty;
    assert.equal(stockAfter, stockBefore + 5, '調整只入帳一次');
  });

  await t.test('A8/B-04: credit-warning sale replay is not a hash conflict', async () => {
    // 客戶額度 10000 分且已有未收；帶 credit_note 建單後原樣重送須 replay。
    const body = {
      customer_id: customerId, date: today, tax_rate: 0,
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 30000 }],
      credit_note: 'approved',
    };
    const first = await call(admin, 'POST', '/api/sales', body,
      { 'Idempotency-Key': 'key-credit-1' });
    assert.equal(first.status, 200, first.text);
    const replay = await call(admin, 'POST', '/api/sales', body,
      { 'Idempotency-Key': 'key-credit-1' });
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.headers.get('idempotent-replay'), 'true');
    assert.equal(replay.body.data.id, first.body.data.id);
  });

  await t.test('A2: reader detail endpoints (purchase return/adjustment/print) masked', async () => {
    const pr = await call(admin, 'POST', '/api/returns', {
      type: 'purchase_return', party_id: supplierId, date: today,
      original_doc_id: purchaseId, settlement: 'pending',
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 12345 }],
    });
    assert.equal(pr.status, 201, pr.text);
    const detail = await call(reader, 'GET', `/api/returns/${pr.body.data.id}`);
    assert.equal(detail.body.data.header.total_twd, null);
    assert.equal(detail.body.data.header.pending_amount_twd, null);
    assert.ok(!detail.text.includes('12345'));
    const adjustments = await call(reader, 'GET', '/api/inventory-adjustments');
    assert.ok(adjustments.body.data.length >= 1);
    assert.equal(adjustments.body.data[0].unit_cost_milli, null);
    const adjDetail = await call(reader, 'GET',
      `/api/inventory-adjustments/${adjustments.body.data[0].id}`);
    assert.equal(adjDetail.body.data.unit_cost_milli, null);
    // reader 禁區端點一律 403。
    for (const path of [`/api/purchases/${purchaseId}/print`,
      `/api/purchases/${purchaseId}/attachments`, '/api/users',
      '/api/settings/audit', '/api/settings/backup/download',
      '/api/migrations/v11/deletions']) {
      assert.equal((await call(reader, 'GET', path)).status, 403, path);
    }
  });

  await t.test('security: password length cap and generic login failure', async () => {
    const longPw = await call(admin, 'POST', '/api/users', {
      username: 'longpw', password: 'x'.repeat(300), role: 'reader',
    });
    assert.equal(longPw.status, 400);
    const unknown = await login(base, 'no-such-user', 'Whatever1234');
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, '帳號或密碼錯誤。');
  });

  await t.test('frontend: idempotency keys on payment/return/adjustment submits', () => {
    for (const file of ['public/views/_payments.js', 'public/views/returns.js',
      'public/views/inventory-adjustments.js']) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      assert.match(source, /Idempotency-Key/, file);
    }
  });
});
