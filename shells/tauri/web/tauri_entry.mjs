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

/**
 * Initializes and connects `TauriChannelTransport` on `targetWindow.vplatformBridge`,
 * then loads the shared workbench bootstrap module.
 */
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
    await transport.connect(spec);
    targetWindow.vplatformBridge = transport;
    targetWindow.addEventListener?.('beforeunload', () => {
      void transport.disconnect();
    });
  }
  await loadBootstrap();
}

if (typeof globalThis.window !== 'undefined' && typeof globalThis.document !== 'undefined') {
  const bootstrapPath = './bootstrap.mjs';
  void bootstrapTauriWorkbench(globalThis.window, () => import(bootstrapPath));
}
