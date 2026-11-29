@echo off
rem Points Node and npm at folders inside this project, for the current window only.
rem Nothing here is permanent: no setx, no registry. Called by setup.bat and build.bat.

set "MN_EXT=%~dp0"
set "MN_EXT=%MN_EXT:~0,-1%"
for %%I in ("%MN_EXT%\..") do set "MN_ROOT=%%~fI"

rem Portable Node (extension\tools\node), first on PATH for this window only
set "NODE_DIR=%MN_EXT%\tools\node"
if not exist "%NODE_DIR%\node.exe" (
  echo Node not found at %NODE_DIR%\node.exe
  echo Download the portable Node zip and extract it there first.
  exit /b 1
)
set "PATH=%NODE_DIR%;%PATH%"

rem npm: cache, logs and config files under extension\.cache, never the user profile
set "npm_config_cache=%MN_EXT%\.cache\npm"
set "npm_config_logs_dir=%MN_EXT%\.cache\npm-logs"
set "npm_config_userconfig=%MN_EXT%\.cache\npmrc-user"
set "npm_config_globalconfig=%MN_EXT%\.cache\npmrc-global"
set "npm_config_prefix=%MN_EXT%\.cache\npm-global"
set "npm_config_update_notifier=false"
set "npm_config_fund=false"
set "npm_config_audit=false"
set "npm_config_ignore_scripts=true"

rem Node: no REPL history file in the user profile
set "NODE_REPL_HISTORY="

rem Temp files
set "TEMP=%MN_ROOT%\.scratch\tmp"
set "TMP=%MN_ROOT%\.scratch\tmp"

for %%D in ("%MN_EXT%\.cache" "%TEMP%") do if not exist "%%~D" mkdir "%%~D"
exit /b 0
