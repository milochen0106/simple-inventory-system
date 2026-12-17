import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server.mjs';
import { setupAdmin, authedFetch } from './auth-helper.mjs';

test('HTTP API server', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-api-test-'));
  const dbFile = join(tmpDir, 'test.db');
  const { port, close } = await startServer({ dbFile, port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  // D1：既有 HTTP 測試以管理者身分登入後執行。
  const { cookie } = await setupAdmin(baseUrl);
  const authFetch = authedFetch(cookie);

  try {
    await t.test('GET /api/products returns empty list on fresh start (no auto-seed, D2)', async () => {
      const res = await authFetch(`${baseUrl}/api/products`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(Array.isArray(body.data));
      assert.equal(body.data.length, 0);
      const dash = await (await authFetch(`${baseUrl}/api/dashboard`)).json();
      assert.equal(dash.data.demo_seed_warning.present, false);
    });

    await t.test('POST /api/products with invalid body returns 400 and Chinese message', async () => {
      const res = await authFetch(`${baseUrl}/api/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '' }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error, /品名/);
    });

    await t.test('unknown route returns 404 JSON, not HTML', async () => {
      const res = await authFetch(`${baseUrl}/api/nonexistent`);
      assert.equal(res.status, 404);
      assert.match(res.headers.get('content-type') || '', /application\/json/);
      const body = await res.json();
      assert.ok(body.error);
      assert.ok(!/<html/i.test(body.error));
    });

    await t.test('error responses never leak stack traces', async () => {
      const res = await authFetch(`${baseUrl}/api/products/999999`);
      assert.equal(res.status, 404);
      const body = await res.json();
      assert.ok(body.error);
      assert.ok(!/stack/i.test(body.error));
      assert.ok(!/Error at/i.test(body.error));
    });

    await t.test('requests from other websites cannot read or change local data', async () => {
      const res = await authFetch(`${baseUrl}/api/products`, {
        headers: { Origin: 'https://attacker.example' },
      });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('access-control-allow-origin'), null);

      const createRes = await authFetch(`${baseUrl}/api/products`, {
        method: 'POST',
        headers: {
          Origin: 'https://attacker.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: '不應建立的商品' }),
      });
      assert.equal(createRes.status, 403);

      const sameOriginRes = await authFetch(`${baseUrl}/api/products`, {
        headers: { Origin: baseUrl },
      });
      assert.equal(sameOriginRes.status, 200);
    });

    await t.test('CSV import accepts plain text, BOM, quoted commas, and multiline cells', async () => {
      const csv = '\uFEFFname,spec,note\r\n"測試,商品",R1,"第一行\n第二行"\r\n';
      const preview = await authFetch(`${baseUrl}/api/settings/csv/preview?type=products`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: csv,
      });
      assert.equal(preview.status, 200);
      assert.equal((await preview.json()).data.ready, 1);
      const res = await authFetch(`${baseUrl}/api/settings/csv/import?type=products&confirm=1`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: csv,
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).data.imported, 1);

      const list = await (await authFetch(`${baseUrl}/api/products?q=${encodeURIComponent('測試,商品')}`)).json();
      const product = list.data.find((item) => item.name === '測試,商品');
      assert.ok(product);
      const details = await (await authFetch(`${baseUrl}/api/products/${product.id}`)).json();
      assert.equal(details.data.note, '第一行\n第二行');
    });

    await t.test('CSV transaction preview requires complete item-level format', async () => {
      const res = await authFetch(`${baseUrl}/api/settings/csv/preview?type=sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: 'date,customer_name\n2026-12-01,客戶',
      });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /缺少必要欄位/);
    });

    await t.test('purchase CSV groups item rows and skips an already-imported source document', async () => {
      const productRes = await authFetch(`${baseUrl}/api/products`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'O-Ring', spec: '20*2.4', material: 'NBR' }),
      });
      assert.equal(productRes.status, 200);
      const supplierRes = await authFetch(`${baseUrl}/api/suppliers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'CSV 測試供應商' }),
      });
      assert.equal(supplierRes.status, 200);
      const source = `CSV-P-${Date.now()}`;
      const csv = `doc_no,date,supplier_name,import_mode,tax_rate,tax_in_cost,customs_duty_twd,freight_twd,paid,note,product_name,product_spec,product_material,qty,price_unit,unit_price_twd,item_note\n${source},2026-12-06,CSV 測試供應商,overseas,0,0,0,0,0,,O-Ring,20*2.4,NBR,1,pcs,100,`;
      const previewRes = await authFetch(`${baseUrl}/api/settings/csv/preview?type=purchases`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: csv });
      assert.equal(previewRes.status, 200);
      assert.equal((await previewRes.json()).data.ready, 1);
      const importRes = await authFetch(`${baseUrl}/api/settings/csv/import?type=purchases&confirm=1`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: csv });
      assert.equal(importRes.status, 200);
      assert.equal((await importRes.json()).data.imported, 1);
      const duplicate = await authFetch(`${baseUrl}/api/settings/csv/preview?type=purchases`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: csv });
      assert.equal((await duplicate.json()).data.skipped, 1);
    });

    await t.test('CSV import rejects oversized files with a clear message', async () => {
      const res = await authFetch(`${baseUrl}/api/settings/csv/import?type=products&confirm=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: 'x'.repeat(5 * 1024 * 1024 + 1),
      });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /不可超過 5 MB/);
    });

    await t.test('static file handler serves index.html at /', async () => {
      const res = await authFetch(`${baseUrl}/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/html/);
      const text = await res.text();
      assert.match(text, /簡易進銷存/);
    });

    await t.test('static file handler refuses path traversal', async () => {
      const res = await authFetch(`${baseUrl}/../../src/db.mjs`);
      assert.equal(res.status, 404);
      const resDb = await authFetch(`${baseUrl}/src/db.mjs`);
      assert.equal(resDb.status, 404);
    });

    await t.test('static file handler serves .mjs, /shared/domain.mjs, and /src/errors.mjs with JS MIME type', async () => {
      for (const path of ['/lib/dom.mjs', '/lib/api.mjs', '/shared/domain.mjs', '/src/errors.mjs']) {
        const res = await authFetch(`${baseUrl}${path}`);
        assert.equal(res.status, 200, `expected 200 for ${path}`);
        assert.match(res.headers.get('content-type') || '', /application\/javascript/, `expected JS mime for ${path}`);
      }
    });

    await t.test('POST /api/suppliers creates supplier', async () => {
      const res = await authFetch(`${baseUrl}/api/suppliers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '測試供應商', payment_type: 'monthly' }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.data.id);
    });

    await t.test('GET /api/suppliers/last-rate is removed (404, Sprint 3 全台幣化)', async () => {
      const res = await authFetch(`${baseUrl}/api/suppliers/last-rate?supplier_id=1`);
      assert.equal(res.status, 404);
      const body = await res.json();
      assert.ok(body.error);
    });

    await t.test('GET /api/dashboard returns period-based data', async () => {
      const res = await authFetch(`${baseUrl}/api/dashboard`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.data.period);
      assert.ok(body.data.period.start);
      assert.ok(body.data.period.end);
      assert.equal(typeof body.data.margin, 'number');
    });

    await t.test('GET /api/statements/preview requires params', async () => {
      const res = await authFetch(`${baseUrl}/api/statements/preview`);
      assert.equal(res.status, 400);
    });

    await t.test('POST /api/statements creates statement and allows status transitions including void', async () => {
      const customerRes = await authFetch(`${baseUrl}/api/customers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'API 測試客戶' }),
      });
      assert.equal(customerRes.status, 200);
      const customerId = (await customerRes.json()).data.id;
      const res = await authFetch(`${baseUrl}/api/statements`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'customer',
          party_id: customerId,
          period_start: '2026-10-26',
          period_end: '2026-11-25',
          label: '測試帳單',
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.data.id);

      const issueRes = await authFetch(`${baseUrl}/api/statements/${body.data.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'issued' }),
      });
      assert.equal(issueRes.status, 200);

      const voidRes = await authFetch(`${baseUrl}/api/statements/${body.data.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'void' }),
      });
      assert.equal(voidRes.status, 200);
    });

    await t.test('GET /api/suppliers and /api/products include aggregated totals and recent prices', async () => {
      const prodList = await (await authFetch(`${baseUrl}/api/products?q=${encodeURIComponent('O-Ring')}`)).json();
      const oRing = prodList.data.find((item) => item.name === 'O-Ring');
      assert.ok(oRing);
      const saleCustomer = await authFetch(`${baseUrl}/api/customers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'API 銷貨測試客戶' }),
      });
      assert.equal(saleCustomer.status, 200);
      const saleRes = await authFetch(`${baseUrl}/api/sales`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_id: (await saleCustomer.json()).data.id, date: '2026-12-06', tax_rate: 0,
          items: [{ product_id: oRing.id, qty: 1, price_unit: 'pcs', unit_price_twd: 20000 }],
        }),
      });
      assert.equal(saleRes.status, 200);
      const supRes = await authFetch(`${baseUrl}/api/suppliers`);
      assert.equal(supRes.status, 200);
      const supBody = await supRes.json();
      assert.ok(supBody.data.some((s) => s.doc_count > 0 && s.total_cents > 0));

      const prodRes = await authFetch(`${baseUrl}/api/products`);
      assert.equal(prodRes.status, 200);
      const prodBody = await prodRes.json();
      assert.ok(prodBody.data.some((p) => p.recent_purchase_price != null && p.recent_sale_price != null));
    });

    await t.test('supplier/customer API supports mobile, fax, address', async () => {
      const createRes = await authFetch(`${baseUrl}/api/suppliers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'API供應商',
          contact: '聯絡人',
          phone: '02-11110000',
          mobile: '0912-000-001',
          fax: '02-22220000',
          address: '台北市信義區測試路1號',
          payment_type: 'monthly',
        }),
      });
      assert.equal(createRes.status, 200);
      const created = await createRes.json();
      const id = created.data.id;
      assert.ok(id);

      const getRes = await authFetch(`${baseUrl}/api/suppliers/${id}`);
      assert.equal(getRes.status, 200);
      const got = await getRes.json();
      assert.equal(got.data.mobile, '0912-000-001');
      assert.equal(got.data.fax, '02-22220000');
      assert.equal(got.data.address, '台北市信義區測試路1號');
      assert.equal(got.data.phone, '02-11110000');

      const listRes = await authFetch(`${baseUrl}/api/suppliers?q=0912-000-001`);
      assert.equal(listRes.status, 200);
      const listed = await listRes.json();
      assert.ok(listed.data.some((s) => s.id === id && s.mobile === '0912-000-001' && s.address === '台北市信義區測試路1號'));

      const putRes = await authFetch(`${baseUrl}/api/suppliers/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: '0933-444-555', fax: null, address: '新地址' }),
      });
      assert.equal(putRes.status, 200);
      const afterPut = await (await authFetch(`${baseUrl}/api/suppliers/${id}`)).json();
      assert.equal(afterPut.data.mobile, '0933-444-555');
      assert.equal(afterPut.data.fax, null);
      assert.equal(afterPut.data.address, '新地址');
      assert.equal(afterPut.data.phone, '02-11110000');

      const cRes = await authFetch(`${baseUrl}/api/customers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'API客戶',
          phone: '03-1234567',
          mobile: '0955-666-777',
          fax: '03-7654321',
          address: '桃園市中壢區範例街9號',
        }),
      });
      assert.equal(cRes.status, 200);
      const cid = (await cRes.json()).data.id;
      const cGot = await (await authFetch(`${baseUrl}/api/customers/${cid}`)).json();
      assert.equal(cGot.data.mobile, '0955-666-777');
      assert.equal(cGot.data.fax, '03-7654321');
      assert.equal(cGot.data.address, '桃園市中壢區範例街9號');
    });

    await t.test('list routes support exact date, paid status, and sort query params', async () => {
      // Create isolated supplier/product/purchases and sales via API
      const sup = await (await authFetch(`${baseUrl}/api/suppliers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '篩選供應商', payment_type: 'monthly' }),
      })).json();
      const supId = sup.data.id;
      const prod = await (await authFetch(`${baseUrl}/api/products`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '篩選商品', spec: 'F', material: 'PU', price_unit: 'pcs', safety_stock: 0 }),
      })).json();
      const pid = prod.data.id;
      const mkPurchase = async (date, unit) => authFetch(`${baseUrl}/api/purchases`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ supplier_id: supId, date, import_mode: 'overseas', tax_rate: 0, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0, note: '', anomaly_note: '測試補登舊單（Sprint 9 異常確認）', items: [{ product_id: pid, qty: 1, price_unit: 'pcs', unit_price_twd: unit }] }),
      });
      await mkPurchase('2026-11-01', 100);
      await mkPurchase('2026-11-02', 300);
      await mkPurchase('2026-11-03', 200);

      const byDate = await (await authFetch(`${baseUrl}/api/purchases?supplier_id=${supId}&date=2026-11-02`)).json();
      assert.deepEqual(byDate.data.map((r) => r.date), ['2026-11-02']);

      const asc = await (await authFetch(`${baseUrl}/api/purchases?supplier_id=${supId}&sort=total_cost_twd&dir=asc`)).json();
      assert.deepEqual(asc.data.map((r) => r.total_cost_twd), [100, 200, 300]);

      const cust = await (await authFetch(`${baseUrl}/api/customers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '篩選客戶' }),
      })).json();
      const cid = cust.data.id;
      const mkSale = async (date, unit) => authFetch(`${baseUrl}/api/sales`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_id: cid, date, tax_rate: 0, note: '', anomaly_note: '測試補登舊單（Sprint 9 異常確認）', items: [{ product_id: pid, qty: 1, price_unit: 'pcs', unit_price_twd: unit }] }),
      });
      await mkSale('2026-11-01', 100);
      await mkSale('2026-11-02', 300);

      const saleOn = await (await authFetch(`${baseUrl}/api/sales?customer_id=${cid}&on=2026-11-01`)).json();
      assert.deepEqual(saleOn.data.map((r) => r.date), ['2026-11-01']);
      const saleDesc = await (await authFetch(`${baseUrl}/api/sales?customer_id=${cid}&sort=total_twd&dir=desc`)).json();
      assert.deepEqual(saleDesc.data.map((r) => r.total_twd), [300, 100]);

      // paid/status pass-through (purchases/sales)
      const purchaseUnpaid = await (await authFetch(`${baseUrl}/api/purchases?supplier_id=${supId}&paid=0`)).json();
      assert.equal(purchaseUnpaid.data.length, 3);
      const purchasePaidStatus = await (await authFetch(`${baseUrl}/api/purchases?supplier_id=${supId}&status=paid`)).json();
      assert.equal(purchasePaidStatus.data.length, 0);
      const saleUnpaidStatus = await (await authFetch(`${baseUrl}/api/sales?customer_id=${cid}&status=unpaid`)).json();
      assert.equal(saleUnpaidStatus.data.length, 2);
      const salePaid = await (await authFetch(`${baseUrl}/api/sales?customer_id=${cid}&paid=1`)).json();
      assert.equal(salePaid.data.length, 0);
    });
  } finally {
    await close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
