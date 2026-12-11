import type { Context } from 'cordis';
import { FLAG_END_OF_STREAM, type Dispose } from '@vplatform/contracts';

export const name = 'vp-plugin-terminal';
export const inject = ['transport', 'layout', 'command'] as const;

/**
 * Optional `xterm.js` runtime adapter seam. In browser/Micro-Client builds where `@xterm/xterm`
 * is present, it binds directly onto this interface without pulling browser DOM libraries
 * into the core kernel or headless Node tests.
 */
export interface XtermRuntimeAdapter {
  mount(container: HTMLElement): void;
  unmount?(): void;
  removeSession?(ptyId: string): void;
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
  readonly streamHandle?: { write(data: Uint8Array, flags?: number): void; close(): void };
  readonly stopListening: Dispose;
  output: string;
  exited: boolean;
  exitCode: number | null;
}

interface TerminalDomScaffold {
  readonly root: HTMLElement;
  readonly headerEl: HTMLElement;
  readonly preEl: HTMLElement;
  readonly inputForm: HTMLFormElement;
  readonly viewport: HTMLElement;
  onSpawn: () => void;
  onKill: () => void;
  onSendLine: (line: string) => void;
  onContextMenu?: (pos: { readonly x: number; readonly y: number }) => void;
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
  cbs: Pick<TerminalDomScaffold, 'onSpawn' | 'onKill' | 'onSendLine' | 'onContextMenu'>,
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

  const viewport = document.createElement('div');
  viewport.className = 'vp-terminal-viewport';
  viewport.hidden = true;
  root.append(toolbar, viewport, preEl, inputForm);
  container.append(root);

  const scaffold: TerminalDomScaffold = {
    root,
    headerEl,
    preEl,
    inputForm,
    viewport,
    ...cbs,
  };

  spawnBtn.addEventListener('click', () => scaffold.onSpawn());
  killBtn.addEventListener('click', () => scaffold.onKill());
  root.addEventListener('contextmenu', (ev) => {
    if (!scaffold.onContextMenu) return;
    ev.preventDefault();
    ev.stopPropagation();
    scaffold.onContextMenu({ x: ev.clientX, y: ev.clientY });
  });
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
  let panelError = '';
  let disposed = false;

  const reportError = (err: unknown): void => {
    panelError = err instanceof Error ? err.message : String(err);
    rerender();
  };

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

  const pendingListeners = new Set<Dispose>();
  ctx.effect(() => () => {
    disposed = true;
    for (const stop of pendingListeners) stop();
    for (const [id, sess] of sessions) {
      sess.stopListening();
      if (!sess.exited) void ctx.transport.request('host/pty.kill', { pty_id: id }).catch(() => {});
    }
    sessions.clear();
    config.xtermAdapter?.dispose();
    container = undefined;
  });

  const spawnSession = async (opts: TerminalSpawnOptions = {}): Promise<PtySessionInfo> => {
    const defaultCwd = ctx.get('workspace')?.getActiveSnapshot()?.rootDir;
    const requestedStreamId = nextStreamId++;
    const decoder = new TextDecoder('utf-8');
    let sess: InternalPtySession | undefined;
    let earlyOutput = '';
    let exitCode: number | null | undefined;
    let binaryEnded = false;
    let connectionError: Error | undefined;
    const listeners: Dispose[] = [];
    const stopListening = () => {
      for (const off of listeners.splice(0)) off();
      pendingListeners.delete(stopListening);
    };
    const append = (chunk: string, channel: PtySessionInfo['output_channel']) => {
      if (!chunk) return;
      if (!sess) {
        earlyOutput = (earlyOutput + chunk).slice(-maxBufferChars);
      } else if (sess.info.output_channel === channel) {
        appendOutput(sess.info.pty_id, chunk);
      }
    };
    const finish = () => {
      if (!sess || exitCode === undefined || (sess.streamHandle && !binaryEnded)) return;
      sess.exited = true;
      sess.exitCode = exitCode;
      stopListening();
      rerender();
    };
    let info: PtySessionInfo;
    try {
      const stream = ctx.transport.openBinaryStream(requestedStreamId, (payload, flags) => {
        append(decoder.decode(payload, { stream: true }), 'binary');
        if (flags & FLAG_END_OF_STREAM) {
          append(decoder.decode(), 'binary');
          binaryEnded = true;
          finish();
        }
      });
      listeners.push(() => stream.close());
      listeners.push(ctx.transport.onNotification<{ stream_id: number; data: string }>(
        'host/pty.output', (ev) => {
          if (ev.stream_id === requestedStreamId) append(ev.data, 'jsonrpc');
        },
      ));
      listeners.push(ctx.transport.onNotification<{ stream_id: number; exit_code: number | null }>(
        'host/pty.exit', (ev) => {
          if (ev.stream_id !== requestedStreamId) return;
          exitCode = ev.exit_code;
          finish();
        },
      ));
      listeners.push(ctx.transport.onNotification<{ reason: string }>('host/transport.closed', ({ reason }) => {
        connectionError = new Error(`Host disconnected: ${reason}`);
        binaryEnded = true;
        exitCode = null;
        if (sess) {
          append(decoder.decode(), 'binary');
          finish();
        } else {
          stopListening();
        }
      }));
      pendingListeners.add(stopListening);
      info = await ctx.transport.request<Record<string, unknown>, PtySessionInfo>('host/pty.spawn', {
        shell: opts.shell,
        args: opts.args ?? [],
        cwd: opts.cwd ?? defaultCwd,
        cols: opts.cols ?? 80,
        rows: opts.rows ?? 24,
        extra_env: opts.extraEnv ?? {},
        stream_id: requestedStreamId,
      });
      if (connectionError) throw connectionError;
      if (info.stream_id !== requestedStreamId) throw new Error('Host returned an unexpected PTY stream ID');
      if (disposed) {
        void ctx.transport.request('host/pty.kill', { pty_id: info.pty_id }).catch(() => {});
        return info;
      }
      const useBinary = info.output_channel === 'binary';
      if (!useBinary) stream.close();
      pendingListeners.delete(stopListening);
      sess = { info, streamHandle: useBinary ? stream : undefined, stopListening, output: '', exited: false, exitCode: null };
    } catch (err) {
      stopListening();
      throw err;
    }

    sessions.set(info.pty_id, sess);
    activePtyId = info.pty_id;
    panelError = '';
    config.xtermAdapter?.setActiveSession(activePtyId);
    appendOutput(info.pty_id, earlyOutput);
    earlyOutput = '';
    finish();
    rerender();
    return info;
  };

  const writeSession = async (ptyId: string, data: string): Promise<void> => {
    const sess = sessions.get(ptyId);
    if (!sess || sess.exited) {
      throw new Error(`Terminal session '${ptyId}' is no longer running`);
    }
    if (sess.streamHandle) {
      sess.streamHandle.write(utf8Encoder.encode(data));
      return;
    }
    await ctx.transport.request('host/pty.write', { pty_id: ptyId, data });
  };

  const resizeSession = async (ptyId: string, cols: number, rows: number): Promise<void> => {
    if (sessions.get(ptyId)?.exited === false) {
      await ctx.transport.request('host/pty.resize', { pty_id: ptyId, cols, rows });
    }
  };

  const killSession = async (ptyId: string): Promise<boolean> => {
    const sess = sessions.get(ptyId);
    if (!sess) return false;
    const killed = sess.exited ? false : (await ctx.transport.request<{ pty_id: string }, { killed: boolean }>(
      'host/pty.kill', { pty_id: ptyId },
    )).killed;
    sess.stopListening();
    sessions.delete(ptyId);
    config.xtermAdapter?.removeSession?.(ptyId);
    if (activePtyId === ptyId) {
      activePtyId = Array.from(sessions.keys()).at(-1);
      config.xtermAdapter?.setActiveSession(activePtyId);
    }
    panelError = '';
    rerender();
    return killed;
  };

  const rerender = (): TerminalDomScaffold | undefined => {
    if (disposed || !container) return;
    const active = activePtyId ? sessions.get(activePtyId) : undefined;
    const s = ensureTerminalScaffold(container, {
      onSpawn: () => { void spawnSession().catch(reportError); },
      onKill: () => {
        if (activePtyId) void killSession(activePtyId).catch(reportError);
      },
      onSendLine: (line) => {
        if (activePtyId) void writeSession(activePtyId, line).catch(reportError);
      },
      onContextMenu: (pos) => {
        const menu = ctx.get('contextMenu');
        if (!menu) return;
        const hasSession = Boolean(active && !active.exited);
        menu.show(pos, [
          {
            label: 'Copy Selection',
            shortcut: 'Ctrl+Shift+C',
            action: () => {
              const sel = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
              if (sel && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(sel).catch(() => {});
              }
            },
          },
          {
            label: 'Paste',
            shortcut: 'Ctrl+Shift+V',
            disabled: !hasSession,
            action: () => {
              if (!activePtyId || typeof navigator === 'undefined' || !navigator.clipboard?.readText) return;
              void navigator.clipboard
                .readText()
                .then((txt) => {
                  if (txt && activePtyId) void writeSession(activePtyId, txt).catch(reportError);
                })
                .catch(() => {});
            },
          },
          {
            label: 'Clear Output',
            disabled: !active,
            action: () => {
              if (!active) return;
              active.output = '';
              if (activePtyId && !active.exited) {
                void writeSession(activePtyId, 'clear\n').catch(() => {});
              }
              rerender();
            },
          },
          { separator: true },
          {
            label: 'New Shell (HostCleanEnv)',
            action: () => void spawnSession().catch(reportError),
          },
          {
            label: 'Kill Active Shell',
            danger: true,
            disabled: !activePtyId,
            action: () => {
              if (activePtyId) void killSession(activePtyId).catch(reportError);
            },
          },
        ]);
      },
    });

    if (panelError) {
      s.headerEl.textContent = panelError;
    } else if (active) {
      const status = active.exited ? `exited(${active.exitCode ?? '?'})` : `pid=${active.info.pid}`;
      s.headerEl.textContent = `Terminal [${active.info.env_mode}] ${active.info.shell} (${status})`;
    } else {
      s.headerEl.textContent = 'Terminal [HostCleanEnv] — No active shell';
    }
    s.viewport.hidden = !config.xtermAdapter;
    s.preEl.hidden = Boolean(config.xtermAdapter);
    s.inputForm.hidden = Boolean(config.xtermAdapter);
    if (!config.xtermAdapter) s.preEl.textContent = stripAnsi(active?.output ?? '');
    return s;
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
    const scaffold = rerender();
    const adapter = config.xtermAdapter;
    const offIn = adapter?.onInput((id, data) => {
      if (sessions.get(id)?.exited === false) void writeSession(id, data).catch(reportError);
    });
    const offRes = adapter?.onResize((id, cols, rows) => {
      void resizeSession(id, cols, rows).catch(reportError);
    });
    if (scaffold) adapter?.mount(scaffold.viewport);
    return () => {
      offIn?.();
      offRes?.();
      if (container === el) {
        adapter?.unmount?.();
        container = undefined;
      }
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
