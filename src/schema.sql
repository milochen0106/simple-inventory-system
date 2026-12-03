-- 簡易進銷存系統：完整資料表定義（Design Spec §6）
--
-- 規則：
--   1. 金額一律為整數，單位為「分」（台幣分 / 人民幣分），避免浮點誤差。
--   2. 日期一律為 TEXT，格式 YYYY-MM-DD。
--   3. 數量以「個」為單位；price_unit 只是報價習慣（pcs = 元/個、100pcs = 元/100個）。
--   4. 商品不存 stock_qty，庫存一律由 SUM(stock_lots.qty_remaining) 即時加總。
--   5. 全部使用 IF NOT EXISTS，migrate() 可重複執行。
--
-- 主檔刪除規則（spec §8.8）：有交易紀錄的主檔不可刪除（ON DELETE RESTRICT），
-- 只能停用；無交易紀錄者可直接刪除，由外鍵自然擋住有紀錄的情況。

-- ─────────────────────────────── 主檔 ───────────────────────────────

CREATE TABLE IF NOT EXISTS products (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  spec         TEXT,
  material     TEXT,
  price_unit   TEXT    NOT NULL DEFAULT 'pcs'
                       CHECK (price_unit IN ('pcs', '100pcs')),
  safety_stock REAL    NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
  note         TEXT,
  is_active    INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS suppliers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  contact      TEXT,
  phone        TEXT,
  tax_id       TEXT,
  payment_type TEXT    NOT NULL DEFAULT 'monthly'
                       CHECK (payment_type IN ('prepaid', 'monthly')),
  note         TEXT,
  is_active    INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS customers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  contact      TEXT,
  phone        TEXT,
  tax_id       TEXT,
  payment_type TEXT    NOT NULL DEFAULT 'monthly'
                       CHECK (payment_type IN ('monthly')),
  note         TEXT,
  is_active    INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ─────────────────────────────── 進貨 ───────────────────────────────

CREATE TABLE IF NOT EXISTS purchases (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no           TEXT    NOT NULL UNIQUE,
  supplier_id      INTEGER NOT NULL REFERENCES suppliers (id) ON DELETE RESTRICT,
  date             TEXT    NOT NULL,
  -- 該筆進貨的 CNY→TWD 匯率，永久鎖定，不随之後的匯率變動
  exchange_rate    REAL    NOT NULL CHECK (exchange_rate > 0),
  tax_rate         REAL    NOT NULL DEFAULT 0 CHECK (tax_rate >= 0),
  -- 稅額是否計入成本（spec §7.4）
  tax_in_cost      INTEGER NOT NULL DEFAULT 0 CHECK (tax_in_cost IN (0, 1)),
  subtotal_cny     INTEGER NOT NULL DEFAULT 0,  -- 未稅貨款（人民幣分）
  tax_cny          INTEGER NOT NULL DEFAULT 0,  -- 稅額（人民幣分）
  total_cny        INTEGER NOT NULL DEFAULT 0,  -- 含稅貨款（人民幣分）
  customs_duty_twd INTEGER NOT NULL DEFAULT 0,  -- 關稅（台幣分）
  freight_twd      INTEGER NOT NULL DEFAULT 0,  -- 運費（台幣分）
  total_cost_twd   INTEGER NOT NULL DEFAULT 0,  -- 總成本（台幣分）
  paid             INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  paid_at          TEXT,
  note             TEXT,
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS purchase_items (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id          INTEGER NOT NULL REFERENCES purchases (id) ON DELETE CASCADE,
  product_id           INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  qty                  REAL    NOT NULL CHECK (qty > 0),          -- 數量（個）
  price_unit           TEXT    NOT NULL DEFAULT 'pcs'
                               CHECK (price_unit IN ('pcs', '100pcs')),
  unit_price_cny       INTEGER NOT NULL,                            -- 未稅單價（人民幣分，依 price_unit）
  amount_cny           INTEGER NOT NULL,                            -- 未稅小計（人民幣分）
  landed_unit_cost_twd INTEGER NOT NULL,                            -- 分攤後每「個」成本（台幣分）
  note                 TEXT
);

-- 批次成本的核心：一筆進貨明細 = 一個批次
CREATE TABLE IF NOT EXISTS stock_lots (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id       INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  purchase_item_id INTEGER NOT NULL UNIQUE
                           REFERENCES purchase_items (id) ON DELETE CASCADE,
  received_date    TEXT    NOT NULL,                                -- FIFO 排序依據
  qty_in           REAL    NOT NULL CHECK (qty_in > 0),             -- 進貨數量（個）
  qty_remaining    REAL    NOT NULL CHECK (qty_remaining >= 0),     -- 尚未售出（個）
  unit_cost_twd    INTEGER NOT NULL,                                -- 每個成本（台幣分）
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ─────────────────────────────── 銷貨 ───────────────────────────────

CREATE TABLE IF NOT EXISTS sales (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no       TEXT    NOT NULL UNIQUE,
  customer_id  INTEGER NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  date         TEXT    NOT NULL,
  tax_rate     REAL    NOT NULL DEFAULT 0.05 CHECK (tax_rate >= 0),
  subtotal_twd INTEGER NOT NULL DEFAULT 0,  -- 未稅合計（台幣分）
  tax_twd      INTEGER NOT NULL DEFAULT 0,  -- 稅額（台幣分）
  total_twd    INTEGER NOT NULL DEFAULT 0,  -- 含稅合計（台幣分）
  cost_twd     INTEGER NOT NULL DEFAULT 0,  -- 銷貨成本（台幣分），由 allocations 加總
  paid         INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  paid_at      TEXT,
  note         TEXT,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS sale_items (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id        INTEGER NOT NULL REFERENCES sales (id) ON DELETE CASCADE,
  product_id     INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  qty            REAL    NOT NULL CHECK (qty > 0),
  price_unit     TEXT    NOT NULL DEFAULT 'pcs'
                         CHECK (price_unit IN ('pcs', '100pcs')),
  unit_price_twd INTEGER NOT NULL,                                  -- 未稅單價（台幣分，依 price_unit）
  amount_twd     INTEGER NOT NULL,                                  -- 未稅小計（台幣分）
  cost_twd       INTEGER NOT NULL DEFAULT 0,                        -- 本行成本（台幣分）
  note           TEXT
);

-- 「毛利是怎麼算出來的」的證據：一批出貨可能跨多個批次
CREATE TABLE IF NOT EXISTS sale_allocations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_item_id INTEGER NOT NULL REFERENCES sale_items (id) ON DELETE CASCADE,
  -- 刻意不加 CASCADE：批次是進貨的事實，不應因銷貨單被刪而消失
  lot_id       INTEGER NOT NULL REFERENCES stock_lots (id) ON DELETE RESTRICT,
  qty          REAL    NOT NULL CHECK (qty > 0),                    -- 從該批次吃掉的數量（個）
  unit_cost_twd INTEGER NOT NULL                                    -- 該批次每個成本快照（台幣分）
);

-- ─────────────────────────────── 對帳 / 系統 ───────────────────────────────

CREATE TABLE IF NOT EXISTS statements (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  type         TEXT    NOT NULL CHECK (type IN ('customer', 'supplier')),
  party_id     INTEGER NOT NULL,                                    -- 客戶或供應商 id
  period_start TEXT    NOT NULL,
  period_end   TEXT    NOT NULL,
  label        TEXT    NOT NULL,                                    -- 例：2026-12 月結
  doc_no       TEXT,                                                 -- ST-YYYYMM-C-NN / ST-YYYYMM-S-NN
  status       TEXT    NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'issued', 'paid')),
  issued_at    TEXT,
  paid_at      TEXT,
  note         TEXT,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at   TEXT,
  CHECK (period_end >= period_start)
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 單號序號表：prefix + date → 當日最後序號（P = 進貨、S = 銷貨）
CREATE TABLE IF NOT EXISTS doc_sequences (
  prefix  TEXT    NOT NULL,
  date    TEXT    NOT NULL,
  last_no INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (prefix, date)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  action      TEXT    NOT NULL,                                     -- create / update / delete
  table_name  TEXT    NOT NULL,
  record_id   INTEGER,
  before_json TEXT,
  after_json  TEXT,
  note        TEXT
);

-- ─────────────────────────────── 索引 ───────────────────────────────

CREATE INDEX IF NOT EXISTS idx_stock_lots_product_received
  ON stock_lots (product_id, received_date);

CREATE INDEX IF NOT EXISTS idx_purchases_date
  ON purchases (date);

CREATE INDEX IF NOT EXISTS idx_sales_date
  ON sales (date);

CREATE INDEX IF NOT EXISTS idx_sale_allocations_sale_item
  ON sale_allocations (sale_item_id);
