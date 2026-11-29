#!/usr/bin/env bash
# Runs the backend command line with the project's own Python and in-folder caches (Linux and macOS; mn.bat on Windows).
# Settings made here end when the command ends.
# Example:  bash mn.sh detect ../samples/page.jpg --show
set -euo pipefail

. "$(dirname "$0")/env.sh"
export PYTHONPATH="$MN_BACKEND"
exec "$MN_BACKEND/.venv/bin/python" -m app.cli "$@"
