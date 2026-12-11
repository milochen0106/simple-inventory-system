// 資料庫核心：連線、遷移、交易、單號、稽核紀錄。
//
// 只用 Node.js 內建模組（node:sqlite），沒有任何 npm 依賴。
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.mjs';
import { getAuthUserId } from './auth-context.mjs';
import { normalizeProductKey } from '../shared/domain.mjs';

// migrate() 會把這個版本號寫進 PRAGMA user_version，用來判斷資料庫新舊。
export const SCHEMA_VERSION = 6;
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
export function openDb(file = ':memory:') {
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

  // 外鍵必須每個連線各自開啟（SQLite 預設關閉）。
  db.exec('PRAGMA foreign_keys = ON');
  // WAL 只對檔案型資料庫有意義；:memory: 不支援。
  if (!memory) {
    db.exec('PRAGMA journal_mode = WAL');
  }

  migrate(db);
  return db;
}

/**
 * 套用 schema.sql。可重複呼叫（DDL 全部 IF NOT EXISTS）。
 * 資料庫版本比程式新時直接拒絕開啟，避免舊程式寫壞新資料。
 *
 * @param {DatabaseSync} db
 */
export function migrate(db, { skipPreMigrationBackup = false } = {}) {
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

  // v5/v6 遷移前自動備份（僅檔案型資料庫；VACUUM 不可在交易內執行）。
  if (current > 0 && current < SCHEMA_VERSION && !skipPreMigrationBackup) {
    const mainFile = db.prepare('PRAGMA database_list').all()
      .find((row) => row.name === 'main')?.file;
    if (mainFile) backupBeforeMigration(db);
  }

  // v2 → v3 會重建 products 與明細表。SQLite 在 foreign_keys 啟用時
  // 不允許 DROP 被明細引用的 products，因此只在遷移交易期間關閉外鍵，
  // 並於 COMMIT 前執行 foreign_key_check 驗證所有關聯仍完整。
  const rebuildingSetUnit = current === 2;
  if (rebuildingSetUnit) db.exec('PRAGMA foreign_keys = OFF');
  try {
    // SQLite 的 DDL 也在交易內，整份 schema 要嘛全上、要嘛全不上，
    // 避免中途失敗留下半套資料表。
    tx(db, () => {
      db.exec(SCHEMA_SQL);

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

      if (current < SCHEMA_VERSION) {
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
    });
  } finally {
    if (rebuildingSetUnit) db.exec('PRAGMA foreign_keys = ON');
  }
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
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

/** 遷移前以 VACUUM INTO 備份檔案型資料庫；失敗時直接丟錯，遷移不執行。 */
function backupBeforeMigration(db) {
  const dir = 'backups';
  mkdirSync(dir, { recursive: true });
  const now = new Date();
  const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}-${String(now.getMilliseconds()).padStart(3, '0')}`;
  const file = join(dir, `進銷存-${ts}.db`);
  db.prepare('VACUUM INTO ?').run(file);
  console.warn(`[遷移] 結構升級前已自動備份至 ${file}`);
  return file;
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
 * @param {'purchase'|'sale'|'adjustment'} kind
 * @param {string} date YYYY-MM-DD
 * @returns {string}
 */
export function nextDocNo(db, kind, date) {
  if (!['purchase', 'sale', 'adjustment'].includes(kind)) {
    throw new AppError(
      `未知的單據類型「${kind}」，請使用 purchase、sale 或 adjustment。`,
      'BAD_REQUEST',
      { kind },
    );
  }

  const prefix = kind === 'purchase' ? 'P' : kind === 'sale' ? 'S' : 'A';
  const { iso, ymd } = parseDate(date);

  const lastNo = tx(db, () => {
    const row = db
      .prepare(
        `INSERT INTO doc_sequences (prefix, date, last_no)
              VALUES (?, ?, 1)
         ON CONFLICT (prefix, date)
              DO UPDATE SET last_no = last_no + 1
              RETURNING last_no`,
      )
      .get(prefix, iso);
    return Number(row.last_no);
  });

  return `${prefix}${ymd}-${String(lastNo).padStart(3, '0')}`;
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
