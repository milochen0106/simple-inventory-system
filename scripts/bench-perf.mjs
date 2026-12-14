// D6 效能實測（Sprint 4）：10,000 商品資料集＋HTTP 量測。
// 僅供測試：必須設定 BENCH_PERF=1 才執行，且只寫入指定的暫存 DB 檔，
// 絕不寫入正式資料庫。用法：
//   BENCH_PERF=1 node scripts/bench-perf.mjs [暫存DB路徑]
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb, tx } from '../src/db.mjs';
import { startServer } from '../server.mjs';

const MATERIALS = ['NBR', 'FKM', 'Silicone', 'EPDM', 'PU'];

/** 以直接 SQL 批次寫入效能資料集（固定內容，可重現）。 */
export function seedBenchDb(db, {
  productCount = 10000, purchaseCount = 2000, saleCount = 2000, partyCount = 100,
} = {}) {
  tx(db, () => {
    const insSupplier = db.prepare('insert into suppliers (name) values (?)');
    const insCustomer = db.prepare('insert into customers (name) values (?)');
    for (let i = 1; i <= partyCount; i++) {
      insSupplier.run(`供應商-${i}`);
      insCustomer.run(`客戶-${i}`);
    }
    const insProduct = db.prepare(
      `insert into products (name, spec, material, price_unit, units_per_set,
         safety_stock, stock_qty, avg_cost_twd, sku, barcode, norm_key)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= productCount; i++) {
      const isSet = i % 10 === 0;
      insProduct.run(
        `油封-${i}`, `${20 + (i % 80)}*${30 + (i % 60)}*5`,
        MATERIALS[i % MATERIALS.length],
        isSet ? 'set' : 'pcs', isSet ? 50 : null,
        10, i % 20 === 0 ? 5 : 500, 35,
        `SKU-${String(i).padStart(6, '0')}`, `471${String(i).padStart(10, '0')}`,
        `油封-${i}|spec-${i}|${MATERIALS[i % MATERIALS.length]}`,
      );
    }
    const insPurchase = db.prepare(
      `insert into purchases (doc_no, supplier_id, date, import_mode, tax_rate, tax_in_cost,
         subtotal_twd, tax_twd, total_twd, customs_duty_twd, freight_twd, total_cost_twd, paid)
       values (?, ?, ?, 'overseas', 0, 0, 10500, 0, 10500, 0, 0, 10500, 0)`,
    );
    const insPurchaseItem = db.prepare(
      `insert into purchase_items (purchase_id, product_id, qty, price_unit, units_per_set,
         unit_price_twd, amount_twd, landed_unit_cost_twd)
       values (?, ?, 100, 'pcs', null, 35, 3500, 35)`,
    );
    for (let i = 1; i <= purchaseCount; i++) {
      const month = String((i % 12) + 1).padStart(2, '0');
      const day = String((i % 28) + 1).padStart(2, '0');
      const { lastInsertRowid } = insPurchase.run(
        `PBENCH-${String(i).padStart(6, '0')}`, (i % partyCount) + 1, `2025-${month}-${day}`,
      );
      // 商品 1 出現在前 500 張進貨，作為重播量測的最重商品。
      const first = i <= 500 ? 1 : ((i * 3) % productCount) + 1;
      insPurchaseItem.run(Number(lastInsertRowid), first);
      insPurchaseItem.run(Number(lastInsertRowid), ((i * 3 + 1) % productCount) + 1);
      insPurchaseItem.run(Number(lastInsertRowid), ((i * 3 + 2) % productCount) + 1);
    }
    const insSale = db.prepare(
      `insert into sales (doc_no, customer_id, date, tax_rate, subtotal_twd, tax_twd,
         total_twd, cost_twd, paid)
       values (?, ?, ?, 0.05, 3000, 150, 3150, 1050, 0)`,
    );
    const insSaleItem = db.prepare(
      `insert into sale_items (sale_id, product_id, qty, price_unit, units_per_set,
         unit_price_twd, amount_twd, cost_twd)
       values (?, ?, 10, 'pcs', null, 100, 1000, 350)`,
    );
    for (let i = 1; i <= saleCount; i++) {
      const month = String((i % 12) + 1).padStart(2, '0');
      const day = String((i % 28) + 1).padStart(2, '0');
      const { lastInsertRowid } = insSale.run(
        `SBENCH-${String(i).padStart(6, '0')}`, (i % partyCount) + 1, `2025-${month}-${day}`,
      );
      const first = i <= 500 ? 1 : ((i * 3) % productCount) + 1;
      insSaleItem.run(Number(lastInsertRowid), first);
      insSaleItem.run(Number(lastInsertRowid), ((i * 3 + 1) % productCount) + 1);
      insSaleItem.run(Number(lastInsertRowid), ((i * 3 + 2) % productCount) + 1);
    }
  });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function main() {
  if (process.env.BENCH_PERF !== '1') {
    console.error('效能資料集僅供測試：請以 BENCH_PERF=1 明確啟用，並指定暫存 DB 路徑。');
    process.exit(2);
  }
  const dbFile = process.argv[2]
    || join(mkdtempSync(join(tmpdir(), 'inv-bench-')), 'bench.db');
  const seedDb = openDb(dbFile);
  const t0 = performance.now();
  seedBenchDb(seedDb);
  const seedMs = performance.now() - t0;
  const counts = {
    products: seedDb.prepare('select count(*) c from products').get().c,
    purchases: seedDb.prepare('select count(*) c from purchases').get().c,
    sales: seedDb.prepare('select count(*) c from sales').get().c,
    purchase_items: seedDb.prepare('select count(*) c from purchase_items').get().c,
    sale_items: seedDb.prepare('select count(*) c from sale_items').get().c,
  };
  const explain = {};
  const explainQueries = {
    sku_exact: ["select * from products where sku = ?", ['SKU-005000']],
    purchase_items_by_product: ['select * from purchase_items where product_id = ?', [1]],
    sale_items_by_product: ['select * from sale_items where product_id = ?', [1]],
    purchases_supplier_date: ['select * from purchases where supplier_id = ? and date >= ? order by date', [1, '2025-01-01']],
    sales_customer_date: ['select * from sales where customer_id = ? and date >= ? order by date', [1, '2025-01-01']],
    products_name: ['select * from products where name = ?', ['油封-5000']],
  };
  for (const [name, [sql, params]] of Object.entries(explainQueries)) {
    explain[name] = seedDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
      .map((r) => r.detail);
  }
  seedDb.close();

  const { port, close } = await startServer({ dbFile, port: 0, openBrowser: false });
  const base = `http://127.0.0.1:${port}`;
  try {
    await fetch(`${base}/api/auth/setup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bench', password: 'Bench1234' }),
    });
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bench', password: 'Bench1234' }),
    });
    const cookie = (login.headers.getSetCookie?.()?.[0] ?? '').split(';')[0];
    const get = (path) => fetch(`${base}${path}`, { headers: { Cookie: cookie } });

    const endpoints = {
      products_page1: '/api/products?page=1&page_size=50&sort=name&dir=asc',
      products_keyword: '/api/products?q=' + encodeURIComponent('油封-999') + '&page=1&page_size=50',
      products_sku: '/api/products?q=SKU-005000&page=1&page_size=50',
      purchases_page1: '/api/purchases?page=1&page_size=50',
      sales_page1: '/api/sales?page=1&page_size=50',
      product_picker: '/api/products?q=' + encodeURIComponent('油封-50') + '&page=1&page_size=20',
    };
    const results = {};
    for (const [name, path] of Object.entries(endpoints)) {
      for (let i = 0; i < 2; i++) await (await get(path)).json();
      const times = [];
      let total = null;
      for (let i = 0; i < 5; i++) {
        const start = performance.now();
        const res = await get(path);
        const body = await res.json();
        times.push(performance.now() - start);
        total = body.meta?.total;
        if (res.status !== 200) throw new Error(`${name} HTTP ${res.status}`);
      }
      results[name] = { median_ms: Number(median(times).toFixed(2)), runs_ms: times.map((t) => Number(t.toFixed(2))), total };
    }

    // 重播量測：修改商品 1 的一張舊進貨（運費），觸發其全部流水重播。
    const replayTimes = [];
    for (const freight of [100, 200]) {
      const start = performance.now();
      const res = await fetch(`${base}/api/purchases/1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ freight_twd: freight }),
      });
      await res.json();
      replayTimes.push(performance.now() - start);
      if (res.status !== 200) throw new Error(`replay PUT HTTP ${res.status}`);
    }

    console.log(JSON.stringify({
      dbFile, seed_ms: Number(seedMs.toFixed(1)), counts, results, explain,
      replay_ms: replayTimes.map((t) => Number(t.toFixed(2))),
    }, null, 2));
  } finally {
    await close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
