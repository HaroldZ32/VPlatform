import { BUILD, LINT, POLICY, RELOAD, STATUS, runJob, type FindingCounts } from './analysis.js';
import { runtime, type PolicyResponse, type Runtime } from './policy.js';
import { mountPolicySettings } from './settings.js';
import { Context } from 'cordis';
import { moduleGraph } from './moduleGraph.js';
import { readModuleTree, traceDependencies } from './hierarchy.js';
import type {
  DaemonHandle,
  DiagnosticPageQuery,
  Dispose,
  EvaluatedDiagnostic,
  ObjectAnchor,
  SettingsPageContext,
  TargetSnapshot,
  ToolchainStatusItem,
  WaiverEntry,
} from '@vplatform/contracts';
import {
  PROVIDER_ID,
  buildConfigureParams,
  canonicalizeSpanFilePath,
  computeFallbackCacheDir,
  diagnosticIdentityKey,
  isReadOnlyCacheError,
  mapConeSubgraph,
  mapEvaluatedFinding,
  mapFormalReportToTraceSpecs,
  mapRootCauseClusters,
  resolveDiagnosticHierPath,
  type RawFormalJobSnapshot,
  type RawVeriCoreEvaluatedFinding,
  type RawVeriCoreRootCauseCluster,
  type SpanFileResolutionContext,
} from './adapter.js';

export {
  PROVIDER_ID,
  buildConfigureParams,
  canonicalizeSpanFilePath,
  computeFallbackCacheDir,
  diagnosticIdentityKey,
  isReadOnlyCacheError,
  mapConeSubgraph,
  mapEvaluatedFinding,
  mapFormalReportToTraceSpecs,
  mapHierarchyNodes,
  mapRootCauseClusters,
  resolveDiagnosticHierPath,
  type SpanFileResolutionContext,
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
  /** Optional initial response budget. Analysis continues in the background. */
  readonly waitMs?: number;
  readonly pollIntervalMs?: number;
}

export interface VeriCoreRunFormalOptions {
  readonly module?: string;
  readonly wait?: boolean;
  readonly maxDepth?: number;
  readonly timeoutSec?: number;
  readonly maxMemMb?: number;
  readonly artifactDir?: string;
  readonly refuteCombLoops?: boolean;
  readonly autoOpenWaveform?: boolean;
  /** Optional polling interval in ms when awaiting async formal jobs (defaults to the workspace polling interval). */
  readonly pollIntervalMs?: number;
}

export interface VeriCoreRunFormalResult {
  readonly ok: boolean;
  readonly jobId?: string;
  readonly moduleName?: string;
  readonly state: string;
  readonly report?: RawFormalJobSnapshot['report'];
  readonly traceSpecs: ReturnType<typeof mapFormalReportToTraceSpecs>;
  readonly waveformOpened: boolean;
  readonly reason?: string;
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
  let ownedHandle: DaemonHandle | undefined;
  let transportRevision = 0;
  let startPromise: Promise<DaemonHandle | undefined> | undefined;
  let extensions = new Set<string>();
  let documentHighlights = false;
  let lastRevision = 0;
  let lastSnapshotId = '';
  let lastResolvedTool: ToolResolveResponse | undefined;
  let configuredSnapshotId: string | undefined;
  let snapshotSync = Promise.resolve();
  let deadGeneration = 0;
  let launchRequested = false;
  let disposed = false;
  let progress: {snapshotId: string; running: boolean; message: string} | undefined;
  let policy: PolicyResponse | undefined;
  let configureError: string | undefined;
  let failedSnapshotId: string | undefined;
  let policyPage: SettingsPageContext | undefined;
  const setProgress = (snapshot: TargetSnapshot, message = '', running = false) => {
    if (disposed || snapshot.snapshotId !== ctx.workspace.getActiveSnapshot()?.snapshotId) return;
    progress = message ? { snapshotId: snapshot.snapshotId, running, message } : undefined;
    ctx[Context.root].emit('analysis/progressChanged', PROVIDER_ID);
  };
  const readPolicy = async (d: DaemonHandle) => {
    if (!extensions.has(POLICY)) return undefined;
    const result = await d.request<{}, PolicyResponse>(POLICY, {});
    if (d !== ownedHandle || disposed) throw new Error('Analysis daemon session changed');
    return policy = result;
  };
  const runFull = async (d: DaemonHandle, snapshot: TargetSnapshot, method: string, params = {}) => {
    const current = () => !disposed && ownedHandle === d && (d.generation === undefined || d.generation > deadGeneration);
    const wait = extensions.has(STATUS) ? config.waitMs ?? policy?.policy?.analysis?.rpc_wait_ms ?? 0 : undefined;
    const poll = config.pollIntervalMs ?? runtime(snapshot.rootDir).pollMs;
    try {
      return await runJob(d, method, params, wait, Math.max(10, poll), current, text => setProgress(snapshot, text, true));
    } finally {
      if (current()) setProgress(snapshot);
    }
  };

  const getSpanPathCtx = (): SpanFileResolutionContext | undefined => {
    const snap = ctx.workspace.getActiveSnapshot();
    if (!snap) return undefined;
    return { rootDir: snap.rootDir, sourceFiles: snap.sourceFiles };
  };

  const lspNotifSubscribers = new Map<string, Set<(params: unknown) => void>>();
  let daemonDiagUnsub: Dispose | undefined;

  // Revision-scoped caches bridging CI-VeriCore 0.1.0 finding indices, clusters, and cone anchors.
  let cachedClusterRev = -1;
  let cachedRawClusters: RawVeriCoreRootCauseCluster[] = [];
  let cachedIndexToDiagId = new Map<number, string>();
  let cachedKeyToMeta = new Map<string, Array<{ diagId: string; clusterId?: string }>>();
  const diagIdToHierPath = new Map<string, string>();

  const clearAnalysisCaches = (): void => {
    cachedClusterRev = -1;
    cachedRawClusters = [];
    cachedIndexToDiagId = new Map();
    cachedKeyToMeta = new Map();
    diagIdToHierPath.clear();
  };

  const resetDaemonSession = (): void => {
    daemonDiagUnsub?.();
    daemonDiagUnsub = undefined;
    handle = undefined;
    configuredSnapshotId = failedSnapshotId = undefined;
    extensions.clear();
    policy = progress = undefined;
    policyPage?.close();
    if (!disposed) ctx[Context.root].emit('analysis/progressChanged', PROVIDER_ID);
    clearAnalysisCaches();
  };

  ctx.effect(() => () => {
    disposed = true;
    const owned = ownedHandle;
    ownedHandle = undefined;
    resetDaemonSession();
    lspNotifSubscribers.clear();
    if (owned) void owned.stop().catch(() => undefined);
  });

  const resolveBinary = async (): Promise<ToolResolveResponse> => {
    const revision = transportRevision;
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
      if (!disposed && revision === transportRevision) lastResolvedTool = res;
      return res;
    } catch (err) {
      const fallback: ToolResolveResponse = {
        available: false,
        source: 'missing',
        resolved_path: null,
        note: err instanceof Error ? err.message : String(err),
      };
      if (!disposed && revision === transportRevision) lastResolvedTool = fallback;
      return fallback;
    }
  };

  const ensureDaemon = async (): Promise<DaemonHandle | undefined> => {
    if (disposed) return undefined;
    if (handle) return handle;
    if (startPromise) return startPromise;

    const revision = transportRevision;
    const isCurrent = () => !disposed && transportRevision === revision;
    const start = (async () => {
      const tool = await resolveBinary();
      if (!tool.available || !tool.resolved_path || !isCurrent()) {
        return undefined;
      }

      launchRequested = true;
      const started = await ctx.daemon.ensureStarted({
        daemonId,
        pluginId: PROVIDER_ID,
        command: tool.resolved_path,
        args: ['daemon', '--socket', '${VP_SOCKET}'],
        envMode: 'platform-bundled',
        transport: 'unix-socket',
        framing: 'jsonrpc-content-length',
        multiplexed: true,
        restartPolicy: 'on-crash',
      });
      if (!isCurrent()) {
        if (disposed && revision === transportRevision) await started.stop().catch(() => undefined);
        return undefined;
      }
      ownedHandle = started;
      const isDead = (): boolean => started.generation !== undefined && started.generation <= deadGeneration;
      if (isDead()) return undefined;

      const activeSnap = ctx.workspace.getActiveSnapshot();
      const initRes = await started.request<
        Record<string, unknown>,
        { capabilities?: { documentHighlightProvider?: boolean | object; experimental?: { vericoreExtensions?: string[] } } }
      >('initialize', {
        processId: null,
        rootUri: activeSnap ? `file://${activeSnap.rootDir}` : null,
        capabilities: {
          textDocument: {
            completion: {
              contextSupport: true,
              completionItem: {
                snippetSupport: true, insertReplaceSupport: true, commitCharactersSupport: true,
                documentationFormat: ['markdown', 'plaintext'],
              },
              completionList: { itemDefaults: ['editRange', 'insertTextFormat', 'commitCharacters'] },
            },
          },
        },
      });
      if (!isCurrent() || isDead()) return undefined;
      started.notify('initialized', {});
      const snapshot = ctx.workspace.getActiveSnapshot();
      extensions = new Set(initRes?.capabilities?.experimental?.vericoreExtensions ?? []);
      documentHighlights = Boolean(initRes.capabilities?.documentHighlightProvider);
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

      const configured = snapshot ? await configureWorkspace(started, snapshot) : false;
      if (!isCurrent() || isDead()) return undefined;
      handle = started;
      if (configured && snapshot) {
        configuredSnapshotId = snapshot.snapshotId;
        if (ctx.workspace.getActiveSnapshot()?.snapshotId === snapshot.snapshotId) {
          lastSnapshotId = snapshot.snapshotId;
          void emitRevisionChanged(snapshot.sourceFiles.map((file) => `file://${file}`), configured);
        }
      }
      return started;
    })().catch(() => undefined);
    startPromise = start;
    void start.finally(() => {
      if (startPromise === start) startPromise = undefined;
    });
    return start;
  };

  const DIAGNOSTIC_INDEX_PAGE_SIZE = 2_000;

  const fetchAllDiagnostics = async (
    d: DaemonHandle,
  ): Promise<{ revision?: number; items: RawVeriCoreEvaluatedFinding[] }> => {
    const allItems: RawVeriCoreEvaluatedFinding[] = [];
    let offset = 0;
    let total: number | undefined;
    let revision: number | undefined;

    while (!disposed) {
      const page = await d.request<
        Record<string, unknown>,
        { total?: number; revision?: number; items?: RawVeriCoreEvaluatedFinding[] }
      >('vericore/analysis/getDiagnostics', {
        include_waived: true,
        offset,
        limit: DIAGNOSTIC_INDEX_PAGE_SIZE,
      });
      if (typeof page.revision === 'number') {
        revision = page.revision;
      }
      const batch = page.items ?? [];
      if (batch.length === 0) {
        break;
      }
      allItems.push(...batch);
      offset += batch.length;
      if (typeof page.total === 'number') {
        total = page.total;
        if (offset >= total) {
          break;
        }
      } else if (batch.length < DIAGNOSTIC_INDEX_PAGE_SIZE) {
        break;
      }
    }

    return { revision, items: allItems };
  };

  const ensureClusterIndex = async (
    d: DaemonHandle,
    targetRevision?: number,
  ): Promise<void> => {
    if (targetRevision !== undefined && cachedClusterRev === targetRevision) {
      return;
    }
    const res = await d.request<
      Record<string, never>,
      { clusters?: RawVeriCoreRootCauseCluster[] }
    >('vericore/analysis/getRootCauseClusters', {});
    const rawClusters = res.clusters ?? [];
    cachedRawClusters = rawClusters;
    cachedIndexToDiagId = new Map();
    cachedKeyToMeta = new Map();
    diagIdToHierPath.clear();

    const needsIndexCorrelation =
      rawClusters.length > 0 &&
      rawClusters.some(
        (c) =>
          typeof c.root_finding_index === 'number' ||
          (Array.isArray(c.derived_finding_indices) && c.derived_finding_indices.length > 0),
      );

    if (needsIndexCorrelation) {
      const idxToCluster = new Map<number, string>();
      for (const c of rawClusters) {
        if (typeof c.root_finding_index === 'number') {
          idxToCluster.set(c.root_finding_index, c.cluster_id);
        }
        for (const derivedIdx of c.derived_finding_indices ?? []) {
          idxToCluster.set(derivedIdx, c.cluster_id);
        }
      }

      const full = await fetchAllDiagnostics(d);
      if (typeof full.revision === 'number') {
        lastRevision = full.revision;
      }
      const allItems = full.items;
      for (let i = 0; i < allItems.length; i += 1) {
        const raw = allItems[i];
        if (!raw) continue;
        const clusterId = raw.cluster_id ?? idxToCluster.get(i);
        const mapped = mapEvaluatedFinding(raw, i, { clusterId, pathCtx: getSpanPathCtx() });
        cachedIndexToDiagId.set(i, mapped.id);
        diagIdToHierPath.set(
          mapped.id,
          resolveDiagnosticHierPath(raw.finding.hier_path, raw.finding.signal),
        );
        const key = diagnosticIdentityKey(raw.finding);
        const list = cachedKeyToMeta.get(key);
        if (list) {
          list.push({ diagId: mapped.id, clusterId });
        } else {
          cachedKeyToMeta.set(key, [{ diagId: mapped.id, clusterId }]);
        }
      }
    }

    for (const c of rawClusters) {
      const rootId =
        c.root_diagnostic_id ??
        (typeof c.root_finding_index === 'number'
          ? cachedIndexToDiagId.get(c.root_finding_index)
          : undefined);
      if (rootId && c.root_hier_path && !diagIdToHierPath.has(rootId)) {
        diagIdToHierPath.set(rootId, resolveDiagnosticHierPath(c.root_hier_path));
      }
    }

    cachedClusterRev = targetRevision ?? lastRevision;
  };

  const emitRevisionChanged = async (affectedUris: string[] = [], counts?: FindingCounts): Promise<void> => {
    const current = handle;
    if (disposed || !current) return;
    const snapshotId = lastSnapshotId;
    clearAnalysisCaches();
    try {
      const audit = counts?.active_findings !== undefined && counts.waived_findings !== undefined
        ? counts : await current.request<Record<string, never>, FindingCounts>('vericore/waiver/audit', {});
      if (disposed || handle !== current || lastSnapshotId !== snapshotId) return;
      lastRevision += 1;
      ctx[Context.root].emit('analysis/revisionChanged', {
        providerId: PROVIDER_ID,
        revision: lastRevision,
        snapshotId,
        activeFindings: audit.active_findings ?? 0,
        waivedFindings: audit.waived_findings ?? 0,
        affectedUris,
      });
    } catch {
      // Non-fatal if audit unavailable while degraded.
    }
  };

  const configureWorkspace = async (d: DaemonHandle, snapshot: TargetSnapshot): Promise<FindingCounts | undefined> => {
    try {
      configuredSnapshotId = failedSnapshotId = configureError = undefined;
      policy = undefined;
      const configureParams = {
        ...buildConfigureParams(snapshot),
        ...(extensions.has(POLICY) ? { policy_path: snapshot.policyPaths[0] ?? null } : {}),
        jobs: runtime(snapshot.rootDir).jobs,
      };
      setProgress(snapshot, 'Configuring workspace…', true);
      await d.request('vericore/workspace/configure', configureParams, { timeoutMs: 0 });
      await readPolicy(d);
      try {
        return await runFull(d, snapshot, BUILD);
      } catch (buildErr) {
        const fallbackCache = isReadOnlyCacheError(buildErr)
          ? computeFallbackCacheDir(snapshot.rootDir, d.socketPath)
          : undefined;
        if (!fallbackCache || disposed) {
          throw buildErr;
        }
        await d.request('vericore/workspace/configure', {
          ...configureParams,
          cache_dir: fallbackCache,
        }, { timeoutMs: 0 });
        return await runFull(d, snapshot, BUILD);
      }
    } catch (error) {
      if (d === ownedHandle && !disposed) {
        failedSnapshotId = snapshot.snapshotId;
        configureError = error instanceof Error ? error.message : String(error);
        setProgress(snapshot, configureError);
      }
      return undefined;
    }
  };

  const syncWorkspaceSnapshot = (snapshot: TargetSnapshot): Promise<void> => {
    lastSnapshotId = snapshot.snapshotId;
    if (progress?.snapshotId !== lastSnapshotId) progress = undefined;
    policyPage?.close();
    clearAnalysisCaches();
    const revision = transportRevision;
    snapshotSync = snapshotSync.then(async () => {
      if (disposed || revision !== transportRevision || lastSnapshotId !== snapshot.snapshotId) return;
      const d = await ensureDaemon();
      if (!d || disposed || handle !== d || lastSnapshotId !== snapshot.snapshotId || configuredSnapshotId === snapshot.snapshotId) return;
      if (failedSnapshotId === snapshot.snapshotId) return; // Retry on an explicit run, not during startup.
      const configured = await configureWorkspace(d, snapshot);
      if (!configured || disposed || handle !== d || lastSnapshotId !== snapshot.snapshotId) return;
      configuredSnapshotId = snapshot.snapshotId;
      await emitRevisionChanged(snapshot.sourceFiles.map((file) => `file://${file}`), configured);
    });
    return snapshotSync;
  };

  ctx.effect(() => ctx.transport.onNotification('host/transport.closed', () => {
    transportRevision += 1;
    resetDaemonSession();
    startPromise = undefined;
    ownedHandle = undefined;
    deadGeneration = 0;
    lastResolvedTool = undefined;
    snapshotSync = Promise.resolve();
  }));
  ctx.effect(() => ctx.transport.onNotification('host/transport.connected', () => {
    if (launchRequested) void ensureDaemon();
  }));
  ctx.effect(() => ctx.transport.onNotification<{
    daemon_id: string;
    generation: number;
    host_session?: string;
    status: 'stopped' | 'running' | 'degraded';
  }>('host/daemon.statusChanged', (event) => {
    if (disposed || event.daemon_id !== daemonId || !Number.isSafeInteger(event.generation)) return;
    const knownHost = ownedHandle?.hostSession;
    if (knownHost !== undefined && event.host_session !== knownHost) return;
    if (event.status === 'running') {
      if (event.generation <= deadGeneration) return;
      if (handle && handle.generation !== event.generation) resetDaemonSession();
      if (launchRequested) {
        const revision = transportRevision;
        void Promise.resolve(startPromise).then(() => {
          if (revision === transportRevision) return ensureDaemon();
          return undefined;
        });
      }
    } else {
      deadGeneration = Math.max(deadGeneration, event.generation);
      if (handle?.generation === undefined || handle.generation <= deadGeneration) resetDaemonSession();
    }
  }));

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
    if (handle && !progress?.running && extensions.has('vericore/workspace/toolchainStatus')) {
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

  // 2. Multi-LSP server registration (`systemverilog`, `verilog`, and `vhdl`).
  ctx.lsp.registerLanguageServer({
    id: 'vericore-sv',
    languageIds: ['systemverilog', 'verilog', 'vhdl'],
    priority: 100,
    largeFileDebounceMs: config.largeFileDebounceMs ?? 50,
    triggerCharacters: ['.', ':'],
    request: async <TParams, TResult>(method: string, params: TParams): Promise<TResult> => {
      const d = await ensureDaemon();
      if (progress?.running || !d || (method === 'textDocument/documentHighlight' && !documentHighlights)) {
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
  const indexedDaemon = async (): Promise<DaemonHandle | undefined> => {
    const d = await ensureDaemon();
    await snapshotSync;
    if (!d || d !== handle || disposed) return undefined;
    const snapshot = ctx.workspace.getActiveSnapshot();
    if (snapshot && snapshot.snapshotId !== configuredSnapshotId) {
      throw new Error(configureError || 'Workspace index unavailable for this target. Check the top module and filelists.');
    }
    return d;
  };
  const readSource = async (file: string) => ctx.get('editor')?.getDocumentText(file) ??
    (await ctx.transport.request<{ path: string }, { text: string }>('host/fs.readText', { path: file })).text;
  ctx.hierarchy.registerProvider({
    id: PROVIDER_ID,
    priority: 100,
    getTree: async (rootFilter?: string) => {
      const d = await indexedDaemon();
      return d ? readModuleTree(d, getSpanPathCtx(), rootFilter?.trim()) : [];
    },
    traceSignal: async (query) => {
      const d = await indexedDaemon();
      if (!d || !extensions.has('vericore/hierarchy/resolveSymbol')) return undefined;
      const snapshot = ctx.workspace.getActiveSnapshot();
      const trace = await traceDependencies(d, query, getSpanPathCtx(), snapshot?.topModule?.trim(), lastRevision,
        readSource);
      if (d !== handle || ctx.workspace.getActiveSnapshot()?.snapshotId !== snapshot?.snapshotId) {
        throw new Error('Target changed during signal tracing. Retry in the current target.');
      }
      return trace;
    },
    resolveSymbol: async (query) => {
      const d = await indexedDaemon();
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

  const policyPath = (snapshot: TargetSnapshot) => snapshot.policyPaths[0] ?? snapshot.rootDir.replace(/\/+$/, '') + '/.vericore.toml';
  const activePolicy = async () => {
    const snapshot = ctx.workspace.getActiveSnapshot();
    if (!snapshot) throw new Error('Open a project to configure analysis.');
    const d = await indexedDaemon();
    if (!d || !extensions.has(POLICY) || !extensions.has(RELOAD)) {
      throw new Error('Analysis settings require an engine with getPolicy and reloadConstraints.');
    }
    const check = () => {
      if (disposed || handle !== d || ctx.workspace.getActiveSnapshot()?.snapshotId !== snapshot.snapshotId) {
        throw new Error('Workspace or analysis daemon changed. Reopen settings.');
      }
    };
    check();
    return { snapshot, d, check };
  };

  const applySettings = (session: Awaited<ReturnType<typeof activePolicy>>, save?: {
    text?: string; original?: string; prefs: Runtime; onWritten(text: string): void;
  }) => {
    const { d, snapshot, check } = session;
    const run = snapshotSync.then(async () => {
      check();
      const path = policyPath(snapshot);
      const editor = ctx.get('editor');
      const previous = runtime(snapshot.rootDir);
      if (save?.text !== undefined) {
        const text = save.text;
        const write = async () => {
          check();
          if (save.original === undefined) {
            await ctx.transport.request('host/fs.createFile', { path, content: text });
          } else {
            await ctx.transport.request('host/fs.writeText', { path, text, expected_text: save.original });
          }
          save.onWritten(text);
          return { value: undefined, modifiedPaths: [path] };
        };
        if (editor?.withExternalWrites) await editor.withExternalWrites([path], write);
        else await write();
      }
      try {
        check();
        let counts: FindingCounts | undefined;
        if (save && previous.jobs !== save.prefs.jobs) {
          await d.request('vericore/workspace/configure', { jobs: save.prefs.jobs }, { timeoutMs: 0 });
          counts = await runFull(d, snapshot, BUILD);
        } else if (!save || save.text !== undefined) {
          counts = await runFull(d, snapshot, RELOAD, { policy_path: snapshot.policyPaths[0] ?? null,
            waiver_path: snapshot.waiverPaths[0], sgdc_files: snapshot.constraintPaths });
        }
        check();
        await readPolicy(d);
        check();
        if (save) runtime(snapshot.rootDir, save.prefs);
        if (counts) await emitRevisionChanged(snapshot.sourceFiles.map(file => 'file://' + file), counts);
      } catch (error) {
        if (save?.text === undefined) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error('File saved, but analysis could not apply settings. ' + detail);
      }
    });
    snapshotSync = run.catch(() => {});
    return run;
  };

  const mountSettings = async (host: HTMLElement, page: SettingsPageContext) => {
    const session = await activePolicy();
    const { snapshot, d, check } = session;
    const path = policyPath(snapshot);
    const original = await ctx.transport.request<Record<string, unknown>, { text: string; path: string } | null>(
      'host/fs.readText', { path, optional: true });
    const model = await readPolicy(d);
    check();
    if (!model?.policy || !Array.isArray(model.rules)) throw new Error('Missing engine rule catalog');
    if (page.signal.aborted) return;
    const options = {
      path, model, original: original?.text, runtime: runtime(snapshot.rootDir),
      reload: () => applySettings(session),
      save: (text: string | undefined, prefs: Runtime) => applySettings(session, {
        text, original: options.original, prefs, onWritten: value => { options.original = value; },
      }),
    };
    mountPolicySettings(host, page, options);
    policyPage = page;
    return () => { if (policyPage === page) policyPage = undefined; };
  };

  const settings = ctx.get('settings');
  settings?.registerPage({
    id: PROVIDER_ID,
    title: 'CI-VeriCore · Analysis',
    mount: mountSettings,
  });
  const openSettings = async () => settings?.open(PROVIDER_ID);

  // 4. DiagnosticProvider.
  ctx.diagnostics.registerProvider({
    id: PROVIDER_ID,
    displayName: 'CI-VeriCore RTL Lint',
    getProgress: () => progress,
    openSettings: settings ? openSettings : undefined,
    runAnalysis(snapshot) {
      const session = transportRevision;
      const checkTarget = () => {
        if (disposed || session !== transportRevision ||
            ctx.workspace.getActiveSnapshot()?.snapshotId !== snapshot.snapshotId) {
          throw new Error('Analysis target or daemon session changed');
        }
      };
      // Serialize explicit builds with target configuration on the same daemon.
      const run = snapshotSync.then(async () => {
        checkTarget();
        const d = await ensureDaemon();
        checkTarget();
        if (!d) throw new Error('CI-VeriCore daemon unavailable. Check the workspace toolchain.');
        let counts: FindingCounts | undefined;
        if (configuredSnapshotId !== snapshot.snapshotId) {
          counts = await configureWorkspace(d, snapshot);
          if (!counts) throw new Error(configureError || 'Failed to build target');
          checkTarget();
          if (handle !== d) throw new Error('Analysis daemon restarted');
          configuredSnapshotId = snapshot.snapshotId;
        } else if (policy?.policy?.profile !== 'LINT_FUNCTIONAL_RTL') {
          counts = await runFull(d, snapshot, extensions.has(LINT) ? LINT : BUILD);
        }
        if (policy?.policy?.profile === 'LINT_FUNCTIONAL_RTL') {
          checkTarget();
          setProgress(snapshot);
          if (!commandSvc) throw new Error('Formal analysis requires the command service');
          const result = await commandSvc.executeCommand('vericore.runFormal') as VeriCoreRunFormalResult;
          checkTarget();
          if (handle !== d) throw new Error('Analysis daemon restarted');
          const report = result.report;
          if (!result.ok || result.state !== 'completed' || !report) {
            throw new Error(result.reason || report?.notes?.[0] || 'Formal analysis ' + result.state);
          }
          const verdicts = new Map<string, number>();
          for (const item of report.results ?? []) {
            const key = item.verdict ?? 'unknown';
            verdicts.set(key, (verdicts.get(key) ?? 0) + 1);
          }
          const summary = Array.from(verdicts, ([key, count]) => count + ' ' + key).join(', ');
          setProgress(snapshot, ['Formal', report.module_name, report.status, summary, report.notes?.[0]].filter(Boolean).join(' · '));
        }
        checkTarget();
        if (handle !== d) throw new Error('Analysis daemon restarted');
        lastSnapshotId = snapshot.snapshotId;
        await emitRevisionChanged(snapshot.sourceFiles.map(file => `file://${file}`), counts);
      });
      snapshotSync = run.catch(() => {});
      return run;
    },
    getDiagnostics: async (query: DiagnosticPageQuery) => {
      const d = await indexedDaemon();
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
      if (
        extensions.has('vericore/analysis/getRootCauseClusters') &&
        cachedClusterRev !== lastRevision
      ) {
        await ensureClusterIndex(d, lastRevision).catch(() => {});
      }

      const keyUsage = new Map<string, number>();
      const items: EvaluatedDiagnostic[] = (res.items ?? []).map((raw, idx) => {
        const key = diagnosticIdentityKey(raw.finding);
        const occ = keyUsage.get(key) ?? 0;
        keyUsage.set(key, occ + 1);
        const cached = cachedKeyToMeta.get(key)?.[occ];
        const mapped = mapEvaluatedFinding(raw, query.offset + idx, {
          clusterId: cached?.clusterId,
          id: cached?.diagId,
          pathCtx: getSpanPathCtx(),
        });
        const coneHier = resolveDiagnosticHierPath(raw.finding.hier_path, raw.finding.signal);
        if (coneHier) {
          diagIdToHierPath.set(mapped.id, coneHier);
        }
        return mapped;
      });
      return {
        total: res.total ?? items.length,
        revision: lastRevision,
        items,
      };
    },
    getRootCauseClusters: async () => {
      const d = await indexedDaemon();
      if (!d) return [];
      await ensureClusterIndex(d);
      return mapRootCauseClusters(cachedRawClusters, cachedIndexToDiagId);
    },
    exportSarif: async (outputPath?: string) => {
      const d = await indexedDaemon();
      if (!d) return undefined;
      return d.request('vericore/analysis/exportSarif', outputPath ? { output_path: outputPath } : {});
    },
  });

  // 5. WaiverProvider.
  ctx.waiver.registerProvider({
    id: PROVIDER_ID,
    formatLabel: '.vcw.toml',
    list: async () => {
      const d = await indexedDaemon();
      if (!d) return { waivers: [], usages: [] };
      return d.request('vericore/waiver/list', {});
    },
    add: async (entry: WaiverEntry) => {
      const d = await indexedDaemon();
      if (!d) return { ok: false, active_findings: 0, waived_findings: 0 };
      const res = await d.request<
        WaiverEntry,
        { ok: boolean; active_findings: number; waived_findings: number }
      >('vericore/waiver/add', entry);
      await emitRevisionChanged();
      return res;
    },
    remove: async (id: string) => {
      const d = await indexedDaemon();
      if (!d) return { removed: false, active_findings: 0 };
      const res = await d.request<{ id: string }, { removed: boolean; active_findings: number }>(
        'vericore/waiver/remove',
        { id },
      );
      await emitRevisionChanged();
      return res;
    },
    audit: async () => {
      const d = await indexedDaemon();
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
      const d = await indexedDaemon();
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
    getModuleBlockGraph: async (moduleName, instancePath, view) => {
      const d = await indexedDaemon();
      if (!d) {
        return { providerId: PROVIDER_ID, revision: lastRevision, nodes: [], edges: [] };
      }
      const snapshot = ctx.workspace.getActiveSnapshot();
      const graph = await moduleGraph(d, moduleName, snapshot?.topModule, lastRevision, getSpanPathCtx(),
        extensions, readSource, instancePath, view);
      if (d !== handle || ctx.workspace.getActiveSnapshot()?.snapshotId !== snapshot?.snapshotId) {
        throw new Error('Target changed while opening the module schematic.');
      }
      return graph;
    },
    getConeForDiagnostic: async (diagnosticId: string) => {
      const d = await indexedDaemon();
      if (!d) {
        return {
          providerId: PROVIDER_ID,
          revision: lastRevision,
          diagnostic_id: diagnosticId,
          nodes: [],
          edges: [],
        };
      }
      let targetHier = diagIdToHierPath.get(diagnosticId);
      if (!targetHier && diagnosticId.startsWith(`${PROVIDER_ID}:`)) {
        // Hydrate diagnostic-id -> hier_path index across all pages if caller jumped directly by ID.
        const full = await fetchAllDiagnostics(d).catch(() => ({
          items: [] as RawVeriCoreEvaluatedFinding[],
        }));
        for (let i = 0; i < full.items.length; i += 1) {
          const raw = full.items[i];
          if (!raw) continue;
          const mapped = mapEvaluatedFinding(raw, i, { pathCtx: getSpanPathCtx() });
          const coneHier = resolveDiagnosticHierPath(raw.finding.hier_path, raw.finding.signal);
          if (coneHier) {
            diagIdToHierPath.set(mapped.id, coneHier);
          }
        }
        targetHier = diagIdToHierPath.get(diagnosticId);
      }
      const cone = await d.request<Record<string, unknown>, Record<string, unknown>>(
        'vericore/analysis/getConeOfInfluence',
        { hier_path: targetHier ?? diagnosticId, direction: 'both', max_depth: 4, max_nodes: 80 },
      );
      return mapConeSubgraph(cone as never, lastRevision, diagnosticId, getSpanPathCtx());
    },
    traceFanIn: async (anchor, opts) => {
      const d = await indexedDaemon();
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
      return mapConeSubgraph(cone as never, lastRevision, undefined, getSpanPathCtx());
    },
    traceFanOut: async (anchor, opts) => {
      const d = await indexedDaemon();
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
      return mapConeSubgraph(cone as never, lastRevision, undefined, getSpanPathCtx());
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
    languageIds: ['systemverilog', 'verilog', 'vhdl'],
    verifyPatch: async ({ uri, proposedText, targetRuleIds }) => {
      const d = await indexedDaemon();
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

  // 8. Optional Tier-3 Auto-Formal command (`vericore/analysis/runFormal` -> WCP counterexample jump).
  const commandSvc = ctx.get('command');
  if (commandSvc) {
    const add = (id: string, title: string, handler: () => Promise<unknown>) => {
      const unregister = commandSvc.registerCommand({ id, title, category: 'VeriCore', handler });
      ctx.effect(() => unregister);
    };
    add('vericore.settings', 'CI-VeriCore: Analysis Settings', openSettings);
    add('vericore.getPolicy', 'CI-VeriCore: Read Effective Rules', async () => readPolicy((await activePolicy()).d));
    add('vericore.reloadPolicy', 'CI-VeriCore: Reload Project Policy', async () => applySettings(await activePolicy()));
    const disposeFormalCmd = commandSvc.registerCommand({
      id: 'vericore.runFormal',
      title: 'Run CI-VeriCore Auto-Formal',
      category: 'VeriCore',
      handler: async (rawArg?: unknown): Promise<VeriCoreRunFormalResult> => {
        const opts: VeriCoreRunFormalOptions =
          typeof rawArg === 'string'
            ? { module: rawArg }
            : typeof rawArg === 'object' && rawArg !== null
              ? (rawArg as VeriCoreRunFormalOptions)
              : {};
        const d = await ensureDaemon();
        if (!d) {
          return {
            ok: false,
            state: 'unavailable',
            traceSpecs: [],
            waveformOpened: false,
            reason: 'vericore-cli daemon is not available',
          };
        }
        if (extensions.size > 0 && !extensions.has('vericore/analysis/runFormal')) {
          return {
            ok: false,
            state: 'unsupported',
            traceSpecs: [],
            waveformOpened: false,
            reason: 'vericore-cli daemon does not advertise vericore/analysis/runFormal',
          };
        }

        const moduleName =
          opts.module ??
          ctx.hierarchy.getActiveInstance()?.moduleName ??
          ctx.workspace.getActiveSnapshot()?.topModule;
        if (!moduleName) {
          return {
            ok: false,
            state: 'invalid_request',
            traceSpecs: [],
            waveformOpened: false,
            reason: 'No target module specified or active in workspace/hierarchy',
          };
        }

        const target = ctx.workspace.getActiveSnapshot();
        const prefs = runtime(target?.rootDir ?? '');
        const shouldWait = opts.wait !== false;
        const rpcParams: Record<string, unknown> = {
          module: moduleName, wait: false,
          max_depth: opts.maxDepth ?? prefs.maxDepth,
          timeout_sec: opts.timeoutSec ?? prefs.timeoutSec,
          max_mem_mb: opts.maxMemMb ?? prefs.maxMemMb,
        };
        if (opts.artifactDir) rpcParams.artifact_dir = opts.artifactDir;
        if (typeof opts.refuteCombLoops === 'boolean') {
          rpcParams.refute_comb_loops = opts.refuteCombLoops;
        }

        let snap = await d.request<Record<string, unknown>, RawFormalJobSnapshot>(
          'vericore/analysis/runFormal', rpcParams, { timeoutMs: 0 },
        );

        if (shouldWait && snap.job_id) {
          const pollMs = Math.max(10, opts.pollIntervalMs ?? prefs.pollMs);
          const start = Date.now();
          const id = snap.job_id;
          try {
            while (snap.state === 'queued' || snap.state === 'running') {
              if (target) setProgress(target, 'Formal · ' + moduleName + ' · ' + snap.state + ' · ' +
                Math.floor((Date.now() - start) / 1000) + ' s', true);
              await new Promise(resolve => setTimeout(resolve, pollMs));
              if (disposed || d !== handle || target?.snapshotId !== ctx.workspace.getActiveSnapshot()?.snapshotId) {
                throw new Error('Formal analysis session changed');
              }
              snap = await d.request('vericore/analysis/runFormal', { job_id: id });
              if (snap.job_id !== id) throw new Error('Unexpected formal job ID');
            }
          } finally {
            if (target && d === handle) setProgress(target);
          }
        }

        const traceSpecs = mapFormalReportToTraceSpecs(snap, getSpanPathCtx());
        let waveformOpened = false;
        const firstTrace = traceSpecs[0];
        if (opts.autoOpenWaveform !== false && firstTrace) {
          const waveformSvc = ctx.get('waveform');
          if (waveformSvc?.getProvider()) {
            await waveformSvc.openCounterexampleOrFailureTrace(firstTrace);
            waveformOpened = true;
          }
        }
        return {
          ok: snap.state !== 'failed',
          jobId: snap.job_id,
          moduleName: snap.module_name,
          state: snap.state,
          report: snap.report,
          traceSpecs,
          waveformOpened,
        };
      },
    });
    ctx.effect(() => disposeFormalCmd);
  }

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
