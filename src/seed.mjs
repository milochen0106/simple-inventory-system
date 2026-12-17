// 示範資料種子：僅供顯性 opt-in 灌入與清除，啟動時絕不自動灌入（D2）。
//
// 設計目標：
//   - 涵蓋「海外進口」（有匯率、關稅）與「本土進貨」（無關稅、有稅率）兩種模式
//   - 所有銷售價格皆高於進貨成本，確保毛利為正數，方便理解
//   - 走真實的 repo create 路徑，讓成本、毛利、庫存全部由正規計算路徑產出
//
// 資料量：5 商品、3 供應商、4 客戶、6 進貨、8 銷貨、2 份對帳單
// 日期範圍 2026-10-01 ~ 2026-11-25（避開 10-26 / 11-25 當期邊界）
//
// 識別方式（單一條件，D2-3）：
//   灌入時把各表 id 寫入 settings `demo_seed_ids`（JSON）；舊版資料庫只有
//   `demo_seeded = '1'` 標記時，改以固定識別清單（下方 DEMO_*）比對主檔
//   名稱與單據日期／往來對象重建 id。偵測一律以「實際找到的示範列」為準，
//   單憑標記不算數（重設後的空庫也會帶 demo_seeded 標記）。

import { createProduct } from './repo/products.mjs';
import { createParty } from './repo/parties.mjs';
import { createPurchase } from './repo/purchases.mjs';
import { createSale } from './repo/sales.mjs';
import { createStatement, setStatementStatus } from './repo/statements.mjs';
import { rebuildInventory } from './repo/inventory.mjs';
import { backupDb, resolveBackupDir } from './backup.mjs';
import { tx, writeAudit } from './db.mjs';
import { AppError } from './errors.mjs';

const DEMO_SEED_KEY = 'demo_seeded';
const DEMO_SEED_IDS_KEY = 'demo_seed_ids';

/** 固定識別清單：僅用於沒有 demo_seed_ids 記錄的舊版示範資料庫。 */
export const DEMO_PRODUCTS = [
  { name: 'O-Ring', spec: '20*2.4', material: 'NBR' },
  { name: 'Y-Ring', spec: '35*5', material: 'FKM' },
  { name: 'Dust Seal', spec: '40*55*7', material: 'NBR' },
  { name: 'Piston Seal', spec: '50*60*10', material: 'PU' },
  { name: 'Gasket', spec: '60*80*3', material: 'Silicone' },
];
export const DEMO_SUPPLIERS = ['義烏五金有限公司', '寧波橡膠製造廠', '廣州密封科技'];
export const DEMO_CUSTOMERS = ['台中精密工業', '高雄機械行', '台北五金行', '新竹電子'];
export const DEMO_STATEMENT_LABELS = ['2026-10 月結', '2026-11 月結'];

const EMPTY_IDS = Object.freeze({
  products: [], suppliers: [], customers: [], purchases: [], sales: [], statements: [],
});

function readSetting(db, key) {
  const row = db.prepare('select value from settings where key = ?').get(key);
  return row ? row.value : null;
}

function idsIn(db, table, ids) {
  if (!ids.length) return [];
  const found = db.prepare(
    `select id from ${table} where id in (${ids.map(() => '?').join(',')})`,
  ).all(...ids).map((r) => Number(r.id));
  return ids.filter((id) => found.includes(id));
}

function matchFixedIds(db) {
  const products = DEMO_PRODUCTS.flatMap((p) =>
    db.prepare('select id from products where name = ? and coalesce(spec, \'\') = ? and coalesce(material, \'\') = ?')
      .all(p.name, p.spec, p.material).map((r) => Number(r.id)));
  const suppliers = DEMO_SUPPLIERS.flatMap((name) =>
    db.prepare('select id from suppliers where name = ?').all(name).map((r) => Number(r.id)));
  const customers = DEMO_CUSTOMERS.flatMap((name) =>
    db.prepare('select id from customers where name = ?').all(name).map((r) => Number(r.id)));
  // 示範進銷貨：往來對象為示範主檔，且日期落在示範範圍內。
  const purchases = products.length || suppliers.length
    ? db.prepare(`
        select id from purchases
         where supplier_id in (select id from suppliers where name in (${DEMO_SUPPLIERS.map(() => '?').join(',')}))
           and date >= '2026-10-01' and date <= '2026-11-25'`,
      ).all(...DEMO_SUPPLIERS).map((r) => Number(r.id))
    : [];
  const sales = db.prepare(`
      select id from sales
       where customer_id in (select id from customers where name in (${DEMO_CUSTOMERS.map(() => '?').join(',')}))
         and date >= '2026-10-01' and date <= '2026-11-25'`,
    ).all(...DEMO_CUSTOMERS).map((r) => Number(r.id));
  const statements = db.prepare(`
      select id from statements where label in (${DEMO_STATEMENT_LABELS.map(() => '?').join(',')})
    `).all(...DEMO_STATEMENT_LABELS).map((r) => Number(r.id));
  return { products, suppliers, customers, purchases, sales, statements };
}

/**
 * 偵測資料庫內的示範資料。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ present: boolean,
 *   counts: { products: number, suppliers: number, customers: number, purchases: number, sales: number, statements: number },
 *   ids: { products: number[], suppliers: number[], customers: number[], purchases: number[], sales: number[], statements: number[] },
 *   locked_statements: Array<{ id: number, type: string, party_id: number, doc_no: string, status: string, period_start: string, period_end: string }> }}
 */
export function detectSeedData(db) {
  let ids = { ...EMPTY_IDS };
  const recorded = readSetting(db, DEMO_SEED_IDS_KEY);
  if (recorded) {
    try {
      const parsed = JSON.parse(recorded);
      for (const table of Object.keys(EMPTY_IDS)) {
        const list = Array.isArray(parsed[table]) ? parsed[table].map(Number).filter(Number.isInteger) : [];
        ids[table] = idsIn(db, table, list);
      }
    } catch {
      ids = { ...EMPTY_IDS };
    }
  } else if (readSetting(db, DEMO_SEED_KEY) === '1') {
    // 舊版資料庫：只有標記，沒有 id 記錄，改以固定識別清單重建。
    ids = matchFixedIds(db);
  }

  const counts = Object.fromEntries(
    Object.entries(ids).map(([table, list]) => [table, list.length]),
  );
  const present = Object.values(counts).some((c) => c > 0);
  const locked_statements = ids.statements.length
    ? db.prepare(`
        select id, type, party_id, doc_no, status, period_start, period_end
          from statements
         where id in (${ids.statements.map(() => '?').join(',')}) and status != 'draft'
         order by period_start, id`,
      ).all(...ids.statements)
    : [];
  return { present, counts, ids, locked_statements };
}

/**
 * 顯性 opt-in 灌入示範資料（D2-2：唯一形式為獨立指令
 * `SEED_DEMO=1 node scripts/seed-demo.mjs`）。已含示範資料時拒絕。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ products: number[], suppliers: number[], customers: number[], purchases: number[], sales: number[], statements: number[] }}
 */
export function seedDemo(db) {
  const existing = detectSeedData(db);
  if (existing.present) {
    throw new AppError(
      '資料庫已含有示範資料，請先以清除指令清除後再灌入。',
      'CONFLICT',
      { counts: existing.counts },
    );
  }
  return tx(db, () => {
    const ids = seedData(db);
    db.prepare('insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
      .run(DEMO_SEED_KEY, '1');
    db.prepare('insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
      .run(DEMO_SEED_IDS_KEY, JSON.stringify(ids));
    return ids;
  });
}

/**
 * 清除示範資料（D2-5 / D2-6）。
 * 流程：先備份（備份失敗即中止、不刪任何資料）→ 混雜保護檢查 →
 * 僅刪除可識別的示範列 → 寫入稽核並回傳清除報告。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ backupDir?: string }} [opts]
 * @returns {{ backup_path: string, deleted: object, affected_periods: Array, stock_differences: Array }}
 */
export function clearSeedData(db, { backupDir = 'backups' } = {}) {
  // 備份先行：失敗就直接丟錯，後面一律不執行。
  const backupPath = backupDb(db, resolveBackupDir(backupDir));
  const detected = detectSeedData(db);
  const deleted = { products: 0, suppliers: 0, customers: 0, purchases: 0, sales: 0, statements: 0 };
  if (!detected.present) {
    return { backup_path: backupPath, deleted, affected_periods: [], stock_differences: [], note: '無示範資料可清除' };
  }
  const { ids } = detected;

  // ── 混雜保護：示範主檔被真實單據引用，或真實單據落在示範往來對象的
  //    已開立帳單期間內 → 拒絕清除，改以停用處理（D2-5）。
  const blocking = [];
  for (const productId of ids.products) {
    const product = db.prepare('select name from products where id = ?').get(productId);
    const refs = [
      ...db.prepare(`
        select p.doc_no from purchases p join purchase_items pi on pi.purchase_id = p.id
         where pi.product_id = ? and p.id not in (${ids.purchases.length ? ids.purchases.map(() => '?').join(',') : 'null'})`,
      ).all(productId, ...ids.purchases).map((r) => ({ kind: '進貨單', doc_no: r.doc_no })),
      ...db.prepare(`
        select s.doc_no from sales s join sale_items si on si.sale_id = s.id
         where si.product_id = ? and s.id not in (${ids.sales.length ? ids.sales.map(() => '?').join(',') : 'null'})`,
      ).all(productId, ...ids.sales).map((r) => ({ kind: '銷貨單', doc_no: r.doc_no })),
      ...db.prepare('select doc_no from inventory_adjustments where product_id = ?')
        .all(productId).map((r) => ({ kind: '庫存調整單', doc_no: r.doc_no })),
    ];
    for (const ref of refs) {
      blocking.push(`示範商品「${product?.name ?? productId}」已被非示範${ref.kind} ${ref.doc_no} 引用`);
    }
  }
  for (const stmt of detected.locked_statements) {
    const partyTable = stmt.type === 'customer' ? 'customers' : 'suppliers';
    const party = db.prepare(`select name from ${partyTable} where id = ?`).get(stmt.party_id);
    const docsTable = stmt.type === 'customer' ? 'sales' : 'purchases';
    const partyCol = stmt.type === 'customer' ? 'customer_id' : 'supplier_id';
    const nonDemo = db.prepare(`
        select doc_no from ${docsTable}
         where ${partyCol} = ? and date >= ? and date <= ?
           and id not in (${(stmt.type === 'customer' ? ids.sales : ids.purchases).length
    ? (stmt.type === 'customer' ? ids.sales : ids.purchases).map(() => '?').join(',') : 'null'})`,
    ).all(stmt.party_id, stmt.period_start, stmt.period_end,
      ...(stmt.type === 'customer' ? ids.sales : ids.purchases));
    for (const doc of nonDemo) {
      blocking.push(`往來對象「${party?.name ?? stmt.party_id}」在已開立帳單 ${stmt.doc_no}（${stmt.period_start}～${stmt.period_end}）期間內已有非示範單據 ${doc.doc_no}`);
    }
  }
  if (blocking.length) {
    throw new AppError(
      '示範資料與真實資料混雜，無法清除；請先處理下列單據，或將示範商品停用而非刪除。',
      'SEED_DATA_PRESENT',
      { blocking },
    );
  }

  const affectedPeriods = detected.locked_statements.map((s) => ({
    doc_no: s.doc_no, status: s.status, period_start: s.period_start, period_end: s.period_end,
  }));
  const stockDifferences = ids.products.map((productId) => {
    const p = db.prepare('select name, stock_qty from products where id = ?').get(productId);
    return { product_id: productId, name: p?.name ?? null, stock_qty_before: p ? Number(p.stock_qty) : 0, stock_qty_after: 0 };
  });

  tx(db, () => {
    const del = (table, list) => {
      if (!list.length) return 0;
      const info = db.prepare(`delete from ${table} where id in (${list.map(() => '?').join(',')})`).run(...list);
      return Number(info.changes);
    };
    // 低11：多型關聯無 FK，示範單據的 payments/attachments/returns 等
    // 必須一併清除，否則留孤兒（foreign_key_check 查不到）。
    const seedReturnIds = db.prepare(
      `select id from returns
        where (type = 'sales_return' and original_doc_id in (${ids.sales.length ? ids.sales.map(() => '?').join(',') : 'null'}))
           or (type = 'purchase_return' and original_doc_id in (${ids.purchases.length ? ids.purchases.map(() => '?').join(',') : 'null'}))`,
    ).all(...ids.sales, ...ids.purchases).map((r) => Number(r.id));
    if (seedReturnIds.length) {
      const marks = seedReturnIds.map(() => '?').join(',');
      db.prepare(`delete from attachments where doc_type = 'return' and doc_id in (${marks})`)
        .run(...seedReturnIds);
      db.prepare(`delete from return_items where return_id in (${marks})`).run(...seedReturnIds);
      db.prepare(`delete from returns where id in (${marks})`).run(...seedReturnIds);
    }
    if (ids.sales.length) {
      const marks = ids.sales.map(() => '?').join(',');
      db.prepare(`delete from payments where doc_type = 'sale' and doc_id in (${marks})`)
        .run(...ids.sales);
      db.prepare(`delete from attachments where doc_type = 'sale' and doc_id in (${marks})`)
        .run(...ids.sales);
      db.prepare(`delete from sale_items where sale_id in (${marks})`).run(...ids.sales);
    }
    if (ids.purchases.length) {
      const marks = ids.purchases.map(() => '?').join(',');
      db.prepare(`delete from payments where doc_type = 'purchase' and doc_id in (${marks})`)
        .run(...ids.purchases);
      db.prepare(`delete from attachments where doc_type = 'purchase' and doc_id in (${marks})`)
        .run(...ids.purchases);
      db.prepare(`delete from purchase_items where purchase_id in (${marks})`).run(...ids.purchases);
    }
    deleted.sales = del('sales', ids.sales);
    deleted.purchases = del('purchases', ids.purchases);
    deleted.statements = del('statements', ids.statements);
    deleted.customers = del('customers', ids.customers);
    deleted.suppliers = del('suppliers', ids.suppliers);
    deleted.products = del('products', ids.products);
    // D2-5(3)：刪除後重播剩餘商品的庫存，確認重播後無差異。
    const remaining = db.prepare('select id from products').all().map((r) => Number(r.id));
    if (remaining.length) rebuildInventory(db, remaining);
    db.prepare('delete from settings where key in (?, ?)').run(DEMO_SEED_KEY, DEMO_SEED_IDS_KEY);
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) {
      throw new AppError('清除示範資料後外鍵檢查失敗，清除已取消。', 'CONFLICT', { violations });
    }
    writeAudit(db, {
      action: 'clear_seed', table: 'database', recordId: null,
      after: { deleted, affected_periods: affectedPeriods, stock_differences: stockDifferences },
      note: `已清除示範資料（備份：${backupPath}）`,
    });
  });

  return { backup_path: backupPath, deleted, affected_periods: affectedPeriods, stock_differences: stockDifferences };
}

/** 灌入所有示範資料（在 tx() 內呼叫），回傳各表 id。 */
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
  //   全台幣計價；海外進口可能有關稅，本土進貨有稅率。
  //   原幣別僅以備註欄記錄（source_*），不參與計算。
  // ═══════════════════════════════════════════════════════════════════════════

  // ── P1：海外進口（有關稅）── 義烏五金，O-Ring
  //   原幣 CNY 80.00/個 × 匯率 4.35，台幣單價 TWD 348.00/個（備註欄記錄）
  //   關稅 100.00 + 運費 50.00 分攤到 500 個 ≈ +0.30/個
  //   總進貨成本 ≈ TWD 348.30/個
  const purchaseIds = [];
  purchaseIds.push(createPurchase(db, {
    supplier_id: supplierIds[0], date: '2026-10-05', import_mode: 'overseas',
    source_currency: 'CNY', source_amount: '40000.00', source_exchange_rate: '4.35',
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 10000, freight_twd: 5000,
    items: [{ product_id: productIds[0], qty: 500, price_unit: 'pcs', unit_price_twd: 34800 }],
  }).id);

  // ── P2：海外進口（無關稅，有運費）── 寧波橡膠，Y-Ring
  //   原幣 CNY 150.00/個 × 匯率 4.42，台幣單價 TWD 663.00/個（備註欄記錄）
  //   運費 80.00 分攤到 300 個 ≈ +0.27/個
  //   總進貨成本 ≈ TWD 663.27/個
  purchaseIds.push(createPurchase(db, {
    supplier_id: supplierIds[1], date: '2026-10-15', import_mode: 'overseas',
    source_currency: 'CNY', source_amount: '45000.00', source_exchange_rate: '4.42',
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 8000,
    items: [{ product_id: productIds[1], qty: 300, price_unit: 'pcs', unit_price_twd: 66300 }],
  }).id);

  // ── P3：海外進口（有關稅）── 義烏五金，Dust Seal
  //   原幣 CNY 30.00/個 × 匯率 4.40，台幣單價 TWD 132.00/個（備註欄記錄）
  //   關稅 80.00 + 運費 40.00 分攤到 200 個 ≈ +0.60/個
  //   總進貨成本 ≈ TWD 132.60/個
  purchaseIds.push(createPurchase(db, {
    supplier_id: supplierIds[0], date: '2026-10-20', import_mode: 'overseas',
    source_currency: 'CNY', source_amount: '6000.00', source_exchange_rate: '4.40',
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 8000, freight_twd: 4000,
    items: [{ product_id: productIds[2], qty: 200, price_unit: 'pcs', unit_price_twd: 13200 }],
  }).id);

  // ── P4：本土進貨（無關稅，有稅率）── 廣州密封科技，Piston Seal
  //   原幣 CNY 110.00/個 × 匯率 4.38，台幣單價 TWD 481.80/個（備註欄記錄）
  //   運費 60.00 分攤到 150 個 ≈ +0.40/個
  //   稅率 5%，稅額計入成本：(481.80 × 0.05) ≈ 24.09/個
  //   總進貨成本 ≈ TWD 506.29/個
  purchaseIds.push(createPurchase(db, {
    supplier_id: supplierIds[2], date: '2026-10-28', import_mode: 'local',
    source_currency: 'CNY', source_amount: '16500.00', source_exchange_rate: '4.38',
    tax_rate: 0.05, tax_in_cost: 1, customs_duty_twd: 0, freight_twd: 6000,
    items: [{ product_id: productIds[3], qty: 150, price_unit: 'pcs', unit_price_twd: 48180 }],
  }).id);

  // ── P5：本土進貨（無關稅）── 廣州密封科技，Gasket
  //   原幣 CNY 130.00/個 × 匯率 4.40，台幣單價 TWD 572.00/個（備註欄記錄）
  //   無關稅無運費，稅額不計入成本
  //   總進貨成本 ≈ TWD 572.00/個
  purchaseIds.push(createPurchase(db, {
    supplier_id: supplierIds[2], date: '2026-11-05', import_mode: 'local',
    source_currency: 'CNY', source_amount: '32500.00', source_exchange_rate: '4.40',
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 0,
    items: [{ product_id: productIds[4], qty: 250, price_unit: 'pcs', unit_price_twd: 57200 }],
  }).id);

  // ── P6：11 月期海外進口── 寧波橡膠，O-Ring 補貨
  //   原幣 CNY 85.00/個 × 匯率 4.48，台幣單價 TWD 380.80/個（備註欄記錄）
  //   運費 30.00 分攤到 50 個 ≈ +0.60/個
  //   總進貨成本 ≈ TWD 381.40/個
  purchaseIds.push(createPurchase(db, {
    supplier_id: supplierIds[1], date: '2026-11-10', import_mode: 'overseas',
    source_currency: 'CNY', source_amount: '4250.00', source_exchange_rate: '4.48',
    tax_rate: 0.05, tax_in_cost: 0, customs_duty_twd: 0, freight_twd: 3000,
    items: [{ product_id: productIds[0], qty: 50, price_unit: 'pcs', unit_price_twd: 38080 }],
  }).id);

  // ═══════════════════════════════════════════════════════════════════════════
  // 銷貨（8）：售價皆高於進貨成本，確保毛利為正數
  // ═══════════════════════════════════════════════════════════════════════════

  const saleIds = [];
  // ── S1：O-Ring 銷售 ── 台中精密工業
  //   進貨成本 ≈ TWD 348.30/個，銷售 TWD 700.00/個 → 毛利 ≈ TWD 351.70/個
  saleIds.push(createSale(db, {
    customer_id: customerIds[0], date: '2026-10-28', tax_rate: 0.05,
    items: [{ product_id: productIds[0], qty: 200, price_unit: 'pcs', unit_price_twd: 70000 }],
  }).id);

  // ── S2：Y-Ring 銷售 ── 高雄機械行
  //   進貨成本 ≈ TWD 663.27/個，銷售 TWD 1,300.00/個 → 毛利 ≈ TWD 636.73/個
  saleIds.push(createSale(db, {
    customer_id: customerIds[1], date: '2026-10-30', tax_rate: 0.05,
    items: [{ product_id: productIds[1], qty: 100, price_unit: 'pcs', unit_price_twd: 130000 }],
  }).id);

  // ── S3：Dust Seal 銷售 ── 台北五金行
  //   進貨成本 ≈ TWD 132.60/個，銷售 TWD 400.00/個 → 毛利 ≈ TWD 267.40/個
  saleIds.push(createSale(db, {
    customer_id: customerIds[2], date: '2026-11-05', tax_rate: 0.05,
    items: [{ product_id: productIds[2], qty: 50, price_unit: 'pcs', unit_price_twd: 40000 }],
  }).id);

  // ── S4：Piston Seal 銷售 ── 新竹電子
  //   進貨成本 ≈ TWD 506.29/個，銷售 TWD 900.00/個 → 毛利 ≈ TWD 393.71/個
  saleIds.push(createSale(db, {
    customer_id: customerIds[3], date: '2026-11-08', tax_rate: 0.05,
    items: [{ product_id: productIds[3], qty: 40, price_unit: 'pcs', unit_price_twd: 90000 }],
  }).id);

  // ── S5：Gasket 銷售 ── 台中精密工業
  //   進貨成本 ≈ TWD 572.00/個，銷售 TWD 1,100.00/個 → 毛利 ≈ TWD 528.00/個
  saleIds.push(createSale(db, {
    customer_id: customerIds[0], date: '2026-11-12', tax_rate: 0.05,
    items: [{ product_id: productIds[4], qty: 60, price_unit: 'pcs', unit_price_twd: 110000 }],
  }).id);

  // ── S6：O-Ring 銷售（11 月期）── 高雄機械行
  //   使用 11 月新進貨的成本 ≈ TWD 381.40/個，銷售 TWD 750.00/個 → 毛利 ≈ TWD 368.60/個
  saleIds.push(createSale(db, {
    customer_id: customerIds[1], date: '2026-11-18', tax_rate: 0.05,
    items: [{ product_id: productIds[0], qty: 80, price_unit: 'pcs', unit_price_twd: 75000 }],
  }).id);

  // ── S7：Y-Ring 銷售（11 月期）── 台北五金行
  saleIds.push(createSale(db, {
    customer_id: customerIds[2], date: '2026-11-20', tax_rate: 0.00,
    items: [{ product_id: productIds[1], qty: 30, price_unit: 'pcs', unit_price_twd: 130000 }],
  }).id);

  // ── S8：Dust Seal 銷售（11 月期）── 新竹電子
  saleIds.push(createSale(db, {
    customer_id: customerIds[3], date: '2026-11-24', tax_rate: 0.05,
    items: [{ product_id: productIds[2], qty: 40, price_unit: 'pcs', unit_price_twd: 42000 }],
  }).id);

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

  return {
    products: productIds,
    suppliers: supplierIds,
    customers: customerIds,
    purchases: purchaseIds,
    sales: saleIds,
    statements: [stmtOct, stmtNov],
  };
}
