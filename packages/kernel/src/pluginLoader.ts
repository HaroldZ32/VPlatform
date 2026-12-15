import { Context, Fiber, Service, type Component } from 'cordis';
import { sourcePoint } from './activity.js';
import type {
  DiscoveredPluginRecord,
  PluginLoaderService,
  PluginStatusRecord,
  WorkspaceFileNode,
} from '@vplatform/contracts';

const COMMAND_EVENT = 'onCommand:';
const WORKSPACE_EVENT = 'onWorkspaceContains:';

function workspaceGlob(pattern: string): RegExp {
  const source = pattern.replace(/\*\*\/|\*\*|\*|\?|[^*?]+/g, (part) => {
    switch (part) {
      case '**/': return '(?:[^/]+/)*';
      case '**': return '.*';
      case '*': return '[^/]*';
      case '?': return '[^/]';
      default: return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  });
  return new RegExp(`${pattern.includes('/') ? '^' : '(?:^|/)'}${source}$`);
}

function matchesWorkspaceTree(nodes: readonly WorkspaceFileNode[], matcher: RegExp, prefix = ''): boolean {
  return nodes.some((node) => {
    const relative = `${prefix}${node.name}`;
    return node.isDir
      ? matchesWorkspaceTree(node.children ?? [], matcher, `${relative}/`)
      : matcher.test(relative);
  });
}

export type PluginModuleResolver = (record: DiscoveredPluginRecord) => Promise<unknown>;
export type PluginAssetUrl = (record: DiscoveredPluginRecord) => string;

export function createPluginModuleResolver(assetUrl?: PluginAssetUrl): PluginModuleResolver {
  return async (record) => {
    const entry = record.manifest.web?.entry;
    if (!entry) return () => {};
    const url = assetUrl?.(record) ?? `app://plugins/${record.id}/${entry}`;
    const mod = await import(/* @vite-ignore */ url);
    return extractCordisPluginExport(mod, record);
  };
}

/**
 * Extracts and validates the Cordis plugin export (either a function or `{ apply }` object)
 * from a dynamically imported plugin ESM namespace.
 */
export function extractCordisPluginExport(
  mod: Record<string, unknown>,
  record: Pick<DiscoveredPluginRecord, 'id' | 'manifest'>,
): unknown {
  const entry = record.manifest.web?.entry ?? 'web/index.mjs';
  const exportName = record.manifest.web?.export_name ?? 'default';
  const exported = mod[exportName];
  const isCordisPluginObject =
    typeof exported === 'object' &&
    exported !== null &&
    typeof (exported as { apply?: unknown }).apply === 'function';
  if (typeof exported !== 'function' && !isCordisPluginObject) {
    throw new Error(
      `Plugin '${record.id}' entry '${entry}' does not export a Cordis plugin function or { apply } object at '${exportName}'`,
    );
  }
  return exported;
}

/**
 * Cordis-backed dynamic plugin loader supporting:
 * - Lazy activation via `plugin.toml` `activation.events`
 * - Isolated per-plugin Cordis Fiber mounting & LIFO hot-unmount
 * - Crash/fault isolation (failed plugins transition to `degraded` without crashing the workbench)
 */
export class PluginLoaderKernelService extends Service implements PluginLoaderService {
  private readonly discovered = new Map<string, DiscoveredPluginRecord>();
  private readonly activeFibers = new Map<string, Fiber>();
  private readonly mounting = new Map<string, Promise<void>>();
  private readonly statuses = new Map<string, PluginStatusRecord>();
  private readonly resolver: PluginModuleResolver;

  constructor(ctx: Context, resolver?: PluginModuleResolver) {
    super(ctx, 'pluginLoader');
    this.resolver = resolver ?? createPluginModuleResolver();
  }

  registerDiscovered(records: ReadonlyArray<DiscoveredPluginRecord>): void {
    for (const rec of records) {
      this.discovered.set(rec.id, rec);
      if (!this.statuses.has(rec.id)) {
        this.statuses.set(rec.id, {
          id: rec.id,
          version: rec.manifest.plugin.version,
          state: 'discovered',
        });
      }
    }
  }

  async activateForEvent(eventName: string, options?: { readonly skipPending?: boolean }): Promise<void> {
    const candidates: string[] = [];
    for (const rec of this.discovered.values()) {
      const events = rec.manifest.activation?.events ?? [];
      if (events.includes(eventName) || (!eventName.startsWith(COMMAND_EVENT) && events.includes('*'))) {
        candidates.push(rec.id);
      }
    }
    for (const id of candidates) {
      if (this.statuses.get(id)?.state === 'disabled' || this.activeFibers.has(id)) continue;
      if (options?.skipPending && this.mounting.has(id)) continue;
      await this.mountPlugin(id);
    }
  }

  listActivationCommands(): readonly string[] {
    const ids = new Set<string>();
    for (const rec of this.discovered.values()) {
      if (this.statuses.get(rec.id)?.state === 'disabled') continue;
      for (const event of rec.manifest.activation?.events ?? []) {
        const id = event.slice(COMMAND_EVENT.length);
        if (event.startsWith(COMMAND_EVENT) && id) ids.add(id);
      }
    }
    return Array.from(ids).sort();
  }

  async activateForWorkspace(rootDir: string): Promise<void> {
    const candidates = Array.from(this.discovered.values()).flatMap((rec) => {
      if (this.statuses.get(rec.id)?.state === 'disabled' || this.activeFibers.has(rec.id)) return [];
      return (rec.manifest.activation?.events ?? [])
        .filter((event) => event.startsWith(WORKSPACE_EVENT) && event.length > WORKSPACE_EVENT.length)
        .map((event) => ({ id: rec.id, matcher: workspaceGlob(event.slice(WORKSPACE_EVENT.length)) }));
    });
    if (!candidates.length) return;
    const workspace = this.ctx.get('workspace');
    if (!workspace) return;
    const listing = await workspace.listFiles(3);
    if (listing.rootDir !== rootDir || workspace.getActiveSnapshot()?.rootDir !== rootDir) return;
    const matches = new Set(candidates.filter(({ matcher }) => matchesWorkspaceTree(listing.tree, matcher))
      .map(({ id }) => id));
    for (const id of matches) await this.mountPlugin(id);
  }

  async mountPlugin(id: string): Promise<void> {
    if (this.activeFibers.has(id)) return;
    const pending = this.mounting.get(id);
    if (pending) return pending;
    const rec = this.discovered.get(id);
    if (!rec) {
      throw new Error(`Unknown plugin id '${id}'`);
    }

    const mounting = this.mountDiscovered(rec);
    this.mounting.set(id, mounting);
    try {
      await mounting;
    } finally {
      this.mounting.delete(id);
    }
  }

  private async mountDiscovered(rec: DiscoveredPluginRecord): Promise<void> {
    const id = rec.id;
    try {
      const pluginExport = await this.resolver(rec);
      const declaredConsume = rec.manifest.services?.consume;
      let component: unknown = pluginExport;
      if (
        declaredConsume &&
        declaredConsume.length > 0 &&
        (typeof pluginExport === 'function' ||
          (typeof pluginExport === 'object' && pluginExport !== null)) &&
        !('inject' in (pluginExport as Record<string, unknown>))
      ) {
        if (typeof pluginExport === 'function') {
          component = {
            name: rec.id,
            inject: declaredConsume,
            apply: pluginExport,
          };
        } else {
          component = {
            ...(pluginExport as Record<string, unknown>),
            inject: declaredConsume,
          };
        }
      }
      const fiber = this.ctx[Context.root].use(component as Component, undefined);
      await fiber;
      this.activeFibers.set(id, fiber);
      this.ctx.get('activity')?.record({ source: id, level: 'info',
        message: 'Activated v' + rec.manifest.plugin.version, span: sourcePoint(rec.root_dir + '/plugin.toml') });
      this.statuses.set(id, {
        id: rec.id,
        version: rec.manifest.plugin.version,
        state: 'active',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const frame = err instanceof Error && /app:\/\/plugins\/([^/]+)\/([\w./-]+):(\d+):(\d+)/.exec(err.stack ?? '');
      const origin = frame && frame[1] === id && !frame[2]!.split('/').includes('..')
        ? sourcePoint(rec.root_dir + '/' + frame[2], Number(frame[3]), Number(frame[4]))
        : sourcePoint(rec.root_dir + '/plugin.toml');
      this.ctx.get('activity')?.failure(id, 'Plugin activation failed', err, origin);
      this.statuses.set(id, {
        id: rec.id,
        version: rec.manifest.plugin.version,
        state: 'degraded',
        error: message,
      });
    }
  }

  async unmountPlugin(id: string): Promise<void> {
    await this.mounting.get(id);
    const fiber = this.activeFibers.get(id);
    if (fiber) {
      this.activeFibers.delete(id);
      await fiber.dispose();
    }
    const rec = this.discovered.get(id);
    if (rec) {
      this.statuses.set(id, {
        id: rec.id,
        version: rec.manifest.plugin.version,
        state: 'disabled',
      });
    }
  }

  listStatuses(): ReadonlyArray<PluginStatusRecord> {
    return Array.from(this.statuses.values());
  }
}
