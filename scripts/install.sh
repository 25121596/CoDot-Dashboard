#!/usr/bin/env sh
set -eu

REPO="${CODOT_REPO:-25121596/CoDot-Dashboard}"
INSTALL_DIR="${CODOT_INSTALL_DIR:-$HOME/.local/share/codot}"
BIN_DIR="${CODOT_BIN_DIR:-$HOME/.local/bin}"
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
DATA_DIR="${CODOT_DATA_DIR:-$HOME/.codot}"
PORT="${CODOT_PORT:-4782}"
XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"

LOCAL_MODE=0
FROM_DIR=""
INSTALL_DESKTOP=1
INSTALL_AUTOSTART=0
INSTALL_SYSTEMD=0
INSTALL_MCP=1
INSTALL_PLUGIN=1

usage() {
  cat <<'EOF'
Usage: install.sh [options] [owner/repo]

Options:
  --local               Install from the local repository containing this script
  --from <dir>          Install from a local source directory
  --repo <owner/repo>   GitHub repository for release download
  --install-dir <dir>   Target install directory (default: ~/.local/share/codot)
  --bin-dir <dir>       Launcher bin directory (default: ~/.local/bin)
  --data-dir <dir>      CoDot data directory (default: ~/.codot)
  --codex-home <dir>    Codex config directory (default: ~/.codex)
  --port <port>         Local relay port (default: 4782)
  --autostart           Add XDG desktop autostart entry (Linux)
  --systemd             Install and enable systemd --user service (Linux)
  --no-desktop          Skip .desktop application launcher & icon (Linux)
  --no-mcp              Skip auto-configuring Codex MCP
  --no-plugin           Skip staging local Codex plugin
  -h, --help            Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --local)
      LOCAL_MODE=1
      shift
      ;;
    --from)
      FROM_DIR="$2"
      LOCAL_MODE=1
      shift 2
      ;;
    --repo)
      REPO="$2"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --bin-dir)
      BIN_DIR="$2"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="$2"
      shift 2
      ;;
    --codex-home)
      CODEX_HOME="$2"
      shift 2
      ;;
    --port)
      PORT="$2"
      shift 2
      ;;
    --autostart)
      INSTALL_AUTOSTART=1
      shift
      ;;
    --systemd)
      INSTALL_SYSTEMD=1
      shift
      ;;
    --no-desktop)
      INSTALL_DESKTOP=0
      shift
      ;;
    --no-mcp)
      INSTALL_MCP=0
      shift
      ;;
    --no-plugin)
      INSTALL_PLUGIN=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      REPO="$1"
      shift
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22.13 is required (Node 24 LTS recommended)." >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
NODE_VER="$("$NODE_BIN" -v)"
if ! "$NODE_BIN" -e "const m=(process.versions.node||'').split('.').map(Number); process.exit(m[0]>22||(m[0]===22&&m[1]>=13)?0:1)"; then
  echo "Error: Node.js >= 22.13 is required (detected ${NODE_VER})." >&2
  exit 1
fi

if ! "$NODE_BIN" --no-warnings -e "try{require('node:sqlite')}catch{process.exit(1)}"; then
  echo "CoDot requires a Node.js runtime with node:sqlite enabled. Check NODE_OPTIONS and the active Node.js installation." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

SRC_DIR=""
if [ "$LOCAL_MODE" -eq 1 ]; then
  if [ -n "$FROM_DIR" ]; then
    SRC_DIR="$(cd "$FROM_DIR" && pwd)"
  else
    SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
    SRC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
  fi
  if [ ! -f "$SRC_DIR/package.json" ] || [ ! -f "$SRC_DIR/src/cli.mjs" ]; then
    echo "Error: Invalid local source directory: $SRC_DIR (package.json or src/cli.mjs missing)." >&2
    exit 1
  fi
  echo "Installing CoDot Dashboard from local source: $SRC_DIR"
else
  if [ -z "$REPO" ]; then
    echo "Usage: sh install.sh <owner/repo> (or --local)" >&2
    exit 1
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "Error: curl is required to download releases." >&2
    exit 1
  fi
  RELEASE_JSON="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest")"
  ARCHIVE_INFO="$(printf '%s' "$RELEASE_JSON" | "$NODE_BIN" -e "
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
    "$NODE_BIN" -e "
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
  if [ -z "$SRC_DIR" ] && [ -f "$TMP_DIR/package.json" ]; then
    SRC_DIR="$TMP_DIR"
  fi
  if [ -z "$SRC_DIR" ] || [ ! -f "$SRC_DIR/package.json" ]; then
    echo "Error: Invalid archive layout (package.json missing)." >&2
    exit 1
  fi
fi

# Stop existing daemon / tray from INSTALL_DIR before replacing files
if command -v pkill >/dev/null 2>&1; then
  pkill -f "$INSTALL_DIR/desktop/codot-tray.py" 2>/dev/null || true
  pkill -f "$INSTALL_DIR/src/cli.mjs serve" 2>/dev/null || true
  pkill -f "$INSTALL_DIR/src/cli.mjs ui" 2>/dev/null || true
fi

# Copy runtime payload into a staging dir so local git metadata/node_modules are excluded
STAGE_DIR="$TMP_DIR/stage"
mkdir -p "$STAGE_DIR"
for entry in src ui desktop codex-plugin scripts docs CHARTER.md README.md LICENSE package.json; do
  if [ -e "$SRC_DIR/$entry" ]; then
    cp -R "$SRC_DIR/$entry" "$STAGE_DIR/$entry"
  fi
done

# Atomic directory swap with rollback safety
mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"
RESOLVED_INSTALL="$(cd "$(dirname "$INSTALL_DIR")" && pwd)/$(basename "$INSTALL_DIR")"
if [ "$SRC_DIR" != "$RESOLVED_INSTALL" ]; then
  BACKUP_DIR=""
  if [ -d "$INSTALL_DIR" ]; then
    BACKUP_DIR="${INSTALL_DIR}.bak.$$"
    mv "$INSTALL_DIR" "$BACKUP_DIR"
  fi
  mkdir -p "$INSTALL_DIR"
  if ! cp -R "$STAGE_DIR"/. "$INSTALL_DIR"/; then
    rm -rf "$INSTALL_DIR"
    if [ -n "$BACKUP_DIR" ]; then mv "$BACKUP_DIR" "$INSTALL_DIR"; fi
    echo "Error: Failed to install files; restored previous installation." >&2
    exit 1
  fi
  if [ -n "$BACKUP_DIR" ]; then rm -rf "$BACKUP_DIR"; fi
fi

# Ensure executable permissions on entry points & scripts
chmod +x "$INSTALL_DIR/src/cli.mjs" 2>/dev/null || true
chmod +x "$INSTALL_DIR/desktop/codot-tray.py" 2>/dev/null || true
for shfile in "$INSTALL_DIR"/scripts/*.sh; do
  if [ -f "$shfile" ]; then
    chmod +x "$shfile" 2>/dev/null || true
  fi
done

# Write codot CLI launcher (falls back to install-time NODE_BIN when PATH lacks nvm/fnm node)
cat > "$BIN_DIR/codot" <<EOF
#!/usr/bin/env sh
NODE_CMD="\$(command -v node 2>/dev/null || echo "$NODE_BIN")"
export CODOT_HOME="$INSTALL_DIR"
export CODOT_DATA_DIR="\${CODOT_DATA_DIR:-$DATA_DIR}"
export CODOT_PORT="\${CODOT_PORT:-$PORT}"
exec "\$NODE_CMD" "$INSTALL_DIR/src/cli.mjs" "\$@"
EOF
chmod +x "$BIN_DIR/codot"

# Write codot-tray launcher on Linux
OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
if [ "$OS_NAME" = "Linux" ] && [ -f "$INSTALL_DIR/desktop/codot-tray.py" ]; then
  cat > "$BIN_DIR/codot-tray" <<EOF
#!/usr/bin/env sh
NODE_CMD="\$(command -v node 2>/dev/null || echo "$NODE_BIN")"
export CODOT_HOME="$INSTALL_DIR"
export CODOT_DATA_DIR="\${CODOT_DATA_DIR:-$DATA_DIR}"
export CODOT_PORT="\${CODOT_PORT:-$PORT}"
export CODOT_NODE_BIN="\${CODOT_NODE_BIN:-\$NODE_CMD}"
if command -v python3 >/dev/null 2>&1 && python3 "$INSTALL_DIR/desktop/codot-tray.py" --check >/dev/null 2>&1; then
  exec python3 "$INSTALL_DIR/desktop/codot-tray.py" "\$@"
fi
exec "\$NODE_CMD" "$INSTALL_DIR/src/cli.mjs" ui
EOF
  chmod +x "$BIN_DIR/codot-tray"
fi

# Add BIN_DIR to shell profile idempotently when missing
if [ "${CODOT_NO_MODIFY_PATH:-0}" != "1" ]; then
  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *)
      SHELL_NAME="${SHELL##*/}"
      if [ "$SHELL_NAME" = "fish" ]; then
        FISH_CONF="$XDG_CONFIG_HOME/fish/config.fish"
        mkdir -p "$(dirname "$FISH_CONF")"
        if [ ! -f "$FISH_CONF" ] || ! grep -q "# codot bin" "$FISH_CONF" 2>/dev/null; then
          printf '\n# codot bin\nfish_add_path "%s"\n' "$BIN_DIR" >> "$FISH_CONF"
          echo "Added $BIN_DIR to PATH in $FISH_CONF."
        fi
      else
        RC_FILE="$HOME/.profile"
        if [ -n "${ZSH_VERSION:-}" ] || [ "$SHELL_NAME" = "zsh" ]; then
          RC_FILE="$HOME/.zshrc"
        elif [ -f "$HOME/.bashrc" ]; then
          RC_FILE="$HOME/.bashrc"
        fi
        if [ ! -f "$RC_FILE" ] || ! grep -q "# codot bin" "$RC_FILE" 2>/dev/null; then
          printf '\n# codot bin\nexport PATH="%s:$PATH"\n' "$BIN_DIR" >> "$RC_FILE"
          echo "Added $BIN_DIR to PATH in $RC_FILE (restart your shell or run: source $RC_FILE)."
        fi
      fi
      ;;
  esac
fi

# Linux XDG desktop launcher, icon, autostart, and optional systemd user service
if [ "$OS_NAME" = "Linux" ]; then
  ICON_NAME="codot-dashboard"
  if [ "$INSTALL_DESKTOP" -eq 1 ]; then
    ICON_DIR="$XDG_DATA_HOME/icons/hicolor/256x256/apps"
    APP_DIR="$XDG_DATA_HOME/applications"
    mkdir -p "$ICON_DIR" "$APP_DIR"
    if [ -f "$INSTALL_DIR/ui/assets/icon.png" ]; then
      cp "$INSTALL_DIR/ui/assets/icon.png" "$ICON_DIR/codot-dashboard.png"
    fi

    DESKTOP_EXEC="$BIN_DIR/codot ui"
    if [ -x "$BIN_DIR/codot-tray" ]; then
      DESKTOP_EXEC="$BIN_DIR/codot-tray"
    fi

    if [ -f "$INSTALL_DIR/desktop/codot-dashboard.desktop.in" ]; then
      "$NODE_BIN" -e "
const fs=require('fs');
let tpl=fs.readFileSync(process.argv[1],'utf8');
tpl=tpl.replace(/@EXEC@/g, process.argv[2]).replace(/@ICON@/g, process.argv[3]);
fs.writeFileSync(process.argv[4], tpl, 'utf8');
" "$INSTALL_DIR/desktop/codot-dashboard.desktop.in" "$DESKTOP_EXEC" "$ICON_NAME" "$APP_DIR/codot-dashboard.desktop"
      chmod 644 "$APP_DIR/codot-dashboard.desktop"
      echo "Desktop launcher installed: $APP_DIR/codot-dashboard.desktop"
    fi

    if [ "$INSTALL_AUTOSTART" -eq 1 ] && [ -f "$INSTALL_DIR/desktop/codot-dashboard.desktop.in" ]; then
      AUTOSTART_DIR="$XDG_CONFIG_HOME/autostart"
      mkdir -p "$AUTOSTART_DIR"
      AUTOSTART_EXEC="$DESKTOP_EXEC"
      if [ -x "$BIN_DIR/codot-tray" ]; then
        AUTOSTART_EXEC="$BIN_DIR/codot-tray --no-open"
      fi
      "$NODE_BIN" -e "
const fs=require('fs');
let tpl=fs.readFileSync(process.argv[1],'utf8');
tpl=tpl.replace(/@EXEC@/g, process.argv[2]).replace(/@ICON@/g, process.argv[3]);
fs.writeFileSync(process.argv[4], tpl, 'utf8');
" "$INSTALL_DIR/desktop/codot-dashboard.desktop.in" "$AUTOSTART_EXEC" "$ICON_NAME" "$AUTOSTART_DIR/codot-dashboard.desktop"
      chmod 644 "$AUTOSTART_DIR/codot-dashboard.desktop"
      echo "Autostart entry installed: $AUTOSTART_DIR/codot-dashboard.desktop"
    fi

    if command -v update-desktop-database >/dev/null 2>&1; then
      update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
    fi
    if command -v gtk-update-icon-cache >/dev/null 2>&1; then
      gtk-update-icon-cache -q -t -f "$XDG_DATA_HOME/icons/hicolor" >/dev/null 2>&1 || true
    fi
  fi

  if [ "$INSTALL_SYSTEMD" -eq 1 ] && [ -f "$INSTALL_DIR/desktop/codot.service.in" ]; then
    SYSTEMD_DIR="$XDG_CONFIG_HOME/systemd/user"
    mkdir -p "$SYSTEMD_DIR"
    "$NODE_BIN" -e "
const fs=require('fs');
let tpl=fs.readFileSync(process.argv[1],'utf8');
tpl=tpl
  .replace(/@INSTALL_DIR@/g, process.argv[2])
  .replace(/@DATA_DIR@/g, process.argv[3])
  .replace(/@PORT@/g, process.argv[4])
  .replace(/@NODE_BIN@/g, process.argv[5]);
fs.writeFileSync(process.argv[6], tpl, 'utf8');
" "$INSTALL_DIR/desktop/codot.service.in" "$INSTALL_DIR" "$DATA_DIR" "$PORT" "$NODE_BIN" "$SYSTEMD_DIR/codot.service"
    echo "systemd user unit installed: $SYSTEMD_DIR/codot.service"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
      systemctl --user enable --now codot.service >/dev/null 2>&1 && echo "systemd user service codot.service enabled and started." || echo "Note: Run 'systemctl --user enable --now codot.service' in an active user session."
    fi
  fi
fi

# Auto-configure Codex MCP safely
if [ "$INSTALL_MCP" -eq 1 ]; then
  CODEX_HOME="$CODEX_HOME" CODOT_DATA_DIR="$DATA_DIR" CODOT_PORT="$PORT" "$NODE_BIN" "$INSTALL_DIR/src/cli.mjs" mcp-install || true
fi

# Stage Codex plugin without BOM using node
if [ "$INSTALL_PLUGIN" -eq 1 ] && [ -d "$INSTALL_DIR/codex-plugin" ]; then
  if [ -f "$INSTALL_DIR/scripts/install-codex-plugin.sh" ]; then
    CODEX_HOME="$CODEX_HOME" CODOT_DATA_DIR="$DATA_DIR" CODOT_PORT="$PORT" sh "$INSTALL_DIR/scripts/install-codex-plugin.sh" "$INSTALL_DIR"
  else
    PLUGIN_DIR="$CODEX_HOME/plugins/local/codot"
    rm -rf "$PLUGIN_DIR"
    mkdir -p "$PLUGIN_DIR"
    cp -R "$INSTALL_DIR/codex-plugin"/. "$PLUGIN_DIR"/
    "$NODE_BIN" -e "
const fs=require('fs'), path=require('path');
const out={mcpServers:{codot:{command:process.execPath,args:[path.join(process.argv[1],'src','cli.mjs'),'mcp'],env:{CODOT_DATA_DIR:process.argv[2],CODOT_PORT:process.argv[3]}}}};
fs.writeFileSync(path.join(process.argv[4],'.mcp.json'), JSON.stringify(out,null,2)+'\n', 'utf8');
" "$INSTALL_DIR" "$DATA_DIR" "$PORT" "$PLUGIN_DIR"
    echo "CoDot Codex plugin staged at: $PLUGIN_DIR"
  fi
fi

echo ""
echo "CoDot Dashboard installed to $INSTALL_DIR"
echo "Launcher written to $BIN_DIR/codot"
if [ "$OS_NAME" = "Linux" ] && [ -x "$BIN_DIR/codot-tray" ]; then
  echo "Tray launcher written to $BIN_DIR/codot-tray"
  echo "Run: codot tray   (or open 'CoDot Dashboard' from your application menu)"
else
  echo "Run: codot"
fi
