@echo off
setlocal EnableExtensions
rem Type-checks the TypeScript, then builds dist\firefox and dist\chrome.
rem Usage: build.bat            one build
rem        build.bat --watch    rebuild on every save (no type check; run build.bat once to check types)

rem Double-clicked (Windows starts it with "cmd /c <this file>"): wait for a key at the end, so the result can be read.
set "MN_PAUSE="
if not defined MN_NO_PAUSE echo %cmdcmdline% | find /i "%~f0" >nul && set "MN_PAUSE=1"

call "%~dp0env.bat" || goto :fail
cd /d "%MN_EXT%"

if /i not "%~1"=="--watch" (
  echo Type check
  node node_modules\typescript\bin\tsc -p . || goto :fail
)
node build.mjs %* || goto :fail
set "RC=0"
goto :end

:fail
echo.
echo Build stopped.
set "RC=1"

:end
if defined MN_PAUSE pause
exit /b %RC%
