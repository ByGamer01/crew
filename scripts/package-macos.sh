#!/usr/bin/env bash
# macOS: the .app the bundle script writes, packed as a .dmg you can drag.
#
#   scripts/package-macos.sh
#
# The window is not signed; the first open needs right-click > Open, or
# `xattr -dr com.apple.quarantine /Applications/crew.app` after copying it.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
arch="$(uname -m)"
dmg="$root/dist/crew-macos-$arch.dmg"

if [[ ! -x "$root/desktop/target/release/crew-desktop" ]]; then
  echo "build it first: cargo build --release --manifest-path desktop/Cargo.toml" >&2
  exit 1
fi

node "$root/scripts/desktop-bundle.mjs" >/dev/null
mkdir -p "$root/dist"
rm -f "$dmg"
hdiutil create -quiet -volname crew -srcfolder "$root/desktop/app/Crew.app" -ov -format UDZO "$dmg"
echo "packed: dist/crew-macos-$arch.dmg"
