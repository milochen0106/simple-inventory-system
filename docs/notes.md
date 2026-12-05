# 專案筆記

## Current State（2026-12-05）

- 版本：**v1.3.0**（已升版，待推送）
- 系統可正常啟動：`啟動.bat` → http://127.0.0.1:3847/
- 測試：`runtime\node.exe --test` 161/161 pass
- 示範資料已重建（8 商品 / 3 供應商 / 5 客戶 / 12 進貨 / 24 銷貨 / 1 對帳單）

## 本次完成

- 修正進貨、銷貨頁面 `fmtTwdMoney is not defined`（補 import）。
- 修正 `4fdd759` 造成的多處 bug：
  - `parties.mjs`：`fax` 參數、`listParties` SQL、`getParty` 參數。
  - `products.js` / `_party.js` / `sales.js`：括號結構與 `stockText`、`fax`。
- 建立版本規則：`AGENTS.md`、`CHANGELOG.md`、版號同步（app.js / README / 使用說明）。

## 決策紀錄

- 2026-12-05：版本由 v1.2.0 → v1.3.0（MINOR），因已合併新功能（缺貨標示、TWD 整數、往來對象期間統計、成本公式 tooltip）。
- 2026-12-05：每更新一次必升版，語意化版本規則寫入 `AGENTS.md`。

## 下一步

- 推送 `main` 與 `v1.3.0` tag 到 GitHub。
- 若要不同內容的示範資料，修改 `src/seed.mjs` 後重建資料庫。
