-- 簡易進銷存系統：完整資料表定義（v1.2.0 移動平均法）
--
-- 規則：
--   1. 金額帳一律為整數台幣「分」；單位成本（*_milli，Sprint 12/M4）為整數「毫分」
--      （1 毫分 = 0.001 分 = NT$0.00001），成本彙總時才 half-up 至分。
--   2. 日期一律為 TEXT，格式 YYYY-MM-DD。
--   3. Sprint 7：商品分 part（零件，pcs）／set（套件，僅銷貨、數量以組計）；set 組成見 set_components，賣 set 扣零件庫存。
--   4. 商品庫存以 products.stock_qty（REAL）即時維護；平均成本以 products.avg_cost_milli（整數毫分/個）維護。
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
  product_type TEXT    NOT NULL DEFAULT 'part' CHECK (product_type IN ('part', 'set')),
  price_unit   TEXT    NOT NULL DEFAULT 'pcs'
                       CHECK (price_unit IN ('pcs', 'set')),  -- part=pcs、set=set（與 product_type 同步，應用層維護）
  default_sale_price_twd INTEGER CHECK (default_sale_price_twd IS NULL OR default_sale_price_twd >= 0),  -- 預設售價（分/個或分/組）
  safety_stock REAL    NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
  stock_qty    REAL    NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
  avg_cost_milli INTEGER NOT NULL DEFAULT 0 CHECK (avg_cost_milli >= 0),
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
  payment_term_type TEXT NOT NULL DEFAULT 'monthly'
                       CHECK (payment_term_type IN ('monthly', 'prepaid', 'custom')),
  payment_cutoff_day INTEGER NOT NULL DEFAULT 25 CHECK (payment_cutoff_day BETWEEN 1 AND 31),
  payment_due_rule TEXT NOT NULL DEFAULT 'next_month_end'
                       CHECK (payment_due_rule IN ('next_month_end', 'next_month_day', 'days_after_cutoff')),
  payment_due_day INTEGER CHECK (payment_due_day IS NULL OR payment_due_day BETWEEN 1 AND 31),
  payment_custom_days INTEGER CHECK (payment_custom_days IS NULL OR payment_custom_days >= 0),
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
  payment_term_type TEXT NOT NULL DEFAULT 'monthly'
                       CHECK (payment_term_type IN ('monthly', 'prepaid', 'custom')),
  payment_cutoff_day INTEGER NOT NULL DEFAULT 25 CHECK (payment_cutoff_day BETWEEN 1 AND 31),
  payment_due_rule TEXT NOT NULL DEFAULT 'next_month_end'
                       CHECK (payment_due_rule IN ('next_month_end', 'next_month_day', 'days_after_cutoff')),
  payment_due_day INTEGER CHECK (payment_due_day IS NULL OR payment_due_day BETWEEN 1 AND 31),
  payment_custom_days INTEGER CHECK (payment_custom_days IS NULL OR payment_custom_days >= 0),
  credit_limit_twd INTEGER CHECK (credit_limit_twd IS NULL OR credit_limit_twd >= 0),  -- 信用額度（分）；NULL/0=不設限（M3）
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
  due_date         TEXT,  -- 到期日快照（M2，依供應商付款條件推算，可逐單修改）
  due_date_estimated INTEGER NOT NULL DEFAULT 0 CHECK (due_date_estimated IN (0, 1)),  -- 1=遷移推算值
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
                               CHECK (price_unit IN ('pcs')),  -- 進貨只能進零件（Sprint 7 SET-8）
  unit_price_twd       INTEGER NOT NULL,                            -- 未稅單價（台幣分，依 price_unit）
  amount_twd           INTEGER NOT NULL,                            -- 未稅小計（台幣分）
  landed_unit_cost_milli INTEGER NOT NULL,                            -- 分攤後每「個」到岸成本（毫分）
  note                 TEXT
);

-- ─────────────────────────────── 銷貨 ───────────────────────────────

CREATE TABLE IF NOT EXISTS sales (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no       TEXT    NOT NULL UNIQUE,
  source_doc_no TEXT,
  customer_id  INTEGER NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  date         TEXT    NOT NULL,
  due_date     TEXT,  -- 到期日快照（M2，依客戶付款條件推算，可逐單修改）
  due_date_estimated INTEGER NOT NULL DEFAULT 0 CHECK (due_date_estimated IN (0, 1)),  -- 1=遷移推算值
  tax_rate     REAL    NOT NULL DEFAULT 0.05 CHECK (tax_rate >= 0),
  subtotal_twd INTEGER NOT NULL DEFAULT 0,  -- 未稅合計（台幣分）
  tax_twd      INTEGER NOT NULL DEFAULT 0,  -- 稅額（台幣分）
  total_twd    INTEGER NOT NULL DEFAULT 0,  -- 含稅合計（台幣分）
  cost_twd     INTEGER NOT NULL DEFAULT 0,  -- 銷貨成本（台幣分），銷貨時 avg_cost 快照加總
  paid         INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  paid_amount_twd INTEGER NOT NULL DEFAULT 0 CHECK (paid_amount_twd >= 0),  -- 已收金額快取（分，D10）
  paid_at      TEXT,
  invoice_no   TEXT,  -- 發票號碼（Sprint 6 登錄勾稽；舊庫由遷移補欄位）
  invoice_date TEXT,
  invoice_status TEXT  NOT NULL DEFAULT 'not_issued'
                       CHECK (invoice_status IN ('not_issued', 'issued', 'void')),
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
                         CHECK (price_unit IN ('pcs', 'set')),  -- set 明細 qty 為組數，組成快照見 sale_item_components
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
  unit_cost_milli  INTEGER CHECK (unit_cost_milli >= 0),
  reason         TEXT    NOT NULL CHECK (reason IN ('opening', 'count', 'correction', 'damage', 'loss', 'other')),
  note           TEXT,
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((qty_delta > 0 AND unit_cost_milli IS NOT NULL) OR (qty_delta < 0 AND unit_cost_milli IS NULL))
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
  method      TEXT,  -- 結構化方式代碼 transfer/cash/check/other（M2；舊自由文字保留原值）
  check_no    TEXT,  -- 支票票號（method=check 必填）
  check_due_date TEXT,  -- 支票到期日
  check_cleared INTEGER NOT NULL DEFAULT 0 CHECK (check_cleared IN (0, 1)),  -- 支票已兌現標記
  check_bounced INTEGER NOT NULL DEFAULT 0 CHECK (check_bounced IN (0, 1)),  -- SCHEMA v16：支票跳票/退票標記（付款失效回沖應收，紀錄留痕）
  check_bounced_at TEXT,  -- 跳票日期 YYYY-MM-DD
  check_bounce_note TEXT,  -- 跳票原因備註
  note        TEXT,
  statement_id INTEGER,  -- SCHEMA v15：對帳單結清自動付款的來源對帳單 id（手動付款為 NULL，作廢只刪此欄位指向者，不以備註文字比對）
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_payments_doc ON payments (doc_type, doc_id);
-- idx_payments_statement 由 migrateV15 建立（舊版 payments 表尚無 statement_id 欄，
-- schema.sql 先行執行時在此建索引會失敗）。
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
  qty            REAL    NOT NULL CHECK (qty > 0),  -- 數量（part 為個、set 為組）
  price_unit     TEXT    NOT NULL DEFAULT 'pcs'
                     CHECK (price_unit IN ('pcs', 'set')),
  unit_price_twd INTEGER NOT NULL,  -- 未稅單價（分，依 price_unit）
  amount_twd     INTEGER NOT NULL,  -- 未稅小計（分）
  unit_cost_milli  INTEGER NOT NULL DEFAULT 0,  -- 每「個」成本快照（毫分）
  cost_twd       INTEGER NOT NULL DEFAULT 0,  -- 本行成本快照（分）
  note           TEXT
);
CREATE INDEX IF NOT EXISTS idx_returns_type_date ON returns (type, date);
CREATE INDEX IF NOT EXISTS idx_returns_party ON returns (type, party_id, date);
CREATE INDEX IF NOT EXISTS idx_returns_original ON returns (type, original_doc_id);
CREATE INDEX IF NOT EXISTS idx_return_items_product_id ON return_items (product_id);
CREATE INDEX IF NOT EXISTS idx_return_items_return_id ON return_items (return_id);

-- Sprint 7（SCHEMA v11）：set 套件組成、銷貨／退貨組成快照、客戶別價格。
CREATE TABLE IF NOT EXISTS set_components (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  set_product_id       INTEGER NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  component_product_id INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  qty_per_set          REAL    NOT NULL CHECK (qty_per_set > 0),  -- 每組用量（個，支援千分位小數）
  UNIQUE (set_product_id, component_product_id),
  CHECK (set_product_id != component_product_id)
);
CREATE INDEX IF NOT EXISTS idx_set_components_set ON set_components (set_product_id);
CREATE INDEX IF NOT EXISTS idx_set_components_component ON set_components (component_product_id);

CREATE TABLE IF NOT EXISTS sale_item_components (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_item_id         INTEGER NOT NULL REFERENCES sale_items (id) ON DELETE CASCADE,
  component_product_id INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  qty_per_set          REAL    NOT NULL CHECK (qty_per_set > 0),
  unit_cost_milli        INTEGER NOT NULL DEFAULT 0 CHECK (unit_cost_milli >= 0),  -- 零件平均成本快照（毫分/個，重播更新）
  cost_twd             INTEGER NOT NULL DEFAULT 0,  -- 本零件成本小計（分）
  UNIQUE (sale_item_id, component_product_id)
);
CREATE INDEX IF NOT EXISTS idx_sale_item_components_item ON sale_item_components (sale_item_id);
CREATE INDEX IF NOT EXISTS idx_sale_item_components_product ON sale_item_components (component_product_id);

CREATE TABLE IF NOT EXISTS return_item_components (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  return_item_id       INTEGER NOT NULL REFERENCES return_items (id) ON DELETE CASCADE,
  component_product_id INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  qty_per_set          REAL    NOT NULL CHECK (qty_per_set > 0),
  unit_cost_milli        INTEGER NOT NULL DEFAULT 0 CHECK (unit_cost_milli >= 0),  -- 原銷貨快照成本（毫分/個）
  cost_twd             INTEGER NOT NULL DEFAULT 0,
  UNIQUE (return_item_id, component_product_id)
);
CREATE INDEX IF NOT EXISTS idx_return_item_components_item ON return_item_components (return_item_id);
CREATE INDEX IF NOT EXISTS idx_return_item_components_product ON return_item_components (component_product_id);

CREATE TABLE IF NOT EXISTS customer_prices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  product_id  INTEGER NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  price_twd   INTEGER NOT NULL CHECK (price_twd >= 0),  -- 售價（分，pcs 每個／set 每組）
  effective_from TEXT NOT NULL DEFAULT (date('now', '+8 hours')),  -- 生效日期（F4，Asia/Taipei；可未來預告調價）
  note        TEXT,
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (customer_id, product_id, effective_from)
);
CREATE INDEX IF NOT EXISTS idx_customer_prices_customer ON customer_prices (customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_prices_product ON customer_prices (product_id);

-- Sprint 10（SCHEMA v12，F4）：客戶別價格變更歷史（新增／修改／刪除全留痕，不可刪歷史）。
-- customer_id/product_id 不設外鍵：主檔刪除後歷史仍保留（名稱快照一併保存）。
CREATE TABLE IF NOT EXISTS customer_price_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id   INTEGER NOT NULL,
  product_id    INTEGER NOT NULL,
  customer_name TEXT,
  product_name  TEXT,
  action        TEXT    NOT NULL CHECK (action IN ('create', 'update', 'delete', 'migration')),
  old_price_twd INTEGER CHECK (old_price_twd IS NULL OR old_price_twd >= 0),
  new_price_twd INTEGER CHECK (new_price_twd IS NULL OR new_price_twd >= 0),
  effective_from TEXT   NOT NULL,
  note          TEXT,
  changed_by    INTEGER,  -- users.id；遷移／系統為 NULL
  changed_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_customer_price_history_customer
  ON customer_price_history (customer_id, changed_at, id);
CREATE INDEX IF NOT EXISTS idx_customer_price_history_product
  ON customer_price_history (product_id, changed_at, id);

-- Sprint 11（SCHEMA v13，F5）：單據附件中繼資料。實體檔存 data/attachments/
-- （stored_name 為系統產生檔名，與原檔名脫鉤）；備份改 DB+附件打包 zip。
-- doc_type/doc_id 多型指向 purchases/sales/returns，不設外鍵，應用層驗證單據存在，
-- 單據刪除時同交易刪除附件紀錄並清除實體檔。reader 完全不可見（API 層遮蔽）。
CREATE TABLE IF NOT EXISTS attachments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_type      TEXT    NOT NULL CHECK (doc_type IN ('purchase', 'sale', 'return')),
  doc_id        INTEGER NOT NULL,
  original_name TEXT    NOT NULL,  -- 使用者原檔名（消毒後，僅顯示/下載用）
  stored_name   TEXT    NOT NULL UNIQUE,  -- 系統產生實體檔名
  mime          TEXT    NOT NULL CHECK (mime IN ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes    INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
  sha256        TEXT    NOT NULL,
  uploaded_by   INTEGER REFERENCES users (id) ON DELETE SET NULL,
  uploaded_by_name TEXT,  -- 上傳者帳號快照（使用者刪除後仍可追溯）
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_attachments_doc ON attachments (doc_type, doc_id, id);
