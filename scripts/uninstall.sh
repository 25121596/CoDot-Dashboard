#!/usr/bin/env sh
set -eu

INSTALL_DIR="${CODOT_INSTALL_DIR:-$HOME/.local/share/codot}"
BIN_DIR="${CODOT_BIN_DIR:-$HOME/.local/bin}"
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
DATA_DIR="${CODOT_DATA_DIR:-$HOME/.codot}"
XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"

REMOVE_DATA=0
SILENT=0

usage() {
  cat <<'EOF'
Usage: uninstall.sh [options]

Options:
  --install-dir <dir>   Installed app directory (default: ~/.local/share/codot)
  --bin-dir <dir>       Launcher bin directory (default: ~/.local/bin)
  --codex-home <dir>    Codex config directory (default: ~/.codex)
  --data-dir <dir>      CoDot data directory (default: ~/.codot)
  --remove-data         Also delete user data directory (~/.codot)
  --silent              Suppress status messages
  -h, --help            Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --install-dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --bin-dir)
      BIN_DIR="$2"
      shift 2
      ;;
    --codex-home)
      CODEX_HOME="$2"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="$2"
      shift 2
      ;;
    --remove-data)
      REMOVE_DATA=1
      shift
      ;;
    --silent)
      SILENT=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

log() {
  if [ "$SILENT" -eq 0 ]; then
    echo "$1"
  fi
}

# 1. Stop systemd user service if installed
SYSTEMD_UNIT="$XDG_CONFIG_HOME/systemd/user/codot.service"
if [ -f "$SYSTEMD_UNIT" ]; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now codot.service >/dev/null 2>&1 || true
  fi
  rm -f "$SYSTEMD_UNIT"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
fi

# 2. Stop running tray & daemon belonging to INSTALL_DIR
if command -v pkill >/dev/null 2>&1; then
  pkill -f "$INSTALL_DIR/desktop/codot-tray.py" 2>/dev/null || true
  pkill -f "$INSTALL_DIR/src/cli.mjs serve" 2>/dev/null || true
  pkill -f "$INSTALL_DIR/src/cli.mjs ui" 2>/dev/null || true
fi

# 3. Remove CLI / tray launchers
rm -f "$BIN_DIR/codot" "$BIN_DIR/codot-tray"

# 4. Remove Linux desktop launcher, autostart entry, and icon
rm -f "$XDG_DATA_HOME/applications/codot-dashboard.desktop"
rm -f "$XDG_CONFIG_HOME/autostart/codot-dashboard.desktop"
rm -f "$XDG_DATA_HOME/icons/hicolor/256x256/apps/codot-dashboard.png"
if command -v update-desktop-database >/dev/null 2>&1 && [ -d "$XDG_DATA_HOME/applications" ]; then
  update-desktop-database "$XDG_DATA_HOME/applications" >/dev/null 2>&1 || true
fi

# 5. Remove ONLY the managed CoDot MCP block from $CODEX_HOME/config.toml (never touch manual config)
CONFIG_TOML="$CODEX_HOME/config.toml"
if [ -f "$CONFIG_TOML" ] && command -v node >/dev/null 2>&1; then
  node -e "
const fs = require('fs');
const p = process.argv[1];
const text = fs.readFileSync(p, 'utf8');
const sMark = '# CODOT:MCP:START';
const eMark = '# CODOT:MCP:END';
if (text.includes(sMark) && text.includes(eMark)) {
  const sIdx = text.indexOf(sMark);
  const eIdx = text.indexOf(eMark, sIdx);
  const before = text.slice(0, sIdx).replace(/[\r\n]+$/, '');
  const after = text.slice(eIdx + eMark.length).replace(/^[\r\n]+/, '');
  const updated = before && after ? before + '\n\n' + after : (before ? before + '\n' : after);
  fs.writeFileSync(p, updated, 'utf8');
}
" "$CONFIG_TOML"
fi

# 6. Remove staged Codex plugin
rm -rf "$CODEX_HOME/plugins/local/codot"

# 7. Optionally remove user data directory
if [ "$REMOVE_DATA" -eq 1 ] && [ -d "$DATA_DIR" ]; then
  rm -rf "$DATA_DIR"
fi

# 8. Remove installation directory
if [ -d "$INSTALL_DIR" ]; then
  rm -rf "$INSTALL_DIR"
fi

log "CoDot Dashboard has been uninstalled from $INSTALL_DIR"
if [ "$REMOVE_DATA" -eq 0 ]; then
  log "User data was preserved in $DATA_DIR (pass --remove-data to delete it)."
fi
