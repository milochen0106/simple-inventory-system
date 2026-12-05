# 變更紀錄

本專案採用 [語意化版本](https://semver.org/lang/zh-TW/)：`MAJOR.MINOR.PATCH`。
每次更新都必須升版並在此新增條目（規則見 `AGENTS.md`）。

## [1.3.0] - 2026-12-05

### Added

- 商品列表：庫存為 0 時顯示「缺貨」紅色標示（`isOutOfStock`），與「低於安全庫存」區分。
- 商品詳情：移動平均成本欄位新增公式說明 tooltip。
- 供應商／客戶詳情：新增本期與上期（本月／上月）金額、已收／未收統計。
- TWD 金額一律以整數顯示（千分位、無小數），CNY 金額維持兩位小數。

### Fixed

- 進貨、銷貨頁面 `fmtTwdMoney is not defined`：補上 `shared/domain.mjs` 的 import。
- 供應商／客戶 `createParty` 漏傳 `fax`，導致 `NOT NULL constraint failed: suppliers.payment_type` 無法啟動。
- `listParties` / `getParty` SQL 參數與欄位錯誤（`p*,`、重複月份條件）。
- `updateParty` 未處理 `fax` 欄位。
- `buildPartyRows` 漏傳 `fax`，`buildProductRows` 的 `stockText` 與缺貨顯示重複。
- 商品、供應商、銷貨 views 的括號結構錯誤（`renderProductDetail`、`sectionWithTable`、`renderPartyDetail`、銷貨表單）。
- 啟動腳本 `啟動.bat` 的批次語法與路徑處理。

## [1.2.0] - 2026-12-03

### Added

- 加權移動平均成本（取代 FIFO）：進貨更新 `avg_cost_twd`、銷貨以當下平均成本記 COGS。
- 單號格式改為 `PYYYYMMDD-001` / `SYYYYMMDD-001`。
- 資料庫 schema v2（舊版資料庫需備份後重建）。
- UI/UX 調整、搜尋與欄位優化。
