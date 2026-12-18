#!/usr/bin/env bash
# Build the self-contained Crew.app and pack it as a versioned macOS DMG.
# The app is not signed; the first open may require right-click > Open.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
arch="$(uname -m)"
version="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).version)" "$root/package.json")"
commit="$(git -C "$root" rev-parse --short=12 HEAD)"
dirty=''
if [[ -n "$(git -C "$root" status --porcelain)" ]]; then
  dirty='-dirty'
fi
dmg="$root/dist/crew-macos-$arch-$version-$commit$dirty.dmg"

cargo build --release --manifest-path "$root/desktop/Cargo.toml"
node "$root/scripts/desktop-bundle.mjs"
mkdir -p "$root/dist"
hdiutil create -quiet -volname "Crew $version" -srcfolder "$root/desktop/app/Crew.app" -ov -format UDZO "$dmg"
echo "packed: ${dmg#"$root"/}"
