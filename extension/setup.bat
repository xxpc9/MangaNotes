@echo off
setlocal EnableExtensions
rem Manga Notes extension setup. Everything it creates stays inside this project:
rem   extension\node_modules\  extension\.cache\  .scratch\tmp\
rem Needs the portable Node in extension\tools\node\ (downloaded by hand).
rem The first run writes package-lock.json; later runs install exactly what it lists (npm ci).

rem Double-clicked (Windows starts it with "cmd /c <this file>"): wait for a key at the end, so the result can be read.
set "MN_PAUSE="
if not defined MN_NO_PAUSE echo %cmdcmdline% | find /i "%~f0" >nul && set "MN_PAUSE=1"

call "%~dp0env.bat" || goto :fail
cd /d "%MN_EXT%"

echo Node:
node --version || goto :fail

if exist package-lock.json (
  echo [1/2] Installing the packages listed in package-lock.json
  call npm ci || goto :fail
) else (
  echo [1/2] Installing packages and writing package-lock.json
  call npm install || goto :fail
)

rem esbuild's install script is skipped (ignore-scripts); check that it finds its binary anyway
echo [2/2] Checking the tools
node node_modules\esbuild\bin\esbuild --version || goto :fail
node node_modules\typescript\bin\tsc --version || goto :fail

echo.
echo Setup complete.
set "RC=0"
goto :end

:fail
echo.
echo Setup stopped. Nothing outside the project folder was changed.
set "RC=1"

:end
if defined MN_PAUSE pause
exit /b %RC%
