// Sprint 7 review 修正回歸測試：商品/set/客戶價/CSV/遷移/前端純函式。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import {
  createProduct, findDuplicateGroups, getProduct, mergeProducts, updateProduct,
  normalizeProductKey,
} from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { createSale, deleteSale, getSale, updateSale } from '../src/repo/sales.mjs';
import { createReturn, deleteReturn, getReturn } from '../src/repo/returns.mjs';
import {
  deleteCustomerPrice, listCustomerPrices, resolveCustomerPrice,
  upsertCustomerPrice,
} from '../src/repo/customer-prices.mjs';
import { startServer } from '../server.mjs';
import { authedFetch, login, setupAdmin } from './auth-helper.mjs';
import * as domain from '../shared/domain.mjs';
import * as salesView from '../public/views/sales.js';
import * as productsView from '../public/views/products.js';
import * as returnsView from '../public/views/returns.js';

function setupSet() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  const a = createProduct(db, { name: 'A油封', sku: 'A-001' });
  const b = createProduct(db, { name: 'B油封', sku: 'B-002' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0,
    items: [
      { product_id: a, qty: 10, unit_price_twd: 10000 },
      { product_id: b, qty: 15, unit_price_twd: 5000 },
    ],
  });
  const setId = createProduct(db, {
    name: '尾舉 set', product_type: 'set', default_sale_price_twd: 50000,
    components: [
      { component_product_id: a, qty_per_set: 1 },
      { component_product_id: b, qty_per_set: 2 },
    ],
  });
  return { db, supplierId, customerId, a, b, setId };
}

// ---------- domain ----------

test('RF-00: mulDivHalfUp is exported and computes exact (a × b) ÷ divisor', () => {
  assert.equal(typeof domain.mulDivHalfUp, 'function');
  assert.equal(domain.mulDivHalfUp(5, 101, 10), 51); // 50.5 → 51
  assert.equal(domain.mulDivHalfUp(1, 1, 3), 0);
  assert.equal(domain.mulDivHalfUp(2, 1, 3), 1);
});

// ---------- products ----------

test('RF-01: updateProduct blocks part→set when referenced by a set component', () => {
  const db = openDb();
  const part = createProduct(db, { name: '被引用零件' });
  const set = createProduct(db, {
    name: '套件', product_type: 'set',
    components: [{ component_product_id: part, qty_per_set: 1 }],
  });
  assert.throws(
    () => updateProduct(db, part, { product_type: 'set' }),
    (err) => err.code === 'CONFLICT' && /set/.test(err.message),
  );
  assert.equal(getProduct(db, part).product_type, 'part');
  assert.equal(getProduct(db, set).components[0].component_product_id, part);
  // set 轉 part 且無交易/庫存時仍可（並清除組成）
  const emptySet = createProduct(db, {
    name: '空套件', product_type: 'set',
    components: [{ component_product_id: part, qty_per_set: 1 }],
  });
  // set 組成不可清空（v1.13.2 起與 UI 一致擋下），組成保持不變
  assert.throws(
    () => updateProduct(db, set, { components: [] }),
    (err) => err.code === 'BAD_REQUEST' && /至少設定一個組成零件/.test(err.message),
  );
  assert.equal(getProduct(db, set).components.length, 1);
  updateProduct(db, emptySet, { product_type: 'part' });
  assert.equal(getProduct(db, emptySet).product_type, 'part');
  assert.equal(getProduct(db, emptySet).components.length, 0);
  db.close();
});

test('RF-02: updateProduct components-only change bumps updated_at and writes audit', () => {
  const { db, a, b, setId } = setupSet();
  db.prepare("update products set updated_at = '2000-01-01T00:00:00.000Z' where id = ?").run(setId);
  const beforeAudit = Number(db.prepare(
    "select count(*) as c from audit_log where table_name = 'products' and action = 'update' and record_id = ?",
  ).get(setId).c);
  const after = updateProduct(db, setId, {
    components: [{ component_product_id: a, qty_per_set: 2 }, { component_product_id: b, qty_per_set: 1 }],
  });
  assert.notEqual(after.updated_at, '2000-01-01T00:00:00.000Z');
  assert.equal(after.components.length, 2);
  assert.equal(after.components[0].qty_per_set, 2);
  const afterAudit = Number(db.prepare(
    "select count(*) as c from audit_log where table_name = 'products' and action = 'update' and record_id = ?",
  ).get(setId).c);
  assert.equal(afterAudit, beforeAudit + 1);
  db.close();
});

test('RF-03: mergeProducts remaps set components, sale/return snapshots and customer prices', () => {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customer1 = createParty(db, 'customer', { name: '客戶一' });
  const customer2 = createParty(db, 'customer', { name: '客戶二' });
  const master = createProduct(db, { name: 'O-Ring', spec: '20*2.4', material: 'NBR', sku: 'OR-MASTER' });
  db.exec('DROP INDEX IF EXISTS idx_products_norm_key');
  const dupId = Number(db.prepare(`
    insert into products (name, spec, material, product_type, price_unit, safety_stock, stock_qty, avg_cost_milli, is_active, sku, norm_key)
    values ('O-Ring', '20*2.4', 'NBR', 'part', 'pcs', 0, 0, 0, 1, 'OR-DUP', ?)
  `).run(normalizeProductKey('O-Ring', '20*2.4', 'NBR')).lastInsertRowid);
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-01', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: master, qty: 10, unit_price_twd: 100 }],
  });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-02', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: dupId, qty: 5, unit_price_twd: 200 }],
  });
  const setId = createProduct(db, {
    name: '合併測試 set', product_type: 'set', default_sale_price_twd: 50000,
    components: [
      { component_product_id: master, qty_per_set: 1 },
      { component_product_id: dupId, qty_per_set: 2 },
    ],
  });
  upsertCustomerPrice(db, { customer_id: customer1, product_id: master, price_twd: 1000 });
  upsertCustomerPrice(db, { customer_id: customer1, product_id: dupId, price_twd: 2000 });
  upsertCustomerPrice(db, { customer_id: customer2, product_id: dupId, price_twd: 3000 });

  const sale = createSale(db, {
    customer_id: customer1, date: '2026-12-05', tax_rate: 0,
    items: [{ product_id: setId, qty: 1, price_unit: 'set', unit_price_twd: 50000 }],
  });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customer1, date: '2026-12-06',
    original_doc_id: sale.id, items: [{ product_id: setId, qty: 1 }],
  });

  const report = mergeProducts(db, master, [dupId]);
  assert.equal(report.total_qty_before, report.total_qty_after);
  assert.equal(getProduct(db, dupId).is_active, 0);

  // set 組成：A×1 + D×2 合併為 A×3
  const setAfter = getProduct(db, setId);
  assert.equal(setAfter.components.length, 1);
  assert.equal(setAfter.components[0].component_product_id, master);
  assert.equal(setAfter.components[0].qty_per_set, 3);

  // 銷貨快照合併，重播成本以合併後平均成本計：(10×100+5×200)÷15=133.333 分=133333 毫分，3 個成本 399.999→400 分
  const saleAfter = getSale(db, sale.id);
  assert.equal(saleAfter.items[0].components.length, 1);
  assert.equal(saleAfter.items[0].components[0].component_product_id, master);
  assert.equal(saleAfter.items[0].components[0].qty_per_set, 3);
  assert.equal(saleAfter.items[0].components[0].unit_cost_milli, 133333);
  assert.equal(saleAfter.items[0].components[0].cost_twd, 400);
  assert.equal(saleAfter.header.cost_twd, 400);

  // 退貨快照合併，原成本總額保留（100 + 400 = 500）
  const retAfter = getReturn(db, ret.id);
  assert.equal(retAfter.items[0].components.length, 1);
  assert.equal(retAfter.items[0].components[0].component_product_id, master);
  assert.equal(retAfter.items[0].components[0].qty_per_set, 3);
  assert.equal(retAfter.items[0].components[0].cost_twd, 500);
  assert.equal(retAfter.header.cost_twd, 500);

  // 客戶價：主檔已有者保留主檔，否則搬移
  const prices = listCustomerPrices(db, { product_id: master });
  assert.deepEqual(
    prices.map((p) => [p.customer_id, p.price_twd]).sort((x, y) => x[0] - y[0]),
    [[customer1, 1000], [customer2, 3000]],
  );
  assert.equal(listCustomerPrices(db, { product_id: dupId }).length, 0);
  assert.equal(findDuplicateGroups(db).length, 0);
  db.close();
});

test('RF-04: mergeProducts merges duplicate set with identical composition without doubling', () => {
  const db = openDb();
  const customer = createParty(db, 'customer', { name: '客戶' });
  const a = createProduct(db, { name: '零件A' });
  const b = createProduct(db, { name: '零件B' });
  const master = createProduct(db, {
    name: '重複套件', spec: 'S1', material: 'M1', product_type: 'set', sku: 'SET-MASTER',
    components: [
      { component_product_id: a, qty_per_set: 1 },
      { component_product_id: b, qty_per_set: 2 },
    ],
  });
  db.exec('DROP INDEX IF EXISTS idx_products_norm_key');
  const dupId = Number(db.prepare(`
    insert into products (name, spec, material, product_type, price_unit, safety_stock, stock_qty, avg_cost_milli, is_active, sku, norm_key)
    values ('重複套件', 'S1', 'M1', 'set', 'set', 0, 0, 0, 1, 'SET-DUP', ?)
  `).run(normalizeProductKey('重複套件', 'S1', 'M1')).lastInsertRowid);
  // 重複 set 組成與主檔完全相同（A×1、B×2）：合併保留主檔組成，不得翻倍為 A×2、B×4
  db.prepare('insert into set_components (set_product_id, component_product_id, qty_per_set) values (?, ?, ?)')
    .run(dupId, a, 1);
  db.prepare('insert into set_components (set_product_id, component_product_id, qty_per_set) values (?, ?, ?)')
    .run(dupId, b, 2);
  upsertCustomerPrice(db, { customer_id: customer, product_id: master, price_twd: 1000 });
  upsertCustomerPrice(db, { customer_id: customer, product_id: dupId, price_twd: 2000 });

  mergeProducts(db, master, [dupId]);
  const byComponent = new Map(
    getProduct(db, master).components.map((x) => [x.component_product_id, x.qty_per_set]),
  );
  assert.equal(byComponent.size, 2);
  assert.equal(byComponent.get(a), 1);
  assert.equal(byComponent.get(b), 2);
  assert.equal(getProduct(db, dupId).components.length, 0);
  assert.equal(getProduct(db, dupId).is_active, 0);
  assert.equal(listCustomerPrices(db, { product_id: master })[0].price_twd, 1000);
  assert.equal(listCustomerPrices(db, { product_id: dupId }).length, 0);
  assert.equal(findDuplicateGroups(db).length, 0);
  db.close();
});

test('RF-12: part merge after selling/returning 3 sets keeps return unit cost per piece', () => {
  // v1.13.1 審查重大 1 重現案例。手算：
  // 主檔進 20@100 分、重複進 20@200 分；set 組成主檔×1＋重複×2；賣 3 組、退 3 組。
  // 退貨快照成本 = 3組×1×100 + 3組×2×200 = 1500 分，總個數 3組×3個/組 = 9 個，
  // 合併後單位成本 = 1500÷9 = 166.667 分 = 166667 毫分/個（舊公式漏除組數得 500 分）。
  // 重播：進貨後平均 (20×100+20×200)/40 = 150 分、庫存 40；銷貨 9 個平均不變、庫存 31；
  // 退貨 9 個@166667 毫分回補 → 平均 (31×150000+9×166667)/40 = 153750 毫分（153.75 分，約 150），庫存 40。
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  const master = createProduct(db, { name: 'O-Ring', spec: '20*2.4', material: 'NBR', sku: 'OR-MASTER' });
  db.exec('DROP INDEX IF EXISTS idx_products_norm_key');
  const dupId = Number(db.prepare(`
    insert into products (name, spec, material, product_type, price_unit, safety_stock, stock_qty, avg_cost_milli, is_active, sku, norm_key)
    values ('O-Ring', '20*2.4', 'NBR', 'part', 'pcs', 0, 0, 0, 1, 'OR-DUP', ?)
  `).run(normalizeProductKey('O-Ring', '20*2.4', 'NBR')).lastInsertRowid);
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-01', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: master, qty: 20, unit_price_twd: 100 }],
  });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-02', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: dupId, qty: 20, unit_price_twd: 200 }],
  });
  const setId = createProduct(db, {
    name: '合併退貨 set', product_type: 'set', default_sale_price_twd: 50000,
    components: [
      { component_product_id: master, qty_per_set: 1 },
      { component_product_id: dupId, qty_per_set: 2 },
    ],
  });
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-05', tax_rate: 0,
    items: [{ product_id: setId, qty: 3, price_unit: 'set', unit_price_twd: 50000 }],
  });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-06',
    original_doc_id: sale.id, items: [{ product_id: setId, qty: 3 }],
  });

  const report = mergeProducts(db, master, [dupId]);
  assert.equal(report.total_qty_before, report.total_qty_after);
  const masterAfter = getProduct(db, master);
  assert.equal(masterAfter.stock_qty, 40);
  assert.equal(masterAfter.avg_cost_milli, 153750);
  assert.ok(Math.abs(masterAfter.avg_cost_milli - 150000) <= 5000, '平均成本應約 150 分');

  // 零件合併時 set 內同零件相加保留：主檔×1＋重複×2 = 主檔×3
  const setAfter = getProduct(db, setId);
  assert.equal(setAfter.components.length, 1);
  assert.equal(setAfter.components[0].component_product_id, master);
  assert.equal(setAfter.components[0].qty_per_set, 3);

  const saleAfter = getSale(db, sale.id);
  assert.equal(saleAfter.items[0].components.length, 1);
  assert.equal(saleAfter.items[0].components[0].qty_per_set, 3);
  assert.equal(saleAfter.items[0].components[0].unit_cost_milli, 150000); // 150 分
  assert.equal(saleAfter.items[0].components[0].cost_twd, 1350);

  const retAfter = getReturn(db, ret.id);
  assert.equal(retAfter.items[0].components.length, 1);
  assert.equal(retAfter.items[0].components[0].component_product_id, master);
  assert.equal(retAfter.items[0].components[0].qty_per_set, 3);
  assert.equal(retAfter.items[0].components[0].unit_cost_milli, 166667);
  assert.equal(retAfter.items[0].components[0].cost_twd, 1500);
  assert.equal(retAfter.header.cost_twd, 1500);
  db.close();
});

test('RF-13: set merge with inconsistent composition returns 409 and leaves no partial changes', () => {
  const db = openDb();
  const customer = createParty(db, 'customer', { name: '客戶' });
  const a = createProduct(db, { name: '零件A' });
  const b = createProduct(db, { name: '零件B' });
  const master = createProduct(db, {
    name: '重複套件', spec: 'S1', material: 'M1', product_type: 'set', sku: 'SET-MASTER',
    components: [
      { component_product_id: a, qty_per_set: 1 },
      { component_product_id: b, qty_per_set: 2 },
    ],
  });
  db.exec('DROP INDEX IF EXISTS idx_products_norm_key');
  const insertDupSet = (sku, components) => {
    const id = Number(db.prepare(`
      insert into products (name, spec, material, product_type, price_unit, safety_stock, stock_qty, avg_cost_milli, is_active, sku, norm_key)
      values ('重複套件', 'S1', 'M1', 'set', 'set', 0, 0, 0, 1, ?, ?)
    `).run(sku, normalizeProductKey('重複套件', 'S1', 'M1')).lastInsertRowid);
    for (const [componentId, qty] of components) {
      db.prepare('insert into set_components (set_product_id, component_product_id, qty_per_set) values (?, ?, ?)')
        .run(id, componentId, qty);
    }
    return id;
  };
  const sameDup = insertDupSet('SET-DUP-SAME', [[a, 1], [b, 2]]);
  const diffDup = insertDupSet('SET-DUP-DIFF', [[a, 1], [b, 3]]);
  upsertCustomerPrice(db, { customer_id: customer, product_id: sameDup, price_twd: 2000 });

  // 一致＋不一致同時合併：整批擋下，先處理的一致對象也不得留下半套變更
  assert.throws(
    () => mergeProducts(db, master, [sameDup, diffDup]),
    (err) => err.code === 'CONFLICT' && /組成不一致/.test(err.message),
  );
  assert.equal(getProduct(db, sameDup).is_active, 1);
  assert.equal(getProduct(db, diffDup).is_active, 1);
  assert.equal(getProduct(db, sameDup).components.length, 2);
  assert.deepEqual(
    getProduct(db, master).components.map((x) => [x.component_product_id, x.qty_per_set]),
    [[a, 1], [b, 2]],
  );
  assert.equal(listCustomerPrices(db, { product_id: sameDup })[0].price_twd, 2000);
  assert.equal(listCustomerPrices(db, { product_id: master }).length, 0);
  assert.equal(findDuplicateGroups(db).length, 1);

  // 單獨合併組成一致者成功且不翻倍，客戶價搬移
  mergeProducts(db, master, [sameDup]);
  assert.deepEqual(
    getProduct(db, master).components.map((x) => [x.component_product_id, x.qty_per_set]),
    [[a, 1], [b, 2]],
  );
  assert.equal(getProduct(db, sameDup).is_active, 0);
  assert.equal(listCustomerPrices(db, { product_id: master })[0].price_twd, 2000);
  db.close();
});

test('RF-14: empty-composition set is rejected on create/update but legacy paths stay usable', () => {
  const db = openDb();
  const part = createProduct(db, { name: '零件A' });
  const isEmptySetError = (err) => err.code === 'BAD_REQUEST' && /至少設定一個組成零件/.test(err.message);

  // 建立：未帶組成、空陣列、price_unit=set 皆擋，且不留商品
  assert.throws(() => createProduct(db, { name: '空套件1', product_type: 'set' }), isEmptySetError);
  assert.throws(() => createProduct(db, { name: '空套件2', product_type: 'set', components: [] }), isEmptySetError);
  assert.throws(() => createProduct(db, { name: '空套件3', price_unit: 'set' }), isEmptySetError);
  assert.equal(Number(db.prepare("select count(*) as c from products where name like '空套件%'").get().c), 0);

  const setId = createProduct(db, {
    name: '正常套件', product_type: 'set',
    components: [{ component_product_id: part, qty_per_set: 1 }],
  });
  // 更新：清空組成擋下且組成不變；一般欄位更新不受影響
  assert.throws(() => updateProduct(db, setId, { components: [] }), isEmptySetError);
  assert.equal(getProduct(db, setId).components.length, 1);
  updateProduct(db, setId, { note: 'ok' });

  // part 轉 set：未帶組成或空組成擋下；帶組成可轉
  const plain = createProduct(db, { name: '散裝品' });
  assert.throws(() => updateProduct(db, plain, { product_type: 'set' }), isEmptySetError);
  assert.throws(() => updateProduct(db, plain, { product_type: 'set', components: [] }), isEmptySetError);
  assert.equal(getProduct(db, plain).product_type, 'part');
  updateProduct(db, plain, {
    product_type: 'set',
    components: [{ component_product_id: part, qty_per_set: 2 }],
  });
  assert.equal(getProduct(db, plain).product_type, 'set');

  // set 轉 part：不帶組成、或帶空陣列皆可，組成清除
  updateProduct(db, plain, { product_type: 'part' });
  assert.equal(getProduct(db, plain).components.length, 0);
  updateProduct(db, setId, { product_type: 'part', components: [] });
  assert.equal(getProduct(db, setId).product_type, 'part');
  assert.equal(getProduct(db, setId).components.length, 0);

  // 舊資料空 set：一般欄位可維護、補組成可儲存，但不可再存空組成
  const legacyId = Number(db.prepare(`
    insert into products (name, product_type, price_unit, safety_stock, stock_qty, avg_cost_milli, is_active, sku, norm_key)
    values ('舊空套件', 'set', 'set', 0, 0, 0, 1, 'LEGACY-SET', '舊空套件')
  `).run().lastInsertRowid);
  updateProduct(db, legacyId, { default_sale_price_twd: 1000, note: '維護中' });
  assert.throws(() => updateProduct(db, legacyId, { components: [] }), isEmptySetError);
  updateProduct(db, legacyId, { components: [{ component_product_id: part, qty_per_set: 1 }] });
  assert.equal(getProduct(db, legacyId).components.length, 1);
  db.close();
});

// ---------- sales / returns with sets ----------

test('RF-05: updateSale and deleteSale on set items recompute component snapshots and stock', () => {
  const { db, customerId, a, b, setId } = setupSet();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 2, price_unit: 'set', unit_price_twd: 50000 }],
  });
  assert.equal(getProduct(db, a).stock_qty, 8);
  assert.equal(getProduct(db, b).stock_qty, 11);

  updateSale(db, sale.id, {
    items: [{ product_id: setId, qty: 1, price_unit: 'set', unit_price_twd: 50000 }],
  });
  let doc = getSale(db, sale.id);
  assert.equal(doc.items[0].qty, 1);
  assert.equal(doc.items[0].components.length, 2);
  assert.equal(getProduct(db, a).stock_qty, 9);
  assert.equal(getProduct(db, b).stock_qty, 13);
  assert.equal(doc.header.cost_twd, 20000); // 1 組 = A×1(10000) + B×2(10000)

  // 改為臨時組成 A×2、B×1
  updateSale(db, sale.id, {
    items: [{
      product_id: setId, qty: 1, price_unit: 'set', unit_price_twd: 50000,
      components: [
        { component_product_id: a, qty_per_set: 2 },
        { component_product_id: b, qty_per_set: 1 },
      ],
    }],
  });
  doc = getSale(db, sale.id);
  assert.deepEqual(
    doc.items[0].components.map((x) => [x.component_product_id, x.qty_per_set]),
    [[a, 2], [b, 1]],
  );
  assert.equal(getProduct(db, a).stock_qty, 8);
  assert.equal(getProduct(db, b).stock_qty, 14);
  assert.equal(doc.header.cost_twd, 25000); // 2×10000 + 1×5000

  deleteSale(db, sale.id);
  assert.equal(getProduct(db, a).stock_qty, 10);
  assert.equal(getProduct(db, b).stock_qty, 15);
  assert.equal(db.prepare('select count(*) as c from sale_item_components').get().c, 0);
  db.close();
});

test('RF-06: deleteReturn on a set sales return restores component stock to the sold state', () => {
  const { db, customerId, a, b, setId } = setupSet();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 3, price_unit: 'set', unit_price_twd: 50000 }],
  });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: sale.id, items: [{ product_id: setId, qty: 1 }],
  });
  assert.equal(getProduct(db, a).stock_qty, 8);
  assert.equal(getProduct(db, b).stock_qty, 11);
  deleteReturn(db, ret.id);
  assert.equal(getProduct(db, a).stock_qty, 7);
  assert.equal(getProduct(db, b).stock_qty, 9);
  assert.equal(db.prepare('select count(*) as c from return_item_components').get().c, 0);
  db.close();
});

test('RF-07: sales return uses the original sale snapshot even with temporary composition', () => {
  const { db, customerId, a, b, setId } = setupSet();
  // 原始銷貨使用臨時組成 A×3（主檔為 A×1、B×2）
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{
      product_id: setId, qty: 2, price_unit: 'set', unit_price_twd: 50000,
      components: [{ component_product_id: a, qty_per_set: 3 }],
    }],
  });
  assert.equal(getProduct(db, a).stock_qty, 4);
  assert.equal(getProduct(db, b).stock_qty, 15);
  // 事後修改主檔組成也不影響原快照
  updateProduct(db, setId, { components: [{ component_product_id: b, qty_per_set: 4 }] });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: sale.id, items: [{ product_id: setId, qty: 2 }],
  });
  assert.equal(getProduct(db, a).stock_qty, 10);
  assert.equal(getProduct(db, b).stock_qty, 15);
  const doc = getReturn(db, ret.id);
  assert.deepEqual(
    doc.items[0].components.map((x) => [x.component_product_id, x.qty_per_set]),
    [[a, 3]],
  );
  assert.equal(doc.header.cost_twd, 60000); // 2 組 × 3 個 × 10000 分
  db.close();
});

test('RF-08: return quantity aggregation rejects over-return across lines and across returns', () => {
  const { db, customerId, a, b, setId } = setupSet();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 3, price_unit: 'set', unit_price_twd: 50000 }],
  });
  // 同一張退貨單同商品兩列合計 4 > 原單 3
  assert.throws(
    () => createReturn(db, {
      type: 'sales_return', party_id: customerId, date: '2026-12-03',
      original_doc_id: sale.id,
      items: [{ product_id: setId, qty: 2 }, { product_id: setId, qty: 2 }],
    }),
    (err) => err.code === 'BAD_REQUEST' && /超過可退數量/.test(err.message),
  );
  const r1 = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: sale.id, items: [{ product_id: setId, qty: 1 }],
  });
  const r2 = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-04',
    original_doc_id: sale.id, items: [{ product_id: setId, qty: 2 }],
  });
  assert.ok(r1.id && r2.id);
  assert.throws(
    () => createReturn(db, {
      type: 'sales_return', party_id: customerId, date: '2026-12-05',
      original_doc_id: sale.id, items: [{ product_id: setId, qty: 1 }],
    }),
    (err) => err.code === 'BAD_REQUEST' && /超過可退數量/.test(err.message),
  );
  assert.equal(getProduct(db, a).stock_qty, 10);
  assert.equal(getProduct(db, b).stock_qty, 15);
  db.close();
});

test('RF-09: backdated purchase replays and updates set sale snapshot cost', () => {
  const { db, supplierId, customerId, a, b, setId } = setupSet();
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: setId, qty: 2, price_unit: 'set', unit_price_twd: 50000 }],
  });
  // 賣出時平均成本 A=10000、B=5000 → 2 × (10000 + 2×5000) = 40000
  assert.equal(getSale(db, sale.id).header.cost_twd, 40000);
  // 補登較早進貨，拉高 A 平均成本到 15000
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-05', import_mode: 'local', tax_rate: 0,
    items: [{ product_id: a, qty: 10, unit_price_twd: 20000 }],
  });
  // 新平均成本 A = (10×10000 + 10×20000)/20 = 15000；2 組成本 = 2×(15000+10000) = 50000
  const doc = getSale(db, sale.id);
  assert.equal(getProduct(db, a).avg_cost_milli, 15000000); // 15000 分
  assert.equal(doc.items[0].components.find((c) => c.component_product_id === a).unit_cost_milli, 15000000);
  assert.equal(doc.items[0].components.find((c) => c.component_product_id === a).cost_twd, 30000);
  assert.equal(doc.header.cost_twd, 50000);
  db.close();
});

test('RF-10: purchase_return rejects set products (backend guard)', () => {
  const { db, supplierId, setId } = setupSet();
  assert.throws(
    () => createReturn(db, {
      type: 'purchase_return', party_id: supplierId, date: '2026-12-03',
      items: [{ product_id: setId, qty: 1 }],
    }),
    (err) => err.code === 'BAD_REQUEST' && /set/.test(err.message),
  );
  db.close();
});

// ---------- v11 migration rollback & report ----------

function v10Ddl() {
  return `
    CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, spec TEXT, material TEXT,
      price_unit TEXT NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs','set','100pcs')),
      units_per_set INTEGER, safety_stock REAL NOT NULL DEFAULT 0, stock_qty REAL NOT NULL DEFAULT 0,
      avg_cost_twd INTEGER NOT NULL DEFAULT 0, note TEXT, is_active INTEGER NOT NULL DEFAULT 1,
      sku TEXT, barcode TEXT, norm_key TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE suppliers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, contact TEXT, phone TEXT, mobile TEXT, fax TEXT,
      address TEXT, tax_id TEXT, payment_type TEXT NOT NULL DEFAULT 'monthly', note TEXT,
      is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, contact TEXT, phone TEXT, mobile TEXT, fax TEXT,
      address TEXT, tax_id TEXT, payment_type TEXT NOT NULL DEFAULT 'monthly', note TEXT,
      is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE purchases (id INTEGER PRIMARY KEY, doc_no TEXT NOT NULL UNIQUE, source_doc_no TEXT,
      supplier_id INTEGER NOT NULL, date TEXT NOT NULL, import_mode TEXT NOT NULL DEFAULT 'local',
      tax_rate REAL NOT NULL DEFAULT 0, tax_in_cost INTEGER NOT NULL DEFAULT 0,
      subtotal_twd INTEGER NOT NULL DEFAULT 0, tax_twd INTEGER NOT NULL DEFAULT 0, total_twd INTEGER NOT NULL DEFAULT 0,
      customs_duty_twd INTEGER NOT NULL DEFAULT 0, freight_twd INTEGER NOT NULL DEFAULT 0, total_cost_twd INTEGER NOT NULL DEFAULT 0,
      source_currency TEXT, source_amount TEXT, source_exchange_rate TEXT,
      paid INTEGER NOT NULL DEFAULT 0, paid_amount_twd INTEGER NOT NULL DEFAULT 0, paid_at TEXT,
      supplier_invoice_no TEXT, supplier_invoice_date TEXT, note TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE purchase_items (id INTEGER PRIMARY KEY, purchase_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
      qty REAL NOT NULL, price_unit TEXT NOT NULL DEFAULT 'pcs', units_per_set INTEGER,
      unit_price_twd INTEGER NOT NULL, amount_twd INTEGER NOT NULL, landed_unit_cost_twd INTEGER NOT NULL, note TEXT);
    CREATE TABLE sales (id INTEGER PRIMARY KEY, doc_no TEXT NOT NULL UNIQUE, source_doc_no TEXT,
      customer_id INTEGER NOT NULL, date TEXT NOT NULL, tax_rate REAL NOT NULL DEFAULT 0,
      subtotal_twd INTEGER NOT NULL DEFAULT 0, tax_twd INTEGER NOT NULL DEFAULT 0, total_twd INTEGER NOT NULL DEFAULT 0,
      cost_twd INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0,
      paid_amount_twd INTEGER NOT NULL DEFAULT 0, paid_at TEXT, note TEXT,
      invoice_no TEXT, invoice_date TEXT, invoice_status TEXT NOT NULL DEFAULT 'not_issued',
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE sale_items (id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
      qty REAL NOT NULL, price_unit TEXT NOT NULL DEFAULT 'pcs', units_per_set INTEGER,
      unit_price_twd INTEGER NOT NULL, amount_twd INTEGER NOT NULL, cost_twd INTEGER NOT NULL DEFAULT 0, note TEXT);
    CREATE TABLE returns (id INTEGER PRIMARY KEY, doc_no TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
      party_id INTEGER NOT NULL, date TEXT NOT NULL, original_doc_id INTEGER, reason TEXT,
      tax_rate REAL NOT NULL DEFAULT 0, subtotal_twd INTEGER NOT NULL DEFAULT 0, tax_twd INTEGER NOT NULL DEFAULT 0,
      total_twd INTEGER NOT NULL DEFAULT 0, cost_twd INTEGER NOT NULL DEFAULT 0,
      settlement TEXT NOT NULL DEFAULT 'pending', pending_amount_twd INTEGER NOT NULL DEFAULT 0,
      offset_payment_id INTEGER, allowance_no TEXT, allowance_date TEXT, note TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z');
    CREATE TABLE return_items (id INTEGER PRIMARY KEY, return_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
      qty REAL NOT NULL, price_unit TEXT NOT NULL DEFAULT 'pcs', units_per_set INTEGER,
      unit_price_twd INTEGER NOT NULL, amount_twd INTEGER NOT NULL,
      unit_cost_twd INTEGER NOT NULL DEFAULT 0, cost_twd INTEGER NOT NULL DEFAULT 0, note TEXT);
    CREATE TABLE payments (id INTEGER PRIMARY KEY, doc_type TEXT NOT NULL, doc_id INTEGER NOT NULL,
      amount_twd INTEGER NOT NULL, paid_date TEXT NOT NULL, method TEXT, note TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', created_by INTEGER);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE statements (id INTEGER PRIMARY KEY, type TEXT NOT NULL, party_id INTEGER NOT NULL,
      period_start TEXT NOT NULL, period_end TEXT NOT NULL, label TEXT NOT NULL, doc_no TEXT,
      status TEXT NOT NULL DEFAULT 'draft', issued_at TEXT, paid_at TEXT, note TEXT, snapshot_json TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT);
  `;
}

test('RF-11: v11 migration negative-stock replay failure rolls back and leaves planned report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint7-rf-mig-fail-'));
  const prev = process.env.INVENTORY_BACKUP_BASE_DIR;
  try {
    process.env.INVENTORY_BACKUP_BASE_DIR = dir;
    const file = join(dir, 'app.db');
    const raw = new DatabaseSync(file);
    raw.exec(v10Ddl());
    raw.exec(`
      INSERT INTO suppliers (id, name) VALUES (1, '供應商');
      INSERT INTO customers (id, name) VALUES (1, '客戶');
      INSERT INTO products (id, name, price_unit, stock_qty, avg_cost_twd, sku, norm_key)
        VALUES (1, '零件', 'pcs', 0, 0, 'SKU-000001', '零件');
      INSERT INTO purchases (id, doc_no, supplier_id, date, subtotal_twd, total_twd, total_cost_twd)
        VALUES (1, 'P20261201-001', 1, '2026-12-01', 500, 500, 500);
      INSERT INTO purchase_items (id, purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_twd)
        VALUES (1, 1, 1, 5, 'pcs', 100, 500, 100);
      INSERT INTO sales (id, doc_no, customer_id, date, subtotal_twd, total_twd, cost_twd)
        VALUES (1, 'S20261202-001', 1, '2026-12-02', 1000, 1000, 1000);
      INSERT INTO sale_items (id, sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd)
        VALUES (1, 1, 1, 10, 'pcs', 100, 1000, 1000);
      PRAGMA user_version = 10;
    `);
    raw.close();

    assert.throws(
      () => openDb(file),
      (err) => err.code === 'CONFLICT' && /庫存不足/.test(err.message),
    );

    const reportFiles = existsSync(join(dir, 'backups'))
      ? readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('migration-v11-deletions-'))
      : [];
    assert.equal(reportFiles.length, 1);
    const report = JSON.parse(readFileSync(join(dir, 'backups', reportFiles[0]), 'utf8'));
    assert.equal(report.status, 'planned');
    assert.equal(report.completed_at, null);
    assert.equal(report.schema_from, 10);
    assert.equal(report.schema_to, 11);

    const check = new DatabaseSync(file);
    try {
      assert.equal(Number(check.prepare('PRAGMA user_version').get().user_version), 10);
      const productCols = check.prepare('PRAGMA table_info(products)').all().map((c) => c.name);
      assert.ok(!productCols.includes('product_type'));
      assert.equal(
        check.prepare("select count(*) as c from sqlite_master where type='table' and name='set_components'").get().c,
        0,
      );
      assert.equal(Number(check.prepare('select count(*) as c from sales').get().c), 1);
      assert.equal(Number(check.prepare('select count(*) as c from purchase_items').get().c), 1);
      const setting = check.prepare("select value from settings where key = 'migration_v11_deletion_list'").get();
      assert.equal(setting, undefined);
    } finally {
      check.close();
    }
  } finally {
    if (prev === undefined) delete process.env.INVENTORY_BACKUP_BASE_DIR;
    else process.env.INVENTORY_BACKUP_BASE_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- HTTP: CSV set components / customer prices / migration deletions ----------

test('RF-20 HTTP: products CSV imports set components with parts listed after the set and exports them', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'sprint7-rf-csv-'));
  const { port, close } = await startServer({ dbFile: join(tmpDir, 'test.db'), port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  const { cookie } = await setupAdmin(baseUrl);
  const authFetch = authedFetch(cookie);
  try {
    const csv = [
      'sku,name,spec,material,product_type,default_sale_price_twd,components,safety_stock,note,is_active',
      'KIT-001,測試套件,,,set,50000,A-001:1;B-002:2.5,0,組合包,1',
      'A-001,零件A,,,part,1000,,10,,1',
      'B-002,零件B,,,part,2000,,5,,1',
    ].join('\n');
    const preview = await authFetch(`${baseUrl}/api/settings/csv/preview?type=products`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: csv,
    });
    assert.equal(preview.status, 200);
    const previewBody = await preview.json();
    assert.equal(previewBody.data.ready, 3, JSON.stringify(previewBody));
    assert.equal(previewBody.data.errors, 0, JSON.stringify(previewBody));

    const imp = await authFetch(`${baseUrl}/api/settings/csv/import?type=products&confirm=1`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: csv,
    });
    assert.equal(imp.status, 200);
    const impBody = await imp.json();
    assert.equal(impBody.data.imported, 3, JSON.stringify(impBody));
    assert.equal(impBody.data.errors.length, 0, JSON.stringify(impBody));

    const list = await (await authFetch(`${baseUrl}/api/products?includeInactive=true`)).json();
    const kit = list.data.find((p) => p.sku === 'KIT-001');
    assert.ok(kit);
    assert.equal(kit.product_type, 'set');
    assert.equal(kit.default_sale_price_twd, 50000);
    const detail = await (await authFetch(`${baseUrl}/api/products/${kit.id}`)).json();
    assert.deepEqual(
      detail.data.components.map((c) => [c.component_sku, c.qty_per_set]),
      [['A-001', 1], ['B-002', 2.5]],
    );

    // 匯出含 components 欄位與可解析格式
    const exp = await authFetch(`${baseUrl}/api/settings/csv/export?type=products`);
    assert.equal(exp.status, 200);
    const exportText = (await exp.text()).replace(/^\uFEFF/, '');
    const lines = exportText.split(/\r?\n/);
    const headers = lines[0].split(',');
    assert.ok(headers.includes('components'));
    const kitRow = lines.find((line) => line.startsWith('KIT-001,') || line.includes(',KIT-001,'));
    assert.ok(kitRow, '匯出應包含 KIT-001');
    const fields = kitRow.split(',');
    const componentsValue = fields[headers.indexOf('components')];
    assert.equal(componentsValue, 'A-001:1;B-002:2.5');

    // 錯誤驗證：零件不可有組成、未知 SKU、重複 SKU、非正數用量
    const bad = [
      'sku,name,product_type,components',
      'BAD-PART,壞零件,part,A-001:1',
      'BAD-KIT,壞套件,set,NO-SUCH:1',
      'BAD-KIT2,壞套件2,set,A-001:1;A-001:2',
      'BAD-KIT3,壞套件3,set,A-001:0',
      'BAD-KIT4,壞套件4,set,A-001:1.2345',
    ].join('\n');
    const badPreview = await authFetch(`${baseUrl}/api/settings/csv/preview?type=products`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: bad,
    });
    const badBody = await badPreview.json();
    assert.equal(badBody.data.ready, 0);
    assert.equal(badBody.data.errors, 5);
  } finally {
    await close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RF-21 HTTP: customer-prices validation and resolve endpoints', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'sprint7-rf-cp-'));
  const { port, close } = await startServer({ dbFile: join(tmpDir, 'test.db'), port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  const { cookie } = await setupAdmin(baseUrl);
  const authFetch = authedFetch(cookie);
  const postJson = (path, body) => authFetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const customer = (await (await postJson('/api/customers', { name: '客戶' })).json()).data.id;
    const product = (await (await postJson('/api/products', {
      name: '商品', default_sale_price_twd: 12000,
    })).json()).data.id;
    // 無客戶別價 → 帶預設價
    const resolveDefault = await (await authFetch(
      `${baseUrl}/api/customer-prices/resolve?customer_id=${customer}&product_id=${product}`,
    )).json();
    assert.equal(resolveDefault.data.price_twd, 12000);
    assert.equal(resolveDefault.data.source, 'default');

    // 非法售價 → 400
    for (const badPrice of [-1, 1.5, '100', null]) {
      const res = await postJson('/api/customer-prices', {
        customer_id: customer, product_id: product, price_twd: badPrice,
      });
      assert.equal(res.status, 400, `price_twd=${JSON.stringify(badPrice)} 應回 400`);
    }
    // 缺少/非法 ID → 400
    for (const badId of [{ product_id: product, price_twd: 100 }, { customer_id: customer, price_twd: 100 }, { customer_id: 'x', product_id: product, price_twd: 100 }]) {
      const res = await postJson('/api/customer-prices', { ...badId, price_twd: badId.price_twd });
      assert.equal(res.status, 400, JSON.stringify(badId));
    }
    // 不存在的客戶/商品 → 404
    assert.equal((await postJson('/api/customer-prices', { customer_id: 9999, product_id: product, price_twd: 100 })).status, 404);
    assert.equal((await postJson('/api/customer-prices', { customer_id: customer, product_id: 9999, price_twd: 100 })).status, 404);
    // resolve 缺參數 → 400
    assert.equal((await authFetch(`${baseUrl}/api/customer-prices/resolve?customer_id=${customer}`)).status, 400);

    // 正常 upsert + 覆寫 + resolve
    const up1 = await postJson('/api/customer-prices', { customer_id: customer, product_id: product, price_twd: 9000 });
    assert.equal(up1.status, 200);
    const up2 = await postJson('/api/customer-prices', { customer_id: customer, product_id: product, price_twd: 9500 });
    assert.equal(up2.status, 200);
    const rows = (await (await authFetch(`${baseUrl}/api/customer-prices?product_id=${product}`)).json()).data;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].price_twd, 9500);
    const resolved = (await (await authFetch(
      `${baseUrl}/api/customer-prices/resolve?customer_id=${customer}&product_id=${product}`,
    )).json()).data;
    assert.equal(resolved.price_twd, 9500);
    assert.equal(resolved.source, 'customer');

    // 刪除不存在 → 404
    assert.equal((await authFetch(`${baseUrl}/api/customer-prices/9999`, { method: 'DELETE' })).status, 404);
    assert.equal((await authFetch(`${baseUrl}/api/customer-prices/${rows[0].id}`, { method: 'DELETE' })).status, 200);
  } finally {
    await close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RF-22 HTTP: v11 deletions route returns list and enforces admin/operator roles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint7-rf-route-'));
  const file = join(dir, 'app.db');
  try {
    const raw = new DatabaseSync(file);
    raw.exec(v10Ddl());
    raw.exec(`
      INSERT INTO suppliers (id, name) VALUES (1, '供應商');
      INSERT INTO customers (id, name) VALUES (1, '客戶');
      INSERT INTO products (id, name, price_unit, stock_qty, avg_cost_twd, sku, norm_key) VALUES
        (1, '百個品', '100pcs', 0, 522, 'SKU-000001', '百個品'),
        (2, '零件', 'pcs', 0, 0, 'SKU-000002', '零件');
      INSERT INTO purchases (id, doc_no, supplier_id, date, subtotal_twd, total_twd, total_cost_twd)
        VALUES (1, 'P20261201-001', 1, '2026-12-01', 52200, 52200, 52200);
      INSERT INTO purchase_items (id, purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_twd)
        VALUES (1, 1, 1, 100, '100pcs', 52200, 52200, 522);
      INSERT INTO purchases (id, doc_no, supplier_id, date, subtotal_twd, total_twd, total_cost_twd)
        VALUES (2, 'P20261201-002', 1, '2026-12-01', 1000, 1000, 1000);
      INSERT INTO purchase_items (id, purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_twd)
        VALUES (2, 2, 2, 10, 'pcs', 100, 1000, 100);
      PRAGMA user_version = 10;
    `);
    raw.close();
    const migrated = openDb(file);
    migrated.close();

    const { port, close } = await startServer({ dbFile: file, port: 0, openBrowser: false });
    const baseUrl = `http://127.0.0.1:${port}`;
    const { cookie: adminCookie } = await setupAdmin(baseUrl);
    const adminFetch = authedFetch(adminCookie);
    try {
      const postJson = (path, body, cookie = adminCookie) => fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(body),
      });
      assert.equal((await postJson('/api/users', { username: 'operator', password: 'Operator1', role: 'operator' })).status, 200);
      assert.equal((await postJson('/api/users', { username: 'reader', password: 'Reader1234', role: 'reader' })).status, 200);
      const operatorCookie = (await login(baseUrl, 'operator', 'Operator1')).cookie;
      const readerCookie = (await login(baseUrl, 'reader', 'Reader1234')).cookie;

      const adminRes = await adminFetch(`${baseUrl}/api/migrations/v11/deletions`);
      assert.equal(adminRes.status, 200);
      const adminBody = await adminRes.json();
      assert.equal(adminBody.data.status, 'completed');
      assert.deepEqual(adminBody.data.deleted.purchases.map((d) => d.doc_no), ['P20261201-001']);

      const opRes = await fetch(`${baseUrl}/api/migrations/v11/deletions`, { headers: { Cookie: operatorCookie } });
      assert.equal(opRes.status, 200);
      assert.equal((await opRes.json()).data.status, 'completed');

      const readerRes = await fetch(`${baseUrl}/api/migrations/v11/deletions`, { headers: { Cookie: readerCookie } });
      assert.equal(readerRes.status, 403);

      const anonRes = await fetch(`${baseUrl}/api/migrations/v11/deletions`);
      assert.equal(anonRes.status, 401);
    } finally {
      await close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RF-23 HTTP: CSV empty-composition set is rejected and lowercase component SKU imports', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'sprint7-rf-csv-empty-'));
  const dbFile = join(tmpDir, 'test.db');
  // 模擬舊資料：既有零件 SKU 為小寫
  const seedDb = openDb(dbFile);
  const partId = createProduct(seedDb, { name: '零件A', sku: 'A-001' });
  seedDb.prepare('update products set sku = ? where id = ?').run('a-001', partId);
  seedDb.close();

  const { port, close } = await startServer({ dbFile, port: 0, openBrowser: false });
  const baseUrl = `http://127.0.0.1:${port}`;
  const { cookie } = await setupAdmin(baseUrl);
  const authFetch = authedFetch(cookie);
  try {
    const csv = [
      'sku,name,product_type,components',
      'KIT-001,小寫組成套件,set,a-001:2',
      'KIT-EMPTY,空組成套件,set,',
      'KIT-EMPTY2,空組成套件2,set,;',
      'B-002,零件B,part,',
    ].join('\n');
    const preview = await authFetch(`${baseUrl}/api/settings/csv/preview?type=products`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: csv,
    });
    assert.equal(preview.status, 200);
    const previewBody = await preview.json();
    assert.equal(previewBody.data.ready, 2, JSON.stringify(previewBody));
    assert.equal(previewBody.data.errors, 2, JSON.stringify(previewBody));

    const imp = await authFetch(`${baseUrl}/api/settings/csv/import?type=products&confirm=1`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: csv,
    });
    assert.equal(imp.status, 200);
    const impBody = await imp.json();
    assert.equal(impBody.data.imported, 2, JSON.stringify(impBody));
    assert.equal(impBody.data.errors.length, 2, JSON.stringify(impBody));

    const list = await (await authFetch(`${baseUrl}/api/products?includeInactive=true`)).json();
    const kit = list.data.find((p) => p.sku === 'KIT-001');
    assert.ok(kit, '小寫 SKU 組成應成功匯入');
    assert.ok(!list.data.some((p) => p.sku === 'KIT-EMPTY' || p.sku === 'KIT-EMPTY2'));
    const detail = await (await authFetch(`${baseUrl}/api/products/${kit.id}`)).json();
    assert.deepEqual(
      detail.data.components.map((c) => [c.component_product_id, c.qty_per_set]),
      [[partId, 2]],
    );

    // API 建立空組成 set 回 400；更新清空組成回 400
    const createEmpty = await authFetch(`${baseUrl}/api/products`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'API空套件', product_type: 'set', components: [] }),
    });
    assert.equal(createEmpty.status, 400);
    const clearComponents = await authFetch(`${baseUrl}/api/products/${kit.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ components: [] }),
    });
    assert.equal(clearComponents.status, 400);
  } finally {
    await close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------- frontend pure helpers ----------

test('RF-30: validateSaleForm validates set composition, aggregation and precision', () => {
  const base = { customer_id: 1, date: '2026-12-03' };
  // 缺組成
  const missing = salesView.validateSaleForm({
    ...base,
    items: [{ product_id: 99, qty: 1, price_unit: 'set', unit_price_twd: 1000, components: [] }],
  }, {});
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => /set 未定義組成零件/.test(e)));

  // set 與零件列合併計算同一零件需求：2 組 × 1.5 + 1 = 4 個
  const form = {
    ...base,
    items: [
      { product_id: 99, qty: 2, price_unit: 'set', unit_price_twd: 50000, components: [{ component_product_id: 1, qty_per_set: 1.5 }] },
      { product_id: 1, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 },
    ],
  };
  assert.equal(salesView.validateSaleForm(form, { 1: 4 }).ok, true);
  const short = salesView.validateSaleForm(form, { 1: 3.999 });
  assert.equal(short.ok, false);
  assert.ok(short.errors.some((e) => /庫存不足/.test(e)));

  // 超出千分位精度
  const precision = salesView.validateSaleForm({
    ...base,
    items: [{ product_id: 99, qty: 1, price_unit: 'set', unit_price_twd: 50000, components: [{ component_product_id: 1, qty_per_set: 0.0005 }] }],
  }, { 1: 100 });
  assert.equal(precision.ok, false);

  // 組成每組用量非法（>3 位小數）不應丟例外，而是回傳驗證錯誤
  const badDecimals = salesView.validateSaleForm({
    ...base,
    items: [{ product_id: 99, qty: 1, price_unit: 'set', unit_price_twd: 50000, components: [{ component_product_id: 1, qty_per_set: 1.2345 }] }],
  }, { 1: 100 });
  assert.equal(badDecimals.ok, false);
});

test('RF-31: sales pricing pure helpers (auto price eligibility, gross/net conversion, stale response guard)', () => {
  assert.equal(typeof salesView.shouldAutoPrice, 'function');
  assert.equal(typeof salesView.autoPriceInputValue, 'function');
  assert.equal(typeof salesView.canApplyPriceResponse, 'function');
  assert.equal(typeof salesView.formatSaleComponentsSnapshot, 'function');

  assert.equal(salesView.shouldAutoPrice({ product_id: 1, autoPriced: true, priceManual: false }), true);
  assert.equal(salesView.shouldAutoPrice({ product_id: 1, autoPriced: false, priceManual: false }), false); // 既有單載入
  assert.equal(salesView.shouldAutoPrice({ product_id: 1, autoPriced: true, priceManual: true }), false); // 手動覆寫
  assert.equal(salesView.shouldAutoPrice({ product_id: '', autoPriced: true, priceManual: false }), false);

  assert.equal(salesView.autoPriceInputValue({ price_twd: null }), '');
  assert.equal(salesView.autoPriceInputValue({ price_twd: 0 }), '0');
  assert.equal(salesView.autoPriceInputValue({ price_twd: 45000 }, { taxMode: 'net', taxRate: 0.05 }), '450');
  assert.equal(salesView.autoPriceInputValue({ price_twd: 45000 }, { taxMode: 'gross', taxRate: 0.05 }), '472.5');

  assert.equal(salesView.canApplyPriceResponse({
    seq: 2, latestSeq: 2, productId: 7, rowProductId: 7, customerId: '3', currentCustomerId: '3',
  }), true);
  assert.equal(salesView.canApplyPriceResponse({
    seq: 1, latestSeq: 2, productId: 7, rowProductId: 7, customerId: '3', currentCustomerId: '3',
  }), false);
  assert.equal(salesView.canApplyPriceResponse({
    seq: 1, latestSeq: 1, productId: 7, rowProductId: 8, customerId: '3', currentCustomerId: '3',
  }), false);
  assert.equal(salesView.canApplyPriceResponse({
    seq: 1, latestSeq: 1, productId: 7, rowProductId: 7, customerId: '3', currentCustomerId: '4',
  }), false);

  assert.equal(salesView.formatSaleComponentsSnapshot({
    price_unit: 'set',
    components: [
      { component_name: 'A油封', qty_per_set: 1 },
      { component_name: 'B油封', qty_per_set: 2 },
    ],
  }), 'A油封×1、B油封×2');
  assert.equal(salesView.formatSaleComponentsSnapshot({ price_unit: 'set', components: [] }), '');
  assert.equal(salesView.formatSaleComponentsSnapshot({ price_unit: 'pcs', components: [] }), '');
});

test('RF-32: product maintenance warning helper flags sets without components', () => {
  assert.equal(typeof productsView.isSetMissingComponents, 'function');
  assert.equal(productsView.isSetMissingComponents({ product_type: 'set', components: [] }), true);
  assert.equal(productsView.isSetMissingComponents({ product_type: 'set', components: [{ component_product_id: 1 }] }), false);
  assert.equal(productsView.isSetMissingComponents({ product_type: 'part', components: [] }), false);
});

test('RF-33: returns form pure helper blocks purchase_return rows that are sets', () => {
  assert.equal(typeof returnsView.validateReturnRowsForType, 'function');
  assert.equal(returnsView.validateReturnRowsForType('purchase_return', [
    { product_id: 1, product_type: 'part' }, { product_id: 2, product_type: 'set' },
  ]).ok, false);
  assert.equal(returnsView.validateReturnRowsForType('purchase_return', [
    { product_id: 1, product_type: 'part' },
  ]).ok, true);
  assert.equal(returnsView.validateReturnRowsForType('sales_return', [
    { product_id: 2, product_type: 'set' },
  ]).ok, true);
});
