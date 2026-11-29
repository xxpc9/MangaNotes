@echo off
setlocal
rem Runs the backend command line with the project's own Python and in-folder caches.
rem Settings made here end when the command ends (setlocal).
rem Example:  mn detect ..\samples\page.jpg --show
call "%~dp0env.bat" || exit /b 1
set "PYTHONPATH=%MN_BACKEND%"
"%MN_BACKEND%\.venv\Scripts\python.exe" -m app.cli %*
