#!/usr/bin/env bash
# v0.4.0 M0 — reproducible minimal macOS arm64 .app packaging entry.
#
# Uses Command Line Tools (no Xcode license required). Produces:
#   dist/desktop/macos/Orion Code.app
#   dist/desktop/macos/Orion Code.app.sha256
# The bundle contains the Swift shell, a pinned arm64 Node runtime, the built
# Host/server output and dist/web-client. It does NOT contain Provider
# credentials and does not install or modify the user's global Node/npm/CLI.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="$ROOT/dist/desktop/macos"
APP="$OUT/Orion Code.app"
CONTENTS="$APP/Contents"
NODE_BIN="${NODE_BIN:-/Users/hope/.nvm/versions/node/v22.22.3/bin/node}"

command -v swiftc >/dev/null || { echo "swiftc missing" >&2; exit 1; }
test -x "$NODE_BIN" || { echo "Node binary missing: $NODE_BIN" >&2; exit 1; }
test -d "$ROOT/dist/web-client" || { echo "dist/web-client missing; run npm run build first" >&2; exit 1; }
test -f "$ROOT/dist/cli.js" || { echo "dist/cli.js missing; run npm run build first" >&2; exit 1; }

# M0 runs on CLT because the default Xcode license is unavailable in this env.
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Library/Developer/CommandLineTools}"
SDK="$DEVELOPER_DIR/SDKs/MacOSX26.2.sdk"
test -d "$SDK" || { echo "SDK missing: $SDK" >&2; exit 1; }

# The safe-delete shim rejects bulk removals; rename the previous artifact
# aside instead (rebuilds stay reproducible without destructive deletion).
if [ -e "$APP" ]; then
  mv "$APP" "$OUT/previous-$(date +%s)-OrionCode.app"
fi
mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources/app" "$OUT"

swiftc -sdk "$SDK" -O \
  "$ROOT/apps/desktop/macos/Sources/OrionCode/main.swift" \
  -o "$CONTENTS/MacOS/OrionCode"

cat > "$CONTENTS/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Orion Code</string>
  <key>CFBundleDisplayName</key><string>Orion Code</string>
  <key>CFBundleIdentifier</key><string>ai.orion-code.desktop.preview</string>
  <key>CFBundleExecutable</key><string>OrionCode</string>
  <key>CFBundleIconFile</key><string>OrionCode.icns</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>0.4.0-m0</string>
  <key>CFBundleShortVersionString</key><string>0.4.0-m0</string>
  <key>LSMinimumSystemVersion</key><string>26.2</string>
</dict>
</plist>
PLIST

cp "$NODE_BIN" "$CONTENTS/Resources/node"
cp "$ROOT/apps/desktop/macos/OrionCode.icns" "$CONTENTS/Resources/OrionCode.icns"
cp "$ROOT/package.json" "$ROOT/npm-shrinkwrap.json" "$CONTENTS/Resources/app/"
cp -R "$ROOT/dist" "$CONTENTS/Resources/app/"
# M0 includes only production dependencies needed by the Host at runtime.
# npm ci --omit=dev was run in the worktree; copy the installed tree.
cp -R "$ROOT/node_modules" "$CONTENTS/Resources/app/node_modules"

find "$APP" -type f -print0 | sort -z | xargs -0 shasum -a 256 > "$OUT/Orion Code.app.sha256"
echo "packaged: $APP"
echo "manifest: $OUT/Orion Code.app.sha256"
shasum -a 256 "$OUT/Orion Code.app.sha256" | head -1
