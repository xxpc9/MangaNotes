@echo off
rem Points every tool's storage at folders inside this project, for the current window only.
rem Nothing here is permanent: no setx, no registry. Called by setup.bat and the run scripts.

set "MN_BACKEND=%~dp0"
set "MN_BACKEND=%MN_BACKEND:~0,-1%"
for %%I in ("%MN_BACKEND%\..") do set "MN_ROOT=%%~fI"

rem uv: its own binary, managed Python, caches and tools all live under backend\
set "UV_EXE=%MN_BACKEND%\tools\uv\uv.exe"
set "UV_NO_CONFIG=1"
set "UV_PYTHON_INSTALL_DIR=%MN_BACKEND%\.python"
set "UV_PYTHON_CACHE_DIR=%MN_BACKEND%\.cache\uv-python"
set "UV_PYTHON_BIN_DIR=%MN_BACKEND%\.python\bin"
set "UV_PYTHON_INSTALL_BIN=0"
set "UV_PYTHON_INSTALL_REGISTRY=0"
set "UV_PYTHON_NO_REGISTRY=1"
set "UV_PYTHON_PREFERENCE=only-managed"
set "UV_PYTHON_DOWNLOADS=manual"
set "UV_CACHE_DIR=%MN_BACKEND%\.cache\uv"
set "UV_TOOL_DIR=%MN_BACKEND%\.cache\uv-tools"
set "UV_TOOL_BIN_DIR=%MN_BACKEND%\.cache\uv-tools\bin"
set "UV_PROJECT_ENVIRONMENT=%MN_BACKEND%\.venv"

rem pip, Hugging Face, PyTorch and the NVIDIA shader cache
set "PIP_CACHE_DIR=%MN_BACKEND%\.cache\pip"
set "HF_HOME=%MN_BACKEND%\.cache\hf"
set "HF_HUB_DISABLE_TELEMETRY=1"
set "TORCH_HOME=%MN_BACKEND%\.cache\torch"
set "XDG_CACHE_HOME=%MN_BACKEND%\.cache\xdg"
set "CUDA_CACHE_PATH=%MN_BACKEND%\.cache\cuda"
set "MPLCONFIGDIR=%MN_BACKEND%\.cache\matplotlib"
set "MPLBACKEND=Agg"

rem Python: ignore user-level site-packages so nothing from the user profile is loaded
set "PYTHONNOUSERSITE=1"
set "PYTHONUTF8=1"

rem Temp files
set "TEMP=%MN_ROOT%\.scratch\tmp"
set "TMP=%MN_ROOT%\.scratch\tmp"

for %%D in ("%MN_BACKEND%\.cache" "%TEMP%") do if not exist "%%~D" mkdir "%%~D"
exit /b 0
