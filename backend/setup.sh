#!/usr/bin/env bash
# Manga Notes backend setup for Linux and macOS (setup.bat on Windows). Everything it creates stays inside this
# project:  backend/tools/uv/  backend/.python/  backend/.venv/  backend/.cache/  .scratch/tmp/
# It never deletes anything and never touches the system (no sudo, no system packages, no shell profile).
# Usage: bash setup.sh [python-version]   (default 3.14)
# Needs: bash, curl, tar and sha256sum or shasum (all standard on desktop Linux and macOS). x86-64 or ARM64 Linux;
# Apple silicon Macs. GPU optional.
set -euo pipefail

. "$(dirname "$0")/env.sh"
cd "$MN_BACKEND"

PYVER="${1:-3.14}"
UV_VERSION="0.13.6"
case "$(uname -m)" in
  x86_64|amd64) UV_ARCH="x86_64" ;;
  aarch64|arm64) UV_ARCH="aarch64" ;;
  *) echo "Unsupported processor: $(uname -m) (x86-64 or ARM64 only)"; exit 1 ;;
esac
case "$(uname -s)" in
  Linux) UV_TARGET="unknown-linux-gnu" ;;
  Darwin) UV_TARGET="apple-darwin" ;;
  *) echo "Unsupported system: $(uname -s) (Linux or macOS; setup.bat on Windows)"; exit 1 ;;
esac
UV_TAR="uv-${UV_ARCH}-${UV_TARGET}.tar.gz"
# SHA-256 of a file: sha256sum on Linux, shasum on macOS
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
UV_URL="https://releases.astral.sh/github/uv/releases/download/${UV_VERSION}/${UV_TAR}"
VENV_PY="$MN_BACKEND/.venv/bin/python"
PKGS=(--torch-backend auto torch torchvision -r requirements.txt)

fail() {
  echo
  echo "Setup stopped. Nothing outside the project folder was changed."
  exit 1
}
trap fail ERR

# 1. uv (standalone binary, checksum-verified). The downloaded archive stays in .scratch/tmp/.
if [ ! -x "$UV_EXE" ]; then
  echo "[1/5] Downloading uv $UV_VERSION ($UV_ARCH)"
  curl -fL --retry 3 -o "$TMPDIR/$UV_TAR" "$UV_URL"
  curl -fL --retry 3 -o "$TMPDIR/$UV_TAR.sha256" "$UV_URL.sha256"
  want="$(cut -d' ' -f1 "$TMPDIR/$UV_TAR.sha256")"
  got="$(sha256 "$TMPDIR/$UV_TAR")"
  if [ "$want" != "$got" ]; then
    echo "uv checksum mismatch: expected $want, got $got"
    fail
  fi
  mkdir -p tools/uv
  tar -xzf "$TMPDIR/$UV_TAR" -C tools/uv --strip-components=1
  [ -x "$UV_EXE" ] || { echo "uv not found after unpacking"; fail; }
else
  echo "[1/5] uv already present"
fi

# 2. Python inside backend/.python (no links in ~/.local/bin)
echo "[2/5] Installing Python $PYVER into backend/.python"
"$UV_EXE" python install "$PYVER" --no-bin

# 3. Virtual environment
if [ ! -x "$VENV_PY" ]; then
  echo "[3/5] Creating backend/.venv on Python $PYVER"
  "$UV_EXE" venv .venv --python "$PYVER"
else
  echo "[3/5] backend/.venv already exists"
fi

# 4. Dry run: does every package have a ready-made build for this Python and machine?
echo "[4/5] Checking that all packages have ready-made builds"
if ! "$UV_EXE" pip install --python "$VENV_PY" --dry-run --only-binary :all: "${PKGS[@]}"; then
  echo
  echo "The package check failed. Read the message above:"
  echo " - a network error: check the connection and run setup.sh again."
  echo " - a package with no ready-made build for Python $PYVER: to use Python 3.13 instead,"
  echo "   delete the folder backend/.venv, then run:  bash setup.sh 3.13"
  echo " - on an Intel Mac, PyTorch has no current build: only Apple silicon Macs are supported."
  trap - ERR
  fail
fi

# 5. Install (PyTorch picks the CUDA or ROCm build when a matching GPU driver is present, else the CPU build; on a Mac
#    the standard build, which uses Apple silicon's GPU through MPS)
echo "[5/5] Installing packages"
"$UV_EXE" pip install --python "$VENV_PY" --only-binary :all: "${PKGS[@]}"

trap - ERR
echo
echo "Setup complete. Python:"
"$VENV_PY" --version
