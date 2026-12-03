@echo off
if exist "runtime\node.exe" (
    "runtime\node.exe" server.mjs
) else (
    where node >nul 2>nul
    if errorlevel 1 (
        echo Cannot find the bundled runtime.
        echo Please make sure the runtime folder is next to this file.
        echo See 使用說明.txt (use Notepad if characters look wrong)
        pause
        exit /b 1
    ) else (
        node server.mjs
    )
)
