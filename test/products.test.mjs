import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { AppError } from '../src/errors.mjs';
import {
  listProducts,
  getProduct,
  createProduct,
  updateProduct,
  deleteProduct,
} from '../src/repo/products.mjs';

let docSeq = 0;

function newProduct(db, overrides = {}) {
  return createProduct(db, {
    name: 'UN',
    spec: '27*35*5',
    material: 'PU',
    price_unit: 'pcs',
    safety_stock: 0,
    note: '',
    ...overrides,
  });
}

/** 直接插入供應商 / 進貨 / 明細，建立 purchase_items 引用。 */
function addPurchaseRef(db, productId, qty = 10) {
  const supplierId = db
    .prepare("insert into suppliers (name) values ('測試供應商')")
    .run().lastInsertRowid;
  // 舊 CNY 100 分 × 匯率 4.35 = 台幣 435 分/個。
  const purchaseId = db
    .prepare(
      `insert into purchases
         (doc_no, supplier_id, date, import_mode, subtotal_twd, tax_twd, total_twd, total_cost_twd)
       values (?, ?, '2026-12-03', 'overseas', ?, 0, ?, ?)`,
    )
    .run(`P-TEST-${++docSeq}`, supplierId, qty * 435, qty * 435, qty * 435).lastInsertRowid;
  db.prepare(
    `insert into purchase_items
       (purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_milli)
     values (?, ?, ?, 'pcs', 435, ?, 435)`,
  ).run(purchaseId, productId, qty, qty * 435);
}

test('createProduct then list finds it by spec or material substring', () => {
  const db = openDb();
  newProduct(db);
  newProduct(db, { name: 'O-Ring', spec: '20*30*4', material: 'NBR' });

  const bySpec = listProducts(db, { q: '27*35' });
  assert.equal(bySpec.length, 1);
  assert.equal(bySpec[0].name, 'UN');

  const byMaterial = listProducts(db, { q: 'PU' });
  assert.equal(byMaterial.length, 1);
  assert.equal(byMaterial[0].name, 'UN');

  const byName = listProducts(db, { q: 'O-Ring' });
  assert.equal(byName.length, 1);
  assert.equal(byName[0].spec, '20*30*4');

  const byMaterialFilter = listProducts(db, { material: 'NBR' });
  assert.equal(byMaterialFilter.length, 1);
  assert.equal(byMaterialFilter[0].name, 'O-Ring');
});

test('multi-token search matches across name and spec fields (油封 TC)', () => {
  const db = openDb();
  newProduct(db, { name: '油封', spec: 'TC 27*35*7', material: 'NBR' });
  newProduct(db, { name: '油封', spec: 'SC 20*30*4', material: 'NBR' });
  newProduct(db, { name: 'O-Ring', spec: 'TC 10*15*3', material: 'PU' });

  // 含空格完整品名：分詞後跨欄 AND，只命中品名與規格皆符合者。
  const both = listProducts(db, { q: '油封 TC' });
  assert.equal(both.length, 1);
  assert.equal(both[0].spec, 'TC 27*35*7');

  // 多重空白與前後空白正規化。
  assert.equal(listProducts(db, { q: '  油封   TC  ' }).length, 1);
  // 單詞行為不變。
  assert.equal(listProducts(db, { q: '油封' }).length, 2);
  assert.equal(listProducts(db, { q: 'TC' }).length, 2);
  // 任一詞不符合即無結果（AND 語意）。
  assert.equal(listProducts(db, { q: '油封 PU' }).length, 0);
});

test('new product defaults stock_qty=0 and avg_cost_milli=0', () => {
  const db = openDb();
  const id = newProduct(db);

  const [row] = listProducts(db);
  assert.equal(row.stock_qty, 0);
  assert.equal(row.avg_cost_milli, 0);

  const product = getProduct(db, id);
  assert.equal(product.stock_qty, 0);
  assert.equal(product.avg_cost_milli, 0);
});

test('stock display comes from product fields', () => {
  const db = openDb();
  const id = newProduct(db);
  db.prepare('update products set stock_qty = 12.5, avg_cost_milli = 4321 where id = ?').run(id);

  const row = getProduct(db, id);
  assert.equal(row.stock_qty, 12.5);
  assert.equal(row.avg_cost_milli, 4321);

  const [listed] = listProducts(db);
  assert.equal(listed.stock_qty, 12.5);
  assert.equal(listed.avg_cost_milli, 4321);
});

test('deleteProduct refuses when purchase_items reference it', () => {
  const db = openDb();
  const id = newProduct(db);
  addPurchaseRef(db, id, 10);

  assert.throws(
    () => deleteProduct(db, id),
    (err) => err instanceof AppError
      && err.code === 'CONFLICT'
      && /已有進貨紀錄/.test(err.message),
  );
  assert.equal(getProduct(db, id).id, id);
});

test('listProducts low=true returns only products whose stock < safety_stock', () => {
  const db = openDb();
  const low = newProduct(db, { name: '低庫存', spec: 'A', safety_stock: 10 });
  const healthy = newProduct(db, { name: '庫存足夠', spec: 'B', safety_stock: 5 });
  newProduct(db, { name: '零安全庫存', spec: 'C', safety_stock: 0 });
  db.prepare('update products set stock_qty = 100 where id = ?').run(healthy);

  const rows = listProducts(db, { low: true });
  assert.deepEqual(rows.map((r) => r.id), [low]);
  assert.equal(rows[0].stock_qty, 0);
});

test('createProduct validates name, price_unit and safety_stock', () => {
  const db = openDb();

  assert.throws(() => newProduct(db, { name: '   ' }), /品名不可空白/);
  assert.throws(() => newProduct(db, { price_unit: 'box' }), /pcs|set/);
  assert.throws(() => newProduct(db, { safety_stock: -1 }), /安全庫存/);
  assert.throws(() => newProduct(db, { safety_stock: Number.NaN }), /安全庫存/);
});

test('updateProduct supports partial updates and deactivation hides it by default', () => {
  const db = openDb();
  const id = newProduct(db, { name: '原名稱' });

  updateProduct(db, id, { name: '新名稱', is_active: 0 });
  const row = getProduct(db, id);
  assert.equal(row.name, '新名稱');
  assert.equal(row.is_active, 0);
  assert.equal(listProducts(db).length, 0);
  assert.equal(listProducts(db, { includeInactive: true }).length, 1);

  updateProduct(db, id, { is_active: 1 });
  assert.equal(listProducts(db).length, 1);
});

test('getProduct throws NOT_FOUND for an unknown id', () => {
  const db = openDb();
  assert.throws(
    () => getProduct(db, 999),
    (err) => err instanceof AppError && err.code === 'NOT_FOUND',
  );
});

test('deleteProduct removes a product with no references', () => {
  const db = openDb();
  const id = newProduct(db);

  deleteProduct(db, id);

  assert.throws(
    () => getProduct(db, id),
    (err) => err instanceof AppError && err.code === 'NOT_FOUND',
  );
});

test('product create, update, and delete audit full before/after values', () => {
  const db = openDb();
  const id = createProduct(db, { name: '稽核商品', spec: 'A-1' });
  updateProduct(db, id, { note: '盤點後更正' });
  deleteProduct(db, id);
  const events = db.prepare("select action, before_json, after_json from audit_log where table_name='products' order by id").all();
  assert.deepEqual(events.map((event) => event.action), ['create', 'update', 'delete']);
  assert.equal(JSON.parse(events[0].after_json).name, '稽核商品');
  assert.equal(JSON.parse(events[1].before_json).note, null);
  assert.equal(JSON.parse(events[1].after_json).note, '盤點後更正');
  assert.equal(JSON.parse(events[2].before_json).name, '稽核商品');
  assert.equal(events[2].after_json, null);
});

test('listProducts supports sort/dir whitelist and falls back to id', () => {
  const db = openDb();
  newProduct(db, { name: 'B品', spec: '1' });
  newProduct(db, { name: 'A品', spec: '2' });
  newProduct(db, { name: 'C品', spec: '3' });
  db.prepare("update products set stock_qty = 30 where name = 'A品'").run();
  db.prepare("update products set stock_qty = 10 where name = 'B品'").run();
  db.prepare("update products set stock_qty = 20 where name = 'C品'").run();

  assert.deepEqual(listProducts(db, { sort: 'name', dir: 'asc' }).map((r) => r.name), ['A品', 'B品', 'C品']);
  assert.deepEqual(listProducts(db, { sort: 'stock_qty', dir: 'desc' }).map((r) => r.stock_qty), [30, 20, 10]);
  // unknown sort falls back to default
  assert.deepEqual(listProducts(db, { sort: 'name;drop', dir: 'desc' }).map((r) => r.name), ['B品', 'A品', 'C品']);
});
