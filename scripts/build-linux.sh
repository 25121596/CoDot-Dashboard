#!/usr/bin/env bash
set -euo pipefail
umask 022
cd "$(dirname "$0")/.."
version=$(node -p 'require("./package.json").version')
name="codot-v$version"
out=dist/linux
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
stage="$tmp/$name"
pkg="$tmp/deb"
mkdir -p "$out" "$stage" "$pkg"/{DEBIAN,usr/bin,usr/share/applications}
cp -R src ui desktop codex-plugin scripts docs CHARTER.md README.md LICENSE package.json "$stage/"
chmod -R u=rwX,go=rX "$stage"
chmod +x "$stage/src/cli.mjs" "$stage/desktop/codot-tray.py" "$stage"/scripts/*.sh
tar -czf "$out/$name-universal.tar.gz" -C "$tmp" "$name"

mv "$stage" "$pkg/usr/share/codot-dashboard"
ln -s ../share/codot-dashboard/src/cli.mjs "$pkg/usr/bin/codot"
sed -e 's|@EXEC@|/usr/bin/codot ui|' \
    -e 's|@ICON@|/usr/share/codot-dashboard/ui/assets/icon.png|' \
    desktop/codot-dashboard.desktop.in > "$pkg/usr/share/applications/codot-dashboard.desktop"
cat > "$pkg/DEBIAN/control" <<CONTROL
Package: codot-dashboard
Version: $version
Architecture: all
Section: utils
Priority: optional
Maintainer: CoDot Dashboard contributors <25121596@users.noreply.github.com>
Depends: nodejs (>= 22.13.0)
Suggests: python3, xdg-utils
Homepage: https://github.com/25121596/CoDot-Dashboard
Description: Local multi-agent relay and graphical dashboard
CONTROL
dpkg-deb --root-owner-group --build "$pkg" "$out/codot-dashboard_${version}_all.deb"
