import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate, nextDocNo, tx, writeAudit } from '../src/db.mjs';

test('migrate creates all tables and is idempotent', () => {
  const db = openDb();
  migrate(db); // 第二次不得爆
  const names = db.prepare(
    "select name from sqlite_master where type='table' order by name"
  ).all().map(r => r.name);
  for (const t of ['products','suppliers','customers','purchases','purchase_items',
                   'sales','sale_items',
                   'statements','inventory_adjustments','settings','doc_sequences','audit_log']) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  for (const removed of ['stock_' + 'lots', 'sale_' + 'allocations']) {
    assert.ok(!names.includes(removed), `unexpected table ${removed}`);
  }

  const productCols = db.prepare("PRAGMA table_info(products)").all().map(r => r.name);
  assert.ok(productCols.includes('stock_qty'), 'missing products.stock_qty');
  assert.ok(productCols.includes('avg_cost_milli'), 'missing products.avg_cost_milli');

  const supplierCols = db.prepare("PRAGMA table_info(suppliers)").all().map(r => r.name);
  for (const col of ['mobile', 'fax', 'address']) {
    assert.ok(supplierCols.includes(col), `missing suppliers.${col}`);
  }
  const customerCols = db.prepare("PRAGMA table_info(customers)").all().map(r => r.name);
  for (const col of ['mobile', 'fax', 'address']) {
    assert.ok(customerCols.includes(col), `missing customers.${col}`);
  }
});

test('v2 to current migration preserves documents and adds replay features with foreign keys enabled', () => {
  // 真實 v2 結構：products 無 sku、purchases 有 exchange_rate 與 CNY 金額欄。
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, spec TEXT, material TEXT,
      price_unit TEXT NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', '100pcs')),
      safety_stock REAL NOT NULL DEFAULT 0, stock_qty REAL NOT NULL DEFAULT 0,
      avg_cost_twd INTEGER NOT NULL DEFAULT 0, note TEXT, is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE purchases (id INTEGER PRIMARY KEY AUTOINCREMENT, doc_no TEXT NOT NULL UNIQUE,
      supplier_id INTEGER NOT NULL REFERENCES suppliers (id), date TEXT NOT NULL,
      exchange_rate REAL NOT NULL, tax_rate REAL NOT NULL DEFAULT 0, tax_in_cost INTEGER NOT NULL DEFAULT 0,
      subtotal_cny INTEGER NOT NULL DEFAULT 0, tax_cny INTEGER NOT NULL DEFAULT 0, total_cny INTEGER NOT NULL DEFAULT 0,
      customs_duty_twd INTEGER NOT NULL DEFAULT 0, freight_twd INTEGER NOT NULL DEFAULT 0,
      total_cost_twd INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, paid_at TEXT, note TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE purchase_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id INTEGER NOT NULL REFERENCES purchases (id), product_id INTEGER NOT NULL REFERENCES products (id),
      qty REAL NOT NULL, price_unit TEXT NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', '100pcs')),
      unit_price_cny INTEGER NOT NULL, amount_cny INTEGER NOT NULL, landed_unit_cost_twd INTEGER NOT NULL, note TEXT);
    CREATE TABLE sales (id INTEGER PRIMARY KEY AUTOINCREMENT, doc_no TEXT NOT NULL UNIQUE,
      customer_id INTEGER NOT NULL REFERENCES customers (id), date TEXT NOT NULL,
      tax_rate REAL NOT NULL DEFAULT 0.05, subtotal_twd INTEGER NOT NULL DEFAULT 0,
      tax_twd INTEGER NOT NULL DEFAULT 0, total_twd INTEGER NOT NULL DEFAULT 0,
      cost_twd INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, paid_at TEXT, note TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE sale_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL REFERENCES sales (id), product_id INTEGER NOT NULL REFERENCES products (id),
      qty REAL NOT NULL, price_unit TEXT NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', '100pcs')),
      unit_price_twd INTEGER NOT NULL, amount_twd INTEGER NOT NULL, cost_twd INTEGER NOT NULL DEFAULT 0, note TEXT);
    CREATE TABLE statements (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, party_id INTEGER NOT NULL,
      period_start TEXT NOT NULL, period_end TEXT NOT NULL, label TEXT NOT NULL, doc_no TEXT,
      status TEXT NOT NULL DEFAULT 'draft', issued_at TEXT, paid_at TEXT, note TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE doc_sequences (prefix TEXT NOT NULL, date TEXT NOT NULL, last_no INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (prefix, date));
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL,
      table_name TEXT NOT NULL, record_id INTEGER, before_json TEXT, after_json TEXT, note TEXT);
    INSERT INTO products (id, name) VALUES (1, '產品');
    INSERT INTO suppliers (id, name) VALUES (1, '供應商');
    INSERT INTO customers (id, name) VALUES (1, '客戶');
    INSERT INTO purchases (id, doc_no, supplier_id, date, exchange_rate, subtotal_cny, total_cny, total_cost_twd)
      VALUES (1, 'P1', 1, '2026-12-06', 1, 100, 100, 100);
    INSERT INTO purchase_items (purchase_id, product_id, qty, price_unit, unit_price_cny, amount_cny, landed_unit_cost_twd)
      VALUES (1, 1, 1, 'pcs', 100, 100, 100);
    INSERT INTO sales (id, doc_no, customer_id, date) VALUES (1, 'S1', 1, '2026-12-06');
    INSERT INTO sale_items (sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd)
      VALUES (1, 1, 1, 'pcs', 200, 200, 100);
    PRAGMA user_version = 2;
  `);

  assert.doesNotThrow(() => migrate(db));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 15);
  // v5（D7）：既有商品回填 SKU 與正規化鍵，並建立唯一索引
  const migrated = db.prepare('select sku, norm_key from products where id = 1').get();
  assert.equal(migrated.sku, 'SKU-000001');
  assert.equal(migrated.norm_key, '產品\u0000\u0000');
  assert.ok(db.prepare("select name from sqlite_master where type='index' and name='idx_products_sku'").get());
  assert.ok(db.prepare("select name from sqlite_master where type='index' and name='idx_products_norm_key'").get());
  assert.equal(db.prepare('select count(*) n from purchase_items').get().n, 1);
  assert.equal(db.prepare('select count(*) n from sale_items').get().n, 1);
  // v7：進貨全台幣化，匯率 1 換算金額不變，備註欄記錄原幣別
  const purchase = db.prepare('select import_mode, subtotal_twd, total_twd, source_currency, source_amount, source_exchange_rate from purchases where id = 1').get();
  assert.deepEqual({ ...purchase }, {
    import_mode: 'overseas', subtotal_twd: 100, total_twd: 100,
    source_currency: 'CNY', source_amount: '1.00', source_exchange_rate: '1',
  });
  assert.ok(db.prepare('pragma table_info(statements)').all().some((row) => row.name === 'snapshot_json'));
  assert.ok(db.prepare('pragma table_info(purchases)').all().some((row) => row.name === 'source_doc_no'));
  assert.equal(db.prepare("select name from sqlite_master where type='table' and name='inventory_adjustments'").get().name, 'inventory_adjustments');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
});

test('foreign keys are enforced', () => {
  const db = openDb();
  assert.throws(() => {
    db.prepare("insert into purchase_items (purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_milli) values (999, 999, 1, 'pcs', 1, 1, 1)").run();
  });
});

test('nextDocNo increments per day and resets on new day', () => {
  const db = openDb();
  assert.equal(nextDocNo(db, 'purchase', '2026-12-03'), 'P20261203-001');
  assert.equal(nextDocNo(db, 'purchase', '2026-12-03'), 'P20261203-002');
  assert.equal(nextDocNo(db, 'purchase', '2026-12-04'), 'P20261204-001');
  assert.equal(nextDocNo(db, 'sale', '2026-12-03'), 'S20261203-001');
  assert.equal(nextDocNo(db, 'adjustment', '2026-12-03'), 'A20261203-001');
});

test('tx rolls back on throw', () => {
  const db = openDb();
  assert.throws(() => tx(db, () => {
    db.prepare("insert into settings (key, value) values ('a','1')").run();
    throw new Error('boom');
  }));
  assert.equal(db.prepare("select count(*) c from settings where key='a'").get().c, 0);
});

test('writeAudit stores before/after as JSON and accepts null', () => {
  const db = openDb();
  writeAudit(db, { action: 'delete', table: 'sales', recordId: 7, before: { total: 100 }, after: null });
  const row = db.prepare('select * from audit_log').get();
  assert.equal(row.record_id, 7);
  assert.deepEqual(JSON.parse(row.before_json), { total: 100 });
  assert.equal(row.after_json, null);
});

test('rejects incompatible old database version', () => {
  const db = openDb();
  // Simulate an old v1 database
  db.exec('PRAGMA user_version = 1');
  assert.throws(() => migrate(db), (err) => {
    assert.equal(err.code, 'CONFLICT');
    assert.match(err.message, /不相容|重建|版本/);
    return true;
  });
});
