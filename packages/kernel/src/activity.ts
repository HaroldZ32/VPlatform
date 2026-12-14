import { Context, Service } from 'cordis';
import {
  createSourceSpan1Based, type ActivityEntry, type ActivityInput, type ActivityService,
  type SourceSpan1Based,
} from '@vplatform/contracts';

const KEY = 'vp.activity.v1';
const LIMIT = 1000;
type HistoryStorage = Pick<Storage, 'getItem' | 'setItem'>;

function clean(text: string, limit: number): string {
  const value = text.slice(0, limit)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 <masked>')
    .replace(/(\b[\w.-]*(?:token|secret|password|key|authorization|license_file)[\w.-]*["']?[ \t]*[:=][ \t]*)(?:"[^"]*"?|'[^']*'?|[^\s,;]+)/gi, '$1<masked>')
    .replace(/(:\/\/)[^/\s@]+@/g, '$1<masked>@');
  return text.length > limit ? value + ' …' : value;
}

export function sourcePoint(file: string, line = 1, col = 1): SourceSpan1Based {
  return createSourceSpan1Based({ file, start_line: line, start_col: col, end_line: line, end_col: col });
}

function normalize(input: ActivityInput, root?: string): ActivityInput {
  const message = clean(input.message, 4096);
  const detail = input.detail && clean(input.detail, 8192);
  let span = input.span;
  if (!span) {
    // Only recognize compiler-style references, never browser stack frame URLs or commands.
    const match = /(?:^|[\s(])([\p{L}\p{N}_./+-]+\.\w+):(\d+)(?::(\d+))?(?=[:\s)]|$)/mu.exec(message);
    if (match) span = sourcePoint(match[1]!, Number(match[2]), Number(match[3] ?? 1));
  }
  if (span?.file && typeof span.file === 'string') {
    const file = span.file.startsWith('/') ? span.file : root && root.replace(/\/$/, '') + '/' + span.file;
    const coords = [span.start_line, span.start_col, span.end_line, span.end_col];
    span = file && file.length <= 4096 && clean(file, 4096) === file &&
      coords.every(n => Number.isSafeInteger(n) && n >= 1 && n <= 0x7fffffff)
      ? Object.freeze(createSourceSpan1Based({
        file, start_line: span.start_line, start_col: span.start_col,
        end_line: span.end_line, end_col: span.end_col,
      })) : undefined;
  } else span = undefined;
  return { source: clean(input.source, 160), level: input.level, message, detail, span };
}

export class ActivityKernelService extends Service implements ActivityService {
  private entries: ActivityEntry[] = [];
  private next = 1;
  private readonly storage?: HistoryStorage;
  private timer?: ReturnType<typeof setTimeout>;
  private pending = false;

  constructor(ctx: Context, options: { storage?: HistoryStorage }) {
    super(ctx, 'activity');
    this.storage = options.storage;
    this.restore();
    ctx.effect(() => () => this.flush());
    ctx.logger.exporter({
      export: ({ name, type, args }) => {
        const message = args.map(a => a instanceof Error ? a.message :
          typeof a === 'object' ? '[object]' : String(a)).join(' ');
        const error = args.find(a => a instanceof Error);
        this.record({ source: name || 'Cordis', level: type, message, detail: error?.stack });
      },
    });
    ctx.on('workspace/snapshotChanged', snap => {
      this.record({ source: 'Workspace', level: 'info', message:
        snap.targetName + ' · ' + (snap.sourceFiles?.length ?? 0) + ' sources · ' + snap.rootDir });
      for (const d of snap.diagnostics ?? []) {
        this.record({ source: 'Project', level: d.code === 'directive.unknown' ? 'warn' : 'error',
          message: d.code + ' · ' + d.message, span: sourcePoint(d.file, d.line) });
      }
    });
  }

  list(): readonly ActivityEntry[] {
    return this.entries.slice();
  }

  record(input: ActivityInput): void {
    const item = normalize(input, this.ctx.get('workspace')?.getActiveSnapshot()?.rootDir);
    const last = this.entries.at(-1);
    const now = Date.now();
    const repeat = last && now - last.timestamp < 3000 && last.level === item.level &&
      last.source === item.source && last.message === item.message && last.detail === item.detail &&
      JSON.stringify(last.span) === JSON.stringify(item.span);
    if (repeat) this.entries.pop();
    this.entries.push(Object.freeze({
      ...item, timestamp: now, id: repeat ? last.id : this.next++,
      count: repeat ? last.count + 1 : 1, unread: item.level === 'error' || item.level === 'warn',
    }));
    if (this.entries.length > LIMIT) this.entries.shift();
    this.changed();
  }

  failure(source: string, action: string, error: unknown, span?: SourceSpan1Based): void {
    const reason = error instanceof Error ? error.message : String(error);
    // Enrich the raw Cordis exception with its operation and source location.
    const last = this.entries.at(-1);
    if (error instanceof Error && error.stack && last?.message === clean(reason, 4096) &&
        last.detail === clean(error.stack, 8192) && Date.now() - last.timestamp < 1000) {
      this.entries.pop();
    }
    this.record({ source, level: 'error', message: action + ' · ' + reason,
      detail: error instanceof Error ? error.stack : undefined, span });
  }

  markRead(id?: number): void {
    this.entries = this.entries.map(e => e.unread && (id === undefined || e.id === id)
      ? Object.freeze({ ...e, unread: false }) : e);
    this.changed();
  }

  clear(): void {
    this.entries = [];
    this.changed();
    this.flush();
  }

  private changed(): void {
    if (this.storage && !this.timer) this.timer = setTimeout(() => this.flush(), 250);
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      try {
        this.ctx[Context.root].emit('activity/changed');
      } catch (err) {
        // Keep the failing observer out of the notification path for its own error.
        this.failure('Activity', 'Event listener failed', err instanceof AggregateError ? err.errors[0] : err);
      } finally {
        this.pending = false;
      }
    });
  }

  flush(): void {
    if (!this.timer || !this.storage) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    try {
      const lines: string[] = [];
      let remaining = 1_000_000;
      for (let i = this.entries.length - 1; i >= 0; --i) {
        const line = JSON.stringify(this.entries[i]);
        remaining -= line.length + 1;
        if (remaining < 0) break;
        lines.push(line);
      }
      this.storage.setItem(KEY, '[' + lines.reverse().join(',') + ']');
    } catch {
      // Storage can be unavailable or full. The in-memory history stays usable.
    }
  }

  private restore(): void {
    try {
      const rows = JSON.parse(this.storage?.getItem(KEY) ?? '[]');
      if (!Array.isArray(rows)) return;
      for (const e of rows.slice(-LIMIT)) {
        if (!e || typeof e.source !== 'string' || typeof e.message !== 'string' ||
          !['debug', 'info', 'warn', 'error'].includes(e.level) || !Number.isSafeInteger(e.timestamp) ||
          Math.abs(e.timestamp) > 8.64e15 ||
          (e.detail != null && typeof e.detail !== 'string')) continue;
        this.entries.push(Object.freeze({ ...normalize(e), timestamp: e.timestamp, id: this.next++,
          unread: e.unread === true, count: Number.isSafeInteger(e.count) && e.count > 0 ? e.count : 1 }));
      }
    } catch {
      // A malformed history must never prevent workbench startup.
    }
  }
}

export function observeDaemons(ctx: Context): void {
  ctx.transport.onNotification<{ daemon_id: string; status: string; generation: number }>(
    'host/daemon.statusChanged', ({ daemon_id, status, generation }) => {
      ctx.activity.record({ source: daemon_id, level: status === 'degraded' ? 'error' : 'info',
        message: 'Daemon ' + status + ' · generation ' + generation });
    });
  ctx.transport.onNotification<{ daemon_id: string; text: string; generation: number }>(
    'host/daemon.stderr', ({ daemon_id, text, generation }) => {
      const level = /\b(error|fatal|panic\w*|failed|exception)\b/i.test(text) ? 'error'
        : /\bwarn(ing)?\b/i.test(text) ? 'warn' : 'info';
      ctx.activity.record({ source: daemon_id, level, message: text, detail: 'stderr · generation ' + generation });
    });
  ctx.transport.onNotification<{ daemon_id: string; method: string; params?: { type?: number; message?: string } }>(
    'host/daemon.notification', ({ daemon_id, method, params }) => {
      if (method !== 'window/logMessage' && method !== 'window/showMessage') return;
      if (typeof params?.message !== 'string') return;
      ctx.activity.record({ source: daemon_id, message: params.message,
        level: params.type === 1 ? 'error' : params.type === 2 ? 'warn' : params.type === 4 ? 'debug' : 'info' });
    });
}
