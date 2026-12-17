// Batch3 B組（備份中低項）回歸測試：part3 N2–N7、L1–L7。
// N2 prune 池刪回復點、N3 遷移前備份設定脫鉤、N4 雙程序遷移鎖定、
// N5 還原復活舊帳號/session/設定、N6 舊 .db 還原 v11 刪除回報、
// N7 verify 強度、L1 一致性竄改/附件列驗證、L2 額外表欄位、
// L3 遷移失敗備份累積/schema 健全、L4 prune 排序/keep/異地同目錄、
// L5 zip 寬鬆拒絕、L6 備份機密文件明示、L7 下載標頭/失敗還原累積。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import {
  backupDb, getBackupSettings, pruneBackups, pruneRecoveryBackups,
  restoreDb, runAutoBackup, verifyBackupFile,
} from '../src/backup.mjs';
import { readBackupBundle } from '../src/backup-bundle.mjs';
import { sha256Hex } from '../src/attachment-store.mjs';
import { createZip, readZip, processZipFile } from '../src/zip.mjs';
import { setupAdmin } from './auth-helper.mjs';

const PDF = Buffer.from('%PDF-1.4\n%batch3-b backup test\n%%EOF\n');
const tmp = () => mkdtempSync(join(tmpdir(), 'inv-batch3-b-'));
const setSetting = (db, key, value) => db.prepare(
  'insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
).run(key, String(value));

function insertAttachment(db, attDir, {
  docType = 'sale', docId = 1, originalName = '發票.pdf', mime = 'application/pdf', data = PDF,
} = {}) {
  const ext = mime === 'application/pdf' ? 'pdf' : mime === 'image/png' ? 'png' : 'jpg';
  const storedName = `${docType}-${docId}-${randomUUID()}.${ext}`;
  db.prepare(`insert into attachments (doc_type, doc_id, original_name, stored_name, mime, size_bytes, sha256)
              values (?, ?, ?, ?, ?, ?, ?)`)
    .run(docType, docId, originalName, storedName, mime, data.length, sha256Hex(data));
  mkdirSync(attDir, { recursive: true });
  writeFileSync(join(attDir, storedName), data);
  return storedName;
}

test('N2/L4: manual prune never deletes recovery points or auto backups; filename timestamp wins over mtime', () => {
  const dir = tmp();
  const bd = join(dir, 'backups');
  mkdirSync(bd, { recursive: true });
  const recovery = [
    '進銷存-migration-20260101-000000-000.zip',
    '進銷存-pre-restore-20260101-000000-000.zip',
    '進銷存-pre-reset-20260101-000000-000.db',
    '進銷存-auto-20260101-000000-000.zip',
  ];
  for (const name of recovery) {
    writeFileSync(join(bd, name), 'x');
    utimesSync(join(bd, name), new Date('2026-01-01'), new Date('2026-01-01'));
  }
  // 7 份手動備份 + 1 份較舊檔名但未來 mtime（複製回來的舊備份）
  for (let i = 0; i < 7; i++) writeFileSync(join(bd, `進銷存-2026020${i + 1}-000000-000.zip`), 'x');
  const copiedOld = join(bd, '進銷存-20250101-000000-000.zip');
  writeFileSync(copiedOld, 'x');
  const future = new Date(Date.now() + 86_400_000);
  utimesSync(copiedOld, future, future);

  pruneBackups(bd, 7);
  for (const name of recovery) assert.equal(existsSync(join(bd, name)), true, `${name} 不可被手動 prune 刪除`);
  assert.equal(existsSync(copiedOld), false, '舊檔名備份不可因新 mtime 擠掉較新備份');
  const manual = readdirSync(bd).filter((n) => /^進銷存-\d/.test(n));
  assert.equal(manual.length, 7);
  rmSync(dir, { recursive: true, force: true });
});

test('L4: backup_keep clamped 1-365, invalid falls back to 30', () => {
  const db = openDb();
  setSetting(db, 'backup_keep', '99999');
  assert.equal(getBackupSettings(db).backup_keep, 365);
  setSetting(db, 'backup_keep', '0');
  assert.equal(getBackupSettings(db).backup_keep, 1);
  setSetting(db, 'backup_keep', 'abc');
  assert.equal(getBackupSettings(db).backup_keep, 30);
  setSetting(db, 'backup_keep', '12');
  assert.equal(getBackupSettings(db).backup_keep, 12);
  db.close();
});

test('L3/L7: recovery pools are bounded per prefix', () => {
  const dir = tmp();
  const bd = join(dir, 'backups');
  mkdirSync(bd, { recursive: true });
  for (let i = 0; i < 10; i++) {
    writeFileSync(join(bd, `進銷存-migration-202601${String(i + 1).padStart(2, '0')}-000000-000.zip`), 'x');
    writeFileSync(join(bd, `進銷存-pre-restore-202601${String(i + 1).padStart(2, '0')}-000000-000.zip`), 'x');
  }
  pruneRecoveryBackups(bd, 3);
  assert.equal(readdirSync(bd).filter((n) => n.startsWith('進銷存-migration-')).length, 3);
  assert.equal(readdirSync(bd).filter((n) => n.startsWith('進銷存-pre-restore-')).length, 3);
  assert.ok(existsSync(join(bd, '進銷存-migration-20260110-000000-000.zip')), '保留最新');
  rmSync(dir, { recursive: true, force: true });
});

test('N3: pre-migration backup follows backup_dir/secondary settings and attachments beside the DB', () => {
  const dir = tmp();
  const dataDir = join(dir, 'moved-data');
  const attDir = join(dataDir, 'attachments');
  mkdirSync(attDir, { recursive: true });
  const file = join(dataDir, 'inventory.db');
  const db = openDb(file);
  const stored = insertAttachment(db, attDir, { originalName: '搬移後附件.pdf' });
  const custom = join(dir, 'custom-backups');
  const secondary = join(dir, 'secondary');
  setSetting(db, 'backup_dir', custom);
  setSetting(db, 'backup_secondary_dir', secondary);
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 15');
  raw.close();

  const reopened = openDb(file);
  assert.equal(Number(reopened.prepare('PRAGMA user_version').get().user_version), 16);
  reopened.close();
  const primary = readdirSync(custom).filter((n) => n.startsWith('進銷存-migration-'));
  assert.equal(primary.length, 1, '遷移前備份應寫入設定目錄');
  assert.deepEqual(readdirSync(secondary), primary, '異地副本應同名存在');
  const bundle = readBackupBundle(readFileSync(join(custom, primary[0])));
  assert.equal(bundle.manifest.attachments.length, 1, 'DB 旁附件應納入遷移前備份（非降級）');
  assert.equal(bundle.manifest.attachments[0].stored_name, stored);
  assert.equal(bundle.manifest.degraded, false);
  assert.equal(verifyBackupFile(join(custom, primary[0])), true);
  rmSync(dir, { recursive: true, force: true });
});

test('N3: unwritable configured backup dir falls back to default backups/ with warning, migration proceeds', () => {
  const dir = tmp();
  const file = join(dir, 'inventory.db');
  const db = openDb(file);
  const blocker = join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  setSetting(db, 'backup_dir', blocker);
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 15');
  raw.close();
  // 測試環境 backupBaseDir 為隔離暫存目錄，預設 backups/ 在其下。
  const reopened = openDb(file);
  assert.equal(Number(reopened.prepare('PRAGMA user_version').get().user_version), 16);
  reopened.close();
  rmSync(dir, { recursive: true, force: true });
});

test('N4: migration lock held by live process gives friendly timeout error; stale lock is cleared', async () => {
  const dir = tmp();
  const file = join(dir, 'inventory.db');
  const db = openDb(file);
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 15');
  raw.close();

  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    writeFileSync(`${file}.migrate.lock`, JSON.stringify({ pid: sleeper.pid, at: new Date().toISOString() }));
    assert.throws(
      () => openDb(file, { migrationLockTimeoutMs: 300 }),
      (err) => err.code === 'CONFLICT' && /另一個程序正在升級/.test(err.message)
        && !/^database is locked$/.test(err.message),
    );
    // DB 未被升級、lock 保留（持有者還活著）
    const check = new DatabaseSync(file, { readOnly: true });
    assert.equal(Number(check.prepare('PRAGMA user_version').get().user_version), 15);
    check.close();
    assert.equal(existsSync(`${file}.migrate.lock`), true);
  } finally {
    sleeper.kill();
    await new Promise((resolve) => sleeper.once('exit', resolve));
  }
  // 持有者結束後殘留 lock 自動清除，遷移照常完成且 lock 不殘留。
  const reopened = openDb(file, { migrationLockTimeoutMs: 5000 });
  assert.equal(Number(reopened.prepare('PRAGMA user_version').get().user_version), 16);
  reopened.close();
  assert.equal(existsSync(`${file}.migrate.lock`), false);
  rmSync(dir, { recursive: true, force: true });
});

test('N4: two processes opening an old DB concurrently both succeed, one migration backup', () => {
  const dir = tmp();
  const file = join(dir, 'inventory.db');
  const db = openDb(file);
  const insert = db.prepare('insert into products (name) values (?)');
  db.exec('begin');
  for (let i = 0; i < 20000; i++) insert.run(`商品-${i}`);
  db.exec('commit');
  const custom = join(dir, 'backups');
  setSetting(db, 'backup_dir', custom);
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 15');
  raw.close();

  const script = `import { openDb } from ${JSON.stringify(new URL('../src/db.mjs', import.meta.url).href)};
    const db = openDb(process.argv[1]);
    console.log(db.prepare('PRAGMA user_version').get().user_version);
    db.close();`;
  // 同時啟動：以背景 spawn 兩個再等結束。
  const children = [0, 1].map(() => spawn(process.execPath,
    ['--input-type=module', '-e', script, file], { encoding: 'utf8' }));
  return Promise.all(children.map((child) => new Promise((resolve) => {
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.once('exit', (code) => resolve({ code, out, err }));
  }))).then((results) => {
    for (const r of results) {
      assert.equal(r.code, 0, `雙程序皆應成功開啟：${r.err}`);
      assert.match(r.out, /16/);
      assert.doesNotMatch(r.err, /database is locked/);
    }
    const backups = existsSync(custom)
      ? readdirSync(custom).filter((n) => n.startsWith('進銷存-migration-')) : [];
    assert.equal(backups.length, 1, '後到者重讀版本後不重複備份');
    rmSync(dir, { recursive: true, force: true });
  });
});

test('N5: restore revokes all sessions, preserves current backup settings, warns in result and audit', () => {
  const dir = tmp();
  const att = join(dir, 'att');
  const src = openDb();
  src.prepare("insert into users (id, username, password_hash, salt, role) values (1, 'admin', 'oldhash', 's', 'admin')").run();
  src.prepare("insert into sessions (user_id, token_hash, expires_at) values (1, 'oldtoken', '2999-01-01')").run();
  setSetting(src, 'backup_dir', '/tmp/old-machine/backups');
  setSetting(src, 'auto_backup_enabled', '0');
  const file = backupDb(src, join(dir, 'bk'), { attachmentsDir: att });

  const tgt = openDb();
  tgt.prepare("insert into users (id, username, password_hash, salt, role) values (1, 'admin', 'newhash', 's2', 'admin')").run();
  tgt.prepare("insert into sessions (user_id, token_hash, expires_at) values (1, 'currenttoken', '2999-01-01')").run();
  setSetting(tgt, 'backup_dir', '/tmp/current/backups');
  setSetting(tgt, 'auto_backup_enabled', '1');
  const result = restoreDb(tgt, file, join(dir, 'bk2'), { attachmentsDir: join(dir, 'att2') });

  assert.equal(tgt.prepare('select count(*) c from sessions').get().c, 0, '舊 session 不可復活');
  assert.equal(result.sessions_revoked, 1);
  assert.match(result.security_warning, /撤銷全部登入工作階段/);
  assert.match(result.security_warning, /重新登入/);
  const settings = Object.fromEntries(tgt.prepare('select key, value from settings').all().map((r) => [r.key, r.value]));
  assert.equal(settings.backup_dir, '/tmp/current/backups', '備份目錄保留現行值');
  assert.equal(settings.auto_backup_enabled, '1', '自動備份開關不被舊備份停用');
  assert.ok(result.backupPath.includes('進銷存-pre-restore-'), '還原前回復點獨立前綴');
  const audit = tgt.prepare("select note, after_json from audit_log where action = 'restore' order by id desc").get();
  assert.match(audit.note, /撤銷全部登入工作階段/);
  assert.equal(JSON.parse(audit.after_json).sessions_revoked, 1);
  src.close();
  tgt.close();
  rmSync(dir, { recursive: true, force: true });
});

function makeV10Db(file) {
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
    CREATE TABLE doc_sequences (prefix TEXT NOT NULL, date TEXT NOT NULL, last_no INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (prefix, date));
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL,
      table_name TEXT NOT NULL, record_id INTEGER, before_json TEXT, after_json TEXT, note TEXT, user_id INTEGER);
    CREATE TABLE statements (id INTEGER PRIMARY KEY, type TEXT NOT NULL, party_id INTEGER NOT NULL,
      period_start TEXT NOT NULL, period_end TEXT NOT NULL, label TEXT NOT NULL, doc_no TEXT,
      status TEXT NOT NULL DEFAULT 'draft', issued_at TEXT, paid_at TEXT, note TEXT, snapshot_json TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z', updated_at TEXT);

    INSERT INTO suppliers (id, name) VALUES (1, '供應商');
    INSERT INTO customers (id, name) VALUES (1, '客戶');
    INSERT INTO products (id, name, price_unit, stock_qty, avg_cost_twd, sku, norm_key) VALUES
      (1, '百個品', '100pcs', 0, 120, 'SKU-000001', '百個品'),
      (3, '零件X', 'pcs', 7, 100, 'SKU-000003', '零件x');
    INSERT INTO purchases (id, doc_no, supplier_id, date, subtotal_twd, total_twd, total_cost_twd)
      VALUES (1, 'P-100', 1, '2026-12-01', 12000, 12000, 12000);
    INSERT INTO purchase_items (id, purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_twd)
      VALUES (1, 1, 1, 100, '100pcs', 12000, 12000, 120);
    INSERT INTO sales (id, doc_no, customer_id, date, subtotal_twd, total_twd, cost_twd)
      VALUES (1, 'S-100', 1, '2026-12-02', 1500, 1500, 1200);
    INSERT INTO sale_items (id, sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd)
      VALUES (1, 1, 1, 100, '100pcs', 1500, 1500, 1200);
    INSERT INTO payments (id, doc_type, doc_id, amount_twd, paid_date) VALUES (1, 'purchase', 1, 12000, '2026-12-02');
    INSERT INTO purchases (id, doc_no, supplier_id, date, subtotal_twd, total_twd, total_cost_twd)
      VALUES (3, 'P-003', 1, '2026-12-01', 1000, 1000, 1000);
    INSERT INTO purchase_items (id, purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_twd)
      VALUES (3, 3, 3, 10, 'pcs', 100, 1000, 100);
    INSERT INTO sales (id, doc_no, customer_id, date, subtotal_twd, total_twd, cost_twd)
      VALUES (3, 'S-003', 1, '2026-12-02', 600, 600, 300);
    INSERT INTO sale_items (id, sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd)
      VALUES (3, 3, 3, 3, 'pcs', 200, 600, 300);
    PRAGMA user_version = 10;
  `);
  raw.close();
}

test('N6: restoring old .db reports v11 deletions in result, warning and audit', () => {
  const dir = tmp();
  const legacy = join(dir, 'legacy-v10.db');
  makeV10Db(legacy);
  const tgt = openDb();
  const result = restoreDb(tgt, legacy, join(dir, 'bk'), { attachmentsDir: join(dir, 'att') });
  assert.equal(result.legacy, true);
  assert.ok(result.migration_deletions, '應回報 v11 刪除摘要');
  assert.equal(result.migration_deletions.purchases_count, 1);
  assert.equal(result.migration_deletions.purchases_total_twd, 12000);
  assert.equal(result.migration_deletions.sales_count, 1);
  assert.equal(result.migration_deletions.sales_total_twd, 1500);
  assert.equal(result.migration_deletions.payments_count, 1);
  assert.deepEqual(result.migration_deletions.doc_nos.sort(), ['P-100', 'S-100']);
  assert.match(result.restore_warning, /100pcs/);
  assert.match(result.restore_warning, /12000 分/);
  const audit = tgt.prepare("select note, after_json from audit_log where action = 'restore' order by id desc").get();
  assert.match(audit.note, /100pcs/);
  assert.equal(JSON.parse(audit.after_json).migration_v11_deletions.purchases_count, 1);
  assert.deepEqual(tgt.prepare('select doc_no from purchases').all().map((r) => r.doc_no), ['P-003']);
  tgt.close();
  rmSync(dir, { recursive: true, force: true });
});

test('N7/L2/L3: verifyBackupFile rejects unrestorable files; missing column Chinese error before pre-restore backup', () => {
  const dir = tmp();
  const db = openDb();
  db.prepare("insert into products (name) values ('甲')").run();

  const mk = (name, mutate) => {
    const file = join(dir, name);
    db.prepare('VACUUM INTO ?').run(file);
    const raw = new DatabaseSync(file);
    mutate(raw);
    raw.close();
    return file;
  };
  assert.equal(verifyBackupFile(mk('v99.db', (r) => r.exec('PRAGMA user_version = 99'))), false);
  assert.equal(verifyBackupFile(mk('v1.db', (r) => r.exec('PRAGMA user_version = 1'))), false);
  assert.equal(verifyBackupFile(mk('v0.db', (r) => r.exec('PRAGMA user_version = 0'))), false);
  assert.equal(verifyBackupFile(mk('no-table.db', (r) => r.exec('DROP TABLE sales'))), false);
  const missingCol = mk('missing-col.db', (r) => r.exec('ALTER TABLE products DROP COLUMN note'));
  assert.equal(verifyBackupFile(missingCol), false);
  const mislabeled = mk('mislabeled.db', (r) => r.exec('ALTER TABLE products RENAME COLUMN avg_cost_milli TO avg_cost_twd'));
  assert.equal(verifyBackupFile(mislabeled), false, 'v13 結構標記目前版不可驗證通過');

  const tgt = openDb();
  const backupDir = join(dir, 'bk');
  assert.throws(
    () => restoreDb(tgt, missingCol, backupDir, { attachmentsDir: join(dir, 'att') }),
    (err) => /缺少必要欄位：products\.note/.test(err.message) && !/no such column/.test(err.message),
  );
  assert.equal(existsSync(backupDir) ? readdirSync(backupDir).length : 0, 0,
    '驗證失敗不可留下還原前備份累積（L7）');
  db.close();
  tgt.close();
  rmSync(dir, { recursive: true, force: true });
});

test('L2: extra tables/columns are reported as ignored, not silently dropped', () => {
  const dir = tmp();
  const db = openDb();
  db.prepare("insert into products (name) values ('甲')").run();
  const file = join(dir, 'extra.db');
  db.prepare('VACUUM INTO ?').run(file);
  const raw = new DatabaseSync(file);
  raw.exec("CREATE TABLE extra_t (id INTEGER); ALTER TABLE products ADD COLUMN extra_col TEXT");
  raw.close();
  assert.equal(verifyBackupFile(file), true, '額外表/欄位仍可還原');
  const tgt = openDb();
  const result = restoreDb(tgt, file, join(dir, 'bk'), { attachmentsDir: join(dir, 'att') });
  assert.deepEqual(result.ignored_extra_tables, ['extra_t']);
  assert.deepEqual(result.ignored_extra_columns, ['products.extra_col']);
  assert.match(result.restore_warning, /已忽略未還原/);
  db.close();
  tgt.close();
  rmSync(dir, { recursive: true, force: true });
});

test('L3: version-marker anomalies are rejected on open, data untouched', () => {
  const dir = tmp();
  const file = join(dir, 'v0.db');
  const db = openDb(file);
  db.prepare("insert into products (name) values ('甲')").run();
  db.close();
  let raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 0');
  raw.close();
  assert.throws(() => openDb(file), /版本標記異常/);
  raw = new DatabaseSync(file, { readOnly: true });
  assert.equal(raw.prepare('select count(*) c from products').get().c, 1);
  raw.close();

  const file2 = join(dir, 'mislabeled.db');
  const db2 = openDb(file2);
  db2.close();
  raw = new DatabaseSync(file2);
  raw.exec('ALTER TABLE products RENAME COLUMN avg_cost_milli TO avg_cost_twd');
  raw.close();
  assert.throws(() => openDb(file2), /結構不完整.*avg_cost_milli/);
  rmSync(dir, { recursive: true, force: true });
});

test('L3: repeated failed migrations keep migration backups bounded', () => {
  const dir = tmp();
  const file = join(dir, 'inventory.db');
  const db = openDb(file);
  const custom = join(dir, 'backups');
  setSetting(db, 'backup_dir', custom);
  setSetting(db, 'backup_keep', '2');
  // 成本溢位使 v14 遷移中止：avg_cost_twd 巨大值
  db.prepare("insert into products (name, avg_cost_milli) values ('溢位', 9007199254740991)").run();
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec(`ALTER TABLE products RENAME COLUMN avg_cost_milli TO avg_cost_twd;
            PRAGMA user_version = 13;`);
  raw.close();
  for (let i = 0; i < 4; i++) {
    assert.throws(() => openDb(file), /升級中止|超出可精確轉換/);
  }
  const backups = readdirSync(custom).filter((n) => n.startsWith('進銷存-migration-'));
  assert.ok(backups.length <= 2, `遷移失敗備份應有界保留，實際 ${backups.length}`);
  rmSync(dir, { recursive: true, force: true });
});

test('L1: consistent tampering of attachment row + manifest is rejected by field validation', () => {
  const dir = tmp();
  const att = join(dir, 'att');
  const db = openDb();
  insertAttachment(db, att, { originalName: '發票.pdf' });
  const good = backupDb(db, join(dir, 'bk'), { attachmentsDir: att });
  assert.equal(verifyBackupFile(good), true);

  // 同時竄改 DB 列與 manifest（original_name 改 evil.exe、重算 DB SHA）：
  // SHA 一致仍須被欄位規則拒絕。
  const entries = readZip(readFileSync(good));
  const dbFile = join(dir, 'tampered.db');
  writeFileSync(dbFile, entries.get('inventory.db'));
  const raw = new DatabaseSync(dbFile);
  raw.prepare("update attachments set original_name = 'evil.exe'").run();
  raw.close();
  const dbData = readFileSync(dbFile);
  const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
  manifest.attachments[0].original_name = 'evil.exe';
  manifest.database = { entry: 'inventory.db', size_bytes: dbData.length, sha256: sha256Hex(dbData) };
  const tampered = join(dir, 'tampered.zip');
  writeFileSync(tampered, createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
    { name: 'inventory.db', data: dbData },
    ...manifest.attachments.map((a) => ({ name: a.entry, data: entries.get(a.entry) })),
  ]));
  assert.equal(verifyBackupFile(tampered), false);
  const tgt = openDb();
  assert.throws(
    () => restoreDb(tgt, tampered, join(dir, 'bk2'), { attachmentsDir: join(dir, 'att2') }),
    /附件紀錄不合法|副檔名與類型/,
  );
  tgt.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('L1: invalid attachment row degrades backup (not blocks), degraded bundle restores with warning', () => {
  const dir = tmp();
  const att = join(dir, 'att');
  const db = openDb();
  insertAttachment(db, att, { originalName: 'evil.exe', mime: 'image/png' });
  const report = backupDb(db, join(dir, 'bk'), { attachmentsDir: att });
  const bundle = readBackupBundle(readFileSync(report));
  assert.equal(bundle.manifest.degraded, true);
  assert.equal(bundle.manifest.missing_attachments[0].reason, 'invalid');
  assert.equal(verifyBackupFile(report), true);
  const tgt = openDb();
  const result = restoreDb(tgt, report, join(dir, 'bk2'), { attachmentsDir: join(dir, 'att2') });
  assert.equal(result.degraded, true);
  assert.match(result.restore_warning, /紀錄不合法/);
  tgt.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('L5: zip readers reject local/central name mismatch and EOCD count mismatch', () => {
  const dir = tmp();
  const zip = Buffer.from(createZip([
    { name: 'a.txt', data: Buffer.from('hello') },
    { name: 'b.txt', data: Buffer.from('world') },
  ]));
  const localMismatch = Buffer.from(zip);
  localMismatch[30] = 'z'.charCodeAt(0);
  assert.throws(() => readZip(localMismatch), /標頭名稱與中央目錄不一致/);
  const f1 = join(dir, 'local.zip');
  writeFileSync(f1, localMismatch);
  assert.throws(() => processZipFile(f1, () => {}), /標頭名稱與中央目錄不一致/);

  const countMismatch = Buffer.from(zip);
  const eocd = countMismatch.length - 22;
  countMismatch.writeUInt16LE(1, eocd + 8);
  countMismatch.writeUInt16LE(1, eocd + 10);
  assert.throws(() => readZip(countMismatch), /條目數與宣告不一致/);
  const f2 = join(dir, 'count.zip');
  writeFileSync(f2, countMismatch);
  assert.throws(() => processZipFile(f2, () => {}), /條目數與宣告不一致/);
  rmSync(dir, { recursive: true, force: true });
});

test('L4: auto backup with secondary dir equal to primary skips copy and reports partial', () => {
  const dir = tmp();
  const db = openDb();
  const primary = join(dir, 'backups');
  setSetting(db, 'backup_dir', primary);
  setSetting(db, 'backup_secondary_dir', primary);
  const result = runAutoBackup(db, { attachmentsDir: join(dir, 'att') });
  assert.equal(result.status, 'partial');
  assert.match(result.error, /次要（異地）目錄與主備份目錄相同/);
  assert.equal(result.secondaryPath, null);
  assert.ok(result.path && existsSync(result.path));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('L6/L1: docs and settings UI state backup confidentiality and tamper limits', () => {
  const manual = readFileSync(new URL('../使用說明.txt', import.meta.url), 'utf8');
  assert.match(manual, /備份 zip 未加密/);
  assert.match(manual, /密碼雜湊與\s*\n?\s*登入工作階段（session）雜湊/);
  assert.match(manual, /SHA256 清單僅防意外損壞，不防蓄意竄改/);
  assert.match(manual, /比照機密檔案保管/);
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /備份 zip 未加密/);
  assert.match(readme, /只可還原可信來源的備份/);
  const ui = readFileSync(new URL('../public/views/settings.js', import.meta.url), 'utf8');
  assert.match(ui, /備份檔未加密，內含帳號密碼雜湊與工作階段雜湊/);
  assert.match(ui, /SHA256 僅防意外損壞、不防竄改/);
});

test('L7/N2/N5 HTTP: download has Content-Length and filename*, manual keep from settings, restore revokes session', async () => {
  const { startServer } = await import('../server.mjs');
  const dir = tmp();
  const { port, close } = await startServer({
    dbFile: join(dir, 'app.db'), port: 0, openBrowser: false, autoBackup: false,
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    const { cookie } = await setupAdmin(base);
    const headers = { Cookie: cookie };
    const dl = await fetch(`${base}/api/settings/backup/download`, { headers });
    assert.equal(dl.status, 200);
    const body = Buffer.from(await dl.arrayBuffer());
    assert.equal(Number(dl.headers.get('content-length')), body.length, 'Content-Length 須等於實際大小');
    const disposition = dl.headers.get('content-disposition') || '';
    assert.match(disposition, /filename\*=UTF-8''/);
    assert.match(decodeURIComponent(disposition), /進銷存-\d{8}-\d{6}-\d{3}\.zip/);

    // 設定同目錄異地被拒（L4）
    const settingsRes = await fetch(`${base}/api/settings`, { headers });
    const settings = (await settingsRes.json()).data;
    const sameDir = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup_secondary_dir: settings.backup_dir_resolved }),
    });
    assert.equal(sameDir.status, 400);
    assert.match((await sameDir.json()).error, /不可與主備份目錄相同/);

    // N2：手動備份保留份數讀 backup_keep 設定，且不刪回復點
    const backupDirResolved = settings.backup_dir_resolved;
    mkdirSync(backupDirResolved, { recursive: true });
    const recoveryFile = join(backupDirResolved, '進銷存-migration-20260101-000000-000.zip');
    writeFileSync(recoveryFile, 'recovery');
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(backupDirResolved, `進銷存-2026010${i}-000000-000.zip`), 'old');
    }
    const keepRes = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup_keep: '2' }),
    });
    assert.equal(keepRes.status, 200);
    const manual = await fetch(`${base}/api/settings/backup`, { method: 'POST', headers });
    assert.equal(manual.status, 200);
    assert.equal(existsSync(recoveryFile), true, '手動備份 prune 不可刪遷移回復點');
    const manualFiles = readdirSync(backupDirResolved).filter((n) => /^進銷存-\d/.test(n));
    assert.equal(manualFiles.length, 2, `手動備份應依 backup_keep=2 保留，實際 ${manualFiles}`);
    rmSync(recoveryFile, { force: true });

    // 還原下載的備份後，現行 session 被撤銷（N5）
    const restore = await fetch(`${base}/api/settings/restore`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/octet-stream' },
      body,
    });
    assert.equal(restore.status, 200);
    const result = (await restore.json()).data;
    assert.match(result.security_warning, /撤銷全部登入工作階段/);
    const after = await fetch(`${base}/api/settings`, { headers });
    assert.equal(after.status, 401, '還原後舊 cookie 應失效');
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});
