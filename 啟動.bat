@echo off
:: 自動檢查並刪除舊資料庫（防止 v1/v2 schema 版本衝突導致啟動失效）
if exist data\inventory.db (
    echo 檢測到舊資料庫，準備刪除以避免版本衝突...
    del data\inventory.db
    del data\inventory.db-shm 2>nul
    del data\inventory.db-wal 2>nul
    echo 已清除舊資料庫
)

if exist "runtime\node.exe" goto runnode
where node >nul 2>nul
if errorlevel 1 goto noruntime
node server.mjs
goto end
:runnode
"runtime\node.exe" server.mjs
goto end
:noruntime
echo Cannot find the bundled runtime.
echo Please make sure the runtime folder is next to this file.
pause
:end
