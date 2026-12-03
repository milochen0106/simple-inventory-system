import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server.mjs';

test('HTTP API server', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-api-test-'));
  const dbFile = join(tmpDir, 'test.db');
  const { port, close } = await startServer({ dbFile, port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await t.test('GET /api/products returns seeded list', async () => {
      const res = await fetch(`${baseUrl}/api/products`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(Array.isArray(body.data));
      assert.equal(body.data.length, 8);
      assert.ok(body.data.some((p) => p.name === 'UN 27*35*5'));
    });

    await t.test('POST /api/products with invalid body returns 400 and Chinese message', async () => {
      const res = await fetch(`${baseUrl}/api/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '' }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error, /品名/);
    });

    await t.test('unknown route returns 404 JSON, not HTML', async () => {
      const res = await fetch(`${baseUrl}/api/nonexistent`);
      assert.equal(res.status, 404);
      assert.match(res.headers.get('content-type') || '', /application\/json/);
      const body = await res.json();
      assert.ok(body.error);
      assert.ok(!/<html/i.test(body.error));
    });

    await t.test('error responses never leak stack traces', async () => {
      const res = await fetch(`${baseUrl}/api/products/999999`);
      assert.equal(res.status, 404);
      const body = await res.json();
      assert.ok(body.error);
      assert.ok(!/stack/i.test(body.error));
      assert.ok(!/Error at/i.test(body.error));
    });

    await t.test('static file handler serves index.html at /', async () => {
      const res = await fetch(`${baseUrl}/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/html/);
      const text = await res.text();
      assert.match(text, /簡易進銷存/);
    });

    await t.test('static file handler refuses path traversal', async () => {
      const res = await fetch(`${baseUrl}/../../src/db.mjs`);
      assert.equal(res.status, 404);
      const resDb = await fetch(`${baseUrl}/src/db.mjs`);
      assert.equal(resDb.status, 404);
    });

    await t.test('static file handler serves .mjs, /shared/domain.mjs, and /src/errors.mjs with JS MIME type', async () => {
      for (const path of ['/lib/dom.mjs', '/lib/api.mjs', '/shared/domain.mjs', '/src/errors.mjs']) {
        const res = await fetch(`${baseUrl}${path}`);
        assert.equal(res.status, 200, `expected 200 for ${path}`);
        assert.match(res.headers.get('content-type') || '', /application\/javascript/, `expected JS mime for ${path}`);
      }
    });

    await t.test('POST /api/suppliers creates supplier', async () => {
      const res = await fetch(`${baseUrl}/api/suppliers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '測試供應商', payment_type: 'monthly' }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.data.id);
    });

    await t.test('GET /api/suppliers/last-rate returns rate', async () => {
      const res = await fetch(`${baseUrl}/api/suppliers/last-rate?supplier_id=1`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.data === null || (body.data.rate && body.data.date));
    });

    await t.test('GET /api/dashboard returns period-based data', async () => {
      const res = await fetch(`${baseUrl}/api/dashboard`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.data.period);
      assert.ok(body.data.period.start);
      assert.ok(body.data.period.end);
      assert.equal(typeof body.data.margin, 'number');
    });

    await t.test('GET /api/statements/preview requires params', async () => {
      const res = await fetch(`${baseUrl}/api/statements/preview`);
      assert.equal(res.status, 400);
    });

    await t.test('POST /api/statements creates statement and allows status transitions including draft void', async () => {
      const res = await fetch(`${baseUrl}/api/statements`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'customer',
          party_id: 1,
          period_start: '2026-10-26',
          period_end: '2026-11-25',
          label: '測試帳單',
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.data.id);

      const issueRes = await fetch(`${baseUrl}/api/statements/${body.data.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'issued' }),
      });
      assert.equal(issueRes.status, 200);

      const voidRes = await fetch(`${baseUrl}/api/statements/${body.data.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'draft' }),
      });
      assert.equal(voidRes.status, 200);
    });

    await t.test('GET /api/suppliers and /api/products include aggregated totals and recent prices', async () => {
      const supRes = await fetch(`${baseUrl}/api/suppliers`);
      assert.equal(supRes.status, 200);
      const supBody = await supRes.json();
      assert.ok(supBody.data.some((s) => s.doc_count > 0 && s.total_cents > 0));

      const prodRes = await fetch(`${baseUrl}/api/products`);
      assert.equal(prodRes.status, 200);
      const prodBody = await prodRes.json();
      assert.ok(prodBody.data.some((p) => p.recent_purchase_price != null && p.recent_sale_price != null));
    });
  } finally {
    await close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
