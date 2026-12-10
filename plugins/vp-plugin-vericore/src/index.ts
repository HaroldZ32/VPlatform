import { Context } from 'cordis';
import type {
  DaemonHandle,
  DiagnosticPageQuery,
  Dispose,
  EvaluatedDiagnostic,
  ObjectAnchor,
  TargetSnapshot,
  ToolchainStatusItem,
  WaiverEntry,
} from '@vplatform/contracts';
import {
  PROVIDER_ID,
  buildConfigureParams,
  mapConeSubgraph,
  mapEvaluatedFinding,
  mapHierarchyNodes,
  mapRootCauseClusters,
  type RawVeriCoreEvaluatedFinding,
} from './adapter.js';

export {
  PROVIDER_ID,
  buildConfigureParams,
  mapConeSubgraph,
  mapEvaluatedFinding,
  mapHierarchyNodes,
  mapRootCauseClusters,
} from './adapter.js';

export const name = PROVIDER_ID;
export const inject = [
  'transport',
  'daemon',
  'workspace',
  'lsp',
  'hierarchy',
  'diagnostics',
  'waiver',
  'schematic',
  'ai',
] as const;

export interface VeriCorePluginConfig {
  /** Optional explicit override path to `vericore-cli` binary. */
  readonly binaryPath?: string;
  /** Optional custom daemonId (defaults to `vp-plugin-vericore:daemon`). */
  readonly daemonId?: string;
  /** Optional large-file didChange debounce override in ms (defaults to 50ms). */
  readonly largeFileDebounceMs?: number;
}

interface ToolResolveResponse {
  readonly available: boolean;
  readonly source: ToolchainStatusItem['source'];
  readonly resolved_path: string | null;
  readonly note: string;
}

/**
 * Standard, zero-privilege, replaceable RTL analysis & LSP engine plugin (`vp-plugin-vericore`).
 *
 * Implements `docs/architecture/02-plugin-extension-spec.md` §4 Template A:
 * - Resolves external `vericore-cli` via neutral `host/tool.resolve` (degrades gracefully if absent).
 * - Supervises `vericore-cli daemon --socket ${VP_SOCKET}` via `ctx.daemon` (0 TCP ports).
 * - Bridges LSP 3.17 and `vericore/*` extensions exclusively onto neutral `@vplatform/contracts`
 *   registries (`lsp`, `hierarchy`, `diagnostics`, `waiver`, `schematic`, `ai`, `workspace`).
 */
export function apply(ctx: Context, config: VeriCorePluginConfig = {}): void {
  const daemonId = config.daemonId ?? `${PROVIDER_ID}:daemon`;
  let handle: DaemonHandle | undefined;
  let startPromise: Promise<DaemonHandle | undefined> | undefined;
  let extensions = new Set<string>();
  let lastRevision = 0;
  let lastSnapshotId = '';
  let lastResolvedTool: ToolResolveResponse | undefined;
  let disposed = false;

  const lspNotifSubscribers = new Map<string, Set<(params: unknown) => void>>();
  let daemonDiagUnsub: Dispose | undefined;

  ctx.effect(() => () => {
    disposed = true;
    daemonDiagUnsub?.();
    daemonDiagUnsub = undefined;
    lspNotifSubscribers.clear();
    if (handle) {
      const toStop = handle;
      handle = undefined;
      void toStop.stop().catch(() => {});
    }
  });

  const resolveBinary = async (): Promise<ToolResolveResponse> => {
    try {
      const res = await ctx.transport.request<Record<string, unknown>, ToolResolveResponse>(
        'host/tool.resolve',
        {
          explicit_path: config.binaryPath,
          env_var: 'VPLATFORM_VERICORE_BIN',
          plugin_id: PROVIDER_ID,
          bundled_relpath: 'bin/vericore-cli',
          path_name: 'vericore-cli',
        },
      );
      lastResolvedTool = res;
      return res;
    } catch (err) {
      const fallback: ToolResolveResponse = {
        available: false,
        source: 'missing',
        resolved_path: null,
        note: err instanceof Error ? err.message : String(err),
      };
      lastResolvedTool = fallback;
      return fallback;
    }
  };

  const ensureDaemon = async (): Promise<DaemonHandle | undefined> => {
    if (disposed) return undefined;
    if (handle) return handle;
    if (startPromise) return startPromise;

    startPromise = (async () => {
      const tool = await resolveBinary();
      if (!tool.available || !tool.resolved_path || disposed) {
        return undefined;
      }

      const started = await ctx.daemon.ensureStarted({
        daemonId,
        pluginId: PROVIDER_ID,
        command: tool.resolved_path,
        args: ['daemon', '--socket', '${VP_SOCKET}'],
        envMode: 'platform-bundled',
        transport: 'unix-socket',
        framing: 'jsonrpc-content-length',
        multiplexed: true,
      });
      if (disposed) {
        await started.stop().catch(() => {});
        return undefined;
      }

      const activeSnap = ctx.workspace.getActiveSnapshot();
      const initRes = await started.request<
        Record<string, unknown>,
        { capabilities?: { experimental?: { vericoreExtensions?: string[] } } }
      >('initialize', {
        processId: null,
        rootUri: activeSnap ? `file://${activeSnap.rootDir}` : null,
        capabilities: {},
      });
      started.notify('initialized', {});

      const exts = initRes?.capabilities?.experimental?.vericoreExtensions ?? [];
      extensions = new Set(exts);

      daemonDiagUnsub = started.onNotification<unknown>(
        'textDocument/publishDiagnostics',
        (params) => {
          const listeners = lspNotifSubscribers.get('textDocument/publishDiagnostics');
          if (!listeners) return;
          for (const fn of listeners) {
            fn(params);
          }
        },
      );

      handle = started;
      return started;
    })()
      .catch(() => undefined)
      .finally(() => {
        startPromise = undefined;
      });

    return startPromise;
  };

  const emitRevisionChanged = async (affectedUris: string[] = []): Promise<void> => {
    if (disposed || !handle) return;
    try {
      const audit = await handle.request<
        Record<string, never>,
        { active_findings?: number; waived_findings?: number }
      >('vericore/waiver/audit', {});
      lastRevision += 1;
      ctx[Context.root].emit('analysis/revisionChanged', {
        providerId: PROVIDER_ID,
        revision: lastRevision,
        snapshotId: lastSnapshotId,
        activeFindings: audit.active_findings ?? 0,
        waivedFindings: audit.waived_findings ?? 0,
        affectedUris,
      });
    } catch {
      // Non-fatal if audit unavailable while degraded.
    }
  };

  const syncWorkspaceSnapshot = async (snapshot: TargetSnapshot): Promise<void> => {
    if (disposed) return;
    lastSnapshotId = snapshot.snapshotId;
    const d = await ensureDaemon();
    if (!d || disposed) return;
    try {
      await d.request('vericore/workspace/configure', buildConfigureParams(snapshot));
      await d.request('vericore/workspace/buildIndex', {});
      await emitRevisionChanged(snapshot.sourceFiles.map((f) => `file://${f}`));
    } catch {
      // Graceful degradation if project has uncompilable files or daemon restarts.
    }
  };

  // 1. Toolchain status reporting (including graceful missing-binary report).
  ctx.workspace.registerToolchainStatusProvider(PROVIDER_ID, async () => {
    const tool = lastResolvedTool ?? (await resolveBinary());
    const items: ToolchainStatusItem[] = [
      {
        providerId: PROVIDER_ID,
        tool: 'vericore-cli',
        available: tool.available,
        source: tool.source,
        resolvedPath: tool.resolved_path ?? undefined,
        note: tool.note,
      },
    ];
    if (handle && extensions.has('vericore/workspace/toolchainStatus')) {
      try {
        const extra = await handle.request<
          Record<string, never>,
          {
            tools?: Array<{
              tool: string;
              available: boolean;
              source?: string;
              resolved_path?: string | null;
              note?: string;
            }>;
          }
        >('vericore/workspace/toolchainStatus', {});
        for (const t of extra.tools ?? []) {
          items.push({
            providerId: PROVIDER_ID,
            tool: t.tool,
            available: Boolean(t.available),
            source: (t.source as ToolchainStatusItem['source']) ?? 'missing',
            resolvedPath: t.resolved_path ?? undefined,
            note: t.note ?? '',
          });
        }
      } catch {
        // Ignore optional status failure.
      }
    }
    return items;
  });

  // 2. Multi-LSP server registration (`systemverilog` & `verilog`).
  ctx.lsp.registerLanguageServer({
    id: 'vericore-sv',
    languageIds: ['systemverilog', 'verilog'],
    priority: 100,
    largeFileDebounceMs: config.largeFileDebounceMs ?? 50,
    triggerCharacters: ['.', ':'],
    request: async <TParams, TResult>(method: string, params: TParams): Promise<TResult> => {
      const d = await ensureDaemon();
      if (!d) {
        return undefined as TResult;
      }
      return d.request<TParams, TResult>(method, params);
    },
    notify: <TParams>(method: string, params: TParams): void => {
      if (handle) {
        handle.notify(method, params);
      } else {
        void ensureDaemon().then((d) => {
          d?.notify(method, params);
        });
      }
    },
    onNotification: <TParams>(method: string, handler: (params: TParams) => void): Dispose => {
      let set = lspNotifSubscribers.get(method);
      if (!set) {
        set = new Set();
        lspNotifSubscribers.set(method, set);
      }
      const wrapped = handler as (params: unknown) => void;
      set.add(wrapped);
      return () => {
        set?.delete(wrapped);
      };
    },
  });

  // 3. HierarchyProvider.
  ctx.hierarchy.registerProvider({
    id: PROVIDER_ID,
    priority: 100,
    getTree: async (rootFilter?: string) => {
      const d = await ensureDaemon();
      if (!d) return [];
      const res = await d.request<
        { module?: string },
        {
          modules?: Array<{
            module: string;
            file?: string | null;
            children?: string[];
            active_findings?: number;
          }>;
        }
      >('vericore/hierarchy/getTree', rootFilter ? { module: rootFilter } : {});
      return mapHierarchyNodes(res.modules ?? []);
    },
    resolveSymbol: async (query) => {
      const d = await ensureDaemon();
      if (!d || !query.hierPath) return [];
      const res = await d.request<
        { hier_path: string },
        { hier_path: string }
      >('vericore/hierarchy/resolveSymbol', { hier_path: query.hierPath });
      const modName = res.hier_path.split('.')[0] ?? res.hier_path;
      const anchor: ObjectAnchor = {
        hier_path: res.hier_path,
        module_name: modName,
      };
      return [anchor];
    },
  });

  // 4. DiagnosticProvider.
  ctx.diagnostics.registerProvider({
    id: PROVIDER_ID,
    displayName: 'CI-VeriCore RTL Lint',
    getDiagnostics: async (query: DiagnosticPageQuery) => {
      const d = await ensureDaemon();
      if (!d) return { total: 0, revision: lastRevision, items: [] };
      const res = await d.request<
        Record<string, unknown>,
        { total?: number; revision?: number; items?: RawVeriCoreEvaluatedFinding[] }
      >('vericore/analysis/getDiagnostics', {
        include_waived: query.include_waived ?? false,
        rule_id: query.rule_id,
        hier_prefix: query.hier_prefix,
        offset: query.offset,
        limit: query.limit,
      });
      lastRevision = res.revision ?? lastRevision;
      const items: EvaluatedDiagnostic[] = (res.items ?? []).map((raw, idx) =>
        mapEvaluatedFinding(raw, query.offset + idx),
      );
      return {
        total: res.total ?? items.length,
        revision: lastRevision,
        items,
      };
    },
    getRootCauseClusters: async () => {
      const d = await ensureDaemon();
      if (!d) return [];
      const res = await d.request<
        Record<string, never>,
        {
          clusters?: Array<{
            cluster_id: string;
            root_diagnostic_id?: string;
            summary?: string;
            derived_count?: number;
            affected_hier_paths?: string[];
          }>;
        }
      >('vericore/analysis/getRootCauseClusters', {});
      return mapRootCauseClusters(res.clusters ?? []);
    },
    exportSarif: async (outputPath?: string) => {
      const d = await ensureDaemon();
      if (!d) return undefined;
      return d.request('vericore/analysis/exportSarif', outputPath ? { output_path: outputPath } : {});
    },
  });

  // 5. WaiverProvider.
  ctx.waiver.registerProvider({
    id: PROVIDER_ID,
    formatLabel: '.vcw.toml',
    list: async () => {
      const d = await ensureDaemon();
      if (!d) return { waivers: [], usages: [] };
      return d.request('vericore/waiver/list', {});
    },
    add: async (entry: WaiverEntry) => {
      const d = await ensureDaemon();
      if (!d) return { ok: false, active_findings: 0, waived_findings: 0 };
      const res = await d.request<
        WaiverEntry,
        { ok: boolean; active_findings: number; waived_findings: number }
      >('vericore/waiver/add', entry);
      await emitRevisionChanged();
      return res;
    },
    remove: async (id: string) => {
      const d = await ensureDaemon();
      if (!d) return { removed: false, active_findings: 0 };
      const res = await d.request<{ id: string }, { removed: boolean; active_findings: number }>(
        'vericore/waiver/remove',
        { id },
      );
      await emitRevisionChanged();
      return res;
    },
    audit: async () => {
      const d = await ensureDaemon();
      if (!d) {
        return {
          total_findings: 0,
          waived_findings: 0,
          active_findings: 0,
          stale_waivers: [],
        };
      }
      return d.request('vericore/waiver/audit', {});
    },
    promote: async (prefix: string, outputPath?: string) => {
      const d = await ensureDaemon();
      if (!d) return [];
      const res = await d.request<
        { prefix: string; output_path?: string },
        { waivers?: WaiverEntry[] } | WaiverEntry[]
      >('vericore/waiver/promote', { prefix, output_path: outputPath });
      return Array.isArray(res) ? res : (res.waivers ?? []);
    },
  });

  // 6. SchematicDataProvider (Stage-A module block + Stage-B cone of influence).
  ctx.schematic.registerDataProvider({
    id: PROVIDER_ID,
    getModuleBlockGraph: async (moduleName: string) => {
      const d = await ensureDaemon();
      if (!d) {
        return { providerId: PROVIDER_ID, revision: lastRevision, nodes: [], edges: [] };
      }
      if (extensions.has('vericore/analysis/getConeOfInfluence')) {
        const cone = await d.request<Record<string, unknown>, Record<string, unknown>>(
          'vericore/analysis/getConeOfInfluence',
          { hier_path: moduleName, direction: 'both', max_depth: 2, max_nodes: 60 },
        );
        return mapConeSubgraph(cone as never, lastRevision);
      }
      const tree = await d.request<
        { module: string },
        { modules?: Array<{ module: string; children?: string[] }> }
      >('vericore/hierarchy/getTree', { module: moduleName });
      const mods = tree.modules ?? [];
      return {
        providerId: PROVIDER_ID,
        revision: lastRevision,
        nodes: mods.map((m) => ({
          id: m.module,
          kind: 'module_box' as const,
          label: m.module,
          hier_path: m.module,
        })),
        edges: mods.flatMap((m) =>
          (m.children ?? []).map((ch, idx) => ({
            id: `${m.module}->${ch}:${idx}`,
            from: m.module,
            to: ch,
            signal: ch,
            width: 1,
          })),
        ),
      };
    },
    getConeForDiagnostic: async (diagnosticId: string) => {
      const d = await ensureDaemon();
      if (!d) {
        return {
          providerId: PROVIDER_ID,
          revision: lastRevision,
          diagnostic_id: diagnosticId,
          nodes: [],
          edges: [],
        };
      }
      const cone = await d.request<Record<string, unknown>, Record<string, unknown>>(
        'vericore/analysis/getConeOfInfluence',
        { hier_path: diagnosticId, direction: 'both', max_depth: 4, max_nodes: 80 },
      );
      return mapConeSubgraph(cone as never, lastRevision, diagnosticId);
    },
    traceFanIn: async (anchor, opts) => {
      const d = await ensureDaemon();
      if (!d || !extensions.has('vericore/analysis/getConeOfInfluence')) {
        return { providerId: PROVIDER_ID, revision: lastRevision, nodes: [], edges: [] };
      }
      const cone = await d.request<Record<string, unknown>, Record<string, unknown>>(
        'vericore/analysis/getConeOfInfluence',
        {
          hier_path: anchor.hier_path,
          direction: 'fanin',
          stop_at: opts.stopAt,
          max_depth: opts.maxDepth,
          max_nodes: 60,
        },
      );
      return mapConeSubgraph(cone as never, lastRevision);
    },
    traceFanOut: async (anchor, opts) => {
      const d = await ensureDaemon();
      if (!d || !extensions.has('vericore/analysis/getConeOfInfluence')) {
        return { providerId: PROVIDER_ID, revision: lastRevision, nodes: [], edges: [] };
      }
      const cone = await d.request<Record<string, unknown>, Record<string, unknown>>(
        'vericore/analysis/getConeOfInfluence',
        {
          hier_path: anchor.hier_path,
          direction: 'fanout',
          stop_at: opts.stopAt,
          max_depth: opts.maxDepth,
          max_nodes: 60,
        },
      );
      return mapConeSubgraph(cone as never, lastRevision);
    },
  });

  // 7. PatchSandboxVerifier (non-destructive in-memory candidate patch check).
  const errorIdentityCounts = (items: ReadonlyArray<RawVeriCoreEvaluatedFinding>): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const item of items) {
      if (item.waived_by) continue;
      if ((item.finding.severity ?? '').toLowerCase() !== 'error') continue;
      const f = item.finding;
      const fp = f.ast_fingerprint?.trim() ?? '';
      const key = fp
        ? `${f.rule_id}|${f.hier_path ?? ''}|${fp}|${f.span.file}|${f.message}`
        : `${f.rule_id}|${f.hier_path ?? ''}|${f.span.file}:${f.span.start_line}:${f.span.start_col}|${f.message}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };

  ctx.ai.registerPatchSandboxVerifier({
    id: PROVIDER_ID,
    displayName: 'CI-VeriCore Sandbox',
    languageIds: ['systemverilog', 'verilog'],
    verifyPatch: async ({ uri, proposedText, targetRuleIds }) => {
      const d = await ensureDaemon();
      if (!d) {
        return {
          verifierId: PROVIDER_ID,
          verifierName: 'CI-VeriCore Sandbox',
          revision: lastRevision,
          passed: false,
          resolvedRuleIds: [],
          newErrorCount: 0,
        };
      }
      const before = await d.request<
        Record<string, unknown>,
        { items?: RawVeriCoreEvaluatedFinding[]; revision?: number }
      >('vericore/analysis/getDiagnostics', { include_waived: false, offset: 0, limit: 2000 });
      const beforeErrorCounts = errorIdentityCounts(before.items ?? []);

      // Capture the live open editor buffer FIRST (preserving unsaved edits); fall back to disk.
      let originalText: string | undefined = ctx.get('editor')?.getDocumentText(uri);
      if (originalText === undefined) {
        try {
          const readRes = await ctx.transport.request<{ path: string }, { text: string }>(
            'host/fs.readText',
            { path: uri },
          );
          originalText = readRes.text;
        } catch {
          // Proceed without restore if file is neither open nor on disk.
        }
      }

      let after: { items?: RawVeriCoreEvaluatedFinding[]; revision?: number };
      const patchVersion = Date.now();
      d.notify('textDocument/didChange', {
        textDocument: { uri, version: patchVersion },
        contentChanges: [{ text: proposedText }],
      });
      try {
        after = await d.request<
          Record<string, unknown>,
          { items?: RawVeriCoreEvaluatedFinding[]; revision?: number }
        >('vericore/analysis/getDiagnostics', { include_waived: false, offset: 0, limit: 2000 });
      } finally {
        if (originalText !== undefined) {
          d.notify('textDocument/didChange', {
            textDocument: { uri, version: patchVersion + 1 },
            contentChanges: [{ text: originalText }],
          });
        }
      }

      const afterItems = after.items ?? [];
      const afterErrorCounts = errorIdentityCounts(afterItems);
      let newErrorCount = 0;
      for (const [key, afterCount] of afterErrorCounts) {
        const prevCount = beforeErrorCounts.get(key) ?? 0;
        if (afterCount > prevCount) {
          newErrorCount += afterCount - prevCount;
        }
      }

      const remainingRules = new Set(
        afterItems.filter((i) => !i.waived_by).map((i) => i.finding.rule_id),
      );
      const resolvedRuleIds = (targetRuleIds ?? []).filter((r) => !remainingRules.has(r));

      return {
        verifierId: PROVIDER_ID,
        verifierName: 'CI-VeriCore Sandbox',
        revision: after.revision ?? lastRevision,
        passed:
          newErrorCount === 0 &&
          (targetRuleIds ? resolvedRuleIds.length === targetRuleIds.length : true),
        resolvedRuleIds,
        newErrorCount,
      };
    },
  });

  // Subscribe to workspace changes AND sync any already-open workspace snapshot immediately.
  ctx.on('workspace/snapshotChanged', (snapshot: TargetSnapshot) => {
    void syncWorkspaceSnapshot(snapshot);
  });

  const existingSnap = ctx.workspace.getActiveSnapshot();
  if (existingSnap) {
    void syncWorkspaceSnapshot(existingSnap);
  }
}

const VeriCorePlugin = { name, inject, apply };
export default VeriCorePlugin;
