# TODO — 設計回饋待辦事項 (簡易進銷存系統)

**版本：** v1.4.0 → v1.5.0  
**來源：** 使用者設計回饋（16 項具體意見，共 20 個待辦）  
**狀態：** 全部已完成（需執行測試驗證）

---

## 1. Purchases.js / Sales.js (items 1-14)

| 待辦 | 內容 | 檔案 | 狀態 |
|------|------|------|------|
| - [x] | 1. 銷貨單：在表單標題區顯示單號 (doc_no) | Sales.js | done |
| - [x] | 2. 商品下拉選單：新增搜尋功能 | Purchases.js, Sales.js | done |
| - [x] | 3. 新增單位 "set(每組)" 選項 + 資料庫 schema + PRICE_UNITS | Purchases.js, Sales.js, schema.sql, db.mjs, products.mjs, purchases.mjs, sales.mjs | done |
| - [x] | 4. 供應商下拉選單：新增搜尋功能 | Purchases.js | done |
| - [x] | 5. 海外/本地模式切換（海外：無稅率、有關稅；本地：無關稅、有稅率）+ 付款方式下拉選單 + 稅額計入成本隨模式變更 | Purchases.js | done |
| - [x] | 6. 幣別下拉選單：新增說明 tooltip，用途更明確 | Purchases.js | done |
| - [x] | 7. 標籤隨海外/本地模式及幣別變動（關稅 (TWD)、單價 (CNY)、小計 (CNY/TWD)） | Purchases.js | done |
| - [x] | 8. 修正 "≈ TWD" 標籤（顯示為約台幣換算金額） | Purchases.js | done |
| - [x] | 9. 小計標籤隨幣別變動 | Purchases.js | done |
| - [x] | 10-14. 明細行/標題列/下拉選單/庫存提示排版對齊修正 | app.css, Purchases.js, Sales.js | done |

---

## 2. _party.js (items 15-18)

| 待辦 | 內容 | 檔案 | 狀態 |
|------|------|------|------|
| - [x] | 15. 供應商表格標題列與資料列欄位數對齊 | _party.js | done |
| - [x] | 16. 客戶表格標題列與資料列欄位數對齊 | _party.js | done |
| - [x] | 17. 客戶表格新增「本期收付」標題欄位，與資料列 8 欄對齊 | _party.js | done |
| - [x] | 18. 客戶「本期收/上期未付」儲存格版面清理（flex column，無金額顯示 0） | _party.js | done |

---

## 3. print.css (item 19)

| 待辦 | 內容 | 檔案 | 狀態 |
|------|------|------|------|
| - [x] | 19. 修正列印預覽的對帳單顯示（Windows 印表機可預覽，徽章文字可見） | print.css | done |

---

## 4. settings.js (item 20)

| 待辦 | 內容 | 檔案 | 狀態 |
|------|------|------|------|
| - [x] | 20. 新增產品、進貨、供應商、客戶的 CSV 匯入/匯出功能（含 API endpoint） | settings.js, routes.mjs | done |

---

## 5. 版本升級 (v1.4.0 → v1.5.0)

| 待辦 | 內容 | 檔案 | 狀態 |
|------|------|------|------|
| - [x] | 側邊欄頁尾版本字串 v1.4.0 → v1.5.0 | public/app.js | done |
| - [x] | 標題下「目前版本」 v1.4.0 → v1.5.0 | README.md | done |
| - [x] | 「九、版本資訊」版本號 v1.4.0 → v1.5.0 | 使用說明.txt | done |
| - [x] | 新增 v1.5.0 條目 (Added / Changed / Fixed) | CHANGELOG.md | done |

---

### 版本規則提醒

- bug 修正 → PATCH；新增功能 → MINOR；不相容變更 → MAJOR。
- 升版與功能修正應分開 commit；完成後建立並推送 annotated tag (`vX.Y.Z`)。

---

### 額外修正：啟動.bat 不再自動刪除資料庫

- 啟動.bat 原先每次啟動都會刪除 `data\inventory.db`（為解決 schema 版本衝突而加的臨時措施），導致每次開啟資料皆遺失，且可能因資料庫被鎖定而打不開。
- 已移除該邏輯，資料庫版本遷移由 `db.mjs` `migrate()` 自動處理（v2→v3 會自動重建支援 `set` 單位的表格），無需手動刪除資料庫。
- 每次更新後，啟動.bat 僅負責啟動伺服器，不會刪除或修改任何使用者資料。

---

### 驗證結果（已完成）

- `node --test test/` 全測試：**161/161 通過** (Node.js v26.8.1)
- 瀏覽器實際驗證：需在可用環境中手動確認頁面無 console 錯誤

### 種子數據重新設計（seed.mjs）

- 已刪除所有舊預設資料，重新設計 5 商品、3 供應商、4 客戶、6 進貨、8 銷貨、2 對帳單
- 所有銷售價格皆高於進貨成本，確保毛利為正數
- 涵蓋海外進口（有匯率、關稅）與本土進貨（無關稅、有稅率）兩種模式
- 對應測試 api.test.mjs、seed.test.mjs 已更新以匹配新數據

### Bug 修正：總覽進貨總額單位錯誤（重要）

- 問題：`stats.mjs` 的 `dashboard()` 查詢 `subtotal_cny`（CNY 人民幣分），但 `dashboard.js` 前端用 `twdMoney()` 當作 TWD 顯示，導致進貨總額錯誤（如 NT$13,750 而非正確的 NT$42,940）
- 修正：`stats.mjs` 同時查詢 `total_cost_twd` 作為 `net_twd`；`dashboard.js` 使用 `net_twd` 並正確標示「台幣總成本」
- 對應測試 stats.test.mjs 已更新

### Bug 修正：進貨模式與幣別切換邏輯（重要）

- 問題 1（小計金額不對）：TWD 幣別時 `rowData.unit_price_cny` 錯誤存入總金額而非單價，導致 `buildPurchaseTotals` 重複乘以數量；CNY 幣別同樣問題。已修正為存入單價。
- 問題 2（海外進口不應顯示未稅/稅額/含稅）：海外進口不涉及本地稅率，因此不應顯示未稅、稅額、含稅欄位。`applyImportMode()` 現在會根據進貨模式顯示/隱藏對應的 totals-item；海外進口時隱藏 CNY 未稅/稅額/含稅，只顯示總成本（TWD）；本土進貨時顯示所有欄位。
- 問題 3（本土進貨仍顯示匯率）：本土進貨時隱藏匯率欄位，幣別強制為 TWD。
- 對應測試：全部 161 通過

### Bug 修正：進貨單表單按 Enter 鍵頁面跳掉（重要）

- 問題：在表單輸入框按 Enter 鍵會觸發 `<form>` 的預設提交行為，導致頁面跳轉
- 修正：新增 `blockEnterSubmit()` 輔助函數，為表單中所有輸入框（匯率、稅率、關稅、運費、數量、單價、單位）攔截 Enter 鍵，阻止表單提交，只執行金額重新計算
- 對應測試：全部 161 通過
