@echo off
:: MILO ERP / Simple Inventory System launcher (v1.13.2)
:: Portable package: uses bundled runtime\node.exe, no install needed.
:: The server opens your browser automatically. Keep this window open
:: while using the system; press Ctrl+C to stop the server.
:: This script does NOT delete or modify the database file.

cd /d "%~dp0"
title MILO ERP v1.13.2

echo Starting MILO ERP v1.13.2...
echo Browser will open automatically at http://127.0.0.1:3847/
echo Keep this window open. Press Ctrl+C to stop.
echo.

if exist "runtime\node.exe" (
    "runtime\node.exe" server.mjs
    if errorlevel 1 goto server_error
    goto end
)

where node >nul 2>nul
if errorlevel 1 goto noruntime

echo Bundled runtime not found, using system Node.js...
node server.mjs
if errorlevel 1 goto server_error
goto end

:noruntime
echo.
echo Error: runtime\node.exe is missing and Node.js is not installed.
echo Please re-extract the full MILO-ERP zip package, or install
echo Node.js v22 or above from https://nodejs.org/
echo.
pause
goto end

:server_error
echo.
echo Error: Server failed to start (see message above).
echo Common causes:
echo - Ports 3847-3866 are all in use
echo - Database file is locked by another program
echo - Antivirus blocked runtime\node.exe
echo.
pause

:end
