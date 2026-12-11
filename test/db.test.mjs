import test from 'node:test';
import assert from 'node:assert/strict';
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
  assert.ok(productCols.includes('avg_cost_twd'), 'missing products.avg_cost_twd');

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
  const db = openDb();
  db.prepare("insert into products (id, name) values (1, '產品')").run();
  db.prepare("insert into suppliers (id, name) values (1, '供應商')").run();
  db.prepare("insert into customers (id, name) values (1, '客戶')").run();
  db.prepare("insert into purchases (id, doc_no, supplier_id, date, exchange_rate) values (1, 'P1', 1, '2026-12-06', 1)").run();
  db.prepare("insert into purchase_items (purchase_id, product_id, qty, price_unit, unit_price_cny, amount_cny, landed_unit_cost_twd) values (1, 1, 1, 'pcs', 100, 100, 100)").run();
  db.prepare("insert into sales (id, doc_no, customer_id, date) values (1, 'S1', 1, '2026-12-06')").run();
  db.prepare("insert into sale_items (sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd) values (1, 1, 1, 'pcs', 200, 200, 100)").run();
  db.exec('PRAGMA user_version = 2');

  assert.doesNotThrow(() => migrate(db));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
  // v5（D7）：既有商品回填 SKU 與正規化鍵，並建立唯一索引
  const migrated = db.prepare('select sku, norm_key from products where id = 1').get();
  assert.equal(migrated.sku, 'SKU-000001');
  assert.equal(migrated.norm_key, '產品\u0000\u0000');
  assert.ok(db.prepare("select name from sqlite_master where type='index' and name='idx_products_sku'").get());
  assert.ok(db.prepare("select name from sqlite_master where type='index' and name='idx_products_norm_key'").get());
  assert.equal(db.prepare('select count(*) n from purchase_items').get().n, 1);
  assert.equal(db.prepare('select count(*) n from sale_items').get().n, 1);
  assert.ok(db.prepare('pragma table_info(statements)').all().some((row) => row.name === 'snapshot_json'));
  assert.ok(db.prepare('pragma table_info(purchases)').all().some((row) => row.name === 'source_doc_no'));
  assert.equal(db.prepare("select name from sqlite_master where type='table' and name='inventory_adjustments'").get().name, 'inventory_adjustments');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('foreign keys are enforced', () => {
  const db = openDb();
  assert.throws(() => {
    db.prepare("insert into purchase_items (purchase_id, product_id, qty, price_unit, unit_price_cny, amount_cny, landed_unit_cost_twd) values (999, 999, 1, 'pcs', 1, 1, 1)").run();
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
