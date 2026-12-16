import { Context, Service } from 'cordis';
import { sourcePoint } from './activity.js';
import { FLAG_END_OF_STREAM } from '@vplatform/contracts';
import type {
  ActiveInstanceContext,
  AiHarnessService,
  CommandRegistration,
  CommandService,
  ConeSubgraph,
  ContextMenuItem,
  ContextMenuService,
  DaemonHandle,
  DaemonLaunchSpec,
  DaemonSupervisorService,
  DiagnosticPageQuery,
  DiagnosticProvider,
  DiagnosticService,
  Dispose,
  EvaluatedDiagnostic,
  HierarchyNodeSummary,
  HierarchyProvider,
  HierarchyService,
  HostTransport,
  LspRouterService,
  LspServerRegistration,
  ObjectAnchor,
  PatchSandboxVerifier,
  PatchVerificationBadge,
  ProjectSettings,
  ProjectFileEdit,
  LocalizationService,
  RootCauseCluster,
  SchematicChangeReason,
  SchematicDataProvider,
  SchematicEdge,
  SchematicGraphChangeMode,
  ModuleView,
  SchematicNode,
  SchematicService,
  SettingsPage,
  SettingsService,
  SignalTrace,
  SignalTraceQuery,
  SourceMapProvider,
  SourceMapService,
  SourceSpan1Based,
  TargetSnapshot,
  TaskCompletion,
  TaskService,
  TaskSpawnSpec,
  ToolchainStatusItem,
  TraceJumpSpec,
  UpstreamSourceMapping,
  WaiverProvider,
  WaiverService,
  WatchedAssetChange,
  WatchedAssetStatus,
  WaveformProvider,
  WaveformService,
  WorkspaceDirListing,
  WorkspaceFilelistMutationResult,
  WorkspaceFilelistScope,
  WorkspaceFilesListing,
  WorkspaceConfigWarning,
  WorkspaceHotReloadResult,
  WorkspaceOpenResult,
  WorkspaceService,
  WorkspaceTargetSummary,
} from '@vplatform/contracts';

/**
 * Registers a cleanup function onto the calling plugin's Cordis Fiber context (LIFO auto-disposal)
 * AND returns a manual `Dispose` function.
 */
function trackEffect(ctx: Context, cleanup: () => void): Dispose {
  let disposed = false;
  const runOnce = () => {
    if (disposed) return;
    disposed = true;
    cleanup();
  };
  const cancelEffect = ctx.effect(() => runOnce);
  return () => {
    runOnce();
    cancelEffect();
  };
}

export class LocalizationKernelService extends Service implements LocalizationService {
  private current = 'en';
  private readonly bundles = new Set<{ locale: string; messages: Readonly<Record<string, string>> }>();

  constructor(ctx: Context) { super(ctx, 'i18n'); }

  get locale() { return this.current; }

  setLocale(locale: string) {
    const next = Intl.getCanonicalLocales(locale)[0] ?? 'en';
    if (this.current === next) return;
    this.current = next;
    this.ctx[Context.root].emit('i18n/changed', next);
  }

  registerMessages(locale: string, messages: Readonly<Record<string, string>>) {
    const entry = { locale: Intl.getCanonicalLocales(locale)[0] ?? 'en', messages };
    this.bundles.add(entry);
    this.ctx[Context.root].emit('i18n/changed', this.current);
    return trackEffect(this.ctx, () => {
      this.bundles.delete(entry);
      this.ctx[Context.root].emit('i18n/changed', this.current);
    });
  }

  t(key: string, fallback: string, args: Readonly<Record<string, string | number>> = {}) {
    let text = fallback;
    for (const locale of new Set([this.current.split('-')[0], this.current])) {
      for (const entry of this.bundles) {
        if (entry.locale === locale && Object.hasOwn(entry.messages, key)) text = entry.messages[key]!;
      }
    }
    return text.replace(/\{(\w+)\}/g, (raw, name) => Object.hasOwn(args, name) ? String(args[name]) : raw);
  }
}

// ---------------- Contract 0: Transport & Daemon ----------------

export class TransportService extends Service implements HostTransport {
  readonly mode: HostTransport['mode'];
  private readonly inner: HostTransport;

  constructor(ctx: Context, inner: HostTransport) {
    super(ctx, 'transport');
    this.inner = inner;
    this.mode = inner.mode;
  }

  async request<TParams, TResult>(method: string, params: TParams): Promise<TResult> {
    try {
      const result = await this.inner.request<TParams, TResult>(method, params);
      if (method.startsWith('host/workspace.')) {
        const warnings = (result as { configWarnings?: WorkspaceConfigWarning[] })?.configWarnings;
        for (const w of warnings ?? []) {
          const pos = /line (\d+), column (\d+)/i.exec(w.message);
          this.ctx.get('activity')?.record({ source: 'Configuration', level: 'warn',
            message: w.code + ' · ' + w.message,
            span: w.file ? sourcePoint(w.file, Number(pos?.[1] ?? 1), Number(pos?.[2] ?? 1)) : undefined });
        }
      }
      return result;
    } catch (err) {
      // Never include RPC payloads, task arguments, environment or editor buffers.
      const meta = params as { daemon_id?: string; owner_plugin_id?: string; method?: string };
      const daemon = method.startsWith('host/daemon.') && meta?.daemon_id;
      const source = daemon || (method === 'host/task.spawn' && meta?.owner_plugin_id) || 'Host';
      const action = daemon && meta.method ? method + ' · ' + meta.method : method;
      this.ctx.get('activity')?.failure(source, action, err);
      throw err;
    }
  }

  notify<TParams>(method: string, params: TParams): void {
    this.inner.notify(method, params);
  }

  onNotification<TParams>(method: string, handler: (params: TParams) => void): Dispose {
    const off = this.inner.onNotification(method, handler);
    return trackEffect(this.ctx, off);
  }

  openBinaryStream(
    streamId: number,
    onChunk: (payload: Uint8Array, flags: number) => void,
  ): { write(data: Uint8Array, flags?: number): void; close(): void } {
    const handle = this.inner.openBinaryStream(streamId, onChunk);
    const untrack = trackEffect(this.ctx, () => handle.close());
    return {
      write: (data, flags) => handle.write(data, flags),
      close: () => untrack(),
    };
  }
}

export class DaemonClientService extends Service implements DaemonSupervisorService {
  private transportRevision = 0;
  private disposed = false;
  private readonly sessionListeners = new Set<Dispose>();

  constructor(ctx: Context) {
    super(ctx, 'daemon');
    const off = ctx.get('transport')?.onNotification('host/transport.closed', () => this.retire());
    ctx.effect(() => () => {
      this.disposed = true;
      off?.();
      this.retire();
    });
  }

  private retire(): void {
    this.transportRevision += 1;
    for (const remove of this.sessionListeners) remove();
  }

  private getTransport(): HostTransport {
    const transport = this.ctx.get('transport');
    if (!transport) {
      throw new Error('transport service unavailable');
    }
    return transport;
  }

  async ensureStarted(spec: DaemonLaunchSpec): Promise<DaemonHandle> {
    const transport = this.getTransport();
    const callerCtx = this.ctx;
    const revision = this.transportRevision;
    const isCurrent = () => !this.disposed && this.transportRevision === revision;
    const checkCurrent = () => {
      if (!isCurrent()) throw new Error('Daemon handle belongs to a previous host session');
    };
    checkCurrent();
    const started = await transport.request<
      Record<string, unknown>,
      { daemon_id: string; pid: number; socket_path?: string; generation?: number; host_session?: string }
    >('host/daemon.ensureStarted', {
      daemon_id: spec.daemonId,
      plugin_id: spec.pluginId,
      command: spec.command,
      args: spec.args,
      cwd: spec.cwd,
      env_mode: spec.envMode,
      extra_env: spec.extraEnv,
      transport: spec.transport,
      framing: spec.framing,
      restart_policy: spec.restartPolicy,
    });

    checkCurrent();
    const instance = {
      daemon_id: started.daemon_id,
      generation: started.generation,
      host_session: started.host_session,
    };
    return {
      daemonId: started.daemon_id,
      pid: started.pid,
      socketPath: started.socket_path,
      generation: instance.generation,
      hostSession: instance.host_session,
      request: async <TParams, TResult>(method: string, params: TParams, options?: { timeoutMs: number }): Promise<TResult> => {
        checkCurrent();
        if (options && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 0)) {
          throw new Error('timeoutMs must be a non-negative integer');
        }
        const result = await transport.request<unknown, TResult>('host/daemon.request', {
          ...instance, method, params, ...(options ? { timeout_ms: options.timeoutMs } : {}),
        });
        checkCurrent();
        return result;
      },
      notify: <TParams>(method: string, params: TParams) => {
        if (isCurrent()) transport.notify('host/daemon.notify', { ...instance, method, params });
      },
      onNotification: <TParams>(method: string, handler: (params: TParams) => void): Dispose => {
        if (!isCurrent()) return () => {};
        const off = transport.onNotification<{
          daemon_id: string;
          generation?: number;
          host_session?: string;
          method: string;
          params: TParams;
        }>('host/daemon.notification', (ev) => {
          if (isCurrent() && ev.daemon_id === instance.daemon_id && ev.generation === instance.generation &&
              ev.host_session === instance.host_session && ev.method === method) {
            handler(ev.params);
          }
        });
        const cleanup = trackEffect(callerCtx, () => {
          this.sessionListeners.delete(cleanup);
          off();
        });
        this.sessionListeners.add(cleanup);
        return cleanup;
      },
      stop: async () => {
        if (isCurrent()) await transport.request('host/daemon.stop', instance);
      },
    };
  }

  async getStatus(daemonId: string): Promise<'stopped' | 'starting' | 'running' | 'degraded'> {
    const res = await this.getTransport().request<
      { daemon_id: string },
      { status: 'stopped' | 'starting' | 'running' | 'degraded' }
    >('host/daemon.status', { daemon_id: daemonId });
    return res.status;
  }

  async stop(daemonId: string): Promise<void> {
    await this.getTransport().request('host/daemon.stop', { daemon_id: daemonId });
  }
}

// ---------------- Contract 1: Workspace ----------------

export class WorkspaceClientService extends Service implements WorkspaceService {
  private activeSnapshot: TargetSnapshot | undefined;
  private targets: WorkspaceTargetSummary[] = [];
  private readonly statusProviders = new Map<string, () => Promise<ToolchainStatusItem[]>>();
  private readonly reportedTools = new Map<string, string>();

  constructor(ctx: Context) {
    super(ctx, 'workspace');
    const transport = ctx.get('transport');
    if (transport) {
      const offSnap = transport.onNotification<TargetSnapshot>(
        'workspace/snapshotChanged',
        (snap) => {
          if (this.activeSnapshot?.snapshotId !== snap.snapshotId) {
            this.activeSnapshot = snap;
            this.ctx[Context.root].emit('workspace/snapshotChanged', snap);
          }
        },
      );
      const offAssets = transport.onNotification<{
        snapshotId: string;
        targetName: string;
        changedAssets: WatchedAssetChange[];
      }>('workspace/assetsReloaded', (ev) => {
        this.ctx[Context.root].emit('workspace/assetsReloaded', ev);
      });
      ctx.effect(() => () => {
        offSnap();
        offAssets();
      });
    }
  }

  private getTransport(): HostTransport | undefined {
    return this.ctx.get('transport');
  }

  getActiveSnapshot(): TargetSnapshot | undefined {
    return this.activeSnapshot;
  }

  setActiveSnapshot(snapshot: TargetSnapshot): void {
    this.activeSnapshot = snapshot;
    if (!this.targets.some((t) => t.name === snapshot.targetName)) {
      this.targets = [
        ...this.targets,
        { name: snapshot.targetName, kind: snapshot.kind, topModule: snapshot.topModule },
      ];
    }
    this.ctx[Context.root].emit('workspace/snapshotChanged', snapshot);
  }

  getTargets(): ReadonlyArray<WorkspaceTargetSummary> {
    return this.targets;
  }

  async openWorkspace(
    rootDir: string,
    options?: { targetName?: string; variables?: Record<string, string> },
  ): Promise<WorkspaceOpenResult> {
    const transport = this.getTransport();
    if (!transport) {
      throw new Error('HostTransport unavailable when opening workspace');
    }
    const res = await transport.request<Record<string, unknown>, WorkspaceOpenResult>(
      'host/workspace.open',
      {
        root_dir: rootDir,
        preview: true,
        target_name: options?.targetName,
        variables: options?.variables ?? {},
      },
    );
    this.targets = res.targets;
    this.applySnapshot(res.snapshot);
    return res;
  }

  private async writeProject<T extends WorkspaceOpenResult | WorkspaceFilelistMutationResult>(
    persist: boolean, write: () => Promise<T>,
  ): Promise<T> {
    const editor = this.ctx.get('editor');
    if (!persist || !editor?.withExternalWrites || !this.activeSnapshot) return write();
    const path = this.activeSnapshot.rootDir.replace(/\/+$/, '') + '/vplatform.toml';
    return editor.withExternalWrites([path], async () => {
      const value = await write();
      return { value, modifiedPaths: 'persisted' in value && !value.persisted ? [] : [path] };
    });
  }

  async saveProject(settings: ProjectSettings | ProjectFileEdit): Promise<WorkspaceOpenResult> {
    const transport = this.getTransport();
    if (!transport) throw new Error('HostTransport unavailable when saving project');
    const res = await this.writeProject(true, () => transport.request<ProjectSettings | ProjectFileEdit, WorkspaceOpenResult>(
      'host/workspace.saveProject', settings,
    ));
    this.targets = res.targets;
    this.applySnapshot(res.snapshot);
    return res;
  }

  async switchTarget(targetName: string): Promise<TargetSnapshot> {
    const transport = this.getTransport();
    if (transport) {
      try {
        const res = await transport.request<{ target_name: string }, WorkspaceOpenResult>(
          'host/workspace.switchTarget',
          { target_name: targetName },
        );
        this.targets = res.targets;
        this.applySnapshot(res.snapshot);
        return res.snapshot;
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    if (!this.activeSnapshot) {
      throw new Error(`No active workspace loaded when switching to target '${targetName}'`);
    }
    const updated: TargetSnapshot = { ...this.activeSnapshot, targetName };
    this.setActiveSnapshot(updated);
    return updated;
  }

  async reload(): Promise<TargetSnapshot> {
    const transport = this.getTransport();
    if (transport) {
      try {
        const res = await transport.request<Record<string, never>, WorkspaceOpenResult>(
          'host/workspace.reload',
          {},
        );
        this.targets = res.targets;
        this.applySnapshot(res.snapshot);
        return res.snapshot;
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    if (!this.activeSnapshot) {
      throw new Error('No active workspace loaded to reload');
    }
    this.ctx[Context.root].emit('workspace/snapshotChanged', this.activeSnapshot);
    return this.activeSnapshot;
  }

  async updateVariables(vars: Record<string, string>): Promise<TargetSnapshot> {
    const transport = this.getTransport();
    if (transport) {
      try {
        const res = await transport.request<
          { variables: Record<string, string> },
          WorkspaceOpenResult
        >('host/workspace.updateVariables', { variables: vars });
        this.targets = res.targets;
        this.applySnapshot(res.snapshot);
        return res.snapshot;
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    if (!this.activeSnapshot) {
      throw new Error('No active workspace loaded to update variables');
    }
    const updated: TargetSnapshot = {
      ...this.activeSnapshot,
      variables: { ...this.activeSnapshot.variables, ...vars },
    };
    this.setActiveSnapshot(updated);
    return updated;
  }

  async listFiles(maxDepth = 8): Promise<WorkspaceFilesListing> {
    const transport = this.getTransport();
    if (transport) {
      try {
        return await transport.request<{ max_depth: number; snapshot_id?: string }, WorkspaceFilesListing>(
          'host/workspace.listFiles',
          { max_depth: maxDepth, snapshot_id: maxDepth === 0 ? this.activeSnapshot?.snapshotId : undefined },
        );
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    if (!this.activeSnapshot) {
      return { rootDir: '', tree: [], externalFiles: [], filelistCount: 0 };
    }
    return {
      rootDir: this.activeSnapshot.rootDir,
      tree: [],
      externalFiles: [...this.activeSnapshot.externalFiles],
      filelistCount: this.activeSnapshot.sourceFiles.length,
    };
  }

  async listDir(dirPath?: string): Promise<WorkspaceDirListing> {
    const transport = this.getTransport();
    const targetDir = dirPath ?? this.activeSnapshot?.rootDir ?? '';
    if (transport) {
      try {
        return await transport.request<{ dir?: string; snapshot_id?: string }, WorkspaceDirListing>(
          'host/workspace.listDir',
          { dir: dirPath, snapshot_id: this.activeSnapshot?.snapshotId },
        );
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    return { dir: targetDir, entries: [] };
  }

  async importFilelists(
    paths: ReadonlyArray<string>,
    options?: { scope?: WorkspaceFilelistScope; persist?: boolean },
  ): Promise<WorkspaceFilelistMutationResult> {
    const transport = this.getTransport();
    if (transport) {
      try {
        const res = await this.writeProject(options?.persist ?? true, () => transport.request<
          { paths: ReadonlyArray<string>; scope?: WorkspaceFilelistScope; persist?: boolean },
          WorkspaceFilelistMutationResult
        >('host/workspace.importFilelists', {
          paths,
          scope: options?.scope ?? 'project',
          persist: options?.persist ?? true,
        }));
        if (res.targets) this.targets = res.targets;
        if (res.snapshot) this.applySnapshot(res.snapshot);
        return res;
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    if (!this.activeSnapshot) {
      throw new Error('No active workspace loaded to import filelists');
    }
    const merged = Array.from(new Set([...this.activeSnapshot.filelists, ...paths]));
    const added = paths.filter((p) => !this.activeSnapshot!.filelists.includes(p));
    const updated: TargetSnapshot = {
      ...this.activeSnapshot,
      snapshotId: `${this.activeSnapshot.snapshotId}-fl-${merged.length}`,
      filelists: merged,
    };
    this.setActiveSnapshot(updated);
    return { snapshot: updated, targets: [...this.targets], persisted: false, added };
  }

  async removeFilelist(
    filePath: string,
    options?: { scope?: WorkspaceFilelistScope; persist?: boolean },
  ): Promise<WorkspaceFilelistMutationResult> {
    const transport = this.getTransport();
    if (transport) {
      try {
        const res = await this.writeProject(options?.persist ?? true, () => transport.request<
          { path: string; scope?: WorkspaceFilelistScope; persist?: boolean },
          WorkspaceFilelistMutationResult
        >('host/workspace.removeFilelist', {
          path: filePath,
          scope: options?.scope ?? 'project',
          persist: options?.persist ?? true,
        }));
        if (res.targets) this.targets = res.targets;
        if (res.snapshot) this.applySnapshot(res.snapshot);
        return res;
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    if (!this.activeSnapshot) {
      throw new Error('No active workspace loaded to remove filelist');
    }
    const next = this.activeSnapshot.filelists.filter((p) => p !== filePath);
    const updated: TargetSnapshot = {
      ...this.activeSnapshot,
      snapshotId: `${this.activeSnapshot.snapshotId}-fl-${next.length}`,
      filelists: next,
    };
    this.setActiveSnapshot(updated);
    return { snapshot: updated, targets: [...this.targets], persisted: false };
  }

  async setFilelists(
    paths: ReadonlyArray<string>,
    options?: { scope?: WorkspaceFilelistScope; persist?: boolean },
  ): Promise<WorkspaceFilelistMutationResult> {
    const transport = this.getTransport();
    if (transport) {
      try {
        const res = await this.writeProject(options?.persist ?? true, () => transport.request<
          { paths: ReadonlyArray<string>; scope?: WorkspaceFilelistScope; persist?: boolean },
          WorkspaceFilelistMutationResult
        >('host/workspace.setFilelists', {
          paths,
          scope: options?.scope ?? 'project',
          persist: options?.persist ?? true,
        }));
        if (res.targets) this.targets = res.targets;
        if (res.snapshot) this.applySnapshot(res.snapshot);
        return res;
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    if (!this.activeSnapshot) {
      throw new Error('No active workspace loaded to set filelists');
    }
    const next = Array.from(new Set(paths));
    const updated: TargetSnapshot = {
      ...this.activeSnapshot,
      snapshotId: `${this.activeSnapshot.snapshotId}-fl-${next.length}`,
      filelists: next,
    };
    this.setActiveSnapshot(updated);
    return { snapshot: updated, targets: [...this.targets], persisted: false };
  }

  async checkHotReload(): Promise<WorkspaceHotReloadResult> {
    const transport = this.getTransport();
    if (transport) {
      try {
        const res = await transport.request<Record<string, never>, WorkspaceHotReloadResult>(
          'host/workspace.pollHotReload',
          {},
        );
        if (res.targets) {
          this.targets = res.targets;
        }
        if (res.reloaded && res.snapshot) {
          this.applySnapshot(res.snapshot);
        }
        return res;
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    return {
      reloaded: false,
      changedAssets: [],
      watchedAssets: [],
    };
  }

  async getWatchedAssets(): Promise<WatchedAssetStatus[]> {
    const transport = this.getTransport();
    if (transport) {
      try {
        const res = await transport.request<
          Record<string, never>,
          { watchedAssets?: WatchedAssetStatus[] }
        >('host/workspace.getWatchedAssets', {});
        return res.watchedAssets ?? [];
      } catch (err) {
        if (!this.isMockMissingHandler(transport, err)) throw err;
      }
    }
    if (!this.activeSnapshot) return [];
    const out: WatchedAssetStatus[] = [];
    for (const p of this.activeSnapshot.libdbPaths) {
      out.push({ path: p, kind: 'libdb', exists: true, sizeBytes: 0 });
    }
    for (const p of this.activeSnapshot.constraintPaths) {
      out.push({ path: p, kind: 'constraint', exists: true, sizeBytes: 0 });
    }
    return out;
  }

  private applySnapshot(snapshot: TargetSnapshot): void {
    const changed = this.activeSnapshot?.snapshotId !== snapshot.snapshotId;
    this.activeSnapshot = snapshot;
    if (changed) {
      this.ctx[Context.root].emit('workspace/snapshotChanged', snapshot);
    }
  }

  private isMockMissingHandler(transport: HostTransport, err: unknown): boolean {
    return (
      transport.mode === 'mock' &&
      err instanceof Error &&
      err.message.startsWith('No mock transport handler registered')
    );
  }

  registerToolchainStatusProvider(
    providerId: string,
    provider: () => Promise<ToolchainStatusItem[]>,
  ): Dispose {
    this.statusProviders.set(providerId, provider);
    return trackEffect(this.ctx, () => {
      if (this.statusProviders.get(providerId) === provider) {
        this.statusProviders.delete(providerId);
      }
    });
  }

  async getAllToolchainStatuses(): Promise<ToolchainStatusItem[]> {
    const results: ToolchainStatusItem[] = [];
    for (const [id, provider] of this.statusProviders) {
      try {
        results.push(...(await provider()));
      } catch (err) {
        this.ctx.get('activity')?.failure(id, 'Toolchain status failed', err);
      }
    }
    for (const item of results) {
      const key = item.providerId + '/' + item.tool;
      const message = item.tool + ' · ' + (item.available ? item.source : 'unavailable') +
        (item.note ? ' · ' + item.note : '');
      if (this.reportedTools.get(key) === message) continue;
      this.reportedTools.set(key, message);
      this.ctx.get('activity')?.record({ source: item.providerId, level: item.available ? 'debug' : 'info', message });
    }
    return results;
  }
}

// ---------------- Contract 2: Multi-LSP, SourceMap & Hierarchy ----------------

export class LspRouterKernelService extends Service implements LspRouterService {
  private readonly servers = new Map<string, LspServerRegistration>();
  private readonly notifListeners = new Map<
    string,
    Set<(ev: { serverId: string; languageIds: string[]; params: unknown }) => void>
  >();
  private readonly serverUnsubscribers = new Map<string, Map<string, Dispose>>();

  constructor(ctx: Context) {
    super(ctx, 'lsp');
  }

  private bindServerMethod(reg: LspServerRegistration, method: string): void {
    if (!reg.onNotification) return;
    let byMethod = this.serverUnsubscribers.get(reg.id);
    if (!byMethod) {
      byMethod = new Map();
      this.serverUnsubscribers.set(reg.id, byMethod);
    }
    if (byMethod.has(method)) return;
    const off = reg.onNotification<unknown>(method, (params) => {
      const set = this.notifListeners.get(method);
      if (!set) return;
      for (const fn of set) {
        fn({ serverId: reg.id, languageIds: reg.languageIds, params });
      }
    });
    byMethod.set(method, off);
  }

  registerLanguageServer(reg: LspServerRegistration): Dispose {
    this.servers.set(reg.id, reg);
    for (const method of this.notifListeners.keys()) {
      this.bindServerMethod(reg, method);
    }
    this.ctx[Context.root].emit('lsp/serverRegistered', {
      id: reg.id,
      languageIds: reg.languageIds,
    });
    return trackEffect(this.ctx, () => {
      if (this.servers.get(reg.id) === reg) {
        this.servers.delete(reg.id);
        const byMethod = this.serverUnsubscribers.get(reg.id);
        if (byMethod) {
          for (const off of byMethod.values()) {
            off();
          }
          this.serverUnsubscribers.delete(reg.id);
        }
        this.ctx[Context.root].emit('lsp/serverUnregistered', {
          id: reg.id,
          languageIds: reg.languageIds,
        });
      }
    });
  }

  getActiveServer(languageId: string): LspServerRegistration | undefined {
    let best: LspServerRegistration | undefined;
    for (const reg of this.servers.values()) {
      if (!reg.languageIds.includes(languageId)) continue;
      if (!best || (reg.priority ?? 0) > (best.priority ?? 0)) {
        best = reg;
      }
    }
    return best;
  }

  listServers(): ReadonlyArray<LspServerRegistration> {
    return Array.from(this.servers.values());
  }

  async request<TParams, TResult>(
    languageId: string,
    method: string,
    params: TParams,
  ): Promise<TResult | undefined> {
    const server = this.getActiveServer(languageId);
    if (!server) return undefined;
    try {
      return await server.request<TParams, TResult>(method, params);
    } catch (err) {
      this.ctx.get('activity')?.failure(server.id, method, err);
      throw err;
    }
  }

  notify<TParams>(languageId: string, method: string, params: TParams): void {
    const server = this.getActiveServer(languageId);
    if (!server) return;
    server.notify(method, params);
  }

  onNotification<TParams>(
    method: string,
    handler: (ev: { serverId: string; languageIds: string[]; params: TParams }) => void,
  ): Dispose {
    let set = this.notifListeners.get(method);
    if (!set) {
      set = new Set();
      this.notifListeners.set(method, set);
    }
    const wrapped = handler as (ev: {
      serverId: string;
      languageIds: string[];
      params: unknown;
    }) => void;
    set.add(wrapped);
    for (const reg of this.servers.values()) {
      this.bindServerMethod(reg, method);
    }
    return trackEffect(this.ctx, () => {
      set?.delete(wrapped);
      if (set && set.size === 0) {
        this.notifListeners.delete(method);
        for (const byMethod of this.serverUnsubscribers.values()) {
          const off = byMethod.get(method);
          if (off) {
            off();
            byMethod.delete(method);
          }
        }
      }
    });
  }
}

export class SourceMapKernelService extends Service implements SourceMapService {
  private readonly providers = new Map<string, SourceMapProvider>();

  constructor(ctx: Context) {
    super(ctx, 'sourcemap');
  }

  registerProvider(provider: SourceMapProvider): Dispose {
    this.providers.set(provider.id, provider);
    return trackEffect(this.ctx, () => {
      if (this.providers.get(provider.id) === provider) {
        this.providers.delete(provider.id);
      }
    });
  }

  async resolveUpstream(generated: SourceSpan1Based): Promise<UpstreamSourceMapping | undefined> {
    for (const p of this.providers.values()) {
      if (!p.supportsGeneratedFile(generated.file)) continue;
      const mapped = await p.mapToUpstream(generated);
      if (mapped) return mapped;
    }
    return undefined;
  }

  async resolveGenerated(upstream: SourceSpan1Based): Promise<UpstreamSourceMapping[]> {
    const out: UpstreamSourceMapping[] = [];
    for (const p of this.providers.values()) {
      if (p.mapToGenerated) {
        out.push(...(await p.mapToGenerated(upstream)));
      }
    }
    return out;
  }
}

export class HierarchyKernelService extends Service implements HierarchyService {
  private readonly providers = new Map<string, HierarchyProvider>();
  private activeInstance: ActiveInstanceContext | undefined;

  constructor(ctx: Context) {
    super(ctx, 'hierarchy');
  }

  registerProvider(provider: HierarchyProvider): Dispose {
    this.providers.set(provider.id, provider);
    return trackEffect(this.ctx, () => {
      if (this.providers.get(provider.id) === provider) {
        this.providers.delete(provider.id);
      }
    });
  }

  async getTree(rootFilter?: string): Promise<HierarchyNodeSummary[]> {
    const sorted = Array.from(this.providers.values()).sort(
      (a, b) => (b.priority ?? 0) - (a.priority ?? 0),
    );
    const primary = sorted[0];
    if (!primary) return [];
    try {
      return await primary.getTree(rootFilter);
    } catch (err) {
      this.ctx.get('activity')?.failure(primary.id, 'Hierarchy failed', err);
      throw err;
    }
  }

  async traceSignal(query: SignalTraceQuery): Promise<SignalTrace | undefined> {
    const providers = [...this.providers.values()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    for (const provider of providers) {
      const result = await provider.traceSignal?.(query);
      if (result) return result;
    }
    return undefined;
  }

  getActiveInstance(): ActiveInstanceContext | undefined {
    return this.activeInstance;
  }

  setActiveInstance(instanceCtx: ActiveInstanceContext): void {
    this.activeInstance = instanceCtx;
    this.ctx[Context.root].emit('hierarchy/activeInstanceChanged', instanceCtx);
  }
}

// ---------------- Contract 3: Diagnostics & Waiver ----------------

export class DiagnosticKernelService extends Service implements DiagnosticService {
  private readonly providers = new Map<string, DiagnosticProvider>();

  constructor(ctx: Context) {
    super(ctx, 'diagnostics');
  }

  registerProvider(provider: DiagnosticProvider): Dispose {
    this.providers.set(provider.id, provider);
    this.ctx[Context.root].emit('analysis/providersChanged');
    return trackEffect(this.ctx, () => {
      if (this.providers.get(provider.id) === provider) {
        this.providers.delete(provider.id);
        this.ctx[Context.root].emit('analysis/providersChanged');
      }
    });
  }

  listProviders(): ReadonlyArray<DiagnosticProvider> {
    return Array.from(this.providers.values());
  }

  async queryDiagnostics(
    query: DiagnosticPageQuery,
  ): Promise<{ total: number; items: EvaluatedDiagnostic[] }> {
    const selected = Array.from(this.providers.values()).filter(
      (p) => !query.providerIds || query.providerIds.includes(p.id),
    );
    const clampedOffset = Math.max(0, query.offset);
    const clampedLimit = Math.max(0, query.limit);
    const read = async (provider: DiagnosticProvider, offset: number, limit: number) => {
      try {
        return await provider.getDiagnostics({ ...query, offset, limit });
      } catch (err) {
        this.ctx.get('activity')?.failure(provider.id, 'Diagnostics failed', err);
        throw err;
      }
    };
    if (selected.length === 1) {
      const page = await read(selected[0]!, clampedOffset, clampedLimit);
      return {
        total: page.total,
        items: page.items.slice(0, clampedLimit),
      };
    }

    let total = 0;
    let remainingSkip = clampedOffset;
    let remainingTake = clampedLimit;
    const items: EvaluatedDiagnostic[] = [];
    for (const p of selected) {
      const page = await read(p, remainingSkip, remainingTake);
      total += page.total;
      if (remainingSkip >= page.total) {
        remainingSkip -= page.total;
      } else {
        remainingSkip = 0;
        if (remainingTake > 0) {
          const taken = page.items.slice(0, remainingTake);
          items.push(...taken);
          remainingTake -= taken.length;
        }
      }
    }
    return { total, items };
  }

  async getRootCauseClusters(): Promise<RootCauseCluster[]> {
    const out: RootCauseCluster[] = [];
    for (const p of this.providers.values()) {
      if (p.getRootCauseClusters) {
        try {
          out.push(...(await p.getRootCauseClusters()));
        } catch (err) {
          this.ctx.get('activity')?.failure(p.id, 'Root cause analysis failed', err);
          throw err;
        }
      }
    }
    return out;
  }
}

export class WaiverKernelService extends Service implements WaiverService {
  private readonly providers = new Map<string, WaiverProvider>();

  constructor(ctx: Context) {
    super(ctx, 'waiver');
  }

  registerProvider(provider: WaiverProvider): Dispose {
    this.providers.set(provider.id, provider);
    return trackEffect(this.ctx, () => {
      if (this.providers.get(provider.id) === provider) {
        this.providers.delete(provider.id);
      }
    });
  }

  getProvider(id?: string): WaiverProvider | undefined {
    if (id) return this.providers.get(id);
    return this.providers.values().next().value;
  }

  listProviders(): ReadonlyArray<WaiverProvider> {
    return Array.from(this.providers.values());
  }
}

// ---------------- Contract 4 & 5: Schematic & Waveform ----------------

function mergeConeSubgraphSnapshots(
  base: ConeSubgraph | undefined,
  incoming: ConeSubgraph,
): ConeSubgraph {
  if (!base) {
    return {
      ...incoming,
      nodes: [...incoming.nodes],
      edges: [...incoming.edges],
    };
  }
  const nodeById = new Map<string, SchematicNode>();
  for (const node of base.nodes) {
    nodeById.set(node.id, node);
  }
  for (const node of incoming.nodes) {
    const existing = nodeById.get(node.id);
    if (!existing) {
      nodeById.set(node.id, node);
    } else {
      // Preserve existing node anchor while enriching missing metadata (highlight/span/ports).
      nodeById.set(node.id, {
        ...existing,
        span: existing.span ?? node.span,
        clockDomain: existing.clockDomain ?? node.clockDomain,
        resetDomain: existing.resetDomain ?? node.resetDomain,
        ports: existing.ports && existing.ports.length > 0 ? existing.ports : node.ports,
        highlight:
          existing.highlight && existing.highlight !== 'none'
            ? existing.highlight
            : (node.highlight ?? existing.highlight),
      });
    }
  }

  const edgeById = new Map<string, SchematicEdge>();
  for (const edge of base.edges) {
    edgeById.set(edge.id, edge);
  }
  for (const edge of incoming.edges) {
    const existing = edgeById.get(edge.id);
    if (!existing) {
      edgeById.set(edge.id, edge);
    } else {
      edgeById.set(edge.id, {
        ...existing,
        is_loop_edge: existing.is_loop_edge || edge.is_loop_edge,
        liveValue: existing.liveValue ?? edge.liveValue,
      });
    }
  }

  return {
    providerId: incoming.providerId || base.providerId,
    moduleView: base.moduleView ?? incoming.moduleView,
    moduleName: base.moduleName ?? incoming.moduleName,
    instancePath: base.instancePath ?? incoming.instancePath,
    title: base.title ?? incoming.title,
    revision: Math.max(base.revision, incoming.revision),
    diagnostic_id: base.diagnostic_id ?? incoming.diagnostic_id,
    rule_id: base.rule_id ?? incoming.rule_id,
    nodes: Array.from(nodeById.values()),
    edges: Array.from(edgeById.values()),
  };
}

export class SchematicKernelService extends Service implements SchematicService {
  private readonly providers = new Map<string, SchematicDataProvider>();
  private activeGraph: ConeSubgraph | undefined;
  private lastAnnotations: { timePs: bigint; values: ReadonlyMap<string, string> } | undefined;
  private loadGen = 0;

  constructor(ctx: Context) {
    super(ctx, 'schematic');
  }

  registerDataProvider(provider: SchematicDataProvider): Dispose {
    this.providers.set(provider.id, provider);
    return trackEffect(this.ctx, () => {
      if (this.providers.get(provider.id) === provider) {
        this.providers.delete(provider.id);
      }
    });
  }

  listDataProviders(): ReadonlyArray<SchematicDataProvider> {
    return Array.from(this.providers.values());
  }

  renderSubgraph(
    graph: ConeSubgraph,
    opts?: { mode?: SchematicGraphChangeMode; reason?: SchematicChangeReason },
  ): void {
    const mode: SchematicGraphChangeMode = opts?.mode ?? 'replace';
    const reason: SchematicChangeReason = opts?.reason ?? 'direct';
    if (mode === 'replace') {
      this.loadGen += 1;
      this.activeGraph = {
        ...graph,
        nodes: [...graph.nodes],
        edges: [...graph.edges],
      };
    } else {
      this.activeGraph = mergeConeSubgraphSnapshots(this.activeGraph, graph);
    }
    this.ctx[Context.root].emit('schematic/graphChanged', {
      graph: this.activeGraph,
      mode,
      reason,
    });
  }

  private resolveProvider(
    providerId: string | undefined,
    predicate: (p: SchematicDataProvider) => boolean,
  ): SchematicDataProvider | undefined {
    if (providerId) {
      const exact = this.providers.get(providerId);
      return exact && predicate(exact) ? exact : undefined;
    }
    for (const p of this.providers.values()) {
      if (predicate(p)) return p;
    }
    return undefined;
  }

  async openConeForDiagnostic(
    providerId: string,
    diagnosticId: string,
  ): Promise<ConeSubgraph | undefined> {
    const p = this.resolveProvider(providerId || undefined, (prov) =>
      Boolean(prov.getConeForDiagnostic),
    );
    if (!p?.getConeForDiagnostic) return undefined;
    const gen = ++this.loadGen;
    const graph = await p.getConeForDiagnostic(diagnosticId);
    if (gen !== this.loadGen) return undefined;
    this.activeGraph = {
      ...graph,
      nodes: [...graph.nodes],
      edges: [...graph.edges],
    };
    this.ctx[Context.root].emit('schematic/graphChanged', {
      graph: this.activeGraph,
      mode: 'replace',
      reason: 'diagnostic-cone',
    });
    return this.activeGraph;
  }

  async openModuleBlock(moduleName: string, instancePath?: string, view?: ModuleView): Promise<ConeSubgraph | undefined> {
    const p = this.resolveProvider(undefined, (prov) => Boolean(prov.getModuleBlockGraph));
    if (!p?.getModuleBlockGraph) return undefined;
    const gen = ++this.loadGen;
    const graph = await p.getModuleBlockGraph(moduleName, instancePath, view);
    if (gen !== this.loadGen) return undefined;
    this.activeGraph = {
      ...graph,
      moduleName,
      instancePath: graph.instancePath ?? instancePath,
      nodes: [...graph.nodes],
      edges: [...graph.edges],
    };
    this.ctx[Context.root].emit('schematic/graphChanged', {
      graph: this.activeGraph,
      mode: 'replace',
      reason: view ? 'module-view' : 'module-block',
    });
    return this.activeGraph;
  }

  async traceFanIn(
    anchor: ObjectAnchor,
    opts?: { stopAt?: 'seq' | 'port' | 'module'; maxDepth?: number; providerId?: string },
  ): Promise<ConeSubgraph | undefined> {
    const p = this.resolveProvider(opts?.providerId ?? this.activeGraph?.providerId, (prov) =>
      Boolean(prov.traceFanIn),
    ) ?? this.resolveProvider(undefined, (prov) => Boolean(prov.traceFanIn));
    if (!p?.traceFanIn) return undefined;
    const baseGen = this.loadGen;
    const delta = await p.traceFanIn(anchor, {
      stopAt: opts?.stopAt ?? 'seq',
      maxDepth: opts?.maxDepth ?? 3,
    });
    if (baseGen !== this.loadGen) return undefined;
    this.activeGraph = mergeConeSubgraphSnapshots(this.activeGraph, delta);
    this.ctx[Context.root].emit('schematic/graphChanged', {
      graph: this.activeGraph,
      mode: 'merge',
      reason: 'fan-in',
    });
    return this.activeGraph;
  }

  async traceFanOut(
    anchor: ObjectAnchor,
    opts?: { stopAt?: 'seq' | 'port' | 'module'; maxDepth?: number; providerId?: string },
  ): Promise<ConeSubgraph | undefined> {
    const p = this.resolveProvider(opts?.providerId ?? this.activeGraph?.providerId, (prov) =>
      Boolean(prov.traceFanOut),
    ) ?? this.resolveProvider(undefined, (prov) => Boolean(prov.traceFanOut));
    if (!p?.traceFanOut) return undefined;
    const baseGen = this.loadGen;
    const delta = await p.traceFanOut(anchor, {
      stopAt: opts?.stopAt ?? 'seq',
      maxDepth: opts?.maxDepth ?? 3,
    });
    if (baseGen !== this.loadGen) return undefined;
    this.activeGraph = mergeConeSubgraphSnapshots(this.activeGraph, delta);
    this.ctx[Context.root].emit('schematic/graphChanged', {
      graph: this.activeGraph,
      mode: 'merge',
      reason: 'fan-out',
    });
    return this.activeGraph;
  }

  async tracePathBetween(
    src: ObjectAnchor,
    dst: ObjectAnchor,
    providerId?: string,
  ): Promise<ConeSubgraph | undefined> {
    const p = this.resolveProvider(providerId ?? this.activeGraph?.providerId, (prov) =>
      Boolean(prov.tracePathBetween),
    ) ?? this.resolveProvider(undefined, (prov) => Boolean(prov.tracePathBetween));
    if (!p?.tracePathBetween) return undefined;
    const gen = ++this.loadGen;
    const graph = await p.tracePathBetween(src, dst);
    if (gen !== this.loadGen) return undefined;
    this.activeGraph = {
      ...graph,
      nodes: [...graph.nodes],
      edges: [...graph.edges],
    };
    this.ctx[Context.root].emit('schematic/graphChanged', {
      graph: this.activeGraph,
      mode: 'replace',
      reason: 'path',
    });
    return this.activeGraph;
  }

  getActiveGraph(): ConeSubgraph | undefined {
    return this.activeGraph;
  }

  clear(): void {
    this.loadGen += 1;
    this.activeGraph = undefined;
    this.ctx[Context.root].emit('schematic/graphCleared');
  }

  annotateLiveValues(timePs: bigint, valuesByHierPath: ReadonlyMap<string, string>): void {
    const copy = new Map(valuesByHierPath);
    this.lastAnnotations = { timePs, values: copy };
    this.ctx[Context.root].emit('schematic/liveValuesUpdated', {
      timePs,
      values: copy,
    });
  }

  getLastAnnotations(): { timePs: bigint; values: ReadonlyMap<string, string> } | undefined {
    return this.lastAnnotations;
  }
}

export class WaveformKernelService extends Service implements WaveformService {
  private readonly providers = new Map<string, WaveformProvider>();

  constructor(ctx: Context) {
    super(ctx, 'waveform');
  }

  registerProvider(provider: WaveformProvider): Dispose {
    this.providers.set(provider.id, provider);
    return trackEffect(this.ctx, () => {
      if (this.providers.get(provider.id) === provider) {
        this.providers.delete(provider.id);
      }
    });
  }

  getProvider(): WaveformProvider | undefined {
    return this.providers.values().next().value;
  }

  async loadWaveform(
    path: string,
    scopeMap?: { rtlPrefix: string; wavePrefix: string },
  ): Promise<void> {
    const provider = this.getProvider();
    if (!provider) {
      throw new Error('No waveform provider registered to load waveform');
    }
    await provider.loadWaveform(path, scopeMap);
  }

  async addSignals(anchors: ObjectAnchor[]): Promise<void> {
    const provider = this.getProvider();
    if (!provider) {
      throw new Error('No waveform provider registered to add signals');
    }
    await provider.addSignals(anchors);
  }

  async setCursor(timePs: bigint): Promise<void> {
    const provider = this.getProvider();
    if (!provider) {
      throw new Error('No waveform provider registered to set cursor');
    }
    await provider.setCursor(timePs);
  }

  async queryValuesAtTime(hierPaths: string[], timePs: bigint): Promise<Record<string, string>> {
    const provider = this.getProvider();
    if (!provider) {
      return {};
    }
    return provider.queryValuesAtTime(hierPaths, timePs);
  }

  async openCounterexampleOrFailureTrace(spec: TraceJumpSpec): Promise<void> {
    const provider = this.getProvider();
    if (!provider) {
      throw new Error('No waveform provider registered to open trace');
    }
    await provider.openCounterexampleOrFailureTrace(spec);
  }
}

// ---------------- Contract 6 & 7: Tasks, AI Verifier & Commands ----------------

interface TaskFinishedNotification {
  readonly task_id: string;
  readonly stream_id: number;
  readonly state: TaskCompletion['state'];
  readonly exit_code: number | null;
  readonly duration_ms: number;
  readonly output_truncated: boolean;
}

type TaskOutputChannel = 'binary' | 'jsonrpc';

const taskOutputEncoder = new TextEncoder();
let nextTaskStreamId = 0x2000_0000;

export class TaskClientService extends Service implements TaskService {
  constructor(ctx: Context) {
    super(ctx, 'task');
  }

  private getTransport(): HostTransport {
    const transport = this.ctx.get('transport');
    if (!transport) {
      throw new Error('transport service unavailable');
    }
    return transport;
  }

  async spawnTask(
    spec: TaskSpawnSpec,
    onChunk?: (chunk: Uint8Array) => void,
  ): Promise<{ taskId: string; pid: number; streamId: number; done: Promise<TaskCompletion> }> {
    const transport = this.getTransport();
    const streamId = nextTaskStreamId++;
    let channel: TaskOutputChannel | undefined;
    let terminalEvent: TaskFinishedNotification | undefined;
    let binaryEnded = false;
    let settled = false;
    let interruption: Error | undefined;
    let stopStartup: ((error: Error) => void) | undefined;
    let resolveDone: ((value: TaskCompletion) => void) | undefined;
    let rejectDone: ((reason: unknown) => void) | undefined;
    let stopOwnerEffect: Dispose | undefined;
    let taskId: string | undefined;
    let cancelOnAcknowledgement = false;
    const earlyBinary: Uint8Array[] = [];
    const earlyText: string[] = [];
    const listeners: Dispose[] = [];
    const interrupted = new Promise<Error>((resolve) => { stopStartup = resolve; });
    const cleanup = () => {
      for (const off of listeners.splice(0)) off();
      stopOwnerEffect?.();
      earlyBinary.length = 0;
      earlyText.length = 0;
    };
    const cancelOwnedTask = (id: string) => {
      void transport.request('host/task.cancel', { task_id: id, stream_id: streamId }).catch((err: unknown) => {
        console.warn('Task cancellation after owner disposal failed', err);
      });
    };
    const abort = (error: Error, cancel = false) => {
      if (settled) return;
      settled = true;
      interruption = error;
      cancelOnAcknowledgement = cancel && !taskId;
      if (cancel && taskId) cancelOwnedTask(taskId);
      cleanup();
      if (rejectDone) rejectDone(error);
      else stopStartup?.(error);
    };
    const finish = () => {
      if (settled || !resolveDone || !terminalEvent || (channel === 'binary' && !binaryEnded)) return;
      settled = true;
      cleanup();
      const { state, exit_code, duration_ms } = terminalEvent;
      const failed = state === 'failed' || state === 'timed_out' || (state === 'exited' && Boolean(exit_code));
      this.ctx.get('activity')?.record({
        source: spec.ownerPluginId, level: failed ? 'error' : 'info',
        message: `${spec.label} · ${state} · exit ${exit_code ?? '—'} · ${duration_ms} ms`,
      });
      resolveDone({
        taskId: terminalEvent.task_id,
        state: terminalEvent.state,
        exitCode: terminalEvent.exit_code,
        durationMs: terminalEvent.duration_ms,
        outputTruncated: terminalEvent.output_truncated,
      });
    };
    const deliver = (chunk: Uint8Array) => {
      if (settled) return;
      try {
        onChunk?.(chunk);
      } catch (err) {
        abort(err instanceof Error ? err : new Error(String(err)));
      }
    };

    try {
      const stream = transport.openBinaryStream(streamId, (payload, flags) => {
        if (settled) return;
        if (payload.byteLength > 0 && onChunk) {
          if (!channel) earlyBinary.push(payload);
          else if (channel === 'binary') deliver(payload);
        }
        if (flags & FLAG_END_OF_STREAM) {
          binaryEnded = true;
          finish();
        }
      });
      listeners.push(() => stream.close());
      if (onChunk) {
        listeners.push(transport.onNotification<{ stream_id: number; text: string }>(
          'host/task.output', (ev) => {
            if (settled || ev.stream_id !== streamId || !ev.text) return;
            if (!channel) earlyText.push(ev.text);
            else if (channel === 'jsonrpc') deliver(taskOutputEncoder.encode(ev.text));
          },
        ));
      }
      listeners.push(transport.onNotification<TaskFinishedNotification>('host/task.finished', (ev) => {
        if (settled || ev.stream_id !== streamId) return;
        terminalEvent = ev;
        finish();
      }));
      listeners.push(transport.onNotification<{ reason: string }>('host/transport.closed', ({ reason }) => {
        abort(new Error(`Host disconnected while running task: ${reason}`));
      }));
      stopOwnerEffect = trackEffect(this.ctx, () => {
        abort(new Error(`Task owner was disposed while running '${spec.label}'`), true);
      });
      const starting = transport.request<
        Record<string, unknown>,
        { task_id: string; pid: number; stream_id: number; output_channel?: TaskOutputChannel }
      >('host/task.spawn', {
        task_id: spec.taskId,
        label: spec.label,
        owner_plugin_id: spec.ownerPluginId,
        command: spec.command,
        args: spec.args ?? [],
        cwd: spec.cwd,
        env_mode: spec.envMode ?? 'host-clean',
        extra_env: spec.extraEnv ?? {},
        kill_process_group: spec.killProcessGroup ?? true,
        timeout_sec: spec.timeoutSec,
        stream_id: streamId,
      }).then((response) => {
        if (response.stream_id !== streamId) throw new Error('Host returned an unexpected task stream ID');
        taskId = response.task_id;
        if (cancelOnAcknowledgement) cancelOwnedTask(taskId);
        return response;
      });
      const res = await Promise.race([starting, interrupted]);
      if (res instanceof Error) throw res;
      if (interruption) throw interruption;

      channel = res.output_channel ?? (transport.mode === 'mock' ? 'jsonrpc' : 'binary');
      const done = new Promise<TaskCompletion>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
      });
      // The caller can observe completion after an intervening shutdown.
      void done.catch(() => undefined);
      const buffered = channel === 'binary' ? earlyBinary : earlyText.map((text) => taskOutputEncoder.encode(text));
      for (const chunk of buffered) deliver(chunk);
      earlyBinary.length = 0;
      earlyText.length = 0;
      finish();
      return { taskId: res.task_id, pid: res.pid, streamId, done };
    } catch (err) {
      settled = true;
      cleanup();
      throw err;
    }
  }

  async cancelTask(taskId: string): Promise<boolean> {
    const res = await this.getTransport().request<{ task_id: string }, { cancelled: boolean }>(
      'host/task.cancel',
      { task_id: taskId },
    );
    return res.cancelled;
  }

  async listActiveTasks(): Promise<Array<{ taskId: string; label: string; ownerPluginId: string }>> {
    const res = await this.getTransport().request<
      Record<string, never>,
      { tasks: Array<{ task_id: string; label: string; owner_plugin_id: string }> }
    >('host/task.list', {});
    return res.tasks.map((t) => ({
      taskId: t.task_id,
      label: t.label,
      ownerPluginId: t.owner_plugin_id,
    }));
  }
}

export class AiHarnessKernelService extends Service implements AiHarnessService {
  private readonly verifiers = new Map<string, PatchSandboxVerifier>();

  constructor(ctx: Context) {
    super(ctx, 'ai');
  }

  registerPatchSandboxVerifier(verifier: PatchSandboxVerifier): Dispose {
    this.verifiers.set(verifier.id, verifier);
    return trackEffect(this.ctx, () => {
      if (this.verifiers.get(verifier.id) === verifier) {
        this.verifiers.delete(verifier.id);
      }
    });
  }

  async verifyCandidatePatch(
    languageId: string,
    uri: string,
    proposedText: string,
    targetRuleIds?: string[],
  ): Promise<PatchVerificationBadge | undefined> {
    for (const v of this.verifiers.values()) {
      if (v.languageIds.includes(languageId)) {
        return v.verifyPatch({ uri, proposedText, targetRuleIds });
      }
    }
    return undefined;
  }
}

export class SettingsKernelService extends Service implements SettingsService {
  private readonly pages = new Map<string, SettingsPage>();

  constructor(ctx: Context) { super(ctx, 'settings'); }

  registerPage(page: SettingsPage): Dispose {
    const { id } = page;
    if (!id.trim() || !page.title.trim()) throw new Error('Settings pages require an ID and title');
    if (this.pages.has(id)) throw new Error(`Settings page already registered: ${id}`);
    this.pages.set(id, page);
    this.ctx[Context.root].emit('settings/pagesChanged');
    return trackEffect(this.ctx, () => {
      this.pages.delete(id);
      this.ctx[Context.root].emit('settings/pagesChanged');
    });
  }

  listPages(): readonly SettingsPage[] {
    return Array.from(this.pages.values());
  }

  open(id?: string, focus?: string): void {
    if (id !== undefined && !this.pages.has(id)) throw new Error(`Unknown settings page: ${id}`);
    this.ctx[Context.root].emit('settings/open', id, focus);
  }
}

export class CommandKernelService extends Service implements CommandService {
  private readonly commands = new Map<string, CommandRegistration>();

  constructor(ctx: Context) {
    super(ctx, 'command');
  }

  registerCommand(cmd: CommandRegistration): Dispose {
    this.commands.set(cmd.id, cmd);
    return trackEffect(this.ctx, () => {
      if (this.commands.get(cmd.id) === cmd) {
        this.commands.delete(cmd.id);
      }
    });
  }

  async executeCommand<T = unknown>(id: string, ...args: unknown[]): Promise<T> {
    try {
      await this.ctx.get('pluginLoader')?.activateForEvent(`onCommand:${id}`, {
        skipPending: this.commands.has(id),
      });
      const cmd = this.commands.get(id);
      if (!cmd) throw new Error(`Command not found: '${id}'`);
      if (!id.startsWith('workbench.')) {
        this.ctx.get('activity')?.record({ source: 'Command', level: 'debug', message: id });
      }
      return (await cmd.handler(...args)) as T;
    } catch (err) {
      this.ctx.get('activity')?.failure('Command', id, err);
      throw err;
    }
  }

  listCommands(): ReadonlyArray<Omit<CommandRegistration, 'handler'>> {
    return Array.from(this.commands.values()).map(({ handler: _h, ...meta }) => meta);
  }
}

/**
 * Shared Cordis `ContextMenuService` rendering viewport-clamped, keyboard-navigable
 * right-click menus (with section headers, disabled tooltips, danger items, and submenus)
 * plus a deterministic headless state model for Node.js tests.
 */
export class ContextMenuKernelService extends Service implements ContextMenuService {
  private openState = false;
  private lastItems: ReadonlyArray<ContextMenuItem> = [];
  private activeMenus: HTMLElement[] = [];
  private detachListeners: Dispose | undefined;

  constructor(ctx: Context) {
    super(ctx, 'contextMenu');
    ctx.effect(() => () => this.hide());
  }

  isOpen(): boolean {
    return this.openState;
  }

  getLastItems(): ReadonlyArray<ContextMenuItem> {
    return this.lastItems;
  }

  hide(): void {
    this.openState = false;
    this.detachListeners?.();
    this.detachListeners = undefined;
    for (const menu of this.activeMenus) {
      menu.remove();
    }
    this.activeMenus = [];
  }

  show(pos: { readonly x: number; readonly y: number }, items: ReadonlyArray<ContextMenuItem>): void {
    this.hide();
    if (!items || items.length === 0) return;

    this.openState = true;
    this.lastItems = items;

    if (typeof document === 'undefined' || !document.body) {
      return;
    }

    // Close any top-bar dropdown menus so only one floating menu exists at a time.
    document.querySelectorAll('.vp-dropdown-menu').forEach((el) => el.remove());
    document.querySelectorAll('.vp-menu-trigger.vp-active').forEach((el) => el.classList.remove('vp-active'));

    const rootMenu = this.buildMenuElement(items, 0);
    document.body.append(rootMenu);
    this.activeMenus.push(rootMenu);
    this.positionMenu(rootMenu, pos.x, pos.y);

    const hideIfOutside = (ev: Event) => {
      const target = ev.target as Node | null;
      if (target && this.activeMenus.some((m) => m.contains(target))) return;
      this.hide();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        this.hide();
        return;
      }
      const topMenu = this.activeMenus[this.activeMenus.length - 1];
      if (!topMenu) return;
      const focusable = Array.from(
        topMenu.querySelectorAll<HTMLButtonElement>('button.vp-menu-item:not(:disabled)'),
      );
      if (focusable.length === 0) return;
      const activeIdx = focusable.indexOf(document.activeElement as HTMLButtonElement);
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        focusable[(activeIdx + 1) % focusable.length]?.focus();
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        focusable[(activeIdx - 1 + focusable.length) % focusable.length]?.focus();
      } else if (ev.key === 'ArrowLeft' && this.activeMenus.length > 1) {
        ev.preventDefault();
        const popped = this.activeMenus.pop();
        popped?.remove();
      }
    };
    const onScroll = (ev: Event) => {
      // Editors scroll a hidden textarea to align the caret without moving the viewport.
      if (ev.target instanceof HTMLTextAreaElement && window.getComputedStyle(ev.target).overflow === 'hidden') {
        return;
      }
      hideIfOutside(ev);
    };
    const onWindowChange = () => this.hide();

    document.addEventListener('mousedown', hideIfOutside, true);
    // Virtualized views can consume the wheel without producing a DOM scroll event.
    document.addEventListener('wheel', hideIfOutside, { capture: true, passive: true });
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onWindowChange);
    window.addEventListener('blur', onWindowChange);
    document.addEventListener('scroll', onScroll, true);

    this.detachListeners = () => {
      document.removeEventListener('mousedown', hideIfOutside, true);
      document.removeEventListener('wheel', hideIfOutside, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onWindowChange);
      window.removeEventListener('blur', onWindowChange);
      document.removeEventListener('scroll', onScroll, true);
    };
  }

  private trimMenusToDepth(depth: number): void {
    while (this.activeMenus.length > depth + 1) {
      const popped = this.activeMenus.pop();
      popped?.remove();
    }
  }

  private positionMenu(menu: HTMLElement, x: number, y: number, anchorRect?: DOMRect): void {
    const pad = 6;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    menu.style.left = `${Math.max(pad, x)}px`;
    menu.style.top = `${Math.max(pad, y)}px`;
    const rect = menu.getBoundingClientRect();
    let finalX = x;
    let finalY = y;
    if (anchorRect) {
      finalX = anchorRect.right - 2;
      if (finalX + rect.width + pad > vw) {
        finalX = Math.max(pad, anchorRect.left - rect.width + 2);
      }
      finalY = anchorRect.top - 4;
    }
    if (finalX + rect.width + pad > vw) {
      finalX = Math.max(pad, vw - rect.width - pad);
    }
    if (finalY + rect.height + pad > vh) {
      finalY = Math.max(pad, vh - rect.height - pad);
    }
    menu.style.left = `${Math.round(finalX)}px`;
    menu.style.top = `${Math.round(finalY)}px`;
  }

  private buildMenuElement(items: ReadonlyArray<ContextMenuItem>, depth: number): HTMLElement {
    const menu = document.createElement('div');
    menu.className = 'vp-dropdown-menu vp-context-menu';
    menu.setAttribute('role', 'menu');
    menu.style.zIndex = String(2100 + depth);

    for (const item of items) {
      if (item.separator) {
        const sep = document.createElement('div');
        sep.className = 'vp-menu-sep';
        sep.setAttribute('role', 'separator');
        menu.append(sep);
        continue;
      }
      if (item.sectionHeader) {
        const hdr = document.createElement('div');
        hdr.className = 'vp-menu-section-header';
        hdr.textContent = item.sectionHeader;
        menu.append(hdr);
        continue;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `vp-menu-item${item.danger ? ' vp-menu-item-danger' : ''}`;
      btn.setAttribute('role', 'menuitem');
      btn.disabled = Boolean(item.disabled);
      if (item.tooltip) {
        btn.title = item.tooltip;
      }

      const left = document.createElement('span');
      left.className = 'vp-menu-item-left';
      const check = document.createElement('span');
      check.className = 'vp-menu-check';
      check.textContent = item.checked ? '✓' : '';
      const label = document.createElement('span');
      label.textContent = item.label ?? '';
      left.append(check, label);
      btn.append(left);

      const hasSubmenu = Array.isArray(item.submenu) && item.submenu.length > 0;
      if (hasSubmenu) {
        const arrow = document.createElement('span');
        arrow.className = 'vp-menu-submenu-arrow';
        arrow.textContent = '▸';
        btn.append(arrow);
      } else if (item.shortcut) {
        const sc = document.createElement('span');
        sc.className = 'vp-menu-shortcut';
        sc.textContent = item.shortcut;
        btn.append(sc);
      }

      if (hasSubmenu && !item.disabled) {
        const openSub = () => {
          this.trimMenusToDepth(depth);
          const subEl = this.buildMenuElement(item.submenu!, depth + 1);
          document.body.append(subEl);
          this.activeMenus.push(subEl);
          this.positionMenu(subEl, 0, 0, btn.getBoundingClientRect());
        };
        btn.addEventListener('mouseenter', openSub);
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openSub();
        });
      } else {
        btn.addEventListener('mouseenter', () => {
          this.trimMenusToDepth(depth);
        });
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (item.disabled) return;
          this.hide();
          void item.action?.();
        });
      }

      menu.append(btn);
    }

    return menu;
  }
}
