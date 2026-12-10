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
import { BrowserWindow, app, ipcMain, protocol } from 'electron';
import { ZeroPortHostBridge } from './host_bridge.mjs';
import { resolveAppProtocolPath } from './protocol_security.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function detectLegacyLinuxOrVnc() {
  if (process.platform !== 'linux') return false;
  if (process.env.VP_VNC_CRISP === '1' || process.env.VNCDESKTOP) return true;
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

const vpRoot = process.env.VP_ROOT || path.resolve(__dirname, '../../..');
const workbenchRoot =
  process.env.VP_WEB_ROOT || path.resolve(__dirname, '../dist/web');
const hostBinary =
  process.env.VP_HOST_BIN || path.resolve(vpRoot, 'target/release/vplatform-host');

const pluginRoots = new Map();
const bridge = new ZeroPortHostBridge({ hostBinary, vpRoot });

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

  const mainWin = new BrowserWindow({
    width: 1440,
    height: 900,
    title: 'VPlatform',
    backgroundColor: '#14171d',
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // Enable native multi-monitor Dockview popout windows.
  mainWin.webContents.setWindowOpenHandler(() => ({
    action: 'allow',
    overrideBrowserWindowOptions: {
      backgroundColor: '#14171d',
      webPreferences: {
        preload: path.join(__dirname, 'preload.mjs'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    },
  }));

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

  await mainWin.loadURL('app://workbench/index.html');
});

app.on('window-all-closed', async () => {
  await bridge.shutdown();
  app.quit();
});
