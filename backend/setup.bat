@echo off
setlocal EnableExtensions EnableDelayedExpansion
rem Manga Notes backend setup. Everything it creates stays inside this project:
rem   backend\tools\uv\  backend\.python\  backend\.venv\  backend\.cache\  .scratch\tmp\
rem It never deletes anything. Usage: setup.bat [python-version]   (default 3.14)

rem Double-clicked (Windows starts it with "cmd /c <this file>"): wait for a key at the end, so the result can be read.
set "MN_PAUSE="
if not defined MN_NO_PAUSE echo %cmdcmdline% | find /i "%~f0" >nul && set "MN_PAUSE=1"

call "%~dp0env.bat" || goto :fail
cd /d "%MN_BACKEND%"

set "PYVER=%~1"
if not defined PYVER set "PYVER=3.14"
set "UV_VERSION=0.13.6"
set "UV_ZIP=uv-x86_64-pc-windows-msvc.zip"
set "UV_URL=https://releases.astral.sh/github/uv/releases/download/%UV_VERSION%/%UV_ZIP%"
set "VENV_PY=%MN_BACKEND%\.venv\Scripts\python.exe"
set "PKGS=--torch-backend auto torch torchvision -r requirements.txt"
rem Windows' own curl and tar (Git's tar cannot unpack .zip files)
set "CURL=%SystemRoot%\System32\curl.exe"
set "TAR=%SystemRoot%\System32\tar.exe"

rem 1. uv (standalone binary, checksum-verified). The downloaded zip stays in .scratch\tmp\.
if not exist "%UV_EXE%" (
  echo [1/5] Downloading uv %UV_VERSION%
  "%CURL%" -fL --retry 3 -o "%TEMP%\%UV_ZIP%" "%UV_URL%" || goto :fail
  "%CURL%" -fL --retry 3 -o "%TEMP%\%UV_ZIP%.sha256" "%UV_URL%.sha256" || goto :fail
  set "WANT="
  for /f "usebackq tokens=1" %%H in ("%TEMP%\%UV_ZIP%.sha256") do if not defined WANT set "WANT=%%H"
  set "GOT="
  for /f "skip=1 delims=" %%H in ('certutil -hashfile "%TEMP%\%UV_ZIP%" SHA256') do if not defined GOT set "GOT=%%H"
  set "GOT=!GOT: =!"
  if /i not "!GOT!"=="!WANT!" (
    echo uv checksum mismatch: expected !WANT!, got !GOT!
    goto :fail
  )
  if not exist tools\uv mkdir tools\uv
  "%TAR%" -xf "%TEMP%\%UV_ZIP%" -C tools\uv || goto :fail
  if not exist "%UV_EXE%" (
    echo uv.exe not found after unpacking
    goto :fail
  )
) else (
  echo [1/5] uv already present
)

rem 2. Python inside backend\.python (no shortcuts, no registry entry)
echo [2/5] Installing Python %PYVER% into backend\.python
"%UV_EXE%" python install %PYVER% --no-bin --no-registry || goto :fail

rem 3. Virtual environment
if not exist "%VENV_PY%" (
  echo [3/5] Creating backend\.venv on Python %PYVER%
  "%UV_EXE%" venv .venv --python %PYVER% || goto :fail
) else (
  echo [3/5] backend\.venv already exists
)

rem 4. Dry run: does every package have a ready-made build for this Python?
echo [4/5] Checking that all packages have ready-made builds
"%UV_EXE%" pip install --python "%VENV_PY%" --dry-run --only-binary :all: %PKGS%
if errorlevel 1 (
  echo.
  echo The package check failed. Read the message above:
  echo  - a network error: check the connection and run setup.bat again.
  echo  - a package with no ready-made build for Python %PYVER%: to use Python 3.13 instead,
  echo    delete the folder backend\.venv, then run:  setup.bat 3.13
  goto :fail
)

rem 5. Install (PyTorch picks the CUDA build when an NVIDIA driver is present, else CPU)
echo [5/5] Installing packages
"%UV_EXE%" pip install --python "%VENV_PY%" --only-binary :all: %PKGS% || goto :fail

echo.
echo Setup complete. Python:
"%VENV_PY%" --version
set "RC=0"
goto :end

:fail
echo.
echo Setup stopped. Nothing outside the project folder was changed.
set "RC=1"

:end
if defined MN_PAUSE pause
exit /b %RC%
