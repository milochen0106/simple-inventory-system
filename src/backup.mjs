// SQLite 備份、驗證還原與資料重設。
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION, backupBaseDir, migrate, tx, writeAudit } from './db.mjs';
import { AppError } from './errors.mjs';

/**
 * 相對備份目錄的統一解析基準：程式根目錄（server.mjs 所在目錄）。
 * 與既有手動備份／還原前備份的 backups/ 位置一致，且不隨啟動時的工作目錄
 * 或資料庫所在目錄漂移；絕對路徑設定不受影響。
 */
export const BACKUP_BASE_DIR = resolve(fileURLToPath(import.meta.url), '..', '..');

/**
 * 將備份目錄設定解析為絕對路徑：絕對路徑原樣保留，相對路徑以 backupBaseDir() 為基準
 * （正式環境＝程式根目錄；INVENTORY_BACKUP_BASE_DIR 可覆寫；node --test 時隔離到暫存目錄，
 * 避免測試備份污染正式 backups/ 並擠掉真實備份的保留份數）。
 */
export function resolveBackupDir(dir, baseDir = backupBaseDir()) {
  if (!dir) return '';
  return isAbsolute(dir) ? dir : resolve(baseDir, dir);
}

// 還原／重設的表清單由 schema 動態列舉（F1）：新增資料表時自動涵蓋，
// 不再靠手寫清單（曾漏 returns／return_items 造成還原後幽靈庫存）。
// 排序：已知表依下列偏好序，未知表接在後面，再以 FK 依賴拓撲排序確保父表先寫入。
const TABLE_ORDER_HINT = [
  'users', 'sessions', 'products', 'suppliers', 'customers', 'settings', 'doc_sequences',
  'purchases', 'sales', 'purchase_items', 'sale_items', 'payments', 'inventory_adjustments',
  'statements', 'returns', 'return_items', 'idempotency_keys', 'audit_log',
];

export function backupTables(db) {
  const names = db.prepare(
    "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'",
  ).all().map((r) => r.name);
  const rank = (name) => {
    const i = TABLE_ORDER_HINT.indexOf(name);
    return i === -1 ? TABLE_ORDER_HINT.length : i;
  };
  names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const present = new Set(names);
  const deps = new Map(names.map((name) => [
    name,
    db.prepare(`PRAGMA foreign_key_list("${name}")`).all()
      .map((r) => r.table)
      .filter((parent) => parent !== name && present.has(parent)),
  ]));
  const ordered = [];
  const done = new Set();
  const visiting = new Set();
  const visit = (name) => {
    if (done.has(name) || visiting.has(name)) return;
    visiting.add(name);
    for (const parent of deps.get(name) ?? []) visit(parent);
    visiting.delete(name);
    done.add(name);
    ordered.push(name);
  };
  for (const name of names) visit(name);
  return ordered;
}
const BASE_TABLES = ['products', 'suppliers', 'customers', 'purchases', 'purchase_items', 'sales', 'sale_items', 'statements', 'settings', 'doc_sequences', 'audit_log'];

export function backupDb(db, dir, { prefix = '進銷存-' } = {}) {
  mkdirSync(dir, { recursive: true });
  const now = new Date();
  const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}-${String(now.getMilliseconds()).padStart(3, '0')}`;
  const file = join(dir, `${prefix}${ts}.db`);
  db.prepare('VACUUM INTO ?').run(file);
  return file;
}

export function pruneBackups(dir, keep = 7, { prefix = '進銷存-', excludeAuto = true } = {}) {
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.db')
      && !(excludeAuto && prefix === '進銷存-' && name.startsWith('進銷存-auto-')))
    .map((name) => ({ path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const file of files.slice(keep)) {
    try { unlinkSync(file.path); } catch { /* 清理失敗不影響備份 */ }
  }
}

/** 驗證備份後以單一交易替換營運資料；失敗時原資料完整保留。 */
export function restoreDb(db, sourcePath, backupDir = 'backups') {
  backupDir = resolveBackupDir(backupDir);
  let source;
  let validationDir;
  let restoreSourcePath = sourcePath;
  let validated = false;
  let tables = [];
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
    tables = backupTables(db);
    const migratedMissing = tables.filter((name) => !migratedPresent.has(name));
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
      for (const table of [...tables].reverse()) db.exec(`DELETE FROM main."${table}"`);
      for (const table of tables) {
        const cols = db.prepare(`PRAGMA main.table_info("${table}")`).all().map((row) => row.name);
        const columns = cols.map((name) => `"${name}"`).join(', ');
        db.exec(`INSERT INTO main."${table}" (${columns}) SELECT ${columns} FROM restore_source."${table}"`);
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
  backupDir = resolveBackupDir(backupDir);
  const backupPath = backupDb(db, backupDir);
  tx(db, () => {
    for (const table of [...backupTables(db)].reverse()) db.exec(`DELETE FROM "${table}"`);
    db.prepare("INSERT INTO settings (key, value) VALUES ('demo_seeded', '1')").run();
  });
  writeAudit(db, { action: 'reset', table: 'database', recordId: null, note: '已建立重設前備份並清空營運資料。' });
  return { backupPath };
}

// ───────────────────────── D14 自動備份 ─────────────────────────

export function getBackupSettings(db) {
  const rows = Object.fromEntries(db.prepare('select key, value from settings').all().map((r) => [r.key, r.value]));
  return {
    auto_backup_enabled: rows.auto_backup_enabled !== '0',
    backup_dir: rows.backup_dir || 'backups',
    backup_secondary_dir: rows.backup_secondary_dir || '',
    backup_dir_resolved: resolveBackupDir(rows.backup_dir || 'backups'),
    backup_secondary_dir_resolved: resolveBackupDir(rows.backup_secondary_dir || ''),
    backup_keep: Math.max(1, Number(rows.backup_keep) || 30),
    last_auto_backup_at: rows.last_auto_backup_at || null,
    last_auto_backup_status: rows.last_auto_backup_status || null,
    last_auto_backup_error: rows.last_auto_backup_error || null,
  };
}

function setSetting(db, key, value) {
  db.prepare('insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
    .run(key, String(value));
}

export function verifyBackupFile(file) {
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = check.prepare('PRAGMA integrity_check').all();
    return rows.length === 1 && rows[0].integrity_check === 'ok';
  } finally { check.close(); }
}

/**
 * 執行一次自動備份：主目錄備份＋完整性驗證＋次要目錄複製＋保留政策。
 * 回傳 { path, secondaryPath, error }；失敗記錄於 settings 供設定頁警示，不丟錯（排程用）。
 */
export function runAutoBackup(db, { now = new Date(), baseDir = backupBaseDir() } = {}) {
  const cfg = getBackupSettings(db);
  cfg.backup_dir = resolveBackupDir(cfg.backup_dir, baseDir);
  if (cfg.backup_secondary_dir) cfg.backup_secondary_dir = resolveBackupDir(cfg.backup_secondary_dir, baseDir);
  try {
    const path = backupDb(db, cfg.backup_dir, { prefix: '進銷存-auto-' });
    if (!verifyBackupFile(path)) throw new Error('自動備份檔完整性檢查失敗');
    let secondaryPath = null;
    let secondaryError = null;
    if (cfg.backup_secondary_dir) {
      try {
        mkdirSync(cfg.backup_secondary_dir, { recursive: true });
        secondaryPath = join(cfg.backup_secondary_dir, path.split(/[\\/]/).pop());
        copyFileSync(path, secondaryPath);
        if (!verifyBackupFile(secondaryPath)) throw new Error('次要目錄備份完整性檢查失敗');
        pruneBackups(cfg.backup_secondary_dir, cfg.backup_keep, { prefix: '進銷存-auto-', excludeAuto: false });
      } catch (err) { secondaryError = err.message; }
    }
    pruneBackups(cfg.backup_dir, cfg.backup_keep, { prefix: '進銷存-auto-', excludeAuto: false });
    setSetting(db, 'last_auto_backup_at', now.toISOString());
    setSetting(db, 'last_auto_backup_status', secondaryError ? 'partial' : 'ok');
    setSetting(db, 'last_auto_backup_error', secondaryError ?? '');
    return { path, secondaryPath, error: secondaryError };
  } catch (err) {
    try {
      setSetting(db, 'last_auto_backup_at', now.toISOString());
      setSetting(db, 'last_auto_backup_status', 'error');
      setSetting(db, 'last_auto_backup_error', err.message);
    } catch { /* settings 寫入失敗不掩蓋原錯誤 */ }
    return { path: null, secondaryPath: null, error: err.message };
  }
}

/** 距上次自動備份是否已滿 24 小時（或從未備份）。 */
export function autoBackupDue(db, now = new Date()) {
  const cfg = getBackupSettings(db);
  if (!cfg.auto_backup_enabled) return false;
  if (!cfg.last_auto_backup_at) return true;
  return now.getTime() - Date.parse(cfg.last_auto_backup_at) >= 24 * 60 * 60 * 1000;
}

/** 啟動排程：立即檢查一次，之後每小時檢查；回傳 timer（unref，不擋程序結束）。 */
export function startAutoBackupScheduler(db, { intervalMs = 60 * 60 * 1000, log = console, baseDir = backupBaseDir() } = {}) {
  const tick = () => {
    try {
      if (autoBackupDue(db)) {
        const result = runAutoBackup(db, { baseDir });
        if (result.error) log.warn(`[自動備份] ${result.error}`);
        else log.log(`[自動備份] 完成：${result.path}`);
      }
    } catch (err) { log.warn(`[自動備份] 失敗：${err.message}`); }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return timer;
}
