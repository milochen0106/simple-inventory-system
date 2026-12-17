// 資料庫核心：連線、遷移、交易、單號、稽核紀錄。
//
// 只用 Node.js 內建模組（node:sqlite），沒有任何 npm 依賴。
//
// Batch3 B組（part3 N3/N4/N6/L3）：
// - 遷移前備份讀 settings 的 backup_dir/backup_secondary_dir/backup_keep，
//   附件目錄跟隨 DB 檔案位置；回復點獨立前綴與保留池（失敗重試不累積）。
// - 雙程序同時遷移以 lock 檔互斥：後到者等待、重讀版本、已升級即直接
//   開啟；逾時給中文友善錯誤，不再裸露 database is locked。
// - user_version=0 但已有資料表、或版本標記與實際欄位不符（schema
//   健全檢查）一律拒絕開啟，不靜默當新建庫或帶病運行。
// - migrate 回傳報告（含 v11 刪除摘要），供還原結果/稽核回報（N6）。
import {
  closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.mjs';
import { getAuthUserId } from './auth-context.mjs';
import { divHalfUp, mulHalfUp, normalizeProductKey, qtyToMilli } from '../shared/domain.mjs';
import { computeDueDate, termsFromParty, todayTaipei } from './repo/payment-terms.mjs';
import {
  MIGRATION_BACKUP_PREFIX, clampBackupKeep, createBackupBundleWithReport,
  pruneBackups, verifyBackupBundleFile,
} from './backup-bundle.mjs';
import { attachmentsDirForDbFile, fsyncDir, fsyncFile } from './attachment-store.mjs';
import { MAX_ZIP_TOTAL_BYTES } from './zip.mjs';

// migrate() 會把這個版本號寫進 PRAGMA user_version，用來判斷資料庫新舊。
export const SCHEMA_VERSION = 16;
const SCHEMA_SQL = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 目前時間，ISO 8601 UTC 字串（例：2026-12-03T05:47:04.421Z）。 */
export function nowIso() {
  return new Date().toISOString();
}

/**
 * 開啟資料庫連線並套用 schema。
 *
 * @param {string} [file] 資料庫檔案路徑；預設 ':memory:'（測試用）
 * @returns {DatabaseSync}
 */
function isBusyError(err) {
  return /database is locked|database table is locked|SQLITE_BUSY/i.test(err?.message ?? '');
}

function friendlyBusyError(err) {
  return new AppError(
    '資料庫正被另一個程序使用或升級中（database is locked），已中止開啟、原資料未變更；'
    + '請確認沒有重複啟動本程式，稍後再重新開啟即可。',
    'CONFLICT',
    { cause: err?.message },
  );
}

export function openDb(file = ':memory:', options = {}) {
  const memory = file === ':memory:';
  let db;
  try {
    if (!memory) {
      mkdirSync(dirname(file), { recursive: true });
    }
    db = new DatabaseSync(file);
  } catch (err) {
    throw new AppError(
      `無法開啟資料庫檔案「${file}」：${err.message}`,
      'CONFLICT',
      { file },
    );
  }

  try {
    // 外鍵必須每個連線各自開啟（SQLite 預設關閉）。
    db.exec('PRAGMA foreign_keys = ON');
    // 並行寫入（備份指令與伺服器）等待而非直接 SQLITE_BUSY（F3）。
    db.exec('PRAGMA busy_timeout = 5000');
    // WAL 只對檔案型資料庫有意義；:memory: 不支援。
    if (!memory) {
      db.exec('PRAGMA journal_mode = WAL');
      // FULL：斷電不遺失已確認交易（F3）；此規模效能代價可忽略。
      db.exec('PRAGMA synchronous = FULL');
    }

    migrate(db, options);
  } catch (err) {
    // 初始化／遷移失敗必須釋放控制代碼，否則 Windows 上檔案被鎖住無法刪除。
    // close 本身的錯誤不可掩蓋原始錯誤。
    try { db.close(); } catch { /* 忽略，保留原始錯誤 */ }
    throw isBusyError(err) && !(err instanceof AppError) ? friendlyBusyError(err) : err;
  }
  return db;
}

let testBackupBaseDir = null;

/**
 * 相對備份目錄的解析基準。
 * - 環境變數 INVENTORY_BACKUP_BASE_DIR 可覆寫（部署／測試隔離用）。
 * - node --test 執行時預設隔離到暫存目錄，避免測試備份污染正式 backups/。
 * - 正式環境（無覆寫、非測試）維持程式根目錄，行為不變。
 */
export function backupBaseDir() {
  const override = process.env.INVENTORY_BACKUP_BASE_DIR;
  if (override) return resolve(override);
  if (process.env.NODE_TEST_CONTEXT) {
    testBackupBaseDir ??= mkdtempSync(join(tmpdir(), 'inventory-test-backup-'));
    return testBackupBaseDir;
  }
  return resolve(fileURLToPath(import.meta.url), '..', '..');
}

let expectedSchemaCache = null;

/**
 * 本程式預期的完整 schema（表 → 欄位清單），由 schema.sql 建立的
 * 記憶體 DB 列舉並快取。供 schema 健全檢查（L3）與還原/驗證的
 * 缺表/缺欄位核對（L2/N7）共用單一來源。
 */
export function expectedSchema() {
  if (expectedSchemaCache) return expectedSchemaCache;
  const mem = new DatabaseSync(':memory:');
  try {
    mem.exec(SCHEMA_SQL);
    const tables = mem.prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
    ).all().map((r) => r.name);
    const columns = {};
    const columnInfo = {};
    for (const table of tables) {
      const info = mem.prepare(`PRAGMA table_info("${table}")`).all();
      columns[table] = info.map((c) => c.name);
      columnInfo[table] = Object.fromEntries(info.map((c) => [c.name, {
        type: c.type || 'TEXT', notnull: Boolean(c.notnull),
        dflt: c.dflt_value, pk: Boolean(c.pk),
      }]));
    }
    expectedSchemaCache = { tables, columns, columnInfo };
    return expectedSchemaCache;
  } finally { mem.close(); }
}

/**
 * Schema 健全問題清單（L3）：缺表、缺欄位。版本標記與實際結構不符
 * （如 v13 結構標記為目前版本）時，查詢成本欄位才失敗太晚；開啟/
 * 遷移/還原/驗證前先在此擋下。額外表/欄位不算問題（還原時另行回報）。
 */
export function schemaSanityProblems(db) {
  const expected = expectedSchema();
  const present = new Set(db.prepare(
    "select name from sqlite_master where type = 'table'",
  ).all().map((r) => r.name));
  const problems = [];
  for (const table of expected.tables) {
    if (!present.has(table)) {
      problems.push({ table, missing_table: true, missing_columns: expected.columns[table] });
      continue;
    }
    const cols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
    const missing = expected.columns[table].filter((c) => !cols.has(c));
    if (missing.length) problems.push({ table, missing_table: false, missing_columns: missing });
  }
  return problems;
}

function assertSchemaSanity(db, current) {
  const problems = schemaSanityProblems(db);
  if (!problems.length) return;
  const detail = problems.map((p) => (p.missing_table
    ? `缺少資料表 ${p.table}`
    : `${p.table} 缺少欄位 ${p.missing_columns.join('、')}`)).join('；');
  throw new AppError(
    `資料庫結構不完整（版本標記 v${current}，但 ${detail}），可能為損壞或版本標記異常，`
    + '已拒絕開啟/還原、原資料未變更；請以備份還原，或聯絡管理者檢查。',
    'CONFLICT',
    { problems },
  );
}

/**
 * 補齊歷史遷移漏補的欄位（L3 健全檢查暴露）：v2 的 customers/suppliers
 * 只有 id/name，後續遷移未補聯絡欄位，schema.sql 的 CREATE IF NOT
 * EXISTS 也不會改既有表。允許清單欄位（聯絡資訊，補空值安全）任何
 * 版本皆補；遷移中另補可安全預設的欄位（nullable 或常數預設）。
 * 成本毫分欄位永不自動補（標記異常時補 0 會靜默歸零成本），
 * 缺失時由健全檢查拒絕開啟。
 */
const HEALABLE_COLUMNS = {
  customers: ['contact', 'phone', 'mobile', 'fax', 'address', 'tax_id', 'note',
    'is_active', 'created_at', 'updated_at'],
  suppliers: ['contact', 'phone', 'mobile', 'fax', 'address', 'tax_id', 'note',
    'is_active', 'created_at', 'updated_at'],
};

function backfillMissingColumns(db, { allowGeneric = false } = {}) {
  const expected = expectedSchema();
  const present = new Set(db.prepare(
    "select name from sqlite_master where type = 'table'",
  ).all().map((r) => r.name));
  for (const table of expected.tables) {
    if (!present.has(table)) continue;
    const cols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
    for (const col of expected.columns[table]) {
      if (cols.has(col)) continue;
      const info = expected.columnInfo[table][col];
      const healable = (HEALABLE_COLUMNS[table] ?? []).includes(col);
      const constantDefault = info.dflt != null
        && /^('([^']|'')*'|-?\d+(\.\d+)?|NULL|TRUE|FALSE)$/i.test(String(info.dflt));
      const genericSafe = allowGeneric && !info.pk && !col.endsWith('_milli')
        && (!info.notnull || constantDefault);
      if (!healable && !genericSafe) continue;
      const type = /^[A-Z ]+$/.test(info.type) ? info.type : 'TEXT';
      let ddl = `ALTER TABLE "${table}" ADD COLUMN "${col}" ${type}`;
      if (info.notnull) {
        const fallback = /INT|REAL|NUM/.test(type) ? '0' : "''";
        ddl += ` NOT NULL DEFAULT ${constantDefault ? info.dflt : fallback}`;
      } else if (constantDefault) {
        ddl += ` DEFAULT ${info.dflt}`;
      }
      db.exec(ddl);
      if (healable && col.endsWith('_at')) {
        db.prepare(`update "${table}" set "${col}" = ? where "${col}" = ''`).run(nowIso());
      }
      console.warn(`[遷移] 已補齊 ${table}.${col} 欄位（歷史遷移漏補，補預設值）。`);
    }
  }
}

// ── 雙程序遷移互斥（N4）──
// 檔案型 DB 遷移前取 <db>.migrate.lock（wx 建立）；後到者等待並重讀
// 版本：對方升級完成即直接以新版開啟，不再裸露 database is locked、
// 也不重複備份/遷移。lock 持有者已結束（pid 不存在）視為殘留並清除；
// 等待逾時給中文友善錯誤。lock 檔建立失敗（目錄唯讀等）不擋遷移，
// 改靠 busy_timeout 與友善錯誤翻譯。
const heldMigrationLocks = new Set();

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid) {
  if (!pid || pid === process.pid) return pid === process.pid;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

function withMigrationLock(mainFile, timeoutMs, fn) {
  const lockPath = `${resolve(mainFile)}.migrate.lock`;
  if (heldMigrationLocks.has(lockPath)) return fn(); // 同程序重入
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let acquired = false;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx');
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() })); }
      finally { closeSync(fd); }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        console.warn(`[遷移] 無法建立遷移鎖 ${lockPath}（${err.message}），改以 busy_timeout 等待。`);
        break;
      }
      // 殘留 lock：持有者已結束，或內容損壞且夠舊 → 清除重試。
      let stale = false;
      try {
        const info = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (info?.pid && info.pid !== process.pid && !isPidAlive(Number(info.pid))) stale = true;
      } catch {
        try { stale = Date.now() - statSync(lockPath).mtimeMs > 30_000; } catch { stale = true; }
      }
      if (stale) {
        try { unlinkSync(lockPath); } catch { /* 他人已清除，下一輪重試 */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new AppError(
          '另一個程序正在升級資料庫，等待逾時仍未完成，已中止開啟、原資料未變更；'
          + '請確認沒有重複啟動本程式，稍後再重新開啟即可（升級完成後會自動以新版開啟）。'
          + `若確定沒有其他程序運行，可刪除殘留的遷移鎖檔案後重試：${lockPath}`,
          'CONFLICT',
          { lock_file: lockPath },
        );
      }
      sleepSync(Math.min(100, Math.max(1, deadline - Date.now())));
    }
  }
  if (!acquired) return fn();
  heldMigrationLocks.add(lockPath);
  try {
    return fn();
  } finally {
    heldMigrationLocks.delete(lockPath);
    try {
      const info = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (info?.pid === process.pid) unlinkSync(lockPath);
    } catch { /* lock 已被清除或損壞，不掩蓋遷移結果 */ }
  }
}

/**
 * 套用 schema.sql。可重複呼叫（DDL 全部 IF NOT EXISTS）。
 * 資料庫版本比程式新時直接拒絕開啟，避免舊程式寫壞新資料。
 * 檔案型 DB 需要遷移時以 lock 檔互斥（N4）；回傳遷移報告
 * { from_version, to_version, migration_backup_file, v11_deletions }，
 * v11_deletions 為 100pcs 刪除摘要（無刪除為 null），供還原回報（N6）。
 *
 * @param {DatabaseSync} db
 */
export function migrate(db, { skipPreMigrationBackup = false, migrationLockTimeoutMs = 60_000 } = {}) {
  const mainFile = db.prepare('PRAGMA database_list').all()
    .find((row) => row.name === 'main')?.file || null;
  const run = () => {
    try {
      return migrateInner(db, { skipPreMigrationBackup, mainFile });
    } catch (err) {
      throw isBusyError(err) && !(err instanceof AppError) ? friendlyBusyError(err) : err;
    }
  };
  if (!mainFile) return run();
  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  if (current >= SCHEMA_VERSION) return run();
  return withMigrationLock(mainFile, migrationLockTimeoutMs, run);
}

function migrateInner(db, { skipPreMigrationBackup, mainFile }) {
  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  // 遷移交易可能較久（大庫重建/重播）：等待上限放寬，結束後恢復預設。
  if (current < SCHEMA_VERSION) {
    try { db.exec('PRAGMA busy_timeout = 30000'); } catch { /* 忽略 */ }
  }
  try {
    return migrateBody(db, { skipPreMigrationBackup, mainFile });
  } finally {
    if (current < SCHEMA_VERSION) {
      try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* 忽略 */ }
    }
  }
}

function migrateBody(db, { skipPreMigrationBackup, mainFile }) {
  const row = db.prepare('PRAGMA user_version').get();
  const current = Number(row?.user_version ?? 0);

  if (current > SCHEMA_VERSION) {
    throw new AppError(
      `資料庫結構版本（${current}）比本程式支援的版本（${SCHEMA_VERSION}）新，請更新程式後再開啟。`,
      'CONFLICT',
      { current, supported: SCHEMA_VERSION },
    );
  }

  // v1 資料庫沒有自動遷移路徑；v2→v3→v4 有連續遷移路徑。
  if (current > 0 && current < 2) {
    throw new AppError(
      `資料庫結構版本（${current}）與本程式版本（${SCHEMA_VERSION}）不相容，且無自動遷移路徑。請備份後刪除舊資料庫檔案重新建立。`,
      'CONFLICT',
      { current, supported: SCHEMA_VERSION },
    );
  }

  // L3：user_version=0 但已有資料表＝版本標記遺失/異常，不可當新建庫
  // 遷移（會跳過 v11 刪除處理等歷史步驟且無遷移前備份），拒絕開啟。
  if (current === 0) {
    const existing = db.prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'",
    ).all().map((r) => r.name);
    if (existing.length) {
      throw new AppError(
        `資料庫版本標記異常（user_version=0，但已有 ${existing.length} 張資料表：`
        + `${existing.slice(0, 8).join('、')}${existing.length > 8 ? '…' : ''}），`
        + '已拒絕開啟、原資料未變更；請以備份還原，或聯絡管理者確認實際版本後再處理。',
        'CONFLICT',
        { tables: existing },
      );
    }
  }
  if (current < 0) {
    throw new AppError(
      `資料庫版本標記異常（user_version=${current}），已拒絕開啟、原資料未變更；請以備份還原。`,
      'CONFLICT', { current },
    );
  }

  // 遷移前自動備份（僅檔案型資料庫；VACUUM 不可在交易內執行）。
  let migrationBackup = null;
  if (current > 0 && current < SCHEMA_VERSION && mainFile && !skipPreMigrationBackup) {
    migrationBackup = backupBeforeMigration(db, mainFile);
  }
  const migrationBackupFile = migrationBackup?.path ?? null;
  // v2 → v3 會重建 products 與明細表。SQLite 在 foreign_keys 啟用時
  // 不允許 DROP 被明細引用的 products，因此只在遷移交易期間關閉外鍵，
  // 並於 COMMIT 前執行 foreign_key_check 驗證所有關聯仍完整。
  // v7 前置檢查（交易外）：既有 set 資料須先補填每組數量，否則中止並列清單。
  if (current >= 3 && current < 7) assertSetUnitsReady(db);
  if (current >= 2 && current < 9) assertStatementDocNoUnique(db);

  // Sprint 7 / v11：刪除清單先於交易算出並（檔案型 DB）寫出 JSON 供核對，
  // 交易失敗時檔案維持 status=planned，不會誤報已刪除。
  const v11Plan = current >= 2 && current < 11
    ? planMigrationV11(db, {
      fromVersion: current,
      backupFile: migrationBackupFile,
      mainFile,
      // 刪除清單與遷移前備份同目錄（跟隨備份設定）；還原副本遷移
      // （skipPreMigrationBackup）不寫檔案，摘要由回傳報告帶出（N6）。
      reportDir: skipPreMigrationBackup ? null
        : (migrationBackup?.dir ?? (mainFile ? join(backupBaseDir(), 'backups') : null)),
    })
    : null;
  if (v11Plan?.report_file) writeMigrationV11Report(v11Plan);


  const rebuildingSetUnit = current === 2;
  const rebuildingV7 = current >= 2 && current < 7;
  const rebuildingV11 = current >= 2 && current < 11;
  const rebuildingV12 = current >= 2 && current < 12;
  if (rebuildingSetUnit || rebuildingV7 || rebuildingV11 || rebuildingV12) db.exec('PRAGMA foreign_keys = OFF');
  try {
    // SQLite 的 DDL 也在交易內，整份 schema 要嘛全上、要嘛全不上，
    // 避免中途失敗留下半套資料表。
    tx(db, () => {
      db.exec(SCHEMA_SQL);
      // v14 前的舊 DB 若缺某些表，schema.sql 會以 *_milli 新欄位先建空表；
      // 歷史遷移步驟（v11 重播等）預期舊 *_twd 欄位，先把這類空表欄位
      // 改回舊名，v14 再統一改名 ×1000。有實際毫分資料卻標舊版號者中止。
      if (current >= 2 && current < 14) normalizePreV14CostColumns(db);

      // v2 → v3：重建帶 CHECK 條件的表，以支援 'set' 計價單位。
      // CREATE TABLE IF NOT EXISTS 不會修改現有表，故需顯式重建。
      if (rebuildingSetUnit) {
        rebuildTablesWithSetUnit(db);
        const violations = db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) {
          throw new AppError('資料庫升級後外鍵檢查失敗，遷移已取消。', 'CONFLICT', {
            violations,
          });
        }
      }

      if (current < 4) migrateV4(db);

      if (current < 5) migrateV5(db);

      if (current < 6) migrateV6(db);

      if (current < 7) migrateV7(db);

      if (current < 8) migrateV8(db);

      if (current < 9) migrateV9(db);

      if (current < 10) migrateV10(db);

      if (rebuildingV11) migrateV11(db, v11Plan);

      if (current < 12) migrateV12(db, { fresh: current === 0 });

      if (current < 13) migrateV13(db, { fresh: current === 0 });

      if (current < 14) migrateV14(db, { fresh: current === 0 });

      if (current < 15) migrateV15(db, { fresh: current === 0 });

      if (current < 16) migrateV16(db, { fresh: current === 0 });

      // B-10：商品去重查詢索引。norm_key 唯一索引為 partial（is_active = 1），
      // 無 is_active 條件的去重查詢用不到而全表掃描（CSV 匯入逐列建檔即 O(n²)）；
      // 補一般索引。僅加索引、不改資料與 schema 版號，IF NOT EXISTS 冪等。
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_products_norm_key_lookup ON products (norm_key);
      `);

      if (rebuildingV7 || rebuildingV11 || rebuildingV12) {
        const violations = db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) {
          throw new AppError('資料庫升級後外鍵檢查失敗，遷移已取消。', 'CONFLICT', {
            violations,
          });
        }
      }

      // 先補歷史漏補欄位（安全清單/遷移中可預設者），再做健全檢查。
      backfillMissingColumns(db, { allowGeneric: current < SCHEMA_VERSION });
      // L3：遷移後（或版本已是目前版時）結構須完整，缺表/缺欄位即
      // 回滾拒絕，不帶病開啟到查詢才失敗。
      assertSchemaSanity(db, current);

      if (current < SCHEMA_VERSION) {
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
    });
  } finally {
    if (rebuildingSetUnit || rebuildingV7 || rebuildingV11 || rebuildingV12) db.exec('PRAGMA foreign_keys = ON');
  }
  // 啟動對帳（part3 M4）：sqlite_sequence 不得低於既有 id 與孤兒多型指向
  // （已刪單據的付款/附件/退貨原單/對帳對象），否則新單據重用 id 會靜默串帳。
  // 還原舊版程式產生的備份、或 sequence 曾遺失的 DB，開啟時在此自動抬升。
  ensureSequenceFloors(db);
  if (v11Plan) {
    v11Plan.status = 'completed';
    v11Plan.completed_at = nowIso();
    try {
      db.prepare(
        `insert into settings (key, value) values ('migration_v11_deletion_list', ?)
         on conflict(key) do update set value = excluded.value`,
      ).run(JSON.stringify(v11Plan));
    } catch { /* settings 表異常不掩蓋遷移成功；檔案清單仍在 */ }
    if (v11Plan.report_file) writeMigrationV11Report(v11Plan);
    const d = v11Plan.deleted;
    console.warn(
      `[遷移 v11] 100pcs 單據刪除清單：進貨 ${d.purchases.length} 張、銷貨 ${d.sales.length} 張、`
      + `退貨 ${d.returns.length} 張；清單位置：${v11Plan.report_file ?? 'settings.migration_v11_deletion_list（API GET /api/migrations/v11/deletions）'}`,
    );
    for (const doc of [...d.purchases, ...d.sales, ...d.returns]) {
      console.warn(`[遷移 v11] 已刪除 ${doc.doc_no}（${doc.date}，金額 ${doc.total_twd} 分，原因：${doc.reason}）`);
    }
  }
  return {
    from_version: current,
    to_version: SCHEMA_VERSION,
    migration_backup_file: migrationBackupFile,
    v11_deletions: v11Plan ? summarizeV11Deletions(v11Plan) : null,
  };
}

/** v11 刪除摘要（N6）：張數、金額合計（分）、付款筆數與單號清單。 */
function summarizeV11Deletions(plan) {
  const d = plan.deleted;
  const total = (rows) => rows.reduce((sum, r) => sum + Number(r.total_twd || 0), 0);
  const summary = {
    purchases_count: d.purchases.length,
    sales_count: d.sales.length,
    returns_count: d.returns.length,
    payments_count: d.payments_count,
    purchases_total_twd: total(d.purchases),
    sales_total_twd: total(d.sales),
    returns_total_twd: total(d.returns),
    doc_nos: [...d.purchases, ...d.sales, ...d.returns].map((r) => r.doc_no),
    report_file: plan.report_file ?? null,
  };
  summary.total_count = summary.purchases_count + summary.sales_count + summary.returns_count;
  return summary.total_count > 0 || summary.payments_count > 0 ? summary : null;
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

/**
 * 將各 AUTOINCREMENT 表的 sqlite_sequence 抬升至安全下限（只升不降）：
 * max(既有最大 id, 孤兒多型指向的最大 id)。多型指向無外鍵，單據/對象刪除後
 * 付款（payments.doc_id）、附件（attachments.doc_id）、退貨原單與對象
 * （returns.original_doc_id/party_id）、對帳單對象（statements.party_id）、
 * 沖抵付款（returns.offset_payment_id）、結清來源（payments.statement_id）
 * 與稽核紀錄（audit_log.record_id）仍指向舊 id；sequence 若低於這些值，
 * 新紀錄重用 id 即靜默繼承孤兒付款/附件（part3 M4）。
 * 於 migrate（啟動）與還原交易內呼叫；回傳實際抬升的表名清單。
 */
export function ensureSequenceFloors(db) {
  const hasSequence = db.prepare(
    "select name from sqlite_master where type = 'table' and name = 'sqlite_sequence'",
  ).get();
  if (!hasSequence) return [];
  const tables = db.prepare(
    "select name from sqlite_master where type = 'table' and sql like '%AUTOINCREMENT%'",
  ).all().map((row) => row.name);
  const present = new Set(db.prepare(
    "select name from sqlite_master where type = 'table'",
  ).all().map((row) => row.name));
  const floors = new Map();
  const raise = (table, value) => {
    const n = Number(value ?? 0);
    if (Number.isFinite(n) && n > (floors.get(table) ?? 0)) floors.set(table, n);
  };
  for (const table of tables) {
    if (hasColumn(db, table, 'id')) {
      raise(table, db.prepare(`select max(id) as m from "${table}"`).get()?.m);
    }
  }
  // [來源表, 指向欄位, 類型欄位, 類型值 -> 目標表]
  const polymorphic = [
    ['payments', 'doc_id', 'doc_type', { purchase: 'purchases', sale: 'sales' }],
    ['attachments', 'doc_id', 'doc_type', { purchase: 'purchases', sale: 'sales', return: 'returns' }],
    ['returns', 'original_doc_id', 'type', { sales_return: 'sales', purchase_return: 'purchases' }],
    ['returns', 'party_id', 'type', { sales_return: 'customers', purchase_return: 'suppliers' }],
    ['statements', 'party_id', 'type', { customer: 'customers', supplier: 'suppliers' }],
  ];
  for (const [source, column, typeColumn, targets] of polymorphic) {
    if (!present.has(source) || !hasColumn(db, source, column) || !hasColumn(db, source, typeColumn)) continue;
    for (const [typeValue, target] of Object.entries(targets)) {
      if (!present.has(target)) continue;
      raise(target, db.prepare(
        `select max("${column}") as m from "${source}" where "${typeColumn}" = ?`,
      ).get(typeValue)?.m);
    }
  }
  const directRefs = [
    ['returns', 'offset_payment_id', 'payments'],
    ['payments', 'statement_id', 'statements'],
  ];
  for (const [source, column, target] of directRefs) {
    if (!present.has(source) || !present.has(target) || !hasColumn(db, source, column)) continue;
    raise(target, db.prepare(`select max("${column}") as m from "${source}"`).get()?.m);
  }
  if (present.has('audit_log') && hasColumn(db, 'audit_log', 'record_id')
    && hasColumn(db, 'audit_log', 'table_name')) {
    for (const row of db.prepare(
      'select table_name, max(record_id) as m from audit_log group by table_name',
    ).all()) {
      if (tables.includes(row.table_name)) raise(row.table_name, row.m);
    }
  }
  const current = new Map(db.prepare('select name, seq from sqlite_sequence').all()
    .map((row) => [row.name, Number(row.seq)]));
  const raised = [];
  for (const table of tables) {
    const floor = floors.get(table) ?? 0;
    if (floor <= (current.get(table) ?? 0)) continue;
    const updated = db.prepare('update sqlite_sequence set seq = ? where name = ?').run(floor, table);
    if (!updated.changes) {
      db.prepare('insert into sqlite_sequence (name, seq) values (?, ?)').run(table, floor);
    }
    raised.push(table);
  }
  return raised;
}

/** v4: immutable statement snapshots, CSV source idempotency, and stock adjustments. */
function migrateV4(db) {
  if (!hasColumn(db, 'purchases', 'source_doc_no')) {
    db.exec('ALTER TABLE purchases ADD COLUMN source_doc_no TEXT');
  }
  if (!hasColumn(db, 'sales', 'source_doc_no')) {
    db.exec('ALTER TABLE sales ADD COLUMN source_doc_no TEXT');
  }
  if (!hasColumn(db, 'statements', 'snapshot_json')) {
    db.exec('ALTER TABLE statements ADD COLUMN snapshot_json TEXT');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS inventory_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_no TEXT NOT NULL UNIQUE,
      product_id INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
      date TEXT NOT NULL,
      qty_delta REAL NOT NULL CHECK (qty_delta != 0),
      unit_cost_twd INTEGER CHECK (unit_cost_twd >= 0),
      reason TEXT NOT NULL CHECK (reason IN ('opening', 'count', 'correction', 'damage', 'loss', 'other')),
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      CHECK ((qty_delta > 0 AND unit_cost_twd IS NOT NULL) OR (qty_delta < 0 AND unit_cost_twd IS NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_inventory_adjustments_product_date
      ON inventory_adjustments (product_id, date, created_at, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_source_doc_no
      ON purchases (source_doc_no) WHERE source_doc_no IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_source_doc_no
      ON sales (source_doc_no) WHERE source_doc_no IS NOT NULL;
  `);
}

/**
 * 遷移前備份檔案型資料庫；備份本身失敗（目錄不可寫等）時丟錯、遷移不執行。
 * 但單一附件遺失/損壞不可擋住遷移（part3 M3）：降級備份明示缺檔後照常遷移，
 * DB 本體（金額帳）仍有回復點。
 */
function readBackupSettingsForMigration(db) {
  try {
    return Object.fromEntries(
      db.prepare('select key, value from settings').all().map((r) => [r.key, r.value]),
    );
  } catch { return {}; } // 舊版 DB 無 settings 表時用預設
}

function resolveMigrationBackupDir(setting) {
  if (!setting) return '';
  return isAbsolute(setting) ? setting : join(backupBaseDir(), setting);
}

function sameDir(a, b) {
  const norm = (x) => (process.platform === 'win32' ? resolve(x).toLowerCase() : resolve(x));
  return norm(a) === norm(b);
}

/**
 * 遷移前備份（N3）：讀 settings 的 backup_dir/backup_secondary_dir/
 * backup_keep（相對路徑以 backupBaseDir 為基準，與手動/自動備份一致），
 * 附件目錄跟隨 DB 檔案位置（整包搬移 data/ 仍找得到附件）。
 * 回復點獨立前綴與保留池（N2/L3）：失敗重試累積有界、手動 prune 不刪。
 * 設定目錄寫入失敗時退回預設 backups/ 並警示；兩處皆失敗才中止遷移
 * （無回復點不升級）。異地副本失敗僅警示，不擋遷移（主備份已存在）。
 * 回傳 { path, dir, secondary_path, keep }。
 */
function backupBeforeMigration(db, mainFile) {
  const settings = readBackupSettingsForMigration(db);
  const keep = clampBackupKeep(settings.backup_keep);
  const primaryDir = resolveMigrationBackupDir(settings.backup_dir || 'backups');
  const secondaryDir = resolveMigrationBackupDir(settings.backup_secondary_dir || '');
  const attachmentsDir = attachmentsDirForDbFile(mainFile);
  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  const create = (dir) => createBackupBundleWithReport(db, dir, {
    prefix: MIGRATION_BACKUP_PREFIX, attachmentsDir, schemaVersion: current,
  });
  let dir = primaryDir;
  let report;
  try {
    report = create(dir);
  } catch (err) {
    const fallbackDir = join(backupBaseDir(), 'backups');
    if (sameDir(fallbackDir, primaryDir)) {
      throw new AppError(
        `遷移前備份失敗，已中止升級、原資料未變更：${err.message}`
        + '請檢查備份目錄是否可寫、磁碟空間是否足夠後再重新開啟。',
        'CONFLICT', { backup_dir: primaryDir },
      );
    }
    console.warn(`[遷移] 警示：遷移前備份寫入設定目錄 ${primaryDir} 失敗（${err.message}），改寫入預設目錄 ${fallbackDir}。`);
    try {
      dir = fallbackDir;
      report = create(dir);
    } catch (fallbackErr) {
      throw new AppError(
        `遷移前備份失敗（設定目錄與預設目錄皆無法寫入），已中止升級、原資料未變更：${fallbackErr.message}`
        + '請檢查備份目錄是否可寫、磁碟空間是否足夠後再重新開啟。',
        'CONFLICT', { backup_dir: primaryDir },
      );
    }
  }
  console.warn(`[遷移] 結構升級前已自動備份至 ${report.path}`);
  if (report.warning) console.warn(`[遷移] 警示：${report.warning}（遷移照常進行）`);
  if (report.file_bytes > MAX_ZIP_TOTAL_BYTES) {
    console.warn('[遷移] 警示：遷移前備份超過還原上傳上限 2 GiB，無法經介面上傳還原（遷移照常進行）');
  }
  pruneBackups(dir, keep, {
    prefix: MIGRATION_BACKUP_PREFIX, excludeAuto: false, excludePaths: [report.path],
  });
  let secondaryPath = null;
  if (secondaryDir && !sameDir(secondaryDir, dir)) {
    try {
      mkdirSync(secondaryDir, { recursive: true });
      secondaryPath = join(secondaryDir, basename(report.path));
      copyFileSync(report.path, secondaryPath);
      fsyncFile(secondaryPath);
      fsyncDir(secondaryDir);
      if (!verifyBackupBundleFile(secondaryPath)) throw new Error('異地遷移前備份驗證失敗');
      pruneBackups(secondaryDir, keep, {
        prefix: MIGRATION_BACKUP_PREFIX, excludeAuto: false, excludePaths: [secondaryPath],
      });
      console.warn(`[遷移] 遷移前備份異地副本：${secondaryPath}`);
    } catch (err) {
      if (secondaryPath) rmSync(secondaryPath, { force: true });
      secondaryPath = null;
      console.warn(`[遷移] 警示：遷移前備份異地副本失敗（${err.message}），主備份已存在，遷移照常進行。`);
    }
  } else if (secondaryDir) {
    console.warn('[遷移] 警示：次要（異地）目錄與主備份目錄相同，已略過異地副本；請改設不同目錄。');
  }
  return { path: report.path, dir, secondary_path: secondaryPath, keep };
}

/**
 * v12 → v13（Sprint 11：F5 單據附件）。交易內執行、失敗整體回滾；
 * 檔案型 DB 遷移前已由 backupBeforeMigration 備份（zip 包）。
 * 內容僅新增 attachments 表與索引（schema.sql 已含，IF NOT EXISTS 冪等），
 * 不改任何既有資料；成本毫分遷移順延 v14（Sprint 12）。
 */
function migrateV13(db, { fresh = false } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS attachments (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_type      TEXT    NOT NULL CHECK (doc_type IN ('purchase', 'sale', 'return')),
      doc_id        INTEGER NOT NULL,
      original_name TEXT    NOT NULL,
      stored_name   TEXT    NOT NULL UNIQUE,
      mime          TEXT    NOT NULL CHECK (mime IN ('application/pdf', 'image/jpeg', 'image/png')),
      size_bytes    INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
      sha256        TEXT    NOT NULL,
      uploaded_by   INTEGER REFERENCES users (id) ON DELETE SET NULL,
      uploaded_by_name TEXT,
      created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_attachments_doc ON attachments (doc_type, doc_id, id);
  `);
  if (!fresh) writeAudit(db, {
    action: 'migrate',
    table: 'settings',
    after: { schema_to: 13 },
    note: 'schema v12→v13（Sprint 11）：新增單據附件表（實體檔存 data/attachments，備份改 DB+附件 zip 包）',
  });
}

/**
 * v13 → v14（Sprint 12：M4 成本毫分精度）。交易內執行、失敗整體回滾；
 * 檔案型 DB 遷移前已由 backupBeforeMigration 備份（DB+附件 zip 包）。
 *
 * 單位成本欄位由整數「分」改整數「毫分」（1 毫分 = 0.001 分）：
 * 欄位改名 *_twd → *_milli（避免同名不同單位被誤讀）並 ×1000 精確轉換，
 * 無資訊損失；金額帳（cost_twd 等彙總分）不變，庫存量不變，
 * 故遷移前後逐商品存貨總額（庫存 × 平均成本 half-up 至分）完全一致。
 * 稽核/對帳快照 JSON 為歷史紀錄，保留原單位不回寫。
 * 新建 DB 由 schema.sql 直接建 *_milli 欄位，本函式逐欄偵測、無舊欄位即跳過
 * （含 v11 前舊 DB 由 schema.sql 先建空的組成快照表之情形）。
 */
const MILLI_COST_COLUMNS = [
  ['products', 'avg_cost_twd', 'avg_cost_milli'],
  ['purchase_items', 'landed_unit_cost_twd', 'landed_unit_cost_milli'],
  ['return_items', 'unit_cost_twd', 'unit_cost_milli'],
  ['sale_item_components', 'unit_cost_twd', 'unit_cost_milli'],
  ['return_item_components', 'unit_cost_twd', 'unit_cost_milli'],
  ['inventory_adjustments', 'unit_cost_twd', 'unit_cost_milli'],
];

/**
 * 舊版 DB（v2–v13）遷移前正規化：schema.sql 可能已為缺失的表建立
 * *_milli 欄位（空表或全 0/NULL），改回 *_twd 供歷史遷移步驟使用；
 * 若已有非零毫分資料但 user_version < 14，單位無法判定，中止遷移。
 */
function normalizePreV14CostColumns(db) {
  for (const [table, oldColumn, newColumn] of MILLI_COST_COLUMNS) {
    if (!hasColumn(db, table, newColumn) || hasColumn(db, table, oldColumn)) continue;
    const nonzero = Number(db.prepare(
      `select count(*) as c from ${table} where ${newColumn} is not null and ${newColumn} != 0`,
    ).get().c);
    if (nonzero > 0) {
      throw new AppError(
        `資料庫升級中止：${table}.${newColumn} 已有毫分資料但結構版本仍為舊版，無法判定單位，請人工確認後再升級。`,
        'CONFLICT', { table, column: newColumn },
      );
    }
    db.exec(`ALTER TABLE ${table} RENAME COLUMN ${newColumn} TO ${oldColumn}`);
  }
}

function migrateV14(db, { fresh = false } = {}) {
  const converted = {};
  for (const [table, oldColumn, newColumn] of MILLI_COST_COLUMNS) {
    if (!hasColumn(db, table, oldColumn)) continue;
    if (hasColumn(db, table, newColumn)) {
      throw new AppError(
        `資料庫升級中止：${table} 同時存在 ${oldColumn} 與 ${newColumn}，無法判定單位，請人工確認後再升級。`,
        'CONFLICT', { table, oldColumn, newColumn },
      );
    }
    // ×1000 後須仍在 JS 安全整數內，否則寧可中止也不靜默溢位。
    const maxAbs = Number(db.prepare(
      `select coalesce(max(abs(${oldColumn})), 0) as m from ${table}`,
    ).get().m);
    if (maxAbs > Math.floor(Number.MAX_SAFE_INTEGER / 1000)) {
      throw new AppError(
        `資料庫升級中止：${table}.${oldColumn} 有超出可精確轉換範圍的值（${maxAbs} 分），請人工確認。`,
        'CONFLICT', { table, column: oldColumn, max_abs: maxAbs },
      );
    }
    // RENAME COLUMN 會同步更新 CHECK 等引用（SQLite ≥ 3.25）。
    db.exec(`ALTER TABLE ${table} RENAME COLUMN ${oldColumn} TO ${newColumn}`);
    const result = db.exec(
      `UPDATE ${table} SET ${newColumn} = ${newColumn} * 1000 WHERE ${newColumn} IS NOT NULL`,
    );
    converted[`${table}.${newColumn}`] = Number(db.prepare(
      `select count(*) as c from ${table} where ${newColumn} is not null`,
    ).get().c);
    void result;
  }
  if (!fresh && Object.keys(converted).length > 0) writeAudit(db, {
    action: 'migrate',
    table: 'settings',
    after: { schema_to: 14, milli_cost_columns: converted },
    note: 'schema v13→v14（Sprint 12）：單位成本改毫分整數（欄位 *_twd 改名 *_milli 並 ×1000 精確轉換）；金額帳與庫存量不變',
  });
}

/**
 * v14 → v15（Batch1 B組）：payments 新增 statement_id 來源欄位。
 * 交易內執行、失敗整體回滾；檔案型 DB 遷移前已由 backupBeforeMigration
 * 備份（DB+附件 zip 包）。對帳單作廢/刪除改以此欄位精確移除系統自動
 * 結清付款，不再以備註文字比對（手動付款備註恰同文曾被誤刪）。
 * 既有資料回填僅限可判定為系統建立者：method='對帳單結清'、備註為
 * 「對帳單結清 <doc_no>」、該對帳單狀態 paid，且單據屬該對象與期間；
 * 手動付款（方式為現金/匯款等）即使備註同文也不回填。
 */
function migrateV15(db, { fresh = false } = {}) {
  if (!hasColumn(db, 'payments', 'statement_id')) {
    db.exec('ALTER TABLE payments ADD COLUMN statement_id INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_payments_statement ON payments (statement_id)');
  const result = db.prepare(`
    update payments
       set statement_id = (
         select s.id from statements s
          where s.doc_no = substr(payments.note, length('對帳單結清 ') + 1)
            and s.status = 'paid'
            and (
              (s.type = 'customer' and payments.doc_type = 'sale' and exists (
                select 1 from sales d
                 where d.id = payments.doc_id and d.customer_id = s.party_id
                   and d.date >= s.period_start and d.date <= s.period_end))
              or
              (s.type = 'supplier' and payments.doc_type = 'purchase' and exists (
                select 1 from purchases d
                 where d.id = payments.doc_id and d.supplier_id = s.party_id
                   and d.date >= s.period_start and d.date <= s.period_end))
            )
       )
     where statement_id is null
       and method = '對帳單結清'
       and note like '對帳單結清 %'
  `).run();
  const backfilled = Number(result.changes ?? 0);
  if (!fresh) writeAudit(db, {
    action: 'migrate',
    table: 'settings',
    after: { schema_to: 15, statement_payments_backfilled: backfilled },
    note: `schema v14→v15（Batch1 B組）：payments 新增 statement_id 來源欄位，回填系統對帳單結清付款 ${backfilled} 筆；手動付款不回填，金額與餘額不變`,
  });
}

/**
 * v15 → v16（Batch2 B組 N-1）：payments 新增跳票欄位
 * （check_bounced／check_bounced_at／check_bounce_note）。
 * 交易內執行、失敗整體回滾；檔案型 DB 遷移前已由 backupBeforeMigration
 * 備份（DB+附件 zip 包）。既有資料一律 check_bounced=0，已兌現標記與
 * 金額、餘額不變；跳票後付款失效（不計入已收）由 repo 層處理，紀錄留痕。
 */
function migrateV16(db, { fresh = false } = {}) {
  if (!hasColumn(db, 'payments', 'check_bounced')) {
    db.exec('ALTER TABLE payments ADD COLUMN check_bounced INTEGER NOT NULL DEFAULT 0 CHECK (check_bounced IN (0, 1))');
  }
  if (!hasColumn(db, 'payments', 'check_bounced_at')) {
    db.exec('ALTER TABLE payments ADD COLUMN check_bounced_at TEXT');
  }
  if (!hasColumn(db, 'payments', 'check_bounce_note')) {
    db.exec('ALTER TABLE payments ADD COLUMN check_bounce_note TEXT');
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_payments_check_state
             ON payments (method, check_cleared, check_bounced)`);
  if (!fresh) writeAudit(db, {
    action: 'migrate',
    table: 'settings',
    after: { schema_to: 16 },
    note: 'schema v15→v16（Batch2 B組）：payments 新增跳票欄位（check_bounced/check_bounced_at/check_bounce_note），既有已兌現與金額餘額不變',
  });
}

/**
 * v5（D7）：products 新增 sku / barcode / norm_key。
 * 順序：加欄位 → 補值（SKU 自動產生、norm_key 回填）→ 建約束。
 * 既有重複主檔不得自動合併：norm_key 唯一索引延後建立，並以設定
 * `duplicate_products_pending` 留下待合併群組，等人工確認後由合併流程建索引。
 */
function migrateV5(db) {
  if (!hasColumn(db, 'products', 'sku')) {
    db.exec('ALTER TABLE products ADD COLUMN sku TEXT');
  }
  if (!hasColumn(db, 'products', 'barcode')) {
    db.exec('ALTER TABLE products ADD COLUMN barcode TEXT');
  }
  if (!hasColumn(db, 'products', 'norm_key')) {
    db.exec('ALTER TABLE products ADD COLUMN norm_key TEXT');
  }

  const rows = db.prepare('select id, name, spec, material, sku from products order by id').all();
  const taken = new Set(rows.map((r) => r.sku).filter(Boolean));
  let seq = 1;
  for (const row of rows) {
    let sku = row.sku;
    if (!sku) {
      do {
        sku = `SKU-${String(seq).padStart(6, '0')}`;
        seq++;
      } while (taken.has(sku));
      taken.add(sku);
    }
    db.prepare('update products set sku = ?, norm_key = ? where id = ?').run(
      sku,
      normalizeProductKey(row.name, row.spec, row.material),
      row.id,
    );
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_products_sku ON products (sku) WHERE sku IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_products_barcode ON products (barcode) WHERE barcode IS NOT NULL;
  `);

  const duplicates = db.prepare(`
    select norm_key, count(*) as c from products
     where norm_key is not null and is_active = 1 group by norm_key having c > 1
  `).all();
  if (duplicates.length === 0) {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_norm_key ON products (norm_key) WHERE norm_key IS NOT NULL AND is_active = 1;');
    db.prepare("delete from settings where key = 'duplicate_products_pending'").run();
  } else {
    db.prepare(`
      insert into settings (key, value) values ('duplicate_products_pending', ?)
      on conflict(key) do update set value = excluded.value
    `).run(JSON.stringify(duplicates.map((d) => d.norm_key)));
    console.warn(
      `[遷移] 發現 ${duplicates.length} 組重複商品主檔，norm_key 唯一索引暫緩建立，`
      + '請以商品合併流程人工確認後處理（設定 duplicate_products_pending）。',
    );
  }
}

/**
 * v6（D1）：新增 users / sessions 表；audit_log 新增 user_id 欄位。
 * 全部 IF NOT EXISTS / 欄位存在檢查，冪等可重跑。既有 audit_log 紀錄
 * 的 user_id 留 NULL；新寫入由 writeAudit 帶入目前使用者。
 */
function migrateV6(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      username             TEXT    NOT NULL UNIQUE,
      password_hash        TEXT    NOT NULL,
      salt                 TEXT    NOT NULL,
      role                 TEXT    NOT NULL DEFAULT 'operator'
                                   CHECK (role IN ('admin', 'operator', 'reader')),
      is_active            INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      password_must_change INTEGER NOT NULL DEFAULT 0 CHECK (password_must_change IN (0, 1)),
      failed_attempts      INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
      locked_until         TEXT,
      created_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      token_hash   TEXT    NOT NULL UNIQUE,
      created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      last_seen_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      expires_at   TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id);
  `);
  if (!hasColumn(db, 'audit_log', 'user_id')) {
    db.exec('ALTER TABLE audit_log ADD COLUMN user_id INTEGER');
  }
}

/**
 * v7 前置檢查（Sprint 3 / D3）：舊資料若有 price_unit='set' 的商品或明細，
 * 每組內含數量無從推定。先補上 units_per_set 欄位（交易外，保留欄位供人工補填），
 * 若仍有 set 列未填有效正整數，中止遷移並列出清單；補填後重跑即可。
 * 明細快照可由商品主檔 units_per_set 推定，不必逐列填。
 */
function assertSetUnitsReady(db) {
  const tables = ['products', 'purchase_items', 'sale_items'];
  const existing = new Set(
    db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => r.name),
  );
  if (!tables.every((name) => existing.has(name))) return;
  // L3：補欄位以單一交易原子完成且明示——中止時僅新增空欄位供人工
  // 補填（遷移前備份已建立），既有資料不變、冪等可重跑，不靜默改 DB。
  const addedColumns = tables.filter((table) => !hasColumn(db, table, 'units_per_set'));
  if (addedColumns.length) {
    tx(db, () => {
      for (const table of addedColumns) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN units_per_set INTEGER`);
      }
    });
  }
  const problems = [];
  for (const row of db.prepare(
    "select id, name from products where price_unit = 'set' and (units_per_set is null or units_per_set <= 0) order by id",
  ).all()) {
    problems.push(`商品 #${row.id}「${row.name}」`);
  }
  for (const [table, label] of [['purchase_items', '進貨明細'], ['sale_items', '銷貨明細']]) {
    for (const row of db.prepare(
      `select i.id, p.name from ${table} i join products p on p.id = i.product_id
        where i.price_unit = 'set'
          and coalesce(i.units_per_set, p.units_per_set) is null
        order by i.id`,
    ).all()) {
      problems.push(`${label} #${row.id}（商品「${row.name}」）`);
    }
  }
  if (problems.length > 0) {
    throw new AppError(
      '資料庫升級中止：以下 set 資料未定義每組內含數量，請先補填 units_per_set（正整數）或刪除該資料後重跑：'
      + problems.join('、')
      + (addedColumns.length
        ? `（已先新增 ${addedColumns.join('、')} 的 units_per_set 空欄位供補填，既有資料未變更，遷移前備份已建立）`
        : ''),
      'CONFLICT',
      { set_rows_missing_units: problems, added_columns: addedColumns },
    );
  }
}

/** 整數分 → 元的十進位字串（例：12345 → "123.45"）。 */
function centsToDecimalText(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * v7（Sprint 3）：D3 set 換算欄位＋進貨全台幣化（含 D4 import_mode）。
 * 重建 products / purchases / purchase_items / sale_items；
 * 舊進貨金額以 halfUp(舊 CNY 分 × exchange_rate) 逐欄換算為台幣分，
 * landed_unit_cost_twd、庫存、平均成本原已是台幣，不變；
 * import_mode 推定 tax_in_cost=1 → local、其餘 overseas；
 * 原幣別備註填 CNY / 舊 total_cny（元）/ 舊匯率。刪除 default_exchange_rate 設定。
 * 新建資料庫（schema.sql 已是 v7）無 exchange_rate 欄，直接略過。
 */
function migrateV7(db) {
  db.prepare("delete from settings where key = 'default_exchange_rate'").run();
  if (!hasColumn(db, 'purchases', 'exchange_rate')) return;

  const hasUnits = (table) => hasColumn(db, table, 'units_per_set');
  const productUnits = hasUnits('products') ? 'units_per_set' : 'NULL';
  const purchaseItemUnits = hasUnits('purchase_items')
    ? 'coalesce(pi.units_per_set, pr.units_per_set)' : 'NULL';
  const saleItemUnits = hasUnits('sale_items')
    ? 'coalesce(si.units_per_set, pr.units_per_set)' : 'NULL';
  const hasSku = hasColumn(db, 'products', 'sku');

  db.exec(`
    CREATE TABLE products_new (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT    NOT NULL,
      spec         TEXT,
      material     TEXT,
      price_unit   TEXT    NOT NULL DEFAULT 'pcs'
                           CHECK (price_unit IN ('pcs', 'set', '100pcs')),
      units_per_set INTEGER CHECK (units_per_set IS NULL OR units_per_set > 0),
      safety_stock REAL    NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
      stock_qty    REAL    NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
      avg_cost_twd INTEGER NOT NULL DEFAULT 0 CHECK (avg_cost_twd >= 0),
      note         TEXT,
      is_active    INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      sku          TEXT,
      barcode      TEXT,
      norm_key     TEXT,
      created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    INSERT INTO products_new (id, name, spec, material, price_unit, units_per_set, safety_stock, stock_qty, avg_cost_twd, note, is_active, sku, barcode, norm_key, created_at, updated_at)
      SELECT id, name, spec, material, price_unit, ${productUnits}, safety_stock, stock_qty, avg_cost_twd, note, is_active,
             ${hasSku ? 'sku, barcode, norm_key' : 'NULL, NULL, NULL'}, created_at, updated_at FROM products;

    CREATE TABLE purchases_new (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_no           TEXT    NOT NULL UNIQUE,
      source_doc_no    TEXT,
      supplier_id      INTEGER NOT NULL REFERENCES suppliers (id) ON DELETE RESTRICT,
      date             TEXT    NOT NULL,
      import_mode      TEXT    NOT NULL DEFAULT 'overseas'
                           CHECK (import_mode IN ('overseas', 'local')),
      tax_rate         REAL    NOT NULL DEFAULT 0 CHECK (tax_rate >= 0),
      tax_in_cost      INTEGER NOT NULL DEFAULT 0 CHECK (tax_in_cost IN (0, 1)),
      subtotal_twd     INTEGER NOT NULL DEFAULT 0,
      tax_twd          INTEGER NOT NULL DEFAULT 0,
      total_twd        INTEGER NOT NULL DEFAULT 0,
      customs_duty_twd INTEGER NOT NULL DEFAULT 0,
      freight_twd      INTEGER NOT NULL DEFAULT 0,
      total_cost_twd   INTEGER NOT NULL DEFAULT 0,
      source_currency      TEXT,
      source_amount        TEXT,
      source_exchange_rate TEXT,
      paid             INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
      paid_at          TEXT,
      note             TEXT,
      created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE purchase_items_new (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id          INTEGER NOT NULL REFERENCES purchases (id) ON DELETE CASCADE,
      product_id           INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
      qty                  REAL    NOT NULL CHECK (qty > 0),
      price_unit           TEXT    NOT NULL DEFAULT 'pcs'
                                   CHECK (price_unit IN ('pcs', 'set', '100pcs')),
      units_per_set        INTEGER CHECK (units_per_set IS NULL OR units_per_set > 0),
      unit_price_twd       INTEGER NOT NULL,
      amount_twd           INTEGER NOT NULL,
      landed_unit_cost_twd INTEGER NOT NULL,
      note                 TEXT
    );

    CREATE TABLE sale_items_new (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id        INTEGER NOT NULL REFERENCES sales (id) ON DELETE CASCADE,
      product_id     INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
      qty            REAL    NOT NULL CHECK (qty > 0),
      price_unit     TEXT    NOT NULL DEFAULT 'pcs'
                             CHECK (price_unit IN ('pcs', 'set', '100pcs')),
      units_per_set  INTEGER CHECK (units_per_set IS NULL OR units_per_set > 0),
      unit_price_twd INTEGER NOT NULL,
      amount_twd     INTEGER NOT NULL,
      cost_twd       INTEGER NOT NULL DEFAULT 0,
      note           TEXT
    );
  `);

  // 進貨單頭：逐欄 halfUp 換算（JS 精確十進位，不用 SQL 浮點）。
  const insertPurchase = db.prepare(`
    INSERT INTO purchases_new (id, doc_no, source_doc_no, supplier_id, date, import_mode, tax_rate, tax_in_cost,
      subtotal_twd, tax_twd, total_twd, customs_duty_twd, freight_twd, total_cost_twd,
      source_currency, source_amount, source_exchange_rate, paid, paid_at, note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const rateByPurchase = new Map();
  for (const row of db.prepare('select * from purchases order by id').all()) {
    const rate = Number(row.exchange_rate);
    rateByPurchase.set(row.id, rate);
    insertPurchase.run(
      row.id, row.doc_no, row.source_doc_no ?? null, row.supplier_id, row.date,
      Number(row.tax_in_cost) === 1 ? 'local' : 'overseas',
      row.tax_rate, row.tax_in_cost,
      mulHalfUp(Number(row.subtotal_cny), rate),
      mulHalfUp(Number(row.tax_cny), rate),
      mulHalfUp(Number(row.total_cny), rate),
      row.customs_duty_twd, row.freight_twd, row.total_cost_twd,
      'CNY', centsToDecimalText(Number(row.total_cny)), String(row.exchange_rate),
      row.paid, row.paid_at ?? null, row.note ?? null, row.created_at, row.updated_at,
    );
  }

  const insertPurchaseItem = db.prepare(`
    INSERT INTO purchase_items_new (id, purchase_id, product_id, qty, price_unit, units_per_set, unit_price_twd, amount_twd, landed_unit_cost_twd, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of db.prepare(
    `select pi.*, ${purchaseItemUnits} as snapshot_units
       from purchase_items pi join products pr on pr.id = pi.product_id order by pi.id`,
  ).all()) {
    const rate = rateByPurchase.get(row.purchase_id) ?? 1;
    insertPurchaseItem.run(
      row.id, row.purchase_id, row.product_id, row.qty, row.price_unit,
      row.price_unit === 'set' ? row.snapshot_units : null,
      mulHalfUp(Number(row.unit_price_cny), rate),
      mulHalfUp(Number(row.amount_cny), rate),
      row.landed_unit_cost_twd, row.note ?? null,
    );
  }

  db.exec(`
    INSERT INTO sale_items_new (id, sale_id, product_id, qty, price_unit, units_per_set, unit_price_twd, amount_twd, cost_twd, note)
      SELECT si.id, si.sale_id, si.product_id, si.qty, si.price_unit,
             CASE WHEN si.price_unit = 'set' THEN ${saleItemUnits} ELSE NULL END,
             si.unit_price_twd, si.amount_twd, si.cost_twd, si.note
        FROM sale_items si JOIN products pr ON pr.id = si.product_id;
    DROP TABLE purchase_items;
    DROP TABLE sale_items;
    DROP TABLE purchases;
    DROP TABLE products;
    ALTER TABLE products_new RENAME TO products;
    ALTER TABLE purchases_new RENAME TO purchases;
    ALTER TABLE purchase_items_new RENAME TO purchase_items;
    ALTER TABLE sale_items_new RENAME TO sale_items;
    CREATE INDEX IF NOT EXISTS idx_purchases_date ON purchases (date);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_source_doc_no
      ON purchases (source_doc_no) WHERE source_doc_no IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_products_sku ON products (sku) WHERE sku IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_products_barcode ON products (barcode) WHERE barcode IS NOT NULL;
  `);
  const duplicates = db.prepare(`
    select norm_key, count(*) as c from products
     where norm_key is not null and is_active = 1 group by norm_key having c > 1
  `).all();
  if (duplicates.length === 0) {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_norm_key ON products (norm_key) WHERE norm_key IS NOT NULL AND is_active = 1;');
  }
}

/** v7 → v8：D6 關鍵索引＋D8 冪等鍵表（無資料轉換）。 */
function migrateV8(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_purchase_items_product_id ON purchase_items (product_id);
    CREATE INDEX IF NOT EXISTS idx_sale_items_product_id ON sale_items (product_id);
    CREATE INDEX IF NOT EXISTS idx_purchases_supplier_date ON purchases (supplier_id, date);
    CREATE INDEX IF NOT EXISTS idx_sales_customer_date ON sales (customer_id, date);
    CREATE INDEX IF NOT EXISTS idx_products_name ON products (name);
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key             TEXT    NOT NULL,
      endpoint        TEXT    NOT NULL,
      user_id         INTEGER NOT NULL,
      request_hash    TEXT    NOT NULL,
      response_status INTEGER NOT NULL,
      response_json   TEXT    NOT NULL,
      created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (key, endpoint, user_id)
    );
  `);
}

function assertStatementDocNoUnique(db) {
  const has = db.prepare("select name from sqlite_master where type='table' and name='statements'").get();
  if (!has) return;
  const dups = db.prepare(
    'select doc_no, count(*) as c from statements where doc_no is not null group by doc_no having c > 1',
  ).all();
  if (dups.length) {
    throw new AppError(
      `對帳單單號重複，遷移中止，請先處理：${dups.map((d) => `${d.doc_no}（${d.c} 張）`).join('、')}`,
      'CONFLICT', { duplicates: dups },
    );
  }
}

/** v8 → v9：D10 付款紀錄＋已付金額回填、D11 statements void 狀態與單號唯一、D14 備份設定預設。 */
function migrateV9(db) {
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name);
  for (const table of ['purchases', 'sales']) {
    if (!cols(table).includes('paid_amount_twd')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN paid_amount_twd INTEGER NOT NULL DEFAULT 0 CHECK (paid_amount_twd >= 0)`);
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS payments (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_type    TEXT    NOT NULL CHECK (doc_type IN ('purchase', 'sale')),
      doc_id      INTEGER NOT NULL,
      amount_twd  INTEGER NOT NULL CHECK (amount_twd > 0),
      paid_date   TEXT    NOT NULL,
      method      TEXT,
      note        TEXT,
      created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      created_by  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_payments_doc ON payments (doc_type, doc_id);
  `);
  // 回填：paid=1 且尚無付款紀錄者建全額付款（冪等）。
  for (const [table, docType] of [['purchases', 'purchase'], ['sales', 'sale']]) {
    const rows = db.prepare(
      `select d.id, d.total_twd, d.date, d.paid_at from ${table} d
        where d.paid = 1 and d.total_twd > 0
          and not exists (select 1 from payments p where p.doc_type = ? and p.doc_id = d.id)`,
    ).all(docType);
    const insert = db.prepare(
      `insert into payments (doc_type, doc_id, amount_twd, paid_date, method, note, created_at, created_by)
       values (?, ?, ?, ?, null, '遷移回填', ?, null)`,
    );
    for (const row of rows) {
      const paidDate = row.paid_at && /^\d{4}-\d{2}-\d{2}/.test(row.paid_at) ? row.paid_at.slice(0, 10) : row.date;
      insert.run(docType, row.id, row.total_twd, paidDate >= row.date ? paidDate : row.date, nowIso());
    }
    db.exec(
      `update ${table} set paid_amount_twd = coalesce(
         (select sum(amount_twd) from payments where doc_type = '${docType}' and doc_id = ${table}.id), 0)`,
    );
  }
  // statements 重建支援 void（CHECK 無法 ALTER）。
  const stmtSql = db.prepare("select sql from sqlite_master where type='table' and name='statements'").get()?.sql ?? '';
  if (!stmtSql.includes("'void'")) {
    db.exec(`
      CREATE TABLE statements_new (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        type         TEXT    NOT NULL CHECK (type IN ('customer', 'supplier')),
        party_id     INTEGER NOT NULL,
        period_start TEXT    NOT NULL,
        period_end   TEXT    NOT NULL,
        label        TEXT    NOT NULL,
        doc_no       TEXT,
        status       TEXT    NOT NULL DEFAULT 'draft'
                             CHECK (status IN ('draft', 'issued', 'paid', 'void')),
        issued_at    TEXT,
        paid_at      TEXT,
        note         TEXT,
        snapshot_json TEXT,
        created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at   TEXT,
        CHECK (period_end >= period_start)
      );
      INSERT INTO statements_new (id, type, party_id, period_start, period_end, label, doc_no, status,
        issued_at, paid_at, note, snapshot_json, created_at, updated_at)
        SELECT id, type, party_id, period_start, period_end, label, doc_no, status,
        issued_at, paid_at, note, snapshot_json, created_at, updated_at FROM statements;
      DROP TABLE statements;
      ALTER TABLE statements_new RENAME TO statements;
    `);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_statements_doc_no
    ON statements (doc_no) WHERE doc_no IS NOT NULL;`);
  const defaults = {
    auto_backup_enabled: '1', backup_dir: 'backups', backup_secondary_dir: '', backup_keep: '30',
  };
  const insertSetting = db.prepare('insert into settings (key, value) values (?, ?) on conflict(key) do nothing');
  for (const [k, v] of Object.entries(defaults)) insertSetting.run(k, v);
}


/**
 * v9 → v10（Sprint 6）：D9 退貨表＋發票登錄欄位與唯一索引。
 * returns / return_items 已由 schema.sql 建立（IF NOT EXISTS）；
 * 進銷貨發票欄位以 ADD COLUMN 補上（舊表不會被 schema.sql 改動），
 * 唯一索引在此建立，避免 schema.sql 在欄位尚不存在的舊庫上先行失敗。
 */
function migrateV10(db) {
  const add = (table, column, ddl) => {
    if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  add('sales', 'invoice_no', 'invoice_no TEXT');
  add('sales', 'invoice_date', 'invoice_date TEXT');
  add('sales', 'invoice_status',
    "invoice_status TEXT NOT NULL DEFAULT 'not_issued' CHECK (invoice_status IN ('not_issued', 'issued', 'void'))");
  add('purchases', 'supplier_invoice_no', 'supplier_invoice_no TEXT');
  add('purchases', 'supplier_invoice_date', 'supplier_invoice_date TEXT');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_invoice_no
      ON sales (invoice_no) WHERE invoice_no IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_supplier_invoice_no
      ON purchases (supplier_invoice_no) WHERE supplier_invoice_no IS NOT NULL;
  `);
}

/**
 * Sprint 7 / v11 遷移計畫（交易外計算）：100pcs 明細所屬單據整張刪除
 * （含連結退貨與付款），舊 set 明細轉 pcs、舊 set/100pcs 商品轉 part。
 * 刪除清單機制：檔案型 DB 寫 backups/migration-v11-deletions-<ts>.json
 * （刪除前 status=planned、成功後改 completed），同時存 settings
 * `migration_v11_deletion_list` 供 API GET /api/migrations/v11/deletions 查詢，
 * 並逐張 console.warn。備份檔路徑一併記錄於清單。
 */
function planMigrationV11(db, { fromVersion, backupFile, mainFile, reportDir = null }) {
  const tables = new Set(
    db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => r.name),
  );
  const has = (t) => tables.has(t);
  const docList = (sql) => (sql ? db.prepare(sql).all() : []);
  // v7 前進貨金額欄為 *_cny（遷移中才換算台幣），清單金額以當時欄位記錄。
  const purchaseSubtotal = hasColumn(db, 'purchases', 'subtotal_twd') ? 'p.subtotal_twd' : 'p.subtotal_cny';
  const purchaseTotal = hasColumn(db, 'purchases', 'total_twd') ? 'p.total_twd' : 'p.total_cny';
  const purchases = has('purchases') && has('purchase_items') ? docList(`
    select distinct p.id, p.doc_no, p.date, ${purchaseSubtotal} as subtotal_twd, ${purchaseTotal} as total_twd
      from purchases p join purchase_items pi on pi.purchase_id = p.id
     where pi.price_unit = '100pcs' order by p.id`) : [];
  const sales = has('sales') && has('sale_items') ? docList(`
    select distinct s.id, s.doc_no, s.date, s.subtotal_twd, s.total_twd
      from sales s join sale_items si on si.sale_id = s.id
     where si.price_unit = '100pcs' order by s.id`) : [];
  const purchaseIds = purchases.map((r) => r.id);
  const saleIds = sales.map((r) => r.id);
  let returns = [];
  if (has('returns') && has('return_items')) {
    const marks = (ids) => (ids.length ? ids.map(() => '?').join(',') : 'null');
    returns = db.prepare(`
      select distinct r.id, r.doc_no, r.date, r.subtotal_twd, r.total_twd, r.type, r.original_doc_id
        from returns r left join return_items ri on ri.return_id = r.id
       where ri.price_unit = '100pcs'
          or (r.type = 'purchase_return' and r.original_doc_id in (${marks(purchaseIds)}))
          or (r.type = 'sales_return' and r.original_doc_id in (${marks(saleIds)}))
       order by r.id`).all(...purchaseIds, ...saleIds);
  }
  const returnIds = returns.map((r) => r.id);
  const reasonFor = (doc, kind) => {
    if (kind === 'return') {
      const has100 = has('return_items') && db.prepare(
        "select 1 from return_items where return_id = ? and price_unit = '100pcs'",
      ).get(doc.id);
      return has100 ? '含 100pcs 明細' : '連結至被刪除的 100pcs 單據';
    }
    return '含 100pcs 明細';
  };
  const shape = (rows, kind) => rows.map((r) => ({
    id: r.id, doc_no: r.doc_no, date: r.date,
    subtotal_twd: Number(r.subtotal_twd), total_twd: Number(r.total_twd),
    reason: reasonFor(r, kind),
  }));

  // 舊 set 明細（不在刪除單據內）轉 pcs 的數量；每組數量缺失時中止（無從換算單價）。
  const converted = { purchase_items: 0, sale_items: 0, return_items: 0 };
  const missingUnits = [];
  const countSet = (itemTable, docColumn, deletedIds, key) => {
    if (!has(itemTable)) return;
    const rows = db.prepare(
      `select i.id, i.${docColumn} as doc_id,
              ${hasColumn(db, itemTable, 'units_per_set') ? 'i.units_per_set' : 'null'} as item_units,
              ${hasColumn(db, 'products', 'units_per_set') ? 'p.units_per_set' : 'null'} as product_units,
              p.name as product_name
         from ${itemTable} i join products p on p.id = i.product_id
        where i.price_unit = 'set' order by i.id`,
    ).all().filter((r) => !deletedIds.includes(r.doc_id));
    converted[key] = rows.length;
    for (const row of rows) {
      const units = row.item_units ?? row.product_units;
      if (!Number.isInteger(units) || units <= 0) {
        missingUnits.push(`${itemTable} #${row.id}（商品「${row.product_name}」）`);
      }
    }
  };
  countSet('purchase_items', 'purchase_id', purchaseIds, 'purchase_items');
  countSet('sale_items', 'sale_id', saleIds, 'sale_items');
  countSet('return_items', 'return_id', returnIds, 'return_items');
  if (missingUnits.length > 0) {
    throw new AppError(
      '資料庫升級中止：以下舊 set 明細未定義每組內含數量，請先補填 units_per_set 或刪除該資料後重跑：'
      + missingUnits.join('、'),
      'CONFLICT',
      { set_rows_missing_units: missingUnits },
    );
  }

  const convertedProducts = has('products') ? db.prepare(
    "select id, name, price_unit from products where price_unit in ('set', '100pcs') order by id",
  ).all().map((r) => ({ id: r.id, name: r.name, from_price_unit: r.price_unit })) : [];

  let paymentsCount = 0;
  if (has('payments')) {
    const ids = new Set();
    const collect = (rows) => rows.forEach((r) => ids.add(r.id));
    if (purchaseIds.length) collect(db.prepare(
      `select id from payments where doc_type = 'purchase' and doc_id in (${purchaseIds.map(() => '?').join(',')})`,
    ).all(...purchaseIds));
    if (saleIds.length) collect(db.prepare(
      `select id from payments where doc_type = 'sale' and doc_id in (${saleIds.map(() => '?').join(',')})`,
    ).all(...saleIds));
    if (returnIds.length && has('returns')) collect(db.prepare(
      `select offset_payment_id as id from returns
        where id in (${returnIds.map(() => '?').join(',')}) and offset_payment_id is not null`,
    ).all(...returnIds));
    paymentsCount = ids.size;
  }

  let reportFile = null;
  if (reportDir) {
    const now = new Date();
    const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}-${String(now.getMilliseconds()).padStart(3, '0')}`;
    reportFile = join(reportDir, `migration-v11-deletions-${ts}.json`);
  }

  return {
    schema_from: fromVersion,
    schema_to: 11,
    status: 'planned',
    generated_at: nowIso(),
    completed_at: null,
    database_file: mainFile,
    backup_file: backupFile,
    report_file: reportFile,
    deleted: {
      purchases: shape(purchases, 'purchase'),
      sales: shape(sales, 'sale'),
      returns: shape(returns, 'return'),
      payments_count: paymentsCount,
    },
    converted_set_items: converted,
    converted_products: convertedProducts,
    note: '舊 set 明細 qty 原為個數，轉 pcs 時 qty 不變、單價=明細金額÷qty（half-up），金額與庫存不變；舊 set/100pcs 商品轉 part 保留原名。',
  };
}

function writeMigrationV11Report(plan) {
  mkdirSync(dirname(plan.report_file), { recursive: true });
  writeFileSync(plan.report_file, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  // L3：遷移失敗重試的刪除清單有界保留（最新 30 份，檔名時間戳排序）。
  try {
    const dir = dirname(plan.report_file);
    const reports = readdirSync(dir)
      .filter((n) => n.startsWith('migration-v11-deletions-') && n.endsWith('.json'))
      .sort().reverse();
    for (const name of reports.slice(30)) {
      if (join(dir, name) !== plan.report_file) rmSync(join(dir, name), { force: true });
    }
  } catch { /* 清理失敗不影響遷移 */ }
}

/** BigInt half-up 除法（遷移庫存重播用）。 */
function halfUpDivideBig(numerator, denominator) {
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const q = abs / denominator;
  const r = abs % denominator;
  const rounded = r * 2n >= denominator ? q + 1n : q;
  return negative ? -rounded : rounded;
}

/**
 * v11 刪除 100pcs 單據後，庫存快取必須依剩餘流水重播（否則 stock_qty/avg_cost
 * 仍含已刪單據）。重播規則與 repo/inventory.mjs 一致（此處全為 part）；
 * 若剩餘流水出現負庫存（例：刪進貨但銷貨仍在），丟錯使整個遷移回滾，
 * 刪除清單檔案維持 planned 供人工處理後重跑。
 */
function replayInventoryAfterV11(db) {
  const products = db.prepare('select id, name from products order by id').all();
  const affectedSales = new Set();
  const affectedReturns = new Set();
  for (const product of products) {
    const movements = db.prepare(`
      select kind, doc_id, doc_no, date, created_at, item_id, qty, unit_cost, existing_cost from (
        select 'purchase' as kind, 0 as kind_order, p.id as doc_id, p.doc_no, p.date, p.created_at,
               pi.id as item_id, pi.qty, pi.landed_unit_cost_twd as unit_cost, null as existing_cost
          from purchases p join purchase_items pi on pi.purchase_id = p.id where pi.product_id = ?
        union all
        select 'sale', 2, s.id, s.doc_no, s.date, s.created_at, si.id, si.qty, null, si.cost_twd
          from sales s join sale_items si on si.sale_id = s.id where si.product_id = ?
        union all
        select 'adjustment', 1, a.id, a.doc_no, a.date, a.created_at, a.id, a.qty_delta, a.unit_cost_twd, null
          from inventory_adjustments a where a.product_id = ?
        union all
        select r.type, 3, r.id, r.doc_no, r.date, r.created_at, ri.id, ri.qty, ri.unit_cost_twd, ri.cost_twd
          from returns r join return_items ri on ri.return_id = r.id where ri.product_id = ?
      ) order by date, created_at, kind_order, doc_id, item_id
    `).all(product.id, product.id, product.id, product.id);
    let stockMilli = 0n;
    let avgCost = 0n;
    for (const m of movements) {
      const qtyMilli = BigInt(qtyToMilli(Number(m.qty), '數量'));
      if (m.kind === 'purchase' || m.kind === 'sales_return'
        || (m.kind === 'adjustment' && qtyMilli > 0n)) {
        const next = stockMilli + qtyMilli;
        avgCost = halfUpDivideBig(stockMilli * avgCost + qtyMilli * BigInt(Number(m.unit_cost)), next);
        stockMilli = next;
        continue;
      }
      const outMilli = m.kind === 'adjustment' ? -qtyMilli : qtyMilli;
      if (outMilli > stockMilli) {
        throw new AppError(
          `資料庫升級中止：刪除 100pcs 單據後「${product.name}」庫存不足以支應剩餘單據 ${m.doc_no}（${m.date}，需要 ${Number(outMilli) / 1000} 個、當時庫存 ${Number(stockMilli) / 1000} 個）。遷移已回滾，請先處理該單據後重跑；刪除清單見 migration-v11-deletions 檔案。`,
          'CONFLICT',
          { product_id: product.id, doc_no: m.doc_no },
        );
      }
      if (m.kind === 'sale') {
        const itemCost = halfUpDivideBig(qtyMilli * avgCost, 1000n);
        db.prepare('update sale_items set cost_twd = ? where id = ?').run(Number(itemCost), m.item_id);
        affectedSales.add(m.doc_id);
      } else if (m.kind === 'purchase_return') {
        const itemCost = halfUpDivideBig(qtyMilli * avgCost, 1000n);
        db.prepare('update return_items set unit_cost_twd = ?, cost_twd = ? where id = ?')
          .run(Number(avgCost), Number(itemCost), m.item_id);
        affectedReturns.add(m.doc_id);
      }
      stockMilli -= outMilli;
    }
    db.prepare('update products set stock_qty = ?, avg_cost_twd = ? where id = ?')
      .run(Number(stockMilli) / 1000, Number(avgCost), product.id);
  }
  for (const id of affectedSales) {
    db.prepare('update sales set cost_twd = (select coalesce(sum(cost_twd),0) from sale_items where sale_id = ?) where id = ?').run(id, id);
  }
  for (const id of affectedReturns) {
    db.prepare('update returns set cost_twd = (select coalesce(sum(cost_twd),0) from return_items where return_id = ?) where id = ?').run(id, id);
  }
}

/**
 * v10 → v11（Sprint 7）：刪除 100pcs 單據、舊 set 明細轉 pcs、商品轉 part，
 * 重建 products/purchase_items/sale_items/return_items（移除 units_per_set、
 * price_unit 收斂 pcs/set、新增 product_type/default_sale_price_twd）。
 * set_components/sale_item_components/return_item_components/customer_prices
 * 已由 schema.sql 建立。交易內執行，失敗回滾。
 */
function migrateV11(db, plan) {
  const purchaseIds = plan.deleted.purchases.map((d) => d.id);
  const saleIds = plan.deleted.sales.map((d) => d.id);
  const returnIds = plan.deleted.returns.map((d) => d.id);
  const marks = (ids) => ids.map(() => '?').join(',');

  if (purchaseIds.length) {
    db.prepare(`delete from payments where doc_type = 'purchase' and doc_id in (${marks(purchaseIds)})`).run(...purchaseIds);
  }
  if (saleIds.length) {
    db.prepare(`delete from payments where doc_type = 'sale' and doc_id in (${marks(saleIds)})`).run(...saleIds);
  }
  if (returnIds.length) {
    db.prepare(
      `delete from payments where id in (select offset_payment_id from returns where id in (${marks(returnIds)}) and offset_payment_id is not null)`,
    ).run(...returnIds);
    db.prepare(`delete from return_items where return_id in (${marks(returnIds)})`).run(...returnIds);
    db.prepare(`delete from returns where id in (${marks(returnIds)})`).run(...returnIds);
  }
  // 明細顯式刪除，不依賴 ON DELETE CASCADE（舊庫表定義可能不一致）。
  if (purchaseIds.length) {
    db.prepare(`delete from purchase_items where purchase_id in (${marks(purchaseIds)})`).run(...purchaseIds);
    db.prepare(`delete from purchases where id in (${marks(purchaseIds)})`).run(...purchaseIds);
  }
  if (saleIds.length) {
    db.prepare(`delete from sale_items where sale_id in (${marks(saleIds)})`).run(...saleIds);
    db.prepare(`delete from sales where id in (${marks(saleIds)})`).run(...saleIds);
  }

  // 舊 set 明細轉 pcs：qty 原為個數不變，單價以明細金額÷qty 重算（half-up），
  // 金額欄位不動（整除誤差以明細總額為準），庫存與成本不受影響。
  for (const table of ['purchase_items', 'sale_items', 'return_items']) {
    const rows = db.prepare(
      `select id, qty, amount_twd from ${table} where price_unit = 'set'`,
    ).all();
    const update = db.prepare(
      `update ${table} set price_unit = 'pcs', unit_price_twd = ? where id = ?`,
    );
    for (const row of rows) update.run(divHalfUp(Number(row.amount_twd), Number(row.qty)), row.id);
  }

  const hasSku = hasColumn(db, 'products', 'sku');
  db.exec(`
    CREATE TABLE products_new (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT    NOT NULL,
      spec         TEXT,
      material     TEXT,
      product_type TEXT    NOT NULL DEFAULT 'part' CHECK (product_type IN ('part', 'set')),
      price_unit   TEXT    NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', 'set')),
      default_sale_price_twd INTEGER CHECK (default_sale_price_twd IS NULL OR default_sale_price_twd >= 0),
      safety_stock REAL    NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
      stock_qty    REAL    NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
      avg_cost_twd INTEGER NOT NULL DEFAULT 0 CHECK (avg_cost_twd >= 0),
      note         TEXT,
      is_active    INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      sku          TEXT,
      barcode      TEXT,
      norm_key     TEXT,
      created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    INSERT INTO products_new (id, name, spec, material, product_type, price_unit, default_sale_price_twd,
      safety_stock, stock_qty, avg_cost_twd, note, is_active, sku, barcode, norm_key, created_at, updated_at)
      SELECT id, name, spec, material, 'part', 'pcs', NULL,
             safety_stock, stock_qty, avg_cost_twd, note, is_active,
             ${hasSku ? 'sku, barcode, norm_key' : 'NULL, NULL, NULL'}, created_at, updated_at
        FROM products;

    CREATE TABLE purchase_items_new (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id          INTEGER NOT NULL REFERENCES purchases (id) ON DELETE CASCADE,
      product_id           INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
      qty                  REAL    NOT NULL CHECK (qty > 0),
      price_unit           TEXT    NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs')),
      unit_price_twd       INTEGER NOT NULL,
      amount_twd           INTEGER NOT NULL,
      landed_unit_cost_twd INTEGER NOT NULL,
      note                 TEXT
    );
    INSERT INTO purchase_items_new (id, purchase_id, product_id, qty, price_unit, unit_price_twd, amount_twd, landed_unit_cost_twd, note)
      SELECT id, purchase_id, product_id, qty, 'pcs', unit_price_twd, amount_twd, landed_unit_cost_twd, note FROM purchase_items;

    CREATE TABLE sale_items_new (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id        INTEGER NOT NULL REFERENCES sales (id) ON DELETE CASCADE,
      product_id     INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
      qty            REAL    NOT NULL CHECK (qty > 0),
      price_unit     TEXT    NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', 'set')),
      unit_price_twd INTEGER NOT NULL,
      amount_twd     INTEGER NOT NULL,
      cost_twd       INTEGER NOT NULL DEFAULT 0,
      note           TEXT
    );
    INSERT INTO sale_items_new (id, sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd, note)
      SELECT id, sale_id, product_id, qty, 'pcs', unit_price_twd, amount_twd, cost_twd, note FROM sale_items;

    CREATE TABLE return_items_new (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      return_id      INTEGER NOT NULL REFERENCES returns (id) ON DELETE CASCADE,
      product_id     INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
      qty            REAL    NOT NULL CHECK (qty > 0),
      price_unit     TEXT    NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', 'set')),
      unit_price_twd INTEGER NOT NULL,
      amount_twd     INTEGER NOT NULL,
      unit_cost_twd  INTEGER NOT NULL DEFAULT 0,
      cost_twd       INTEGER NOT NULL DEFAULT 0,
      note           TEXT
    );
    INSERT INTO return_items_new (id, return_id, product_id, qty, price_unit, unit_price_twd, amount_twd, unit_cost_twd, cost_twd, note)
      SELECT id, return_id, product_id, qty, 'pcs', unit_price_twd, amount_twd, unit_cost_twd, cost_twd, note FROM return_items;

    DROP TABLE purchase_items;
    DROP TABLE sale_items;
    DROP TABLE return_items;
    DROP TABLE products;
    ALTER TABLE products_new RENAME TO products;
    ALTER TABLE purchase_items_new RENAME TO purchase_items;
    ALTER TABLE sale_items_new RENAME TO sale_items;
    ALTER TABLE return_items_new RENAME TO return_items;
    CREATE INDEX IF NOT EXISTS idx_purchase_items_product_id ON purchase_items (product_id);
    CREATE INDEX IF NOT EXISTS idx_sale_items_product_id ON sale_items (product_id);
    CREATE INDEX IF NOT EXISTS idx_products_name ON products (name);
    CREATE INDEX IF NOT EXISTS idx_return_items_product_id ON return_items (product_id);
    CREATE INDEX IF NOT EXISTS idx_return_items_return_id ON return_items (return_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_products_sku ON products (sku) WHERE sku IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_products_barcode ON products (barcode) WHERE barcode IS NOT NULL;
  `);
  const duplicates = db.prepare(`
    select norm_key, count(*) as c from products
     where norm_key is not null and is_active = 1 group by norm_key having c > 1
  `).all();
  if (duplicates.length === 0) {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_norm_key ON products (norm_key) WHERE norm_key IS NOT NULL AND is_active = 1;');
  }

  replayInventoryAfterV11(db);

  db.prepare(
    `insert into settings (key, value) values ('migration_v11_deletion_list', ?)
     on conflict(key) do update set value = excluded.value`,
  ).run(JSON.stringify(plan));
  writeAudit(db, {
    action: 'migrate',
    table: 'settings',
    after: plan,
    note: `schema v${plan.schema_from}→v11：刪除 100pcs 進貨 ${purchaseIds.length} 張、銷貨 ${saleIds.length} 張、退貨 ${returnIds.length} 張，舊 set 明細轉 pcs，商品轉 part`,
  });
}

/**
 * v11 → v12（Sprint 10：F4 價格歷史＋M2 到期日/付款條件＋M3 信用額度）。
 * 交易內執行、失敗整體回滾；檔案型 DB 遷移前已由 backupBeforeMigration 備份。
 * 內容：
 *  - customers/suppliers 付款條件欄位（預設月結、25 日結帳、次月月底到期；
 *    供應商 payment_type=prepaid 者 term_type=prepaid、其他自訂字串→custom 30 天）；
 *    customers.credit_limit_twd（NULL=不設限，既有客戶不受影響）。
 *  - sales/purchases due_date 快照欄位；既有單據依目前主檔條件推算回填，
 *    due_date_estimated=1 標示推算值，金額與餘額不變。
 *  - payments 支票欄位（check_no/check_due_date/check_cleared）；舊 method
 *    中文自由文字（匯款/現金/支票/其他）正規化為代碼，其他文字保留原值。
 *  - customer_prices 加 effective_from（遷移日，Asia/Taipei）與 note，
 *    唯一鍵改 (customer_id, product_id, effective_from) 以支援未來生效價；
 *    價格歷史表補「遷移前既有價格」起點紀錄（action=migration），金額不變。
 * 全部欄位存在檢查，冪等可重跑（新建 DB schema.sql 已含新欄位時僅補索引）。
 */
function migrateV12(db, { fresh = false } = {}) {
  const add = (table, column, ddl) => {
    if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  const migrationDate = todayTaipei();

  for (const table of ['customers', 'suppliers']) {
    add(table, 'payment_type', "payment_type TEXT NOT NULL DEFAULT 'monthly'");
    add(table, 'payment_term_type',
      "payment_term_type TEXT NOT NULL DEFAULT 'monthly' CHECK (payment_term_type IN ('monthly', 'prepaid', 'custom'))");
    add(table, 'payment_cutoff_day',
      'payment_cutoff_day INTEGER NOT NULL DEFAULT 25 CHECK (payment_cutoff_day BETWEEN 1 AND 31)');
    add(table, 'payment_due_rule',
      "payment_due_rule TEXT NOT NULL DEFAULT 'next_month_end' CHECK (payment_due_rule IN ('next_month_end', 'next_month_day', 'days_after_cutoff'))");
    add(table, 'payment_due_day',
      'payment_due_day INTEGER CHECK (payment_due_day IS NULL OR payment_due_day BETWEEN 1 AND 31)');
    add(table, 'payment_custom_days',
      'payment_custom_days INTEGER CHECK (payment_custom_days IS NULL OR payment_custom_days >= 0)');
  }
  add('customers', 'credit_limit_twd',
    'credit_limit_twd INTEGER CHECK (credit_limit_twd IS NULL OR credit_limit_twd >= 0)');
  // 供應商既有 payment_type 推定條件類型（客戶 payment_type 固定 monthly，不推定）。
  db.exec(`
    update suppliers set payment_term_type = 'prepaid'
     where payment_type = 'prepaid' and payment_term_type = 'monthly';
    update suppliers set payment_term_type = 'custom', payment_custom_days = coalesce(payment_custom_days, 30)
     where payment_type not in ('monthly', 'prepaid') and payment_term_type = 'monthly';
  `);

  for (const table of ['sales', 'purchases']) {
    add(table, 'due_date', 'due_date TEXT');
    add(table, 'due_date_estimated',
      'due_date_estimated INTEGER NOT NULL DEFAULT 0 CHECK (due_date_estimated IN (0, 1))');
  }
  // 既有單據 due_date 回填（推算標示）：逐單依目前主檔條件推算。
  let backfilled = 0;
  for (const [table, partyTable, partyColumn] of [
    ['sales', 'customers', 'customer_id'],
    ['purchases', 'suppliers', 'supplier_id'],
  ]) {
    const parties = new Map(
      db.prepare(`select * from ${partyTable}`).all().map((row) => [row.id, row]),
    );
    const rows = db.prepare(
      `select id, ${partyColumn} as party_id, date from ${table} where due_date is null order by id`,
    ).all();
    const update = db.prepare(
      `update ${table} set due_date = ?, due_date_estimated = 1 where id = ?`,
    );
    for (const row of rows) {
      const party = parties.get(row.party_id);
      update.run(computeDueDate(termsFromParty(party), row.date), row.id);
      backfilled += 1;
    }
  }

  add('payments', 'check_no', 'check_no TEXT');
  add('payments', 'check_due_date', 'check_due_date TEXT');
  add('payments', 'check_cleared',
    'check_cleared INTEGER NOT NULL DEFAULT 0 CHECK (check_cleared IN (0, 1))');
  db.exec(`
    update payments set method = case method
      when '匯款' then 'transfer' when '現金' then 'cash'
      when '支票' then 'check' when '其他' then 'other' else method end
     where method in ('匯款', '現金', '支票', '其他');
  `);

  // customer_prices：effective_from/note＋唯一鍵重建（舊唯一鍵無法 ALTER）。
  const cpSql = db.prepare(
    "select sql from sqlite_master where type = 'table' and name = 'customer_prices'",
  ).get()?.sql ?? '';
  let priceStarts = 0;
  if (!cpSql.includes('effective_from')) {
    const existing = db.prepare(`
      select cp.id, cp.customer_id, cp.product_id, cp.price_twd,
             cp.created_at, cp.updated_at, c.name as customer_name, p.name as product_name
        from customer_prices cp
        left join customers c on c.id = cp.customer_id
        left join products p on p.id = cp.product_id
       order by cp.id`).all();
    db.exec(`
      CREATE TABLE customer_prices_new (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
        product_id  INTEGER NOT NULL REFERENCES products (id) ON DELETE CASCADE,
        price_twd   INTEGER NOT NULL CHECK (price_twd >= 0),
        effective_from TEXT NOT NULL DEFAULT (date('now', '+8 hours')),
        note        TEXT,
        created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (customer_id, product_id, effective_from)
      )`);
    const insert = db.prepare(`
      insert into customer_prices_new
        (id, customer_id, product_id, price_twd, effective_from, note, created_at, updated_at)
      values (?, ?, ?, ?, ?, null, ?, ?)`);
    for (const row of existing) {
      insert.run(row.id, row.customer_id, row.product_id, row.price_twd,
        migrationDate, row.created_at, row.updated_at);
    }
    db.exec(`
      DROP TABLE customer_prices;
      ALTER TABLE customer_prices_new RENAME TO customer_prices;
    `);
    // 歷史起點紀錄（不可刪歷史；遷移者 NULL）。
    const insertHistory = db.prepare(`
      insert into customer_price_history
        (customer_id, product_id, customer_name, product_name, action,
         old_price_twd, new_price_twd, effective_from, note, changed_by, changed_at)
      values (?, ?, ?, ?, 'migration', null, ?, ?, '遷移前既有價格', null, ?)`);
    for (const row of existing) {
      insertHistory.run(row.customer_id, row.product_id, row.customer_name ?? null,
        row.product_name ?? null, row.price_twd, migrationDate, nowIso());
      priceStarts += 1;
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_customer_prices_customer ON customer_prices (customer_id);
    CREATE INDEX IF NOT EXISTS idx_customer_prices_product ON customer_prices (product_id);
    CREATE INDEX IF NOT EXISTS idx_customer_prices_effective
      ON customer_prices (customer_id, product_id, effective_from);
    CREATE INDEX IF NOT EXISTS idx_sales_due_date ON sales (due_date);
    CREATE INDEX IF NOT EXISTS idx_purchases_due_date ON purchases (due_date);
    CREATE INDEX IF NOT EXISTS idx_payments_check
      ON payments (method, check_cleared, check_due_date);
  `);
  if (!fresh) writeAudit(db, {
    action: 'migrate',
    table: 'settings',
    after: {
      schema_to: 12, migration_date: migrationDate,
      due_date_backfilled: backfilled, price_history_starts: priceStarts,
    },
    note: `schema v11→v12（Sprint 10）：付款條件/信用額度欄位、due_date 回填 ${backfilled} 張（推算標示）、客戶別價生效日 ${migrationDate} 與歷史起點 ${priceStarts} 筆`,
  });
}

/** 將 products / purchase_items / sale_items 重建為支援 'set' 單位的 CHECK 條件。 */
function rebuildTablesWithSetUnit(db) {
  // products
  db.exec(`
    CREATE TABLE products_new (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT    NOT NULL,
      spec         TEXT,
      material     TEXT,
      price_unit   TEXT    NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', 'set', '100pcs')),
      safety_stock REAL    NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
      stock_qty    REAL    NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
      avg_cost_twd INTEGER NOT NULL DEFAULT 0 CHECK (avg_cost_twd >= 0),
      note         TEXT,
      is_active    INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    INSERT INTO products_new (id, name, spec, material, price_unit, safety_stock, stock_qty, avg_cost_twd, note, is_active, created_at, updated_at)
      SELECT id, name, spec, material, price_unit, safety_stock, stock_qty, avg_cost_twd, note, is_active, created_at, updated_at FROM products;
    DROP TABLE products;
    ALTER TABLE products_new RENAME TO products;
  `);

  // purchase_items
  db.exec(`
    CREATE TABLE purchase_items_new (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id          INTEGER NOT NULL REFERENCES purchases (id) ON DELETE CASCADE,
      product_id           INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
      qty                  REAL    NOT NULL CHECK (qty > 0),
      price_unit           TEXT    NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', 'set', '100pcs')),
      unit_price_cny       INTEGER NOT NULL,
      amount_cny           INTEGER NOT NULL,
      landed_unit_cost_twd INTEGER NOT NULL,
      note                 TEXT
    );
    INSERT INTO purchase_items_new (id, purchase_id, product_id, qty, price_unit, unit_price_cny, amount_cny, landed_unit_cost_twd, note)
      SELECT id, purchase_id, product_id, qty, price_unit, unit_price_cny, amount_cny, landed_unit_cost_twd, note FROM purchase_items;
    DROP TABLE purchase_items;
    ALTER TABLE purchase_items_new RENAME TO purchase_items;
  `);

  // sale_items
  db.exec(`
    CREATE TABLE sale_items_new (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id        INTEGER NOT NULL REFERENCES sales (id) ON DELETE CASCADE,
      product_id     INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
      qty            REAL    NOT NULL CHECK (qty > 0),
      price_unit     TEXT    NOT NULL DEFAULT 'pcs' CHECK (price_unit IN ('pcs', 'set', '100pcs')),
      unit_price_twd INTEGER NOT NULL,
      amount_twd     INTEGER NOT NULL,
      cost_twd       INTEGER NOT NULL DEFAULT 0,
      note           TEXT
    );
    INSERT INTO sale_items_new (id, sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd, note)
      SELECT id, sale_id, product_id, qty, price_unit, unit_price_twd, amount_twd, cost_twd, note FROM sale_items;
    DROP TABLE sale_items;
    ALTER TABLE sale_items_new RENAME TO sale_items;
  `);
}

let savepointSeq = 0;

/**
 * 在交易中執行 fn，成功 COMMIT、丟錯 ROLLBACK 並原樣拋出。
 *
 * 巢狀呼叫是安全的：已在交易中時改用 SAVEPOINT，外層交易不受影響。
 * fn 必須是同步函式（node:sqlite 是同步 API）。
 *
 * @template T
 * @param {DatabaseSync} db
 * @param {() => T} fn
 * @returns {T}
 */
export function tx(db, fn) {
  const nested = db.isTransaction === true;
  const savepoint = `sp_${++savepointSeq}`;

  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN');
  try {
    const result = fn();
    // 低3：async fn 回傳 Promise 時不可立即 COMMIT（非同步寫入會落在交易外），
    // 偵測 thenable 即回滾並大聲失敗，逼呼叫端改同步寫法。
    if (result && (typeof result === 'object' || typeof result === 'function')
      && typeof result.then === 'function') {
      throw new AppError(
        'tx() 不支援非同步函式（thenable/Promise）：交易內寫入必須同步完成，請改為同步函式。',
        'BAD_REQUEST',
      );
    }
    db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (err) {
    try {
      if (nested) {
        db.exec(`ROLLBACK TO ${savepoint}`);
        db.exec(`RELEASE ${savepoint}`);
      } else {
        db.exec('ROLLBACK');
      }
    } catch {
      // 交易可能已被 SQLite 自動回滾（例如部分錯誤會自動中止），
      // 這裡不能蓋掉原始錯誤。
    }
    throw err;
  }
}

/**
 * 檢查日期字串是合法的 YYYY-MM-DD。
 *
 * @param {string} date
 * @returns {{ iso: string, ymd: string }}
 */
function parseDate(date) {
  const m = typeof date === 'string' ? DATE_PATTERN.exec(date) : null;
  if (!m) {
    throw new AppError(
      `日期「${date}」格式不正確，應為 YYYY-MM-DD（例：2026-12-03）。`,
      'BAD_REQUEST',
      { date },
    );
  }
  const [, y, mo, d] = m;
  const probe = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (
    probe.getUTCFullYear() !== Number(y)
    || probe.getUTCMonth() !== Number(mo) - 1
    || probe.getUTCDate() !== Number(d)
  ) {
    throw new AppError(
      `日期「${date}」不存在，請確認年月日是否正確。`,
      'BAD_REQUEST',
      { date },
    );
  }
  return { iso: `${y}-${mo}-${d}`, ymd: `${y}${mo}${d}` };
}

/**
 * 取得下一個單號，例：P20261203-001、S20261203-001。
 *
 * 遞增與取值在同一個 statement（INSERT … ON CONFLICT … RETURNING）完成，
 * 再由 tx() 包住，確保併發下不會拿到重複序號。
 *
 * @param {DatabaseSync} db
 * @param {'purchase'|'sale'|'adjustment'|'sales_return'|'purchase_return'} kind
 * @param {string} date YYYY-MM-DD
 * @returns {string}
 */
export function nextDocNo(db, kind, date) {
  if (!['purchase', 'sale', 'adjustment', 'sales_return', 'purchase_return'].includes(kind)) {
    throw new AppError(
      `未知的單據類型「${kind}」，請使用 purchase、sale、adjustment、sales_return 或 purchase_return。`,
      'BAD_REQUEST',
      { kind },
    );
  }

  // 退貨單號 SRYYYYMM-NNN / PRYYYYMM-NNN：序號以「月」為單位（規格 D9-1）。
  const isReturn = kind === 'sales_return' || kind === 'purchase_return';
  const prefix = kind === 'purchase' ? 'P' : kind === 'sale' ? 'S'
    : kind === 'sales_return' ? 'SR' : kind === 'purchase_return' ? 'PR' : 'A';
  const { iso, ymd } = parseDate(date);
  const sequenceDate = isReturn ? `${iso.slice(0, 7)}-01` : iso;

  const lastNo = tx(db, () => {
    const row = db
      .prepare(
        `INSERT INTO doc_sequences (prefix, date, last_no)
              VALUES (?, ?, 1)
         ON CONFLICT (prefix, date)
              DO UPDATE SET last_no = last_no + 1
              RETURNING last_no`,
      )
      .get(prefix, sequenceDate);
    return Number(row.last_no);
  });

  return isReturn
    ? `${prefix}${ymd.slice(0, 6)}-${String(lastNo).padStart(3, '0')}`
    : `${prefix}${ymd}-${String(lastNo).padStart(3, '0')}`;
}

/**
 * 寫入稽核紀錄。before / after 以 JSON 字串儲存，null 存 NULL。
 * user_id 優先取 entry.userId，否則取目前請求的驗證上下文（AsyncLocalStorage），
 * 再無則為 NULL（例如 CLI 指令碼、遷移、還原流程）。
 *
 * @param {DatabaseSync} db
 * @param {{ action: string, table: string, recordId?: number|null,
 *           before?: unknown, after?: unknown, note?: string|null,
 *           userId?: number|null }} entry
 */
export function writeAudit(db, { action, table, recordId = null, before = null, after = null, note = null, userId = undefined }) {
  if (!action || !table) {
    throw new AppError('稽核紀錄缺少 action 或 table。', 'BAD_REQUEST', { action, table });
  }

  const actorId = userId !== undefined ? userId : getAuthUserId();
  db.prepare(
    `INSERT INTO audit_log (at, action, table_name, record_id, before_json, after_json, note, user_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    nowIso(),
    action,
    table,
    recordId ?? null,
    before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after),
    note ?? null,
    actorId ?? null,
  );
}
