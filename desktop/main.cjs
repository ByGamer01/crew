// Electron shell for `crew ui`: the window loads the same local app the browser
// would, and the server is a child process of the window.
const { app, BrowserWindow, Menu, dialog } = require('electron');
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');

const SMOKE = process.argv.includes('--smoke');
const repoArg = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const repo = path.resolve(repoArg ?? process.cwd());
const cli = path.join(__dirname, '..', 'src', 'cli.ts');

let child = null;
let win = null;
let quitting = false;

function fail(message) {
  if (SMOKE) {
    console.error('SMOKE_FAIL', message);
    app.exit(1);
    return;
  }
  dialog.showErrorBox('crew', message);
  app.quit();
}

function nodeBinary() {
  // The CLI needs Node 24+ for node:sqlite, so prefer the user's own node and
  // only fall back to Electron acting as node.
  try {
    execFileSync('node', ['--version'], { stdio: 'ignore', timeout: 3000 });
    return { cmd: 'node', env: process.env };
  } catch {
    return { cmd: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
  }
}

function startServer() {
  const { cmd, env } = nodeBinary();
  child = spawn(cmd, [cli, 'ui', '--no-open', '--port', '0', '--json'], {
    cwd: repo,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let out = '';
  let err = '';
  let opened = false;

  child.stdout.on('data', (chunk) => {
    out += String(chunk);
    for (const raw of out.split('\n')) {
      const line = raw.trim();
      if (!line.startsWith('{')) continue;
      try {
        const { url } = JSON.parse(line);
        if (url && !opened) {
          opened = true;
          openWindow(url);
        }
      } catch {
        /* not the ready line yet */
      }
    }
  });

  child.stderr.on('data', (chunk) => (err += String(chunk)));

  child.on('error', (error) => fail(`could not start the server: ${error.message}`));

  child.on('exit', (code) => {
    if (quitting) return;
    fail(opened ? 'the server stopped' : `the server exited (code ${code})\n${err.trim()}`);
  });
}

function openWindow(url) {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 940,
    minHeight: 620,
    backgroundColor: '#0c0d10',
    title: 'crew',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadURL(url);
  win.once('ready-to-show', () => win.show());

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/.test(target)) require('electron').shell.openExternal(target);
    return { action: 'deny' };
  });

  if (SMOKE) {
    win.webContents.once('did-finish-load', () => {
      console.log(`SMOKE_OK ${url} ${win.getBounds().width}x${win.getBounds().height}`);
      setTimeout(() => app.quit(), 300);
    });
    win.webContents.once('did-fail-load', (_e, code, description) => {
      console.error('SMOKE_FAIL', code, description);
      app.exit(1);
    });
  }

  win.on('closed', () => {
    win = null;
    app.quit();
  });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.setName('crew');

app.on('before-quit', () => {
  quitting = true;
  if (child) child.kill('SIGTERM');
});

app.on('window-all-closed', () => app.quit());

app.whenReady().then(() => {
  buildMenu();
  startServer();
});
