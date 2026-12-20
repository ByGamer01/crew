// Wrap the native window and its CLI in a minimal .app so macOS launches it as
// an app: its own name and activation, and traffic lights over our title row.
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const binary = path.join(root, 'desktop/target/release/crew-desktop');
if (!existsSync(binary)) {
  console.error('build it first: cargo build --release --manifest-path desktop/Cargo.toml');
  process.exit(1);
}

const app = path.join(root, 'desktop/app/Crew.app');
const macos = path.join(app, 'Contents/MacOS');
const resources = path.join(app, 'Contents/Resources');
await mkdir(macos, { recursive: true });
await cp(binary, path.join(macos, 'crew-desktop'));
await mkdir(resources, { recursive: true });
await cp(path.join(root, 'assets/icon/AppIcon.icns'), path.join(resources, 'AppIcon.icns'));

// The window prefers this CLI over the checkout that compiled the binary, so
// the .app keeps working when it moves to another folder or another Mac.
const bundledSrc = path.join(resources, 'src');
await rm(bundledSrc, { recursive: true, force: true });
await cp(path.join(root, 'src'), bundledSrc, { recursive: true });
await cp(path.join(root, 'package.json'), path.join(resources, 'package.json'));
await cp(path.join(root, 'LICENSE'), path.join(resources, 'LICENSE'));

const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
await writeFile(path.join(app, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>crew-desktop</string>
  <key>CFBundleIdentifier</key><string>dev.crew.desktop</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleName</key><string>crew</string>
  <key>CFBundleDisplayName</key><string>crew</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
`);
// Sign last, once every file is inside: a signature made before the Resources
// existed is what made Gatekeeper say "code has no resources". CREW_SIGN_ID is
// a Developer ID ("Developer ID Application: …"); without it the bundle is
// signed ad-hoc, which is consistent but still needs right-click > Open.
if (process.platform === 'darwin') {
  const id = process.env.CREW_SIGN_ID || '-';
  const flags = id === '-' ? [] : ['--options', 'runtime', '--timestamp'];
  execFileSync('codesign', ['--force', '--deep', '--sign', id, ...flags, app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
}
console.log(`bundle ready: ${path.relative(root, app)} (native window + bundled CLI)`);
console.log(`open it with: CREW_REPO=${path.resolve(root)} open -n desktop/app/Crew.app`);
