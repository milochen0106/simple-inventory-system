-- 簡易進銷存系統：完整資料表定義（v1.2.0 移動平均法）
--
-- 規則：
--   1. 金額一律為整數，單位為台幣「分」，避免浮點誤差。
--   2. 日期一律為 TEXT，格式 YYYY-MM-DD。
--   3. 數量以「個」為單位；price_unit 只是報價習慣（pcs = 元/個、set = 元/組、100pcs = 元/100個）；set 換算用 units_per_set。
--   4. 商品庫存以 products.stock_qty（REAL）即時維護；平均成本以 products.avg_cost_twd（整數分/個）維護。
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
                       CHECK (price_unit IN ('pcs', 'set', '100pcs')),
  units_per_set INTEGER CHECK (units_per_set IS NULL OR units_per_set > 0),  -- 每組內含數量（個）；price_unit='set' 時必填（應用層驗證）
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

CREATE TABLE IF NOT EXISTS suppliers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  contact      TEXT,
  phone        TEXT,
  mobile       TEXT,
  fax          TEXT,
  address      TEXT,
  tax_id       TEXT,
  payment_type TEXT    NOT NULL DEFAULT 'monthly',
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
  mobile       TEXT,
  fax          TEXT,
  address      TEXT,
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
  source_doc_no    TEXT,
  supplier_id      INTEGER NOT NULL REFERENCES suppliers (id) ON DELETE RESTRICT,
  date             TEXT    NOT NULL,
  import_mode      TEXT    NOT NULL DEFAULT 'overseas'
                       CHECK (import_mode IN ('overseas', 'local')),  -- 海外進口 / 本土進貨（D4）
  tax_rate         REAL    NOT NULL DEFAULT 0 CHECK (tax_rate >= 0),
  -- 稅額是否計入成本（spec §7.4）
  tax_in_cost      INTEGER NOT NULL DEFAULT 0 CHECK (tax_in_cost IN (0, 1)),
  subtotal_twd     INTEGER NOT NULL DEFAULT 0,  -- 未稅貨款（台幣分）
  tax_twd          INTEGER NOT NULL DEFAULT 0,  -- 稅額（台幣分）
  total_twd        INTEGER NOT NULL DEFAULT 0,  -- 含稅應付（台幣分）
  customs_duty_twd INTEGER NOT NULL DEFAULT 0,  -- 關稅（台幣分）
  freight_twd      INTEGER NOT NULL DEFAULT 0,  -- 運費（台幣分）
  total_cost_twd   INTEGER NOT NULL DEFAULT 0,  -- 總成本（台幣分）
  -- 原幣別備註（選填、全填或全空、不參與計算）
  source_currency      TEXT,
  source_amount        TEXT,
  source_exchange_rate TEXT,
  paid             INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  paid_amount_twd  INTEGER NOT NULL DEFAULT 0 CHECK (paid_amount_twd >= 0),  -- 已付金額快取（分，D10）
  paid_at          TEXT,
  supplier_invoice_no   TEXT,  -- 供應商發票號碼（Sprint 6 登錄勾稽）
  supplier_invoice_date TEXT,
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
                               CHECK (price_unit IN ('pcs', 'set', '100pcs')),
  units_per_set        INTEGER CHECK (units_per_set IS NULL OR units_per_set > 0),  -- set 快照（D3）
  unit_price_twd       INTEGER NOT NULL,                            -- 未稅單價（台幣分，依 price_unit）
  amount_twd           INTEGER NOT NULL,                            -- 未稅小計（台幣分）
  landed_unit_cost_twd INTEGER NOT NULL,                            -- 分攤後每「個」成本（台幣分）
  note                 TEXT
);

-- ─────────────────────────────── 銷貨 ───────────────────────────────

CREATE TABLE IF NOT EXISTS sales (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no       TEXT    NOT NULL UNIQUE,
  source_doc_no TEXT,
  customer_id  INTEGER NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  date         TEXT    NOT NULL,
  tax_rate     REAL    NOT NULL DEFAULT 0.05 CHECK (tax_rate >= 0),
  subtotal_twd INTEGER NOT NULL DEFAULT 0,  -- 未稅合計（台幣分）
  tax_twd      INTEGER NOT NULL DEFAULT 0,  -- 稅額（台幣分）
  total_twd    INTEGER NOT NULL DEFAULT 0,  -- 含稅合計（台幣分）
  cost_twd     INTEGER NOT NULL DEFAULT 0,  -- 銷貨成本（台幣分），銷貨時 avg_cost 快照加總
  paid         INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  paid_amount_twd INTEGER NOT NULL DEFAULT 0 CHECK (paid_amount_twd >= 0),  -- 已收金額快取（分，D10）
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
                         CHECK (price_unit IN ('pcs', 'set', '100pcs')),
  units_per_set  INTEGER CHECK (units_per_set IS NULL OR units_per_set > 0),  -- set 快照（D3）
  unit_price_twd INTEGER NOT NULL,                                  -- 未稅單價（台幣分，依 price_unit）
  amount_twd     INTEGER NOT NULL,                                  -- 未稅小計（台幣分）
  cost_twd       INTEGER NOT NULL DEFAULT 0,                        -- 本行成本（台幣分）
  note           TEXT
);

-- ─────────────────────────────── 對帳 / 系統 ───────────────────────────────

CREATE TABLE IF NOT EXISTS statements (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  type         TEXT    NOT NULL CHECK (type IN ('customer', 'supplier')),
  party_id     INTEGER NOT NULL,                                    -- 客戶或供應商 id
  period_start TEXT    NOT NULL,
  period_end   TEXT    NOT NULL,
  label        TEXT    NOT NULL,                                    -- 例：2026-12 月結
  doc_no       TEXT,                                                 -- STYYYYMM-C-NNN / STYYYYMM-S-NNN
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

-- 期初庫存與盤點調整也是庫存流水，避免重播時遺失沒有進銷貨來源的庫存。
CREATE TABLE IF NOT EXISTS inventory_adjustments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no         TEXT    NOT NULL UNIQUE,
  product_id     INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  date           TEXT    NOT NULL,
  qty_delta      REAL    NOT NULL CHECK (qty_delta != 0),
  unit_cost_twd  INTEGER CHECK (unit_cost_twd >= 0),
  reason         TEXT    NOT NULL CHECK (reason IN ('opening', 'count', 'correction', 'damage', 'loss', 'other')),
  note           TEXT,
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((qty_delta > 0 AND unit_cost_twd IS NOT NULL) OR (qty_delta < 0 AND unit_cost_twd IS NULL))
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 單號序號表：prefix + date → 當日/當期最後序號（P = 進貨、S = 銷貨、STC/STS = 月結）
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
  note        TEXT,
  user_id     INTEGER                                               -- D1：執行者（users.id），舊紀錄為 NULL
);

-- ─────────────────────────────── 身分驗證（D1，SCHEMA v6） ───────────────────────────────

CREATE TABLE IF NOT EXISTS users (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  username             TEXT    NOT NULL UNIQUE,                     -- 一律存小寫，登入時不區分大小寫
  password_hash        TEXT    NOT NULL,                            -- scrypt 雜湊（hex），絕非明文
  salt                 TEXT    NOT NULL,                            -- 64 位元組隨機鹽（hex）
  role                 TEXT    NOT NULL DEFAULT 'operator'
                               CHECK (role IN ('admin', 'operator', 'reader')),
  is_active            INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  password_must_change INTEGER NOT NULL DEFAULT 0 CHECK (password_must_change IN (0, 1)),
  failed_attempts      INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until         TEXT,                                        -- ISO 8601 UTC，NULL 表示未鎖定
  created_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash  TEXT    NOT NULL UNIQUE,                              -- 工作階段 token 的 SHA-256（hex），token 本身只出現在 Cookie
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at TEXT   NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at  TEXT    NOT NULL                                      -- 閒置逾時（滑動續期），但不超過 created_at + 24 小時
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id
  ON sessions (user_id);

-- ─────────────────────────────── 索引 ───────────────────────────────

CREATE INDEX IF NOT EXISTS idx_purchases_date
  ON purchases (date);

CREATE INDEX IF NOT EXISTS idx_sales_date
  ON sales (date);

-- D6（SCHEMA v8）：關鍵查詢索引
CREATE INDEX IF NOT EXISTS idx_purchase_items_product_id
  ON purchase_items (product_id);

CREATE INDEX IF NOT EXISTS idx_sale_items_product_id
  ON sale_items (product_id);

CREATE INDEX IF NOT EXISTS idx_purchases_supplier_date
  ON purchases (supplier_id, date);

CREATE INDEX IF NOT EXISTS idx_sales_customer_date
  ON sales (customer_id, date);

CREATE INDEX IF NOT EXISTS idx_products_name
  ON products (name);

-- D8（SCHEMA v8）：進銷貨建立冪等鍵（防連點／重送建重複單）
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

-- D10（SCHEMA v9）：付款紀錄（部分付款）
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_statements_doc_no
  ON statements (doc_no) WHERE doc_no IS NOT NULL;

-- D9（SCHEMA v10）：退貨折讓。金額正值表示退貨金額（整數分）；
-- party_id 依 type 指向 customers（sales_return）或 suppliers（purchase_return），
-- original_doc_id 依 type 指向 sales 或 purchases，皆選填故不設外鍵。
CREATE TABLE IF NOT EXISTS returns (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no             TEXT    NOT NULL UNIQUE,  -- SRYYYYMM-NNN / PRYYYYMM-NNN
  type               TEXT    NOT NULL CHECK (type IN ('sales_return', 'purchase_return')),
  party_id           INTEGER NOT NULL,
  date               TEXT    NOT NULL,
  original_doc_id    INTEGER,
  reason             TEXT,
  tax_rate           REAL    NOT NULL DEFAULT 0 CHECK (tax_rate >= 0),
  subtotal_twd       INTEGER NOT NULL DEFAULT 0,
  tax_twd            INTEGER NOT NULL DEFAULT 0,
  total_twd          INTEGER NOT NULL DEFAULT 0,
  cost_twd           INTEGER NOT NULL DEFAULT 0,  -- 退貨成本快照加總（分）
  settlement         TEXT    NOT NULL DEFAULT 'pending'
                         CHECK (settlement IN ('offset', 'refund', 'pending')),
  pending_amount_twd INTEGER NOT NULL DEFAULT 0 CHECK (pending_amount_twd >= 0),
  offset_payment_id  INTEGER,  -- 沖抵建立的 payments.id（刪除退貨時同步移除）
  allowance_no       TEXT,     -- 折讓證明單號碼（會計開立後回填）
  allowance_date     TEXT,
  note               TEXT,
  created_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS return_items (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id      INTEGER NOT NULL REFERENCES returns (id) ON DELETE CASCADE,
  product_id     INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  qty            REAL    NOT NULL CHECK (qty > 0),  -- 數量（個）
  price_unit     TEXT    NOT NULL DEFAULT 'pcs'
                     CHECK (price_unit IN ('pcs', 'set', '100pcs')),
  units_per_set  INTEGER CHECK (units_per_set IS NULL OR units_per_set > 0),
  unit_price_twd INTEGER NOT NULL,  -- 未稅單價（分，依 price_unit）
  amount_twd     INTEGER NOT NULL,  -- 未稅小計（分）
  unit_cost_twd  INTEGER NOT NULL DEFAULT 0,  -- 每「個」成本快照（分）
  cost_twd       INTEGER NOT NULL DEFAULT 0,  -- 本行成本快照（分）
  note           TEXT
);
CREATE INDEX IF NOT EXISTS idx_returns_type_date ON returns (type, date);
CREATE INDEX IF NOT EXISTS idx_returns_party ON returns (type, party_id, date);
CREATE INDEX IF NOT EXISTS idx_returns_original ON returns (type, original_doc_id);
CREATE INDEX IF NOT EXISTS idx_return_items_product_id ON return_items (product_id);
CREATE INDEX IF NOT EXISTS idx_return_items_return_id ON return_items (return_id);
