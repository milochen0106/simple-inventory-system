# 專案：簡易進銷存系統

- **類型**：`build`
- **狀態**：`active`
- **主力工具**：OpenCode / Codex
- **啟用技能**：`systematic-debugging`、`verification-before-completion`、`git-workflow-and-versioning`

> 全域規則仍以 `C:\Users\milo\home\AGENTS.md` 為唯一來源；本檔只記錄本專案專屬事項。

## 版本規則（強制）

**每一次更新（任何程式、UI、文件變更）都必須提升版本號並同步更新以下位置：**

| 位置 | 內容 |
|---|---|
| `public/app.js` | 側邊欄頁尾版本字串（例：`v1.3.0 離線版`） |
| `使用說明.txt` | 「版本資訊」章節的版本號 |
| `README.md` | 標題下的「目前版本」 |
| `CHANGELOG.md` | 新增該版本條目（Added / Changed / Fixed） |

- 語意化版本： bug 修正 → `PATCH`；新增功能 → `MINOR`；不相容變更 → `MAJOR`。
- 升版與功能修正應分開 commit；完成後建立並推送 annotated tag（`vX.Y.Z`）。

## 開發約定

- 只用 Node.js 內建模組，維持零 npm 依賴。
- 金額帳一律以整數「分」儲存；單位成本（平均／到岸／銷退快照／set 組成本）以整數「毫分」儲存（1 毫分 = 0.001 分，欄位名 `*_milli`），成本彙總時才 half-up 至分，單位成本顯示 NT$ 小數 4 位。
- 修改後必須通過 `runtime\node.exe --test` 全測試，再用瀏覽器實際驗證頁面無 console 錯誤。
- 資料庫檔案與 `data-backup/` 不進版本控制。
