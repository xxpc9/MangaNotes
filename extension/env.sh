# Points Node and npm at folders inside this project, for the current shell only (Linux and macOS; env.bat on Windows).
# Nothing here is permanent: no shell profile edits, no global installs. Sourced by setup.sh, build.sh and test.sh.

MN_EXT="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
MN_ROOT="$(cd "$MN_EXT/.." && pwd)"
export MN_EXT MN_ROOT

# Portable Node (extension/tools/node: the official Linux or macOS tarball, extracted with its bin/ folder), first on PATH
NODE_DIR="$MN_EXT/tools/node"
if [ ! -x "$NODE_DIR/bin/node" ]; then
  echo "Node not found at $NODE_DIR/bin/node"
  echo "Download the Node.js binary tarball for Linux or macOS (nodejs.org, same major version as package.json's engines) and"
  echo "extract it so that $NODE_DIR/bin/node exists."
  return 1 2>/dev/null || exit 1
fi
export PATH="$NODE_DIR/bin:$PATH"

# npm: cache, logs and config files under extension/.cache, never the home folder
export npm_config_cache="$MN_EXT/.cache/npm"
export npm_config_logs_dir="$MN_EXT/.cache/npm-logs"
export npm_config_userconfig="$MN_EXT/.cache/npmrc-user"
export npm_config_globalconfig="$MN_EXT/.cache/npmrc-global"
export npm_config_prefix="$MN_EXT/.cache/npm-global"
export npm_config_update_notifier=false
export npm_config_fund=false
export npm_config_audit=false
export npm_config_ignore_scripts=true

# Node: no REPL history file in the home folder
export NODE_REPL_HISTORY=""

# Temp files
export TMPDIR="$MN_ROOT/.scratch/tmp"
export TEMP="$TMPDIR"
export TMP="$TMPDIR"

mkdir -p "$MN_EXT/.cache" "$TMPDIR"
