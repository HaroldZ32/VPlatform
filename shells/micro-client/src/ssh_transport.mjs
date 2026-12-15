/**
 * Zero-Port Remote SSH Tunnel Transport (`RemoteSshTunnelTransport`).
 *
 * Reuses the exact Contract 0 `HostTransport` interface (`mode: 'remote-ssh-stdio'`) by
 * multiplexing JSON-RPC 2.0 control frames and 9-byte binary frames (`Content-Type:
 * application/vnd.vplatform.binary`) over a single bidirectional `stdin`/`stdout` pipe:
 *
 *   ssh -T -o BatchMode=yes ... <user@host> <remoteHostBinary> serve --stdio-mux
 *
 * Zero TCP ports are opened on either client or server, and 100% of Cordis plugins and
 * Rust host services run with zero code modifications.
 */

import { spawn } from 'node:child_process';
import {
  BINARY_HEADER_BYTES,
  decodeBinaryFrameHeader,
  encodeBinaryFrame,
} from '../../../packages/contracts/dist/binaryFrame.js';

export const CONTENT_TYPE_BINARY = 'application/vnd.vplatform.binary';

const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,253}$/;
const SAFE_SSH_USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;
const SAFE_REMOTE_PATH_RE = /^[A-Za-z0-9_./~:-]{1,512}$/;
const ALLOWED_HOST_KEY_MODES = new Set(['yes', 'no', 'accept-new']);

/**
 * Quotes a single argument safely for POSIX remote shell command execution via `ssh`.
 */
export function posixShellQuote(arg) {
  return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

/**
 * Builds strict, injection-safe `ssh` CLI arguments to launch `vplatform-host serve --stdio-mux`
 * on a remote compute server with strictly zero TCP port forwarding.
 */
export function buildSshCommandArgs({
  host,
  user,
  port,
  identityFile,
  remoteHostBinary = 'vplatform-host',
  remoteVpRoot,
  connectTimeoutSec = 15,
  serverAliveIntervalSec = 30,
  strictHostKeyChecking = 'accept-new',
}) {
  if (typeof host !== 'string' || !SAFE_SSH_HOST_RE.test(host)) {
    throw new Error(`Invalid SSH host '${String(host)}'`);
  }
  if (user !== undefined && (typeof user !== 'string' || !SAFE_SSH_USER_RE.test(user))) {
    throw new Error(`Invalid SSH user '${String(user)}'`);
  }
  if (typeof remoteHostBinary !== 'string' || !SAFE_REMOTE_PATH_RE.test(remoteHostBinary)) {
    throw new Error(`Invalid remoteHostBinary path '${String(remoteHostBinary)}'`);
  }
  if (remoteVpRoot !== undefined && (typeof remoteVpRoot !== 'string' || !SAFE_REMOTE_PATH_RE.test(remoteVpRoot))) {
    throw new Error(`Invalid remoteVpRoot path '${String(remoteVpRoot)}'`);
  }
  if (!ALLOWED_HOST_KEY_MODES.has(strictHostKeyChecking)) {
    throw new Error(`Invalid strictHostKeyChecking mode '${String(strictHostKeyChecking)}'`);
  }
  if (identityFile !== undefined) {
    const idStr = String(identityFile);
    if (!idStr || idStr.startsWith('-') || /[\r\n\0]/.test(idStr)) {
      throw new Error(`Invalid SSH identityFile '${idStr}'`);
    }
  }

  const args = [
    '-T', // Disable remote PTY allocation so stdout stays binary-clean.
    '-o',
    'BatchMode=yes',
    '-o',
    'ClearAllForwardings=yes', // Strictly forbid accidental TCP port forwarding.
    '-o',
    `ConnectTimeout=${Math.max(1, Math.trunc(connectTimeoutSec))}`,
    '-o',
    `ServerAliveInterval=${Math.max(5, Math.trunc(serverAliveIntervalSec))}`,
    '-o',
    `StrictHostKeyChecking=${strictHostKeyChecking}`,
  ];

  if (port !== undefined) {
    const p = Math.trunc(Number(port));
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new Error(`Invalid SSH port '${String(port)}'`);
    }
    args.push('-p', String(p));
  }

  if (identityFile) {
    args.push('-i', String(identityFile));
  }

  const destination = user ? `${user}@${host}` : host;
  const remoteCmdParts = [posixShellQuote(remoteHostBinary), 'serve', '--stdio-mux'];
  if (remoteVpRoot) {
    remoteCmdParts.push('--vp-root', posixShellQuote(remoteVpRoot));
  }

  args.push('--', destination, remoteCmdParts.join(' '));
  return args;
}

/**
 * Implements Contract 0 `HostTransport` (`mode: 'remote-ssh-stdio'`) over a single multiplexed
 * `stdin`/`stdout` pipe connected to `vplatform-host serve --stdio-mux` (either via `ssh` or an
 * injectable local command for offline testing).
 */
export class RemoteSshTunnelTransport {
  readonlyMode = 'remote-ssh-stdio';
  #child = null;
  #nextId = 1;
  #pending = new Map();
  #notifHandlers = new Map();
  #binaryHandlers = new Map();
  #errorHandlers = new Set();
  #lastError = null;
  #rxBuf = Buffer.alloc(0);

  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new Error('RemoteSshTunnelTransport requires connection options');
    }
    if (options.command) {
      this.command = options.command;
      this.args = Array.isArray(options.args) ? [...options.args] : [];
    } else {
      this.command = options.sshBinary ?? 'ssh';
      this.args = buildSshCommandArgs(options);
    }
    this.env = options.env ? { ...options.env } : { ...process.env };
  }

  get mode() {
    return this.readonlyMode;
  }

  get pid() {
    return this.#child?.pid ?? null;
  }

  get lastError() {
    return this.#lastError;
  }

  onError(handler) {
    this.#errorHandlers.add(handler);
    return () => this.#errorHandlers.delete(handler);
  }

  start() {
    if (this.#child) return;
    this.#lastError = null;
    const child = spawn(this.command, this.args, {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: this.env,
    });
    this.#child = child;
    child.stdout.on('data', (chunk) => {
      if (this.#child === child) this.#onStdoutData(chunk);
    });
    child.once('spawn', () => this.#publish('host/transport.connected', {}));
    child.on('error', (err) => {
      this.#lastError = err;
      for (const fn of this.#errorHandlers) {
        fn(err);
      }
    });
    child.once('close', (code, signal) => {
      if (this.#child !== child) return;
      const error = this.#lastError
        ? new Error(`Remote host spawn failed: ${this.#lastError.message}`)
        : new Error(`Remote host exited (code=${code}, signal=${signal})`);
      this.#child = null;
      this.#rxBuf = Buffer.alloc(0);
      for (const waiter of this.#pending.values()) waiter.reject(error);
      this.#pending.clear();
      this.#publish('host/transport.closed', { reason: error.message });
    });
  }

  request(method, params = {}) {
    if (!this.#child) {
      return Promise.reject(new Error('RemoteSshTunnelTransport is not started'));
    }
    const id = this.#nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#writeControl(payload);
    });
  }

  notify(method, params = {}) {
    if (!this.#child) return;
    this.#writeControl({ jsonrpc: '2.0', method, params });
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
        if (!this.#child) {
          throw new Error('RemoteSshTunnelTransport is not started');
        }
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        const frameBytes = encodeBinaryFrame(streamId, flags, bytes);
        const hdr = Buffer.from(
          `Content-Length: ${frameBytes.byteLength}\r\nContent-Type: ${CONTENT_TYPE_BINARY}\r\n\r\n`,
          'ascii',
        );
        this.#child.stdin.write(
          Buffer.concat([hdr, Buffer.from(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength)]),
        );
      },
      close: () => {
        set.delete(onChunk);
        if (set.size === 0) this.#binaryHandlers.delete(streamId);
      },
    };
  }

  async shutdown() {
    const child = this.#child;
    if (!child) return;
    const closed = new Promise((resolve) => child.once('close', resolve));
    try {
      child.stdin.end();
    } catch {
      // Pipe already closed.
    }
    await closed;
  }

  #publish(method, params) {
    for (const handler of this.#notifHandlers.get(method) ?? []) handler(params);
  }

  #writeControl(obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const hdr = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii');
    this.#child.stdin.write(Buffer.concat([hdr, body]));
  }

  #onStdoutData(chunk) {
    this.#rxBuf = Buffer.concat([this.#rxBuf, chunk]);
    while (true) {
      const sep = this.#rxBuf.indexOf('\r\n\r\n');
      if (sep === -1) break;
      const headerStr = this.#rxBuf.subarray(0, sep).toString('ascii');
      let contentLength = -1;
      let isBinary = false;
      for (const line of headerStr.split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const val = line.slice(colon + 1).trim();
        if (name === 'content-length') {
          contentLength = Number.parseInt(val, 10);
        } else if (name === 'content-type') {
          const mime = val.split(';')[0].trim().toLowerCase();
          if (mime === CONTENT_TYPE_BINARY) {
            isBinary = true;
          }
        }
      }
      if (!Number.isInteger(contentLength) || contentLength < 0) {
        this.#rxBuf = Buffer.alloc(0);
        break;
      }
      const bodyStart = sep + 4;
      if (this.#rxBuf.byteLength < bodyStart + contentLength) break;
      const body = this.#rxBuf.subarray(bodyStart, bodyStart + contentLength);
      this.#rxBuf = this.#rxBuf.subarray(bodyStart + contentLength);

      if (isBinary) {
        if (body.byteLength < BINARY_HEADER_BYTES) continue;
        const hdr = decodeBinaryFrameHeader(
          new Uint8Array(body.buffer, body.byteOffset, BINARY_HEADER_BYTES),
        );
        if (BINARY_HEADER_BYTES + hdr.payloadLen !== body.byteLength) {
          continue;
        }
        const payload = new Uint8Array(
          body.buffer,
          body.byteOffset + BINARY_HEADER_BYTES,
          hdr.payloadLen,
        );
        const listeners = this.#binaryHandlers.get(hdr.streamId);
        if (listeners) {
          for (const fn of listeners) {
            fn(payload, hdr.flags);
          }
        }
      } else {
        const msg = JSON.parse(body.toString('utf8'));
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
      }
    }
  }
}
