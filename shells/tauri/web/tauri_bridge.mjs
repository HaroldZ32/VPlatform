/**
 * Tauri IPC channel adapter for VPlatform HostTransport.
 * The first byte identifies the payload: JSON-RPC (0x01), a binary frame (0x02),
 * or a UTF-8 host closure reason (0x03).
 */

import {
  BINARY_HEADER_BYTES,
  decodeBinaryFrameHeader,
  encodeBinaryFrame,
} from '@vplatform/contracts';

export const TAURI_CHANNEL_TAG_CONTROL = 0x01;
export const TAURI_CHANNEL_TAG_BINARY = 0x02;
export const TAURI_CHANNEL_TAG_CLOSED = 0x03;

const utf8Decoder = new TextDecoder('utf-8');
const STARTUP_TIMEOUT_MS = 10_000;

export class TauriChannelTransport {
  readonlyMode = 'tauri-ipc';
  #invoke;
  #createChannel;
  #nextId = 1;
  #pending = new Map();
  #notifHandlers = new Map();
  #binaryHandlers = new Map();
  #session;
  #connectionError;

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
    return this.#session?.connected === true;
  }

  get connectionError() {
    return this.#connectionError;
  }

  connect(spec = { kind: 'local' }) {
    if (this.#session) return this.#session.ready;
    const session = { id: crypto.getRandomValues(new Uint32Array(4)).join('-'), connected: false };
    this.#session = session;
    this.#connectionError = undefined;
    session.ready = this.#start(session, spec);
    return session.ready;
  }

  async #start(session, spec) {
    let timeout;
    try {
      const channel = this.#createChannel((raw) => {
        if (this.#session === session) this.#handlePacket(session, raw);
      });
      const startup = async () => {
        await this.#invoke('vp_host_connect', { spec, sessionId: session.id, onEvent: channel });
        if (this.#session !== session) {
          await this.#stopNative(session);
          throw session.error;
        }
        const pong = await this.#request(session, 'host/ping', {});
        if (pong?.ok !== true) throw new Error('Host did not acknowledge startup');
      };
      const deadline = new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Host startup timed out')), STARTUP_TIMEOUT_MS);
      });
      await Promise.race([startup(), deadline]);
      if (this.#session !== session) throw session.error;
      session.connected = true;
      this.#publish('host/transport.connected', {});
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (this.#retire(session, error)) await this.#stopNative(session);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  #handlePacket(session, raw) {
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw);
    if (bytes.byteLength < 2) return;
    const tag = bytes[0];
    const body = bytes.subarray(1);

    if (tag === TAURI_CHANNEL_TAG_CLOSED) {
      this.#retire(session, new Error(utf8Decoder.decode(body)));
      return;
    }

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
        this.#publish(msg.method, msg.params);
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
    const session = this.#session;
    if (!session?.connected) {
      return Promise.reject(new Error(this.#connectionError ?? 'Host is not connected'));
    }
    return this.#request(session, method, params);
  }

  #request(session, method, params) {
    const id = this.#nextId++;
    const json = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#send(session, 'vp_control_send', { json }).catch((error) => {
        if (this.#pending.delete(id)) reject(error);
      });
    });
  }

  notify(method, params = {}) {
    const session = this.#session;
    if (!session?.connected) return;
    const json = JSON.stringify({ jsonrpc: '2.0', method, params });
    void this.#send(session, 'vp_control_send', { json }).catch((error) => {
      console.error('Host notification could not be sent', error);
    });
  }

  async #send(session, command, args) {
    try {
      await this.#invoke(command, { ...args, sessionId: session.id });
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (this.#retire(session, error)) await this.#stopNative(session);
      throw error;
    }
  }

  #publish(method, params) {
    for (const fn of this.#notifHandlers.get(method) ?? []) {
      try {
        fn(params);
      } catch (error) {
        console.error(`Host notification handler failed for ${method}`, error);
      }
    }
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
    const session = this.#session;
    let set = this.#binaryHandlers.get(streamId);
    if (!set) {
      set = new Set();
      this.#binaryHandlers.set(streamId, set);
    }
    set.add(onChunk);
    return {
      write: (data, flags = 0) => {
        if (!session?.connected || this.#session !== session) {
          throw new Error('Host stream session is disconnected');
        }
        const payload = data instanceof Uint8Array ? data : new Uint8Array(data);
        const frame = encodeBinaryFrame(streamId, flags, payload);
        void this.#send(session, 'vp_binary_send', { bytes: Array.from(frame) }).catch((error) => {
          console.error('Host binary frame could not be sent', error);
        });
      },
      close: () => {
        set.delete(onChunk);
        if (set.size === 0 && this.#binaryHandlers.get(streamId) === set) this.#binaryHandlers.delete(streamId);
      },
    };
  }

  #retire(session, error) {
    if (this.#session !== session) return false;
    this.#session = undefined;
    session.error = error;
    this.#connectionError = error.message;
    for (const waiter of this.#pending.values()) waiter.reject(error);
    this.#pending.clear();
    this.#binaryHandlers.clear();
    this.#publish('host/transport.closed', { reason: error.message });
    return true;
  }

  async #stopNative(session) {
    try {
      await this.#invoke('vp_host_disconnect', { sessionId: session.id });
    } catch (error) {
      console.error('Host session could not be closed', error);
    }
  }

  async disconnect() {
    const session = this.#session;
    if (!session) return;
    this.#retire(session, new Error('Host disconnected'));
    await this.#stopNative(session);
  }
}
