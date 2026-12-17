import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { backupDb, resolveBackupDir, restoreDb } from '../src/backup.mjs';
import { clearSeedData, detectSeedData, seedDemo } from '../src/seed.mjs';
import { normalizeProductKey } from '../shared/domain.mjs';
import { createProduct, findDuplicateGroups, getProduct, mergeProducts } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { createSale } from '../src/repo/sales.mjs';
import { createStatement, setStatementStatus } from '../src/repo/statements.mjs';
import { createInventoryAdjustment } from '../src/repo/inventory-adjustments.mjs';
import { startServer } from '../server.mjs';
import { setupAdmin } from './auth-helper.mjs';
import { downgradeUnitCostColumns } from './auth-helper.mjs';

function tmpDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('INT-1: fresh deploy — empty start, real product with SKU, purchase, sale, issued statement', async () => {
  const dir = tmpDir('inv-int1-');
  const { port, close } = await startServer({ dbFile: join(dir, 'test.db'), port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  // D1：以管理者身分登入後執行。
  const { cookie } = await setupAdmin(baseUrl);
  const post = (path, body) => fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
  });
  const get = (path) => fetch(`${baseUrl}${path}`, { headers: { Cookie: cookie } }).then((r) => r.json());
  try {
    // 全程無示範資料
    const empty = await get('/api/products');
    assert.equal(empty.data.length, 0);
    assert.equal((await get('/api/dashboard')).data.demo_seed_warning.present, false);

    const supplierId = (await (await post('/api/suppliers', { name: '真實供應商', payment_type: 'monthly' })).json()).data.id;
    const customerId = (await (await post('/api/customers', { name: '真實客戶' })).json()).data.id;
    const productRes = await post('/api/products', { name: 'UN', spec: '27*35*5', material: 'PU', sku: 'UN-27355' });
    assert.equal(productRes.status, 200);
    const productId = (await productRes.json()).data.id;
    const product = await get(`/api/products/${productId}`);
    assert.equal(product.data.sku, 'UN-27355');

    // SKU 唯一：重複 SKU 拒絕
    const dupSku = await post('/api/products', { name: '其他商品', sku: 'UN-27355' });
    assert.equal(dupSku.status, 409);

    const purchaseRes = await post('/api/purchases', {
      supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas', source_currency: 'CNY', source_amount: '8000.00', source_exchange_rate: '4.35', tax_rate: 0,
      tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
      items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 34800 }],
    });
    assert.equal(purchaseRes.status, 200);
    const saleRes = await post('/api/sales', {
      customer_id: customerId, date: '2026-12-05', tax_rate: 0,
      items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 70000 }],
    });
    assert.equal(saleRes.status, 200);

    const statementId = (await (await post('/api/statements', {
      type: 'customer', party_id: customerId,
      period_start: '2026-11-26', period_end: '2026-12-25', label: '2026-12 月結',
    })).json()).data.id;
    const issueRes = await post(`/api/statements/${statementId}/status`, { status: 'issued' });
    assert.equal(issueRes.status, 200);
    const statement = await get(`/api/statements/${statementId}`);
    assert.equal(statement.data.header.status, 'issued');

    // 結束時仍無示範資料；庫存 100 - 20 = 80
    assert.equal((await get('/api/dashboard')).data.demo_seed_warning.present, false);
    assert.equal((await get(`/api/products/${productId}`)).data.stock_qty, 80);
  } finally {
    await close();
  }
});

test('INT-2: after INT-1 — adjustment in the issued period and duplicate product are both rejected 409', async () => {
  const dir = tmpDir('inv-int2-');
  const { port, close } = await startServer({ dbFile: join(dir, 'test.db'), port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  // D1：以管理者身分登入後執行。
  const { cookie } = await setupAdmin(baseUrl);
  const post = (path, body) => fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
  });
  const get = (path) => fetch(`${baseUrl}${path}`, { headers: { Cookie: cookie } }).then((r) => r.json());
  try {
    const supplierId = (await (await post('/api/suppliers', { name: '真實供應商', payment_type: 'monthly' })).json()).data.id;
    const customerId = (await (await post('/api/customers', { name: '真實客戶' })).json()).data.id;
    const productId = (await (await post('/api/products', { name: 'UN', spec: '27*35*5', material: 'PU', sku: 'UN-27355' })).json()).data.id;
    await post('/api/purchases', {
      supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas', source_currency: 'CNY', source_amount: '8000.00', source_exchange_rate: '4.35', tax_rate: 0,
      tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
      items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 34800 }],
    });
    await post('/api/sales', {
      customer_id: customerId, date: '2026-12-05', tax_rate: 0,
      items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 70000 }],
    });
    const statementId = (await (await post('/api/statements', {
      type: 'customer', party_id: customerId,
      period_start: '2026-11-26', period_end: '2026-12-25', label: '2026-12 月結',
    })).json()).data.id;
    await post(`/api/statements/${statementId}/status`, { status: 'issued' });

    const stockBefore = (await get(`/api/products/${productId}`)).data.stock_qty;
    const countBefore = (await get('/api/products')).data.length;

    // 已開立期間新增調整單 → 409 PERIOD_LOCKED
    const adjRes = await post('/api/inventory-adjustments', {
      product_id: productId, date: '2026-12-10', qty_delta: 5, unit_cost_milli: 10000000, reason: 'count',
    });
    assert.equal(adjRes.status, 409);
    assert.equal((await adjRes.json()).details?.statement_status, 'issued');

    // 相同正規化鍵新增商品（大小寫／空白差異）→ 409 PRODUCT_DUPLICATE
    const dupRes = await post('/api/products', { name: ' un ', spec: '27*35*5', material: 'pu' });
    assert.equal(dupRes.status, 409);
    assert.equal((await dupRes.json()).details?.existing_sku, 'UN-27355');

    // 庫存與主檔未變動
    assert.equal((await get(`/api/products/${productId}`)).data.stock_qty, stockBefore);
    assert.equal((await get('/api/products')).data.length, countBefore);
  } finally {
    await close();
  }
});

test('INT-3: legacy upgrade — demo data + duplicate master in a v4 DB, migrate, warn, clear, merge', () => {
  const dir = tmpDir('inv-int3-');
  const dbFile = join(dir, 'legacy.db');
  const backupDir = join(dir, 'backups');

  // ── 模擬舊資料庫（v4）：示範資料＋一筆真實商品及其重複主檔 ──
  const legacy = openDb(dbFile);
  seedDemo(legacy);
  const realProduct = createProduct(legacy, { name: 'UN', spec: '27*35*5', material: 'PU', sku: 'UN-27355' });
  const realSupplier = createParty(legacy, 'supplier', { name: '真實供應商' });
  createPurchase(legacy, {
    supplier_id: realSupplier, date: '2026-12-03', tax_rate: 0,
    tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: realProduct, qty: 50, price_unit: 'pcs', unit_price_twd: 8000 }],
  });
  legacy.exec('DROP INDEX IF EXISTS idx_products_norm_key');
  const dupId = legacy.prepare(`
    insert into products (name, spec, material, price_unit, safety_stock, stock_qty, avg_cost_milli, note, is_active, sku, barcode, norm_key)
    values ('UN', '27*35*5', 'PU', 'pcs', 0, 0, 0, null, 1, 'UN-DUP', null, ?)
  `).run(normalizeProductKey('UN', '27*35*5', 'PU')).lastInsertRowid;
  // 降回 v4 結構：卸下 v5 欄位與索引
  legacy.exec('DROP INDEX IF EXISTS idx_products_sku');
  legacy.exec('DROP INDEX IF EXISTS idx_products_barcode');
  legacy.exec('DROP INDEX IF EXISTS idx_products_norm_key_lookup');
  legacy.exec('ALTER TABLE products DROP COLUMN sku');
  legacy.exec('ALTER TABLE products DROP COLUMN barcode');
  legacy.exec('ALTER TABLE products DROP COLUMN norm_key');
  downgradeUnitCostColumns(legacy); // v14 前單位成本為分（*_twd）
  legacy.exec('PRAGMA user_version = 4');
  legacy.close();

  // ── 本期遷移（遷移前備份落在程式根目錄 backups/，統一基準）──
  const cwd = process.cwd();
  process.chdir(dir);
  let db;
  try {
    db = openDb(dbFile);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 16);
    assert.ok(existsSync(resolveBackupDir('backups')), '遷移前應自動備份');
    // 示範警示出現
    const detected = detectSeedData(db);
    assert.equal(detected.present, true);
    assert.deepEqual(detected.counts, { products: 5, suppliers: 3, customers: 4, purchases: 6, sales: 8, statements: 2 });
    assert.equal(detected.locked_statements.length, 1);
    // 重複主檔待合併（唯一索引暫緩建立）
    assert.equal(findDuplicateGroups(db).length, 1);
    assert.ok(db.prepare("select value from settings where key='duplicate_products_pending'").get());

    const totalBefore = Number(db.prepare('select coalesce(sum(stock_qty), 0) as t from products').get().t);
    // 清除示範資料（依規格：先備份、僅刪示範列、回報報告）
    const report = clearSeedData(db, { backupDir });
    assert.ok(existsSync(report.backup_path));
    assert.deepEqual(report.deleted, { products: 5, suppliers: 3, customers: 4, purchases: 6, sales: 8, statements: 2 });
    assert.equal(detectSeedData(db).present, false);
    // 真實商品與重複主檔完整保留；舊單據可正常查詢
    assert.equal(getProduct(db, realProduct).stock_qty, 50);
    assert.equal(db.prepare('select count(*) c from purchases').get().c, 1);
    assert.equal(db.prepare('select count(*) c from purchase_items where product_id = ?').get(realProduct).c, 1);

    // 合併重複主檔：全庫總數量守恆
    const totalBeforeMerge = Number(db.prepare('select coalesce(sum(stock_qty), 0) as t from products').get().t);
    assert.equal(totalBeforeMerge, 50);
    const masterSku = getProduct(db, realProduct).sku;
    const mergeReport = mergeProducts(db, realProduct, [Number(dupId)]);
    assert.equal(mergeReport.total_qty_before, mergeReport.total_qty_after);
    assert.equal(mergeReport.master_sku, masterSku);
    assert.equal(getProduct(db, Number(dupId)).is_active, 0);
    assert.match(getProduct(db, Number(dupId)).note, new RegExp(`已合併至 SKU：${masterSku}`));
    assert.equal(findDuplicateGroups(db).length, 0);
    assert.ok(totalBefore > totalBeforeMerge, '清除示範資料後總量應減少示範庫存');
    db.close();
    db = null;
  } finally {
    process.chdir(cwd);
    db?.close();
  }
});

test('INT-4: backup/restore drill — restore the INT-3 result elsewhere, re-run INT-2 checks', async () => {
  const dir = tmpDir('inv-int4-');
  const sourceFile = join(dir, 'source.db');
  const targetFile = join(dir, 'restored.db');
  const backupDir = join(dir, 'backups');

  // 準備來源庫：真實商品＋進貨＋已開立對帳單（沿用 INT-1/INT-2 情境）
  const source = openDb(sourceFile);
  const productId = createProduct(source, { name: 'UN', spec: '27*35*5', material: 'PU', sku: 'UN-27355' });
  const supplierId = createParty(source, 'supplier', { name: '真實供應商' });
  const customerId = createParty(source, 'customer', { name: '真實客戶' });
  createPurchase(source, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas', source_currency: 'CNY', source_amount: '8000.00', source_exchange_rate: '4.35', tax_rate: 0,
    tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 34800 }],
  });
  createSale(source, {
    customer_id: customerId, date: '2026-12-05', tax_rate: 0,
    items: [{ product_id: productId, qty: 20, price_unit: 'pcs', unit_price_twd: 70000 }],
  });
  const statementId = createStatement(source, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25', label: '2026-12 月結',
  });
  setStatementStatus(source, statementId, 'issued');
  const backupPath = backupDb(source, backupDir);
  assert.ok(existsSync(backupPath));
  source.close();

  // 還原至另一目錄：還原前自動備份＋完整性檢查沿用既有機制
  const target = openDb(targetFile);
  const result = restoreDb(target, backupPath, backupDir);
  assert.ok(existsSync(result.backupPath), '還原前應自動備份目標庫');
  assert.equal(target.prepare('PRAGMA user_version').get().user_version, 16);
  assert.equal(getProduct(target, productId).stock_qty, 80);
  assert.equal(getProduct(target, productId).sku, 'UN-27355');
  assert.equal(target.prepare('select count(*) c from sales').get().c, 1);

  // 重跑 INT-2：還原後行為一致
  const stockBefore = getProduct(target, productId).stock_qty;
  assert.throws(
    () => createInventoryAdjustment(target, {
      product_id: productId, date: '2026-12-10', qty_delta: 5, unit_cost_milli: 10000000, reason: 'count',
    }),
    (err) => err.code === 'PERIOD_LOCKED',
  );
  assert.throws(
    () => createProduct(target, { name: ' un ', spec: '27*35*5', material: 'pu' }),
    (err) => err.code === 'PRODUCT_DUPLICATE',
  );
  assert.equal(getProduct(target, productId).stock_qty, stockBefore);
  target.close();
});
