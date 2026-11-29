#!/usr/bin/env bash
# Type-checks the TypeScript, then builds dist/firefox and dist/chrome (Linux and macOS; build.bat on Windows).
# Usage: bash build.sh            one build
#        bash build.sh --watch    rebuild on every save (no type check; run build.sh once to check types)
set -euo pipefail

. "$(dirname "$0")/env.sh"
cd "$MN_EXT"

if [ "${1:-}" != "--watch" ]; then
  echo "Type check"
  node node_modules/typescript/bin/tsc -p . || { echo; echo "Build stopped."; exit 1; }
fi
node build.mjs "$@" || { echo; echo "Build stopped."; exit 1; }
