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

/** 直接插入供應商 / 進貨 / 明細 / 批次，繞過尚未實作的進貨 repo。 */
function addStockLot(db, productId, qtyRemaining) {
  const supplierId = db
    .prepare("insert into suppliers (name) values ('測試供應商')")
    .run().lastInsertRowid;
  const purchaseId = db
    .prepare(
      `insert into purchases (doc_no, supplier_id, date, exchange_rate)
       values (?, ?, '2026-12-03', 4.35)`,
    )
    .run(`P-TEST-${++docSeq}`, supplierId).lastInsertRowid;
  const itemId = db
    .prepare(
      `insert into purchase_items
         (purchase_id, product_id, qty, price_unit, unit_price_cny, amount_cny, landed_unit_cost_twd)
       values (?, ?, ?, 'pcs', 100, 1000, 100)`,
    )
    .run(purchaseId, productId, qtyRemaining).lastInsertRowid;
  db.prepare(
    `insert into stock_lots
       (product_id, purchase_item_id, received_date, qty_in, qty_remaining, unit_cost_twd)
     values (?, ?, '2026-12-03', ?, ?, 100)`,
  ).run(productId, itemId, qtyRemaining, qtyRemaining);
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

test('stock_qty is 0 for a product with no lots', () => {
  const db = openDb();
  const id = newProduct(db);

  const [row] = listProducts(db);
  assert.equal(row.stock_qty, 0);
  assert.equal(getProduct(db, id).stock_qty, 0);
});

test('deleteProduct refuses when purchase_items reference it', () => {
  const db = openDb();
  const id = newProduct(db);
  addStockLot(db, id, 10);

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
  addStockLot(db, healthy, 100);

  const rows = listProducts(db, { low: true });
  assert.deepEqual(rows.map((r) => r.id), [low]);
  assert.equal(rows[0].stock_qty, 0);
});

test('createProduct validates name, price_unit and safety_stock', () => {
  const db = openDb();

  assert.throws(() => newProduct(db, { name: '   ' }), /品名不可空白/);
  assert.throws(() => newProduct(db, { price_unit: 'box' }), /pcs|100pcs/);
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
