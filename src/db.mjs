// 資料庫核心：連線、遷移、交易、單號、稽核紀錄。
//
// 只用 Node.js 內建模組（node:sqlite），沒有任何 npm 依賴。
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.mjs';

// migrate() 會把這個版本號寫進 PRAGMA user_version，用來判斷資料庫新舊。
const SCHEMA_VERSION = 3;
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
export function migrate(db) {
  const row = db.prepare('PRAGMA user_version').get();
  const current = Number(row?.user_version ?? 0);

  if (current > SCHEMA_VERSION) {
    throw new AppError(
      `資料庫結構版本（${current}）比本程式支援的版本（${SCHEMA_VERSION}）新，請更新程式後再開啟。`,
      'CONFLICT',
      { current, supported: SCHEMA_VERSION },
    );
  }

  // v1 資料庫沒有自動遷移路徑（只有 v2→v3 有遷移），必須手動重建。
  if (current > 0 && current < SCHEMA_VERSION && current !== SCHEMA_VERSION - 1) {
    throw new AppError(
      `資料庫結構版本（${current}）與本程式版本（${SCHEMA_VERSION}）不相容，且無自動遷移路徑。請備份後刪除舊資料庫檔案重新建立。`,
      'CONFLICT',
      { current, supported: SCHEMA_VERSION },
    );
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

      if (current < SCHEMA_VERSION) {
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
    });
  } finally {
    if (rebuildingSetUnit) db.exec('PRAGMA foreign_keys = ON');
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
 * @param {'purchase'|'sale'} kind
 * @param {string} date YYYY-MM-DD
 * @returns {string}
 */
export function nextDocNo(db, kind, date) {
  if (kind !== 'purchase' && kind !== 'sale') {
    throw new AppError(
      `未知的單據類型「${kind}」，只接受 purchase（進貨）或 sale（銷貨）。`,
      'BAD_REQUEST',
      { kind },
    );
  }

  const prefix = kind === 'purchase' ? 'P' : 'S';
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
 *
 * @param {DatabaseSync} db
 * @param {{ action: string, table: string, recordId?: number|null,
 *           before?: unknown, after?: unknown, note?: string|null }} entry
 */
export function writeAudit(db, { action, table, recordId = null, before = null, after = null, note = null }) {
  if (!action || !table) {
    throw new AppError('稽核紀錄缺少 action 或 table。', 'BAD_REQUEST', { action, table });
  }

  db.prepare(
    `INSERT INTO audit_log (at, action, table_name, record_id, before_json, after_json, note)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    nowIso(),
    action,
    table,
    recordId ?? null,
    before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after),
    note ?? null,
  );
}
