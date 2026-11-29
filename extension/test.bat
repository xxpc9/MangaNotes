@echo off
setlocal EnableExtensions
rem Runs the extension's unit tests with the portable Node (TypeScript runs directly; no build needed).

call "%~dp0env.bat" || exit /b 1
cd /d "%MN_EXT%"
node --test tests\
