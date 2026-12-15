/**
 * Preload bridge exposing a strictly scoped zero-port HostTransport to the Renderer.
 * Zero Node.js APIs leak into the workbench renderer context.
 */

import { contextBridge, ipcRenderer } from 'electron';

const notifListeners = new Map();
const binaryListeners = new Map();

ipcRenderer.on('vp:notification', (_ev, msg) => {
  const set = notifListeners.get(msg.method);
  if (!set) return;
  for (const fn of set) {
    fn(msg.params);
  }
});

ipcRenderer.on('vp:binary', (_ev, frame) => {
  const set = binaryListeners.get(frame.streamId);
  if (!set) return;
  const payload = frame.payload instanceof Uint8Array ? frame.payload : new Uint8Array(frame.payload);
  for (const fn of set) {
    fn(payload, frame.flags);
  }
});

contextBridge.exposeInMainWorld('vplatformBridge', {
  mode: 'micro-client-stdio',
  vncCrispDefault: process.env.VP_VNC_CRISP === '1' || Boolean(process.env.VNCDESKTOP),
  initialWorkspace:
    process.env.VP_INITIAL_WORKSPACE || process.env.VPLATFORM_INITIAL_WORKSPACE || undefined,
  openFolderDialog() {
    return ipcRenderer.invoke('vp:dialog.openFolder');
  },
  openFileDialog() {
    return ipcRenderer.invoke('vp:dialog.openFile');
  },
  openFilelistsDialog(defaultPath) {
    return ipcRenderer.invoke('vp:dialog.openFilelists', defaultPath);
  },
  request(method, params) {
    return ipcRenderer.invoke('vp:request', { method, params });
  },
  notify(method, params) {
    ipcRenderer.send('vp:notify', { method, params });
  },
  onNotification(method, handler) {
    let set = notifListeners.get(method);
    if (!set) {
      set = new Set();
      notifListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0 && notifListeners.get(method) === set) notifListeners.delete(method);
    };
  },
  openBinaryStream(streamId, onChunk) {
    let set = binaryListeners.get(streamId);
    if (!set) {
      set = new Set();
      binaryListeners.set(streamId, set);
    }
    set.add(onChunk);
    return {
      write(data, flags = 0) {
        ipcRenderer.send('vp:binary-write', { streamId, flags, payload: data });
      },
      close() {
        set.delete(onChunk);
        if (set.size === 0 && binaryListeners.get(streamId) === set) binaryListeners.delete(streamId);
      },
    };
  },
});
