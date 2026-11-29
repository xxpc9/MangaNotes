# Points every tool's storage at folders inside this project, for the current shell only (Linux and macOS; env.bat on Windows).
# Nothing here is permanent: no shell profile edits, no system packages. Sourced by setup.sh and the run scripts:
#   . "$(dirname "$0")/env.sh"

MN_BACKEND="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
MN_ROOT="$(cd "$MN_BACKEND/.." && pwd)"
export MN_BACKEND MN_ROOT

# uv: its own binary, managed Python, caches and tools all live under backend/
export UV_EXE="$MN_BACKEND/tools/uv/uv"
export UV_NO_CONFIG=1
export UV_PYTHON_INSTALL_DIR="$MN_BACKEND/.python"
export UV_PYTHON_CACHE_DIR="$MN_BACKEND/.cache/uv-python"
export UV_PYTHON_BIN_DIR="$MN_BACKEND/.python/bin"
export UV_PYTHON_INSTALL_BIN=0
export UV_PYTHON_PREFERENCE=only-managed
export UV_PYTHON_DOWNLOADS=manual
export UV_CACHE_DIR="$MN_BACKEND/.cache/uv"
export UV_TOOL_DIR="$MN_BACKEND/.cache/uv-tools"
export UV_TOOL_BIN_DIR="$MN_BACKEND/.cache/uv-tools/bin"
export UV_PROJECT_ENVIRONMENT="$MN_BACKEND/.venv"

# pip, Hugging Face, PyTorch and the NVIDIA shader cache
export PIP_CACHE_DIR="$MN_BACKEND/.cache/pip"
export HF_HOME="$MN_BACKEND/.cache/hf"
export HF_HUB_DISABLE_TELEMETRY=1
export TORCH_HOME="$MN_BACKEND/.cache/torch"
export XDG_CACHE_HOME="$MN_BACKEND/.cache/xdg"
export CUDA_CACHE_PATH="$MN_BACKEND/.cache/cuda"
export MPLCONFIGDIR="$MN_BACKEND/.cache/matplotlib"
export MPLBACKEND=Agg

# Python: ignore user-level site-packages so nothing from the home folder is loaded
export PYTHONNOUSERSITE=1
export PYTHONUTF8=1

# Temp files
export TMPDIR="$MN_ROOT/.scratch/tmp"
export TEMP="$TMPDIR"
export TMP="$TMPDIR"

mkdir -p "$MN_BACKEND/.cache" "$TMPDIR"
