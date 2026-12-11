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
  #session = null;
  #nextId = 1;
  #notifHandlers = new Set();
  #binaryHandlers = new Set();
  #errorHandlers = new Set();

  constructor({ hostBinary, vpRoot, extraEnv = {} }) {
    this.hostBinary = hostBinary;
    this.vpRoot = vpRoot;
    this.extraEnv = extraEnv;
  }

  start() {
    if (this.#session) return;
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
    let resolveClosed;
    const closed = new Promise((resolve) => { resolveClosed = resolve; });
    const session = {
      child,
      closed,
      closing: false,
      closeNotified: false,
      failure: undefined,
      binaryIn: child.stdio[3],
      binaryDecoder: new BinaryFrameStreamDecoder(),
      pending: new Map(),
      controlBuf: Buffer.alloc(0),
    };
    this.#session = session;

    child.stdout.on('data', (chunk) => {
      if (this.#session === session) this.#onControlData(session, chunk);
    });
    child.stdio[4].on('data', (chunk) => {
      if (this.#session !== session || session.closeNotified) return;
      const frames = session.binaryDecoder.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      for (const frame of frames) for (const listener of this.#binaryHandlers) listener(frame);
    });

    child.on('error', (err) => {
      session.closing = true;
      session.failure = new Error(`Failed to spawn vplatform-host '${this.hostBinary}': ${err.message}`);
      for (const listener of this.#errorHandlers) listener(session.failure);
    });
    child.once('exit', () => { session.closing = true; });
    child.once('close', (code, signal) => {
      const error = session.failure ?? new Error(`vplatform-host closed (code=${code}, signal=${signal})`);
      for (const waiter of session.pending.values()) waiter.reject(error);
      session.pending.clear();
      this.#session = null;
      try {
        this.#announceClose(session, error.message);
      } finally {
        resolveClosed();
      }
    });
  }

  get pid() {
    return this.#session?.child.pid ?? null;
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
    const session = this.#session;
    if (!session || session.closing) {
      return Promise.reject(new Error('ZeroPortHostBridge is not running'));
    }
    const id = this.#nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      session.pending.set(id, { resolve, reject });
      this.#writeJsonRpc(session, payload);
    });
  }

  notify(method, params = {}) {
    const session = this.#session;
    if (!session || session.closing) return;
    this.#writeJsonRpc(session, { jsonrpc: '2.0', method, params });
  }

  sendBinaryFrame(streamId, flags, payload) {
    const session = this.#session;
    if (!session || session.closing) {
      throw new Error('Binary pipe fd 3 is not open');
    }
    const bytes = encodeBinaryFrame(streamId, flags, payload);
    session.binaryIn.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }

  async shutdown() {
    const session = this.#session;
    if (!session) return;
    const endInput = !session.closing;
    session.closing = true;
    try {
      // Retire task listeners before EOF can cause host-side cancellation events.
      this.#announceClose(session, 'vplatform-host shutdown requested');
    } finally {
      if (endInput) {
        session.child.stdin.end();
        session.binaryIn.end();
      }
    }
    await session.closed;
  }

  #announceClose(session, reason) {
    if (session.closeNotified) return;
    session.closeNotified = true;
    for (const listener of [...this.#notifHandlers]) {
      listener({ method: 'host/transport.closed', params: { reason } });
    }
  }

  #writeJsonRpc(session, obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii');
    session.child.stdin.write(Buffer.concat([header, body]));
  }

  #onControlData(session, chunk) {
    session.controlBuf = Buffer.concat([session.controlBuf, chunk]);
    while (true) {
      const sep = session.controlBuf.indexOf('\r\n\r\n');
      if (sep === -1) break;
      const headerStr = session.controlBuf.subarray(0, sep).toString('ascii');
      const m = /content-length:\s*(\d+)/i.exec(headerStr);
      if (!m) {
        session.controlBuf = Buffer.alloc(0);
        break;
      }
      const len = Number.parseInt(m[1], 10);
      const bodyStart = sep + 4;
      if (session.controlBuf.byteLength < bodyStart + len) break;
      const raw = session.controlBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
      session.controlBuf = session.controlBuf.subarray(bodyStart + len);
      const msg = JSON.parse(raw);

      if (msg.id !== undefined && msg.method === undefined) {
        const waiter = session.pending.get(msg.id);
        if (waiter) {
          session.pending.delete(msg.id);
          if (msg.error) {
            waiter.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
          } else {
            waiter.resolve(msg.result);
          }
        }
      } else if (msg.method && !session.closeNotified) {
        for (const fn of this.#notifHandlers) {
          fn(msg);
        }
      }
    }
  }
}
