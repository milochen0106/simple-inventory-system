// 示範資料種子：首次建立資料庫時灌入可重現的 demo 資料。
//
// 走真實的 repo create 路徑（createProduct / createParty / createPurchase / createSale），
// 讓成本、毛利、庫存全部由正規計算路徑產出，不手寫 SQL 插入。
//
// 資料量（spec §9）：8 商品、3 供應商、5 客戶、12 進貨、24 銷貨、1 份 11 月對帳單。
// 日期範圍 2026-10-01 ~ 2026-11-24（避開 10-26 / 11-25 當期邊界）。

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
  // ── 商品（8）──────────────────────────────────────────
  const products = [
    { name: 'UN 27*35*5', spec: 'UN', material: 'PU', price_unit: 'pcs', safety_stock: 100 },
    { name: 'O-Ring 20*2.4', spec: '20*2.4', material: 'NBR', price_unit: 'pcs', safety_stock: 200 },
    { name: 'Y-Ring 35*5', spec: '35*5', material: 'FKM', price_unit: 'pcs', safety_stock: 50 },
    { name: 'Dust Seal 40*55*7', spec: '40*55*7', material: 'NBR', price_unit: 'pcs', safety_stock: 80 },
    { name: 'Piston Seal 50*60*10', spec: '50*60*10', material: 'PU', price_unit: 'pcs', safety_stock: 60 },
    { name: 'Wiper Seal 25*35*7', spec: '25*35*7', material: 'EPDM', price_unit: 'pcs', safety_stock: 40 },
    { name: 'Gasket 60*80*3', spec: '60*80*3', material: 'Silicone', price_unit: 'pcs', safety_stock: 30 },
    { name: 'V-Seal 20', spec: '20', material: 'NBR', price_unit: 'pcs', safety_stock: 70 },
  ];
  const productIds = products.map((p) =>
    createProduct(db, { name: p.name, spec: p.spec, material: p.material, price_unit: p.price_unit, safety_stock: p.safety_stock }),
  );

  // ── 往來對象（3 供應商 + 5 客戶）──────────────────────
  const suppliers = [
    { name: '義烏五金有限公司', payment_type: 'prepaid' },
    { name: '寧波橡膠製造廠', payment_type: 'monthly' },
    { name: '廣州密封科技', payment_type: 'monthly' },
  ];
  const supplierIds = suppliers.map((s) =>
    createParty(db, 'supplier', { name: s.name, payment_type: s.payment_type }),
  );

  const customers = [
    { name: '台中精密工業', payment_type: 'monthly' },
    { name: '高雄機械行', payment_type: 'monthly' },
    { name: '台北五金行', payment_type: 'monthly' },
    { name: '新竹電子', payment_type: 'monthly' },
    { name: '桃園工具社', payment_type: 'monthly' },
  ];
  const customerIds = customers.map((c) =>
    createParty(db, 'customer', { name: c.name, payment_type: c.payment_type }),
  );

  // ── 進貨（12）─────────────────────────────────────────
  // 商品 0 (UN 27*35*5, PU)：3 批次，不同匯率 4.28 / 4.42 / 4.55，供應商 0 (prepaid)
  createPurchase(db, {
    supplier_id: supplierIds[0], date: '2026-10-05', exchange_rate: 4.28,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productIds[0], qty: 500, price_unit: '100pcs', unit_price_cny: 12000 }],
  });
  createPurchase(db, {
    supplier_id: supplierIds[0], date: '2026-10-15', exchange_rate: 4.42,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productIds[0], qty: 400, price_unit: '100pcs', unit_price_cny: 12000 }],
  });
  createPurchase(db, {
    supplier_id: supplierIds[0], date: '2026-10-25', exchange_rate: 4.55,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productIds[0], qty: 300, price_unit: '100pcs', unit_price_cny: 12000 }],
  });

  // 商品 1 (O-Ring 20*2.4, NBR)：庫存低於安全庫存 200，只進 100
  createPurchase(db, {
    supplier_id: supplierIds[1], date: '2026-10-08', exchange_rate: 4.35,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 10000, freight_twd: 5000,
    items: [{ product_id: productIds[1], qty: 100, price_unit: 'pcs', unit_price_cny: 8000 }],
  });

  // 商品 2 (Y-Ring 35*5, FKM)
  createPurchase(db, {
    supplier_id: supplierIds[1], date: '2026-10-10', exchange_rate: 4.35,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productIds[2], qty: 300, price_unit: '100pcs', unit_price_cny: 15000 }],
  });

  // 商品 3 (Dust Seal 40*55*7, NBR)
  createPurchase(db, {
    supplier_id: supplierIds[2], date: '2026-10-12', exchange_rate: 4.30,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 8000, freight_twd: 4000,
    items: [{ product_id: productIds[3], qty: 200, price_unit: 'pcs', unit_price_cny: 9000 }],
  });

  // 商品 4 (Piston Seal 50*60*10, PU)
  createPurchase(db, {
    supplier_id: supplierIds[2], date: '2026-10-18', exchange_rate: 4.38,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 6000,
    items: [{ product_id: productIds[4], qty: 150, price_unit: 'pcs', unit_price_cny: 11000 }],
  });

  // 商品 5 (Wiper Seal 25*35*7, EPDM)
  createPurchase(db, {
    supplier_id: supplierIds[1], date: '2026-10-20', exchange_rate: 4.33,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 3000,
    items: [{ product_id: productIds[5], qty: 400, price_unit: '100pcs', unit_price_cny: 7000 }],
  });

  // 商品 6 (Gasket 60*80*3, Silicone)
  createPurchase(db, {
    supplier_id: supplierIds[0], date: '2026-10-22', exchange_rate: 4.40,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productIds[6], qty: 250, price_unit: '100pcs', unit_price_cny: 13000 }],
  });

  // 商品 7 (V-Seal 20, NBR)
  createPurchase(db, {
    supplier_id: supplierIds[2], date: '2026-10-24', exchange_rate: 4.36,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 5000, freight_twd: 2000,
    items: [{ product_id: productIds[7], qty: 180, price_unit: 'pcs', unit_price_cny: 6000 }],
  });

  // 11 月期（10-26 之後）的進貨
  // 11 月期（10-26 之後）的進貨
  createPurchase(db, {
    supplier_id: supplierIds[2], date: '2026-11-10', exchange_rate: 4.48,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 3000,
    items: [{ product_id: productIds[1], qty: 50, price_unit: 'pcs', unit_price_cny: 8500 }],
  });
  createPurchase(db, {
    supplier_id: supplierIds[0], date: '2026-11-20', exchange_rate: 4.52,
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productIds[3], qty: 100, price_unit: 'pcs', unit_price_cny: 9500 }],
  });

  // ── 銷貨（24）──────────────────────────────────────────
  // 商品 0 銷貨：跨批次（從 10-05、10-15、10-25 三個批次各扣一些）
  createSale(db, {
    customer_id: customerIds[0], date: '2026-10-28', tax_rate: 0.05,
    items: [{ product_id: productIds[0], qty: 200, price_unit: 'pcs', unit_price_twd: 60000 }],
  });
  createSale(db, {
    customer_id: customerIds[1], date: '2026-11-05', tax_rate: 0.05,
    items: [{ product_id: productIds[0], qty: 250, price_unit: 'pcs', unit_price_twd: 60000 }],
  }); // 跨 2 個批次（10-15 剩 150 + 10-25 300）
  createSale(db, {
    customer_id: customerIds[2], date: '2026-11-12', tax_rate: 0.05,
    items: [{ product_id: productIds[0], qty: 100, price_unit: 'pcs', unit_price_twd: 60000 }],
  });
  createSale(db, {
    customer_id: customerIds[3], date: '2026-11-15', tax_rate: 0,
    items: [{ product_id: productIds[0], qty: 80, price_unit: 'pcs', unit_price_twd: 60000 }],
  }); // 跨批次

  // 商品 1 銷貨（庫存偏低）
  createSale(db, {
    customer_id: customerIds[0], date: '2026-10-30', tax_rate: 0.05,
    items: [{ product_id: productIds[1], qty: 30, price_unit: 'pcs', unit_price_twd: 12000 }],
  });

  // 商品 2 銷貨
  createSale(db, {
    customer_id: customerIds[1], date: '2026-10-20', tax_rate: 0,
    items: [{ product_id: productIds[2], qty: 100, price_unit: 'pcs', unit_price_twd: 45000 }],
  });
  createSale(db, {
    customer_id: customerIds[2], date: '2026-11-08', tax_rate: 0.05,
    items: [{ product_id: productIds[2], qty: 80, price_unit: 'pcs', unit_price_twd: 45000 }],
  }); // 跨批次（若有多批次）

  // 商品 3 銷貨
  createSale(db, {
    customer_id: customerIds[3], date: '2026-10-25', tax_rate: 0.05,
    items: [{ product_id: productIds[3], qty: 50, price_unit: 'pcs', unit_price_twd: 27000 }],
  });
  createSale(db, {
    customer_id: customerIds[4], date: '2026-11-18', tax_rate: 0,
    items: [{ product_id: productIds[3], qty: 40, price_unit: 'pcs', unit_price_twd: 27000 }],
  });

  // 商品 4 銷貨
  createSale(db, {
    customer_id: customerIds[0], date: '2026-10-22', tax_rate: 0.05,
    items: [{ product_id: productIds[4], qty: 40, price_unit: 'pcs', unit_price_twd: 33000 }],
  });
  createSale(db, {
    customer_id: customerIds[1], date: '2026-11-03', tax_rate: 0,
    items: [{ product_id: productIds[4], qty: 30, price_unit: 'pcs', unit_price_twd: 33000 }],
  });

  // 商品 5 銷貨
  createSale(db, {
    customer_id: customerIds[2], date: '2026-10-15', tax_rate: 0.05,
    items: [{ product_id: productIds[5], qty: 120, price_unit: 'pcs', unit_price_twd: 21000 }],
  });
  createSale(db, {
    customer_id: customerIds[3], date: '2026-11-14', tax_rate: 0,
    items: [{ product_id: productIds[5], qty: 100, price_unit: 'pcs', unit_price_twd: 21000 }],
  });

  // 商品 6 銷貨
  createSale(db, {
    customer_id: customerIds[4], date: '2026-10-29', tax_rate: 0.05,
    items: [{ product_id: productIds[6], qty: 60, price_unit: 'pcs', unit_price_twd: 39000 }],
  });
  createSale(db, {
    customer_id: customerIds[0], date: '2026-11-22', tax_rate: 0,
    items: [{ product_id: productIds[6], qty: 50, price_unit: 'pcs', unit_price_twd: 39000 }],
  });

  // 商品 7 銷貨
  createSale(db, {
    customer_id: customerIds[1], date: '2026-10-18', tax_rate: 0.05,
    items: [{ product_id: productIds[7], qty: 40, price_unit: 'pcs', unit_price_twd: 18000 }],
  });
  createSale(db, {
    customer_id: customerIds[2], date: '2026-11-06', tax_rate: 0,
    items: [{ product_id: productIds[7], qty: 30, price_unit: 'pcs', unit_price_twd: 18000 }],
  });
  createSale(db, {
    customer_id: customerIds[3], date: '2026-11-23', tax_rate: 0.05,
    items: [{ product_id: productIds[7], qty: 25, price_unit: 'pcs', unit_price_twd: 18000 }],
  });

  // 額外銷貨，使總數達 24 筆
  createSale(db, {
    customer_id: customerIds[4], date: '2026-10-16', tax_rate: 0.05,
    items: [{ product_id: productIds[0], qty: 60, price_unit: 'pcs', unit_price_twd: 60000 }],
  });
  createSale(db, {
    customer_id: customerIds[4], date: '2026-10-21', tax_rate: 0,
    items: [{ product_id: productIds[2], qty: 40, price_unit: 'pcs', unit_price_twd: 45000 }],
  });
  createSale(db, {
    customer_id: customerIds[4], date: '2026-10-27', tax_rate: 0.05,
    items: [{ product_id: productIds[4], qty: 25, price_unit: 'pcs', unit_price_twd: 33000 }],
  });
  createSale(db, {
    customer_id: customerIds[4], date: '2026-11-01', tax_rate: 0,
    items: [{ product_id: productIds[5], qty: 50, price_unit: 'pcs', unit_price_twd: 21000 }],
  });
  createSale(db, {
    customer_id: customerIds[4], date: '2026-11-16', tax_rate: 0.05,
    items: [{ product_id: productIds[6], qty: 30, price_unit: 'pcs', unit_price_twd: 39000 }],
  });
  createSale(db, {
    customer_id: customerIds[4], date: '2026-11-24', tax_rate: 0,
    items: [{ product_id: productIds[1], qty: 20, price_unit: 'pcs', unit_price_twd: 12000 }],
  });

  // ── 11 月對帳單（1 份，client）────────────────────────
  const stmtId = createStatement(db, {
    type: 'customer', party_id: customerIds[0],
    period_start: '2026-10-26', period_end: '2026-11-25',
    label: '2026-11 月結',
  });
  setStatementStatus(db, stmtId, 'issued');
}
