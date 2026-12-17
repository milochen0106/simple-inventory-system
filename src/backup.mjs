// SQLite 備份、驗證還原與資料重設。
// Sprint 11（F5）：備份改為 DB＋附件打包 zip（含 manifest SHA256 清單），
// 自動備份／手動備份／下載備份／還原前備份／遷移前備份一律產生 zip 包；
// 還原同時接受新 zip 包與舊版純 .db 備份（向後相容，舊包還原會清除現有附件）。
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION, backupBaseDir, migrate, tx, writeAudit } from './db.mjs';
import { AppError } from './errors.mjs';
import { backupTimestamp, createBackupBundle, listAttachmentRows, readBackupBundle } from './backup-bundle.mjs';
import { isZipBuffer } from './zip.mjs';
import {
  attachmentsDir as defaultAttachmentsDir, clearAttachmentsDir,
  resolveAttachmentPath,
} from './attachment-store.mjs';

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
  'statements', 'returns', 'return_items', 'attachments', 'idempotency_keys', 'audit_log',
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

/**
 * 建立備份 zip 包（DB 快照＋全部附件＋manifest SHA256 清單）至 dir，回傳路徑。
 * 附件遺失/損壞時中止並丟錯，不產生缺檔的備份。
 */
export function backupDb(db, dir, { prefix = '進銷存-', attachmentsDir = defaultAttachmentsDir() } = {}) {
  return createBackupBundle(db, dir, {
    prefix, attachmentsDir, schemaVersion: SCHEMA_VERSION,
  });
}

/**
 * 還原前/重設前備份：正常產生 zip 包；若目前附件已遺失/損壞（正是需要還原的情境），
 * 不可因此擋住還原——改備份純 DB 快照（.db）並回傳警示，附件缺損狀態明示於結果與稽核。
 */
function backupBeforeDestructive(db, dir, attachmentsDir) {
  try {
    return { path: backupDb(db, dir, { attachmentsDir }), warning: null };
  } catch (err) {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `進銷存-${backupTimestamp()}.db`);
    db.prepare('VACUUM INTO ?').run(path);
    return {
      path,
      warning: `目前附件不完整（${err.message}），回復點僅備份資料庫、未含附件`,
    };
  }
}

export function pruneBackups(dir, keep = 7, { prefix = '進銷存-', excludeAuto = true } = {}) {
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && (name.endsWith('.zip') || name.endsWith('.db'))
      && !(excludeAuto && prefix === '進銷存-' && name.startsWith('進銷存-auto-')))
    .map((name) => ({ path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const file of files.slice(keep)) {
    try { unlinkSync(file.path); } catch { /* 清理失敗不影響備份 */ }
  }
}

function assertAttachmentRowsMatchManifest(rows, manifest) {
  const byStored = new Map(rows.map((row) => [row.stored_name, row]));
  if (byStored.size !== manifest.attachments.length) {
    throw new AppError(
      `備份包附件清單（${manifest.attachments.length} 份）與資料庫附件紀錄（${rows.length} 份）不一致，無法還原。`,
      'BAD_REQUEST',
    );
  }
  for (const item of manifest.attachments) {
    const row = byStored.get(item.stored_name);
    if (!row || row.sha256 !== item.sha256 || Number(row.size_bytes) !== item.size_bytes) {
      throw new AppError(
        `備份包附件「${item.original_name ?? item.stored_name}」與資料庫紀錄不一致，無法還原。`,
        'BAD_REQUEST',
      );
    }
  }
}

/**
 * 驗證備份後以單一交易替換營運資料，並一併還原附件目錄；驗證失敗時原資料與附件完整保留。
 * 接受新 zip 包（DB+附件）與舊版純 .db（向後相容：還原後附件清空，結果標示 legacy）。
 * 純 .db 若含附件紀錄（v13 後手動複製的 DB）則拒絕——該備份缺附件實體檔，
 * 還原會造成紀錄指向不存在的檔案，必須改用 zip 備份包。
 */
export function restoreDb(db, sourcePath, backupDir = 'backups', {
  attachmentsDir = defaultAttachmentsDir(),
} = {}) {
  backupDir = resolveBackupDir(backupDir);
  const targetAttachmentsDir = resolve(attachmentsDir);
  let raw;
  try {
    raw = readFileSync(sourcePath);
  } catch (err) {
    throw new AppError(`無法讀取備份檔：${err.message}`, 'BAD_REQUEST');
  }
  if (!raw.length) throw new AppError('請選擇備份檔。', 'BAD_REQUEST');
  const bundle = isZipBuffer(raw) ? readBackupBundle(raw) : null;

  const workDir = mkdtempSync(join(tmpdir(), 'inventory-restore-'));
  let stagingDir = null;
  try {
    // 來源 DB 落地到工作副本（zip 解出或舊 .db 複製），遷移只動副本、不動上傳原檔。
    const sourceDbPath = join(workDir, 'source.db');
    if (bundle) writeFileSync(sourceDbPath, bundle.dbData);
    else copyFileSync(sourcePath, sourceDbPath);

    let tables = [];
    let attachmentRows = [];
    let source;
    try {
      source = new DatabaseSync(sourceDbPath, { readOnly: true });
      const integrity = source.prepare('PRAGMA integrity_check').all();
      if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
        throw new AppError('備份檔完整性檢查失敗。', 'BAD_REQUEST');
      }
      const present = new Set(source.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name));
      const missing = BASE_TABLES.filter((name) => !present.has(name));
      if (missing.length) throw new AppError(`備份檔缺少必要資料表：${missing.join(', ')}`, 'BAD_REQUEST');
      const version = Number(source.prepare('PRAGMA user_version').get().user_version);
      if (version > SCHEMA_VERSION) {
        throw new AppError(
          `備份檔結構版本（${version}）比本程式支援的版本（${SCHEMA_VERSION}）新，請更新程式後再還原。`,
          'BAD_REQUEST',
        );
      }
      source.close();
      source = null;
      if (version < SCHEMA_VERSION) {
        source = new DatabaseSync(sourceDbPath);
        // 驗證用副本本身已是複本，遷移前不需再備份（避免在 backups/ 留下無用檔案）。
        migrate(source, { skipPreMigrationBackup: true });
      } else {
        source = new DatabaseSync(sourceDbPath, { readOnly: true });
      }
      const migratedPresent = new Set(source.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name));
      tables = backupTables(db);
      const migratedMissing = tables.filter((name) => !migratedPresent.has(name));
      if (migratedMissing.length) throw new AppError(`備份檔缺少必要資料表：${migratedMissing.join(', ')}`, 'BAD_REQUEST');
      if (source.prepare('PRAGMA foreign_key_check').all().length) {
        throw new AppError('備份檔外鍵檢查失敗，無法還原。', 'BAD_REQUEST');
      }
      attachmentRows = listAttachmentRows(source);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(`無法讀取備份檔：${err.message}`, 'BAD_REQUEST');
    } finally {
      source?.close();
    }

    if (bundle) {
      assertAttachmentRowsMatchManifest(attachmentRows, bundle.manifest);
    } else if (attachmentRows.length) {
      throw new AppError(
        `此備份為純資料庫檔，但含 ${attachmentRows.length} 份附件紀錄，附件實體檔不在備份內；`
        + '還原會造成附件遺失。請改用 zip 備份包（DB＋附件）還原。',
        'BAD_REQUEST',
      );
    }
    const clearedAttachments = bundle ? 0 : listAttachmentRows(db).length;

    // 還原前先備份目前資料（含附件）；目前附件已遺失/損壞時改備份純 DB 並警示，
    // 不擋住還原（附件遺失正是還原的主要情境）。
    const { path: backupPath, warning: preBackupWarning } = backupBeforeDestructive(
      db, backupDir, targetAttachmentsDir,
    );

    // 附件先備妥於同層暫存目錄（同檔案系統，rename 切換），DB 交易成功後才切換。
    stagingDir = join(dirname(targetAttachmentsDir), `.attachments-restore-${randomUUID()}`);
    mkdirSync(stagingDir, { recursive: true });
    if (bundle) {
      for (const [storedName, data] of bundle.attachments) {
        writeFileSync(resolveAttachmentPath(stagingDir, storedName), data);
      }
    }

    let attached = false;
    try {
      db.prepare('ATTACH DATABASE ? AS restore_source').run(sourceDbPath);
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
    } finally {
      if (attached) db.exec('DETACH DATABASE restore_source');
    }
    tx(db, () => db.prepare("insert into settings (key, value) values ('demo_seeded','1') on conflict(key) do nothing").run());

    // 切換附件目錄：舊目錄先改名保留，staging 就位後才刪除舊目錄。
    const trashDir = join(dirname(targetAttachmentsDir), `.attachments-old-${randomUUID()}`);
    const hadCurrent = existsSync(targetAttachmentsDir);
    try {
      if (hadCurrent) renameSync(targetAttachmentsDir, trashDir);
      renameSync(stagingDir, targetAttachmentsDir);
      stagingDir = null;
    } catch (err) {
      // 切換失敗：盡力把舊附件目錄移回；DB 已還原，錯誤訊息明示回復點。
      try {
        if (!existsSync(targetAttachmentsDir) && existsSync(trashDir)) {
          renameSync(trashDir, targetAttachmentsDir);
        }
      } catch { /* 回復失敗時保留 trash 目錄供人工處理 */ }
      throw new AppError(
        `資料庫已還原，但附件目錄切換失敗：${err.message}。還原前備份：${backupPath}`,
        'CONFLICT',
      );
    }
    if (hadCurrent) rmSync(trashDir, { recursive: true, force: true });

    const restored = bundle ? bundle.attachments.size : 0;
    writeAudit(db, {
      action: 'restore',
      table: 'database',
      recordId: null,
      after: {
        format: bundle ? 'zip' : 'legacy-db',
        attachments_restored: restored,
        attachments_cleared: clearedAttachments,
        pre_restore_backup: backupPath,
      },
      note: (bundle
        ? `已驗證 zip 備份包並還原資料與 ${restored} 份附件（SHA256 一致）。`
        : `已還原舊版純 DB 備份；原有 ${clearedAttachments} 份附件已清除（舊備份不含附件）。`)
        + (preBackupWarning ? `警示：${preBackupWarning}。` : ''),
    });
    return {
      backupPath,
      format: bundle ? 'zip' : 'legacy-db',
      legacy: !bundle,
      attachments_restored: restored,
      attachments_cleared: clearedAttachments,
      ...(preBackupWarning ? { pre_restore_backup_warning: preBackupWarning } : {}),
    };
  } finally {
    if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
}

/** 備份後清除營運資料與附件，保留防止啟動時重灌示範資料的設定標記。 */
export function resetDb(db, backupDir = 'backups', {
  attachmentsDir = defaultAttachmentsDir(),
} = {}) {
  backupDir = resolveBackupDir(backupDir);
  const { path: backupPath, warning } = backupBeforeDestructive(db, backupDir, attachmentsDir);
  tx(db, () => {
    for (const table of [...backupTables(db)].reverse()) db.exec(`DELETE FROM "${table}"`);
    db.prepare("INSERT INTO settings (key, value) VALUES ('demo_seeded', '1')").run();
  });
  clearAttachmentsDir(resolve(attachmentsDir));
  writeAudit(db, {
    action: 'reset', table: 'database', recordId: null,
    note: '已建立重設前備份並清空營運資料與附件。' + (warning ? `警示：${warning}。` : ''),
  });
  return { backupPath, ...(warning ? { backup_warning: warning } : {}) };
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

/**
 * 驗證備份檔完整性：zip 包驗 manifest/附件 SHA256＋DB integrity＋附件紀錄一致；
 * 舊版 .db 驗 DB integrity。任一失敗回傳 false（不丟錯，供自動備份排程判斷）。
 */
export function verifyBackupFile(file) {
  let workDir = null;
  try {
    const raw = readFileSync(file);
    let dbPath = file;
    let bundle = null;
    if (isZipBuffer(raw)) {
      bundle = readBackupBundle(raw);
      workDir = mkdtempSync(join(tmpdir(), 'inventory-verify-backup-'));
      dbPath = join(workDir, 'inventory.db');
      writeFileSync(dbPath, bundle.dbData);
    }
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = check.prepare('PRAGMA integrity_check').all();
      if (!(rows.length === 1 && rows[0].integrity_check === 'ok')) return false;
      if (bundle) assertAttachmentRowsMatchManifest(listAttachmentRows(check), bundle.manifest);
      return true;
    } finally { check.close(); }
  } catch {
    return false;
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * 執行一次自動備份：主目錄備份（zip 包）＋完整性驗證＋次要目錄複製＋保留政策。
 * 回傳 { path, secondaryPath, error }；失敗記錄於 settings 供設定頁警示，不丟錯（排程用）。
 */
export function runAutoBackup(db, {
  now = new Date(), baseDir = backupBaseDir(), attachmentsDir = defaultAttachmentsDir(),
} = {}) {
  const cfg = getBackupSettings(db);
  cfg.backup_dir = resolveBackupDir(cfg.backup_dir, baseDir);
  if (cfg.backup_secondary_dir) cfg.backup_secondary_dir = resolveBackupDir(cfg.backup_secondary_dir, baseDir);
  try {
    const path = backupDb(db, cfg.backup_dir, { prefix: '進銷存-auto-', attachmentsDir });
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
