# Windows: the .exe with the notes next to it, zipped.
#
#   powershell -File scripts/package-windows.ps1
#
# Produces dist\crew-windows-x64.zip; unzip it anywhere and run crew-desktop.exe
# with the project folder, or set CREW_REPO and run it.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$exe = Join-Path $root 'desktop\target\release\crew-desktop.exe'
if (-not (Test-Path $exe)) {
  Write-Error 'build it first: cargo build --release --manifest-path desktop/Cargo.toml'
}
$stage = Join-Path $root 'dist\crew-windows-x64'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Path $stage -Force | Out-Null
Copy-Item $exe $stage
@'
crew - a team of local coding agents on one board

Run:      crew-desktop.exe C:\path\to\your\project
Or:       set CREW_REPO=C:\path\to\your\project  then  crew-desktop.exe

The window is native (Rust + GPUI, no webview) and talks to the agent CLIs you
already have installed and signed in: claude, agy, codex, ollama.
Sign them in from the window's "Your AIs" tab.

The browser stays available with: crew ui
'@ | Set-Content -Encoding utf8 (Join-Path $stage 'README.txt')
$zip = Join-Path $root 'dist\crew-windows-x64.zip'
if (Test-Path $zip) { Remove-Item -Force $zip }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip
Write-Output "packed: dist\crew-windows-x64.zip"
