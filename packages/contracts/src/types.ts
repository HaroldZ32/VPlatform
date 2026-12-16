/**
 * 100% engine-neutral domain contracts (Contract 0 ~ Contract 7) and Plugin Manifest types.
 */

import type { LspRange0Based, SourceSpan1Based } from './coords.js';

export type Dispose = () => void;

export interface ActivityInput {
  readonly source: string;
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  readonly detail?: string;
  readonly span?: SourceSpan1Based;
}

export interface ActivityEntry extends ActivityInput {
  readonly id: number;
  readonly timestamp: number;
  readonly unread: boolean;
  readonly count: number;
}

export interface ActivityService {
  record(input: ActivityInput): void;
  failure(source: string, action: string, error: unknown, span?: SourceSpan1Based): void;
  list(): readonly ActivityEntry[];
  markRead(id?: number): void;
  clear(): void;
  flush(): void;
}

export type ExecEnvMode = 'platform-bundled' | 'host-clean';
export type DaemonTransportKind = 'unix-socket' | 'stdio';
export type DaemonFramingKind = 'jsonrpc-content-length' | 'ndjson' | 'raw-binary';

// ---------------- Contract 0: Transport & Generic Daemon Supervisor ----------------

export interface HostTransport {
  readonly mode: 'micro-client-stdio' | 'tauri-ipc' | 'remote-ssh-stdio' | 'mock';
  request<TParams, TResult>(method: string, params: TParams): Promise<TResult>;
  notify<TParams>(method: string, params: TParams): void;
  /** Reconnectable transports publish host/transport.closed before admitting a new host session. */
  onNotification<TParams>(method: string, handler: (params: TParams) => void): Dispose;
  openBinaryStream(
    streamId: number,
    onChunk: (payload: Uint8Array, flags: number) => void,
  ): { write(data: Uint8Array, flags?: number): void; close(): void };
}

export interface DaemonLaunchSpec {
  readonly daemonId: string;
  readonly pluginId?: string;
  readonly command?: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly envMode?: ExecEnvMode;
  readonly extraEnv?: Record<string, string>;
  readonly transport?: DaemonTransportKind;
  readonly framing?: DaemonFramingKind;
  readonly multiplexed?: boolean;
  readonly restartPolicy?: 'never' | 'on-crash';
}

export interface DaemonHandle {
  readonly daemonId: string;
  readonly pid: number;
  readonly socketPath?: string;
  readonly generation?: number;
  /** Identifies the host session that assigned this process generation. */
  readonly hostSession?: string;
  /** Optional per-request reply deadline. Zero waits until the reply or session shutdown. */
  request<TParams, TResult>(method: string, params: TParams, options?: { timeoutMs: number }): Promise<TResult>;
  notify<TParams>(method: string, params: TParams): void;
  onNotification<TParams>(method: string, handler: (params: TParams) => void): Dispose;
  stop(): Promise<void>;
}

export interface DaemonSupervisorService {
  ensureStarted(spec: DaemonLaunchSpec): Promise<DaemonHandle>;
  getStatus(daemonId: string): Promise<'stopped' | 'starting' | 'running' | 'degraded'>;
  stop(daemonId: string): Promise<void>;
}

// ---------------- Contract 1: Workspace & TargetSnapshot ----------------

export type TargetKind = 'lint' | 'sim' | 'formal' | 'synth' | 'custom';

export interface FilelistDiagnostic {
  readonly file: string;
  readonly line: number;
  readonly code:
    | 'var.undefined'
    | 'var.syntax'
    | 'path.missing'
    | 'include.cycle'
    | 'include.max_depth'
    | 'directive.unknown';
  readonly message: string;
  readonly missingVarName?: string;
}

export interface GeneratorSpec {
  readonly id: string;
  readonly kind: string;
  readonly workingDir: string;
  readonly offline: boolean;
  readonly emittedFilelist?: string;
  readonly emittedRtlDir?: string;
  readonly options?: Record<string, unknown>;
}

export interface SimVerificationSpec {
  readonly id: string;
  readonly framework: string;
  readonly simulator: string;
  readonly testEntries: string[];
  readonly waveFormat?: 'fst' | 'vcd' | 'fsdb';
  readonly envMode?: ExecEnvMode;
  readonly extraArgs?: string[];
  readonly options?: Record<string, unknown>;
}

export interface ProjectUi {
  readonly language?: string;
  readonly theme: string;
  readonly fontSize: number;
  readonly vncCrisp: boolean;
}

export interface ProjectFileEdit {
  readonly snapshotId: string;
  readonly sourcePath: string;
  readonly included: boolean;
}

export interface ProjectSettings {
  readonly snapshotId: string;
  readonly targetName: string;
  readonly kind: TargetKind;
  readonly makeDefault: boolean;
  readonly topModule: string;
  readonly projectFilelists: string[];
  readonly targetFilelists: string[];
  readonly libSearchPaths: string[];
  readonly libNames: string[];
}

export interface TargetSnapshot {
  readonly snapshotId: string;
  readonly targetName: string;
  readonly kind: TargetKind;
  readonly rootDir: string;
  readonly topModule?: string;
  readonly paramOverrides: Record<string, string>;
  /** All parsed filelists, including recursive -f and -F includes. */
  readonly filelists: string[];
  /** Root entry points discovered when neither scope specifies filelists. */
  readonly autoFilelists?: string[];
  readonly projectFilelists?: string[];
  readonly targetFilelists?: string[];
  /** Read-only defaults for migrating pre-existing preferences into the user's profile. */
  readonly projectUi?: Partial<ProjectUi>;
  readonly defaultTarget?: string;
  readonly targetTopModule?: string;
  readonly projectTopModule?: string;
  /** Ordered, unexpanded paths and names for the active target. */
  readonly libSearchPaths?: string[];
  readonly libNames?: string[];
  readonly resolvedLibDirs?: string[];
  readonly sourceFiles: string[];
  readonly externalFiles: string[];
  readonly includeDirs: string[];
  readonly libDirs?: readonly string[];
  readonly librarySourceFiles?: readonly string[];
  readonly defines: string[];
  readonly libdbPaths: string[];
  readonly constraintPaths: string[];
  readonly policyPaths: string[];
  readonly waiverPaths: string[];
  readonly variables: Record<string, string>;
  readonly missingVariables: string[];
  readonly diagnostics: FilelistDiagnostic[];
  readonly generators?: GeneratorSpec[];
  readonly verification?: SimVerificationSpec[];
}

export interface ToolchainStatusItem {
  readonly providerId: string;
  readonly tool: string;
  readonly available: boolean;
  readonly source:
    | 'explicit'
    | 'platform-bundled'
    | 'plugin-pack'
    | 'local-checkout'
    | 'host-path'
    | 'env'
    | 'missing';
  readonly resolvedPath?: string;
  readonly note: string;
}

export interface WorkspaceTargetSummary {
  readonly name: string;
  readonly kind: TargetKind;
  readonly topModule?: string;
}

export interface WorkspaceFileNode {
  readonly name: string;
  readonly path: string;
  readonly isDir: boolean;
  readonly inFilelist: boolean;
  readonly hasChildren?: boolean;
  readonly children?: WorkspaceFileNode[];
}

export interface WorkspaceDirListing {
  readonly dir: string;
  readonly entries: WorkspaceFileNode[];
}

export type WorkspaceFilelistScope = 'project' | 'target';

export interface WorkspaceFilelistMutationResult {
  readonly snapshot: TargetSnapshot;
  readonly targets: WorkspaceTargetSummary[];
  readonly persisted: boolean;
  readonly added?: string[];
  readonly note?: string;
}

export interface WorkspaceFilesListing {
  readonly rootDir: string;
  readonly tree: WorkspaceFileNode[];
  readonly externalFiles: string[];
  readonly filelistCount: number;
}

export interface WorkspaceConfigWarning {
  readonly code: string;
  readonly message: string;
  readonly file?: string;
}

export interface WorkspaceProvenanceEntry {
  readonly key: string;
  readonly source: 'default' | 'user' | 'project' | 'env';
  readonly overridden_by?: 'default' | 'user' | 'project' | 'env';
  readonly shadowed: ReadonlyArray<'default' | 'user' | 'project' | 'env'>;
  readonly value:
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'redacted'; readonly set: boolean }
    | { readonly kind: 'list'; readonly len: number }
    | { readonly kind: 'number'; readonly value: number }
    | { readonly kind: 'bool'; readonly value: boolean };
}

export interface WorkspaceOpenResult {
  readonly snapshot: TargetSnapshot;
  readonly targets: WorkspaceTargetSummary[];
  readonly rootSource: 'vplatform_toml' | 'git_dir' | 'filelist' | 'fallback';
  readonly configWarnings: WorkspaceConfigWarning[];
  readonly provenance: WorkspaceProvenanceEntry[];
}

export type WatchedAssetKind =
  | 'libdb'
  | 'library_dir'
  | 'library_source'
  | 'constraint'
  | 'policy'
  | 'waiver'
  | 'filelist'
  | 'config';

export type AssetChangeKind = 'added' | 'modified' | 'removed';

export interface WatchedAssetStatus {
  readonly path: string;
  readonly kind: WatchedAssetKind;
  readonly exists: boolean;
  readonly sizeBytes: number;
  readonly modifiedMs?: number;
}

export interface WatchedAssetChange {
  readonly path: string;
  readonly kind: WatchedAssetKind;
  readonly change: AssetChangeKind;
}

export interface WorkspaceHotReloadResult {
  readonly reloaded: boolean;
  readonly changedAssets: WatchedAssetChange[];
  readonly configWarnings?: WorkspaceConfigWarning[];
  readonly snapshot?: TargetSnapshot;
  readonly targets?: WorkspaceTargetSummary[];
  readonly watchedAssets: WatchedAssetStatus[];
}

export interface WorkspaceService {
  getActiveSnapshot(): TargetSnapshot | undefined;
  setActiveSnapshot(snapshot: TargetSnapshot): void;
  getTargets(): ReadonlyArray<WorkspaceTargetSummary>;
  openWorkspace(
    rootDir: string,
    options?: { targetName?: string; variables?: Record<string, string> },
  ): Promise<WorkspaceOpenResult>;
  saveProject?(settings: ProjectSettings | ProjectFileEdit): Promise<WorkspaceOpenResult>;
  switchTarget(targetName: string): Promise<TargetSnapshot>;
  reload(): Promise<TargetSnapshot>;
  updateVariables(vars: Record<string, string>): Promise<TargetSnapshot>;
  listFiles(maxDepth?: number): Promise<WorkspaceFilesListing>;
  listDir?(dirPath?: string): Promise<WorkspaceDirListing>;
  importFilelists?(
    paths: ReadonlyArray<string>,
    options?: { scope?: WorkspaceFilelistScope; persist?: boolean },
  ): Promise<WorkspaceFilelistMutationResult>;
  removeFilelist?(
    path: string,
    options?: { scope?: WorkspaceFilelistScope; persist?: boolean },
  ): Promise<WorkspaceFilelistMutationResult>;
  setFilelists?(
    paths: ReadonlyArray<string>,
    options?: { scope?: WorkspaceFilelistScope; persist?: boolean },
  ): Promise<WorkspaceFilelistMutationResult>;
  checkHotReload(): Promise<WorkspaceHotReloadResult>;
  getWatchedAssets(): Promise<WatchedAssetStatus[]>;
  registerToolchainStatusProvider(
    providerId: string,
    provider: () => Promise<ToolchainStatusItem[]>,
  ): Dispose;
  getAllToolchainStatuses(): Promise<ToolchainStatusItem[]>;
}

// ---------------- Contract 2: Hierarchy, Multi-LSP, SourceMap & Editor ----------------

export interface ObjectAnchor {
  readonly hier_path: string;
  readonly bit_range?: [number, number];
  readonly module_name: string;
  readonly ast_fingerprint?: string;
}

export interface ActiveInstanceContext {
  readonly providerId: string;
  readonly revision: number;
  readonly activeHierPath: string;
  readonly moduleName: string;
  readonly resolvedParams: Record<string, string>;
}

export interface HierarchyNodeSummary {
  readonly module: string;
  readonly instanceName?: string;
  readonly hierPath: string;
  readonly file?: string;
  readonly children: string[];
  readonly activeFindings: number;
}

/** A module definition may elaborate into multiple instances. */
export interface SignalTraceQuery {
  readonly moduleName: string;
  readonly signal: string;
  readonly instancePath?: string;
  readonly direction: 'drivers' | 'loads';
  /** Omit for direct edges. Navigate follows wires to logic, tree retains intermediate nets. */
  readonly mode?: 'navigate' | 'tree';
}

export interface SignalTrace {
  readonly instancePaths: string[];
  readonly truncated: boolean;
  readonly graph?: ConeSubgraph;
  readonly edges: Array<{
    readonly from: string;
    readonly to: string;
    readonly kind: string;
    readonly span?: SourceSpan1Based;
  }>;
}

export interface HierarchyProvider {
  readonly id: string;
  readonly priority?: number;
  getTree(rootFilter?: string): Promise<HierarchyNodeSummary[]>;
  resolveSymbol?(query: { span?: SourceSpan1Based; hierPath?: string }): Promise<ObjectAnchor[]>;
  traceSignal?(query: SignalTraceQuery): Promise<SignalTrace | undefined>;
}

export interface HierarchyService {
  registerProvider(provider: HierarchyProvider): Dispose;
  getTree(rootFilter?: string): Promise<HierarchyNodeSummary[]>;
  traceSignal?(query: SignalTraceQuery): Promise<SignalTrace | undefined>;
  getActiveInstance(): ActiveInstanceContext | undefined;
  setActiveInstance(ctx: ActiveInstanceContext): void;
}

export interface LspDiagnosticItem {
  readonly range: {
    readonly start: { readonly line: number; readonly character: number };
    readonly end: { readonly line: number; readonly character: number };
  };
  readonly severity?: 1 | 2 | 3 | 4;
  readonly code?: string | number;
  readonly source?: string;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

export interface LspPublishDiagnosticsParams {
  readonly uri: string;
  readonly version?: number;
  readonly diagnostics: LspDiagnosticItem[];
}

export interface LspServerRegistration {
  readonly id: string;
  readonly languageIds: string[];
  readonly priority?: number;
  readonly request: <TParams, TResult>(method: string, params: TParams) => Promise<TResult>;
  readonly notify: <TParams>(method: string, params: TParams) => void;
  readonly onNotification?: <TParams>(method: string, handler: (params: TParams) => void) => Dispose;
  readonly largeFileDebounceMs?: number;
  readonly triggerCharacters?: string[];
}

export interface LspRouterService {
  registerLanguageServer(reg: LspServerRegistration): Dispose;
  getActiveServer(languageId: string): LspServerRegistration | undefined;
  listServers(): ReadonlyArray<LspServerRegistration>;
  request<TParams, TResult>(
    languageId: string,
    method: string,
    params: TParams,
  ): Promise<TResult | undefined>;
  notify<TParams>(languageId: string, method: string, params: TParams): void;
  onNotification<TParams>(
    method: string,
    handler: (ev: { serverId: string; languageIds: string[]; params: TParams }) => void,
  ): Dispose;
}

export interface UpstreamSourceMapping {
  readonly generator: string;
  readonly generatedSpan: SourceSpan1Based;
  readonly upstreamSpan: SourceSpan1Based;
  readonly callStack?: SourceSpan1Based[];
}

export interface SourceMapProvider {
  readonly id: string;
  supportsGeneratedFile(filePath: string): boolean;
  mapToUpstream(generated: SourceSpan1Based): Promise<UpstreamSourceMapping | undefined>;
  mapToGenerated?(upstream: SourceSpan1Based): Promise<UpstreamSourceMapping[]>;
}

export interface SourceMapService {
  registerProvider(provider: SourceMapProvider): Dispose;
  resolveUpstream(generated: SourceSpan1Based): Promise<UpstreamSourceMapping | undefined>;
  resolveGenerated(upstream: SourceSpan1Based): Promise<UpstreamSourceMapping[]>;
}

export interface InlayHintItem {
  readonly line: number;
  readonly character: number;
  readonly label: string;
}

export interface EditorDecorationSpec {
  readonly range: LspRange0Based;
  readonly className: string;
  readonly hoverMessage?: string;
}

export interface PatchVerificationBadge {
  readonly verifierId: string;
  readonly verifierName: string;
  readonly revision: number;
  readonly passed: boolean;
  readonly resolvedRuleIds: string[];
  readonly newErrorCount: number;
}

export interface EditorDocumentRevision {
  readonly documentId: number;
  readonly version: number;
}

export interface PatchPreviewRequest {
  readonly title: string;
  readonly uri: string;
  readonly documentRevision?: EditorDocumentRevision;
  readonly originalText: string;
  readonly proposedText: string;
  readonly verificationBadge?: PatchVerificationBadge;
}

export interface EditorDocumentState extends EditorDocumentRevision {
  readonly uri: string;
  readonly path: string;
  readonly languageId: string;
  readonly isDirty: boolean;
  readonly lineCount: number;
  readonly activeRange?: LspRange0Based;
}

export type InlineCompletionProvider = (request: {
  uri: string; languageId: string; prefix: string; suffix: string;
}) => Promise<string | undefined>;

export interface EditorService {
  registerInlineCompletionProvider?(provider: InlineCompletionProvider): Dispose;
  getActiveDocument?(): EditorDocumentState | undefined;
  openFile(filePath: string, opts?: { focus?: boolean }): Promise<EditorDocumentState>;
  openSpan(
    span: SourceSpan1Based | LspRange0Based,
    opts?: { focus?: boolean; highlight?: boolean },
  ): Promise<void>;
  updateBuffer(uri: string, text: string): EditorDocumentState;
  saveDocument(uri: string): Promise<EditorDocumentState>;
  closeDocument(uri: string): void;
  getDocumentText(uri: string): string | undefined;
  getDocumentState(uri: string): EditorDocumentState | undefined;
  /** Blocks overlapping saves and refreshes clean buffers for files the operation wrote. */
  withExternalWrites<T>(
    paths: readonly string[],
    write: () => Promise<{ readonly value: T; readonly modifiedPaths: readonly string[] }>,
  ): Promise<T>;
  getDiagnosticsForUri(uri: string): ReadonlyArray<LspDiagnosticItem>;
  getDecorations(uri: string): ReadonlyArray<EditorDecorationSpec>;
  /** Applies an accepted patch to the reviewed document and revision before resolving. */
  previewPatchDiff(req: PatchPreviewRequest): Promise<'accepted' | 'rejected'>;
  triggerInlineCompletion(): Promise<boolean>;
  registerInlayProvider(
    id: string,
    provider: (uri: string, range: LspRange0Based) => Promise<InlayHintItem[]>,
  ): Dispose;
  registerDecorationLayer(layerId: string, decorations: EditorDecorationSpec[]): Dispose;
  getOpenDocuments(): ReadonlyArray<EditorDocumentState>;
}

// ---------------- Contract 3: Diagnostics, RCA & Object-Waiver ----------------

export type DiagSeverity = 'Error' | 'Warning' | 'Info' | 'Hint';

export interface EvaluatedDiagnostic {
  readonly id: string;
  readonly providerId: string;
  readonly rule_id: string;
  readonly rule_name: string;
  readonly tier: 'L1' | 'L2' | 'L3' | 'L4' | 'Sim';
  readonly severity: DiagSeverity;
  readonly message: string;
  readonly span: SourceSpan1Based;
  readonly hier_path: string;
  readonly signal?: string;
  readonly ast_fingerprint: string;
  readonly cluster_id?: string;
  readonly waived_by?: string | null;
  readonly ref_tags: string[];
  readonly has_quick_fix: boolean;
}

export interface DiagnosticPageQuery {
  readonly providerIds?: string[];
  readonly include_waived?: boolean;
  readonly rule_id?: string;
  readonly hier_prefix?: string;
  readonly cluster_id?: string;
  readonly offset: number;
  readonly limit: number;
}

export interface RootCauseCluster {
  readonly providerId: string;
  readonly cluster_id: string;
  readonly root_diagnostic_id: string;
  readonly summary: string;
  readonly derived_count: number;
  readonly affected_hier_paths: string[];
}

export interface DiagnosticProvider {
  readonly id: string;
  readonly displayName: string;
  /** Re-analyze the active target and publish analysis/revisionChanged when results are ready.
   * Report-only providers can omit this operation. Reject on failure or a stale snapshot. */
  runAnalysis?(snapshot: TargetSnapshot): Promise<void>;
  openSettings?(): Promise<void>;
  getProgress?(): { snapshotId: string; running: boolean; message: string } | undefined;
  getDiagnostics(
    query: DiagnosticPageQuery,
  ): Promise<{ total: number; revision: number; items: EvaluatedDiagnostic[] }>;
  getRootCauseClusters?(): Promise<RootCauseCluster[]>;
  exportSarif?(outputPath?: string): Promise<unknown>;
}

export interface DiagnosticService {
  registerProvider(provider: DiagnosticProvider): Dispose;
  listProviders(): ReadonlyArray<DiagnosticProvider>;
  queryDiagnostics(
    query: DiagnosticPageQuery,
  ): Promise<{ total: number; items: EvaluatedDiagnostic[] }>;
  getRootCauseClusters(): Promise<RootCauseCluster[]>;
}

export interface WaiverEntry {
  readonly id: string;
  readonly rule_id: string;
  readonly hier_path: string;
  readonly signal?: string;
  readonly ast_fingerprint?: string;
  readonly author: string;
  readonly reason: string;
  readonly ticket?: string;
  readonly expires?: string;
}

export interface WaiverProvider {
  readonly id: string;
  readonly formatLabel: string;
  list(): Promise<{
    waivers: WaiverEntry[];
    usages: Array<{ waiver_id: string; hit_count: number }>;
  }>;
  add(entry: WaiverEntry): Promise<{
    ok: boolean;
    active_findings: number;
    waived_findings: number;
  }>;
  remove(id: string): Promise<{ removed: boolean; active_findings: number }>;
  audit(): Promise<{
    total_findings: number;
    waived_findings: number;
    active_findings: number;
    stale_waivers: WaiverEntry[];
  }>;
  promote?(prefix: string, outputPath?: string): Promise<WaiverEntry[]>;
}

export interface WaiverService {
  registerProvider(provider: WaiverProvider): Dispose;
  getProvider(id?: string): WaiverProvider | undefined;
  listProviders(): ReadonlyArray<WaiverProvider>;
}

// ---------------- Contract 4: On-Demand Schematic ----------------

export type SchematicNodeKind =
  | 'module_box'
  | 'port_feedthrough'
  | 'comb_op'
  | 'seq_flop'
  | 'latch'
  | 'blackbox_cell'
  | 'bus_bundle'
  | 'net_tie';

export interface ModuleView {
  readonly expanded: readonly string[];
  readonly focus?: string;
}

export interface SchematicNode {
  readonly groupSize?: number;
  readonly parentGroup?: string;
  readonly moduleName?: string;
  readonly id: string;
  readonly kind: SchematicNodeKind;
  readonly label: string;
  readonly detail?: string;
  readonly hier_path: string;
  readonly span?: SourceSpan1Based;
  readonly highlight?: 'none' | 'root_cause' | 'loop_member' | 'clock_domain' | 'x_source';
  readonly clockDomain?: string;
  readonly resetDomain?: string;
  readonly ports?: Array<{
    id: string;
    name: string;
    dir: 'in' | 'out' | 'inout';
    width: number;
    role?: 'clk' | 'rst' | 'data';
  }>;
}

export interface SchematicEdge {
  readonly role?: 'clk' | 'rst';
  readonly bundleSize?: number;
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly signal: string;
  readonly width: number;
  readonly is_loop_edge?: boolean;
  readonly liveValue?: string;
}

export interface ConeSubgraph {
  readonly moduleView?: ModuleView;
  readonly moduleName?: string;
  readonly instancePath?: string;
  readonly providerId: string;
  readonly revision: number;
  readonly title?: string;
  readonly diagnostic_id?: string;
  readonly rule_id?: string;
  readonly nodes: SchematicNode[];
  readonly edges: SchematicEdge[];
}

export interface SchematicDataProvider {
  readonly id: string;
  getModuleBlockGraph?(moduleName: string, instancePath?: string, view?: ModuleView): Promise<ConeSubgraph>;
  getConeForDiagnostic?(diagnosticId: string): Promise<ConeSubgraph>;
  traceFanIn?(
    anchor: ObjectAnchor,
    opts: { stopAt: 'seq' | 'port' | 'module'; maxDepth: number },
  ): Promise<ConeSubgraph>;
  traceFanOut?(
    anchor: ObjectAnchor,
    opts: { stopAt: 'seq' | 'port' | 'module'; maxDepth: number },
  ): Promise<ConeSubgraph>;
  tracePathBetween?(src: ObjectAnchor, dst: ObjectAnchor): Promise<ConeSubgraph>;
}

export type SchematicGraphChangeMode = 'replace' | 'merge';

export type SchematicChangeReason =
  | 'diagnostic-cone'
  | 'module-block'
  | 'module-view'
  | 'fan-in'
  | 'fan-out'
  | 'path'
  | 'direct';

export interface SchematicService {
  registerDataProvider(provider: SchematicDataProvider): Dispose;
  listDataProviders(): ReadonlyArray<SchematicDataProvider>;
  renderSubgraph(
    graph: ConeSubgraph,
    opts?: { mode?: SchematicGraphChangeMode; reason?: SchematicChangeReason },
  ): void;
  openConeForDiagnostic(providerId: string, diagnosticId: string): Promise<ConeSubgraph | undefined>;
  openModuleBlock(moduleName: string, instancePath?: string, view?: ModuleView): Promise<ConeSubgraph | undefined>;
  traceFanIn(
    anchor: ObjectAnchor,
    opts?: { stopAt?: 'seq' | 'port' | 'module'; maxDepth?: number; providerId?: string },
  ): Promise<ConeSubgraph | undefined>;
  traceFanOut(
    anchor: ObjectAnchor,
    opts?: { stopAt?: 'seq' | 'port' | 'module'; maxDepth?: number; providerId?: string },
  ): Promise<ConeSubgraph | undefined>;
  tracePathBetween(
    src: ObjectAnchor,
    dst: ObjectAnchor,
    providerId?: string,
  ): Promise<ConeSubgraph | undefined>;
  getActiveGraph(): ConeSubgraph | undefined;
  clear(): void;
  annotateLiveValues(timePs: bigint, valuesByHierPath: ReadonlyMap<string, string>): void;
  getLastAnnotations(): { timePs: bigint; values: ReadonlyMap<string, string> } | undefined;
}

// ---------------- Contract 5: Waveform Control (WCP) & Value Provider ----------------

export interface TraceJumpSpec {
  readonly source: 'formal' | 'simulation' | 'user';
  readonly wavePath: string;
  readonly focusTimePs: bigint;
  readonly keySignals: ObjectAnchor[];
  readonly scopeMap?: { rtlPrefix: string; wavePrefix: string };
  readonly originSpan?: SourceSpan1Based;
  readonly diagnosticId?: string;
}

export interface WaveformProvider {
  readonly id: string;
  loadWaveform(path: string, scopeMap?: { rtlPrefix: string; wavePrefix: string }): Promise<void>;
  addSignals(anchors: ObjectAnchor[]): Promise<void>;
  setCursor(timePs: bigint): Promise<void>;
  queryValuesAtTime(hierPaths: string[], timePs: bigint): Promise<Record<string, string>>;
  openCounterexampleOrFailureTrace(spec: TraceJumpSpec): Promise<void>;
}

export interface WaveformService {
  registerProvider(provider: WaveformProvider): Dispose;
  getProvider(): WaveformProvider | undefined;
  loadWaveform(path: string, scopeMap?: { rtlPrefix: string; wavePrefix: string }): Promise<void>;
  addSignals(anchors: ObjectAnchor[]): Promise<void>;
  setCursor(timePs: bigint): Promise<void>;
  queryValuesAtTime(hierPaths: string[], timePs: bigint): Promise<Record<string, string>>;
  openCounterexampleOrFailureTrace(spec: TraceJumpSpec): Promise<void>;
}

// ---------------- Contract 6 & 7: Tasks, AI Sandbox Verifier, Commands, Layout & Plugins ----------------

export type TaskState = 'running' | 'exited' | 'failed' | 'cancelled' | 'timed_out';

export interface TaskSpawnSpec {
  readonly taskId?: string;
  readonly label: string;
  readonly ownerPluginId: string;
  readonly command: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly envMode?: ExecEnvMode;
  readonly extraEnv?: Record<string, string>;
  readonly killProcessGroup?: boolean;
  readonly timeoutSec?: number;
}

export interface TaskCompletion {
  readonly taskId: string;
  readonly state: TaskState;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly outputTruncated: boolean;
}

export interface TaskService {
  /**
   * `done` resolves from the host's final status after output drains. It rejects if the host
   * disconnects first or the calling plugin is disposed. Disposal stops delivery and requests
   * cancellation of any task the host started, including a spawn still awaiting acknowledgement.
   */
  spawnTask(
    spec: TaskSpawnSpec,
    onChunk?: (chunk: Uint8Array) => void,
  ): Promise<{ taskId: string; pid: number; streamId: number; done: Promise<TaskCompletion> }>;
  cancelTask(taskId: string): Promise<boolean>;
  listActiveTasks(): Promise<Array<{ taskId: string; label: string; ownerPluginId: string }>>;
}

export interface PatchSandboxVerifier {
  readonly id: string;
  readonly displayName: string;
  readonly languageIds: string[];
  verifyPatch(input: {
    uri: string;
    proposedText: string;
    targetRuleIds?: string[];
  }): Promise<PatchVerificationBadge>;
}

export interface AiHarnessService {
  registerPatchSandboxVerifier(verifier: PatchSandboxVerifier): Dispose;
  verifyCandidatePatch(
    languageId: string,
    uri: string,
    proposedText: string,
    targetRuleIds?: string[],
  ): Promise<PatchVerificationBadge | undefined>;
}

export interface SettingsPageContext {
  /** Aborted when this page is replaced, closed or unregistered. */
  readonly signal: AbortSignal;
  readonly focus?: string;
  /** Close after saving. Calls from obsolete pages are ignored. */
  close(): void;
  /** Optional guard for user navigation and dismissal. */
  canLeave?: () => boolean;
}

export interface SettingsPage {
  readonly id: string;
  readonly title: string;
  mount(container: HTMLElement, page: SettingsPageContext): void | Dispose | Promise<void | Dispose>;
}

export interface SettingsService {
  registerPage(page: SettingsPage): Dispose;
  listPages(): readonly SettingsPage[];
  open(id?: string, focus?: string): void;
}

export interface CommandRegistration {
  readonly id: string;
  readonly title: string;
  readonly category?: string;
  readonly keybinding?: string;
  readonly handler: (...args: unknown[]) => unknown | Promise<unknown>;
}

export interface CommandService {
  registerCommand(cmd: CommandRegistration): Dispose;
  executeCommand<T = unknown>(id: string, ...args: unknown[]): Promise<T>;
  listCommands(): ReadonlyArray<Omit<CommandRegistration, 'handler'>>;
}

export interface ContextMenuItem {
  readonly id?: string;
  readonly label?: string;
  readonly shortcut?: string;
  readonly tooltip?: string;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly separator?: boolean;
  readonly sectionHeader?: string;
  readonly submenu?: ReadonlyArray<ContextMenuItem>;
  readonly action?: () => void | Promise<void>;
}

export interface ContextMenuService {
  show(pos: { readonly x: number; readonly y: number }, items: ReadonlyArray<ContextMenuItem>): void;
  hide(): void;
  isOpen(): boolean;
  getLastItems?(): ReadonlyArray<ContextMenuItem>;
}

export interface VcsStatusSummaryEvent {
  readonly backend: 'none' | 'git' | 'svn';
  readonly workingTree: string | null;
  readonly branch: string | null;
  readonly revision?: string | null;
  readonly fileRevision?: { path: string; base: string; changed: string };
  readonly changeCount: number;
  readonly conflictCount: number;
  readonly changedPaths?: ReadonlyMap<string, string> | Record<string, string>;
}

export interface PanelSpec {
  readonly id: string;
  readonly title: string;
  readonly component: string;
  readonly location?: 'center' | 'left' | 'right' | 'bottom';
  readonly params?: Record<string, unknown>;
}

export interface LocalizationService {
  readonly locale: string;
  setLocale(locale: string): void;
  registerMessages(locale: string, messages: Readonly<Record<string, string>>): Dispose;
  t(key: string, fallback: string, args?: Readonly<Record<string, string | number>>): string;
}

export type SidebarLocation = 'left' | 'right' | 'bottom';

export interface LayoutService {
  setZoneVisible(zone: SidebarLocation, visible: boolean): void;
  isZoneVisible(zone: SidebarLocation): boolean;
  registerPanelComponent(
    component: string,
    factory: (container: HTMLElement, params?: Record<string, unknown>) => Dispose | void,
  ): Dispose;
  openPanel(spec: PanelSpec): Dispose;
  closePanel(panelId: string): void;
  listPanels(): ReadonlyArray<PanelSpec>;
  setVncCrispMode(enabled: boolean): void;
  isVncCrispMode(): boolean;
  exportLayoutJson(): Record<string, unknown>;
  restoreLayoutJson(layout: Record<string, unknown>): void;
}

export interface PluginManifest {
  readonly schema_version: number;
  readonly plugin: {
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly license: string;
    readonly description?: string;
    readonly kind?: 'builtin' | 'bundled' | 'external';
  };
  readonly engines: { readonly vplatform: string };
  readonly activation?: { readonly events: string[] };
  readonly services?: { readonly provide?: string[]; readonly consume?: string[] };
  readonly web?: { readonly entry: string; readonly export_name?: string };
  readonly daemons?: ReadonlyArray<{
    readonly id: string;
    readonly command: string;
    readonly args?: string[];
    readonly env_mode?: ExecEnvMode;
    readonly transport?: DaemonTransportKind;
    readonly framing?: DaemonFramingKind;
    readonly multiplexed?: boolean;
  }>;
}

export interface DiscoveredPluginRecord {
  readonly id: string;
  readonly root_dir: string;
  readonly tier: 'bundled' | 'shared-path' | 'user-data';
  readonly manifest: PluginManifest;
}

export type PluginRuntimeState = 'discovered' | 'active' | 'degraded' | 'disabled';

export interface PluginStatusRecord {
  readonly id: string;
  readonly version: string;
  readonly state: PluginRuntimeState;
  readonly error?: string;
}

export interface PluginLoaderService {
  registerDiscovered(records: ReadonlyArray<DiscoveredPluginRecord>): void;
  activateForEvent(eventName: string, options?: { readonly skipPending?: boolean }): Promise<void>;
  activateForWorkspace(rootDir: string): Promise<void>;
  listActivationCommands(): readonly string[];
  mountPlugin(id: string): Promise<void>;
  unmountPlugin(id: string): Promise<void>;
  listStatuses(): ReadonlyArray<PluginStatusRecord>;
}
