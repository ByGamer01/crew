#!/usr/bin/env bash
# Linux, portable: a folder with the binary, the menu entry and an installer,
# packed as a tarball. No FUSE, no root, no daemon.
#
#   scripts/package-linux.sh
#
# Produces dist/crew-linux-<arch>.tar.gz, which unpacks to a folder whose
# install.sh puts crew in ~/.local/bin and in the applications menu.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
arch="$(uname -m)"
name="crew-linux-$arch"
stage="$root/dist/$name"

if [[ ! -x "$root/desktop/target/release/crew-desktop" ]]; then
  echo "build it first: cargo build --release --manifest-path desktop/Cargo.toml" >&2
  exit 1
fi

rm -rf "$stage"
mkdir -p "$stage"

install -m 755 "$root/desktop/target/release/crew-desktop" "$stage/crew-desktop"

cat > "$stage/crew.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=crew
Comment=A team of local coding agents on one board
Exec=crew-desktop %f
Icon=crew
Terminal=false
Categories=Development;
StartupWMClass=crew
DESKTOP

cat > "$stage/crew.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#0a0a0a"/>
  <circle cx="20" cy="24" r="6" fill="#3a5cfa"/>
  <circle cx="44" cy="24" r="6" fill="#f5f5f5"/>
  <circle cx="32" cy="44" r="6" fill="#34d399"/>
  <path d="M25 27l14 0M23 29l7 10M41 29l-7 10" stroke="#a1a1a1" stroke-width="1.5" opacity=".7"/>
</svg>
SVG

cat > "$stage/install.sh" <<'INSTALL'
#!/usr/bin/env bash
# Put crew where the session finds it. No root: everything goes in your home.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
bin_dir="${XDG_BIN_HOME:-$HOME/.local/bin}"
apps_dir="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
icon_dir="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"

mkdir -p "$bin_dir" "$apps_dir" "$icon_dir"
install -m 755 "$here/crew-desktop" "$bin_dir/crew-desktop"
install -m 644 "$here/crew.svg" "$icon_dir/crew.svg"
install -m 644 "$here/crew.desktop" "$apps_dir/crew.desktop"
command -v update-desktop-database >/dev/null && update-desktop-database "$apps_dir" || true

echo "installed: $bin_dir/crew-desktop"
echo "open it from the applications menu, or run: crew-desktop /path/to/repo"
echo "if ~/.local/bin is not on your PATH, add it in your shell profile"
INSTALL
chmod +x "$stage/install.sh"

cat > "$stage/README.txt" <<'TXT'
crew — a team of local coding agents on one board

1. ./install.sh          (no root: ~/.local/bin and the applications menu)
2. Open "crew" from the menu, or run: crew-desktop /path/to/your/project

The window is native (Rust + GPUI, no webview) and talks to the agent CLIs you
already have installed and signed in: claude, agy, codex, ollama.
Sign them in from the window's "Your AIs" tab.

The browser stays available with: crew ui
TXT

mkdir -p "$root/dist"
tar -czf "$root/dist/$name.tar.gz" -C "$root/dist" "$name"
echo "packed: dist/$name.tar.gz"
