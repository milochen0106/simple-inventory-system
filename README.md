# 簡易進銷存系統 (Simple Inventory System)

**目前版本：v1.18.4**

A single-user, offline, portable inventory/purchasing/sales system for Taiwanese rubber-seal traders, replacing paper-based monthly reconciliation (對帳).

## Features

- **Products**: name, spec (e.g. `UN 27*35*5`), material (NBR/FKM/Silicone/EPDM/PU), note, stock + safety stock; product type part/set — a set defines component parts with qty-per-set, holds no stock and cannot be purchased, shows buildable quantity; selling sets deducts components (per-sale component snapshot, temporary adjustment allowed), returning sets restores components. Customer-specific sale prices (set and pcs) auto-fill on sales with manual override. `100pcs` pricing removed in v1.13.0 (schema v11): documents containing 100pcs lines are deleted during migration after automatic backup, with a deletion list at `backups/migration-v11-deletions-*.json` and `GET /api/migrations/v11/deletions`
- **Purchases**: TWD pricing (convert foreign-currency prices yourself; optional source-currency memo fields record the original currency/amount/rate without affecting calculations), overseas/local import mode (overseas forces tax rate and tax-in-cost to zero server-side), customs duty + freight included in total cost, auto-increase stock, query historical prices by supplier/date
- **Sales**: Auto-decrease stock with insufficient-stock warning, query historical sale prices by customer/date
- **Inventory costing**: Moving average is replayed by effective document date; backdated edits recompute later sale costs, while locked statement periods are protected
- **Opening stock & stocktakes**: Dated inventory adjustments replay with weighted-average costs and retain an audit trail
- **Audit & statements**: Before/after audit history and immutable issued statement snapshots
- **Backup recovery**: Validated restore of zip bundles (database + attachments, SHA256-verified) or legacy `.db` backups, automatic pre-restore backup, and backup-first reset
- **CSV workflows**: Preview and import/export masters and item-level purchase/sales documents with source-document deduplication
- **Returns & allowances**: sales/purchase returns linked to original documents, cumulative quantity checks, offset/refund/pending settlement, allowance number backfill, stock and moving-average cost replay
- **Invoice recording**: sales invoice number/date/status (not issued/issued/void) with format and uniqueness checks and an unissued filter; supplier invoice number/date on purchases; three-section invoice summary CSV for the accountant (invoices are issued by the accountant, not integrated)
- **Tax ID validation**: customer/supplier unified business numbers checked with the MOF checksum (blank allowed; legacy invalid values only checked when changed)
- **Tax**: 5% default, auto-compute untaxed/tax/gross, reverse-derive untaxed from gross
- **Monthly close**: 25th of each month (e.g. November = 10/26–11/25), auto-suggested, manually editable
- **Internal controls (v1.15.0)**: anomaly alerts on create/edit (future date, backdated before current period, zero-amount sale, below-cost incl. set kit cost, local purchase with customs duty, payment without method) — API returns 409 `ANOMALY_CONFIRM_REQUIRED`, resubmit with required `anomaly_note`, recorded in audit; period close (admin, default previous period-end 25th) blocks create/edit/delete of purchases/sales/returns/adjustments/payments on or before the close date, unlock requires a reason, both audited
- **Closing reports (v1.15.0)**: payments summary (by party/method + entries, reconciled to `payments`), inventory valuation (stock × average cost; set buildable qty/kit cost shown for reference, excluded from total), inventory flow summary (period purchase/sale/return/adjustment net amounts and quantities, per product) — all with CSV export and reader masking of supplier payments/costs
- **Price history, due dates & credit alerts (v1.16.0, schema v12)**: customer prices carry `effective_from` (default today Asia/Taipei, future-dated changes allowed); sales price by document date with source label (customer/default/manual); full price-change history (create/update/delete, undeletable) on product and customer detail. Structured payment terms per customer/supplier (monthly with cutoff day, default 25, due next month-end by default / prepaid / custom days), `due_date` snapshot on each sale/purchase with audited per-document override, aging by due date (not-due/overdue 1–30/31–60/61–90/90+) with document-date toggle and reconciling totals, structured payment methods (transfer/cash/check/other + check number/due date/cleared marking) and uncleared-check filter in closing reports; legacy documents backfilled with estimated due dates. Customer credit limit (0/blank = unlimited): sale create/edit warns 409 with required note when unpaid + this document exceeds the limit or overdue unpaid exists — never hard-blocks, always audited; dashboard/customer list show usage and overdue; reader masking for limits and price history
- **Attachments & document printing (v1.17.0, schema v13)**: purchase/sale/return documents carry attachments (invoice scans, signed delivery notes, quotations; PDF/JPG/PNG, 10 MB each) stored under `data/attachments/` with original name, size, SHA256, uploader and time recorded; admin/operator upload and download, delete is admin-only and audited, reader cannot see attachments at all (API 403, nothing in document payloads). Backups (auto/manual/download/pre-restore/pre-migration) are now zip bundles containing the SQLite snapshot, all attachments and a `manifest.json` SHA256 list; restore verifies every file and restores attachments together, and still accepts legacy plain `.db` backups (which contain no attachments — current attachments are cleared, with the pre-restore zip kept for recovery). A4 delivery-note (sale) and purchase-document printing with company header, party, line items (optional set-component expansion), net/tax/gross, note and signature lines; print data is whitelist-built and never contains cost/allocation fields; purchase printing is admin/operator only
- **Milli-cent unit cost (v1.18.0, schema v14)**: unit costs (moving average, landed cost, sale/return snapshots, set kit cost, inventory adjustments) are stored as integer milli-cents (1 milli = 0.001 cent = NT$0.00001, columns renamed `*_twd` → `*_milli`) so a 5,062.5-cent or NT$0.3040 unit cost is kept exactly instead of being rounded to whole cents; the money ledger (receivables/payables, document amounts, tax, aggregated COGS and valuation) stays integer cents, with cost aggregation half-up to cents per line/product. Unit costs display as NT$ with 4 decimals (e.g. NT$50.6250, NT$0.3040); stocktake/opening adjustment entry accepts NT$ decimals. Migration v13→v14 renames the six unit-cost columns and multiplies by 1000 exactly inside the migration transaction (pre-migration zip backup first; overflow or mixed-unit columns abort and roll back), leaving stock quantities and inventory totals unchanged. Below-cost alerts compare in milli, so selling at 30 cents against a 30.4-cent cost now warns
- **Suppliers**: prepaid (pay-on-order) or monthly; customers monthly
- **Monthly statements**: own period summary, supplier payable statement, customer receivable statement, line-item detail with net/tax/gross totals
- **Supplier/customer/product detail pages** with history, cumulative amounts, unpaid/receivable
- **UI**: Clean, large fonts, left nav, CRUD + search (demo data is opt-in only, see below)

## 示範資料（Sprint 1 D2）

啟動伺服器**不會**自動灌入示範資料；全新資料庫一開始是空的。

- **灌入（唯一 opt-in 形式）**：`SEED_DEMO=1 node scripts/seed-demo.mjs`（可指定資料庫檔案路徑作為參數，預設 `data/inventory.db`）。未帶 `SEED_DEMO=1` 時指令拒絕執行；資料庫已含示範資料時也會拒絕，需先清除。
- **識別**：灌入時把各表 id 寫入設定 `demo_seed_ids`；舊版只有 `demo_seeded` 標記的資料庫，改以固定識別清單（示範商品／往來名稱與 2026-10-01～2026-11-25 單據）重建。偵測以實際找到的示範列為準。
- **啟動警示**：資料庫仍含示範資料時，每次啟動都會在 console 印出示範筆數與已開立示範對帳單的往來對象／期間；總覽頁亦顯示同樣警示。
- **清除**：`node scripts/clear-seed.mjs`（可指定資料庫檔案與 `--backup-dir=`）。流程為先備份（備份失敗即中止，不刪任何資料）→ 混雜保護檢查 → 僅刪除可識別的示範列，並輸出清除報告（每表刪除筆數、受影響期間、清除後庫存差異）。若示範商品已被真實單據引用，或真實單據落在示範往來對象的已開立帳單期間內，清除會回 409 `SEED_DATA_PRESENT` 並列出阻擋原因，不刪除任何資料；此時請改將示範商品停用。

## 商品 SKU 與主檔去重（Sprint 1 D7）

- **SKU**：3–32 字元，僅英文字母、數字與連字號，儲存時轉大寫；格式不符回 400 `SKU_INVALID`，重複回 409 `SKU_DUPLICATE`。建立時留空會自動產生 `SKU-000001` 起的流水號（D7-T4 決策：留空自動產生，而非回 `SKU_REQUIRED`）。
- **條碼**：唯一，允許多個 NULL；留空即 NULL。
- **正規化鍵**：`(品名，規格，材質)` 經全半形統一、連續空白合併、大小寫不敏感後比對，原始值原樣儲存。應用層先擋（409 `PRODUCT_DUPLICATE`，回應含既有商品 SKU 與品名），資料庫唯一索引（僅啟用中商品）為最後防線。
- **SKU 不可變**：已有進貨／銷貨／庫存調整紀錄的商品，SKU 不可變更；無紀錄者可變更（寫入稽核）。
- **CSV 匯入**：商品以 SKU 為主鍵，SKU 缺失時才以正規化鍵判斷；進銷貨明細可用 `product_sku` 欄位指定商品。匯出商品 CSV 含 `sku`、`barcode` 欄位。
- **既有重複**：以 `GET /api/products/duplicates` 取得重複群組清單人工確認後，以 `POST /api/products/merge`（`{ master_id, duplicate_ids }`）合併。合併時全部明細改指主檔，被合併商品停用並備註「已合併至 SKU：X」，絕不直接刪除；合併後重播庫存，全庫總數量必須守恆，平均成本差異列入合併報告（亦寫入稽核紀錄）。主檔選擇優先順序：已有 SKU 者優先，其次交易筆數多者，再其次最早建立者。
- **遷移**：既有資料庫升級至結構版本 5 時自動備份（`backups/`），回填 SKU 與正規化鍵；若仍有重複主檔，唯一索引暫緩建立並以設定 `duplicate_products_pending` 留待人工合併，合併完成後補建。

## 庫存調整期間鎖定（Sprint 1 D5）

- 新增／修改／刪除庫存調整時，一律在交易內、寫入前檢查調整日期的期間；修改時雙向檢查原日期與新日期的期間。
- 庫存調整沒有往來對象，採嚴格規則（D5-5）：調整日期落在「任一」已開立／已付款對帳單的期間內即視為鎖定，不分客戶／供應商。鎖定判斷只看期間，不看該筆調整是否改變平均成本——負調整亦同。
- 拒絕時回 409 `PERIOD_LOCKED`，訊息與回應 details 含鎖定起訖期間（每月 26 日至次月 25 日）、鎖定帳單單號與狀態；拒絕嘗試會寫入 `audit_log`（action `reject`，含調整內容、目標期間與鎖定來源）。
- 合法更正路徑（D5-7）：在目前未鎖定的期間新增一筆原因為 `correction` 的調整，並於備註註明原調整單號；沒有強制解鎖後門。

## 身分驗證與角色（Sprint 2 D1）

- **首次設定**：全新（或重建空白後）的資料庫第一次開啟時顯示設定頁，建立第一位管理者帳號（帳號 1–32 字元、不含空白，儲存時轉小寫；密碼至少 8 字元）。設定完成自動登入，之後不再出現設定頁。
- **登入**：帳號不分大小寫；登入成功發放 HttpOnly 工作階段 Cookie（`SameSite=Lax`）。閒置 **8 小時**或自登入起 **24 小時**後須重新登入（滑動續期：有操作時自動延長閒置期限，但不超過 24 小時絕對上限）。
- **角色**：
  - **管理者**：全部功能，含使用者管理、備份匯出／還原、系統設定。
  - **操作者**：日常進銷貨、收付款、建對帳單與查詢；不可刪除主檔／單據／庫存調整／客戶別價格、不可編輯庫存調整、不可 CSV 匯入、不可管理使用者、不可匯出／還原備份、不可修改系統設定。
  - **唯讀**：只能查詢，不可寫入；成本欄位遮蔽為「—」：平均成本、進貨單價、關稅、運費、總成本、毛利、利潤率等；客戶／供應商個資（聯絡人、電話、手機、傳真、地址、統編）亦遮蔽且不參與搜尋比對，CSV 全量匯出限管理者／操作者。
- **密碼規則**：密碼以 scrypt（N=16384、r=8、p=1）加鹽雜湊儲存，零 npm 依賴。自行變更密碼後，該帳號的其他工作階段全部失效，當次登入保留。
- **重設密碼**：僅管理者可重設（設定頁 → 使用者管理）。重設後發放一組臨時密碼（只顯示一次）；使用臨時密碼登入後，必須先變更密碼才能使用其他功能。
- **鎖定**：連續 **5 次**登入失敗，帳號鎖定 **15 分鐘**；管理者可在設定頁手動解鎖。唯一管理者被鎖或忘記密碼時，以本機指令碼處理（見下）；失敗次數與鎖定狀態寫入稽核紀錄。
- **本機解鎖／重設**（只能在裝有資料庫的本機執行，等同實體存取）：
  ```bash
  node scripts/unlock-admin.mjs --list                          # 列出帳號與鎖定狀態
  node scripts/unlock-admin.mjs <帳號>                          # 解鎖
  node scripts/unlock-admin.mjs <帳號> --reset-password          # 解鎖並印出一次性臨時密碼
  node scripts/unlock-admin.mjs <帳號> --db <資料庫路徑>         # 指定資料庫（預設 data/inventory.db）
  ```
- **稽核**：所有操作紀錄（`audit_log`）記下操作者帳號；D1 之前的舊紀錄 `user_id` 為空，保留原樣。未登入的請求不寫入稽核（避免前端探測灌爆紀錄），權限不足的拒絕會寫入。
- **備份**：備份 zip 未加密，內含使用者密碼雜湊與 session 雜湊，故備份匯出與還原皆限管理者，備份檔須比照機密保管；SHA256 清單僅防意外損壞、不防竄改，只可還原可信來源的備份。還原後全部 session 撤銷（須重新登入），備份相關設定保留現行值。遷移前/還原前/重設前回復點為獨立前綴與保留池，不被一般備份清理刪除。重建空白資料庫會一併清除帳號，系統回到首次設定。

## Architecture

- **Zero npm dependencies**: Node.js built-in `node:sqlite` + `node:http` only
- **Frontend**: Vanilla ES modules, no build step
- **Portability**: Ship `runtime/node.exe` (~98.9 MB) in-project; no install, no admin rights, no registry/AppData writes
- **Weighted moving average costing**: purchases update `products.avg_cost_milli` (milli-cents) and `stock_qty`; sales record COGS as `qty × avg_cost_milli ÷ 1000` half-up to cents at sale time
- **Money ledger stored as integer cents (分), unit costs as integer milli-cents (毫分)**; amount display divides by 100, unit-cost display shows NT$ with 4 decimals
- **Non-negative stock**: `products.stock_qty` has `CHECK (stock_qty >= 0)`; if replay finds a shortage, the whole document operation rolls back and returns `CONFLICT`
- **Quantity precision**: quantities accept at most 3 decimal places; internally they accumulate as integer thousandths (`qtyMilli`); more than 3 decimals is rejected, never silently rounded
- **Exact money arithmetic**: `tax_rate` and quantities are stored as REAL, but every money multiplication and division goes through the exact-decimal helpers in `shared/domain.mjs` (`mulHalfUp`, `divHalfUp`, `lineAmount`, `taxOf`, `netFromGross`, `apportion`), never float multiplication. All amounts are TWD cents; supplier payable is the document `total_twd`

## Quick Start

### Option A: Portable (recommended)
1. Run `scripts/make-runtime.ps1` to copy `node.exe` to `runtime/`
2. Double-click `啟動.bat`
3. Browser opens at `http://127.0.0.1:3847/`

### Option B: With Node.js installed
```bash
node server.mjs
```
Then open `http://127.0.0.1:3847/`

## Project Structure

```
.
├── 啟動.bat              # Portable launcher (batch)
├── 使用說明.txt           # User manual (Traditional Chinese)
├── README.md             # This file
├── server.mjs            # HTTP server entry point
├── src/
│   ├── db.mjs            # SQLite connection, migration, transactions
│   ├── auth.mjs          # scrypt password hashing, sessions, user management
│   ├── auth-context.mjs  # AsyncLocalStorage: current user for audit logging
│   ├── errors.mjs        # AppError class
│   ├── schema.sql        # Database schema
│   ├── backup.mjs        # Database backup (VACUUM INTO) + prune
│   ├── repo/             # Data access layer
│   │   ├── products.mjs
│   │   ├── parties.mjs   # suppliers & customers
│   │   ├── purchases.mjs
│   │   ├── sales.mjs     # moving-average COGS + stock deduction
│   │   ├── inventory.mjs # replay stock, average cost and COGS in effective order
│   │   ├── statements.mjs # monthly statements + period locking
│   │   ├── inventory-adjustments.mjs # opening stock and stocktake movements
│   │   └── stats.mjs     # dashboard, product history, party ledger
│   └── http/
│       ├── router.mjs    # minimal HTTP router
│       ├── auth-routes.mjs # auth endpoints + login/setup/session/user APIs
│       └── routes.mjs    # REST API endpoints
├── shared/
│   └── domain.mjs        # shared money/tax/period calculations (Node + browser)
├── public/               # Frontend (served statically)
│   ├── app.js            # SPA router + view mounting
│   ├── app.css           # design tokens + styles
│   ├── print.css         # print layout (A4)
│   ├── index.html
│   ├── lib/
│   │   ├── api.mjs       # fetch wrapper
│   │   └── dom.mjs       # DOM helpers (el, parseHash, money)
│   └── views/
│       ├── _party.js
│       ├── dashboard.js
│       ├── products.js
│       ├── purchases.js
│       ├── sales.js
│       ├── suppliers.js
│       ├── customers.js
│       ├── statements.js
│       └── settings.js
├── data/                 # SQLite database (created on first run)
├── backups/              # Database backups
├── runtime/              # node.exe (copied by make-runtime.ps1)
├── scripts/
│   ├── make-runtime.ps1  # Copy node.exe to runtime/
│   ├── audit-money.mjs   # Read-only payable audit for backup copies
│   └── unlock-admin.mjs  # Local unlock / password-reset CLI (D1)
└── test/                 # Node.js built-in tests (node --test test/)
```

## Development

### Run tests
```bash
node --test test/
```

### Start server
```bash
node server.mjs
```

### Create runtime bundle
```powershell
powershell -ExecutionPolicy Bypass -File scripts/make-runtime.ps1
```

## Auditing payable differences

Run the read-only audit against a backup copy, not a live database:

```bash
node scripts/audit-money.mjs path/to/backup.db
```

It reconciles every purchase header (`subtotal_twd + tax_twd = total_twd`) and item sum (`Σ amount_twd = subtotal_twd`), prints every inconsistent purchase, and ends with the number of differences and the total difference in cents. Rows covered by an `issued` or `paid` supplier statement are marked as snapshot-protected: the issued snapshot is not rewritten. The script only runs `SELECT`s and does not modify the database file; because the database is in WAL mode, opening it may still create or update `-shm` / `-wal` sidecars, hence the backup-copy warning.

## Known Limitations

- Unit costs are stored as integer milli-cents (0.001 cent), so COGS/valuation drift from unit-cost rounding is at most about 0.0005 cent × quantity plus the final half-up to cents per aggregated line/product. Amounts themselves are exact. (Before v1.18.0 unit costs were integer cents and could drift up to about 0.5 cent × quantity.)

## Design Decisions

- **Money as integer cents, unit costs as integer milli-cents**: Avoids floating-point errors; amounts display divided by 100, unit costs as NT$ with 4 decimals
- **Weighted moving average costing**: after a document is created or deleted, or edited in a way that changes its date, items or cost inputs (including backdated edits), `src/repo/inventory.mjs` replays every movement in effective order and rewrites `products.stock_qty`, `products.avg_cost_milli` and the COGS snapshot of each affected sale. Replay order is date, created time, type (`purchase` → `adjustment` → `sale`), document id, item id. Sale header-only edits that change neither the items nor the date (for example note, paid flag or tax rate) do not trigger a replay, so existing cost snapshots are kept; purchase edits trigger a replay when the date, import mode, tax, fees or items change (`updatePurchase`).
- **TWD-only pricing**: foreign-currency conversion happens before entry; the optional source-currency memo fields preserve the original currency, amount and rate for traceability without affecting amounts
- **Monthly accounting period**: 26th–25th, not calendar month
- **Statement locking**: `issued` and `paid` statements lock the period; must void before editing
- **Stock on products**: `stock_qty` and `avg_cost_milli` live on `products`; no legacy lot/allocation tables

## License

Internal use only.
