// 示範資料種子：首次建立資料庫時灌入可重現的 demo 資料。
//
// 設計目標：
//   - 涵蓋「海外進口」（有匯率、關稅）與「本土進貨」（無關稅、有稅率）兩種模式
//   - 所有銷售價格皆高於進貨成本，確保毛利為正數，方便理解
//   - 走真實的 repo create 路徑，讓成本、毛利、庫存全部由正規計算路徑產出
//
// 資料量：5 商品、3 供應商、4 客戶、6 進貨、8 銷貨、2 份對帳單
// 日期範圍 2026-10-01 ~ 2026-11-25（避開 10-26 / 11-25 當期邊界）

import { createProduct } from './repo/products.mjs';
import { createParty } from './repo/parties.mjs';
import { createPurchase } from './repo/purchases.mjs';
import { createSale } from './repo/sales.mjs';
import { createStatement, setStatementStatus } from './repo/statements.mjs';
import { tx } from './db.mjs';

const DEMO_SEED_KEY = 'demo_seeded';

/** 若 settings 尚無 demo_seeded，則灌入示範資料並標記；否則 no-op。 */
export function seedIfEmpty(db) {
  const existing = db.prepare(
    "select value from settings where key = ?",
  ).get(DEMO_SEED_KEY);
  if (existing) return;

  tx(db, () => {
    seedData(db);
    db.prepare(
      'insert into settings (key, value) values (?, ?)',
    ).run(DEMO_SEED_KEY, '1');
  });
}

/** 灌入所有示範資料（在 tx() 內呼叫）。 */
function seedData(db) {
  // ═══════════════════════════════════════════════════════════════════════════
  // 商品（5）
  // ═══════════════════════════════════════════════════════════════════════════
  const products = [
    { name: 'O-Ring', spec: '20*2.4', material: 'NBR', price_unit: 'pcs', safety_stock: 200 },
    { name: 'Y-Ring', spec: '35*5',  material: 'FKM', price_unit: 'pcs', safety_stock: 50 },
    { name: 'Dust Seal', spec: '40*55*7', material: 'NBR', price_unit: 'pcs', safety_stock: 80 },
    { name: 'Piston Seal', spec: '50*60*10', material: 'PU', price_unit: 'pcs', safety_stock: 60 },
    { name: 'Gasket', spec: '60*80*3', material: 'Silicone', price_unit: 'pcs', safety_stock: 30 },
  ];
  const productIds = products.map((p) =>
    createProduct(db, { name: p.name, spec: p.spec, material: p.material, price_unit: p.price_unit, safety_stock: p.safety_stock }),
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 供應商（3）：1 家海外現付、2 家海外/本土月結
  // ═══════════════════════════════════════════════════════════════════════════
  const suppliers = [
    { name: '義烏五金有限公司',   payment_type: 'prepaid' },  // 海外，現付
    { name: '寧波橡膠製造廠',     payment_type: 'monthly' },  // 海外，月結
    { name: '廣州密封科技',       payment_type: 'monthly' },  // 本土，月結
  ];
  const supplierIds = suppliers.map((s) =>
    createParty(db, 'supplier', { name: s.name, payment_type: s.payment_type }),
  );

  // 客戶（4）：皆為月結
  const customers = [
    { name: '台中精密工業', payment_type: 'monthly' },
    { name: '高雄機械行',   payment_type: 'monthly' },
    { name: '台北五金行',   payment_type: 'monthly' },
    { name: '新竹電子',     payment_type: 'monthly' },
  ];
  const customerIds = customers.map((c) =>
    createParty(db, 'customer', { name: c.name, payment_type: c.payment_type }),
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 進貨（6）：涵蓋海外進口與本土進貨兩種模式
  //   海外進口：CNY 計價 × 匯率 = TWD 成本，可能有關稅
  //   本土進貨：無關稅，有稅率
  // ═══════════════════════════════════════════════════════════════════════════

  // ── P1：海外進口（有關稅）── 義烏五金，O-Ring
  //   CNY 80.00/個 × 匯率 4.35 = TWD 348.00/個
  //   關稅 100.00 + 運費 50.00 分攤到 500 個 ≈ +0.30/個
  //   總進貨成本 ≈ TWD 348.30/個
  createPurchase(db, {
    supplier_id: supplierIds[0], date: '2026-10-05', exchange_rate: 4.35,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 10000, freight_twd: 5000,
    items: [{ product_id: productIds[0], qty: 500, price_unit: 'pcs', unit_price_cny: 8000 }],
  });

  // ── P2：海外進口（無關稅，有運費）── 寧波橡膠，Y-Ring
  //   CNY 150.00/個 × 匯率 4.42 = TWD 663.00/個
  //   運費 80.00 分攤到 300 個 ≈ +0.27/個
  //   總進貨成本 ≈ TWD 663.27/個
  createPurchase(db, {
    supplier_id: supplierIds[1], date: '2026-10-15', exchange_rate: 4.42,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 8000,
    items: [{ product_id: productIds[1], qty: 300, price_unit: 'pcs', unit_price_cny: 15000 }],
  });

  // ── P3：海外進口（有關稅）── 義烏五金，Dust Seal
  //   CNY 30.00/個 × 匯率 4.40 = TWD 132.00/個
  //   關稅 80.00 + 運費 40.00 分攤到 200 個 ≈ +0.60/個
  //   總進貨成本 ≈ TWD 132.60/個
  createPurchase(db, {
    supplier_id: supplierIds[0], date: '2026-10-20', exchange_rate: 4.40,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 8000, freight_twd: 4000,
    items: [{ product_id: productIds[2], qty: 200, price_unit: 'pcs', unit_price_cny: 3000 }],
  });

  // ── P4：本土進貨（無關稅，有稅率）── 廣州密封科技，Piston Seal
  //   CNY 110.00/個 × 匯率 4.38 = TWD 481.80/個
  //   運費 60.00 分攤到 150 個 ≈ +0.40/個
  //   稅率 5%，稅額計入成本：(481.80 × 0.05) ≈ 24.09/個
  //   總進貨成本 ≈ TWD 506.29/個
  createPurchase(db, {
    supplier_id: supplierIds[2], date: '2026-10-28', exchange_rate: 4.38,
    tax_rate: 0.05, tax_in_cost: 1, customs_duty_twd: 0, freight_twd: 6000,
    items: [{ product_id: productIds[3], qty: 150, price_unit: 'pcs', unit_price_cny: 11000 }],
  });

  // ── P5：本土進貨（無關稅）── 廣州密封科技，Gasket
  //   CNY 130.00/個 × 匯率 4.40 = TWD 572.00/個
  //   無關稅無運費，稅額不計入成本
  //   總進貨成本 ≈ TWD 572.00/個
  createPurchase(db, {
    supplier_id: supplierIds[2], date: '2026-11-05', exchange_rate: 4.40,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productIds[4], qty: 250, price_unit: 'pcs', unit_price_cny: 13000 }],
  });

  // ── P6：11 月期海外進口── 寧波橡膠，O-Ring 補貨
  //   CNY 85.00/個 × 匯率 4.48 = TWD 378.80/個
  //   運費 30.00 分攤到 50 個 ≈ +0.60/個
  //   總進貨成本 ≈ TWD 379.40/個
  createPurchase(db, {
    supplier_id: supplierIds[1], date: '2026-11-10', exchange_rate: 4.48,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 3000,
    items: [{ product_id: productIds[0], qty: 50, price_unit: 'pcs', unit_price_cny: 8500 }],
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 銷貨（8）：售價皆高於進貨成本，確保毛利為正數
  // ═══════════════════════════════════════════════════════════════════════════

  // ── S1：O-Ring 銷售 ── 台中精密工業
  //   進貨成本 ≈ TWD 348.30/個，銷售 TWD 700.00/個 → 毛利 ≈ TWD 351.70/個
  createSale(db, {
    customer_id: customerIds[0], date: '2026-10-28', tax_rate: 0.05,
    items: [{ product_id: productIds[0], qty: 200, price_unit: 'pcs', unit_price_twd: 70000 }],
  });

  // ── S2：Y-Ring 銷售 ── 高雄機械行
  //   進貨成本 ≈ TWD 663.27/個，銷售 TWD 1,300.00/個 → 毛利 ≈ TWD 636.73/個
  createSale(db, {
    customer_id: customerIds[1], date: '2026-10-30', tax_rate: 0.05,
    items: [{ product_id: productIds[1], qty: 100, price_unit: 'pcs', unit_price_twd: 130000 }],
  });

  // ── S3：Dust Seal 銷售 ── 台北五金行
  //   進貨成本 ≈ TWD 132.60/個，銷售 TWD 400.00/個 → 毛利 ≈ TWD 267.40/個
  createSale(db, {
    customer_id: customerIds[2], date: '2026-11-05', tax_rate: 0.05,
    items: [{ product_id: productIds[2], qty: 50, price_unit: 'pcs', unit_price_twd: 40000 }],
  });

  // ── S4：Piston Seal 銷售 ── 新竹電子
  //   進貨成本 ≈ TWD 506.29/個，銷售 TWD 900.00/個 → 毛利 ≈ TWD 393.71/個
  createSale(db, {
    customer_id: customerIds[3], date: '2026-11-08', tax_rate: 0.05,
    items: [{ product_id: productIds[3], qty: 40, price_unit: 'pcs', unit_price_twd: 90000 }],
  });

  // ── S5：Gasket 銷售 ── 台中精密工業
  //   進貨成本 ≈ TWD 572.00/個，銷售 TWD 1,100.00/個 → 毛利 ≈ TWD 528.00/個
  createSale(db, {
    customer_id: customerIds[0], date: '2026-11-12', tax_rate: 0.05,
    items: [{ product_id: productIds[4], qty: 60, price_unit: 'pcs', unit_price_twd: 110000 }],
  });

  // ── S6：O-Ring 銷售（11 月期）── 高雄機械行
  //   使用 11 月新進貨的成本 ≈ TWD 379.40/個，銷售 TWD 750.00/個 → 毛利 ≈ TWD 370.60/個
  createSale(db, {
    customer_id: customerIds[1], date: '2026-11-18', tax_rate: 0.05,
    items: [{ product_id: productIds[0], qty: 80, price_unit: 'pcs', unit_price_twd: 75000 }],
  });

  // ── S7：Y-Ring 銷售（11 月期）── 台北五金行
  createSale(db, {
    customer_id: customerIds[2], date: '2026-11-20', tax_rate: 0.00,
    items: [{ product_id: productIds[1], qty: 30, price_unit: 'pcs', unit_price_twd: 130000 }],
  });

  // ── S8：Dust Seal 銷售（11 月期）── 新竹電子
  createSale(db, {
    customer_id: customerIds[3], date: '2026-11-24', tax_rate: 0.05,
    items: [{ product_id: productIds[2], qty: 40, price_unit: 'pcs', unit_price_twd: 42000 }],
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 對帳單（2 份）：10 月期與 11 月期
  // ═══════════════════════════════════════════════════════════════════════════

  // 10 月期對帳單（台中精密工業，已開立）
  const stmtOct = createStatement(db, {
    type: 'customer', party_id: customerIds[0],
    period_start: '2026-09-26', period_end: '2026-10-25',
    label: '2026-10 月結',
  });
  setStatementStatus(db, stmtOct, 'issued');

  // 11 月期對帳單（台中精密工業，草稿）
  const stmtNov = createStatement(db, {
    type: 'customer', party_id: customerIds[0],
    period_start: '2026-10-26', period_end: '2026-11-25',
    label: '2026-11 月結',
  });
  // 保持 draft 狀態，讓使用者可以體驗「開立」流程
}
