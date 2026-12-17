// Sprint 3 驗收測試：D3 set 換算、D4 海外強制、全台幣化、v7 遷移。
// 手算數字依規格書第 6 章（金額單位：台幣分），已獨立驗算。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.mjs';
import { resolveBackupDir } from '../src/backup.mjs';
import { createProduct, getProduct, updateProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase, getPurchase, updatePurchase } from '../src/repo/purchases.mjs';
import { createSale, getSale } from '../src/repo/sales.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  return { db, supplierId, customerId };
}

test('D3-T1/T2/T3: part purchase/sale in pcs match hand calculation (Sprint 7 model)', () => {
  const { db, supplierId, customerId } = setup();
  const productId = createProduct(db, { name: 'O-Ring', spec: '20*2.4', price_unit: 'pcs' });

  // T1：500 個 × 35 分/個，運費 2500 分 → amount 17500、landed 40
  const p1 = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas',
    customs_duty_twd: 0, freight_twd: 2500,
    items: [{ product_id: productId, qty: 500, price_unit: 'pcs', unit_price_twd: 35 }],
  });
  const doc1 = getPurchase(db, p1.id);
  assert.equal(doc1.items[0].amount_twd, 17500);
  assert.equal(doc1.items[0].price_unit, 'pcs');
  assert.equal(doc1.items[0].landed_unit_cost_milli, 40000); // 40 分
  let product = getProduct(db, productId);
  assert.equal(product.stock_qty, 500);
  assert.equal(product.avg_cost_milli, 40000);

  // T2：出貨 120 個 × 50 分/個，稅率 5%
  const s1 = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 120, price_unit: 'pcs', unit_price_twd: 50 }],
  });
  const sale1 = getSale(db, s1.id);
  assert.equal(sale1.items[0].amount_twd, 6000);
  assert.equal(sale1.items[0].price_unit, 'pcs');
  assert.equal(sale1.header.tax_twd, 300);
  assert.equal(sale1.header.total_twd, 6300);
  assert.equal(sale1.header.cost_twd, 4800);
  product = getProduct(db, productId);
  assert.equal(product.stock_qty, 380);

  // T3：散裝進貨 200 個 × 30 分，再售 100 個 × 45 分/個
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'local',
    tax_rate: 0, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productId, qty: 200, price_unit: 'pcs', unit_price_twd: 30 }],
  });
  product = getProduct(db, productId);
  assert.equal(product.stock_qty, 580);
  assert.equal(product.avg_cost_milli, 36552); // (380×40000+200×30000)÷580=36551.72→36552 毫分（36.552 分，舊捨入 37 分）
  const s2 = createSale(db, {
    customer_id: customerId, date: '2026-12-04', tax_rate: 0.05,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 45 }],
  });
  const sale2 = getSale(db, s2.id);
  assert.equal(sale2.items[0].amount_twd, 4500);
  assert.equal(sale2.items[0].price_unit, 'pcs');
  assert.equal(sale2.header.cost_twd, 3655); // 100 × 36552 毫分 ÷ 1000 = 3655.2 → 3655 分
  product = getProduct(db, productId);
  assert.equal(product.stock_qty, 480);
  db.close();
});

test('D3-T4: set without components cannot sell; type locked after transactions', () => {
  const { db, supplierId, customerId } = setup();
  const partId = createProduct(db, { name: '零件A', price_unit: 'pcs' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01',
    items: [{ product_id: partId, qty: 100, price_unit: 'pcs', unit_price_twd: 10 }],
  });
  // 空組成 set 不可建檔（v1.13.2 起 API 與 UI 一致擋下）
  assert.throws(
    () => createProduct(db, { name: '空套件', product_type: 'set' }),
    (err) => err.code === 'BAD_REQUEST' && /至少設定一個組成零件/.test(err.message),
  );
  // 舊資料若已有空組成 set（直接寫入模擬），銷貨仍擋下
  const emptySetId = Number(db.prepare(`
    insert into products (name, product_type, price_unit, safety_stock, stock_qty, avg_cost_milli, is_active, sku, norm_key)
    values ('空套件', 'set', 'set', 0, 0, 0, 1, 'EMPTY-SET', '空套件')
  `).run().lastInsertRowid);
  assert.throws(
    () => createSale(db, {
      customer_id: customerId, date: '2026-12-02',
      items: [{ product_id: emptySetId, qty: 1, price_unit: 'set', unit_price_twd: 1000 }],
    }),
    (err) => err.code === 'BAD_REQUEST' && /未定義組成/.test(err.message),
  );
  // 組成用量非正數 → 400
  assert.throws(
    () => createProduct(db, {
      name: '壞套件', product_type: 'set',
      components: [{ component_product_id: partId, qty_per_set: 0 }],
    }),
    (err) => err.code === 'BAD_REQUEST',
  );
  // set 不可進貨 → 400 且無資料寫入
  assert.throws(
    () => createPurchase(db, {
      supplier_id: supplierId, date: '2026-12-01',
      items: [{ product_id: emptySetId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
    }),
    (err) => err.code === 'BAD_REQUEST' && /不可進貨/.test(err.message),
  );
  assert.equal(db.prepare('select count(*) c from purchases').get().c, 1);

  // 無交易紀錄可改類型並設定組成
  const plainId = createProduct(db, { name: '散裝品', price_unit: 'pcs' });
  updateProduct(db, plainId, {
    product_type: 'set',
    components: [{ component_product_id: partId, qty_per_set: 20 }],
  });
  assert.equal(getProduct(db, plainId).components[0].qty_per_set, 20);

  // 賣 set 後改類型 → 409
  createSale(db, {
    customer_id: customerId, date: '2026-12-02',
    items: [{ product_id: plainId, qty: 1, price_unit: 'set', unit_price_twd: 1000 }],
  });
  assert.throws(
    () => updateProduct(db, plainId, { product_type: 'part' }),
    (err) => err.code === 'CONFLICT',
  );
  assert.throws(
    () => updateProduct(db, plainId, { price_unit: 'pcs' }),
    (err) => err.code === 'CONFLICT',
  );
  // 同值更新不擋；組成仍可修改（快照不受影響）
  updateProduct(db, plainId, { product_type: 'set', note: 'ok' });
  db.close();
});

test('D4-T1: overseas purchase forces tax_rate and tax_in_cost to zero', () => {
  const { db, supplierId } = setup();
  const productId = createProduct(db, { name: '油封', price_unit: 'pcs' });
  const p = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas',
    tax_rate: 0.05, tax_in_cost: 1, customs_duty_twd: 2000, freight_twd: 3000,
    items: [{ product_id: productId, qty: 1000, price_unit: 'pcs', unit_price_twd: 35 }],
  });
  const doc = getPurchase(db, p.id);
  assert.equal(doc.header.import_mode, 'overseas');
  assert.equal(doc.header.tax_rate, 0);
  assert.equal(doc.header.tax_in_cost, 0);
  assert.equal(doc.header.subtotal_twd, 35000);
  assert.equal(doc.header.tax_twd, 0);
  assert.equal(doc.header.total_twd, 35000);
  assert.equal(doc.header.total_cost_twd, 40000);
  assert.equal(doc.items[0].landed_unit_cost_milli, 40000);
  db.close();
});

test('D4-T2: local purchase tax-in-cost regression', () => {
  const { db, supplierId } = setup();
  const productId = createProduct(db, { name: '迫緊', price_unit: 'pcs' });
  const mk = (taxInCost, date) => createPurchase(db, {
    supplier_id: supplierId, date, import_mode: 'local',
    tax_rate: 0.05, tax_in_cost: taxInCost, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  const withTax = getPurchase(db, mk(1, '2026-12-01').id);
  assert.equal(withTax.header.subtotal_twd, 100000);
  assert.equal(withTax.header.tax_twd, 5000);
  assert.equal(withTax.header.total_twd, 105000);
  assert.equal(withTax.header.total_cost_twd, 105000);
  const withoutTax = getPurchase(db, mk(0, '2026-12-02').id);
  assert.equal(withoutTax.header.total_twd, 105000);
  assert.equal(withoutTax.header.total_cost_twd, 100000);
  db.close();
});

test('D4-T3: mode persists on read and local-to-overseas switch renormalizes', () => {
  const { db, supplierId } = setup();
  const productId = createProduct(db, { name: '墊片', price_unit: 'pcs' });
  const p = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local',
    tax_rate: 0.05, tax_in_cost: 1, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.equal(getPurchase(db, p.id).header.import_mode, 'local');
  updatePurchase(db, p.id, { import_mode: 'overseas' });
  const doc = getPurchase(db, p.id);
  assert.equal(doc.header.import_mode, 'overseas');
  assert.equal(doc.header.tax_rate, 0);
  assert.equal(doc.header.tax_in_cost, 0);
  assert.equal(doc.header.tax_twd, 0);
  assert.equal(doc.header.total_cost_twd, 100000);
  assert.equal(getProduct(db, productId).avg_cost_milli, 1000000); // 1000 分
  db.close();
});

test('C-T1: source currency memo all-or-none, format-checked, never affects amounts', () => {
  const { db, supplierId } = setup();
  const productId = createProduct(db, { name: 'O-Ring', price_unit: 'pcs' });
  const base = {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas',
    customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 435 }],
  };
  const p = createPurchase(db, {
    ...base, source_currency: 'cny', source_amount: '100.00', source_exchange_rate: '4.35',
  });
  const doc = getPurchase(db, p.id);
  assert.equal(doc.header.source_currency, 'CNY');
  assert.equal(doc.header.source_amount, '100.00');
  assert.equal(doc.header.source_exchange_rate, '4.35');
  assert.equal(doc.header.subtotal_twd, 4350);
  assert.equal(doc.header.total_cost_twd, 4350);

  // 只填一欄 → 400；格式錯誤 → 400
  assert.throws(
    () => createPurchase(db, { ...base, date: '2026-12-02', source_currency: 'CNY' }),
    (err) => err.code === 'BAD_REQUEST' && /全部填寫或全部留空/.test(err.message),
  );
  assert.throws(
    () => createPurchase(db, {
      ...base, date: '2026-12-02',
      source_currency: 'CN', source_amount: '100', source_exchange_rate: '4.35',
    }),
    (err) => err.code === 'BAD_REQUEST',
  );
  assert.throws(
    () => createPurchase(db, {
      ...base, date: '2026-12-02',
      source_currency: 'CNY', source_amount: '-5', source_exchange_rate: '4.35',
    }),
    (err) => err.code === 'BAD_REQUEST',
  );
  assert.throws(
    () => createPurchase(db, {
      ...base, date: '2026-12-02',
      source_currency: 'CNY', source_amount: '100', source_exchange_rate: '0',
    }),
    (err) => err.code === 'BAD_REQUEST',
  );
  // 全空 → 三欄 null
  const p2 = createPurchase(db, { ...base, date: '2026-12-03' });
  const doc2 = getPurchase(db, p2.id);
  assert.equal(doc2.header.source_currency, null);
  assert.equal(doc2.header.source_amount, null);
  assert.equal(doc2.header.source_exchange_rate, null);
  db.close();
});

test('C-T2: no CNY pricing residue in source (memo and migration code excluded)', () => {
  const roots = ['src', 'shared', 'public', 'scripts'];
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(mjs|js|sql)$/.test(entry.name)) {
        const text = readFileSync(path, 'utf8');
        text.split('\n').forEach((line, i) => {
          if (path.endsWith(`src${sep}db.mjs`)) return; // 遷移程式豁免
          if (/_cny\b/.test(line)) offenders.push(`${path}:${i + 1} ${line.trim()}`);
          if (/(?<!source_)exchange_rate/.test(line)) offenders.push(`${path}:${i + 1} ${line.trim()}`);
          if (/\bCNY\b/.test(line) && !/source_|備註|範例|例：|placeholder/.test(line)) {
            offenders.push(`${path}:${i + 1} ${line.trim()}`);
          }
        });
      }
    }
  };
  for (const root of roots) walk(fileURLToPath(new URL(`../${root}`, import.meta.url)));
  assert.deepEqual(offenders, []);
});

test('M-T1: v6 migration converts amounts, aborts on set without units, resumes after fill', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint3-migrate-'));
  const file = join(dir, 'legacy.db');
  const prevCwd = process.cwd();
  try {
    // 真實 v6 結構（CNY 欄位、無 import_mode/units_per_set）
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, spec TEXT, material TEXT,
        price_unit TEXT NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', 'set', '100pcs')),
        safety_stock REAL NOT NULL DEFAULT 0, stock_qty REAL NOT NULL DEFAULT 0,
        avg_cost_twd INTEGER NOT NULL DEFAULT 0, note TEXT, is_active INTEGER NOT NULL DEFAULT 1,
        sku TEXT, barcode TEXT, norm_key TEXT,
        created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
      CREATE TABLE suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, contact TEXT, phone TEXT,
        mobile TEXT, fax TEXT, address TEXT, tax_id TEXT, payment_type TEXT NOT NULL DEFAULT 'monthly', note TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
      CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, contact TEXT, phone TEXT,
        mobile TEXT, fax TEXT, address TEXT, tax_id TEXT, payment_type TEXT NOT NULL DEFAULT 'monthly', note TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
      CREATE TABLE purchases (id INTEGER PRIMARY KEY AUTOINCREMENT, doc_no TEXT NOT NULL UNIQUE, source_doc_no TEXT,
        supplier_id INTEGER NOT NULL REFERENCES suppliers (id), date TEXT NOT NULL,
        exchange_rate REAL NOT NULL, tax_rate REAL NOT NULL DEFAULT 0, tax_in_cost INTEGER NOT NULL DEFAULT 0,
        subtotal_cny INTEGER NOT NULL DEFAULT 0, tax_cny INTEGER NOT NULL DEFAULT 0, total_cny INTEGER NOT NULL DEFAULT 0,
        customs_duty_twd INTEGER NOT NULL DEFAULT 0, freight_twd INTEGER NOT NULL DEFAULT 0,
        total_cost_twd INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, paid_at TEXT, note TEXT,
        created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
      CREATE TABLE purchase_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
        purchase_id INTEGER NOT NULL REFERENCES purchases (id), product_id INTEGER NOT NULL REFERENCES products (id),
        qty REAL NOT NULL, price_unit TEXT NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', 'set', '100pcs')),
        unit_price_cny INTEGER NOT NULL, amount_cny INTEGER NOT NULL, landed_unit_cost_twd INTEGER NOT NULL, note TEXT);
      CREATE TABLE sales (id INTEGER PRIMARY KEY AUTOINCREMENT, doc_no TEXT NOT NULL UNIQUE, source_doc_no TEXT,
        customer_id INTEGER NOT NULL REFERENCES customers (id), date TEXT NOT NULL,
        tax_rate REAL NOT NULL DEFAULT 0.05, subtotal_twd INTEGER NOT NULL DEFAULT 0,
        tax_twd INTEGER NOT NULL DEFAULT 0, total_twd INTEGER NOT NULL DEFAULT 0,
        cost_twd INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, paid_at TEXT, note TEXT,
        created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
      CREATE TABLE sale_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
        sale_id INTEGER NOT NULL REFERENCES sales (id), product_id INTEGER NOT NULL REFERENCES products (id),
        qty REAL NOT NULL, price_unit TEXT NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', 'set', '100pcs')),
        unit_price_twd INTEGER NOT NULL, amount_twd INTEGER NOT NULL, cost_twd INTEGER NOT NULL DEFAULT 0, note TEXT);
      CREATE TABLE statements (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, party_id INTEGER NOT NULL,
        period_start TEXT NOT NULL, period_end TEXT NOT NULL, label TEXT NOT NULL, doc_no TEXT,
        status TEXT NOT NULL DEFAULT 'draft', issued_at TEXT, paid_at TEXT, note TEXT, snapshot_json TEXT,
        created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE doc_sequences (prefix TEXT NOT NULL, date TEXT NOT NULL, last_no INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (prefix, date));
      CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL,
        table_name TEXT NOT NULL, record_id INTEGER, before_json TEXT, after_json TEXT, note TEXT, user_id INTEGER);
      INSERT INTO products (id, name, price_unit, sku, norm_key) VALUES (1, '散裝品', 'pcs', 'SKU-000001', '散裝品');
      INSERT INTO products (id, name, price_unit, sku, norm_key) VALUES (2, '整組品', 'set', 'SKU-000002', '整組品');
      INSERT INTO suppliers (id, name) VALUES (1, '供應商');
      INSERT INTO purchases (id, doc_no, supplier_id, date, exchange_rate, tax_rate, tax_in_cost,
        subtotal_cny, tax_cny, total_cny, total_cost_twd)
        VALUES (1, 'P1', 1, '2026-12-01', 4.35, 0.05, 0, 10000, 500, 10500, 43500);
      INSERT INTO purchase_items (purchase_id, product_id, qty, price_unit, unit_price_cny, amount_cny, landed_unit_cost_twd)
        VALUES (1, 1, 10, 'pcs', 1000, 10000, 4350);
      INSERT INTO settings (key, value) VALUES ('default_exchange_rate', '4.35');
      PRAGMA user_version = 6;
    `);
    legacy.close();

    process.chdir(dir); // 遷移前備份寫入程式根目錄 backups/（統一基準）
    // set 商品未填每組數量 → 中止並列清單，欄位保留供補填
    assert.throws(
      () => openDb(file),
      (err) => err.code === 'CONFLICT' && /整組品/.test(err.message) && /units_per_set/.test(err.message),
    );
    const fix = new DatabaseSync(file);
    assert.ok(fix.prepare('PRAGMA table_info(products)').all().some((r) => r.name === 'units_per_set'));
    fix.prepare('update products set units_per_set = 50 where id = 2').run();
    fix.close();

    const db = openDb(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 16);
    const purchase = db.prepare('select * from purchases where id = 1').get();
    assert.equal(purchase.import_mode, 'overseas');
    assert.equal(purchase.subtotal_twd, 43500); // halfUp(10000 × 4.35)
    assert.equal(purchase.tax_twd, 2175); // halfUp(500 × 4.35)
    assert.equal(purchase.total_twd, 45675);
    assert.equal(purchase.source_currency, 'CNY');
    assert.equal(purchase.source_amount, '105.00');
    assert.equal(purchase.source_exchange_rate, '4.35');
    const item = db.prepare('select * from purchase_items where purchase_id = 1').get();
    assert.equal(item.unit_price_twd, 4350);
    assert.equal(item.amount_twd, 43500);
    assert.equal(item.landed_unit_cost_milli, 4350000); // 遷移前 4350 分 ×1000
    assert.equal(db.prepare('select product_type from products where id = 2').get().product_type, 'part'); // 舊 set 商品轉 part（Sprint 7）
    assert.equal(db.prepare("select count(*) c from settings where key = 'default_exchange_rate'").get().c, 0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    // 遷移前備份已自動產生
    assert.ok(readdirSync(resolveBackupDir('backups')).length >= 1);
    db.close();
  } finally {
    process.chdir(prevCwd);
    rmSync(dir, { recursive: true, force: true });
  }
});
