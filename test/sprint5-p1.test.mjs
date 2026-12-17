// Sprint 5 驗收：D10 部分付款、D11 對帳單防重、D14 自動備份、D16 稅率受控。
// 手算（台幣分）：105000-40000=65000；40000+65000=105000；帳齡 10000+20000+30000=60000。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { createProduct } from '../src/repo/products.mjs';
import { createParty } from '../src/repo/parties.mjs';
import { createPurchase, getPurchase, updatePurchase } from '../src/repo/purchases.mjs';
import { createSale, deleteSale, getSale, updateSale } from '../src/repo/sales.mjs';
import { addPayment, aging, deletePayment, listPayments } from '../src/repo/payments.mjs';
import { createStatement, setStatementStatus } from '../src/repo/statements.mjs';
import { backupDb, getBackupSettings, resolveBackupDir, runAutoBackup, verifyBackupFile } from '../src/backup.mjs';
import { startServer } from '../server.mjs';

function setup() {
  const db = openDb();
  const supplierId = createParty(db, 'supplier', { name: '供應商' });
  const customerId = createParty(db, 'customer', { name: '客戶' });
  const productId = createProduct(db, { name: '油封', spec: '20*30*4' });
  createPurchase(db, {
    supplier_id: supplierId, date: '2026-08-01', import_mode: 'overseas', tax_rate: 0,
    items: [{ product_id: productId, qty: 1000, price_unit: 'pcs', unit_price_twd: 500 }],
  });
  return { db, supplierId, customerId, productId };
}

function sale105k(db, customerId, productId, date = '2026-12-01') {
  // 100 × 1000 = 100000，未稅；稅 5% = 5000；含稅 105000。
  return createSale(db, {
    customer_id: customerId, date, tax_rate: 0.05,
    items: [{ product_id: productId, qty: 100, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
}

test('D10-T1 partial payments reach paid with two records', () => {
  const { db, customerId, productId } = setup();
  const sale = sale105k(db, customerId, productId);
  const first = addPayment(db, 'sale', sale.id, { amount_twd: 40000, paid_date: '2026-12-05', method: '匯款' });
  assert.equal(first.payment_status, 'partial');
  assert.equal(first.balance_twd, 65000);
  let header = getSale(db, sale.id).header;
  assert.equal(header.paid_amount_twd, 40000);
  assert.equal(header.paid, 0);
  const second = addPayment(db, 'sale', sale.id, { amount_twd: 65000, paid_date: '2026-12-10' });
  assert.equal(second.payment_status, 'paid');
  header = getSale(db, sale.id).header;
  assert.equal(header.paid_amount_twd, 105000);
  assert.equal(header.paid, 1);
  assert.equal(listPayments(db, 'sale', sale.id).length, 2);
});

test('D10-T2 overpayment rejected and payment deletion rolls back', () => {
  const { db, customerId, productId } = setup();
  const sale = sale105k(db, customerId, productId);
  addPayment(db, 'sale', sale.id, { amount_twd: 40000, paid_date: '2026-12-05' });
  assert.throws(
    () => addPayment(db, 'sale', sale.id, { amount_twd: 70000, paid_date: '2026-12-06' }),
    (err) => err.code === 'BAD_REQUEST' && err.details.balance_twd === 65000,
  );
  assert.throws(
    () => addPayment(db, 'sale', sale.id, { amount_twd: 1000, paid_date: '2026-11-30' }),
    /不可早於單據日期/,
  );
  const [payment] = listPayments(db, 'sale', sale.id);
  const summary = deletePayment(db, payment.id);
  assert.equal(summary.paid_amount_twd, 0);
  assert.equal(getSale(db, sale.id).header.paid, 0);
});

test('D10-T3 statement settlement creates balance payment and void removes only it', () => {
  const { db, customerId, productId } = setup();
  const s1 = createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  const s2 = createSale(db, {
    customer_id: customerId, date: '2026-12-05', tax_rate: 0,
    items: [{ product_id: productId, qty: 50, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  addPayment(db, 'sale', s1.id, { amount_twd: 10000, paid_date: '2026-12-02' }); // 已付清
  addPayment(db, 'sale', s2.id, { amount_twd: 20000, paid_date: '2026-12-06' }); // 餘額 30000
  const stmt = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25',
  });
  setStatementStatus(db, stmt, 'issued');
  setStatementStatus(db, stmt, 'paid');
  assert.equal(getSale(db, s2.id).header.paid_amount_twd, 50000);
  const auto = listPayments(db, 'sale', s2.id).filter((p) => p.note?.startsWith('對帳單結清'));
  assert.equal(auto.length, 1);
  assert.equal(auto[0].amount_twd, 30000);
  setStatementStatus(db, stmt, 'void');
  assert.equal(getSale(db, s2.id).header.paid_amount_twd, 20000); // 手動保留
  assert.equal(getSale(db, s1.id).header.paid_amount_twd, 10000);
  assert.equal(listPayments(db, 'sale', s2.id).length, 1);
});

test('D10-T4 aging buckets by document age', () => {
  const { db, customerId, productId } = setup();
  const mk = (date, qty) => createSale(db, {
    customer_id: customerId, date, tax_rate: 0,
    items: [{ product_id: productId, qty, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  mk('2026-12-04', 10); // 10 天前，10000
  mk('2026-10-30', 20); // 45 天前，20000
  mk('2026-09-05', 30); // 100 天前，30000
  const result = aging(db, 'customer', '2026-12-14', { basis: 'doc' }); // Sprint 10：預設改到期日基準，本案例驗單據日基準
  assert.equal(result.parties.length, 1);
  assert.equal(result.parties[0].d0_30, 10000);
  assert.equal(result.parties[0].d31_60, 20000);
  assert.equal(result.parties[0].d61_90, 0);
  assert.equal(result.parties[0].d91_plus, 30000);
  assert.equal(result.totals.total, 60000);
});

test('D11-T1 overlapping statement rejected, void frees the period', () => {
  const { db, customerId } = setup();
  const otherId = createParty(db, 'customer', { name: '另一客戶' });
  const first = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25',
  });
  assert.throws(
    () => createStatement(db, {
      type: 'customer', party_id: customerId,
      period_start: '2026-12-01', period_end: '2026-12-31',
    }),
    (err) => err.code === 'CONFLICT' && /ST202612-C-001/.test(err.message),
  );
  // 不同客戶同期間可建立。
  createStatement(db, {
    type: 'customer', party_id: otherId,
    period_start: '2026-11-26', period_end: '2026-12-25',
  });
  setStatementStatus(db, first, 'void');
  const recreated = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-12-01', period_end: '2026-12-31',
  });
  assert.ok(recreated > 0);
});

test('D11-T2 status flow and period locking follow void', () => {
  const { db, customerId, productId } = setup();
  const stmt = createStatement(db, {
    type: 'customer', party_id: customerId,
    period_start: '2026-11-26', period_end: '2026-12-25',
  });
  setStatementStatus(db, stmt, 'issued');
  // issued 鎖定期間：期間內新銷貨被拒。
  assert.throws(() => createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  }), /鎖定/);
  setStatementStatus(db, stmt, 'paid');
  setStatementStatus(db, stmt, 'void');
  assert.throws(() => setStatementStatus(db, stmt, 'issued'), /不能從 void/);
  // void 解鎖：可再建期間內銷貨。
  const sale = createSale(db, {
    customer_id: customerId, date: '2026-12-01', tax_rate: 0,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.ok(sale.id > 0);
});

test('D14-T1 auto backup creates verified copies and prunes to keep', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint5-backup-'));
  try {
    const db = openDb(join(dir, 'app.db'));
    const set = (k, v) => db.prepare(
      'insert into settings (key,value) values (?,?) on conflict(key) do update set value=excluded.value',
    ).run(k, v);
    set('backup_dir', join(dir, 'main'));
    set('backup_secondary_dir', join(dir, 'second'));
    set('backup_keep', '3');
    // 手動備份不應被自動保留政策刪除。
    writeFileSync(join(dir, 'placeholder'), 'x');
    mkdirSync(join(dir, 'main'), { recursive: true });
    writeFileSync(join(dir, 'main', '進銷存-20260101-000000-000.db'), 'manual');
    let last;
    for (let i = 0; i < 5; i++) {
      last = runAutoBackup(db, { baseDir: dir, now: new Date(Date.now() + i * 1000) });
      assert.equal(last.error, null);
      assert.ok(verifyBackupFile(last.path));
    }
    const mainFiles = readdirSync(join(dir, 'main'));
    assert.equal(mainFiles.filter((f) => f.startsWith('進銷存-auto-')).length, 3);
    assert.ok(mainFiles.includes('進銷存-20260101-000000-000.db'));
    assert.equal(readdirSync(join(dir, 'second')).filter((f) => f.startsWith('進銷存-auto-')).length, 3);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('D14-T2 relative backup dir resolves to one place for auto and manual backup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint5-backup-rel-'));
  try {
    const db = openDb(join(dir, 'app.db'));
    const set = (k, v) => db.prepare(
      'insert into settings (key,value) values (?,?) on conflict(key) do update set value=excluded.value',
    ).run(k, v);
    set('backup_dir', 'backups');
    set('backup_secondary_dir', 'backups-second');
    set('backup_keep', '2');
    // 解析基準為程式根目錄：相對目錄解析後為絕對路徑，次要目錄同規則。
    const cfg = getBackupSettings(db);
    assert.ok(isAbsolute(cfg.backup_dir_resolved));
    assert.equal(cfg.backup_dir_resolved, resolveBackupDir('backups'));
    assert.equal(dirname(cfg.backup_secondary_dir_resolved), dirname(cfg.backup_dir_resolved));
    // 絕對路徑原樣保留。
    assert.equal(resolveBackupDir(join(dir, 'abs')), join(dir, 'abs'));
    // 以暫存目錄模擬程式根目錄：自動備份與手動（立即）備份落在同一目錄。
    const manualPath = backupDb(db, resolveBackupDir('backups', dir));
    let last;
    for (let i = 0; i < 4; i++) {
      last = runAutoBackup(db, { baseDir: dir, now: new Date(Date.now() + i * 1000) });
      assert.equal(last.error, null);
    }
    assert.equal(dirname(last.path), dirname(manualPath));
    assert.equal(dirname(last.secondaryPath), join(dir, 'backups-second'));
    // 保留政策只刪該目錄 auto 前綴：手動備份保留、auto 留最近 2 份。
    const files = readdirSync(join(dir, 'backups'));
    assert.equal(files.filter((f) => f.startsWith('進銷存-auto-')).length, 2);
    assert.ok(files.includes(manualPath.split(/[\\/]/).pop()));
    assert.equal(readdirSync(join(dir, 'backups-second')).filter((f) => f.startsWith('進銷存-auto-')).length, 2);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('D16-T1 tax rate whitelist on sales, purchases and settings', async () => {
  const { db, supplierId, customerId, productId } = setup();
  for (const rate of [0.5, 5, 0.03]) {
    assert.throws(() => createSale(db, {
      customer_id: customerId, date: '2026-12-01', tax_rate: rate,
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
    }), (err) => err.code === 'BAD_REQUEST' && /僅可使用 0/.test(err.message));
    assert.throws(() => createPurchase(db, {
      supplier_id: supplierId, date: '2026-12-01', import_mode: 'local', tax_rate: rate,
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
    }), /僅可使用 0/);
  }
  for (const rate of [0, 0.05]) {
    const sale = createSale(db, {
      customer_id: customerId, date: '2026-12-01', tax_rate: rate,
      items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
    });
    assert.ok(sale.id > 0);
  }
  // 海外模式傳非白名單稅率仍被 D4 強制歸零，不報錯。
  const overseas = createPurchase(db, {
    supplier_id: supplierId, date: '2026-12-02', import_mode: 'overseas', tax_rate: 0.5,
    items: [{ product_id: productId, qty: 1, price_unit: 'pcs', unit_price_twd: 1000 }],
  });
  assert.equal(getPurchase(db, overseas.id).header.tax_rate, 0);
  db.close();

  // 設定 API：非法預設稅率被拒，合法變更留稽核。
  const dir = mkdtempSync(join(tmpdir(), 'sprint5-settings-'));
  const { port, close } = await startServer({ dbFile: join(dir, 'app.db'), port: 0, openBrowser: false, autoBackup: false });
  try {
    const base = `http://127.0.0.1:${port}`;
    const setupRes = await fetch(`${base}/api/auth/setup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    assert.ok([200, 201].includes(setupRes.status), `setup ${setupRes.status}`);
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    const bad = await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ default_tax_rate: '0.1' }),
    });
    assert.equal(bad.status, 400);
    const good = await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ default_tax_rate: '0' }),
    });
    assert.equal(good.status, 200);
    const check = new DatabaseSync(join(dir, 'app.db'), { readOnly: true });
    const audit = check.prepare("select count(*) as c from audit_log where table_name='settings'").get();
    assert.ok(Number(audit.c) >= 1);
    check.close();
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D10 edit below paid amount and delete with payments are refused', () => {
  const { db, customerId, productId } = setup();
  const sale = sale105k(db, customerId, productId);
  addPayment(db, 'sale', sale.id, { amount_twd: 40000, paid_date: '2026-12-05' });
  assert.throws(
    () => updatePurchase(db, 999999, {}),
    /找不到/,
  );
  assert.throws(() => updateSale(db, sale.id, {
    tax_rate: 0,
    items: [{ product_id: productId, qty: 10, price_unit: 'pcs', unit_price_twd: 1000 }],
  }), (err) => err.code === 'CONFLICT' && /低於已付金額/.test(err.message));
  assert.throws(() => deleteSale(db, sale.id), /付款紀錄/);
});
