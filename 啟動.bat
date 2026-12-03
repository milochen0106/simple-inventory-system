@echo off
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
