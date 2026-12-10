import type { Context } from 'cordis';
import type {} from '@vplatform/contracts';

export const name = 'vp-plugin-fim';
export const inject = ['transport', 'command'] as const;

export type FimProtocol = 'open_ai' | 'llama_cpp';

export interface FimConfigureParams {
  readonly enabled?: boolean;
  readonly protocol?: FimProtocol;
  readonly endpoint?: string;
  readonly model?: string;
  readonly timeout_ms?: number;
  readonly max_tokens?: number;
  /** Passed straight through to `vplatform-host` (`vp-fim::ApiKey`); never retained in renderer state. */
  readonly api_key?: string | null;
}

export interface FimStatusResponse {
  readonly enabled: boolean;
  readonly available: boolean;
  readonly protocol: FimProtocol;
  readonly endpoint: string;
  readonly model: string;
  readonly timeout_ms: number;
  readonly max_tokens: number;
  readonly api_key_configured: boolean;
  readonly reason: string | null;
}

export interface FimCompleteResponse {
  readonly ok: boolean;
  readonly completion?: string;
  readonly error_reason?: string;
}

export interface ActiveGhostCompletion {
  readonly generation: number;
  readonly uri?: string;
  readonly cursorOffset?: number;
  readonly text: string;
}

/**
 * Built-in zero-privilege, default-OFF Fill-In-the-Middle (FIM) completion plugin.
 *
 * - Makes zero network requests until explicitly configured via `fim.configure`.
 * - Uses monotonic request generations so rapid typing automatically cancels stale completions.
 * - Never stores plaintext API keys in frontend state.
 */
export function apply(ctx: Context): void {
  let latestStatus: FimStatusResponse = {
    enabled: false,
    available: false,
    protocol: 'open_ai',
    endpoint: '',
    model: '',
    timeout_ms: 5000,
    max_tokens: 64,
    api_key_configured: false,
    reason: 'FIM disabled',
  };
  let generation = 0;
  let activeGhost: ActiveGhostCompletion | undefined;
  let disposed = false;

  ctx.effect(() => () => {
    disposed = true;
    generation += 1;
    activeGhost = undefined;
  });

  const configure = async (params: FimConfigureParams): Promise<FimStatusResponse> => {
    const res = await ctx.transport.request<FimConfigureParams, FimStatusResponse>(
      'host/fim.configure',
      params,
    );
    if (!disposed) {
      latestStatus = res;
      if (!res.enabled) {
        generation += 1;
        activeGhost = undefined;
      }
    }
    return res;
  };

  const getStatus = async (): Promise<FimStatusResponse> => {
    const res = await ctx.transport.request<Record<string, never>, FimStatusResponse>(
      'host/fim.status',
      {},
    );
    if (!disposed) {
      latestStatus = res;
    }
    return res;
  };

  const complete = async (
    prefix: string,
    suffix: string,
    meta?: { uri?: string; cursorOffset?: number },
  ): Promise<FimCompleteResponse & { stale?: boolean }> => {
    const reqGen = ++generation;
    activeGhost = undefined;
    const res = await ctx.transport.request<
      { prefix: string; suffix: string },
      FimCompleteResponse
    >('host/fim.complete', { prefix, suffix });

    if (disposed || reqGen !== generation) {
      return { ok: false, stale: true, error_reason: 'cancelled by newer request' };
    }
    if (res.ok && res.completion) {
      activeGhost = {
        generation: reqGen,
        uri: meta?.uri,
        cursorOffset: meta?.cursorOffset,
        text: res.completion,
      };
    }
    return res;
  };

  const triggerAtCursor = async (
    uri: string,
    cursorOffset: number,
  ): Promise<FimCompleteResponse & { stale?: boolean }> => {
    const editor = ctx.get('editor');
    if (!editor) {
      return { ok: false, error_reason: 'editor service unavailable' };
    }
    const text = editor.getDocumentText(uri);
    if (text === undefined) {
      return { ok: false, error_reason: `document not open: ${uri}` };
    }
    const clamped = Math.max(0, Math.min(cursorOffset, text.length));
    return complete(text.slice(0, clamped), text.slice(clamped), { uri, cursorOffset: clamped });
  };

  const acceptActiveGhost = (): boolean => {
    const ghost = activeGhost;
    if (!ghost || !ghost.uri || ghost.cursorOffset === undefined) {
      return false;
    }
    const editor = ctx.get('editor');
    if (!editor) return false;
    const text = editor.getDocumentText(ghost.uri);
    if (text === undefined) return false;
    const pos = Math.max(0, Math.min(ghost.cursorOffset, text.length));
    const updated = `${text.slice(0, pos)}${ghost.text}${text.slice(pos)}`;
    activeGhost = undefined;
    editor.updateBuffer(ghost.uri, updated);
    return true;
  };

  const cancel = (): void => {
    generation += 1;
    activeGhost = undefined;
  };

  // Cancel any pending ghost text when user edits a document buffer.
  ctx.on('editor/bufferDirty', () => {
    cancel();
  });

  ctx.command.registerCommand({
    id: 'fim.configure',
    title: 'FIM: Configure Endpoint & Protocol',
    category: 'FIM',
    handler: async (params: unknown) => {
      if (!params || typeof params !== 'object') {
        throw new Error('fim.configure requires a FimConfigureParams object');
      }
      return configure(params as FimConfigureParams);
    },
  });

  ctx.command.registerCommand({
    id: 'fim.status',
    title: 'FIM: Inspect Redacted Status',
    category: 'FIM',
    handler: async () => getStatus(),
  });

  ctx.command.registerCommand({
    id: 'fim.complete',
    title: 'FIM: Request Completion for Prefix/Suffix',
    category: 'FIM',
    handler: async (prefix: unknown, suffix: unknown) => {
      if (typeof prefix !== 'string' || typeof suffix !== 'string') {
        throw new Error('fim.complete requires (prefix, suffix) strings');
      }
      return complete(prefix, suffix);
    },
  });

  ctx.command.registerCommand({
    id: 'fim.triggerAtCursor',
    title: 'FIM: Trigger Ghost Completion at Cursor',
    category: 'FIM',
    keybinding: 'Alt+\\',
    handler: async (uri: unknown, cursorOffset: unknown) => {
      if (typeof uri !== 'string' || typeof cursorOffset !== 'number') {
        throw new Error('fim.triggerAtCursor requires (uri, cursorOffset)');
      }
      return triggerAtCursor(uri, cursorOffset);
    },
  });

  ctx.command.registerCommand({
    id: 'fim.accept',
    title: 'FIM: Accept Active Ghost Completion',
    category: 'FIM',
    keybinding: 'Tab',
    handler: () => acceptActiveGhost(),
  });

  ctx.command.registerCommand({
    id: 'fim.cancel',
    title: 'FIM: Cancel Pending Ghost Completion',
    category: 'FIM',
    keybinding: 'Escape',
    handler: () => cancel(),
  });

  ctx.command.registerCommand({
    id: 'fim.getState',
    title: 'FIM: Get Current Client State',
    category: 'FIM',
    handler: () => ({
      status: latestStatus,
      activeGhost,
      generation,
    }),
  });
}

const FimPlugin = { name, inject, apply };
export default FimPlugin;
