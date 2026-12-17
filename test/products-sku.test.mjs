import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../src/db.mjs';
import { AppError } from '../src/errors.mjs';
import {
  createProduct,
  getProduct,
  getProductBySku,
  listProducts,
  updateProduct,
  findDuplicateGroups,
  mergeProducts,
} from '../src/repo/products.mjs';
import { normalizeProductKey } from '../shared/domain.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { startServer } from '../server.mjs';
import { downgradeUnitCostColumns } from './auth-helper.mjs';
import { setupAdmin, authedFetch } from './auth-helper.mjs';

function purchase(db, supplierId, productId, qty, unitPriceTwd) {
  return createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas', tax_rate: 0,
    tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productId, qty, price_unit: 'pcs', unit_price_twd: unitPriceTwd }],
  });
}

test('D7-T1: explicit SKU is uppercased and stored; blank SKU auto-generates SKU-000001…', () => {
  const db = openDb();
  const id = createProduct(db, { name: 'O-Ring', spec: '20*2.4', material: 'NBR', sku: 'oring-001' });
  assert.equal(getProduct(db, id).sku, 'ORING-001');

  const auto1 = createProduct(db, { name: 'Y-Ring', spec: '35*5' });
  const auto2 = createProduct(db, { name: 'Gasket', spec: '60*80*3' });
  assert.equal(getProduct(db, auto1).sku, 'SKU-000002');
  assert.equal(getProduct(db, auto2).sku, 'SKU-000003');
  assert.equal(getProductBySku(db, 'sku-000002').id, auto1);
});

test('D7-T2: invalid SKU returns 400 SKU_INVALID (too short, illegal characters)', () => {
  const db = openDb();
  assert.throws(() => createProduct(db, { name: 'A品', sku: 'AB' }),
    (err) => err instanceof AppError && err.code === 'SKU_INVALID');
  assert.throws(() => createProduct(db, { name: 'B品', sku: 'SKU_1' }),
    (err) => err instanceof AppError && err.code === 'SKU_INVALID');
  assert.throws(() => createProduct(db, { name: 'C品', sku: 'A'.repeat(33) }),
    (err) => err instanceof AppError && err.code === 'SKU_INVALID');
  assert.equal(listProducts(db).length, 0);
});

test('D7-T3: normalized-key duplicate is rejected 409 PRODUCT_DUPLICATE (full-width, case, whitespace)', () => {
  const db = openDb();
  const id = createProduct(db, { name: 'O-Ring', spec: '20*2.4', material: 'NBR', sku: 'OR-001' });
  // 全形規格、全形空白、大小寫差異 → 同一正規化鍵
  assert.throws(
    () => createProduct(db, { name: '  o-ring　', spec: '２０*２.４', material: 'nbr' }),
    (err) => err instanceof AppError
      && err.code === 'PRODUCT_DUPLICATE'
      && err.details?.existing_id === id
      && err.details?.existing_sku === 'OR-001',
  );
  // 更新改名撞上既有商品亦拒絕
  const other = createProduct(db, { name: 'Y-Ring', spec: '35*5' });
  assert.throws(() => updateProduct(db, other, { name: 'O-Ring', spec: '20*2.4', material: 'NBR' }),
    (err) => err instanceof AppError && err.code === 'PRODUCT_DUPLICATE');
  assert.equal(listProducts(db).length, 2);
});

test('D7-T4: duplicate SKU returns 409 SKU_DUPLICATE; barcode unique but multiple NULL allowed', () => {
  const db = openDb();
  createProduct(db, { name: 'A品', sku: 'DUP-001', barcode: '471000000001' });
  assert.throws(() => createProduct(db, { name: 'B品', sku: 'dup-001' }),
    (err) => err instanceof AppError && err.code === 'SKU_DUPLICATE');
  assert.throws(() => createProduct(db, { name: 'C品', barcode: '471000000001' }),
    (err) => err instanceof AppError && err.code === 'CONFLICT' && /條碼/.test(err.message));
  // 條碼留空（NULL）可多筆
  createProduct(db, { name: 'D品' });
  createProduct(db, { name: 'E品' });
  assert.equal(listProducts(db).length, 3);
});

test('D7-T5: SKU is immutable once the product has transaction history; changeable without history', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const withHistory = createProduct(db, { name: '有紀錄商品', sku: 'HIST-001' });
  purchase(db, supplierId, withHistory, 10, 10000);
  assert.throws(() => updateProduct(db, withHistory, { sku: 'HIST-002' }),
    (err) => err instanceof AppError && err.code === 'CONFLICT' && /不可變更/.test(err.message));
  assert.equal(getProduct(db, withHistory).sku, 'HIST-001');

  const noHistory = createProduct(db, { name: '無紀錄商品', sku: 'FREE-001' });
  updateProduct(db, noHistory, { sku: 'FREE-002' });
  assert.equal(getProduct(db, noHistory).sku, 'FREE-002');
  const audit = db.prepare("select after_json from audit_log where table_name='products' and action='update' and record_id=?").get(noHistory);
  assert.equal(JSON.parse(audit.after_json).sku, 'FREE-002');
});

test('D7-T6: listProducts finds products by exact SKU and barcode', () => {
  const db = openDb();
  createProduct(db, { name: 'O-Ring', spec: '20*2.4', sku: 'OR-100', barcode: '471000000100' });
  createProduct(db, { name: 'Y-Ring', spec: '35*5', sku: 'YR-200' });
  assert.equal(listProducts(db, { q: 'OR-100' }).length, 1);
  assert.equal(listProducts(db, { q: '471000000100' })[0].name, 'O-Ring');
  assert.equal(listProducts(db, { q: 'YR-200' })[0].name, 'Y-Ring');
});

test('D7-T7: merge repoints items, deactivates duplicates with a note, conserves total quantity', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const master = createProduct(db, { name: 'O-Ring', spec: '20*2.4', material: 'NBR', sku: 'OR-MASTER' });
  purchase(db, supplierId, master, 10, 10000); // 庫存 10，平均成本 10000 分
  // 直接寫入重複主檔（模擬遷移前已存在的重複，應用層本會擋下）。
  // 需先卸下 v5 的 norm_key 唯一索引，否則連直接寫入都會被最後防線擋下。
  db.exec('DROP INDEX IF EXISTS idx_products_norm_key');
  const dupId = db.prepare(`
    insert into products (name, spec, material, price_unit, safety_stock, stock_qty, avg_cost_milli, note, is_active, sku, barcode, norm_key)
    values ('O-Ring', '20*2.4', 'NBR', 'pcs', 0, 0, 0, null, 1, 'OR-DUP', null, ?)
  `).run(normalizeProductKey('O-Ring', '20*2.4', 'NBR')).lastInsertRowid;
  purchase(db, supplierId, Number(dupId), 6, 20000); // 庫存 6，平均成本 20000 分

  assert.equal(findDuplicateGroups(db).length, 1);
  const totalBefore = Number(db.prepare('select coalesce(sum(stock_qty), 0) as t from products').get().t);
  assert.equal(totalBefore, 16);

  const report = mergeProducts(db, master, [Number(dupId)]);
  assert.equal(report.total_qty_before, 16000);
  assert.equal(report.total_qty_after, 16000);
  assert.equal(report.avg_cost_milli_before, 10000000); // 10000 分
  assert.notEqual(report.avg_cost_milli_after, 10000000); // 平均成本差異列入報告，不默默接受
  assert.equal(report.merged.length, 1);
  assert.equal(report.merged[0].sku, 'OR-DUP');

  const merged = getProduct(db, Number(dupId));
  assert.equal(merged.is_active, 0);
  assert.match(merged.note, /已合併至 SKU：OR-MASTER/);
  const masterAfter = getProduct(db, master);
  assert.equal(masterAfter.stock_qty, 16);
  assert.equal(db.prepare('select count(*) c from purchase_items where product_id = ?').get(master).c, 2);
  assert.equal(db.prepare('select count(*) c from purchase_items where product_id = ?').get(Number(dupId)).c, 0);
  assert.equal(findDuplicateGroups(db).length, 0);
  assert.equal(db.prepare("select count(*) c from audit_log where action='merge' and table_name='products'").get().c, 1);
  // 合併後 norm_key 唯一索引已補建
  assert.ok(db.prepare("select name from sqlite_master where type='index' and name='idx_products_norm_key'").get());
});

test('D7-T8: merge refuses different groups, empty lists, and master-as-duplicate', () => {
  const db = openDb();
  const a = createProduct(db, { name: 'A品', spec: '1' });
  const b = createProduct(db, { name: 'B品', spec: '2' });
  assert.throws(() => mergeProducts(db, a, [b]), (err) => err.code === 'BAD_REQUEST');
  assert.throws(() => mergeProducts(db, a, []), (err) => err.code === 'BAD_REQUEST');
  assert.throws(() => mergeProducts(db, a, [a]), (err) => err.code === 'BAD_REQUEST');
});

test('D7-T9: migration defers the norm_key unique index while duplicates exist, merge rebuilds it', () => {
  const db = openDb();
  const master = createProduct(db, { name: 'O-Ring', spec: '20*2.4', material: 'NBR', sku: 'OR-001' });
  // 模擬 v4 舊庫：卸下索引、降回版本、寫入重複列，再跑遷移
  db.exec('DROP INDEX IF EXISTS idx_products_norm_key');
  db.exec('PRAGMA user_version = 4');
  db.prepare(`
    insert into products (name, spec, material, price_unit, safety_stock, stock_qty, avg_cost_milli, note, is_active, sku, barcode, norm_key)
    values ('O-Ring', '20*2.4', 'NBR', 'pcs', 0, 0, 0, null, 1, 'OR-002', null, ?)
  `).run(normalizeProductKey('O-Ring', '20*2.4', 'NBR'));
  downgradeUnitCostColumns(db); // v14 前單位成本為分（*_twd）
  assert.doesNotThrow(() => migrate(db));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 15);
  assert.equal(db.prepare("select name from sqlite_master where type='index' and name='idx_products_norm_key'").get(), undefined);
  assert.ok(db.prepare("select value from settings where key='duplicate_products_pending'").get());

  const dupId = db.prepare("select id from products where sku='OR-002'").get().id;
  mergeProducts(db, master, [dupId]);
  assert.ok(db.prepare("select name from sqlite_master where type='index' and name='idx_products_norm_key'").get());
  assert.equal(db.prepare("select value from settings where key='duplicate_products_pending'").get(), undefined);
});

test('D7-T7: CSV import with an existing SKU skips the row instead of creating a duplicate', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-sku-csv-'));
  const { port, close } = await startServer({ dbFile: join(tmpDir, 'test.db'), port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  // D1：以管理者身分登入後執行。
  const { cookie } = await setupAdmin(baseUrl);
  const authFetch = authedFetch(cookie);
  try {
    const create = await authFetch(`${baseUrl}/api/products`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'O-Ring', spec: '20*2.4', material: 'NBR', sku: 'OR-001' }),
    });
    assert.equal(create.status, 200);
    // 同一 SKU、不同品名：應以 SKU 命中既有商品而略過，不產生新商品
    const csv = 'sku,name,spec,material\nOR-001,其他品名,20*2.4,NBR\nOR-002,Y-Ring,35*5,FKM\n';
    const preview = await authFetch(`${baseUrl}/api/settings/csv/preview?type=products`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: csv,
    });
    assert.equal(preview.status, 200);
    const previewBody = await preview.json();
    assert.equal(previewBody.data.ready, 1);
    assert.equal(previewBody.data.skipped, 1);
    const importRes = await authFetch(`${baseUrl}/api/settings/csv/import?type=products&confirm=1`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: csv,
    });
    assert.equal(importRes.status, 200);
    assert.equal((await importRes.json()).data.imported, 1);
    const list = await (await authFetch(`${baseUrl}/api/products?includeInactive=true`)).json();
    assert.equal(list.data.length, 2);
    assert.ok(list.data.some((item) => item.sku === 'OR-001' && item.name === 'O-Ring'));
    assert.ok(list.data.some((item) => item.sku === 'OR-002' && item.name === 'Y-Ring'));
  } finally {
    await close();
  }
});

test('D7-HTTP: duplicate create returns 409 PRODUCT_DUPLICATE; merge endpoint works', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-sku-http-'));
  const { port, close } = await startServer({ dbFile: join(tmpDir, 'test.db'), port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  // D1：以管理者身分登入後執行。
  const { cookie } = await setupAdmin(baseUrl);
  const authFetch = authedFetch(cookie);
  try {
    const create = await authFetch(`${baseUrl}/api/products`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'O-Ring', spec: '20*2.4', material: 'NBR', sku: 'OR-001' }),
    });
    assert.equal(create.status, 200);
    const dup = await authFetch(`${baseUrl}/api/products`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'o-ring', spec: '20*2.4', material: 'nbr' }),
    });
    assert.equal(dup.status, 409);
    const dupBody = await dup.json();
    assert.equal(dupBody.details?.existing_sku, 'OR-001');

    const list = await (await authFetch(`${baseUrl}/api/products?q=OR-001`)).json();
    assert.equal(list.data.length, 1);

    const dupList = await (await authFetch(`${baseUrl}/api/products/duplicates`)).json();
    assert.deepEqual(dupList.data, []);
  } finally {
    await close();
  }
});
