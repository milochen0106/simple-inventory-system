@echo off
cd /d "%~dp0"
if exist "runtime\node.exe" goto run
where node >nul 2>nul
if errorlevel 1 goto noruntime
node server.mjs
goto end
:run
"runtime\node.exe" server.mjs
goto end
:noruntime
echo Cannot find the bundled runtime.
echo Please make sure the "runtime" folder is next to this file.
echo See 使用說明.txt  (use Notepad if characters look wrong)
pause
:end
