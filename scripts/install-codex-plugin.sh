#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="${1:-$(cd "$SCRIPT_DIR/.." && pwd)}"
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
DATA_DIR="${CODOT_DATA_DIR:-$HOME/.codot}"
PORT="${CODOT_PORT:-4782}"

SRC_PLUGIN="$REPO_ROOT/codex-plugin"
DEST_PLUGIN="$CODEX_HOME/plugins/local/codot"

if [ ! -d "$SRC_PLUGIN" ]; then
  echo "Error: codex-plugin directory not found at $SRC_PLUGIN" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is required to generate .mcp.json" >&2
  exit 1
fi

rm -rf "$DEST_PLUGIN"
mkdir -p "$DEST_PLUGIN"
cp -R "$SRC_PLUGIN"/. "$DEST_PLUGIN"/

node -e "
const fs = require('fs');
const path = require('path');
const out = {
  mcpServers: {
    codot: {
      command: process.env.CODOT_NODE_BIN || 'node',
      args: [path.join(process.argv[1], 'src', 'cli.mjs'), 'mcp'],
      env: {
        CODOT_DATA_DIR: process.argv[2],
        CODOT_PORT: process.argv[3],
      },
    },
  },
};
fs.writeFileSync(path.join(process.argv[4], '.mcp.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
" "$REPO_ROOT" "$DATA_DIR" "$PORT" "$DEST_PLUGIN"

CONFIG_TOML="$CODEX_HOME/config.toml"
if [ -f "$CONFIG_TOML" ] && grep -Eq '^[[:space:]]*\[mcp_servers\.codot\][[:space:]]*$' "$CONFIG_TOML" 2>/dev/null; then
  echo "Note: $CONFIG_TOML already defines [mcp_servers.codot]. Plugin staged with matching CODOT_DATA_DIR/CODOT_PORT."
fi

echo "CoDot Codex plugin staged at: $DEST_PLUGIN"
echo "MCP entry points to: $REPO_ROOT/src/cli.mjs"
echo "Note: Existing files in $CODEX_HOME (such as your charter) were NOT modified."
