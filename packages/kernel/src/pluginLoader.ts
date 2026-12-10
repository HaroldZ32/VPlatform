import { Context, Fiber, Service, type Component } from 'cordis';
import type {
  DiscoveredPluginRecord,
  PluginLoaderService,
  PluginStatusRecord,
} from '@vplatform/contracts';

export type PluginModuleResolver = (record: DiscoveredPluginRecord) => Promise<unknown>;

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
  private readonly statuses = new Map<string, PluginStatusRecord>();
  private readonly resolver: PluginModuleResolver;

  constructor(ctx: Context, resolver?: PluginModuleResolver) {
    super(ctx, 'pluginLoader');
    this.resolver =
      resolver ??
      (async (record) => {
        const entry = record.manifest.web?.entry;
        if (!entry) {
          return () => {};
        }
        const url = `app://plugins/${record.id}/${entry}`;
        const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
        return extractCordisPluginExport(mod, record);
      });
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

  async activateForEvent(eventName: string): Promise<void> {
    const candidates: string[] = [];
    for (const rec of this.discovered.values()) {
      const events = rec.manifest.activation?.events ?? [];
      if (events.includes(eventName) || events.includes('*')) {
        candidates.push(rec.id);
      }
    }
    for (const id of candidates) {
      if (!this.activeFibers.has(id)) {
        await this.mountPlugin(id);
      }
    }
  }

  async mountPlugin(id: string): Promise<void> {
    if (this.activeFibers.has(id)) return;
    const rec = this.discovered.get(id);
    if (!rec) {
      throw new Error(`Unknown plugin id '${id}'`);
    }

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
      this.statuses.set(id, {
        id: rec.id,
        version: rec.manifest.plugin.version,
        state: 'active',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.statuses.set(id, {
        id: rec.id,
        version: rec.manifest.plugin.version,
        state: 'degraded',
        error: message,
      });
    }
  }

  async unmountPlugin(id: string): Promise<void> {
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
