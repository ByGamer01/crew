#!/usr/bin/env bash
# Build the self-contained Crew.app and pack it as a versioned macOS DMG.
# Signed ad-hoc by default: the first open needs right-click > Open, or
#   xattr -dr com.apple.quarantine /Applications/Crew.app
# With an Apple Developer ID the DMG is signed and notarized, and opens with no warning:
#   CREW_SIGN_ID="Developer ID Application: Name (TEAMID)" CREW_NOTARY_PROFILE=crew-notary scripts/package-macos.sh
# (store the profile once: xcrun notarytool store-credentials crew-notary)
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
if [[ -n "${CREW_SIGN_ID:-}" && -n "${CREW_NOTARY_PROFILE:-}" ]]; then
  codesign --force --sign "$CREW_SIGN_ID" --timestamp "$dmg"
  xcrun notarytool submit "$dmg" --keychain-profile "$CREW_NOTARY_PROFILE" --wait
  xcrun stapler staple "$dmg"
fi
echo "packed: ${dmg#"$root"/}"
