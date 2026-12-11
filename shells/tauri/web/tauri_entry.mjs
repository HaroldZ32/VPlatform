/**
 * Tauri V2 frontend entry point: connects `TauriChannelTransport` to `vp_host_connect`
 * and installs `window.vplatformBridge` BEFORE loading the shared Cordis workbench bootstrap.
 */

import { TauriChannelTransport } from './tauri_bridge.mjs';

export function resolveConnectSpecFromSearch(search = '') {
  const params = new URLSearchParams(search);
  const sshHost = params.get('sshHost')?.trim();
  if (sshHost) {
    const portRaw = params.get('sshPort');
    const port = portRaw ? Number.parseInt(portRaw, 10) : undefined;
    return {
      kind: 'ssh',
      host: sshHost,
      user: params.get('sshUser')?.trim() || undefined,
      port: Number.isInteger(port) ? port : undefined,
      remote_host_binary: params.get('remoteHostBinary')?.trim() || 'vplatform-host',
      remote_vp_root: params.get('remoteVpRoot')?.trim() || undefined,
    };
  }
  return {
    kind: 'local',
    host_binary: params.get('hostBinary')?.trim() || 'vplatform-host',
    vp_root: params.get('vpRoot')?.trim() || undefined,
  };
}

export function resolveTauriPluginAssetUrl(record, protocol) {
  const origin = protocol === 'http:' || protocol === 'https:'
    ? `${protocol}//vp-plugin.localhost`
    : 'vp-plugin://localhost';
  const entry = record.manifest.web.entry.split('/').map(encodeURIComponent).join('/');
  return `${origin}/${encodeURIComponent(record.id)}/${entry}`;
}

function installRetry(targetWindow, transport, connect) {
  const document = targetWindow.document;
  const status = document?.getElementById('vp-status-ipc');
  if (!status) return;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'vp-status-pill';
  retry.textContent = 'Reconnect host';
  retry.hidden = true;
  status.after(retry);
  transport.onNotification('host/transport.connected', () => { retry.hidden = true; });
  transport.onNotification('host/transport.closed', () => { retry.hidden = false; });
  retry.addEventListener('click', async () => {
    retry.disabled = true;
    status.textContent = 'IPC: reconnecting';
    try {
      await connect();
    } catch (error) {
      status.textContent = `IPC: disconnected — ${error.message}`;
    } finally {
      retry.disabled = false;
    }
  });
}
export async function bootstrapTauriWorkbench(targetWindow, loadBootstrap) {
  const core = targetWindow?.__TAURI__?.core;
  if (core && typeof core.invoke === 'function' && typeof core.Channel === 'function') {
    const transport = new TauriChannelTransport({
      invoke: (cmd, args) => core.invoke(cmd, args),
      createChannel: (onMessage) => {
        const ch = new core.Channel();
        ch.onmessage = onMessage;
        return ch;
      },
    });
    const spec = resolveConnectSpecFromSearch(targetWindow.location?.search ?? '');
    const connect = () => transport.connect(spec);
    targetWindow.vplatformBridge = transport;
    targetWindow.vplatformPluginAssetUrl = (record) => {
      if (spec.kind === 'ssh') throw new Error('Plugin web assets require a local host connection');
      return resolveTauriPluginAssetUrl(record, targetWindow.location?.protocol);
    };
    installRetry(targetWindow, transport, connect);
    targetWindow.addEventListener?.('beforeunload', () => {
      void transport.disconnect();
    });
    try {
      await connect();
    } catch (error) {
      const status = targetWindow.document?.getElementById('vp-status-ipc');
      if (status) status.textContent = `IPC: disconnected — ${error.message}`;
    }
  }
  await loadBootstrap();
}

if (typeof globalThis.window !== 'undefined' && typeof globalThis.document !== 'undefined') {
  const bootstrapPath = './bootstrap.mjs';
  void bootstrapTauriWorkbench(globalThis.window, () => import(bootstrapPath));
}
