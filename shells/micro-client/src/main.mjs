/**
 * Thin Zero-Port Electron Micro-Client Shell (~150 lines, 0 Node business logic).
 *
 * Responsibilities:
 * 1. Linux kernel < 4.15 (CentOS 7.9) & VNC software rendering safety switches (`--no-sandbox`, `--disable-gpu`).
 * 2. Privileged zero-port `app://workbench/` & `app://plugins/<id>/` protocol handling.
 * 3. Spawning pure-Rust `vplatform-host` over 5-FD OS anonymous pipes (`0` TCP ports).
 * 4. Native multi-monitor Dockview popout window creation (`setWindowOpenHandler`).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, Menu, app, dialog, ipcMain, protocol } from 'electron';
import { ZeroPortHostBridge } from './host_bridge.mjs';
import { resolveAppProtocolPath } from './protocol_security.mjs';
import { basicEditorURL, watchRenderer } from './renderer_health.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function detectLegacyLinuxOrVnc() {
  if (process.platform !== 'linux') return false;
  if (process.env.VP_VNC_CRISP === '1' || process.env.VNCDESKTOP || process.env.VP_EXEC_LOADER) {
    return true;
  }
  const parts = os.release().split('.');
  const major = Number.parseInt(parts[0] ?? '5', 10);
  const minor = Number.parseInt(parts[1] ?? '0', 10);
  return major < 4 || (major === 4 && minor < 15);
}

if (detectLegacyLinuxOrVnc()) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-dev-shm-usage');
  process.env.VP_VNC_CRISP = '1';
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const vpRoot =
  process.env.VP_ROOT || process.env.VPLATFORM_ROOT || path.resolve(__dirname, '../../..');
const defaultWebRoot = fs.existsSync(path.resolve(__dirname, '../web/index.html'))
  ? path.resolve(__dirname, '../web')
  : path.resolve(__dirname, '../dist/web');
const workbenchRoot =
  process.env.VP_WEB_ROOT || process.env.VPLATFORM_WEB_DIR || defaultWebRoot;
const hostBinary =
  process.env.VP_HOST_BIN ||
  process.env.VPLATFORM_HOST_BIN ||
  (fs.existsSync(path.resolve(vpRoot, 'vplatform'))
    ? path.resolve(vpRoot, 'vplatform')
    : path.resolve(vpRoot, 'target/release/vplatform-host'));
const preloadScript = fs.existsSync(path.join(__dirname, 'preload.cjs'))
  ? path.join(__dirname, 'preload.cjs')
  : path.join(__dirname, 'preload.mjs');

if (!process.env.VP_INITIAL_WORKSPACE && !process.env.VPLATFORM_INITIAL_WORKSPACE) {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '--workspace' && argv[i + 1]) {
      process.env.VP_INITIAL_WORKSPACE = path.resolve(argv[i + 1]);
      break;
    }
    if (arg.startsWith('--workspace=')) {
      process.env.VP_INITIAL_WORKSPACE = path.resolve(arg.slice('--workspace='.length));
      break;
    }
    if (arg.startsWith('-')) continue;
    const resolved = path.resolve(arg);
    if (resolved === path.resolve(__dirname)) continue;
    try {
      const stat = fs.statSync(resolved);
      if (stat.isDirectory() || (stat.isFile() && path.basename(resolved) === 'vplatform.toml')) {
        process.env.VP_INITIAL_WORKSPACE = resolved;
        break;
      }
    } catch {
      // Ignore non-directory CLI arguments.
    }
  }
}

const pluginRoots = new Map();
const bridge = new ZeroPortHostBridge({ hostBinary, vpRoot });
bridge.onError((err) => {
  console.error(`[vplatform-shell] host bridge error: ${err.message}`);
});

async function syncDiscoveredPluginRoots() {
  const report = await bridge.request('host/plugins.list', { refresh: true });
  pluginRoots.clear();
  for (const rec of report.active ?? []) {
    pluginRoots.set(rec.id, rec.root_dir);
  }
  return report;
}

app.whenReady().then(async () => {
  bridge.start();
  await syncDiscoveredPluginRoots();

  protocol.handle('app', async (request) => {
    try {
      const { filePath, mimeType } = resolveAppProtocolPath(request.url, {
        workbenchRoot,
        pluginRoots,
      });
      const bytes = await fs.promises.readFile(filePath);
      return new Response(bytes, {
        status: 200,
        headers: { 'content-type': mimeType },
      });
    } catch (err) {
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
      return new Response(String(err?.message ?? err), {
        status,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
  });

  Menu.setApplicationMenu(null);

  const mainWin = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: 'VPlatform — EDA Workbench',
    backgroundColor: '#0F1622',
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadScript,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // Enable native multi-monitor Dockview popout windows.
  mainWin.webContents.setWindowOpenHandler(() => ({
    action: 'allow',
    overrideBrowserWindowOptions: {
      backgroundColor: '#0F1622',
      autoHideMenuBar: true,
      webPreferences: {
        preload: preloadScript,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    },
  }));

  ipcMain.handle('vp:dialog.openFolder', async (ev) => {
    const win = BrowserWindow.fromWebContents(ev.sender) ?? mainWin;
    const res = await dialog.showOpenDialog(win, {
      title: 'Open RTL Workspace Folder',
      properties: ['openDirectory'],
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('vp:dialog.openFile', async (ev) => {
    const win = BrowserWindow.fromWebContents(ev.sender) ?? mainWin;
    const res = await dialog.showOpenDialog(win, {
      title: 'Open Project, HDL Source or Filelist',
      properties: ['openFile'],
      filters: [
        { name: 'Project / HDL / Filelist', extensions: ['toml', 'sv', 'svh', 'svi', 'v', 'vh', 'vl', 'vhd', 'vhdl', 'f', 'F', 'fl', 'flist'] },
        { name: 'HDL Sources (*.sv *.v *.vhd *.vhdl)', extensions: ['sv', 'svh', 'svi', 'v', 'vh', 'vl', 'vhd', 'vhdl'] },
        { name: 'Filelists (*.f *.F *.fl *.flist)', extensions: ['f', 'F', 'fl', 'flist'] },
        { name: 'Constraints & Config (*.sdc *.sgdc *.tcl *.toml)', extensions: ['sdc', 'sgdc', 'tcl', 'upf', 'toml', 'py', 'scala'] },
        { name: 'All Files (*)', extensions: ['*'] },
      ],
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('vp:dialog.openFilelists', async (ev, defaultPath) => {
    const win = BrowserWindow.fromWebContents(ev.sender) ?? mainWin;
    const res = await dialog.showOpenDialog(win, {
      title: 'Import Project Filelist(s)',
      defaultPath: typeof defaultPath === 'string' && defaultPath.trim() ? defaultPath : undefined,
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Verilog / SystemVerilog Filelists (*.f *.F *.fl *.flist)', extensions: ['f', 'F', 'fl', 'flist'] },
        { name: 'All Files (*)', extensions: ['*'] },
      ],
    });
    return res.canceled ? [] : res.filePaths;
  });

  ipcMain.handle('vp:request', async (_ev, { method, params }) => {
    const res = await bridge.request(method, params);
    if (method === 'host/plugins.list') {
      pluginRoots.clear();
      for (const rec of res.active ?? []) {
        pluginRoots.set(rec.id, rec.root_dir);
      }
    }
    return res;
  });

  ipcMain.on('vp:notify', (_ev, { method, params }) => {
    bridge.notify(method, params);
  });

  ipcMain.on('vp:binary-write', (_ev, { streamId, flags, payload }) => {
    const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    bridge.sendBinaryFrame(streamId, flags, bytes);
  });

  bridge.onNotification((msg) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('vp:notification', msg);
    }
  });

  bridge.onBinaryFrame((frame) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('vp:binary', frame);
    }
  });

  const smokeErrors = [];
  if (process.env.VP_GUI_SMOKE_TEST === '1') {
    mainWin.webContents.on('console-message', (ev) => {
      if (ev?.level === 'error') {
        smokeErrors.push(String(ev.message ?? ''));
      }
    });
    mainWin.webContents.on('render-process-gone', (_ev, details) => {
      console.error('VP_GUI_SMOKE_FAIL renderer crashed:', JSON.stringify(details));
      void bridge.shutdown().finally(() => app.exit(1));
    });
  } else {
    watchRenderer(mainWin, dialog);
  }

  app.on('child-process-gone', (_event, { type, reason, exitCode }) => {
    if (reason !== 'clean-exit') console.error(`[vplatform-shell] ${type} stopped (reason=${reason}, exitCode=${exitCode})`);
  });
  await mainWin.loadURL(process.argv.includes('--basic-editor') ? basicEditorURL : 'app://workbench/index.html');

  if (process.env.VP_GUI_SMOKE_TEST === '1') {
    const expectWorkspace = Boolean(
      process.env.VP_INITIAL_WORKSPACE || process.env.VPLATFORM_INITIAL_WORKSPACE,
    );
    const deadline = Date.now() + 10_000;
    let state = null;
    while (Date.now() < deadline) {
      state = await mainWin.webContents.executeJavaScript(`({
        title: document.title,
        ipc: document.getElementById('vp-status-ipc')?.textContent ?? '',
        plugins: document.getElementById('vp-status-plugins')?.textContent ?? '',
        vnc: document.getElementById('vp-vnc-toggle')?.textContent ?? '',
        workspace: document.getElementById('vp-welcome-workspace-status')?.textContent ?? '',
        pluginList: document.getElementById('vp-welcome-plugin-list')?.textContent ?? '',
        hasDockview: Boolean(document.querySelector('.dv-dockview')),
      })`);
      const ipcReady = state.ipc.includes('tcp_listeners=0');
      const wsReady = !expectWorkspace || state.workspace.startsWith('Workspace ready:');
      if (ipcReady && wsReady && state.hasDockview) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    const ok =
      Boolean(state) &&
      state.ipc.includes('tcp_listeners=0') &&
      state.hasDockview &&
      (!expectWorkspace || state.workspace.startsWith('Workspace ready:')) &&
      smokeErrors.length === 0;
    let dialogOpened = false;
    if (ok && process.env.VP_GUI_SMOKE_DIALOG === '1') {
      void dialog
        .showOpenDialog(mainWin, {
          title: 'Open RTL Workspace Folder',
          properties: ['openDirectory'],
        })
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
      dialogOpened = !mainWin.isDestroyed();
    }
    const finalOk = ok && (process.env.VP_GUI_SMOKE_DIALOG !== '1' || dialogOpened) && smokeErrors.length === 0;
    if (finalOk && process.env.VP_GUI_CAPTURE_PNG) {
      await new Promise((r) => setTimeout(r, 1200));
      const img = await mainWin.webContents.capturePage();
      fs.writeFileSync(process.env.VP_GUI_CAPTURE_PNG, img.toPNG());
    }
    console.log(
      `${finalOk ? 'VP_GUI_SMOKE_OK' : 'VP_GUI_SMOKE_FAIL'} ${JSON.stringify({ state, dialogOpened, smokeErrors })}`,
    );
    await bridge.shutdown();
    app.exit(finalOk ? 0 : 1);
  }
});

app.on('window-all-closed', async () => {
  await bridge.shutdown();
  app.quit();
});
