import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { seedIfEmpty } from '../src/seed.mjs';

function count(db, table) {
  return Number(db.prepare(`select count(*) as c from ${table}`).get().c);
}

test('seedIfEmpty creates demo data once and is idempotent', () => {
  const db = openDb();
  seedIfEmpty(db);
  seedIfEmpty(db); // 第二次應該什麼都不做

  assert.equal(count(db, 'products'), 5);
  assert.equal(count(db, 'suppliers'), 3);
  assert.equal(count(db, 'customers'), 4);
  assert.equal(count(db, 'purchases'), 6);
  assert.equal(count(db, 'sales'), 8);
  assert.equal(count(db, 'statements'), 2);

  // settings 標記已種子
  const flag = db.prepare("select value from settings where key = 'demo_seeded'").get();
  assert.equal(flag.value, '1');

  // 再種一次，數量不變
  seedIfEmpty(db);
  assert.equal(count(db, 'products'), 5);
  assert.equal(count(db, 'sales'), 8);
});

test('demo data includes products with moving average cost from multiple purchases', () => {
  const db = openDb();
  seedIfEmpty(db);

  // O-Ring 有兩筆進貨（匯率 4.35 和 4.48），可驗證移動平均成本
  const product = db.prepare(
    'select id, name, stock_qty, avg_cost_twd from products where name = ?',
  ).get('O-Ring');
  assert.ok(product, '應有 O-Ring 商品');

  const landedCosts = db.prepare(`
    select distinct pi.landed_unit_cost_twd as cost
      from purchase_items pi
      join purchases p on p.id = pi.purchase_id
     where pi.product_id = ?
     order by p.date, pi.id
  `).all(product.id);

  // 兩次進貨匯率不同（4.35 / 4.48），分攤後單位成本應不全相同
  const costs = landedCosts.map((r) => r.cost);
  assert.ok(costs.length >= 2, `預期至少 2 個不同進貨成本，實際：${JSON.stringify(costs)}`);
  assert.ok(Number(product.stock_qty) > 0, '移動平均後庫存應大於 0');
  assert.ok(Number(product.avg_cost_twd) > 0, '移動平均成本應大於 0');
});

test('demo sales have moving-average COGS recorded', () => {
  const db = openDb();
  seedIfEmpty(db);

  const saleItems = db.prepare(`
    select si.id, si.qty, si.cost_twd, si.amount_twd
      from sale_items si
      join products p on p.id = si.product_id
     where p.name = 'O-Ring'
     order by si.id
  `).all();

  assert.ok(saleItems.length >= 1, 'O-Ring 應有銷貨明細');
  for (const item of saleItems) {
    assert.ok(Number(item.cost_twd) > 0, `銷貨明細 ${item.id} 應有 COGS`);
    assert.ok(Number(item.amount_twd) > 0, `銷貨明細 ${item.id} 應有金額`);
  }

  // 銷貨總成本應反映在 sales.cost_twd
  const sale = db.prepare(
    'select cost_twd, subtotal_twd from sales where id in (select sale_id from sale_items si join products p on p.id=si.product_id where p.name=?) order by id limit 1',
  ).get('O-Ring');
  assert.ok(Number(sale.cost_twd) > 0, '銷貨單應有成本');
  assert.ok(Number(sale.subtotal_twd) > 0, '銷貨單應有營收小計');
});

test('demo data includes one prepaid supplier whose purchases are paid', () => {
  const db = openDb();
  seedIfEmpty(db);

  const prepaid = db.prepare(
    "select id from suppliers where payment_type = 'prepaid' limit 1",
  ).get();
  assert.ok(prepaid, '應有一家 prepaid 供應商');

  const unpaidPurchases = db.prepare(
    'select count(*) c from purchases where supplier_id = ? and paid = 0',
  ).get(prepaid.id);
  assert.equal(unpaidPurchases.c, 0, 'prepaid 供應商的進貨應全部標記為已付款');
});
