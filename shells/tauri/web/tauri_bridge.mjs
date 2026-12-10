/**
 * Tauri V2 `tauri::ipc::Channel<Vec<u8>>` adapter implementing VPlatform Contract 0 `HostTransport`
 * (`mode: 'tauri-ipc'`) with strictly zero TCP listening ports.
 *
 * Wire envelope over Tauri Channel:
 *   byte 0 == 0x01: UTF-8 JSON-RPC 2.0 control message (response or server notification)
 *   byte 0 == 0x02: Raw 9-byte little-endian BinaryFrameHeader + binary payload (PTY / Task / VPW1 LOD)
 */

import {
  BINARY_HEADER_BYTES,
  decodeBinaryFrameHeader,
  encodeBinaryFrame,
} from '../../../packages/contracts/dist/binaryFrame.js';

export const TAURI_CHANNEL_TAG_CONTROL = 0x01;
export const TAURI_CHANNEL_TAG_BINARY = 0x02;

const utf8Decoder = new TextDecoder('utf-8');

export class TauriChannelTransport {
  readonlyMode = 'tauri-ipc';
  #invoke;
  #createChannel;
  #nextId = 1;
  #pending = new Map();
  #notifHandlers = new Map();
  #binaryHandlers = new Map();
  #connected = false;

  /**
   * @param {{
   *   invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
   *   createChannel: (onMessage: (bytes: Uint8Array | number[]) => void) => unknown,
   * }} tauriApi
   */
  constructor(tauriApi) {
    if (!tauriApi || typeof tauriApi.invoke !== 'function' || typeof tauriApi.createChannel !== 'function') {
      throw new Error('TauriChannelTransport requires { invoke, createChannel }');
    }
    this.#invoke = tauriApi.invoke;
    this.#createChannel = tauriApi.createChannel;
  }

  get mode() {
    return this.readonlyMode;
  }

  get isConnected() {
    return this.#connected;
  }

  async connect(spec = { kind: 'local' }) {
    const channel = this.#createChannel((raw) => this.handleChannelPacket(raw));
    await this.#invoke('vp_host_connect', { spec, onEvent: channel });
    this.#connected = true;
  }

  /**
   * Decodes one envelope delivered from Rust `tauri::ipc::Channel<Vec<u8>>`.
   */
  handleChannelPacket(raw) {
    const bytes = raw instanceof Uint8Array ? raw : Uint8Array.from(raw);
    if (bytes.byteLength < 2) return;
    const tag = bytes[0];
    const body = bytes.subarray(1);

    if (tag === TAURI_CHANNEL_TAG_CONTROL) {
      const msg = JSON.parse(utf8Decoder.decode(body));
      if (msg.id !== undefined && msg.method === undefined) {
        const waiter = this.#pending.get(msg.id);
        if (waiter) {
          this.#pending.delete(msg.id);
          if (msg.error) {
            waiter.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
          } else {
            waiter.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        const set = this.#notifHandlers.get(msg.method);
        if (set) {
          for (const fn of set) {
            fn(msg.params);
          }
        }
      }
      return;
    }

    if (tag === TAURI_CHANNEL_TAG_BINARY) {
      if (body.byteLength < BINARY_HEADER_BYTES) return;
      const hdr = decodeBinaryFrameHeader(body.subarray(0, BINARY_HEADER_BYTES));
      const payload = body.subarray(
        BINARY_HEADER_BYTES,
        Math.min(body.byteLength, BINARY_HEADER_BYTES + hdr.payloadLen),
      );
      const set = this.#binaryHandlers.get(hdr.streamId);
      if (set) {
        for (const fn of set) {
          fn(payload, hdr.flags);
        }
      }
    }
  }

  request(method, params = {}) {
    if (!this.#connected) {
      return Promise.reject(new Error('TauriChannelTransport is not connected'));
    }
    const id = this.#nextId++;
    const msg = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      Promise.resolve(this.#invoke('vp_control_send', { json: JSON.stringify(msg) })).catch((err) => {
        if (this.#pending.delete(id)) {
          reject(err);
        }
      });
    });
  }

  notify(method, params = {}) {
    if (!this.#connected) return;
    const msg = { jsonrpc: '2.0', method, params };
    void Promise.resolve(this.#invoke('vp_control_send', { json: JSON.stringify(msg) })).catch(() => {});
  }

  onNotification(method, handler) {
    let set = this.#notifHandlers.get(method);
    if (!set) {
      set = new Set();
      this.#notifHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.#notifHandlers.delete(method);
    };
  }

  openBinaryStream(streamId, onChunk) {
    let set = this.#binaryHandlers.get(streamId);
    if (!set) {
      set = new Set();
      this.#binaryHandlers.set(streamId, set);
    }
    set.add(onChunk);
    return {
      write: (data, flags = 0) => {
        if (!this.#connected) {
          throw new Error('TauriChannelTransport is not connected');
        }
        const payload = data instanceof Uint8Array ? data : new Uint8Array(data);
        const frame = encodeBinaryFrame(streamId, flags, payload);
        void Promise.resolve(this.#invoke('vp_binary_send', { bytes: Array.from(frame) })).catch(
          () => {},
        );
      },
      close: () => {
        set.delete(onChunk);
        if (set.size === 0) this.#binaryHandlers.delete(streamId);
      },
    };
  }

  async disconnect() {
    this.#connected = false;
    for (const [, waiter] of this.#pending) {
      waiter.reject(new Error('TauriChannelTransport disconnected'));
    }
    this.#pending.clear();
    await Promise.resolve(this.#invoke('vp_host_disconnect', {})).catch(() => {});
  }
}
