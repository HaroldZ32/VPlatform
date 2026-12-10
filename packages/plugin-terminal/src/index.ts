import type { Context } from 'cordis';
import type {} from '@vplatform/contracts';

export const name = 'vp-plugin-terminal';
export const inject = ['transport', 'layout', 'command'] as const;

/**
 * Optional `xterm.js` runtime adapter seam. In browser/Micro-Client builds where `@xterm/xterm`
 * is present, it binds directly onto this interface without pulling browser DOM libraries
 * into the core kernel or headless Node tests.
 */
export interface XtermRuntimeAdapter {
  mount(container: HTMLElement): void;
  write(ptyId: string, data: string): void;
  onInput(cb: (ptyId: string, data: string) => void): () => void;
  onResize(cb: (ptyId: string, cols: number, rows: number) => void): () => void;
  setActiveSession(ptyId: string | undefined): void;
  dispose(): void;
}

export interface TerminalSpawnOptions {
  readonly shell?: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly extraEnv?: Record<string, string>;
}

export interface PtySessionInfo {
  readonly pty_id: string;
  readonly pid: number;
  readonly stream_id: number;
  readonly shell: string;
  readonly cols: number;
  readonly rows: number;
  readonly env_mode: 'host-clean';
  readonly output_channel: 'binary' | 'jsonrpc';
}

export interface TerminalPluginConfig {
  readonly openPanelOnStart?: boolean;
  readonly xtermAdapter?: XtermRuntimeAdapter;
  readonly maxBufferChars?: number;
}

interface InternalPtySession {
  readonly info: PtySessionInfo;
  readonly decoder: TextDecoder;
  streamHandle?: { write(data: Uint8Array, flags?: number): void; close(): void };
  output: string;
  exited: boolean;
  exitCode: number | null;
}

interface TerminalDomScaffold {
  readonly root: HTMLElement;
  readonly headerEl: HTMLElement;
  readonly preEl: HTMLElement;
  readonly inputEl: HTMLInputElement;
  onSpawn: () => void;
  onKill: () => void;
  onSendLine: (line: string) => void;
}

const termScaffolds = new WeakMap<HTMLElement, TerminalDomScaffold>();
const utf8Encoder = new TextEncoder();

// Strips basic ANSI CSI/OSC escape sequences for the crisp fallback terminal renderer.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, '');
}

function ensureTerminalScaffold(
  container: HTMLElement,
  cbs: Pick<TerminalDomScaffold, 'onSpawn' | 'onKill' | 'onSendLine'>,
): TerminalDomScaffold {
  const existing = termScaffolds.get(container);
  if (existing && existing.root.parentNode === container) {
    Object.assign(existing, cbs);
    return existing;
  }

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-terminal-panel';

  const toolbar = document.createElement('div');
  toolbar.className = 'vp-terminal-toolbar';
  const headerEl = document.createElement('span');
  const spawnBtn = document.createElement('button');
  spawnBtn.textContent = 'New Shell (HostCleanEnv)';
  const killBtn = document.createElement('button');
  killBtn.textContent = 'Kill';
  toolbar.append(headerEl, spawnBtn, killBtn);

  const preEl = document.createElement('pre');
  preEl.className = 'vp-terminal-output';

  const inputForm = document.createElement('form');
  inputForm.className = 'vp-terminal-input-bar';
  const inputEl = document.createElement('input');
  inputEl.placeholder = 'Enter command (HostCleanEnv shell)...';
  const sendBtn = document.createElement('button');
  sendBtn.type = 'submit';
  sendBtn.textContent = 'Send';
  inputForm.append(inputEl, sendBtn);

  root.append(toolbar, preEl, inputForm);
  container.append(root);

  const scaffold: TerminalDomScaffold = {
    root,
    headerEl,
    preEl,
    inputEl,
    ...cbs,
  };

  spawnBtn.addEventListener('click', () => scaffold.onSpawn());
  killBtn.addEventListener('click', () => scaffold.onKill());
  inputForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const cmd = inputEl.value;
    inputEl.value = '';
    scaffold.onSendLine(`${cmd}\n`);
  });

  termScaffolds.set(container, scaffold);
  return scaffold;
}

/**
 * Built-in zero-privilege `HostCleanEnv` PTY Terminal plugin.
 *
 * - Spawns real POSIX PTYs strictly via `vplatform-host` (`ExecEnvMode::HostClean`)
 *   so host native EDA binaries never collide with VPlatform's private glibc runtime.
 * - Streams output over zero-copy binary pipes (`fd 4`) or JSON-RPC fallback (`host/pty.output`).
 * - Auto-kills all owned PTY sessions via Cordis Fiber LIFO disposal on unmount.
 */
export function apply(ctx: Context, config: TerminalPluginConfig = {}): void {
  const maxBufferChars = Math.max(4096, config.maxBufferChars ?? 128 * 1024);
  const sessions = new Map<string, InternalPtySession>();
  let activePtyId: string | undefined;
  let nextStreamId = 2000;
  let container: HTMLElement | undefined;
  let disposed = false;

  const appendOutput = (ptyId: string, chunk: string): void => {
    const sess = sessions.get(ptyId);
    if (!sess) return;
    sess.output += chunk;
    if (sess.output.length > maxBufferChars) {
      sess.output = sess.output.slice(sess.output.length - maxBufferChars);
    }
    config.xtermAdapter?.write(ptyId, chunk);
    rerender();
  };

  // Subscribe to JSON-RPC PTY output (used when binary pipe is inactive) and exit events.
  ctx.transport.onNotification<{ pty_id: string; stream_id: number; data: string }>(
    'host/pty.output',
    (ev) => {
      if (disposed) return;
      const sess = sessions.get(ev.pty_id);
      if (!sess || sess.info.output_channel === 'binary') return;
      appendOutput(ev.pty_id, ev.data);
    },
  );

  ctx.transport.onNotification<{ pty_id: string; stream_id: number; exit_code: number | null }>(
    'host/pty.exit',
    (ev) => {
      if (disposed) return;
      const sess = sessions.get(ev.pty_id);
      if (!sess) return;
      const tail = sess.decoder.decode();
      if (tail) {
        appendOutput(ev.pty_id, tail);
      }
      sess.exited = true;
      sess.exitCode = ev.exit_code;
      sess.streamHandle?.close();
      sess.streamHandle = undefined;
      rerender();
    },
  );

  ctx.effect(() => () => {
    disposed = true;
    const ids = Array.from(sessions.keys());
    for (const id of ids) {
      const s = sessions.get(id);
      s?.streamHandle?.close();
      void ctx.transport.request('host/pty.kill', { pty_id: id }).catch(() => {});
    }
    sessions.clear();
    config.xtermAdapter?.dispose();
    container = undefined;
  });

  const spawnSession = async (opts: TerminalSpawnOptions = {}): Promise<PtySessionInfo> => {
    const defaultCwd = ctx.get('workspace')?.getActiveSnapshot()?.rootDir;
    const requestedStreamId = nextStreamId++;
    const decoder = new TextDecoder('utf-8');
    let boundPtyId: string | undefined;
    let earlyBuffer = '';

    // Pre-subscribe to the binary stream BEFORE spawning so fast shell startup bytes are never missed.
    const preStream = ctx.transport.openBinaryStream(requestedStreamId, (payload) => {
      if (disposed || payload.byteLength === 0) return;
      const decoded = decoder.decode(payload, { stream: true });
      if (!decoded) return;
      if (boundPtyId) {
        appendOutput(boundPtyId, decoded);
      } else {
        earlyBuffer += decoded;
      }
    });

    let info: PtySessionInfo;
    try {
      info = await ctx.transport.request<Record<string, unknown>, PtySessionInfo>(
        'host/pty.spawn',
        {
          shell: opts.shell,
          args: opts.args ?? [],
          cwd: opts.cwd ?? defaultCwd,
          cols: opts.cols ?? 80,
          rows: opts.rows ?? 24,
          extra_env: opts.extraEnv ?? {},
          stream_id: requestedStreamId,
        },
      );
    } catch (err) {
      preStream.close();
      throw err;
    }

    if (disposed) {
      preStream.close();
      void ctx.transport.request('host/pty.kill', { pty_id: info.pty_id }).catch(() => {});
      return info;
    }

    const useBinary = info.output_channel === 'binary' && info.stream_id === requestedStreamId;
    if (!useBinary) {
      preStream.close();
    }

    const sess: InternalPtySession = {
      info,
      decoder,
      streamHandle: useBinary ? preStream : undefined,
      output: '',
      exited: false,
      exitCode: null,
    };
    sessions.set(info.pty_id, sess);
    boundPtyId = info.pty_id;
    activePtyId = info.pty_id;
    config.xtermAdapter?.setActiveSession(activePtyId);
    if (earlyBuffer) {
      appendOutput(info.pty_id, earlyBuffer);
    } else {
      rerender();
    }
    return info;
  };

  const writeSession = async (ptyId: string, data: string): Promise<void> => {
    const sess = sessions.get(ptyId);
    if (!sess) {
      throw new Error(`Unknown terminal session '${ptyId}'`);
    }
    if (sess.streamHandle && sess.info.output_channel === 'binary') {
      sess.streamHandle.write(utf8Encoder.encode(data));
      return;
    }
    await ctx.transport.request('host/pty.write', { pty_id: ptyId, data });
  };

  const resizeSession = async (ptyId: string, cols: number, rows: number): Promise<void> => {
    await ctx.transport.request('host/pty.resize', { pty_id: ptyId, cols, rows });
  };

  const killSession = async (ptyId: string): Promise<boolean> => {
    const sess = sessions.get(ptyId);
    sess?.streamHandle?.close();
    sessions.delete(ptyId);
    if (activePtyId === ptyId) {
      activePtyId = sessions.keys().next().value;
      config.xtermAdapter?.setActiveSession(activePtyId);
    }
    const res = await ctx.transport.request<{ pty_id: string }, { killed: boolean }>(
      'host/pty.kill',
      { pty_id: ptyId },
    );
    rerender();
    return res.killed;
  };

  const rerender = (): void => {
    if (disposed || !container || config.xtermAdapter) return;
    const active = activePtyId ? sessions.get(activePtyId) : undefined;
    const s = ensureTerminalScaffold(container, {
      onSpawn: () => {
        void spawnSession().catch(() => {});
      },
      onKill: () => {
        if (activePtyId) void killSession(activePtyId).catch(() => {});
      },
      onSendLine: (line) => {
        if (activePtyId) {
          void writeSession(activePtyId, line).catch(() => {});
        }
      },
    });

    if (!active) {
      s.headerEl.textContent = 'Terminal [HostCleanEnv] — No active shell';
      s.preEl.textContent = '';
      return;
    }
    const status = active.exited ? `exited(${active.exitCode ?? '?'})` : `pid=${active.info.pid}`;
    s.headerEl.textContent = `Terminal [${active.info.env_mode}] ${active.info.shell} (${status})`;
    s.preEl.textContent = stripAnsi(active.output);
  };

  ctx.command.registerCommand({
    id: 'terminal.spawn',
    title: 'Terminal: Spawn HostCleanEnv Shell',
    category: 'Terminal',
    handler: async (opts?: unknown) =>
      spawnSession(
        opts && typeof opts === 'object' ? (opts as TerminalSpawnOptions) : undefined,
      ),
  });

  ctx.command.registerCommand({
    id: 'terminal.write',
    title: 'Terminal: Write Input to Session',
    category: 'Terminal',
    handler: async (ptyIdOrData: unknown, maybeData?: unknown) => {
      if (typeof maybeData === 'string' && typeof ptyIdOrData === 'string') {
        await writeSession(ptyIdOrData, maybeData);
        return;
      }
      if (typeof ptyIdOrData === 'string' && activePtyId) {
        await writeSession(activePtyId, ptyIdOrData);
        return;
      }
      throw new Error('terminal.write requires (ptyId, data) or an active session');
    },
  });

  ctx.command.registerCommand({
    id: 'terminal.resize',
    title: 'Terminal: Resize PTY Window',
    category: 'Terminal',
    handler: async (ptyId: unknown, cols: unknown, rows: unknown) => {
      if (typeof ptyId !== 'string' || typeof cols !== 'number' || typeof rows !== 'number') {
        throw new Error('terminal.resize requires (ptyId, cols, rows)');
      }
      await resizeSession(ptyId, cols, rows);
    },
  });

  ctx.command.registerCommand({
    id: 'terminal.kill',
    title: 'Terminal: Terminate PTY Session',
    category: 'Terminal',
    handler: async (ptyId?: unknown) => {
      const target = typeof ptyId === 'string' ? ptyId : activePtyId;
      if (!target) return false;
      return killSession(target);
    },
  });

  ctx.command.registerCommand({
    id: 'terminal.listSessions',
    title: 'Terminal: List Active PTY Sessions',
    category: 'Terminal',
    handler: () =>
      Array.from(sessions.values()).map((s) => ({
        ...s.info,
        exited: s.exited,
        exitCode: s.exitCode,
      })),
  });

  ctx.command.registerCommand({
    id: 'terminal.getOutput',
    title: 'Terminal: Read Captured Output Buffer',
    category: 'Terminal',
    handler: (ptyId?: unknown) => {
      const target = typeof ptyId === 'string' ? ptyId : activePtyId;
      if (!target) return '';
      return sessions.get(target)?.output ?? '';
    },
  });

  ctx.layout.registerPanelComponent('terminal-panel', (el) => {
    container = el;
    if (config.xtermAdapter) {
      config.xtermAdapter.mount(el);
      const offIn = config.xtermAdapter.onInput((id, data) => {
        void writeSession(id, data).catch(() => {});
      });
      const offRes = config.xtermAdapter.onResize((id, cols, rows) => {
        void resizeSession(id, cols, rows).catch(() => {});
      });
      return () => {
        offIn();
        offRes();
        if (container === el) container = undefined;
      };
    }
    rerender();
    return () => {
      if (container === el) container = undefined;
    };
  });

  if (config.openPanelOnStart ?? false) {
    ctx.layout.openPanel({
      id: 'vp-terminal-panel',
      title: 'Terminal',
      component: 'terminal-panel',
      location: 'bottom',
    });
  }
}

const TerminalPlugin = { name, inject, apply };
export default TerminalPlugin;
