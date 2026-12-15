import type { Dispose, HostTransport } from '@vplatform/contracts';

/**
 * Deterministic in-memory `HostTransport` for unit testing and headless verification.
 */
export class InMemoryHostTransport implements HostTransport {
  readonly mode = 'mock' as const;
  private readonly handlers = new Map<string, (params: unknown) => unknown | Promise<unknown>>();
  private readonly notifListeners = new Map<string, Set<(params: unknown) => void>>();
  private readonly binaryListeners = new Map<
    number,
    Set<(payload: Uint8Array, flags: number) => void>
  >();
  readonly sentNotifications: Array<{ method: string; params: unknown }> = [];

  handle<TParams, TResult>(
    method: string,
    fn: (params: TParams) => TResult | Promise<TResult>,
  ): void {
    this.handlers.set(method, fn as (params: unknown) => unknown);
  }

  emitNotification(method: string, params: unknown): void {
    const listeners = this.notifListeners.get(method);
    if (!listeners) return;
    for (const fn of listeners) {
      fn(params);
    }
  }

  emitBinaryChunk(streamId: number, payload: Uint8Array, flags = 0): void {
    const listeners = this.binaryListeners.get(streamId);
    if (!listeners) return;
    for (const fn of listeners) {
      fn(payload, flags);
    }
  }

  async request<TParams, TResult>(method: string, params: TParams): Promise<TResult> {
    const fn = this.handlers.get(method);
    if (!fn) {
      throw new Error(`No mock transport handler registered for '${method}'`);
    }
    return (await fn(params)) as TResult;
  }

  notify<TParams>(method: string, params: TParams): void {
    this.sentNotifications.push({ method, params });
  }

  onNotification<TParams>(method: string, handler: (params: TParams) => void): Dispose {
    let set = this.notifListeners.get(method);
    if (!set) {
      set = new Set();
      this.notifListeners.set(method, set);
    }
    const wrapped = handler as (params: unknown) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  openBinaryStream(
    streamId: number,
    onChunk: (payload: Uint8Array, flags: number) => void,
  ): { write(data: Uint8Array, flags?: number): void; close(): void } {
    let set = this.binaryListeners.get(streamId);
    if (!set) {
      set = new Set();
      this.binaryListeners.set(streamId, set);
    }
    set.add(onChunk);
    return {
      write: () => {},
      close: () => {
        set?.delete(onChunk);
      },
    };
  }
}
