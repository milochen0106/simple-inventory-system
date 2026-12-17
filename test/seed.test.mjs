import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { AppError } from '../src/errors.mjs';
import { clearSeedData, detectSeedData, seedDemo } from '../src/seed.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { createSale } from '../src/repo/sales.mjs';
import { startServer } from '../server.mjs';
import { setupAdmin, login } from './auth-helper.mjs';

function count(db, table) {
  return Number(db.prepare(`select count(*) as c from ${table}`).get().c);
}

function tmpBackupDir() {
  return join(mkdtempSync(join(tmpdir(), 'inv-seed-test-')), 'backups');
}

test('D2-T1: fresh database contains no demo data and is not auto-seeded', () => {
  const db = openDb();
  const detected = detectSeedData(db);
  assert.equal(detected.present, false);
  assert.deepEqual(detected.counts, {
    products: 0, suppliers: 0, customers: 0, purchases: 0, sales: 0, statements: 0,
  });
  assert.equal(count(db, 'products'), 0);
});

test('D2-T2: seedDemo creates demo data once and records ids; second call refuses', () => {
  const db = openDb();
  const ids = seedDemo(db);
  assert.deepEqual(Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, v.length])), {
    products: 5, suppliers: 3, customers: 4, purchases: 6, sales: 8, statements: 2,
  });

  // settings 標記已種子，且有 id 記錄可供清除識別
  const flag = db.prepare("select value from settings where key = 'demo_seeded'").get();
  assert.equal(flag.value, '1');
  const recorded = JSON.parse(db.prepare("select value from settings where key = 'demo_seed_ids'").get().value);
  assert.equal(recorded.products.length, 5);

  // 種子進貨全台幣化（Sprint 3）：單價已換算台幣分，P4/P5 本土、其餘海外，
  // 海外稅率強制歸零（種子傳入 0.05），原幣別僅備註欄 source_*。
  // 驗算（分）：P1 500×34800=17400000，+關稅運費15000→總成本17415000；
  // P2 300×66300=19890000，+運費8000→19898000；P3 200×13200=2640000，+12000→2652000；
  // P4 本土 150×48180=7227000，稅5%=361350，含稅7588350，稅入成本+運費6000→總成本7594350；
  // P5 本土 250×57200=14300000，稅5%=715000，含稅15015000，稅不入成本→總成本14300000；
  // P6 50×38080=1904000，+運費3000→1907000。
  const seedPurchases = db.prepare(`
    select p.import_mode, p.tax_rate, p.tax_in_cost, p.subtotal_twd, p.tax_twd,
           p.total_twd, p.total_cost_twd, p.source_currency, p.source_amount,
           p.source_exchange_rate, pi.unit_price_twd
      from purchases p join purchase_items pi on pi.purchase_id = p.id
     order by p.date, p.id`).all();
  assert.deepEqual(seedPurchases.map((r) => ({ ...r })), [
    { import_mode: 'overseas', tax_rate: 0, tax_in_cost: 0, subtotal_twd: 17400000, tax_twd: 0, total_twd: 17400000, total_cost_twd: 17415000, source_currency: 'CNY', source_amount: '40000.00', source_exchange_rate: '4.35', unit_price_twd: 34800 },
    { import_mode: 'overseas', tax_rate: 0, tax_in_cost: 0, subtotal_twd: 19890000, tax_twd: 0, total_twd: 19890000, total_cost_twd: 19898000, source_currency: 'CNY', source_amount: '45000.00', source_exchange_rate: '4.42', unit_price_twd: 66300 },
    { import_mode: 'overseas', tax_rate: 0, tax_in_cost: 0, subtotal_twd: 2640000, tax_twd: 0, total_twd: 2640000, total_cost_twd: 2652000, source_currency: 'CNY', source_amount: '6000.00', source_exchange_rate: '4.40', unit_price_twd: 13200 },
    { import_mode: 'local', tax_rate: 0.05, tax_in_cost: 1, subtotal_twd: 7227000, tax_twd: 361350, total_twd: 7588350, total_cost_twd: 7594350, source_currency: 'CNY', source_amount: '16500.00', source_exchange_rate: '4.38', unit_price_twd: 48180 },
    { import_mode: 'local', tax_rate: 0.05, tax_in_cost: 0, subtotal_twd: 14300000, tax_twd: 715000, total_twd: 15015000, total_cost_twd: 14300000, source_currency: 'CNY', source_amount: '32500.00', source_exchange_rate: '4.40', unit_price_twd: 57200 },
    { import_mode: 'overseas', tax_rate: 0, tax_in_cost: 0, subtotal_twd: 1904000, tax_twd: 0, total_twd: 1904000, total_cost_twd: 1907000, source_currency: 'CNY', source_amount: '4250.00', source_exchange_rate: '4.48', unit_price_twd: 38080 },
  ]);

  assert.throws(() => seedDemo(db), (err) => err instanceof AppError && err.code === 'CONFLICT');
  assert.equal(count(db, 'products'), 5);
  assert.equal(count(db, 'sales'), 8);
});

test('D2-T2b: real data survives a server restart; no demo data is added on restart', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'inv-seed-restart-'));
  const dbFile = join(tmpDir, 'test.db');
  let server = await startServer({ dbFile, port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  // D1：以管理者身分登入後執行。
  const { cookie } = await setupAdmin(baseUrl);
  const post = (path, body) => fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
  });
  const productId = (await (await post('/api/products', { name: '真實商品', spec: 'R-1' })).json()).data.id;
  const supplierId = (await (await post('/api/suppliers', { name: '真實供應商', payment_type: 'monthly' })).json()).data.id;
  const purchaseRes = await post('/api/purchases', {
    supplier_id: supplierId, date: '2026-12-02', import_mode: 'overseas', tax_rate: 0,
    tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productId, qty: 3, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  assert.equal(purchaseRes.status, 200);
  await server.close();

  server = await startServer({ dbFile, port: 0, openBrowser: false });
  try {
    const baseUrl2 = `http://127.0.0.1:${server.port}`;
    // 重啟後帳號仍在，重新登入取得工作階段。
    const { cookie: cookie2 } = await login(baseUrl2, 'admin', 'Admin1234');
    const get2 = (path) => fetch(`${baseUrl2}${path}`, { headers: { Cookie: cookie2 } });
    const products = await (await get2('/api/products')).json();
    assert.equal(products.data.length, 1);
    assert.equal(products.data[0].name, '真實商品');
    const purchases = await (await get2('/api/purchases')).json();
    assert.equal(purchases.data.length, 1);
    const dash = await (await get2('/api/dashboard')).json();
    assert.equal(dash.data.demo_seed_warning.present, false);
  } finally {
    await server.close();
  }
});

test('D2-T3: clearSeedData deletes only demo rows, keeps real data, and reports counts', () => {
  const db = openDb();
  seedDemo(db);
  // 真實資料：與示範無關的商品／往來／進貨
  const realProduct = createProduct(db, { name: '真實商品', spec: 'R-1' });
  const realSupplier = createParty(db, 'supplier', { name: '真實供應商' });
  createPurchase(db, {
    supplier_id: realSupplier, date: '2026-10-01', import_mode: 'overseas', tax_rate: 0,
    tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: realProduct, qty: 3, price_unit: 'pcs', unit_price_twd: 100 }],
  });

  const backupDir = tmpBackupDir();
  const report = clearSeedData(db, { backupDir });
  assert.ok(existsSync(report.backup_path), '清除前應先產生備份');
  assert.deepEqual(report.deleted, {
    products: 5, suppliers: 3, customers: 4, purchases: 6, sales: 8, statements: 2,
  });
  // 已開立的示範對帳單期間應列入報告
  assert.ok(report.affected_periods.some((p) => p.doc_no && p.status === 'issued'));
  assert.equal(report.stock_differences.length, 5);
  assert.ok(report.stock_differences.every((d) => d.stock_qty_after === 0));

  // 示範資料全數清除，真實資料完整保留
  assert.equal(detectSeedData(db).present, false);
  assert.equal(count(db, 'products'), 1);
  assert.equal(count(db, 'purchases'), 1);
  assert.equal(db.prepare('select count(*) c from purchase_items').get().c, 1);
  // D2-T4 完成定義：原被鎖定的示範期間已解除鎖定，可於該期間新增單據
  const realCustomer = createParty(db, 'customer', { name: '真實客戶' });
  const sale = createSale(db, {
    customer_id: realCustomer, date: '2026-10-10', tax_rate: 0,
    items: [{ product_id: realProduct, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.ok(sale.id);
});

test('D2-T4: clear refuses with 409 SEED_DATA_PRESENT when a real document references a demo product', () => {
  const db = openDb();
  seedDemo(db);
  const demoProduct = db.prepare("select id from products where name = 'O-Ring'").get().id;
  const realCustomer = createParty(db, 'customer', { name: '真實客戶' });
  createSale(db, {
    customer_id: realCustomer, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: demoProduct, qty: 1, price_unit: 'pcs', unit_price_twd: 70000 }],
  });

  assert.throws(
    () => clearSeedData(db, { backupDir: tmpBackupDir() }),
    (err) => err instanceof AppError
      && err.code === 'SEED_DATA_PRESENT'
      && Array.isArray(err.details?.blocking)
      && err.details.blocking.length > 0
      && /O-Ring/.test(err.details.blocking.join('')),
  );
  // 拒絕後示範資料與真實單據都完整保留
  assert.equal(detectSeedData(db).present, true);
  assert.equal(count(db, 'sales'), 9);
});

test('D2-T5: clear refuses when a real document falls inside a demo party locked statement period', () => {
  const db = openDb();
  seedDemo(db);
  const demoCustomer = db.prepare("select id from customers where name = '台中精密工業'").get().id;
  const realProduct = createProduct(db, { name: '真實商品', spec: 'R-2' });
  const realSupplier = createParty(db, 'supplier', { name: '真實供應商' });
  createPurchase(db, {
    supplier_id: realSupplier, date: '2026-10-01', import_mode: 'overseas', tax_rate: 0,
    tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: realProduct, qty: 5, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  // 真實銷貨：示範客戶台中精密工業，日期落在已開立的示範帳單期間 2026-09-26～2026-10-25。
  // 正常 API 會被期間鎖定擋下，故以直接寫入模擬「帳單開立前已存在」的真實單據。
  const saleId = db.prepare(`
    insert into sales (doc_no, customer_id, date, tax_rate, subtotal_twd, tax_twd, total_twd, cost_twd, paid)
    values ('S-REAL-001', ?, '2026-10-10', 0, 1000, 0, 1000, 0, 0)
  `).run(demoCustomer).lastInsertRowid;
  db.prepare(`
    insert into sale_items (sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd)
    values (?, ?, 1, 'pcs', 1000, 1000, 0)
  `).run(saleId, realProduct);

  assert.throws(
    () => clearSeedData(db, { backupDir: tmpBackupDir() }),
    (err) => err instanceof AppError && err.code === 'SEED_DATA_PRESENT',
  );
  assert.equal(count(db, 'sales'), 9);
});

test('D2-T6: backup failure aborts clear before deleting anything', () => {
  const db = openDb();
  seedDemo(db);
  // backupDir 指向一個已存在的檔案，mkdirSync/VACUUM INTO 會失敗
  const badPath = join(mkdtempSync(join(tmpdir(), 'inv-seed-test-')), 'not-a-dir');
  writeFileSync(badPath, 'x');
  assert.throws(() => clearSeedData(db, { backupDir: badPath }));
  assert.equal(detectSeedData(db).present, true);
  assert.equal(count(db, 'products'), 5);
  assert.equal(count(db, 'sales'), 8);
});

test('D2-T7: legacy database with only the demo_seeded flag is still detected via the fixed list', () => {
  const db = openDb();
  seedDemo(db);
  // 模擬舊版資料庫：刪掉 id 記錄，只留標記
  db.prepare("delete from settings where key = 'demo_seed_ids'").run();
  const detected = detectSeedData(db);
  assert.equal(detected.present, true);
  assert.equal(detected.counts.products, 5);
  assert.equal(detected.counts.sales, 8);
  assert.equal(detected.locked_statements.length, 1);
  assert.equal(detected.locked_statements[0].status, 'issued');

  const report = clearSeedData(db, { backupDir: tmpBackupDir() });
  assert.equal(report.deleted.products, 5);
  assert.equal(detectSeedData(db).present, false);
});

test('demo data includes products with moving average cost from multiple purchases', () => {
  const db = openDb();
  seedDemo(db);

  // O-Ring 有兩筆進貨（台幣單價 34800 與 38080 分/個，備註匯率 4.35／4.48），驗證移動平均成本
  const product = db.prepare(
    'select id, name, stock_qty, avg_cost_milli from products where name = ?',
  ).get('O-Ring');
  assert.ok(product, '應有 O-Ring 商品');

  const landedCosts = db.prepare(`
    select distinct pi.landed_unit_cost_milli as cost
      from purchase_items pi
      join purchases p on p.id = pi.purchase_id
     where pi.product_id = ?
     order by p.date, pi.id
  `).all(product.id);

  const costs = landedCosts.map((r) => r.cost);
  // 到岸成本：P1 (17400000+15000)÷500=34830；P6 (1904000+3000)÷50=38140（台幣分/個）。
  assert.deepEqual(costs, [34830000, 38140000]); // 毫分
  // 庫存：500 −200(S1) +50(P6) −80(S6) = 270。
  // 平均成本：P6 後 (300×34830000 + 50×38140000)÷350 = 35302857.14… → 35302857 毫分，銷貨不改平均。
  assert.equal(Number(product.stock_qty), 270);
  assert.equal(Number(product.avg_cost_milli), 35302857);
});

test('demo data includes one prepaid supplier whose purchases are paid', () => {
  const db = openDb();
  seedDemo(db);

  const prepaid = db.prepare(
    "select id from suppliers where payment_type = 'prepaid' limit 1",
  ).get();
  assert.ok(prepaid, '應有一家 prepaid 供應商');

  const unpaidPurchases = db.prepare(
    'select count(*) c from purchases where supplier_id = ? and paid = 0',
  ).get(prepaid.id);
  assert.equal(unpaidPurchases.c, 0, 'prepaid 供應商的進貨應全部標記為已付款');
});
