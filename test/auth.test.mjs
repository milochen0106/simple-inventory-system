// D1 身分驗證驗收測試（Sprint 2 規格書第 5 章 D1-T1 至 D1-T9）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { startServer } from '../server.mjs';
import { login } from './auth-helper.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UNLOCK_SCRIPT = join(REPO_ROOT, 'scripts', 'unlock-admin.mjs');

test('D1 authentication acceptance (D1-T1 to D1-T9)', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-auth-test-'));
  const dbFile = join(tmpDir, 'test.db');
  const { port, close } = await startServer({ dbFile, port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;

  const get = (path, cookie) => fetch(`${baseUrl}${path}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
  const post = (path, body, cookie) => fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  const put = (path, body, cookie) => fetch(`${baseUrl}${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  const del = (path, cookie) => fetch(`${baseUrl}${path}`, {
    method: 'DELETE',
    headers: cookie ? { Cookie: cookie } : {},
  });
  const bodyOf = async (res) => res.json().catch(() => ({}));

  let adminCookie;
  let operatorCookie;
  let readerCookie;
  let readerId;
  let operatorId;
  let supplierId;
  let customerId;
  let productId;
  let purchaseId;
  let saleId;

  try {
    await t.test('D1-T7: setup required before first admin; no default account; second setup refused', async () => {
      const status = await (await get('/api/auth/status')).json();
      assert.equal(status.data.setup_required, true);
      assert.equal(status.data.authenticated, false);

      assert.equal((await get('/api/products')).status, 409);
      assert.equal((await post('/api/products', { name: 'X' })).status, 409);

      const short = await post('/api/auth/setup', { username: 'admin', password: 'short' });
      assert.equal(short.status, 400);

      const setup = await post('/api/auth/setup', { username: 'admin', password: 'Admin1234' });
      assert.equal(setup.status, 200);
      assert.equal((await setup.json()).data.user.role, 'admin');

      const again = await post('/api/auth/setup', { username: 'admin2', password: 'Admin1234' });
      assert.equal(again.status, 409);

      const statusAfter = await (await get('/api/auth/status')).json();
      assert.equal(statusAfter.data.setup_required, false);
    });

    await t.test('D1-T1: unauthenticated calls to every resource group return 401', async () => {
      const probes = [
        ['GET', '/api/products'], ['POST', '/api/products'],
        ['GET', '/api/suppliers'], ['POST', '/api/suppliers'],
        ['GET', '/api/customers'], ['POST', '/api/customers'],
        ['GET', '/api/purchases'], ['POST', '/api/purchases'],
        ['GET', '/api/sales'], ['POST', '/api/sales'],
        ['GET', '/api/statements'], ['POST', '/api/statements'],
        ['GET', '/api/inventory-adjustments'], ['POST', '/api/inventory-adjustments'],
        ['GET', '/api/dashboard'], ['GET', '/api/settings'], ['PUT', '/api/settings'],
        ['POST', '/api/settings/backup'], ['GET', '/api/settings/backup/download'],
        ['POST', '/api/settings/reset'], ['POST', '/api/settings/restore'],
        ['GET', '/api/settings/audit'], ['GET', '/api/settings/csv/export?type=products'],
        ['GET', '/api/auth/me'], ['GET', '/api/users'], ['POST', '/api/users'],
        ['GET', '/api/auth/sessions'], ['GET', '/api/ledger/customer/1'],
        ['GET', '/api/products/1/history'], ['GET', '/api/products/duplicates'],
      ];
      for (const [method, path] of probes) {
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: method === 'GET' ? undefined : JSON.stringify({}),
        });
        assert.equal(res.status, 401, `${method} ${path} 應回 401，實際 ${res.status}`);
        const body = await bodyOf(res);
        assert.ok(body.error);
      }
      // 未知的 /api/* 路徑，未登入時同樣先回 401（不洩漏路由是否存在）。
      assert.equal((await get('/api/nonexistent')).status, 401);
    });

    await t.test('D1-T2: login with correct credentials sets an HttpOnly session cookie', async () => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'ADMIN', password: 'Admin1234' }),
      });
      assert.equal(res.status, 200);
      const setCookie = res.headers.getSetCookie?.()?.[0] ?? res.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /session=/);
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Lax/);
      adminCookie = setCookie.split(';')[0];

      const products = await get('/api/products', adminCookie);
      assert.equal(products.status, 200);
      assert.deepEqual((await products.json()).data, []);

      const me = await (await get('/api/auth/me', adminCookie)).json();
      assert.equal(me.data.user.username, 'admin');
      assert.equal(me.data.user.role, 'admin');
      // 登入回應與使用者物件絕不含密碼雜湊或鹽。
      assert.equal('password_hash' in me.data.user, false);
      assert.equal('salt' in me.data.user, false);
    });

    await t.test('seed: admin creates operator and reader accounts and cost-bearing data', async () => {
      const op = await post('/api/users', { username: 'operator', password: 'Operator1', role: 'operator' }, adminCookie);
      assert.equal(op.status, 200);
      operatorId = (await op.json()).data.user.id;
      const rd = await post('/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' }, adminCookie);
      assert.equal(rd.status, 200);
      readerId = (await rd.json()).data.user.id;

      const dup = await post('/api/users', { username: 'READER', password: 'Reader1234', role: 'reader' }, adminCookie);
      assert.equal(dup.status, 409);

      supplierId = (await (await post('/api/suppliers', { name: '成本供應商', payment_type: 'monthly' }, adminCookie)).json()).data.id;
      customerId = (await (await post('/api/customers', { name: '成本客戶' }, adminCookie)).json()).data.id;
      productId = (await (await post('/api/products', { name: '成本商品', spec: 'C-1' }, adminCookie)).json()).data.id;
      const purchase = await post('/api/purchases', {
        supplier_id: supplierId, date: '2026-12-02', import_mode: 'overseas', tax_rate: 0,
        tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
        // 舊 CNY 8000 分 × 匯率 4.35 = 台幣 34800 分/個。
        items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 34800 }],
      }, adminCookie);
      assert.equal(purchase.status, 200);
      purchaseId = (await purchase.json()).data.id;
      const sale = await post('/api/sales', {
        customer_id: customerId, date: '2026-12-03', tax_rate: 0,
        items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 70000 }],
      }, adminCookie);
      assert.equal(sale.status, 200);
      saleId = (await sale.json()).data.id;

      operatorCookie = (await login(baseUrl, 'operator', 'Operator1')).cookie;
      readerCookie = (await login(baseUrl, 'reader', 'Reader1234')).cookie;
    });

    await t.test('D1-T4: reader cannot write; cost fields are masked (null) on read', async () => {
      const write = await post('/api/products', { name: '不應建立' }, readerCookie);
      assert.equal(write.status, 403);
      assert.equal((await get('/api/products', readerCookie)).status, 200);

      const products = await (await get('/api/products', readerCookie)).json();
      const product = products.data.find((p) => p.id === productId);
      assert.ok(product);
      assert.equal(product.avg_cost_milli, null);
      assert.notEqual(product.stock_qty, null);

      const purchase = await (await get(`/api/purchases/${purchaseId}`, readerCookie)).json();
      assert.equal(purchase.data.items[0].unit_price_twd, null);
      assert.equal(purchase.data.items[0].landed_unit_cost_milli, null);
      assert.equal(purchase.data.header.total_cost_twd, null);
      assert.notEqual(purchase.data.header.doc_no, null);

      const sale = await (await get(`/api/sales/${saleId}`, readerCookie)).json();
      assert.equal(sale.data.header.cost_twd, null);
      assert.equal(sale.data.items[0].cost_twd, null);
      assert.notEqual(sale.data.header.total_twd, null);

      const dash = await (await get('/api/dashboard', readerCookie)).json();
      assert.equal(dash.data.gross_profit, null);
      assert.equal(dash.data.margin, null);
      assert.equal(dash.data.purchases.net, null);
      assert.equal(dash.data.purchases.net_twd, null);
      assert.notEqual(dash.data.sales.net, null);

      // D1（Sprint 2 補遮蔽，Milo 2026-12-11 定案）：唯讀看供應商往來明細，
      // 進貨金額遮蔽為 null；客戶明細為銷貨金額，不遮蔽。
      const supLedger = await (await get(`/api/ledger/supplier/${supplierId}`, readerCookie)).json();
      assert.equal(supLedger.data.rows.length, 1);
      assert.equal(supLedger.data.rows[0].net, null);
      assert.equal(supLedger.data.rows[0].gross, null);
      assert.equal(supLedger.data.rows[0].twd, null);
      assert.equal(supLedger.data.rows[0].paid, null);
      assert.equal(supLedger.data.totals.net, null);
      assert.equal(supLedger.data.totals.balance, null);
      assert.notEqual(supLedger.data.rows[0].doc_no, null);

      const custLedger = await (await get(`/api/ledger/customer/${customerId}`, readerCookie)).json();
      assert.equal(custLedger.data.rows.length, 1);
      assert.notEqual(custLedger.data.rows[0].gross, null);
      assert.notEqual(custLedger.data.totals.gross, null);

      // 同一份資料，管理者仍看到完整成本。
      const adminLedger = await (await get(`/api/ledger/supplier/${supplierId}`, adminCookie)).json();
      assert.ok(Number(adminLedger.data.rows[0].gross) > 0);
      assert.ok(Number(adminLedger.data.totals.gross) > 0);

      // 同一份資料，管理者仍看到完整成本。
      const adminPurchase = await (await get(`/api/purchases/${purchaseId}`, adminCookie)).json();
      assert.ok(Number(adminPurchase.data.header.total_cost_twd) > 0);
      assert.ok(Number(adminPurchase.data.items[0].unit_price_twd) > 0);
    });

    await t.test('D1-T5: operator cannot manage users or backups; admin can', async () => {
      assert.equal((await post('/api/users', { username: 'x', password: 'Xxxxxxxx', role: 'reader' }, operatorCookie)).status, 403);
      assert.equal((await post('/api/settings/backup', {}, operatorCookie)).status, 403);
      assert.equal((await get('/api/settings/backup/download', operatorCookie)).status, 403);
      assert.equal((await put('/api/settings', { company_name: 'X' }, operatorCookie)).status, 403);
      assert.equal((await post('/api/products/merge', { master_id: 1, duplicate_ids: [] }, operatorCookie)).status, 403);
      // 操作者可做日常寫入。
      assert.equal((await post('/api/products', { name: '操作者商品' }, operatorCookie)).status, 200);
      // 管理者可建立使用者。
      const created = await post('/api/users', { username: 'temp', password: 'Temp1234', role: 'reader' }, adminCookie);
      assert.equal(created.status, 200);
      const tempId = (await created.json()).data.user.id;
      assert.equal((await del(`/api/users/${tempId}`, adminCookie)).status, 200);
    });

    await t.test('D1-T3: five wrong passwords lock the account; correct password fails while locked; admin unlock works', async () => {
      for (let i = 0; i < 4; i++) {
        const bad = await login(baseUrl, 'reader', 'wrong-password');
        assert.equal(bad.status, 401);
        assert.match(bad.body.error, /帳號或密碼錯誤/);
      }
      const fifth = await login(baseUrl, 'reader', 'wrong-password');
      assert.equal(fifth.status, 401);
      const locked = await login(baseUrl, 'reader', 'Reader1234');
      assert.equal(locked.status, 403);
      assert.match(locked.body.error, /鎖定/);

      const audit = await (await get('/api/settings/audit?action=lock', adminCookie)).json();
      assert.ok(audit.data.some((row) => row.record_id === readerId && row.user_id === readerId));

      const unlock = await post(`/api/users/${readerId}/unlock`, {}, adminCookie);
      assert.equal(unlock.status, 200);
      const relogin = await login(baseUrl, 'reader', 'Reader1234');
      assert.equal(relogin.status, 200);
      readerCookie = relogin.cookie;
    });

    await t.test('D1-T6: logout, admin session revoke, and password change all invalidate other sessions', async () => {
      // 登出後舊 Cookie 失效。
      const out = await post('/api/auth/logout', {}, readerCookie);
      assert.equal(out.status, 200);
      assert.equal((await get('/api/products', readerCookie)).status, 401);
      readerCookie = (await login(baseUrl, 'reader', 'Reader1234')).cookie;

      // 管理者撤銷操作者的工作階段。
      const sessions = await (await get('/api/auth/sessions', adminCookie)).json();
      const opSession = sessions.data.find((s) => s.user_id === operatorId);
      assert.ok(opSession);
      assert.equal((await del(`/api/auth/sessions/${opSession.id}`, adminCookie)).status, 200);
      assert.equal((await get('/api/products', operatorCookie)).status, 401);
      operatorCookie = (await login(baseUrl, 'operator', 'Operator1')).cookie;

      // 密碼變更後，其他工作階段失效，當次登入仍有效。
      const secondLogin = await login(baseUrl, 'operator', 'Operator1');
      assert.equal(secondLogin.status, 200);
      const changed = await post('/api/auth/change-password', {
        current_password: 'Operator1', new_password: 'Operator2',
      }, operatorCookie);
      assert.equal(changed.status, 200);
      assert.equal((await get('/api/products', secondLogin.cookie)).status, 401);
      assert.equal((await get('/api/products', operatorCookie)).status, 200);
      // 還原密碼，供後續測試使用。
      const changedBack = await post('/api/auth/change-password', {
        current_password: 'Operator2', new_password: 'Operator1',
      }, operatorCookie);
      assert.equal(changedBack.status, 200);
    });

    await t.test('D1 password reset: temp password forces change; other APIs are gated until then', async () => {
      const reset = await post(`/api/users/${readerId}/reset-password`, {}, adminCookie);
      assert.equal(reset.status, 200);
      const tempPassword = (await reset.json()).data.temp_password;
      assert.ok(typeof tempPassword === 'string' && tempPassword.length >= 8);

      const tempLogin = await login(baseUrl, 'reader', tempPassword);
      assert.equal(tempLogin.status, 200);
      assert.equal(tempLogin.body.data.password_must_change, 1);
      const gated = await get('/api/products', tempLogin.cookie);
      assert.equal(gated.status, 403);
      assert.equal((await gated.json()).details.code, 'PASSWORD_CHANGE_REQUIRED');

      const changed = await post('/api/auth/change-password', {
        current_password: tempPassword, new_password: 'Reader1234',
      }, tempLogin.cookie);
      assert.equal(changed.status, 200);
      assert.equal((await get('/api/products', tempLogin.cookie)).status, 200);
      readerCookie = tempLogin.cookie;
    });

    await t.test('D1-T8: audit rows carry the acting user_id; legacy rows stay NULL', async () => {
      const db = openDb(dbFile);
      try {
        // 模擬 D1 之前的舊稽核紀錄（無 user_id）。
        db.prepare("insert into audit_log (at, action, table_name, note, user_id) values ('2026-12-01T00:00:00.000Z', 'create', 'products', '舊紀錄', NULL)").run();
      } finally {
        db.close();
      }
      const audit = await (await get('/api/settings/audit?limit=200', adminCookie)).json();
      const legacy = audit.data.find((row) => row.note === '舊紀錄');
      assert.ok(legacy);
      assert.equal(legacy.user_id, null);
      const loginRow = audit.data.find((row) => row.action === 'login' && row.record_id === readerId);
      assert.ok(loginRow);
      assert.equal(loginRow.user_id, readerId);
      assert.equal(loginRow.username, 'reader');
      const createRow = audit.data.find((row) => row.action === 'create' && row.table_name === 'products');
      assert.ok(createRow);
      assert.ok(Number(createRow.user_id) > 0);
    });

    await t.test('D1-T9: locked account can be unlocked with the local CLI script', async () => {
      for (let i = 0; i < 5; i++) {
        await login(baseUrl, 'reader', 'wrong-password');
      }
      const locked = await login(baseUrl, 'reader', 'Reader1234');
      assert.equal(locked.status, 403);

      const out = execFileSync(process.execPath, [UNLOCK_SCRIPT, 'reader', '--db', dbFile], { encoding: 'utf8' });
      assert.match(out, /已解鎖使用者/);

      const relogin = await login(baseUrl, 'reader', 'Reader1234');
      assert.equal(relogin.status, 200);

      // CLI 重設密碼：臨時密碼可登入，且須強制變更。
      const resetOut = execFileSync(process.execPath, [UNLOCK_SCRIPT, 'reader', '--reset-password', '--db', dbFile], { encoding: 'utf8' });
      const tempPassword = resetOut.match(/臨時密碼（只顯示一次）：(\S+)/)?.[1];
      assert.ok(tempPassword);
      const tempLogin = await login(baseUrl, 'reader', tempPassword);
      assert.equal(tempLogin.status, 200);
      assert.equal(tempLogin.body.data.password_must_change, 1);
      await post('/api/auth/change-password', {
        current_password: tempPassword, new_password: 'Reader1234',
      }, tempLogin.cookie);

      const audit = await (await get('/api/settings/audit?action=unlock', adminCookie)).json();
      assert.ok(audit.data.some((row) => row.record_id === readerId));
    });

    await t.test('D1-T2 extra: expired and over-age sessions are rejected', async () => {
      const fresh = await login(baseUrl, 'operator', 'Operator1');
      assert.equal(fresh.status, 200);
      const db = openDb(dbFile);
      try {
        const row = db.prepare('select id from sessions where user_id = ? order by id desc limit 1').get(operatorId);
        db.prepare("update sessions set expires_at = '2026-01-01T00:00:00.000Z' where id = ?").run(row.id);
      } finally {
        db.close();
      }
      assert.equal((await get('/api/products', fresh.cookie)).status, 401);

      const fresh2 = await login(baseUrl, 'operator', 'Operator1');
      const db2 = openDb(dbFile);
      try {
        const row = db2.prepare('select id from sessions where user_id = ? order by id desc limit 1').get(operatorId);
        db2.prepare("update sessions set created_at = '2026-12-10T00:00:00.000Z', expires_at = '2026-12-12T00:00:00.000Z' where id = ?").run(row.id);
      } finally {
        db2.close();
      }
      // 建立已逾 24 小時、但閒置未逾時：絕對上限應拒絕。
      assert.equal((await get('/api/products', fresh2.cookie)).status, 401);
    });
  } finally {
    await close();
  }
});
