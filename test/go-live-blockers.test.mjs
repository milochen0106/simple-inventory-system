// 上線前必修回歸測試（商用審查 F1/F2/M1/F3）。
// F1 重現：庫存 900 備份 → 建退貨 20（庫存 920、沖抵 21000）→ 還原 →
// 退貨與沖抵皆消失、庫存 900；再銷貨 1 個重播後庫存 899（非幽靈 919）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { backupDb, backupTables, resetDb, restoreDb } from '../src/backup.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase, deletePurchase, updatePurchase } from '../src/repo/purchases.mjs';
import { createSale, deleteSale, getSale, updateSale } from '../src/repo/sales.mjs';
import { createReturn } from '../src/repo/returns.mjs';
import { startServer } from '../server.mjs';
import { login, setupAdmin } from './auth-helper.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商', tax_id: '25004046' });
  const customerId = createParty(db, 'customer', { name: '客戶', tax_id: '22099131' });
  const productId = createProduct(db, { name: '油封', spec: '20*30*4' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-08-01', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1000, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  return { db, supplierId, customerId, productId, sale };
}

test('F1 backupTables covers every schema table', () => {
  const db = openDb();
  const schemaTables = db.prepare(
    "select name from sqlite_master where type='table' and name not like 'sqlite_%'",
  ).all().map((r) => r.name).sort();
  assert.deepEqual([...backupTables(db)].sort(), schemaTables);
  for (const name of ['returns', 'return_items', 'idempotency_keys']) {
    assert.ok(backupTables(db).includes(name), `清單應含 ${name}`);
  }
  db.close();
});

test('F1 restore after return created post-backup leaves no ghost stock', () => {
  const { db, customerId, productId, sale } = setup();
  const dir = mkdtempSync(join(tmpdir(), 'f1-restore-'));
  try {
    assert.equal(getProduct(db, productId).stock_qty, 900);
    const file = backupDb(db, dir);
    createReturn(db, {
      type: 'sales_return', party_id: customerId, date: '2026-12-05',
      original_doc_id: sale.id, settlement: 'offset',
      items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 1000 }],
    });
    assert.equal(getProduct(db, productId).stock_qty, 920);
    assert.equal(getSale(db, sale.id).header.paid_amount_twd, 21000);

    restoreDb(db, file, dir);
    assert.equal(db.prepare('select count(*) c from returns').get().c, 0);
    assert.equal(db.prepare('select count(*) c from return_items').get().c, 0);
    assert.equal(db.prepare('select count(*) c from payments').get().c, 0);
    assert.equal(getProduct(db, productId).stock_qty, 900);
    assert.equal(getSale(db, sale.id).header.paid_amount_twd, 0);

    // 觸發重播：銷貨 1 個後庫存應為 899，不是幽靈 919。
    createSale(db, {
      customer_id: customerId, date: '2026-12-06', tax_rate: 0.05,
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
    });
    assert.equal(getProduct(db, productId).stock_qty, 899);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F1 resetDb works when returns exist', () => {
  const { db, customerId, productId, sale } = setup();
  const dir = mkdtempSync(join(tmpdir(), 'f1-reset-'));
  try {
    createReturn(db, {
      type: 'sales_return', party_id: customerId, date: '2026-12-05',
      original_doc_id: sale.id, settlement: 'offset',
      items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 1000 }],
    });
    const result = resetDb(db, dir);
    assert.ok(result.backupPath);
    for (const table of ['returns', 'return_items', 'sales', 'purchases', 'products', 'payments']) {
      assert.equal(db.prepare(`select count(*) c from ${table}`).get().c, 0, `${table} 應清空`);
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F2 issued-invoice sale cannot be edited or deleted, void marking allowed', () => {
  const { db, customerId, productId } = setup();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0.05,
    invoice_no: 'AB12345678', invoice_date: '2026-12-02',
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.equal(getSale(db, sale.id).header.invoice_status, 'issued');
  assert.throws(
    () => updateSale(db, sale.id, { items: [{ product_id: productId, qty: 11, price_unit: 'pcs', unit_price_twd: 1000 }] }),
    /已開立，不可修改/,
  );
  assert.throws(() => updateSale(db, sale.id, { date: '2026-12-03' }), /已開立，不可修改/);
  assert.throws(() => updateSale(db, sale.id, { tax_rate: 0 }), /已開立，不可修改/);
  assert.throws(() => deleteSale(db, sale.id), /已有發票號碼，不可刪除/);
  // 備註與作廢標記仍可操作；L7：作廢後有發票號碼仍不可刪除。
  updateSale(db, sale.id, { note: '會計已開票' });
  updateSale(db, sale.id, { invoice_status: 'void' });
  assert.equal(getSale(db, sale.id).header.invoice_status, 'void');
  assert.throws(() => deleteSale(db, sale.id), /已作廢.*已有發票號碼，不可刪除/);
  db.close();
});

test('F2 purchase with supplier invoice cannot be edited or deleted', () => {
  const { db, supplierId, productId } = setup();
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-02', import_mode: 'local', tax_rate: 0.05,
    supplier_invoice_no: 'CD87654321', supplier_invoice_date: '2026-12-02',
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  assert.throws(
    () => updatePurchase(db, purchase.id, { items: [{ product_id: productId, qty: 11, price_unit: 'pcs', unit_price_twd: 500 }] }),
    /已登錄供應商發票.*不可修改/,
  );
  assert.throws(() => deletePurchase(db, purchase.id), /已登錄供應商發票.*不可刪除/);
  // 備註可改；清空發票號碼後可刪除。
  updatePurchase(db, purchase.id, { note: '已核對' });
  updatePurchase(db, purchase.id, { supplier_invoice_no: null, supplier_invoice_date: null });
  deletePurchase(db, purchase.id);
  db.close();
});

test('F3 file database uses synchronous FULL and busy_timeout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'f3-pragma-'));
  try {
    const db = openDb(join(dir, 'app.db'));
    assert.equal(Number(db.prepare('PRAGMA synchronous').get().synchronous), 2); // FULL=2
    assert.equal(Number(db.prepare('PRAGMA busy_timeout').get().timeout), 5000);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M1 operator cannot delete docs/statements or void statements (403)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm1-roles-'));
  const { port, close } = await startServer({ dbFile: join(dir, 'app.db'), port: 0, openBrowser: false, autoBackup: false });
  try {
    const base = `http://127.0.0.1:${port}`;
    const { cookie: adminCookie } = await setupAdmin(base);
    const call = async (method, path, body, cookie) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    await call('POST', '/api/users', { username: 'operator', password: 'Operator1234', role: 'operator' }, adminCookie);
    const operatorCookie = (await login(base, 'operator', 'Operator1234')).cookie;

    const supplier = (await call('POST', '/api/suppliers', { name: '供應商' }, adminCookie)).body.data.id;
    const customer = (await call('POST', '/api/customers', { name: '客戶' }, adminCookie)).body.data.id;
    const product = (await call('POST', '/api/products', { name: '油封' }, adminCookie)).body.data.id;
    const purchase = (await call('POST', '/api/purchases', {
      supplier_id: supplier, date: '2026-12-01', import_mode: 'overseas',
      items: [{ product_id: product, qty: 100, unit_price_twd: 500 }],
    }, adminCookie)).body.data;
    const sale = (await call('POST', '/api/sales', {
      customer_id: customer, date: '2026-12-01', tax_rate: 0.05,
      items: [{ product_id: product, qty: 10, unit_price_twd: 1000 }],
    }, adminCookie)).body.data;
    const statement = (await call('POST', '/api/statements', {
      type: 'customer', party_id: customer, period_start: '2026-11-26', period_end: '2026-12-25',
    }, adminCookie)).body.data;

    assert.equal((await call('DELETE', `/api/sales/${sale.id}`, undefined, operatorCookie)).status, 403);
    assert.equal((await call('DELETE', `/api/purchases/${purchase.id}`, undefined, operatorCookie)).status, 403);
    assert.equal((await call('DELETE', `/api/statements/${statement.id}`, undefined, operatorCookie)).status, 403);
    assert.equal((await call('POST', `/api/statements/${statement.id}/status`, { status: 'issued' }, operatorCookie)).status, 200);
    assert.equal((await call('POST', `/api/statements/${statement.id}/status`, { status: 'void' }, operatorCookie)).status, 403);
    // admin 仍可作廢與刪除。
    assert.equal((await call('POST', `/api/statements/${statement.id}/status`, { status: 'void' }, adminCookie)).status, 200);
    assert.equal((await call('DELETE', `/api/statements/${statement.id}`, undefined, adminCookie)).status, 200);
    assert.equal((await call('DELETE', `/api/sales/${sale.id}`, undefined, adminCookie)).status, 200);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});
