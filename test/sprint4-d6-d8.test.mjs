// Sprint 4 驗收測試：D6 分頁／索引、D8 請求上限／冪等（規格第 6 章）。
// D6-T4 效能實測不在常規套件內（避免 CI 時間波動），以
// BENCH_PERF=1 node scripts/bench-perf.mjs 獨立執行並記錄數字。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.mjs';
import { createProduct, listProducts } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase, listPurchases } from '../src/repo/purchases.mjs';
import { createSale, listSales } from '../src/repo/sales.mjs';
import { startServer } from '../server.mjs';
import { setupAdmin, authedFetch } from './auth-helper.mjs';
import { downgradeUnitCostColumns } from './auth-helper.mjs';

test('D6-T1: pagination correctness for products/purchases/sales', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '分頁供應商' });
  const customerId = createParty(db, 'customer', { name: '分頁客戶' });
  const productIds = [];
  for (let i = 1; i <= 120; i++) {
    productIds.push(createProduct(db, { name: `分頁商品-${i}`, material: i % 2 ? 'NBR' : 'FKM' }));
  }
  for (let i = 0; i < 60; i++) {
    createPurchase(db, {
      supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas',
      tax_rate: 0, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
      items: [{ product_id: productIds[0], qty: 10, price_unit: 'pcs', unit_price_twd: 100 }],
    });
  }
  for (let i = 0; i < 60; i++) {
    createSale(db, {
      customer_id: customerId, date: '2026-12-02', tax_rate: 0.05,
      items: [{ product_id: productIds[0], qty: 1, price_unit: 'pcs', unit_price_twd: 200 }],
    });
  }

  const pages = [1, 2, 3].map((page) => listProducts(db, { page, page_size: 50 }));
  assert.deepEqual(pages.map((p) => p.rows.length), [50, 50, 20]);
  assert.equal(pages[0].total, 120);
  assert.equal(pages[0].total_pages, 3);
  const seen = new Set(pages.flatMap((p) => p.rows.map((r) => r.id)));
  assert.equal(seen.size, 120, '跨頁無重複無遺漏');

  const filtered = listProducts(db, { material: 'NBR', page: 1, page_size: 50 });
  assert.equal(filtered.total, 60, '篩選後 total 正確');

  const purchasePage = listPurchases(db, { page: 2, page_size: 50 });
  assert.equal(purchasePage.rows.length, 10);
  assert.equal(purchasePage.total, 60);
  const salePage = listSales(db, { page: 1, page_size: 50 });
  assert.equal(salePage.rows.length, 50);
  assert.equal(salePage.total_pages, 2);

  // 未帶分頁參數時維持全量回傳（內部呼叫相容）。
  assert.equal(listProducts(db).length, 120);
  db.close();
});

test('D6: v8 indexes exist and v7 database migrates to current', () => {
  const db = openDb();
  const indexNames = db.prepare(
    "select name from sqlite_master where type = 'index'",
  ).all().map((r) => r.name);
  for (const name of [
    'idx_purchase_items_product_id', 'idx_sale_items_product_id',
    'idx_purchases_supplier_date', 'idx_sales_customer_date', 'idx_products_name',
  ]) {
    assert.ok(indexNames.includes(name), `缺少索引 ${name}`);
  }
  const plan = db.prepare(
    'EXPLAIN QUERY PLAN select * from purchase_items where product_id = ?',
  ).all(1).map((r) => r.detail).join(' ');
  assert.match(plan, /idx_purchase_items_product_id/);

  // 模擬 v7：移除 v8 物件並降版，migrate 應重建並升至 8。
  db.exec(`
    DROP TABLE idempotency_keys;
    DROP INDEX idx_purchase_items_product_id;
    DROP INDEX idx_sale_items_product_id;
    DROP INDEX idx_purchases_supplier_date;
    DROP INDEX idx_sales_customer_date;
    DROP INDEX idx_products_name;
    PRAGMA user_version = 7;
  `);
  downgradeUnitCostColumns(db); // v14 前單位成本為分（*_twd）
  migrate(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 14);
  assert.ok(db.prepare(
    "select name from sqlite_master where type = 'table' and name = 'idempotency_keys'",
  ).get());
  db.close();
});

test('D8-T4: frontend forms send idempotency key and disable submit while sending', () => {
  for (const file of ['public/views/purchases.js', 'public/views/sales.js']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /Idempotency-Key/, file);
    assert.match(source, /crypto\.randomUUID\(\)/, file);
    assert.match(source, /submitBtn\.disabled = true/, file);
    assert.match(source, /if \(submitting\) return;/, file);
  }
});

test('Sprint 4 HTTP: pagination meta, 413, idempotency, large document', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-sprint4-test-'));
  const dbFile = join(tmpDir, 'test.db');
  const { port, close } = await startServer({ dbFile, port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  const { cookie } = await setupAdmin(baseUrl);
  const authFetch = authedFetch(cookie);
  const jsonHeaders = { 'Content-Type': 'application/json' };
  const post = (path, body, headers = {}) => authFetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { ...jsonHeaders, ...headers }, body: JSON.stringify(body),
  });

  try {
    const supplier = await (await post('/api/suppliers', { name: '冪等供應商' })).json();
    const customer = await (await post('/api/customers', { name: '冪等客戶' })).json();
    const setProduct = await (await post('/api/products', {
      name: '搜尋油封', spec: '27*35*5', material: 'NBR',
      product_type: 'part', price_unit: 'pcs',
    })).json();
    const supplierId = supplier.data.id;
    const customerId = customer.data.id;
    const productId = setProduct.data.id;

    await t.test('D6-T2/D6-T3: meta, invalid params, page overflow, picker search', async () => {
      const res = await authFetch(`${baseUrl}/api/products?q=${encodeURIComponent('搜尋油封')}&page=1&page_size=20`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data.length, 1);
      assert.equal(body.data[0].product_type, 'part');
      assert.equal(body.data[0].price_unit, 'pcs');
      assert.deepEqual(body.meta, { total: 1, page: 1, page_size: 20, total_pages: 1 });

      for (const bad of ['page=0', 'page_size=201', 'page=abc', 'page_size=0']) {
        const badRes = await authFetch(`${baseUrl}/api/products?${bad}`);
        assert.equal(badRes.status, 400, bad);
      }
      const overflow = await (await authFetch(`${baseUrl}/api/products?page=999&page_size=50`)).json();
      assert.deepEqual(overflow.data, []);
      assert.equal(overflow.meta.page, 999);
      assert.equal(overflow.meta.total, 1);
    });

    const purchaseBody = {
      supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas',
      tax_rate: 0, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 2500,
      items: [{ product_id: productId, qty: 500, price_unit: 'pcs', unit_price_twd: 35 }],
    };

    await t.test('D8-T3: idempotent purchase replay and conflict', async () => {
      const key = 'test-key-purchase-1';
      const first = await post('/api/purchases', purchaseBody, { 'Idempotency-Key': key });
      assert.equal(first.status, 200);
      const firstBody = await first.json();
      const second = await post('/api/purchases', purchaseBody, { 'Idempotency-Key': key });
      assert.equal(second.status, 200);
      assert.equal(second.headers.get('idempotent-replay'), 'true');
      const secondBody = await second.json();
      assert.equal(secondBody.data.id, firstBody.data.id);

      const list = await (await authFetch(`${baseUrl}/api/purchases?page=1&page_size=50`)).json();
      assert.equal(list.meta.total, 1, '重送只建一筆');

      const conflict = await post('/api/purchases',
        { ...purchaseBody, freight_twd: 9999 }, { 'Idempotency-Key': key });
      assert.equal(conflict.status, 409);
      const listAfter = await (await authFetch(`${baseUrl}/api/purchases?page=1&page_size=50`)).json();
      assert.equal(listAfter.meta.total, 1);
    });

    await t.test('D8-T3: idempotent sale replay', async () => {
      const saleBody = {
        customer_id: customerId, date: '2026-12-04', tax_rate: 0.05,
        items: [{ product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 50 }],
      };
      const key = 'test-key-sale-1';
      const first = await (await post('/api/sales', saleBody, { 'Idempotency-Key': key })).json();
      const secondRes = await post('/api/sales', saleBody, { 'Idempotency-Key': key });
      assert.equal(secondRes.headers.get('idempotent-replay'), 'true');
      const second = await secondRes.json();
      assert.equal(second.data.id, first.data.id);
      const list = await (await authFetch(`${baseUrl}/api/sales?page=1&page_size=50`)).json();
      assert.equal(list.meta.total, 1);
      const product = await (await authFetch(`${baseUrl}/api/products/${productId}`)).json();
      assert.equal(product.data.stock_qty, 380, '庫存只扣一次');
    });

    await t.test('D8-T1: body over 1 MiB returns 413 without writes', async () => {
      const before = await (await authFetch(`${baseUrl}/api/purchases?page=1&page_size=1`)).json();
      const huge = { ...purchaseBody, note: 'x'.repeat(1024 * 1024) };
      const res = await post('/api/purchases', huge);
      assert.equal(res.status, 413);
      const body = await res.json();
      assert.match(body.error, /1 MiB/);
      const after = await (await authFetch(`${baseUrl}/api/purchases?page=1&page_size=1`)).json();
      assert.equal(after.meta.total, before.meta.total, '超限無部分寫入');
      const okRes = await authFetch(`${baseUrl}/api/products?page=1&page_size=1`);
      assert.equal(okRes.status, 200, '超限後伺服器正常');
    });

    await t.test('D8-T2: 500-item purchase within limit succeeds', async () => {
      const items = Array.from({ length: 500 }, () => ({
        product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100,
      }));
      const body = { ...purchaseBody, freight_twd: 0, items };
      assert.ok(Buffer.byteLength(JSON.stringify(body)) < 1024 * 1024);
      const res = await post('/api/purchases', body);
      assert.equal(res.status, 200);
      const created = await res.json();
      const detail = await (await authFetch(`${baseUrl}/api/purchases/${created.data.id}`)).json();
      assert.equal(detail.data.items.length, 500);
      assert.equal(detail.data.header.subtotal_twd, 50000);
    });
  } finally {
    await close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
