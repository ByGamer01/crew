// Wrap the native window in a minimal .app so macOS launches it as an app:
// its own name and activation, and traffic lights over our own title row.
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const binary = path.join(root, 'desktop/target/release/crew-desktop');
if (!existsSync(binary)) {
  console.error('build it first: cargo build --release --manifest-path desktop/Cargo.toml');
  process.exit(1);
}

const app = path.join(root, 'desktop/app/Crew.app');
const macos = path.join(app, 'Contents/MacOS');
await mkdir(macos, { recursive: true });
await cp(binary, path.join(macos, 'crew-desktop'));
await mkdir(path.join(app, 'Contents/Resources'), { recursive: true });
await cp(path.join(root, 'assets/icon/AppIcon.icns'), path.join(app, 'Contents/Resources/AppIcon.icns'));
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
console.log(`bundle ready: ${path.relative(root, app)}`);
console.log(`open it with: CREW_REPO=${path.resolve(root)} open -n desktop/app/Crew.app`);
