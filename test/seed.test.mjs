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

  assert.equal(count(db, 'products'), 8);
  assert.equal(count(db, 'suppliers'), 3);
  assert.equal(count(db, 'customers'), 5);
  assert.equal(count(db, 'purchases'), 12);
  assert.equal(count(db, 'sales'), 24);
  assert.equal(count(db, 'statements'), 1);

  // settings 標記已種子
  const flag = db.prepare("select value from settings where key = 'demo_seeded'").get();
  assert.equal(flag.value, '1');

  // 再種一次，數量不變
  seedIfEmpty(db);
  assert.equal(count(db, 'products'), 8);
  assert.equal(count(db, 'sales'), 24);
});

test('demo data includes a product with three different lot costs', () => {
  const db = openDb();
  seedIfEmpty(db);

  const lots = db.prepare(`
    select l.unit_cost_twd, p.exchange_rate
      from stock_lots l
      join purchase_items pi on pi.id = l.purchase_item_id
      join purchases p on p.id = pi.purchase_id
     where l.product_id = 1
     order by l.received_date, l.id
  `).all();

  // UN 27*35*5 有 3 個批次，單位成本應不全相同（不同匯率 4.28 / 4.42 / 4.55）
  const costs = [...new Set(lots.map((l) => l.unit_cost_twd))];
  assert.ok(costs.length >= 2, `預期至少 2 個不同成本，實際：${JSON.stringify(costs)}`);
  assert.equal(lots.length, 3);
});

test('demo data includes at least one sale spanning two lots', () => {
  const db = openDb();
  seedIfEmpty(db);

  // 找出有多筆 allocation 的銷貨明細（跨批次）
  const multiLotSales = db.prepare(`
    select si.id, count(a.id) as alloc_count
      from sale_items si
      join sale_allocations a on a.sale_item_id = si.id
     group by si.id
     having alloc_count >= 2
  `).all();

  assert.ok(multiLotSales.length >= 1, '預期至少有一筆跨批次銷貨');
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
