#!/usr/bin/env bash
# Runs the extension's unit tests with the portable Node (Linux and macOS; test.bat on Windows). TypeScript runs directly.
set -euo pipefail

. "$(dirname "$0")/env.sh"
cd "$MN_EXT"
exec node --test tests/
