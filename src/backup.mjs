// SQLite 備份、驗證還原與資料重設。
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SCHEMA_VERSION, migrate, tx, writeAudit } from './db.mjs';
import { AppError } from './errors.mjs';

const TABLES_PARENT_FIRST = [
  'users', 'sessions', 'products', 'suppliers', 'customers', 'settings', 'doc_sequences',
  'purchases', 'sales', 'purchase_items', 'sale_items', 'inventory_adjustments',
  'statements', 'audit_log',
];
const TABLES_CHILD_FIRST = [...TABLES_PARENT_FIRST].reverse();
const BASE_TABLES = ['products', 'suppliers', 'customers', 'purchases', 'purchase_items', 'sales', 'sale_items', 'statements', 'settings', 'doc_sequences', 'audit_log'];

export function backupDb(db, dir) {
  mkdirSync(dir, { recursive: true });
  const now = new Date();
  const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}-${String(now.getMilliseconds()).padStart(3, '0')}`;
  const file = join(dir, `進銷存-${ts}.db`);
  db.prepare('VACUUM INTO ?').run(file);
  return file;
}

export function pruneBackups(dir, keep = 7) {
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((name) => name.startsWith('進銷存-') && name.endsWith('.db'))
    .map((name) => ({ path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const file of files.slice(keep)) {
    try { unlinkSync(file.path); } catch { /* 清理失敗不影響備份 */ }
  }
}

/** 驗證備份後以單一交易替換營運資料；失敗時原資料完整保留。 */
export function restoreDb(db, sourcePath, backupDir = 'backups') {
  let source;
  let validationDir;
  let restoreSourcePath = sourcePath;
  let validated = false;
  try {
    source = new DatabaseSync(sourcePath, { readOnly: true });
    const integrity = source.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
      throw new AppError('備份檔完整性檢查失敗。', 'BAD_REQUEST');
    }
    const present = new Set(source.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name));
    const missing = BASE_TABLES.filter((name) => !present.has(name));
    if (missing.length) throw new AppError(`備份檔缺少必要資料表：${missing.join(', ')}`, 'BAD_REQUEST');
    const version = Number(source.prepare('PRAGMA user_version').get().user_version);
    source.close();
    source = null;
    if (version < SCHEMA_VERSION) {
      validationDir = mkdtempSync(join(tmpdir(), 'inventory-restore-validate-'));
      restoreSourcePath = join(validationDir, 'migrated.db');
      copyFileSync(sourcePath, restoreSourcePath);
      source = new DatabaseSync(restoreSourcePath);
      // 驗證用副本本身已是複本，遷移前不需再備份（避免在 backups/ 留下無用檔案）。
      migrate(source, { skipPreMigrationBackup: true });
    } else {
      source = new DatabaseSync(sourcePath, { readOnly: true });
    }
    const migratedPresent = new Set(source.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name));
    const migratedMissing = TABLES_PARENT_FIRST.filter((name) => !migratedPresent.has(name));
    if (migratedMissing.length) throw new AppError(`備份檔缺少必要資料表：${migratedMissing.join(', ')}`, 'BAD_REQUEST');
    if (source.prepare('PRAGMA foreign_key_check').all().length) {
      throw new AppError('備份檔外鍵檢查失敗，無法還原。', 'BAD_REQUEST');
    }
    validated = true;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(`無法讀取備份檔：${err.message}`, 'BAD_REQUEST');
  } finally {
    source?.close();
    if (!validated && validationDir) rmSync(validationDir, { recursive: true, force: true });
  }

  let backupPath;
  try { backupPath = backupDb(db, backupDir); }
  catch (err) {
    if (validationDir) rmSync(validationDir, { recursive: true, force: true });
    throw err;
  }
  let attached = false;
  try {
    db.prepare('ATTACH DATABASE ? AS restore_source').run(restoreSourcePath);
    attached = true;
    tx(db, () => {
      db.exec('PRAGMA defer_foreign_keys = ON');
      for (const table of TABLES_CHILD_FIRST) db.exec(`DELETE FROM main.${table}`);
      for (const table of TABLES_PARENT_FIRST) {
        const cols = db.prepare(`PRAGMA main.table_info(${table})`).all().map((row) => row.name);
        const columns = cols.map((name) => `"${name}"`).join(', ');
        db.exec(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM restore_source.${table}`);
      }
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) throw new AppError('還原後外鍵檢查失敗。', 'CONFLICT');
    });
    tx(db, () => db.prepare("insert into settings (key, value) values ('demo_seeded','1') on conflict(key) do nothing").run());
    writeAudit(db, { action: 'restore', table: 'database', recordId: null, note: '已驗證 SQLite 備份並還原資料。' });
    return { backupPath };
  } finally {
    if (attached) db.exec('DETACH DATABASE restore_source');
    if (validationDir) rmSync(validationDir, { recursive: true, force: true });
  }
}

/** 備份後清除營運資料，保留防止啟動時重灌示範資料的設定標記。 */
export function resetDb(db, backupDir = 'backups') {
  const backupPath = backupDb(db, backupDir);
  tx(db, () => {
    for (const table of TABLES_CHILD_FIRST) db.exec(`DELETE FROM ${table}`);
    db.prepare("INSERT INTO settings (key, value) VALUES ('demo_seeded', '1')").run();
  });
  writeAudit(db, { action: 'reset', table: 'database', recordId: null, note: '已建立重設前備份並清空營運資料。' });
  return { backupPath };
}
