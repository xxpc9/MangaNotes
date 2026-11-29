#!/usr/bin/env bash
# Manga Notes extension setup for Linux (setup.bat on Windows). Everything it creates stays inside this project:
#   extension/node_modules/  extension/.cache/  .scratch/tmp/
# Needs the portable Node in extension/tools/node/ (downloaded by hand). Installs exactly what package-lock.json lists.
set -euo pipefail

. "$(dirname "$0")/env.sh"
cd "$MN_EXT"

fail() {
  echo
  echo "Setup stopped. Nothing outside the project folder was changed."
  exit 1
}
trap fail ERR

echo "Node:"
node --version

if [ -f package-lock.json ]; then
  echo "[1/2] Installing the packages listed in package-lock.json"
  npm ci
else
  echo "[1/2] Installing packages and writing package-lock.json"
  npm install
fi

# esbuild's install script is skipped (ignore-scripts); check that it finds its Linux binary anyway
echo "[2/2] Checking the tools"
node node_modules/esbuild/bin/esbuild --version
node node_modules/typescript/bin/tsc --version

trap - ERR
echo
echo "Setup complete."
