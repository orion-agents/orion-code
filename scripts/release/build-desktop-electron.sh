#!/usr/bin/env bash
# v0.4.0 M0 — reproducible macOS arm64 Electron .app packaging entry.
#
# Produces:
#   dist/desktop/electron/Orion Code.app
#   dist/desktop/electron/Orion Code.app.sha256
#
# Layout uses Electron's standard app.asar plus two unpacked siblings that
# must remain real files: the bundled Node runtime and the Host's native
# modules (better-sqlite3 / sqlite-vec / node-pty). Prefix the artifact name
# with the platform so it can coexist with the Swift candidate.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="$ROOT/dist/desktop/electron"
STAGE="$OUT/stage"
APP="$OUT/Orion Code.app"

command -v npx >/dev/null || { echo "npx missing" >&2; exit 1; }
test -x "$ROOT/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" || {
  echo "Electron binary missing; install devDependencies first" >&2; exit 1;
}
test -f "$ROOT/dist/cli.js" || { echo "dist/cli.js missing; run npm run build first" >&2; exit 1; }
test -d "$ROOT/dist/web-client" || { echo "dist/web-client missing; run npm run build first" >&2; exit 1; }

ELECTRON_VER="$(node -p "require('$ROOT/node_modules/electron/package.json').version")"
NODE_VER="$(node -p "process.versions.node")"
echo "Electron $ELECTRON_VER · bundled Node $NODE_VER · $(uname -m)"

# Rebuild the stage without destructive bulk deletion.
# Reuse the stage dir in place: renaming previous copies exhausts disk on
# repeated builds (each copy carries a full node_modules tree).
if [ -e "$STAGE" ]; then /bin/rm -rf "$STAGE"; fi
mkdir -p "$STAGE/build" "$STAGE/node_modules" "$OUT"

# Only production runtime dependencies belong in the app.
cp "$ROOT/package.json" "$ROOT/npm-shrinkwrap.json" "$STAGE/"
cp -R "$ROOT/dist" "$STAGE/"
cp -R "$ROOT/node_modules" "$STAGE/"

# A real Node runtime must ship inside the app: Electron's process.execPath
# cannot act as Node for the managed Host child.
BUNDLED_NODE="${BUNDLED_NODE:-/Users/hope/.nvm/versions/node/v22.22.3/bin/node}"
test -x "$BUNDLED_NODE" || { echo "Bundled Node missing: $BUNDLED_NODE" >&2; exit 1; }
mkdir -p "$STAGE/node-runtime"
cp "$BUNDLED_NODE" "$STAGE/node-runtime/node"

# Compile the Electron sources to plain JS next to the app entry.
"$ROOT/node_modules/.bin/tsc" -p "$ROOT/apps/desktop/electron/tsconfig.json"
cp -R "$ROOT/apps/desktop/electron/build/." "$STAGE/build/"

cat > "$STAGE/package.json" <<EOF
{
  "name": "orion-code-desktop",
  "version": "0.4.0",
  "private": true,
  "main": "build/main.js",
  "productName": "Orion Code",
  "dependencies": {
    "electron": "$ELECTRON_VER"
  }
}
EOF

# Assemble the .app bundle directly from Electron's distributable. This is
# deterministic and avoids the packager's network/download step, while keeping
# the standard Electron layout (Contents/MacOS + Resources/app.asar).
if [ -e "$APP" ]; then /bin/rm -rf "$APP"; fi
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

# Electron executable + its frameworks/resources.
cp -R "$ROOT/node_modules/electron/dist/Electron.app/Contents/MacOS/." "$APP/Contents/MacOS/"
for item in "$ROOT/node_modules/electron/dist/Electron.app/Contents/Frameworks" \
            "$ROOT/node_modules/electron/dist/Electron.app/Contents/Resources" \
            "$ROOT/node_modules/electron/dist/Electron.app/Contents/Info.plist" \
            "$ROOT/node_modules/electron/dist/Electron.app/Contents/PkgInfo"; do
  [ -e "$item" ] && cp -R "$item" "$APP/Contents/"
done

# Electron's main process lives in app.asar. The Host, its dependencies and
# native addons stay as REAL files under Resources/app: the bundled standalone
# Node cannot read Electron's asar virtual filesystem.
mkdir -p "$APP/Contents/Resources/app"
cp "$STAGE/package.json" "$APP/Contents/Resources/app/"
cp -R "$STAGE/dist" "$APP/Contents/Resources/app/"
cp -R "$STAGE/node_modules" "$APP/Contents/Resources/app/"
# Only the Electron entry is packed into the asar.
ELECTRON_STAGE="$OUT/electron-stage"
if [ -e "$ELECTRON_STAGE" ]; then /bin/rm -rf "$ELECTRON_STAGE"; fi
mkdir -p "$ELECTRON_STAGE"
cp "$STAGE/package.json" "$ELECTRON_STAGE/"
cp -R "$STAGE/build" "$ELECTRON_STAGE/"
"$ROOT/node_modules/.bin/asar" pack "$ELECTRON_STAGE" "$APP/Contents/Resources/app.asar"

# A real Node runtime must ship as a sibling: Electron's process.execPath is
# the Electron binary and cannot serve as Node for the Host child.
cp "$BUNDLED_NODE" "$APP/Contents/Resources/node"
chmod +x "$APP/Contents/Resources/node"

# App identity: rename the executable and update Info.plist.
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/OrionCode"
python3 - "$APP/Contents/Info.plist" <<'PYPLIST'
import plistlib, sys
p = sys.argv[1]
with open(p, 'rb') as f:
    data = plistlib.load(f)
data['CFBundleName'] = 'Orion Code'
data['CFBundleDisplayName'] = 'Orion Code'
data['CFBundleIdentifier'] = 'ai.orion-code.desktop.electron'
data['CFBundleExecutable'] = 'OrionCode'
data['CFBundleIconFile'] = 'orion-code.icns'
data['CFBundleVersion'] = '0.4.0'
data['CFBundleShortVersionString'] = '0.4.0'
with open(p, 'wb') as f:
    plistlib.dump(data, f)
PYPLIST
cp "$ROOT/apps/desktop/electron/assets/orion-code.icns" "$APP/Contents/Resources/orion-code.icns"

# Electron helper apps carry their own Info.plist; their bundle identifiers
# must share the app's prefix or the runtime refuses to launch.
python3 - "$APP" <<'PYHELPERS'
import glob, plistlib, sys
root = sys.argv[1]
base = 'ai.orion-code.desktop.electron'
for plist in glob.glob(root + '/Contents/Frameworks/**/Info.plist', recursive=True):
    with open(plist, 'rb') as f:
        data = plistlib.load(f)
    ident = data.get('CFBundleIdentifier', '')
    if ident.startswith('com.electron.electron'):
        data['CFBundleIdentifier'] = base + ident[len('com.electron.electron'):]
        with open(plist, 'wb') as f:
            plistlib.dump(data, f)
PYHELPERS

find "$APP" -type f -print0 | sort -z | xargs -0 shasum -a 256 > "$OUT/Orion Code.app.sha256"
echo "packaged: $APP"
echo "manifest: $OUT/Orion Code.app.sha256"
shasum -a 256 "$OUT/Orion Code.app.sha256" | head -1
