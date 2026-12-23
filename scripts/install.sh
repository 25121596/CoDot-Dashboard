#!/usr/bin/env sh
set -eu

REPO="${1:-${CODOT_REPO:-25121596/CoDot-Dashboard}}"
INSTALL_DIR="${CODOT_INSTALL_DIR:-$HOME/.local/share/codot}"
BIN_DIR="${CODOT_BIN_DIR:-$HOME/.local/bin}"
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
DATA_DIR="${CODOT_DATA_DIR:-$HOME/.codot}"
PORT="${CODOT_PORT:-4782}"

if [ -z "$REPO" ]; then
  echo "Usage: sh install.sh <owner/repo>" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22.13 is required (Node 24 LTS recommended)." >&2
  exit 1
fi

NODE_VER="$(node -v)"
if ! node -e "const m=(process.versions.node||'').split('.').map(Number); process.exit(m[0]>22||(m[0]===22&&m[1]>=13)?0:1)"; then
  echo "Error: Node.js >= 22.13 is required (detected ${NODE_VER})." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

RELEASE_JSON="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest")"
ARCHIVE_INFO="$(printf '%s' "$RELEASE_JSON" | node -e "
const d = JSON.parse(require('fs').readFileSync(0,'utf8'));
const a = (d.assets||[]).find(x => x.name.endsWith('universal.tar.gz'));
if (!a) process.exit(1);
const s = (d.assets||[]).find(x => x.name === 'SHA256SUMS.txt');
console.log(a.name + '\t' + a.browser_download_url + '\t' + (s ? s.browser_download_url : ''));
")"
ASSET_NAME="$(printf '%s' "$ARCHIVE_INFO" | cut -f1)"
URL="$(printf '%s' "$ARCHIVE_INFO" | cut -f2)"
SUM_URL="$(printf '%s' "$ARCHIVE_INFO" | cut -f3)"

echo "Downloading ${ASSET_NAME}..."
curl -fsSL "$URL" -o "$TMP_DIR/$ASSET_NAME"

if [ -n "$SUM_URL" ]; then
  curl -fsSL "$SUM_URL" -o "$TMP_DIR/SHA256SUMS.txt"
  node -e "
const fs=require('fs'), crypto=require('crypto');
const buf=fs.readFileSync(process.argv[1]);
const actual=crypto.createHash('sha256').update(buf).digest('hex');
const line=fs.readFileSync(process.argv[2],'utf8').split(/\r?\n/).find(l=>l.trim().endsWith(process.argv[3]));
if(!line){ console.error('Missing checksum entry for '+process.argv[3]); process.exit(1); }
const expected=line.trim().split(/\s+/)[0].toLowerCase();
if(expected!==actual){ console.error('SHA-256 mismatch'); process.exit(1); }
" "$TMP_DIR/$ASSET_NAME" "$TMP_DIR/SHA256SUMS.txt" "$ASSET_NAME"
  echo "SHA-256 verified."
else
  echo "Warning: SHA256SUMS.txt not found in release; proceeding without checksum verification." >&2
fi

tar -xzf "$TMP_DIR/$ASSET_NAME" -C "$TMP_DIR"
SRC_DIR="$(find "$TMP_DIR" -maxdepth 1 -type d -name 'codot-*' | head -n 1)"
if [ -z "$SRC_DIR" ] || [ ! -f "$SRC_DIR/package.json" ]; then
  echo "Error: Invalid archive layout (package.json missing)." >&2
  exit 1
fi

# Stop existing daemon from INSTALL_DIR before replacing files
pkill -f "$INSTALL_DIR/src/cli.mjs serve" 2>/dev/null || true

# Atomic directory swap with rollback safety
mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"
BACKUP_DIR=""
if [ -d "$INSTALL_DIR" ]; then
  BACKUP_DIR="${INSTALL_DIR}.bak.$$"
  mv "$INSTALL_DIR" "$BACKUP_DIR"
fi
mkdir -p "$INSTALL_DIR"
if ! cp -R "$SRC_DIR"/. "$INSTALL_DIR"/; then
  rm -rf "$INSTALL_DIR"
  if [ -n "$BACKUP_DIR" ]; then mv "$BACKUP_DIR" "$INSTALL_DIR"; fi
  echo "Error: Failed to install files; restored previous installation." >&2
  exit 1
fi
if [ -n "$BACKUP_DIR" ]; then rm -rf "$BACKUP_DIR"; fi

cat > "$BIN_DIR/codot" <<EOF
#!/usr/bin/env sh
exec node "$INSTALL_DIR/src/cli.mjs" "\$@"
EOF
chmod +x "$BIN_DIR/codot"

# Add BIN_DIR to shell profile idempotently when missing
if [ "${CODOT_NO_MODIFY_PATH:-0}" != "1" ]; then
  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *)
      RC_FILE="$HOME/.profile"
      if [ -n "${ZSH_VERSION:-}" ] || [ "${SHELL##*/}" = "zsh" ]; then
        RC_FILE="$HOME/.zshrc"
      elif [ -f "$HOME/.bashrc" ]; then
        RC_FILE="$HOME/.bashrc"
      fi
      if [ ! -f "$RC_FILE" ] || ! grep -q "# codot bin" "$RC_FILE" 2>/dev/null; then
        printf '\n# codot bin\nexport PATH="%s:$PATH"\n' "$BIN_DIR" >> "$RC_FILE"
        echo "Added $BIN_DIR to PATH in $RC_FILE (restart your shell or run: source $RC_FILE)."
      fi
      ;;
  esac
fi

# Auto-configure Codex MCP safely
CODOT_DATA_DIR="$DATA_DIR" CODOT_PORT="$PORT" node "$INSTALL_DIR/src/cli.mjs" mcp-install || true

# Stage Codex plugin without BOM using node
if [ -d "$INSTALL_DIR/codex-plugin" ]; then
  PLUGIN_DIR="$CODEX_HOME/plugins/local/codot"
  rm -rf "$PLUGIN_DIR"
  mkdir -p "$PLUGIN_DIR"
  cp -R "$INSTALL_DIR/codex-plugin"/. "$PLUGIN_DIR"/
  node -e "
const fs=require('fs'), path=require('path');
const out={mcpServers:{codot:{command:'node',args:[path.join(process.argv[1],'src','cli.mjs'),'mcp'],env:{CODOT_DATA_DIR:process.argv[2],CODOT_PORT:process.argv[3]}}}};
fs.writeFileSync(path.join(process.argv[4],'.mcp.json'), JSON.stringify(out,null,2)+'\n', 'utf8');
" "$INSTALL_DIR" "$DATA_DIR" "$PORT" "$PLUGIN_DIR"
  echo "CoDot Codex plugin staged at: $PLUGIN_DIR"
fi

echo "CoDot Dashboard installed to $INSTALL_DIR"
echo "Launcher written to $BIN_DIR/codot"
echo "Run: codot"
