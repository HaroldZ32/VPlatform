/**
 * Zero-port Surfer Waveform Control Protocol (WCP) command/event bridge.
 *
 * Implements the open WCP JSON message grammar (`command`, `response`, `event`, `greeting`, `error`)
 * strictly in-process / over zero-port IPC without opening any TCP listening socket.
 */

export type WcpCommandMessage =
  | { readonly type: 'command'; readonly command: 'get_item_list' }
  | { readonly type: 'command'; readonly command: 'get_item_info'; readonly ids: string[] }
  | { readonly type: 'command'; readonly command: 'add_variables'; readonly variables: string[] }
  | {
      readonly type: 'command';
      readonly command: 'add_scope';
      readonly scope: string;
      readonly recursive?: boolean;
    }
  | { readonly type: 'command'; readonly command: 'remove_items'; readonly items: string[] }
  | {
      readonly type: 'command';
      readonly command: 'set_item_color';
      readonly id: string;
      readonly color: string;
    }
  | { readonly type: 'command'; readonly command: 'focus_item'; readonly id: string }
  | { readonly type: 'command'; readonly command: 'clear' }
  | { readonly type: 'command'; readonly command: 'load'; readonly source: string }
  | { readonly type: 'command'; readonly command: 'zoom_to_fit'; readonly viewport_idx?: number }
  | {
      readonly type: 'command';
      readonly command: 'set_viewport_to';
      readonly timestamp: number | string;
    }
  | {
      readonly type: 'command';
      readonly command: 'set_viewport_range';
      readonly start: number | string;
      readonly end: number | string;
    }
  | {
      readonly type: 'command';
      readonly command: 'set_cursor';
      readonly timestamp: number | string;
    }
  | { readonly type: 'command'; readonly command: 'shutdown' }
  | { readonly type: 'greeting'; readonly version?: string; readonly commands?: string[] };

export interface WcpItemDescriptor {
  readonly id: string;
  readonly name: string;
  readonly wavePath: string;
  readonly rtlPath: string;
  readonly color?: string;
}

export interface WcpServerResponse {
  readonly type: 'greeting' | 'response' | 'event' | 'error';
  readonly command?: string;
  readonly event?: string;
  readonly version?: string;
  readonly commands?: string[];
  readonly ids?: string[];
  readonly results?: ReadonlyArray<WcpItemDescriptor>;
  readonly source?: string;
  readonly timestamp?: string;
  readonly message?: string;
}

export interface WcpBridgeCallbacks {
  getItems(): ReadonlyArray<WcpItemDescriptor>;
  addVariables(variables: string[]): Promise<string[]>;
  addScope(scope: string, recursive: boolean): Promise<string[]>;
  removeItems(ids: string[]): Promise<void>;
  setItemColor(id: string, color: string): void;
  focusItem(id: string): void;
  clear(): Promise<void>;
  load(source: string): Promise<void>;
  zoomToFit(): Promise<void>;
  setViewportCenter(timePs: bigint): Promise<void>;
  setViewportRange(startPs: bigint, endPs: bigint): Promise<void>;
  setCursor(timePs: bigint): Promise<void>;
}

const SUPPORTED_WCP_COMMANDS = [
  'get_item_list',
  'get_item_info',
  'add_variables',
  'add_scope',
  'remove_items',
  'set_item_color',
  'focus_item',
  'clear',
  'load',
  'zoom_to_fit',
  'set_viewport_to',
  'set_viewport_range',
  'set_cursor',
  'shutdown',
];

function parseTimestampPs(raw: number | string): bigint {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new Error(`Invalid WCP timestamp: ${raw}`);
    }
    return BigInt(Math.trunc(raw));
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid WCP timestamp string: '${raw}'`);
  }
  return BigInt(trimmed);
}

export class WcpProtocolBridge {
  private readonly cb: WcpBridgeCallbacks;
  private readonly eventLog: WcpServerResponse[] = [];

  constructor(callbacks: WcpBridgeCallbacks) {
    this.cb = callbacks;
  }

  getGreeting(): WcpServerResponse {
    return {
      type: 'greeting',
      version: '0',
      commands: [...SUPPORTED_WCP_COMMANDS],
    };
  }

  recordEvent(ev: WcpServerResponse): void {
    this.eventLog.push(ev);
    if (this.eventLog.length > 100) {
      this.eventLog.shift();
    }
  }

  getRecentEvents(): ReadonlyArray<WcpServerResponse> {
    return [...this.eventLog];
  }

  async dispatch(msg: WcpCommandMessage): Promise<WcpServerResponse> {
    try {
      if (msg.type === 'greeting') {
        return this.getGreeting();
      }
      if (msg.type !== 'command') {
        return { type: 'error', message: 'Expected WCP message with type "command" or "greeting"' };
      }

      switch (msg.command) {
        case 'get_item_list':
          return {
            type: 'response',
            command: 'get_item_list',
            ids: this.cb.getItems().map((it) => it.id),
          };

        case 'get_item_info': {
          const wanted = new Set(msg.ids);
          return {
            type: 'response',
            command: 'get_item_info',
            results: this.cb.getItems().filter((it) => wanted.has(it.id)),
          };
        }

        case 'add_variables': {
          const ids = await this.cb.addVariables(msg.variables);
          return { type: 'response', command: 'add_variables', ids };
        }

        case 'add_scope': {
          const ids = await this.cb.addScope(msg.scope, Boolean(msg.recursive));
          return { type: 'response', command: 'add_scope', ids };
        }

        case 'remove_items': {
          await this.cb.removeItems(msg.items);
          return { type: 'response', command: 'ack' };
        }

        case 'set_item_color': {
          this.cb.setItemColor(msg.id, msg.color);
          return { type: 'response', command: 'ack' };
        }

        case 'focus_item': {
          this.cb.focusItem(msg.id);
          return { type: 'response', command: 'ack' };
        }

        case 'clear': {
          await this.cb.clear();
          return { type: 'response', command: 'ack' };
        }

        case 'load': {
          await this.cb.load(msg.source);
          const ev: WcpServerResponse = {
            type: 'event',
            event: 'waveforms_loaded',
            source: msg.source,
          };
          this.recordEvent(ev);
          return ev;
        }

        case 'zoom_to_fit': {
          await this.cb.zoomToFit();
          return { type: 'response', command: 'ack' };
        }

        case 'set_viewport_to': {
          const ts = parseTimestampPs(msg.timestamp);
          await this.cb.setViewportCenter(ts);
          return { type: 'response', command: 'ack' };
        }

        case 'set_viewport_range': {
          const startPs = parseTimestampPs(msg.start);
          const endPs = parseTimestampPs(msg.end);
          await this.cb.setViewportRange(startPs, endPs);
          return { type: 'response', command: 'ack' };
        }

        case 'set_cursor': {
          const ts = parseTimestampPs(msg.timestamp);
          await this.cb.setCursor(ts);
          const ev: WcpServerResponse = {
            type: 'event',
            event: 'cursor_set',
            timestamp: ts.toString(),
          };
          this.recordEvent(ev);
          return ev;
        }

        case 'shutdown': {
          await this.cb.clear();
          return { type: 'response', command: 'ack' };
        }

        default:
          return {
            type: 'error',
            message: `Unsupported WCP command: ${String((msg as { command?: unknown }).command)}`,
          };
      }
    } catch (err) {
      return {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
