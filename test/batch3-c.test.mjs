// Batch3 C組（part4 中/低）回歸測試：
// 中-1 停用主檔禁新交易（歷史修正/連結退貨放行）、中-4 雙實例 lock file、
// 中-5 數值上限/安全整數、中-6 客戶端錯誤 4xx、中-9 CSV 同單表頭不一致拒絕、
// 中-10 重播/清單優化（分頁與聚合正確性）、低3 tx thenable、低4 addPayment 加總、
// 低5 支票 cleared 驗證、低6 日期驗證、低7 LIKE 跳脫、低8 symlink、
// 低9 備份檔名不覆寫、低10 自動備份狀態損壞、低11 seed 孤兒、低12 productHistory set 語意。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, tx } from '../src/db.mjs';
import { createProduct, updateProduct } from '../src/repo/products.mjs';
import { createParty, updateParty, listParties } from '../src/repo/parties.mjs';
import { createPurchase, getPurchase, updatePurchase, listPurchases } from '../src/repo/purchases.mjs';
import { createSale, listSales } from '../src/repo/sales.mjs';
import { createReturn, listReturns } from '../src/repo/returns.mjs';
import {
  createInventoryAdjustment, listInventoryAdjustments, updateInventoryAdjustment,
} from '../src/repo/inventory-adjustments.mjs';
import { addPayment, setCheckCleared } from '../src/repo/payments.mjs';
import { upsertCustomerPrice, listCustomerPrices } from '../src/repo/customer-prices.mjs';
import { listStatements } from '../src/repo/statements.mjs';
import { dashboard, productHistory } from '../src/repo/stats.mjs';
import { invoiceSummaryCsv, inventoryValuation } from '../src/repo/reports.mjs';
import { periodFor } from '../shared/domain.mjs';
import { parseQuery, sendError } from '../src/http/routes.mjs';
import { autoBackupDue, getBackupSettings } from '../src/backup.mjs';
import { createBackupBundle } from '../src/backup-bundle.mjs';
import { createZip, MAX_ZIP_ENTRIES } from '../src/zip.mjs';
import { clearSeedData, seedDemo } from '../src/seed.mjs';
import { acquireInstanceLock } from '../src/instance-lock.mjs';
import { startServer } from '../server.mjs';
import { setupAdmin, authedFetch } from './auth-helper.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商甲' });
  const customerId = createParty(db, 'customer', { name: '客戶乙' });
  const productId = createProduct(db, { name: '油封', spec: '20*30*4' });
  const purchase = createPurchase(db, {
    supplier_id: supplierId, date: '2026-11-27', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 200, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  return { db, supplierId, customerId, productId, purchase };
}
const salePayload = (customerId, productId, extra = {}) => ({
  customer_id: customerId, date: '2026-12-02', tax_rate: 0,
  items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  ...extra,
});

// ── 中-1 ─────────────────────────────────────────────────────────────
test('中-1: inactive party/product blocked for new docs; update & linked return allowed', () => {
  const { db, supplierId, customerId, productId, purchase } = setup();
  const sale = createSale(db, salePayload(customerId, productId));
  updateParty(db, 'supplier', supplierId, { is_active: 0 });
  updateParty(db, 'customer', customerId, { is_active: 0 });
  updateProduct(db, productId, { is_active: 0 });

  assert.throws(() => createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }],
  }), (e) => e.code === 'BAD_REQUEST' && /停用/.test(e.message));
  assert.throws(() => createSale(db, salePayload(customerId, productId)),
    (e) => e.code === 'BAD_REQUEST' && /停用/.test(e.message));
  assert.throws(() => createInventoryAdjustment(db, {
    product_id: productId, date: '2026-12-03', qty_delta: 1, unit_cost_milli: 1000, reason: 'count',
  }), (e) => e.code === 'BAD_REQUEST' && /停用/.test(e.message));
  // 無連結退貨 = 新交易，停用擋下
  assert.throws(() => createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-04', settlement: 'pending',
    anomaly_note: '測試', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  }), (e) => e.code === 'BAD_REQUEST' && /停用/.test(e.message));

  // 歷史修正放行：改既有進貨備註/數量
  updatePurchase(db, purchase.id, { note: '歷史修正' });
  assert.equal(getPurchase(db, purchase.id).header.note, '歷史修正');
  // 連結原單退貨放行（即使客戶/商品已停用）
  const ret = createReturn(db, {
    type: 'sales_return', party_id: customerId, date: '2026-12-04',
    original_doc_id: sale.id, settlement: 'pending', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.ok(ret.id > 0);
  db.close();
});

test('中-1: inactive set component blocks new sale; active set ok', () => {
  const { db, customerId, productId } = setup();
  const setId = createProduct(db, {
    name: '套件', product_type: 'set', price_unit: 'set',
    components: [{ component_product_id: productId, qty_per_set: 2 }],
  });
  updateProduct(db, productId, { is_active: 0 });
  assert.throws(() => createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 1, price_unit: 'set', unit_price_twd: 5000 }],
  }), (e) => e.code === 'BAD_REQUEST' && /停用/.test(e.message));
  db.close();
});

// ── 中-4 ─────────────────────────────────────────────────────────────
test('中-4: instance lock blocks live holder, stale/dead/corrupt-old taken over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'erp-lock-'));
  const dbFile = join(dir, 'inventory.db');
  const first = acquireInstanceLock(dbFile, { pid: 1111, isAlive: () => true });
  assert.ok(existsSync(first.path));
  assert.throws(
    () => acquireInstanceLock(dbFile, { pid: 2222, isAlive: () => true }),
    (e) => e.code === 'CONFLICT' && /已在執行|另一/.test(e.message),
  );
  first.release();
  assert.equal(existsSync(first.path), false);

  // 死 pid 的殘留 lock → 接管
  writeFileSync(`${dbFile}.lock`, JSON.stringify({ pid: 999999, started_at: '2020-01-01T00:00:00Z' }));
  const second = acquireInstanceLock(dbFile, { pid: 2222, isAlive: () => false });
  assert.equal(second.takeover, true);
  second.release();

  // 損壞內容但新鮮 → 不搶（可能另一實例寫入中）；損壞且過期 → 接管
  writeFileSync(`${dbFile}.lock`, 'not-json');
  assert.throws(() => acquireInstanceLock(dbFile, { pid: 3333, isAlive: () => true }),
    (e) => e.code === 'CONFLICT');
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(`${dbFile}.lock`, old, old);
  const third = acquireInstanceLock(dbFile, { pid: 3333, isAlive: () => true });
  assert.equal(third.takeover, true);
  third.release();
  rmSync(dir, { recursive: true, force: true });
});

test('中-4: second startServer on same dbFile rejected; after close can restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'erp-lock-srv-'));
  const dbFile = join(dir, 'inventory.db');
  const a = await startServer({ dbFile, port: 0, openBrowser: false, autoBackup: false });
  await assert.rejects(
    startServer({ dbFile, port: 0, openBrowser: false, autoBackup: false }),
    (e) => e.code === 'CONFLICT',
  );
  await a.close();
  const b = await startServer({ dbFile, port: 0, openBrowser: false, autoBackup: false });
  await b.close();
  rmSync(dir, { recursive: true, force: true });
});

// ── 中-5 ─────────────────────────────────────────────────────────────
test('中-5: unsafe/oversize numeric inputs rejected; totals safe-integer', () => {
  const { db, supplierId, customerId, productId } = setup();
  const huge = Number.MAX_SAFE_INTEGER + 2; // 非安全整數
  assert.throws(() => createSale(db, salePayload(customerId, productId, {
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: huge }],
  })), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => createSale(db, salePayload(customerId, productId, {
    items: [{ product_id: productId, qty: 1e12, price_unit: 'pcs', unit_price_twd: 100 }],
  })), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas', tax_rate: 0,
    customs_duty_twd: huge,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }],
  }), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => createParty(db, 'customer', { name: '大額客戶', credit_limit_twd: huge }),
    (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => upsertCustomerPrice(db, {
    customer_id: customerId, product_id: productId, price_twd: huge,
  }), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => createInventoryAdjustment(db, {
    product_id: productId, date: '2026-12-03', qty_delta: 1,
    unit_cost_milli: huge, reason: 'count',
  }), (e) => e.code === 'BAD_REQUEST');
  // 多列合計超過安全整數：單列合法、合計失真 → 拒絕而非存 REAL
  const many = Array.from({ length: 20 }, () => ({
    product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 10 ** 15,
  }));
  assert.throws(() => createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas', tax_rate: 0, items: many,
  }), (e) => e.code === 'BAD_REQUEST');
  db.close();
});

// ── 中-6 ─────────────────────────────────────────────────────────────
test('中-6: duplicate source_doc_no and re-enable merged duplicate are 409 AppError', () => {
  const { db, supplierId, productId } = setup();
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas', tax_rate: 0,
    source_doc_no: 'SRC-1',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  assert.throws(() => createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-04', import_mode: 'overseas', tax_rate: 0,
    source_doc_no: 'SRC-1',
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }],
  }), (e) => e.code === 'CONFLICT');

  // 合併後停用的重複商品重新啟用 → 409 而非 raw SQLITE
  const masterId = createProduct(db, { name: '重複品', spec: 'A' });
  // 模擬合併後停用的重複主檔：同 norm_key、is_active=0（直接寫 DB 繞過建立去重）。
  const master = db.prepare('select norm_key from products where id = ?').get(masterId);
  const dupId = Number(db.prepare(
    `insert into products (name, spec, product_type, price_unit, is_active, norm_key, created_at, updated_at)
     values ('重複品', 'A', 'part', 'pcs', 0, ?, '2026-01-01', '2026-01-01')`,
  ).run(master.norm_key).lastInsertRowid);
  assert.ok(masterId !== dupId);
  assert.throws(() => updateProduct(db, dupId, { is_active: 1 }),
    (e) => e.code === 'PRODUCT_DUPLICATE' || e.code === 'CONFLICT');
  db.close();
});

test('中-6: sendError maps sqlite constraint to 409, bad query stays 400', () => {
  const captured = {};
  const res = {
    writableEnded: false, headersSent: false,
    writeHead(status) { captured.status = status; this.headersSent = true; },
    end(body) { captured.body = body; },
  };
  const err = new Error('UNIQUE constraint failed: purchases.source_doc_no');
  err.code = 'ERR_SQLITE_ERROR';
  sendError(res, err);
  assert.equal(captured.status, 409);
  assert.throws(() => parseQuery('q=%E0%A4%A'), (e) => e.code === 'BAD_REQUEST');
  assert.equal(parseQuery('q=a=b+c').q, 'a=b c'); // 低7 parseQuery
});

// ── 中-9 ─────────────────────────────────────────────────────────────
test('中-9: CSV same-doc header mismatch rejected in preview', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'erp-csv9-'));
  const started = await startServer({
    dbFile: join(dir, 'inventory.db'), port: 0, openBrowser: false, autoBackup: false,
  });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const { cookie } = await setupAdmin(base);
    const fetchAuthed = authedFetch(cookie);
    const post = (path, body, type = 'text/csv') => fetchAuthed(`${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': type }, body,
    });
    // 主檔先建
    let r = await post('/api/suppliers', JSON.stringify({ name: '供應商甲' }), 'application/json');
    assert.equal(r.status, 200);
    r = await post('/api/products', JSON.stringify({ name: '油封', spec: 'A' }), 'application/json');
    assert.equal(r.status, 200);
    const csv = [
      'doc_no,date,supplier_name,import_mode,tax_rate,customs_duty_twd,freight_twd,product_name,product_spec,qty,unit_price_twd',
      'P-1,2026-12-01,供應商甲,overseas,0,1000,0,油封,A,10,100',
      'P-1,2026-12-02,供應商甲,overseas,0,9999,0,油封,A,5,100',
    ].join('\n');
    r = await post('/api/settings/csv/preview?type=purchases', csv);
    assert.equal(r.status, 200);
    const data = (await r.json()).data;
    assert.equal(data.ready, 0);
    assert.ok(data.errors >= 2);
    assert.match(JSON.stringify(data.rows), /不一致/);
    // 關稅非數字不得靜默 0
    const badFee = csv.replace('9999', 'abc').replace('2026-12-02', '2026-12-01').replace(',1000,', ',abc,');
    r = await post('/api/settings/csv/preview?type=purchases', badFee);
    const data2 = (await r.json()).data;
    assert.equal(data2.ready, 0);
    assert.ok(data2.errors >= 2);
  } finally {
    await started.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 中-10 ────────────────────────────────────────────────────────────
test('中-10: optional pagination on adjustments/customer-prices/statements; supplier stats aggregate', () => {
  const { db, supplierId, customerId, productId } = setup();
  for (let i = 0; i < 3; i++) {
    createInventoryAdjustment(db, {
      product_id: productId, date: `2026-12-0${i + 1}`, qty_delta: 1,
      unit_cost_milli: 1000, reason: 'count',
    });
    upsertCustomerPrice(db, {
      customer_id: customerId, product_id: productId, price_twd: 100 + i,
      effective_from: `2026-12-0${i + 1}`,
    });
  }
  const page = listInventoryAdjustments(db, { page: 1, page_size: 2 });
  assert.equal(page.total, 3);
  assert.equal(page.rows.length, 2);
  assert.equal(listInventoryAdjustments(db, {}).length, 3); // 未帶分頁相容陣列
  const cp = listCustomerPrices(db, { page: 2, page_size: 2 });
  assert.equal(cp.total, 3);
  assert.equal(cp.rows.length, 1);
  const st = listStatements(db, { page: 1, page_size: 10 });
  assert.equal(st.total, 0);
  assert.deepEqual(st.rows, []);

  const suppliers = listParties(db, 'supplier', {});
  const sup = suppliers.find((s) => s.id === supplierId);
  assert.equal(sup.doc_count, 1);
  assert.equal(sup.total_cents, 20000);
  assert.equal(sup.unpaid_cents, 20000);
  db.close();
});

test('中-10: inventory valuation sets grouped correctly', () => {
  const { db, productId } = setup();
  createProduct(db, {
    name: '套件', product_type: 'set', price_unit: 'set',
    components: [{ component_product_id: productId, qty_per_set: 2 }],
  });
  const v = inventoryValuation(db);
  assert.equal(v.sets.length, 1);
  assert.equal(v.sets[0].buildable_qty, 100);
  assert.equal(v.sets[0].components.length, 1);
  db.close();
});

// ── 低3 / 低4 / 低5 ──────────────────────────────────────────────────
test('低3: tx rejects async fn (thenable) and rolls back', () => {
  const { db, productId } = setup();
  assert.throws(() => tx(db, async () => {
    db.prepare('update products set stock_qty = 999 where id = ?').run(productId);
  }), /非同步|thenable|Promise/);
  const row = db.prepare('select stock_qty from products where id = ?').get(productId);
  assert.equal(Number(row.stock_qty), 200);
  db.close();
});

test('低4: addPayment balance from payments sum, not drifted cache', () => {
  const { db, customerId, productId } = setup();
  const sale = createSale(db, salePayload(customerId, productId)); // total 10000
  addPayment(db, 'sale', sale.id, { amount_twd: 4000, paid_date: '2026-12-05', method: 'cash' });
  // 快取漂移：偽造已收 10000（實際加總 4000）→ 仍可收 6000、不可收 6001
  db.prepare('update sales set paid_amount_twd = 10000, paid = 1 where id = ?').run(sale.id);
  assert.throws(
    () => addPayment(db, 'sale', sale.id, { amount_twd: 6001, paid_date: '2026-12-06', method: 'cash' }),
    (e) => e.code === 'BAD_REQUEST',
  );
  const ok = addPayment(db, 'sale', sale.id, { amount_twd: 6000, paid_date: '2026-12-06', method: 'cash' });
  assert.equal(ok.paid_amount_twd, 10000);
  db.close();
});

test('低5: setCheckCleared validates value strictly', () => {
  const { db, customerId, productId } = setup();
  const sale = createSale(db, salePayload(customerId, productId));
  const pay = addPayment(db, 'sale', sale.id, {
    amount_twd: 5000, paid_date: '2026-12-05', method: 'check',
    check_no: 'C1', check_due_date: '2026-12-20',
  });
  setCheckCleared(db, pay.id, 1);
  assert.throws(() => setCheckCleared(db, pay.id, 'yes'), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => setCheckCleared(db, pay.id, 2), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => setCheckCleared(db, pay.id, undefined), (e) => e.code === 'BAD_REQUEST');
  const row = db.prepare('select check_cleared from payments where id = ?').get(pay.id);
  assert.equal(Number(row.check_cleared), 1); // 未被靜默取消
  assert.equal(setCheckCleared(db, pay.id, false).check_cleared, 0);
  db.close();
});

// ── 低6 / 低7 ────────────────────────────────────────────────────────
test('低6: real-date validation in periodFor/reports/dashboard', () => {
  assert.throws(() => periodFor('2026-02-31'), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => periodFor('2026-13-01'), (e) => e.code === 'BAD_REQUEST');
  assert.equal(periodFor('2024-02-29').end, '2024-03-25'); // 閏日合法（>25 歸次月期間）
  const { db } = setup();
  assert.throws(() => invoiceSummaryCsv(db, { from: '2026-02-31' }),
    (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => dashboard(db, '2026-02-31'), (e) => e.code === 'BAD_REQUEST');
  assert.throws(() => dashboard(db, 'not-a-date'), (e) => e.code === 'BAD_REQUEST');
  db.close();
});

test('低7: LIKE wildcards escaped in list searches', () => {
  const { db, supplierId, customerId } = setup();
  const pctId = createProduct(db, { name: '100%油封' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-03', import_mode: 'overseas', tax_rate: 0,
    note: 'a_b',
    items: [{ product_id: pctId, qty: 1, price_unit: 'pcs', unit_price_twd: 100 }],
  });
  createSale(db, salePayload(customerId, pctId, { note: 'axb', date: '2026-12-04', items: [{ product_id: pctId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }] }));
  // q='%' 只應命中含 % 的紀錄（此處進貨備註無 %、銷貨備註無 %）→ 皆 0
  assert.equal(listPurchases(db, { q: '%' }).length ?? listPurchases(db, { q: '%' }).rows?.length, 0);
  const salesPct = listSales(db, { q: '%' });
  assert.equal((salesPct.rows ?? salesPct).length, 0);
  const salesUnderscore = listSales(db, { q: 'a_b' });
  assert.equal((salesUnderscore.rows ?? salesUnderscore).length, 0); // axb 不命中
  const purchasesUnderscore = listPurchases(db, { q: 'a_b' });
  assert.equal((purchasesUnderscore.rows ?? purchasesUnderscore).length, 1);
  assert.equal(listReturns(db, { q: '%' }).length ?? 0, 0);
  assert.equal(listParties(db, 'supplier', { q: '%' }).length, 0);
  assert.equal(listInventoryAdjustments(db, { q: '%' }).length, 0);
  db.close();
});

// ── 低8 ──────────────────────────────────────────────────────────────
test('低8: static symlink to outside file not served', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'erp-symlink-'));
  const secret = join(dir, 'secret.txt');
  writeFileSync(secret, 'TOP-SECRET');
  const link = join(process.cwd(), 'public', '__batch3c_link.txt');
  try { symlinkSync(secret, link); } catch { /* 平台不支援則跳過 */ }
  const started = await startServer({
    dbFile: join(dir, 'inventory.db'), port: 0, openBrowser: false, autoBackup: false,
  });
  try {
    const res = await fetch(`http://127.0.0.1:${started.port}/__batch3c_link.txt`);
    const text = await res.text();
    assert.notEqual(text, 'TOP-SECRET');
    assert.equal(res.status, 404);
  } finally {
    await started.close();
    rmSync(link, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 低9 / 低10 ───────────────────────────────────────────────────────
test('低9: zip entry cap is AppError; same-ms backups do not overwrite', () => {
  assert.throws(
    () => createZip(Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, i) => ({
      name: `f${i}.txt`, data: Buffer.from('x'),
    }))),
    (e) => e.code === 'BAD_REQUEST',
  );
  const { db } = setup();
  const dir = mkdtempSync(join(tmpdir(), 'erp-backup-name-'));
  const now = new Date('2026-12-17T10:00:00.123');
  const a = createBackupBundle(db, dir, { now });
  const b = createBackupBundle(db, dir, { now });
  assert.notEqual(a, b);
  assert.ok(existsSync(a) && existsSync(b));
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.zip')).length, 2);
  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('低10: corrupt auto-backup state does not stall scheduler; keep clamped', () => {
  const db = openDb();
  const set = (k, v) => db.prepare(
    'insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
  ).run(k, v);
  set('last_auto_backup_at', 'garbage');
  set('last_auto_backup_status', 'ok');
  assert.equal(autoBackupDue(db, new Date()), true);
  set('last_auto_backup_status', 'error');
  set('last_auto_backup_attempt_at', 'garbage');
  assert.equal(autoBackupDue(db, new Date()), true);
  set('backup_keep', '999999');
  assert.ok(getBackupSettings(db).backup_keep <= 365);
  set('backup_keep', '-5');
  assert.ok(getBackupSettings(db).backup_keep >= 1);
  set('backup_keep', 'abc');
  assert.ok(getBackupSettings(db).backup_keep >= 1);
  db.close();
});

// ── 低11 ─────────────────────────────────────────────────────────────
test('低11: clearSeedData removes seed payments/attachments orphans', () => {
  const db = openDb();
  const ids = seedDemo(db);
  const saleId = ids.sales[0];
  const purchaseId = ids.purchases[0];
  db.prepare(`insert into payments (doc_type, doc_id, amount_twd, paid_date, method, created_at)
              values ('sale', ?, 100, '2026-11-01', 'cash', '2026-11-01T00:00:00Z')`).run(saleId);
  db.prepare(`insert into attachments (doc_type, doc_id, stored_name, original_name, mime, size_bytes, sha256, created_at)
              values ('purchase', ?, 'seed-orphan-test.pdf', 'x.pdf', 'application/pdf', 1, 'abc', '2026-11-01T00:00:00Z')`)
    .run(purchaseId);
  const dir = mkdtempSync(join(tmpdir(), 'erp-seed-clear-'));
  clearSeedData(db, { backupDir: join(dir, 'backups') });
  assert.equal(Number(db.prepare('select count(*) c from payments where doc_id = ?').get(saleId).c), 0);
  assert.equal(Number(db.prepare('select count(*) c from attachments where doc_id = ?').get(purchaseId).c), 0);
  rmSync(dir, { recursive: true, force: true });
  db.close();
});

// ── 低12 ─────────────────────────────────────────────────────────────
test('低12: productHistory includes set-component shipments both ways', () => {
  const { db, customerId, productId } = setup();
  const setId = createProduct(db, {
    name: '套件', product_type: 'set', price_unit: 'set',
    components: [{ component_product_id: productId, qty_per_set: 2 }],
  });
  createSale(db, {
    customer_id: customerId, date: '2026-12-02', tax_rate: 0,
    items: [{ product_id: setId, qty: 3, price_unit: 'set', unit_price_twd: 5000 }],
  });
  // part 視角：經 set 出貨 3 組 × 2 = 6 個
  const partHistory = productHistory(db, productId);
  assert.equal(partHistory.component_sales.length, 1);
  assert.equal(partHistory.component_sales[0].qty, 6);
  assert.equal(partHistory.component_sales[0].set_product_name, '套件');
  // set 視角：組成零件出貨列
  const setHistory = productHistory(db, setId);
  assert.equal(setHistory.sales.length, 1);
  assert.equal(setHistory.component_sales.length, 1);
  assert.equal(setHistory.component_sales[0].component_name, '油封');
  assert.equal(setHistory.component_sales[0].qty, 6);
  db.close();
});
