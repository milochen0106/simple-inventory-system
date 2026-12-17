// Sprint 12 驗收：M4 成本毫分精度（schema v14）。
//
// 手算案例（獨立驗算，金額帳單位：分；單位成本單位：毫分，1 分 = 1000 毫分）：
//  案例 A（會計實跑 5,062.5 分）：進貨 20 個 @5,000 分，運費 1,250 分
//    → 總成本 101,250 分，到岸單位成本 101250÷20 = 5,062.5 分 = 5,062,500 毫分
//    （舊整數分捨入為 5,063 分）。售出 20 個 @6,000 分：
//    成本 20×5,062.5 = 101,250 分（舊法 20×5,063 = 101,260，多 10 分），
//    毛利 120,000 − 101,250 = 18,750 分。
//  案例 B（低價品 NT$0.30 級距）：進貨 1,000 個 @29 分，運費 1,400 分
//    → 總成本 30,400 分，到岸 30.4 分 = 30,400 毫分 = NT$0.3040
//    （舊捨入 30 分）。售出 1,000 個 @35 分：成本 30,400、毛利 4,600 分
//    （舊法成本 30,000、毛利高估為 5,000）。售價 30 分 < 成本 30.4 分應觸發低於成本警示。
//  案例 C（存貨評價勾稽）：A 零件庫存 1 個、平均成本 5,062,500 毫分
//    → 存貨金額 half-up(5,062.5) = 5,063 分；B 零件庫存 333 個、平均成本
//    30,400 毫分 → 333×30.4 = 10,123.2 → 10,123 分；合計 15,186 分。
//    set = A×1 + B×2 → 組成本 5,062,500 + 2×30,400 = 5,123,300 毫分（不計入合計）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, openDb, SCHEMA_VERSION } from '../src/db.mjs';
import {
  costCentsFromMilli, fmtUnitCost, milliToCentsHalfUp, unitCostMilliFromTotal,
} from '../shared/domain.mjs';
import { createProduct, getProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase, getPurchase } from '../src/repo/purchases.mjs';
import { createSale, getSale } from '../src/repo/sales.mjs';
import { createReturn, getReturn } from '../src/repo/returns.mjs';
import { createInventoryAdjustment } from '../src/repo/inventory-adjustments.mjs';
import { detectAnomalies } from '../src/repo/controls.mjs';
import { inventoryValuation, inventoryValuationCsv } from '../src/repo/reports.mjs';
import { downgradeUnitCostColumns } from './auth-helper.mjs';

function setup() {
  const db = openDb();
  return {
    db,
    supplierId: createParty(db, 'supplier', { name: '供應商' }),
    customerId: createParty(db, 'customer', { name: '客戶' }),
  };
}

test('M4 domain helpers: milli conversion, aggregation half-up, NT$ 4-decimal display', () => {
  assert.equal(unitCostMilliFromTotal(101250, 20), 5062500); // 5062.5 分精確保留
  assert.equal(unitCostMilliFromTotal(30400, 1000), 30400); // 30.4 分
  assert.equal(unitCostMilliFromTotal(100, 3), 33333); // 33.333… 分 → 33333 毫分
  assert.equal(costCentsFromMilli(20, 5062500), 101250);
  assert.equal(costCentsFromMilli(1, 5062500), 5063); // 彙總才 half-up 至分
  assert.equal(costCentsFromMilli(333, 30400), 10123); // 10123.2 → 10123
  assert.equal(costCentsFromMilli(0.5, 30400), 15); // 15.2 → 15
  assert.equal(milliToCentsHalfUp(5062500), 5063);
  assert.equal(milliToCentsHalfUp(30400), 30);
  assert.equal(fmtUnitCost(30000), '0.3000');
  assert.equal(fmtUnitCost(30400), '0.3040');
  assert.equal(fmtUnitCost(5062500), '50.6250');
  assert.equal(fmtUnitCost(123456789), '1,234.5679'); // 顯示 half-up 至第 4 位
  assert.equal(fmtUnitCost(0), '0.0000');
});

test('M4 case A: landed 5062.5 cents kept exactly, sale cost and profit exact', () => {
  const { db, supplierId, customerId } = setup();
  const partId = createProduct(db, { name: 'B零件' });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas',
    customs_duty_twd: 0, freight_twd: 1250,
    items: [{ product_id: partId, qty: 20, price_unit: 'pcs', unit_price_twd: 5000 }],
  });
  assert.equal(getPurchase(db, purchase.id).items[0].landed_unit_cost_milli, 5062500);
  assert.equal(getProduct(db, partId).avg_cost_milli, 5062500);

  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: partId, qty: 20, price_unit: 'pcs', unit_price_twd: 6000 }],
  });
  const doc = getSale(db, sale.id);
  assert.equal(doc.header.cost_twd, 101250); // 舊整數分法為 101260
  assert.equal(doc.header.subtotal_twd - doc.header.cost_twd, 18750);
  db.close();
});

test('M4 case B: low-price NT$0.3040 part margin and below-cost anomaly', () => {
  const { db, supplierId, customerId } = setup();
  const partId = createProduct(db, { name: '低價油封' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas',
    customs_duty_twd: 0, freight_twd: 1400,
    items: [{ product_id: partId, qty: 1000, price_unit: 'pcs', unit_price_twd: 29 }],
  });
  assert.equal(getProduct(db, partId).avg_cost_milli, 30400);
  assert.equal(fmtUnitCost(getProduct(db, partId).avg_cost_milli), '0.3040');

  // 售價 30 分 < 成本 30.4 分：毫分比較須觸發（舊整數分成本 30 分不會觸發）。
  const anomalies = detectAnomalies(db, 'sale', {
    customer_id: customerId, date: '2026-12-02',
    items: [{ product_id: partId, qty: 1, price_unit: 'pcs', unit_price_twd: 30 }],
  }, { today: '2026-12-02' });
  const below = anomalies.find((a) => a.code === 'BELOW_COST');
  assert.ok(below, '應觸發 BELOW_COST');
  assert.equal(below.cost_milli, 30400);
  assert.match(below.message, /NT\$0\.3040/);

  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: partId, qty: 1000, price_unit: 'pcs', unit_price_twd: 35 }],
  });
  const doc = getSale(db, sale.id);
  assert.equal(doc.header.cost_twd, 30400);
  assert.equal(doc.header.subtotal_twd - doc.header.cost_twd, 4600); // 舊法高估為 5000
  db.close();
});

test('M4 case C: inventory valuation reconciles per product, set cost in milli', () => {
  const { db, supplierId } = setup();
  const aId = createProduct(db, { name: 'A零件' });
  const bId = createProduct(db, { name: 'B零件' });
  // 期初調整直接給毫分單位成本：A 1 個 @5062500、B 333 個 @30400。
  createInventoryAdjustment(db, {
    product_id: aId, date: '2026-12-01', qty_delta: 1, unit_cost_milli: 5062500, reason: 'opening',
  });
  createInventoryAdjustment(db, {
    product_id: bId, date: '2026-12-01', qty_delta: 333, unit_cost_milli: 30400, reason: 'opening',
  });
  const setId = createProduct(db, {
    name: '套件', product_type: 'set',
    components: [
      { component_product_id: aId, qty_per_set: 1 },
      { component_product_id: bId, qty_per_set: 2 },
    ],
  });
  void supplierId; void setId;

  const valuation = inventoryValuation(db);
  const partA = valuation.parts.find((r) => r.product_id === aId);
  const partB = valuation.parts.find((r) => r.product_id === bId);
  assert.deepEqual([partA.stock_qty, partA.avg_cost_milli, partA.value_twd], [1, 5062500, 5063]);
  assert.deepEqual([partB.stock_qty, partB.avg_cost_milli, partB.value_twd], [333, 30400, 10123]);
  assert.equal(valuation.total_value_twd, 5063 + 10123);
  assert.equal(valuation.total_value_twd,
    valuation.parts.reduce((sum, r) => sum + r.value_twd, 0));
  assert.equal(valuation.sets[0].set_cost_milli, 5123300);
  const csv = inventoryValuationCsv(db);
  assert.match(csv, /50\.6250/); // 平均成本 NT$ 4 位
  assert.match(csv, /0\.3040/);
  assert.match(csv, /51\.2330/); // 組成本 5123300 毫分 = NT$51.2330
  db.close();
});

test('M4 replay: backdated purchase recomputes average and sale snapshot in milli', () => {
  const { db, supplierId, customerId } = setup();
  const partId = createProduct(db, { name: '重播零件' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-05', import_mode: 'overseas',
    items: [{ product_id: partId, qty: 10, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-10', tax_rate: 0,
    items: [{ product_id: partId, qty: 3, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  assert.equal(getSale(db, sale.id).header.cost_twd, 300);
  // 補登較早進貨 10 個 @101 分（運費 5 分 → 到岸 101.5 分 = 101500 毫分）：
  // 重播平均 = (10×101500 + 10×100000) ÷ 20 = 100750 毫分；
  // 銷貨成本 = 3 × 100.75 = 302.25 → 302 分（舊整數分平均 101 → 303 分）。
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas', freight_twd: 5,
    items: [{ product_id: partId, qty: 10, price_unit: 'pcs', unit_price_twd: 101 }],
  });
  assert.equal(getProduct(db, partId).avg_cost_milli, 100750);
  assert.equal(getSale(db, sale.id).header.cost_twd, 302);
  db.close();
});

test('M4 set sale/return snapshots keep milli component costs', () => {
  const { db, supplierId, customerId } = setup();
  const aId = createProduct(db, { name: '零件A' });
  const bId = createProduct(db, { name: '零件B' });
  createInventoryAdjustment(db, {
    product_id: aId, date: '2026-12-01', qty_delta: 10, unit_cost_milli: 5062500, reason: 'opening',
  });
  createInventoryAdjustment(db, {
    product_id: bId, date: '2026-12-01', qty_delta: 10, unit_cost_milli: 30400, reason: 'opening',
  });
  const setId = createProduct(db, {
    name: '套件', product_type: 'set',
    components: [
      { component_product_id: aId, qty_per_set: 1 },
      { component_product_id: bId, qty_per_set: 2 },
    ],
  });
  void supplierId;
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 2, price_unit: 'set', unit_price_twd: 10000 }],
  });
  const saleDoc = getSale(db, sale.id);
  // 組成本 5123300 毫分；2 組成本 = 2×5123.3 = 10246.6 → 逐零件彙總：
  // A 2×5062.5=10125、B 4×30.4=121.6→122，合計 10247 分。
  assert.deepEqual(
    saleDoc.items[0].components.map((c) => [c.unit_cost_milli, c.cost_twd]),
    [[5062500, 10125], [30400, 122]],
  );
  assert.equal(saleDoc.header.cost_twd, 10247);

  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-03',
    original_doc_id: sale.id, items: [{ product_id: setId, qty: 1 }],
  });
  const retDoc = getReturn(db, ret.id);
  assert.deepEqual(
    retDoc.items[0].components.map((c) => c.unit_cost_milli),
    [5062500, 30400],
  );
  // 退 1 組：A 5062.5→5063、B 2×30.4=60.8→61，合計 5124 分。
  assert.equal(retDoc.header.cost_twd, 5124);
  db.close();
});

test('M4 migration v13->v14: x1000 exact, stock and valuation unchanged, idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-sprint12-mig-'));
  const file = join(dir, 'legacy.db');
  try {
    const seed = openDb(file);
    const supplierId = createParty(seed, 'supplier', { name: '供應商' });
    const customerId = createParty(seed, 'customer', { name: '客戶' });
    const lowId = createProduct(seed, { name: '低價品' });
    const partId = createProduct(seed, { name: '零件' });
    createPurchase(seed, {
      supplier_id: supplierId, date: '2026-12-01', import_mode: 'overseas',
      items: [
        { product_id: lowId, qty: 100, price_unit: 'pcs', unit_price_twd: 30 },
        { product_id: partId, qty: 10, price_unit: 'pcs', unit_price_twd: 5000 },
      ],
    });
    const setId = createProduct(seed, {
      name: '套件', product_type: 'set',
      components: [
        { component_product_id: lowId, qty_per_set: 2 },
        { component_product_id: partId, qty_per_set: 1 },
      ],
    });
    const sale = createSale(seed, {
      customer_id: customerId, date: '2026-12-02', tax_rate: 0,
      items: [{ product_id: setId, qty: 1, price_unit: 'set', unit_price_twd: 10000 }],
    });
    createReturn(seed, {
      type: 'sales_return', party_id: customerId, date: '2026-12-03',
      original_doc_id: sale.id, items: [{ product_id: setId, qty: 1 }],
    });
    createInventoryAdjustment(seed, {
      product_id: lowId, date: '2026-12-04', qty_delta: 5, unit_cost_milli: 30000, reason: 'count',
    });

    const before = inventoryValuation(seed);
    // 降回 v13 形狀（單位成本分、*_twd 欄位）後重開遷移。
    downgradeUnitCostColumns(seed);
    seed.exec('PRAGMA user_version = 13');
    seed.close();

    const db = openDb(file);
    assert.equal(SCHEMA_VERSION, 16); // v14 毫分後 Batch1 B組 v15（statement_id）、Batch2 B組 v16（跳票欄位）
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 16);
    assert.equal(getProduct(db, lowId).avg_cost_milli, 30000); // 30 分 ×1000
    assert.equal(getProduct(db, partId).avg_cost_milli, 5000000);
    const landed = db.prepare(
      'select landed_unit_cost_milli from purchase_items order by id',
    ).all().map((r) => Number(r.landed_unit_cost_milli));
    assert.deepEqual(landed, [30000, 5000000]);
    const saleComp = db.prepare(
      'select unit_cost_milli from sale_item_components order by id',
    ).all().map((r) => Number(r.unit_cost_milli));
    assert.deepEqual(saleComp, [30000, 5000000]);
    const retComp = db.prepare(
      'select unit_cost_milli from return_item_components order by id',
    ).all().map((r) => Number(r.unit_cost_milli));
    assert.deepEqual(retComp, [30000, 5000000]);
    assert.equal(Number(db.prepare(
      'select unit_cost_milli from inventory_adjustments',
    ).get().unit_cost_milli), 30000);
    // 逐商品庫存量與存貨總額遷移前後一致（捨入差 0）。
    const after = inventoryValuation(db);
    assert.deepEqual(
      after.parts.map((r) => [r.product_id, r.stock_qty, r.value_twd]),
      before.parts.map((r) => [r.product_id, r.stock_qty, r.value_twd]),
    );
    assert.equal(after.total_value_twd, before.total_value_twd);
    // 遷移鏈 v13→v14→v15→v16：稽核含 v13→v14 毫分紀錄（最新一筆為 v16）。
    const audit = db.prepare(
      "select note from audit_log where action = 'migrate' and note like '%v13→v14%' order by id desc",
    ).get();
    assert.match(audit.note, /v13→v14/);
    // 冪等：再次 migrate 不重複 ×1000。
    migrate(db);
    assert.equal(getProduct(db, lowId).avg_cost_milli, 30000);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M4 migration failure rolls back: overflow value leaves v13 database untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-sprint12-rollback-'));
  const file = join(dir, 'legacy.db');
  try {
    const seed = openDb(file);
    const partId = createProduct(seed, { name: '零件' });
    downgradeUnitCostColumns(seed);
    seed.prepare('update products set avg_cost_twd = ? where id = ?')
      .run(Number.MAX_SAFE_INTEGER, partId);
    seed.exec('PRAGMA user_version = 13');
    seed.close();

    assert.throws(() => openDb(file), /超出可精確轉換範圍/);
    const raw = new DatabaseSync(file);
    assert.equal(Number(raw.prepare('PRAGMA user_version').get().user_version), 13);
    const cols = raw.prepare('PRAGMA table_info(products)').all().map((r) => r.name);
    assert.ok(cols.includes('avg_cost_twd') && !cols.includes('avg_cost_milli'));
    assert.equal(Number(raw.prepare(
      'select avg_cost_twd from products where id = ?',
    ).get(partId).avg_cost_twd), Number.MAX_SAFE_INTEGER);
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
