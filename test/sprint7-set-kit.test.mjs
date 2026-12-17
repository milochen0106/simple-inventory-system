// Sprint 7 驗收測試：set 套件（SET-T1..T6）。金額單位台幣分，手算已驗證：
// 尾舉 set = A×1、B×2、C×1；庫存 A10/B15/C8 → 可組 min(10,7,8)=7；
// 賣 3 組 @50000 → 庫存 7/9/5、成本 3×(10000+2×5000+8000)=84000、金額 150000。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { createProduct, getProduct, updateProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase } from '../src/repo/purchases.mjs';
import { createSale, getSale } from '../src/repo/sales.mjs';
import { createReturn, getReturn } from '../src/repo/returns.mjs';
import { resolveCustomerPrice, upsertCustomerPrice } from '../src/repo/customer-prices.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerA = createParty(db, 'customer', { name: '客戶甲' });
  const customerB = createParty(db, 'customer', { name: '客戶乙' });
  const a = createProduct(db, { name: 'A油封', default_sale_price_twd: 12000 });
  const b = createProduct(db, { name: 'B油封' });
  const c = createProduct(db, { name: 'C油封' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: 0,
    items: [
      { product_id: a, qty: 10, unit_price_twd: 10000 },
      { product_id: b, qty: 15, unit_price_twd: 5000 },
      { product_id: c, qty: 8, unit_price_twd: 8000 },
    ],
  });
  const setId = createProduct(db, {
    name: '尾舉 set', product_type: 'set', default_sale_price_twd: 50000,
    components: [
      { component_product_id: a, qty_per_set: 1 },
      { component_product_id: b, qty_per_set: 2 },
      { component_product_id: c, qty_per_set: 1 },
    ],
  });
  return { db, supplierId, customerA, customerB, a, b, c, setId };
}

test('SET-T1: set components and buildable qty = 7', () => {
  const { db, a, setId } = setup();
  const set = getProduct(db, setId);
  assert.equal(set.product_type, 'set');
  assert.equal(set.price_unit, 'set');
  assert.equal(set.stock_qty, 0);
  assert.equal(set.buildable_qty, 7);
  assert.equal(set.component_summary, 'A油封×1、B油封×2、C油封×1');
  assert.deepEqual(set.components.map((x) => x.buildable_by_component), [10, 7, 8]);
  // 組成不可巢狀 set、不可含本身
  assert.throws(
    () => updateProduct(db, setId, { components: [{ component_product_id: setId, qty_per_set: 1 }] }),
    (err) => err.code === 'BAD_REQUEST',
  );
  const otherSet = createProduct(db, {
    name: '尾門 set', product_type: 'set',
    components: [{ component_product_id: a, qty_per_set: 1 }],
  });
  assert.throws(
    () => updateProduct(db, setId, { components: [{ component_product_id: otherSet, qty_per_set: 1 }] }),
    (err) => err.code === 'BAD_REQUEST' && /巢狀/.test(err.message),
  );
  db.close();
});

test('SET-T2: selling 3 sets deducts components, cost 84000, amount 150000', () => {
  const { db, customerB, a, b, c, setId } = setup();
  const sale = createSale(db, {
    customer_id: customerB, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 3, price_unit: 'set', unit_price_twd: 50000 }],
  });
  assert.equal(getProduct(db, a).stock_qty, 7);
  assert.equal(getProduct(db, b).stock_qty, 9);
  assert.equal(getProduct(db, c).stock_qty, 5);
  const doc = getSale(db, sale.id);
  assert.equal(doc.header.subtotal_twd, 150000);
  assert.equal(doc.header.cost_twd, 84000);
  assert.equal(doc.items[0].amount_twd, 150000);
  assert.equal(doc.items[0].cost_twd, 84000);
  assert.deepEqual(
    doc.items[0].components.map((x) => [x.component_product_id, x.qty_per_set, x.unit_cost_milli, x.cost_twd]),
    [[a, 1, 10000000, 30000], [b, 2, 5000000, 30000], [c, 1, 8000000, 24000]], // unit_cost 為毫分
  );
  assert.equal(getProduct(db, setId).buildable_qty, 4); // min(7, 4, 5)
  // 主檔組成事後修改不影響舊單快照
  updateProduct(db, setId, { components: [{ component_product_id: a, qty_per_set: 9 }] });
  assert.equal(getSale(db, sale.id).items[0].components.length, 3);
  assert.equal(getSale(db, sale.id).header.cost_twd, 84000);
  db.close();
});

test('SET-T3: customer price 45000 vs default 50000, pcs product too', () => {
  const { db, customerA, customerB, a, setId } = setup();
  // Sprint 10 F4：帶價依單據日取生效價，價格須於銷貨日（12-02）前生效。
  upsertCustomerPrice(db, { customer_id: customerA, product_id: setId, price_twd: 45000, effective_from: '2026-12-01' });
  upsertCustomerPrice(db, { customer_id: customerA, product_id: a, price_twd: 11000, effective_from: '2026-12-01' });
  assert.deepEqual(
    (({ price_twd, source }) => ({ price_twd, source }))(resolveCustomerPrice(db, customerA, setId)),
    { price_twd: 45000, source: 'customer' },
  );
  assert.deepEqual(
    (({ price_twd, source }) => ({ price_twd, source }))(resolveCustomerPrice(db, customerB, setId)),
    { price_twd: 50000, source: 'default' },
  );
  assert.equal(resolveCustomerPrice(db, customerA, a).price_twd, 11000);
  assert.equal(resolveCustomerPrice(db, customerB, a).price_twd, 12000);
  // 未給單價時銷貨自動帶入；手動給價可覆寫
  const saleA = createSale(db, {
    customer_id: customerA, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 1, price_unit: 'set' }],
  });
  assert.equal(getSale(db, saleA.id).items[0].unit_price_twd, 45000);
  const saleB = createSale(db, {
    customer_id: customerB, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 1, price_unit: 'set' }],
  });
  assert.equal(getSale(db, saleB.id).items[0].unit_price_twd, 50000);
  const salePcs = createSale(db, {
    customer_id: customerA, date: '2026-12-03', tax_rate: 0,
    items: [{ product_id: a, qty: 1, price_unit: 'pcs' }],
  });
  assert.equal(getSale(db, salePcs.id).items[0].unit_price_twd, 11000);
  db.close();
});

test('SET-T4: purchase of set rejected with BAD_REQUEST (HTTP 400)', () => {
  const { db, supplierId, setId } = setup();
  assert.throws(
    () => createPurchase(db, {
      supplier_id: supplierId, date: '2026-12-02',
      items: [{ product_id: setId, qty: 1, unit_price_twd: 50000 }],
    }),
    (err) => err.code === 'BAD_REQUEST' && /不可進貨/.test(err.message),
  );
  assert.throws(
    () => createPurchase(db, {
      supplier_id: supplierId, date: '2026-12-02',
      items: [{ product_id: setId, qty: 1, price_unit: '100pcs', unit_price_twd: 50000 }],
    }),
    (err) => err.code === 'BAD_REQUEST',
  );
  db.close();
});

test('SET-T5: returning 1 set restores components at snapshot cost', () => {
  const { db, customerB, a, b, c, setId } = setup();
  const sale = createSale(db, {
    customer_id: customerB, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 3, price_unit: 'set', unit_price_twd: 50000 }],
  });
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerB, date: '2026-12-04',
    original_doc_id: sale.id, items: [{ product_id: setId, qty: 1 }],
  });
  assert.equal(getProduct(db, a).stock_qty, 8); // 7+1
  assert.equal(getProduct(db, b).stock_qty, 11); // 9+2
  assert.equal(getProduct(db, c).stock_qty, 6); // 5+1
  const doc = getReturn(db, ret.id);
  assert.equal(doc.header.subtotal_twd, 50000);
  assert.equal(doc.header.cost_twd, 28000); // 10000+2×5000+8000
  assert.deepEqual(
    doc.items[0].components.map((x) => [x.component_product_id, x.qty_per_set, x.unit_cost_milli]),
    [[a, 1, 10000000], [b, 2, 5000000], [c, 1, 8000000]], // 毫分
  );
  db.close();
});

test('SET-T6: v11 migration deletes 100pcs docs with list, converts old set to pcs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint7-migrate-'));
  try {
    const file = join(dir, 'app.db');
    const raw = new DatabaseSync(file);
    raw.exec(`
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

      INSERT INTO suppliers (id, name) VALUES (1, '供應商');
      INSERT INTO customers (id, name) VALUES (1, '客戶');
      INSERT INTO products (id, name, price_unit, units_per_set, stock_qty, avg_cost_twd, sku, norm_key) VALUES
        (1, '百個品', '100pcs', NULL, 0, 522, 'SKU-000001', '百個品'),
        (2, '舊組品', 'set', 50, 400, 40, 'SKU-000002', '舊組品'),
        (3, '零件X', 'pcs', NULL, 7, 100, 'SKU-000003', '零件x');
      -- 100pcs 進貨（刪除）
      INSERT INTO purchases (id, doc_no, supplier_id, date, subtotal_twd, total_twd, total_cost_twd)
        VALUES (1, 'P20261201-001', 1, '2026-12-01', 52200, 52200, 52200);
      INSERT INTO purchase_items (id, purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_twd)
        VALUES (1, 1, 1, 100, '100pcs', 52200, 52200, 522);
      -- 100pcs 銷貨＋付款＋連結退貨（全刪除）
      INSERT INTO sales (id, doc_no, customer_id, date, subtotal_twd, total_twd, cost_twd, paid_amount_twd)
        VALUES (1, 'S20261202-001', 1, '2026-12-02', 80000, 80000, 52200, 80000);
      INSERT INTO sale_items (id, sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd)
        VALUES (1, 1, 1, 100, '100pcs', 80000, 80000, 52200);
      INSERT INTO payments (id, doc_type, doc_id, amount_twd, paid_date) VALUES (1, 'sale', 1, 80000, '2026-12-02');
      INSERT INTO returns (id, doc_no, type, party_id, date, original_doc_id, subtotal_twd, total_twd, cost_twd, settlement, offset_payment_id)
        VALUES (1, 'SR202612-001', 'sales_return', 1, '2026-12-03', 1, 8000, 8000, 5220, 'offset', 2);
      INSERT INTO return_items (id, return_id, product_id, qty, price_unit, unit_price_twd, amount_twd, unit_cost_twd, cost_twd)
        VALUES (1, 1, 1, 10, 'pcs', 800, 8000, 522, 5220);
      INSERT INTO payments (id, doc_type, doc_id, amount_twd, paid_date, method) VALUES (2, 'sale', 1, 8000, '2026-12-03', '退貨沖抵');
      -- 舊 set 進銷退（轉 pcs，金額不變）：進 500個@1750/組 amount17500、銷 120個@2500/組 amount6000、退 20個 amount1000
      INSERT INTO purchases (id, doc_no, supplier_id, date, subtotal_twd, total_twd, total_cost_twd, freight_twd)
        VALUES (2, 'P20261201-002', 1, '2026-12-01', 17500, 17500, 20000, 2500);
      INSERT INTO purchase_items (id, purchase_id, product_id, qty, price_unit, units_per_set, unit_price_twd, amount_twd, landed_unit_cost_twd)
        VALUES (2, 2, 2, 500, 'set', 50, 1750, 17500, 40);
      INSERT INTO sales (id, doc_no, customer_id, date, tax_rate, subtotal_twd, tax_twd, total_twd, cost_twd)
        VALUES (2, 'S20261202-002', 1, '2026-12-02', 0.05, 6000, 300, 6300, 4800);
      INSERT INTO sale_items (id, sale_id, product_id, qty, price_unit, units_per_set, unit_price_twd, amount_twd, cost_twd)
        VALUES (2, 2, 2, 120, 'set', 50, 2500, 6000, 4800);
      INSERT INTO returns (id, doc_no, type, party_id, date, original_doc_id, subtotal_twd, total_twd, cost_twd)
        VALUES (2, 'SR202612-002', 'sales_return', 1, '2026-12-04', 2, 1000, 1000, 800);
      INSERT INTO return_items (id, return_id, product_id, qty, price_unit, units_per_set, unit_price_twd, amount_twd, unit_cost_twd, cost_twd)
        VALUES (2, 2, 2, 20, 'set', 50, 2500, 1000, 40, 800);
      -- 一般 pcs 進銷（保留）
      INSERT INTO purchases (id, doc_no, supplier_id, date, subtotal_twd, total_twd, total_cost_twd)
        VALUES (3, 'P20261201-003', 1, '2026-12-01', 1000, 1000, 1000);
      INSERT INTO purchase_items (id, purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_twd)
        VALUES (3, 3, 3, 10, 'pcs', 100, 1000, 100);
      INSERT INTO sales (id, doc_no, customer_id, date, subtotal_twd, total_twd, cost_twd)
        VALUES (3, 'S20261202-003', 1, '2026-12-02', 600, 600, 300);
      INSERT INTO sale_items (id, sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd)
        VALUES (3, 3, 3, 3, 'pcs', 200, 600, 300);
      PRAGMA user_version = 10;
    `);
    raw.close();

    const db = openDb(file);
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 15);
    // 100pcs 單據與連結退貨/付款刪除
    assert.deepEqual(db.prepare('select doc_no from purchases order by id').all().map((r) => r.doc_no),
      ['P20261201-002', 'P20261201-003']);
    assert.deepEqual(db.prepare('select doc_no from sales order by id').all().map((r) => r.doc_no),
      ['S20261202-002', 'S20261202-003']);
    assert.deepEqual(db.prepare('select doc_no from returns order by id').all().map((r) => r.doc_no),
      ['SR202612-002']);
    assert.equal(Number(db.prepare('select count(*) as c from payments').get().c), 0);
    // 舊 set 明細轉 pcs：qty 不變、單價=金額÷qty、金額不變
    const pi = db.prepare('select * from purchase_items where id = 2').get();
    assert.equal(pi.price_unit, 'pcs');
    assert.equal(pi.qty, 500);
    assert.equal(pi.unit_price_twd, 35);
    assert.equal(pi.amount_twd, 17500);
    const si = db.prepare('select * from sale_items where id = 2').get();
    assert.equal(si.price_unit, 'pcs');
    assert.equal(si.qty, 120);
    assert.equal(si.unit_price_twd, 50);
    assert.equal(si.amount_twd, 6000);
    const ri = db.prepare('select * from return_items where id = 2').get();
    assert.equal(ri.price_unit, 'pcs');
    assert.equal(ri.unit_price_twd, 50);
    assert.equal(ri.amount_twd, 1000);
    // 商品轉 part、庫存重播：舊組品 500-120+20=400 avg40；零件X 10-3=7
    const oldSet = getProduct(db, 2);
    assert.equal(oldSet.product_type, 'part');
    assert.equal(oldSet.stock_qty, 400);
    assert.equal(oldSet.avg_cost_milli, 40000); // 遷移前 40 分 ×1000
    assert.equal(getProduct(db, 3).stock_qty, 7);
    assert.equal(getProduct(db, 1).product_type, 'part');
    // 刪除清單：settings + 檔案 + 備份
    const list = JSON.parse(db.prepare(
      "select value from settings where key = 'migration_v11_deletion_list'",
    ).get().value);
    assert.equal(list.status, 'completed');
    assert.equal(list.schema_from, 10);
    assert.deepEqual(list.deleted.purchases.map((d) => [d.doc_no, d.total_twd]), [['P20261201-001', 52200]]);
    assert.deepEqual(list.deleted.sales.map((d) => [d.doc_no, d.total_twd]), [['S20261202-001', 80000]]);
    assert.deepEqual(list.deleted.returns.map((d) => d.doc_no), ['SR202612-001']);
    assert.equal(list.deleted.payments_count, 2);
    assert.ok(list.report_file && existsSync(list.report_file));
    assert.ok(list.backup_file && existsSync(list.backup_file));
    const fileList = JSON.parse(readFileSync(list.report_file, 'utf8'));
    assert.equal(fileList.status, 'completed');
    assert.equal(fileList.deleted.sales[0].doc_no, 'S20261202-001');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
