#!/usr/bin/env bash
# Put the window on this Linux desktop: binary in ~/.local/bin, entry in the
# applications menu, so it starts from the launcher like any other app.
#
#   scripts/install-linux-desktop.sh
#
# Needs the build first (see the Linux section of README.md); this script only
# copies what `cargo build --release` produced.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
binary="$root/desktop/target/release/crew-desktop"
bin_dir="${XDG_BIN_HOME:-$HOME/.local/bin}"
apps_dir="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
icon_dir="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"

if [[ ! -x "$binary" ]]; then
  echo "no binary at desktop/target/release/crew-desktop" >&2
  echo "build it first: cargo build --release --manifest-path desktop/Cargo.toml" >&2
  exit 1
fi

mkdir -p "$bin_dir" "$apps_dir" "$icon_dir"
install -m 755 "$binary" "$bin_dir/crew-desktop"

# The mark: three peers and the line they share.
cat > "$icon_dir/crew.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#0a0a0a"/>
  <circle cx="20" cy="24" r="6" fill="#3a5cfa"/>
  <circle cx="44" cy="24" r="6" fill="#f5f5f5"/>
  <circle cx="32" cy="44" r="6" fill="#34d399"/>
  <path d="M25 27l14 0M23 29l7 10M41 29l-7 10" stroke="#a1a1a1" stroke-width="1.5" opacity=".7"/>
</svg>
SVG

cat > "$apps_dir/crew.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=crew
Comment=A team of local coding agents in one group chat
Exec=$bin_dir/crew-desktop %f
Icon=crew
Terminal=false
Categories=Development;
StartupWMClass=crew
DESKTOP

chmod 644 "$apps_dir/crew.desktop" "$icon_dir/crew.svg"
command -v update-desktop-database >/dev/null && update-desktop-database "$apps_dir" || true

echo "installed: $bin_dir/crew-desktop"
echo "launcher:  $apps_dir/crew.desktop"
echo "open it from the applications menu, or run: crew-desktop /path/to/repo"
