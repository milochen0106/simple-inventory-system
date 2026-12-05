@echo off
:: Simple Inventory System Startup Script (v1.5.0)
:: This script does NOT delete or modify the database file.

cd /d "%~dp0"

echo Starting Simple Inventory System...
echo.

:: Check bundled runtime first
if exist "runtime\node.exe" (
    echo Using bundled runtime: runtime\node.exe
    "runtime\node.exe" server.mjs
    if errorlevel 1 goto server_error
    goto end
)

:: Check system Node.js
where node >nul 2>nul
if errorlevel 1 goto noruntime

echo Using system Node.js
node server.mjs
if errorlevel 1 goto server_error
goto end

:noruntime
echo.
echo Error: Node.js runtime not found.
echo.
echo Solution:
echo 1. Run scripts\make-runtime.ps1 to copy node.exe to runtime/
echo 2. Or install Node.js v22 or above from https://nodejs.org/
echo.
pause
goto end

:server_error
echo.
echo Error: Server failed to start (see error message above).
echo Common causes:
echo - Port 3847 is already in use
echo - Database file is locked by another program
echo - Node.js version too low (requires v22+ for node:sqlite)
echo.
pause

:end
