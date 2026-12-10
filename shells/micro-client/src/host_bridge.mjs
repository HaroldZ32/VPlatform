/**
 * Zero-port 5-FD OS anonymous pipe bridge between Micro-Client Main and `vplatform-host`:
 *   fd 0 (stdin)  <- JSON-RPC 2.0 Content-Length frames
 *   fd 1 (stdout) -> JSON-RPC 2.0 Content-Length frames
 *   fd 2 (stderr) -> inherited diagnostic logs
 *   fd 3 (pipe)   <- 9-byte little-endian binary frames
 *   fd 4 (pipe)   -> 9-byte little-endian binary frames
 */

import { spawn } from 'node:child_process';
import {
  BinaryFrameStreamDecoder,
  encodeBinaryFrame,
} from '../../../packages/contracts/dist/binaryFrame.js';

export class ZeroPortHostBridge {
  #child = null;
  #nextId = 1;
  #pending = new Map();
  #notifHandlers = new Set();
  #binaryHandlers = new Set();
  #errorHandlers = new Set();
  #controlBuf = Buffer.alloc(0);
  #binaryDecoder = new BinaryFrameStreamDecoder();
  #binaryIn = null;

  constructor({ hostBinary, vpRoot, extraEnv = {} }) {
    this.hostBinary = hostBinary;
    this.vpRoot = vpRoot;
    this.extraEnv = extraEnv;
  }

  start() {
    if (this.#child) return;
    const args = ['serve', '--binary-in-fd', '3', '--binary-out-fd', '4'];
    if (this.vpRoot) {
      args.push('--vp-root', this.vpRoot);
    }

    const childEnv = { ...process.env, ...this.extraEnv };
    delete childEnv.LD_PRELOAD;

    const child = spawn(this.hostBinary, args, {
      stdio: ['pipe', 'pipe', 'inherit', 'pipe', 'pipe'],
      env: childEnv,
    });
    this.#child = child;
    this.#binaryIn = child.stdio[3];
    const binaryOut = child.stdio[4];

    child.stdout.on('data', (chunk) => this.#onControlData(chunk));
    binaryOut.on('data', (chunk) => {
      const frames = this.#binaryDecoder.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      for (const f of frames) {
        for (const fn of this.#binaryHandlers) {
          fn(f);
        }
      }
    });

    child.on('error', (err) => {
      const wrapped = new Error(`Failed to spawn vplatform-host '${this.hostBinary}': ${err.message}`);
      for (const [, waiter] of this.#pending) {
        waiter.reject(wrapped);
      }
      this.#pending.clear();
      this.#child = null;
      this.#binaryIn = null;
      for (const fn of this.#errorHandlers) {
        fn(wrapped);
      }
    });

    child.on('exit', (code, signal) => {
      for (const [, waiter] of this.#pending) {
        waiter.reject(new Error(`vplatform-host exited (code=${code}, signal=${signal})`));
      }
      this.#pending.clear();
      this.#child = null;
      this.#binaryIn = null;
    });
  }

  get pid() {
    return this.#child?.pid ?? null;
  }

  onNotification(handler) {
    this.#notifHandlers.add(handler);
    return () => this.#notifHandlers.delete(handler);
  }

  onBinaryFrame(handler) {
    this.#binaryHandlers.add(handler);
    return () => this.#binaryHandlers.delete(handler);
  }

  onError(handler) {
    this.#errorHandlers.add(handler);
    return () => this.#errorHandlers.delete(handler);
  }

  request(method, params = {}) {
    if (!this.#child) {
      return Promise.reject(new Error('ZeroPortHostBridge is not started'));
    }
    const id = this.#nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#writeJsonRpc(payload);
    });
  }

  notify(method, params = {}) {
    if (!this.#child) return;
    this.#writeJsonRpc({ jsonrpc: '2.0', method, params });
  }

  sendBinaryFrame(streamId, flags, payload) {
    if (!this.#binaryIn) {
      throw new Error('Binary pipe fd 3 is not open');
    }
    const bytes = encodeBinaryFrame(streamId, flags, payload);
    this.#binaryIn.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }

  async shutdown() {
    const child = this.#child;
    if (!child) return;
    const exitPromise = new Promise((resolve) => {
      const done = () => {
        child.off('exit', done);
        child.off('error', done);
        resolve();
      };
      child.once('exit', done);
      child.once('error', done);
    });
    try {
      child.stdin.end();
      this.#binaryIn?.end();
    } catch {
      // Pipe already closed.
    }
    await exitPromise;
  }

  #writeJsonRpc(obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii');
    this.#child.stdin.write(Buffer.concat([header, body]));
  }

  #onControlData(chunk) {
    this.#controlBuf = Buffer.concat([this.#controlBuf, chunk]);
    while (true) {
      const sep = this.#controlBuf.indexOf('\r\n\r\n');
      if (sep === -1) break;
      const headerStr = this.#controlBuf.subarray(0, sep).toString('ascii');
      const m = /content-length:\s*(\d+)/i.exec(headerStr);
      if (!m) {
        this.#controlBuf = Buffer.alloc(0);
        break;
      }
      const len = Number.parseInt(m[1], 10);
      const bodyStart = sep + 4;
      if (this.#controlBuf.byteLength < bodyStart + len) break;
      const raw = this.#controlBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
      this.#controlBuf = this.#controlBuf.subarray(bodyStart + len);
      const msg = JSON.parse(raw);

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
        for (const fn of this.#notifHandlers) {
          fn(msg);
        }
      }
    }
  }
}
