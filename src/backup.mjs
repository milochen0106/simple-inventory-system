// SQLite 備份、驗證還原與資料重設。
// Sprint 11（F5）：備份改為 DB＋附件打包 zip（含 manifest SHA256 清單），
// 自動備份／手動備份／下載備份／還原前備份／遷移前備份一律產生 zip 包；
// 還原同時接受新 zip 包與舊版純 .db 備份（向後相容，舊包還原會清除現有附件）。
//
// Batch1 C組（part3 M1/M3/M4/M5/N1/N7）：
// - 還原同步 sqlite_sequence（來源與目標取大）並以孤兒多型指向為下限，
//   新單據永不重用已刪 id、不繼承孤兒付款/附件。
// - 還原/重設的 DB 交易與附件目錄切換以 pending marker 銜接：中斷後啟動
//   對帳（reconcileAttachmentsOnStartup）依 DB 附件紀錄完成或回滾切換，
//   並處理無 marker 的舊版孤兒 staging/trash 目錄。
// - 附件遺失/損壞改降級備份明示缺檔（見 backup-bundle），不擋備份/遷移/還原；
//   所有備份建立後以還原同等標準驗證，不過即刪除並大聲失敗。
// - 自動備份失敗/partial 約 1 小時後重試（成功才等 24 小時），
//   last_auto_backup_at 只記成功、attempt 另記。
//
// Batch3 B組（part3 N2/N5/N6/N7/L2/L4/L7）：
// - 回復點獨立前綴/保留池（prune 實作移至 backup-bundle 共用並在此轉出）；
//   手動/下載保留份數讀 backup_keep 設定（鉗制 1–365），不再硬編 7 共池。
// - 還原後撤銷全部 session（含備份中的舊 session）、備份相關設定保留
//   現行值不以舊備份覆寫，結果/稽核/畫面明示（N5）。
// - 舊版備份還原觸發 v11 刪除時，結果與稽核回報刪除摘要（N6）；
//   額外表/欄位忽略但明示，缺欄位還原前以中文拒絕（L2，不留回復點累積）。
// - verifyBackupFile 以還原同等標準驗證：副本遷移、schema 健全、
//   版本標記、附件欄位（N7）；異地目錄與主目錄相同時略過並警示（L4）。
//
// Batch2 C組（part3 M2、part4 M-5/M-6/N8）：
// - 備份先快照再打包（見 backup-bundle）；手動/下載/遷移前/自動/還原前
//   所有路徑建立後驗證，失敗刪除壞檔並明示（異地副本驗證失敗亦刪除）。
// - 還原/驗證串流化：逐檔解壓至 staging、逐檔 SHA，不全量載入記憶體；
//   還原檔上限 MAX_RESTORE_BYTES 與 zip 解壓總量上限一致、單一來源，
//   路由與 restoreDb 共用同一上限與錯誤訊息。
// - 啟動孤兒掃描 sweepOrphanAttachmentsOnStartup：只清系統命名且無 DB
//   紀錄的附件檔與過期 staging/trash 目錄，留 log。
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA_VERSION, backupBaseDir, ensureSequenceFloors, migrate,
  schemaSanityProblems, tx, writeAudit,
} from './db.mjs';
import { AppError } from './errors.mjs';
import {
  AUTO_BACKUP_PREFIX, MANUAL_BACKUP_PREFIX, PRE_RESET_BACKUP_PREFIX,
  PRE_RESTORE_BACKUP_PREFIX, assertAttachmentRowsMatchManifest, backupTimestamp,
  clampBackupKeep, createBackupBundleWithReport, listAttachmentRows,
  pruneBackups, pruneRecoveryBackups, readBackupBundleFile,
} from './backup-bundle.mjs';

export { pruneBackups, pruneRecoveryBackups };
import { MAX_ZIP_TOTAL_BYTES, isZipFile } from './zip.mjs';
import {
  attachmentsDirForDb, fsyncDir, fsyncFile, sweepOrphanAttachmentFiles,
} from './attachment-store.mjs';

/**
 * 還原檔大小上限：與 zip 解壓總量上限一致（串流還原後記憶體不再是瓶頸，
 * 上限防的是磁碟/時間與 zip bomb）。路由上傳與 restoreDb 共用此常數與
 * 訊息；備份建立若超過此上限會明示警示（restore_limit_warning），
 * 避免產生「備份成功、還原被拒」的檔案（M1 同型陷阱）。
 */
export const MAX_RESTORE_BYTES = MAX_ZIP_TOTAL_BYTES;
export const RESTORE_LIMIT_MESSAGE = `備份檔不可超過 ${MAX_RESTORE_BYTES / (1024 * 1024 * 1024)} GiB。`;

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
 * 還原時保留現行值的備份相關設定（N5）：舊備份的備份目錄/異地路徑/
 * 保留份數/自動備份開關與狀態不可靜默覆寫現行機器設定（舊路徑可能
 * 不存在、auto_backup_enabled=0 會讓備份悄悄停擺）。
 */
const PRESERVED_BACKUP_SETTING_KEYS = [
  'auto_backup_enabled', 'backup_dir', 'backup_secondary_dir', 'backup_keep',
  'last_auto_backup_at', 'last_auto_backup_attempt_at',
  'last_auto_backup_status', 'last_auto_backup_error',
];

// ───────────────── 還原原子性：pending marker 與啟動對帳（N1）─────────────────

// marker/staging/trash 放在附件目錄同層（同檔案系統 rename），檔名帶目標
// 路徑雜湊，避免多個附件目錄共用父目錄時互相誤認（測試暫存目錄即如此）。
function attachmentsTag(targetDir) {
  return createHash('sha256').update(resolve(targetDir)).digest('hex').slice(0, 16);
}

function restoreMarkerPath(targetDir) {
  return join(dirname(resolve(targetDir)), `.attachments-restore-pending-${attachmentsTag(targetDir)}.json`);
}

function writeRestoreMarker(targetDir, marker) {
  const markerPath = restoreMarkerPath(targetDir);
  const tmpPath = `${markerPath}.tmp-${process.pid}`;
  const fd = openSync(tmpPath, 'w');
  try {
    writeFileSync(fd, JSON.stringify(marker, null, 2));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmpPath, markerPath);
  return markerPath;
}

function readRestoreMarker(targetDir) {
  const markerPath = restoreMarkerPath(targetDir);
  if (!existsSync(markerPath)) return null;
  try {
    return JSON.parse(readFileSync(markerPath, 'utf8'));
  } catch {
    return { corrupt: true };
  }
}

function dirContainsAll(dir, storedNames) {
  return existsSync(dir) && storedNames.every((name) => existsSync(join(dir, name)));
}

function isPidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM'; // 存在但無權限訊號
  }
}

/**
 * 把 staging 目錄切換為正式附件目錄（舊目錄先改名 trash、就位後刪除）。
 * 冪等：任一中間狀態重跑都能收尾，供還原當下與啟動對帳共用。
 */
function completeAttachmentSwap({ targetDir, stagingDir, trashDir }) {
  if (stagingDir && existsSync(stagingDir)) {
    if (existsSync(targetDir)) {
      if (trashDir && !existsSync(trashDir)) renameSync(targetDir, trashDir);
      else rmSync(targetDir, { recursive: true, force: true });
    }
    renameSync(stagingDir, targetDir);
  }
  if (trashDir && existsSync(trashDir)) rmSync(trashDir, { recursive: true, force: true });
}

/**
 * 啟動對帳（N1）：還原/重設在 DB 交易與附件目錄切換之間中斷時，依
 * pending marker 與 DB 附件紀錄判斷該完成切換還是回滾 staging；
 * 無 marker 的舊版孤兒目錄（.attachments-restore-* / .attachments-old-*）
 * 則以「目錄內容是否含 DB 指向的全部附件」歸屬並回復。
 * 回傳 { status, warnings }；status: ok / completed-restore / rolled-back /
 * recovered-orphan / skipped-active-restore / warning。
 * 伺服器啟動、還原/重設/備份前皆呼叫，先自我修復再進行新操作。
 */
export function reconcileAttachmentsOnStartup(db, { attachmentsDir = null } = {}) {
  const targetDir = resolve(attachmentsDir ?? attachmentsDirForDb(db));
  const parentDir = dirname(targetDir);
  const warnings = [];
  const done = (status) => {
    for (const warning of warnings) console.warn(`[附件對帳] ${warning}`);
    return { status, warnings };
  };
  let dbStoredNames = [];
  try {
    dbStoredNames = listAttachmentRows(db).map((row) => row.stored_name);
  } catch { /* attachments 表不存在（舊版 DB）視為無附件 */ }
  const dbSet = new Set(dbStoredNames);

  const marker = readRestoreMarker(targetDir);
  if (marker && !marker.corrupt) {
    if (isPidAlive(marker.pid)) {
      warnings.push(`偵測到進行中的還原（pid ${marker.pid}），略過附件對帳。`);
      return done('skipped-active-restore');
    }
    const stagingDir = marker.staging ? join(parentDir, basename(marker.staging)) : null;
    const trashDir = marker.trash ? join(parentDir, basename(marker.trash)) : null;
    const expected = Array.isArray(marker.expected_stored_names) ? marker.expected_stored_names : [];
    const expectedSet = new Set(expected);
    const dbMatchesExpected = dbSet.size === expectedSet.size
      && [...expectedSet].every((name) => dbSet.has(name));
    // DB 已還原（紀錄＝預期，或預期為其子集＝還原後又新增附件）且 staging
    // 含預期檔案 → 完成切換；新增附件的檔案若在舊目錄，先併入 staging。
    const stagingReady = stagingDir && dirContainsAll(stagingDir, expected);
    if (dbMatchesExpected || (stagingReady && expected.every((name) => dbSet.has(name)))) {
      if (stagingDir && existsSync(stagingDir)) {
        for (const name of dbStoredNames) {
          if (!expectedSet.has(name) && existsSync(join(targetDir, name))
            && !existsSync(join(stagingDir, name))) {
            copyFileSync(join(targetDir, name), join(stagingDir, name));
          }
        }
        completeAttachmentSwap({ targetDir, stagingDir, trashDir });
        rmSync(restoreMarkerPath(targetDir), { force: true });
        warnings.push('偵測到中斷的還原，附件目錄切換已補完成。');
        return done('completed-restore');
      }
      if (existsSync(targetDir)) {
        // 切換其實已完成，只剩 trash/marker 未清。
        if (trashDir) rmSync(trashDir, { recursive: true, force: true });
        rmSync(restoreMarkerPath(targetDir), { force: true });
        warnings.push('偵測到中斷的還原清理，殘留目錄已清除。');
        return done('completed-restore');
      }
      if (trashDir && existsSync(trashDir)) {
        renameSync(trashDir, targetDir);
        rmSync(restoreMarkerPath(targetDir), { force: true });
        warnings.push('還原附件 staging 已遺失，已回復還原前附件目錄；'
          + '資料庫為還原後狀態，附件可能與紀錄不一致，請以備份重新還原。');
        return done('warning');
      }
      mkdirSync(targetDir, { recursive: true });
      rmSync(restoreMarkerPath(targetDir), { force: true });
      warnings.push('還原附件目錄遺失，已重建空目錄；請以備份重新還原附件。');
      return done('warning');
    }
    // DB 尚未還原（交易未提交/已回滾）：丟棄 staging，舊目錄保持原狀。
    if (!existsSync(targetDir) && trashDir && existsSync(trashDir)) {
      renameSync(trashDir, targetDir);
    }
    if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });
    rmSync(restoreMarkerPath(targetDir), { force: true });
    warnings.push('偵測到未完成的還原（資料庫未切換），已回滾附件 staging，現有資料完整保留。');
    return done('rolled-back');
  }
  if (marker?.corrupt) {
    warnings.push('還原 pending marker 損壞，改以孤兒目錄對帳；marker 已移除。');
    rmSync(restoreMarkerPath(targetDir), { force: true });
  }

  // 無 marker：目錄與 DB 一致即正常，不動任何孤兒目錄（可能是其他程序使用中）。
  if (existsSync(targetDir) && dirContainsAll(targetDir, dbStoredNames)) {
    return done(warnings.length ? 'warning' : 'ok');
  }
  if (!dbStoredNames.length) {
    if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
    return done(warnings.length ? 'warning' : 'ok');
  }
  // 目錄遺失或缺 DB 指向的檔案：找含全部 DB 附件的孤兒目錄回復。
  let candidates = [];
  try {
    candidates = readdirSync(parentDir)
      .filter((name) => name.startsWith('.attachments-restore-') || name.startsWith('.attachments-old-'))
      .map((name) => join(parentDir, name))
      .filter((path) => {
        try { return statSync(path).isDirectory() && dirContainsAll(path, dbStoredNames); }
        catch { return false; }
      });
  } catch { /* 父目錄不可讀，落到下方警示 */ }
  if (candidates.length) {
    candidates.sort((a, b) => {
      const exactA = readdirSync(a).length === dbStoredNames.length ? 0 : 1;
      const exactB = readdirSync(b).length === dbStoredNames.length ? 0 : 1;
      if (exactA !== exactB) return exactA - exactB;
      const restoreA = basename(a).startsWith('.attachments-restore-') ? 0 : 1;
      const restoreB = basename(b).startsWith('.attachments-restore-') ? 0 : 1;
      if (restoreA !== restoreB) return restoreA - restoreB;
      return statSync(b).mtimeMs - statSync(a).mtimeMs;
    });
    const chosen = candidates[0];
    const trashDir = join(parentDir, `.attachments-old-${attachmentsTag(targetDir)}-${randomUUID()}`);
    completeAttachmentSwap({ targetDir, stagingDir: chosen, trashDir });
    warnings.push(`附件目錄與資料庫不一致，已由孤兒目錄 ${basename(chosen)} 回復附件。`);
    return done('recovered-orphan');
  }
  if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
  const missingCount = dbStoredNames.filter((name) => !existsSync(join(targetDir, name))).length;
  warnings.push(`附件目錄缺少 ${missingCount} 份資料庫指向的附件檔案，且無可回復的孤兒目錄；`
    + '請以備份還原附件（備份將降級明示缺檔）。');
  return done('warning');
}

/**
 * 建立備份 zip 包並回報降級狀態：{ path, degraded, missing_attachments, warning }。
 * 附件遺失/損壞改降級備份明示缺檔（不擋備份）；建立後以還原同等標準驗證
 * （verifyBackupFile），不過即刪除並丟錯，絕不留下不可還原的「成功」備份。
 */
export function backupDbWithReport(db, dir, {
  prefix = MANUAL_BACKUP_PREFIX, attachmentsDir = null, reconcile = true,
} = {}) {
  attachmentsDir ??= attachmentsDirForDb(db);
  if (reconcile) reconcileAttachmentsOnStartup(db, { attachmentsDir });
  const report = createBackupBundleWithReport(db, dir, {
    prefix, attachmentsDir, schemaVersion: SCHEMA_VERSION,
  });
  if (!verifyBackupFile(report.path)) {
    rmSync(report.path, { force: true });
    throw new AppError(
      '備份建立後驗證失敗（與還原檢查不一致），已刪除不可還原的備份檔；請檢查資料完整性後重試。',
      'CONFLICT',
    );
  }
  if (report.file_bytes > MAX_RESTORE_BYTES) {
    report.restore_limit_warning = `備份檔大小 ${(report.file_bytes / (1024 * 1024)).toFixed(0)} MiB `
      + `超過還原上傳上限 ${MAX_RESTORE_BYTES / (1024 * 1024 * 1024)} GiB，`
      + '無法經介面上傳還原；請先刪除不需要的附件，或保留此檔供管理者以本機路徑處理。';
  }
  return report;
}

/** 建立備份 zip 包至 dir，回傳路徑（降級資訊需要時用 backupDbWithReport）。 */
export function backupDb(db, dir, options = {}) {
  return backupDbWithReport(db, dir, options).path;
}

/**
 * 還原前/重設前備份：附件缺檔時為降級 zip（明示缺檔，仍可還原）；
 * 連降級包都建不起來（如附件超上限）才退回純 DB 快照並警示，
 * 不可因回復點問題擋住還原本身。
 */
function backupBeforeDestructive(db, dir, attachmentsDir, prefix = PRE_RESTORE_BACKUP_PREFIX) {
  // 回復點獨立前綴/保留池（N2）：手動/下載/自動 prune 不刪回復點；
  // 回復點池本身以 backup_keep 有界保留，失敗重試不無限累積（L7）。
  const prunePool = (path) => pruneRecoveryBackups(
    dir, getBackupSettings(db).backup_keep, { excludePaths: [path] },
  );
  try {
    // 呼叫端（還原/重設）已先對帳，且還原 staging 可能已存在，不再重跑對帳。
    const report = backupDbWithReport(db, dir, { prefix, attachmentsDir, reconcile: false });
    prunePool(report.path);
    return {
      path: report.path,
      warning: report.warning ? `回復點為${report.warning}` : null,
      missing_attachments: report.missing_attachments,
    };
  } catch (err) {
    mkdirSync(dir, { recursive: true });
    // 低9：同毫秒不得覆寫既有回復點（prefix 沿用 B 組回復點池分流）。
    let path = join(dir, `${prefix}${backupTimestamp()}.db`);
    for (let n = 2; existsSync(path); n++) {
      path = join(dir, `${prefix}${backupTimestamp()}-${n}.db`);
    }
    db.prepare('VACUUM INTO ?').run(path);
    // 降級回復點同樣建立後驗證：integrity 不過即刪除並中止破壞性操作，
    // 不可拿壞檔冒充回復點繼續還原/重設（M2）。
    let integrityOk = false;
    try {
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        const rows = check.prepare('PRAGMA integrity_check').all();
        integrityOk = rows.length === 1 && rows[0].integrity_check === 'ok';
      } finally { check.close(); }
    } catch { integrityOk = false; }
    if (!integrityOk) {
      rmSync(path, { force: true });
      throw new AppError(
        `回復點備份建立後驗證失敗，已刪除壞檔並中止操作（原資料完整保留）：${err.message}`,
        'CONFLICT',
      );
    }
    fsyncFile(path);
    fsyncDir(dir);
    prunePool(path);
    return {
      path,
      warning: `回復點僅備份資料庫、未含附件（${err.message}）`,
      missing_attachments: [],
    };
  }
}

/**
 * 驗證備份後以單一交易替換營運資料，並一併還原附件目錄；驗證失敗時原資料與附件完整保留。
 * 接受新 zip 包（DB+附件，含降級包：缺檔明示於結果與稽核、附件紀錄保留）
 * 與舊版純 .db（向後相容：還原後附件清空，結果標示 legacy）。
 * 純 .db 若含附件紀錄（v13 後手動複製的 DB）則拒絕——該備份缺附件實體檔，
 * 還原會造成紀錄指向不存在的檔案，必須改用 zip 備份包。
 * sqlite_sequence 隨還原同步（來源/目標取大＋孤兒指向下限），id 永不重用。
 * DB 交易與附件切換以 pending marker 銜接，中斷後啟動對帳收尾（N1）。
 * faultInjection 僅供測試模擬崩潰（'after-marker' / 'after-db-commit'），
 * 路由層永不傳入。
 */
export function restoreDb(db, sourcePath, backupDir = 'backups', {
  attachmentsDir = null,
  faultInjection = null,
} = {}) {
  backupDir = resolveBackupDir(backupDir);
  const targetAttachmentsDir = resolve(attachmentsDir ?? attachmentsDirForDb(db));
  const reconciled = reconcileAttachmentsOnStartup(db, { attachmentsDir: targetAttachmentsDir });
  if (reconciled.status === 'skipped-active-restore') {
    throw new AppError('另一個還原正在進行中，請稍後再試。', 'CONFLICT');
  }
  // 上限先以 stat 檢查（不讀檔），與路由上傳上限/訊息一致（N8）。
  let sourceSize;
  try {
    sourceSize = statSync(sourcePath).size;
  } catch (err) {
    throw new AppError(`無法讀取備份檔：${err.message}`, 'BAD_REQUEST');
  }
  if (!sourceSize) throw new AppError('請選擇備份檔。', 'BAD_REQUEST');
  if (sourceSize > MAX_RESTORE_BYTES) {
    throw new AppError(RESTORE_LIMIT_MESSAGE, 'PAYLOAD_TOO_LARGE');
  }
  const isBundle = isZipFile(sourcePath);

  const workDir = mkdtempSync(join(tmpdir(), 'inventory-restore-'));
  let stagingDir = null;
  let markerWritten = false;
  let crashed = false;
  let markerRetained = false;
  try {
    // 來源 DB 落地到工作副本（zip 串流解出或舊 .db 複製），遷移只動副本、
    // 不動上傳原檔。zip 附件逐檔串流解壓至同層 staging（同檔案系統，
    // 之後 rename 切換），逐檔 SHA 驗證，不全量載入記憶體（M-5）。
    const sourceDbPath = join(workDir, 'source.db');
    let bundle = null;
    if (isBundle) {
      const tag = attachmentsTag(targetAttachmentsDir);
      stagingDir = join(dirname(targetAttachmentsDir), `.attachments-restore-${tag}-${randomUUID()}`);
      mkdirSync(stagingDir, { recursive: true });
      bundle = readBackupBundleFile(sourcePath, {
        extractAttachmentsTo: stagingDir,
        dbOutPath: sourceDbPath,
      });
    } else {
      copyFileSync(sourcePath, sourceDbPath);
    }

    let tables = [];
    let attachmentRows = [];
    let migrationReport = null;
    let extraTables = [];
    let extraColumns = [];
    let sourceSessions = 0;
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
        // 遷移報告帶 v11 刪除摘要，還原結果/稽核須回報（N6）。
        migrationReport = migrate(source, { skipPreMigrationBackup: true });
      } else {
        source = new DatabaseSync(sourceDbPath, { readOnly: true });
      }
      const migratedPresent = new Set(source.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name));
      tables = backupTables(db);
      const migratedMissing = tables.filter((name) => !migratedPresent.has(name));
      if (migratedMissing.length) throw new AppError(`備份檔缺少必要資料表：${migratedMissing.join('、')}`, 'BAD_REQUEST');
      // L2：欄位集合核對在還原前備份之前完成——缺欄位以中文拒絕
      // （不留回復點累積，L7），額外表/欄位忽略但於結果明示。
      const targetTableSet = new Set(tables);
      extraTables = [...migratedPresent]
        .filter((name) => !name.startsWith('sqlite_') && !targetTableSet.has(name)).sort();
      const missingColumns = [];
      for (const table of tables) {
        const sourceCols = source.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
        const targetCols = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
        const sourceSet = new Set(sourceCols);
        const targetSet = new Set(targetCols);
        for (const col of targetCols) if (!sourceSet.has(col)) missingColumns.push(`${table}.${col}`);
        for (const col of sourceCols) if (!targetSet.has(col)) extraColumns.push(`${table}.${col}`);
      }
      if (missingColumns.length) {
        throw new AppError(
          `備份檔缺少必要欄位：${missingColumns.join('、')}，無法還原（原資料未變更）。`
          + '備份檔結構可能損壞或版本標記異常，請改用其他備份。',
          'BAD_REQUEST', { missing_columns: missingColumns },
        );
      }
      if (source.prepare('PRAGMA foreign_key_check').all().length) {
        throw new AppError('備份檔外鍵檢查失敗，無法還原。', 'BAD_REQUEST');
      }
      attachmentRows = listAttachmentRows(source);
      if (migratedPresent.has('sessions')) {
        sourceSessions = Number(source.prepare('select count(*) c from sessions').get().c);
      }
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
    const missingAttachments = bundle ? bundle.missingAttachments : [];
    // N5：現行備份設定先留存，還原交易內寫回（舊備份設定不覆寫）。
    const preservedSettings = {};
    try {
      for (const row of db.prepare('select key, value from settings').all()) {
        if (PRESERVED_BACKUP_SETTING_KEYS.includes(row.key)) preservedSettings[row.key] = row.value;
      }
    } catch { /* settings 表異常時不保留，仍可還原 */ }

    // 還原前先備份目前資料（含附件）；目前附件缺檔時為降級包並警示，
    // 不擋住還原（附件遺失正是還原的主要情境）。
    const { path: backupPath, warning: preBackupWarning } = backupBeforeDestructive(
      db, backupDir, targetAttachmentsDir,
    );

    // 附件已串流解壓於同層 staging（舊版 .db 則為空目錄），寫 pending
    // marker 銜接 DB 交易與目錄切換：任一點中斷，啟動對帳都能收尾（N1）。
    const tag = attachmentsTag(targetAttachmentsDir);
    if (!stagingDir) {
      stagingDir = join(dirname(targetAttachmentsDir), `.attachments-restore-${tag}-${randomUUID()}`);
      mkdirSync(stagingDir, { recursive: true });
    }
    const trashDir = join(dirname(targetAttachmentsDir), `.attachments-old-${tag}-${randomUUID()}`);
    writeRestoreMarker(targetAttachmentsDir, {
      version: 1,
      kind: 'restore',
      pid: process.pid,
      created_at: new Date().toISOString(),
      target: targetAttachmentsDir,
      staging: basename(stagingDir),
      trash: basename(trashDir),
      expected_stored_names: bundle ? bundle.attachmentNames : [],
      pre_stored_names: listAttachmentRows(db).map((row) => row.stored_name),
      pre_restore_backup: backupPath,
    });
    markerWritten = true;
    if (faultInjection === 'after-marker') {
      crashed = true;
      throw new Error('模擬崩潰：marker 已寫入、DB 交易前');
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
        // sqlite_sequence 同步（M4）：取來源 seq 與目標現值較大者，再以
        // 既有 id 與孤兒多型指向為下限——已刪單據 id 永不重用，新單據
        // 不會繼承孤兒付款/附件。與資料替換同一交易，原子生效。
        const sourceHasSequence = db.prepare(
          "select name from restore_source.sqlite_master where type = 'table' and name = 'sqlite_sequence'",
        ).get();
        const mainHasSequence = db.prepare(
          "select name from main.sqlite_master where type = 'table' and name = 'sqlite_sequence'",
        ).get();
        if (sourceHasSequence && mainHasSequence) {
          const sourceSeq = new Map(db.prepare('select name, seq from restore_source.sqlite_sequence')
            .all().map((row) => [row.name, Number(row.seq)]));
          const mainSeq = new Map(db.prepare('select name, seq from main.sqlite_sequence')
            .all().map((row) => [row.name, Number(row.seq)]));
          for (const table of tables) {
            const desired = sourceSeq.get(table) ?? 0;
            if (desired <= (mainSeq.get(table) ?? 0)) continue;
            const updated = db.prepare('update main.sqlite_sequence set seq = ? where name = ?')
              .run(desired, table);
            if (!updated.changes) {
              db.prepare('insert into main.sqlite_sequence (name, seq) values (?, ?)').run(table, desired);
            }
          }
        }
        ensureSequenceFloors(db);
        // N5：撤銷全部 session（含備份中的舊 session 與還原前現行
        // session），改密碼/踢除登入後還原舊備份不可讓舊憑證復活；
        // 所有使用者還原後須重新登入（結果與畫面明示）。
        if (tables.includes('sessions')) db.exec('DELETE FROM main.sessions');
        // N5：備份相關設定保留現行值；現行無此鍵者刪除備份中的舊值，
        // 回到程式預設，不讓舊機器路徑/停用開關靜默生效。
        if (tables.includes('settings')) {
          const del = db.prepare('delete from main.settings where key = ?');
          const put = db.prepare('insert into main.settings (key, value) values (?, ?)');
          for (const key of PRESERVED_BACKUP_SETTING_KEYS) {
            del.run(key);
            if (key in preservedSettings) put.run(key, preservedSettings[key]);
          }
        }
        db.prepare("insert into settings (key, value) values ('demo_seeded','1') on conflict(key) do nothing").run();
        const violations = db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length) throw new AppError('還原後外鍵檢查失敗。', 'CONFLICT');
      });
    } finally {
      if (attached) db.exec('DETACH DATABASE restore_source');
    }
    if (faultInjection === 'after-db-commit') {
      crashed = true;
      throw new Error('模擬崩潰：DB 已提交、附件切換前');
    }

    // 切換附件目錄；失敗時先嘗試即時對帳收尾，仍失敗則保留 marker/staging
    // 供下次啟動對帳，錯誤訊息明示回復點與對帳方式。
    try {
      completeAttachmentSwap({ targetDir: targetAttachmentsDir, stagingDir, trashDir });
      stagingDir = null;
      rmSync(restoreMarkerPath(targetAttachmentsDir), { force: true });
      markerWritten = false;
    } catch (err) {
      const healed = reconcileAttachmentsOnStartup(db, { attachmentsDir: targetAttachmentsDir });
      if (healed.status === 'completed-restore') {
        stagingDir = null;
        markerWritten = false;
      } else {
        markerRetained = true;
        throw new AppError(
          `資料庫已還原，但附件目錄切換失敗：${err.message}。`
          + `已保留還原標記，重新啟動程式將自動對帳完成切換。還原前備份：${backupPath}`,
          'CONFLICT',
        );
      }
    }

    const restored = bundle ? bundle.attachmentNames.length : 0;
    const missingWarning = missingAttachments.length
      ? `此備份為降級備份，${missingAttachments.length} 份附件檔案在備份當下已遺失、損壞或紀錄不合法、未還原`
        + `（${missingAttachments.slice(0, 10).map((m) => m.original_name ?? m.stored_name).join('、')}`
        + `${missingAttachments.length > 10 ? `…等共 ${missingAttachments.length} 份` : ''}）；附件紀錄已保留`
      : null;
    // N6：舊版備份還原觸發 v11 刪除須明示張數與金額（分），不可默默刪單。
    const v11 = migrationReport?.v11_deletions ?? null;
    const v11Warning = v11
      ? `此備份為舊版結構，還原時依 v11 規則刪除了含 100pcs 明細的單據：`
        + `進貨 ${v11.purchases_count} 張（${v11.purchases_total_twd} 分）、`
        + `銷貨 ${v11.sales_count} 張（${v11.sales_total_twd} 分）、`
        + `退貨 ${v11.returns_count} 張（${v11.returns_total_twd} 分）、`
        + `連結付款 ${v11.payments_count} 筆（單號：${v11.doc_nos.join('、')}）；`
        + '刪除清單已存入設定 migration_v11_deletion_list，請核對。'
      : null;
    // L2：額外表/欄位忽略但明示，不靜默丟棄。
    const extraWarning = (extraTables.length || extraColumns.length)
      ? `備份檔含本程式不認識的${extraTables.length ? `資料表（${extraTables.join('、')}）` : ''}`
        + `${extraTables.length && extraColumns.length ? '與' : ''}`
        + `${extraColumns.length ? `欄位（${extraColumns.join('、')}）` : ''}，已忽略未還原`
      : null;
    const securityWarning = '已撤銷全部登入工作階段（含備份中的舊 session），所有使用者須重新登入；'
      + '帳號與密碼為備份當下狀態，若備份後曾改密碼或停用帳號，請還原後立即檢查並重設。'
      + '備份相關設定（目錄、異地目錄、保留份數、自動備份開關）已保留還原前的現行值，未以備份中的舊設定覆寫。';
    const restoreWarnings = [missingWarning, v11Warning, extraWarning].filter(Boolean);
    writeAudit(db, {
      action: 'restore',
      table: 'database',
      recordId: null,
      after: {
        format: bundle ? 'zip' : 'legacy-db',
        attachments_restored: restored,
        attachments_cleared: clearedAttachments,
        missing_attachments: missingAttachments,
        pre_restore_backup: backupPath,
        sessions_revoked: sourceSessions,
        preserved_backup_settings: PRESERVED_BACKUP_SETTING_KEYS,
        ...(v11 ? { migration_v11_deletions: v11 } : {}),
        ...(extraTables.length ? { ignored_extra_tables: extraTables } : {}),
        ...(extraColumns.length ? { ignored_extra_columns: extraColumns } : {}),
      },
      note: (bundle
        ? `已驗證 zip 備份包並還原資料與 ${restored} 份附件（SHA256 一致）。`
        : `已還原舊版純 DB 備份；原有 ${clearedAttachments} 份附件已清除（舊備份不含附件）。`)
        + restoreWarnings.map((w) => `警示：${w}。`).join('')
        + `警示：${securityWarning}`
        + (preBackupWarning ? `警示：${preBackupWarning}。` : ''),
    });
    return {
      backupPath,
      format: bundle ? 'zip' : 'legacy-db',
      legacy: !bundle,
      attachments_restored: restored,
      attachments_cleared: clearedAttachments,
      degraded: missingAttachments.length > 0,
      missing_attachments: missingAttachments,
      sessions_revoked: sourceSessions,
      preserved_backup_settings: PRESERVED_BACKUP_SETTING_KEYS,
      security_warning: securityWarning,
      ...(v11 ? { migration_deletions: v11 } : {}),
      ...(extraTables.length ? { ignored_extra_tables: extraTables } : {}),
      ...(extraColumns.length ? { ignored_extra_columns: extraColumns } : {}),
      ...(restoreWarnings.length ? { restore_warning: restoreWarnings.join('；') } : {}),
      ...(preBackupWarning ? { pre_restore_backup_warning: preBackupWarning } : {}),
    };
  } finally {
    // 模擬崩潰/切換失敗保留 marker 與 staging 供啟動對帳；其餘失敗清乾淨。
    if (!crashed && !markerRetained) {
      if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });
      if (markerWritten) rmSync(restoreMarkerPath(targetAttachmentsDir), { force: true });
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * 備份後清除營運資料與附件，保留防止啟動時重灌示範資料的設定標記。
 * DB 清空與附件目錄切換同樣以 pending marker 銜接（N1 同型窗口）。
 * faultInjection 僅供測試模擬崩潰，路由層永不傳入。
 */
export function resetDb(db, backupDir = 'backups', {
  attachmentsDir = null,
  faultInjection = null,
} = {}) {
  backupDir = resolveBackupDir(backupDir);
  const targetAttachmentsDir = resolve(attachmentsDir ?? attachmentsDirForDb(db));
  const reconciled = reconcileAttachmentsOnStartup(db, { attachmentsDir: targetAttachmentsDir });
  if (reconciled.status === 'skipped-active-restore') {
    throw new AppError('另一個還原正在進行中，請稍後再試。', 'CONFLICT');
  }
  const { path: backupPath, warning } = backupBeforeDestructive(db, backupDir, targetAttachmentsDir, PRE_RESET_BACKUP_PREFIX);
  const tag = attachmentsTag(targetAttachmentsDir);
  const stagingDir = join(dirname(targetAttachmentsDir), `.attachments-restore-${tag}-${randomUUID()}`);
  const trashDir = join(dirname(targetAttachmentsDir), `.attachments-old-${tag}-${randomUUID()}`);
  mkdirSync(stagingDir, { recursive: true });
  writeRestoreMarker(targetAttachmentsDir, {
    version: 1,
    kind: 'reset',
    pid: process.pid,
    created_at: new Date().toISOString(),
    target: targetAttachmentsDir,
    staging: basename(stagingDir),
    trash: basename(trashDir),
    expected_stored_names: [],
    pre_stored_names: listAttachmentRows(db).map((row) => row.stored_name),
    pre_restore_backup: backupPath,
  });
  let crashed = false;
  let markerRetained = false;
  try {
    if (faultInjection === 'after-marker') {
      crashed = true;
      throw new Error('模擬崩潰：marker 已寫入、DB 交易前');
    }
    tx(db, () => {
      for (const table of [...backupTables(db)].reverse()) db.exec(`DELETE FROM "${table}"`);
      db.prepare("INSERT INTO settings (key, value) VALUES ('demo_seeded', '1')").run();
      writeAudit(db, {
        action: 'reset', table: 'database', recordId: null,
        note: '已建立重設前備份並清空營運資料與附件。' + (warning ? `警示：${warning}。` : ''),
      });
    });
    if (faultInjection === 'after-db-commit') {
      crashed = true;
      throw new Error('模擬崩潰：DB 已提交、附件切換前');
    }
    try {
      completeAttachmentSwap({ targetDir: targetAttachmentsDir, stagingDir, trashDir });
      rmSync(restoreMarkerPath(targetAttachmentsDir), { force: true });
    } catch (err) {
      const healed = reconcileAttachmentsOnStartup(db, { attachmentsDir: targetAttachmentsDir });
      if (healed.status !== 'completed-restore') {
        markerRetained = true;
        throw new AppError(
          `資料庫已重設，但附件目錄切換失敗：${err.message}。`
          + `已保留標記，重新啟動程式將自動對帳。重設前備份：${backupPath}`,
          'CONFLICT',
        );
      }
    }
    return { backupPath, ...(warning ? { backup_warning: warning } : {}) };
  } finally {
    if (!crashed && !markerRetained) {
      rmSync(stagingDir, { recursive: true, force: true });
      rmSync(restoreMarkerPath(targetAttachmentsDir), { force: true });
    }
  }
}

// ───────────────────────── D14 自動備份 ─────────────────────────

/** 自動備份成功間隔（24 小時）與失敗/partial 重試間隔（約 1 小時，M5）。 */
export const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const AUTO_BACKUP_RETRY_MS = 60 * 60 * 1000;

export function getBackupSettings(db) {
  const rows = Object.fromEntries(db.prepare('select key, value from settings').all().map((r) => [r.key, r.value]));
  return {
    auto_backup_enabled: rows.auto_backup_enabled !== '0',
    backup_dir: rows.backup_dir || 'backups',
    backup_secondary_dir: rows.backup_secondary_dir || '',
    backup_dir_resolved: resolveBackupDir(rows.backup_dir || 'backups'),
    backup_secondary_dir_resolved: resolveBackupDir(rows.backup_secondary_dir || ''),
    backup_keep: clampBackupKeep(rows.backup_keep), // L4/低10：鉗制 1–365，非數字退回 30
    // last_auto_backup_at 只記上次成功（主備份完成）；嘗試時間另記，
    // 失敗重試判斷以 attempt 為準，不再被成功時間語意混淆（M5）。
    last_auto_backup_at: rows.last_auto_backup_at || null,
    last_auto_backup_attempt_at: rows.last_auto_backup_attempt_at || null,
    last_auto_backup_status: rows.last_auto_backup_status || null,
    last_auto_backup_error: rows.last_auto_backup_error || null,
  };
}

function setSetting(db, key, value) {
  db.prepare('insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
    .run(key, String(value));
}

/**
 * 驗證備份檔「可還原」（與還原檢查對齊，N7）：zip 包驗條目上限、manifest/
 * 附件 SHA 與欄位（L1）、DB integrity、必要表、版本標記（過新/v1/
 * v0 有表皆拒）、manifest schema 與 DB 一致；再以副本實際遷移至目前
 * 版本並做 schema 健全檢查（缺表/缺欄位即 false，L2/L3）與外鍵檢查。
 * 舊版 .db 另須無附件紀錄（有紀錄者還原必拒）。驗證只動副本、不動原檔。
 * 任一失敗回 false 不丟錯。
 */
export function verifyBackupFile(file) {
  let workDir = null;
  try {
    workDir = mkdtempSync(join(tmpdir(), 'inventory-verify-backup-'));
    const dbPath = join(workDir, 'inventory.db');
    let bundle = null;
    if (isZipFile(file)) {
      // 串流驗證（M-5）：zip 逐檔解壓驗 SHA，附件不落地、DB 解壓至暫存。
      bundle = readBackupBundleFile(file, { dbOutPath: dbPath });
    } else {
      // 純 .db：以 VACUUM INTO 取一致副本（含 WAL 內容），不動原檔。
      const original = new DatabaseSync(file, { readOnly: true });
      try { original.prepare('VACUUM INTO ?').run(dbPath); }
      finally { original.close(); }
    }
    let check = new DatabaseSync(dbPath, { readOnly: true });
    let version;
    try {
      const rows = check.prepare('PRAGMA integrity_check').all();
      if (!(rows.length === 1 && rows[0].integrity_check === 'ok')) return false;
      const present = new Set(check.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name));
      if (BASE_TABLES.some((name) => !present.has(name))) return false;
      version = Number(check.prepare('PRAGMA user_version').get()?.user_version);
      if (!Number.isInteger(version) || version < 0 || version === 1
        || version > SCHEMA_VERSION) return false;
      if (version === 0 && present.size > 0) return false; // 版本標記異常（L3）
      if (bundle && bundle.manifest.schema_version != null
        && version !== Number(bundle.manifest.schema_version)) return false;
    } finally { check.close(); }
    // 副本實際遷移（舊版）+ schema 健全檢查，與還原前檢查同標準。
    check = new DatabaseSync(dbPath);
    try {
      if (version < SCHEMA_VERSION) migrate(check, { skipPreMigrationBackup: true });
      if (schemaSanityProblems(check).length) return false;
      if (check.prepare('PRAGMA foreign_key_check').all().length) return false;
      if (bundle) {
        assertAttachmentRowsMatchManifest(listAttachmentRows(check), bundle.manifest);
      } else if (listAttachmentRows(check).length) {
        return false;
      }
      return true;
    } finally { check.close(); }
  } catch {
    return false;
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * 執行一次自動備份：主目錄備份（zip 包，缺檔降級明示）＋完整性驗證＋
 * 次要目錄複製＋保留政策。回傳 { path, secondaryPath, error, status,
 * degraded, missing_attachments }；失敗/partial 記錄於 settings 供設定頁
 * 警示並約 1 小時後重試（M5），不丟錯（排程用）。
 */
export function runAutoBackup(db, {
  now = new Date(), baseDir = backupBaseDir(), attachmentsDir = null,
} = {}) {
  const cfg = getBackupSettings(db);
  cfg.backup_dir = resolveBackupDir(cfg.backup_dir, baseDir);
  if (cfg.backup_secondary_dir) cfg.backup_secondary_dir = resolveBackupDir(cfg.backup_secondary_dir, baseDir);
  try {
    const report = backupDbWithReport(db, cfg.backup_dir, { prefix: AUTO_BACKUP_PREFIX, attachmentsDir });
    const path = report.path;
    const problems = [];
    if (report.warning) problems.push(report.warning);
    let secondaryPath = null;
    const sameDir = (a, b) => {
      const norm = (x) => (process.platform === 'win32' ? resolve(x).toLowerCase() : resolve(x));
      return norm(a) === norm(b);
    };
    if (cfg.backup_secondary_dir && sameDir(cfg.backup_secondary_dir, cfg.backup_dir)) {
      // L4：異地目錄與主目錄相同不算異地，略過複製/prune 並警示（partial）。
      problems.push('次要（異地）目錄與主備份目錄相同，已略過異地副本；請改設不同目錄（外接硬碟或雲端同步資料夾）');
    } else if (cfg.backup_secondary_dir) {
      try {
        mkdirSync(cfg.backup_secondary_dir, { recursive: true });
        secondaryPath = join(cfg.backup_secondary_dir, path.split(/[\\/]/).pop());
        copyFileSync(path, secondaryPath);
        fsyncFile(secondaryPath);
        fsyncDir(cfg.backup_secondary_dir);
        if (!verifyBackupFile(secondaryPath)) throw new Error('次要目錄備份完整性檢查失敗');
      } catch (err) {
        // 異地副本驗證/複製失敗即刪除壞檔，不留冒充成功的備份（M2）。
        if (secondaryPath) rmSync(secondaryPath, { force: true });
        problems.push(err.message);
        secondaryPath = null;
      }
    }
    // partial（降級/異地失敗）不 prune：約 1 小時重試會產生多份 partial，
    // 若照常保留份數清理，會把事故前最後一份完整備份擠掉。完整成功才清理。
    if (!problems.length) {
      pruneBackups(cfg.backup_dir, cfg.backup_keep, { prefix: AUTO_BACKUP_PREFIX, excludeAuto: false, excludePaths: [path] });
      if (cfg.backup_secondary_dir && secondaryPath) {
        pruneBackups(cfg.backup_secondary_dir, cfg.backup_keep, { prefix: AUTO_BACKUP_PREFIX, excludeAuto: false, excludePaths: [secondaryPath] });
      }
    }
    const error = problems.length ? problems.join('；') : null;
    const status = error ? 'partial' : 'ok';
    setSetting(db, 'last_auto_backup_attempt_at', now.toISOString());
    setSetting(db, 'last_auto_backup_at', now.toISOString());
    setSetting(db, 'last_auto_backup_status', status);
    setSetting(db, 'last_auto_backup_error', error ?? '');
    return {
      path,
      secondaryPath,
      error,
      status,
      degraded: report.degraded,
      missing_attachments: report.missing_attachments,
      ...(report.restore_limit_warning
        ? { restore_limit_warning: report.restore_limit_warning } : {}),
    };
  } catch (err) {
    try {
      // 失敗只記嘗試時間，不覆寫上次成功時間（M5）。
      setSetting(db, 'last_auto_backup_attempt_at', now.toISOString());
      setSetting(db, 'last_auto_backup_status', 'error');
      setSetting(db, 'last_auto_backup_error', err.message);
    } catch { /* settings 寫入失敗不掩蓋原錯誤 */ }
    return {
      path: null, secondaryPath: null, error: err.message, status: 'error',
      degraded: false, missing_attachments: [],
    };
  }
}

/**
 * 是否該執行自動備份：完整成功後滿 24 小時；失敗/partial 後約 1 小時重試
 * （M5，每小時排程檢查才有意義）。舊版狀態（無 attempt、status=error/
 * partial 且 last_auto_backup_at 為嘗試時間）以該時間起算重試。
 */
export function autoBackupDue(db, now = new Date()) {
  const cfg = getBackupSettings(db);
  if (!cfg.auto_backup_enabled) return false;
  const failed = cfg.last_auto_backup_status === 'error'
    || cfg.last_auto_backup_status === 'partial';
  // 低10：狀態時間損壞（非法日期）視為到期立即備份，不 silently 停擺；
  // 未來時間（時鐘回撥/還原異常）亦視為到期，避免長期不備份。
  const dueSince = (value, intervalMs) => {
    if (!value) return true;
    const at = Date.parse(value);
    if (!Number.isFinite(at)) return true;
    const elapsed = now.getTime() - at;
    return elapsed < 0 || elapsed >= intervalMs;
  };
  if (failed) {
    return dueSince(
      cfg.last_auto_backup_attempt_at || cfg.last_auto_backup_at, AUTO_BACKUP_RETRY_MS,
    );
  }
  return dueSince(cfg.last_auto_backup_at, AUTO_BACKUP_INTERVAL_MS);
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

/**
 * 啟動孤兒掃描（M-6）：清除附件目錄中系統命名且無 DB 紀錄的孤兒檔
 * （上傳崩潰、刪檔失敗殘留）與過期還原 staging/trash 目錄，逐項留 log。
 * 安全邊界：非系統命名檔案不動；mtime 過新者保留（另一程序上傳/還原中）；
 * 有 pending marker 的 staging/trash 不動（交啟動對帳處理）。
 * 失敗不拋錯、不擋啟動。回傳 { removed, failed, kept_recent, removed_dirs }。
 */
export function sweepOrphanAttachmentsOnStartup(db, {
  attachmentsDir = null,
  log = console,
  minAgeMs,
  staleDirMinAgeMs = 60 * 60 * 1000,
} = {}) {
  const targetDir = resolve(attachmentsDir ?? attachmentsDirForDb(db));
  let known = [];
  try {
    known = listAttachmentRows(db).map((row) => row.stored_name);
  } catch { /* attachments 表不存在（舊版 DB）視為無附件 */ }
  const result = sweepOrphanAttachmentFiles(targetDir, known, { log, minAgeMs });
  const removedDirs = [];
  try {
    const parentDir = dirname(targetDir);
    for (const name of readdirSync(parentDir)) {
      const match = name.match(/^\.attachments-(?:restore|old)-([0-9a-f]{16})-/);
      if (!match) continue;
      // 對應附件目錄仍有 pending marker：還原進行中或待對帳，不動。
      const marker = join(parentDir, `.attachments-restore-pending-${match[1]}.json`);
      if (existsSync(marker)) continue;
      const path = join(parentDir, name);
      try {
        const stat = statSync(path);
        if (!stat.isDirectory()) continue;
        if (Date.now() - stat.mtimeMs < staleDirMinAgeMs) continue;
        rmSync(path, { recursive: true, force: true });
        removedDirs.push(name);
        log.warn(`[附件孤兒清理] 已刪除過期還原暫存目錄：${name}`);
      } catch (err) {
        log.warn(`[附件孤兒清理] 暫存目錄刪除失敗（下次啟動再試）：${name}（${err.message}）`);
      }
    }
  } catch { /* 父目錄不可讀不擋啟動 */ }
  return { ...result, removed_dirs: removedDirs };
}
