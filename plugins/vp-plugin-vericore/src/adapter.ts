import {
  createSourceSpan1Based,
  type ConeSubgraph,
  type DiagSeverity,
  type EvaluatedDiagnostic,
  type HierarchyNodeSummary,
  type ObjectAnchor,
  type RootCauseCluster,
  type SchematicEdge,
  type SchematicNode,
  type SchematicNodeKind,
  type TargetSnapshot,
  type TraceJumpSpec,
} from '@vplatform/contracts';

export const PROVIDER_ID = 'vp-plugin-vericore';

/** Raw `SourceSpan` serialized by `vericore-ir`. */
export interface RawVeriCoreSpan {
  readonly file: string;
  readonly start_line: number;
  readonly start_col: number;
  readonly end_line: number;
  readonly end_col: number;
}

/** Raw `vericore/analysis/getDiagnostics` item serialized by `vericore-rpc`. */
export interface RawVeriCoreEvaluatedFinding {
  readonly finding: {
    readonly rule_id: string;
    readonly rule_name?: string;
    readonly tier?: string;
    readonly severity?: string;
    readonly message: string;
    readonly span: RawVeriCoreSpan;
    readonly hier_path?: string;
    readonly signal?: string | null;
    readonly ast_fingerprint?: string;
    readonly ref_tags?: string[];
    readonly quick_fix?: unknown;
    readonly suggested_fix?: unknown;
  };
  readonly waived_by?: string | null;
  readonly cluster_id?: string | null;
}

/**
 * Raw `vericore/analysis/getRootCauseClusters` item.
 *
 * Accepts both the live `CI-VeriCore 0.1.0` `vericore_rca::RootCauseCluster` schema
 * (`root_finding_index`, `root_rule_id`, `root_hier_path`, `root_message`,
 * `derived_finding_indices`, `affected_modules`) and legacy mock fields
 * (`root_diagnostic_id`, `summary`, `derived_count`, `affected_hier_paths`).
 */
export interface RawVeriCoreRootCauseCluster {
  readonly cluster_id: string;
  readonly root_finding_index?: number;
  readonly root_rule_id?: string;
  readonly root_hier_path?: string;
  readonly root_message?: string;
  readonly derived_finding_indices?: ReadonlyArray<number>;
  readonly affected_modules?: ReadonlyArray<string>;
  readonly root_diagnostic_id?: string;
  readonly summary?: string;
  readonly derived_count?: number;
  readonly affected_hier_paths?: ReadonlyArray<string>;
}

/** Raw `vericore/analysis/runFormal` VCD counterexample signal sample. */
export interface RawVcdSignalSample {
  readonly signal: string;
  readonly width?: number;
  readonly value?: string;
  readonly prev_value?: string | null;
}

/** Raw `vericore/analysis/runFormal` VCD counterexample summary. */
export interface RawVcdCounterexampleSummary {
  readonly vcd_path: string;
  readonly total_cycles: number;
  readonly trigger_cycle: number;
  readonly key_signals?: ReadonlyArray<RawVcdSignalSample>;
}

/** Raw `vericore/analysis/runFormal` per-property result. */
export interface RawFormalPropertyResult {
  readonly property?: {
    readonly id?: string;
    readonly rule_id?: string | null;
    readonly signal?: string | null;
    readonly span?: RawVeriCoreSpan | null;
  };
  readonly verdict?: string;
  readonly detail?: string;
  readonly counterexample?: RawVcdCounterexampleSummary | null;
}

/** Raw `vericore/analysis/runFormal` module report. */
export interface RawFormalRunReport {
  readonly module_name: string;
  readonly source_file?: string;
  readonly status: string;
  readonly elapsed_ms?: number;
  readonly max_depth?: number;
  readonly results?: ReadonlyArray<RawFormalPropertyResult>;
  readonly vcd_artifacts?: ReadonlyArray<RawVcdCounterexampleSummary>;
  readonly notes?: ReadonlyArray<string>;
}

/** Raw `vericore/analysis/runFormal` job snapshot (`FormalJobSnapshot`). */
export interface RawFormalJobSnapshot {
  readonly job_id: string;
  readonly module_name: string;
  readonly state: string;
  readonly report?: RawFormalRunReport | null;
}

const VHDL_EXT_RE = /\.(vhd|vhdl)$/i;
const VCILM_EXT_RE = /\.vcilm$/i;
const LIB_TEXT_EXT_RE = /\.lib$/i;
const READONLY_CACHE_ERR_RE =
  /permission denied|read-only file system|os error 13|os error 30|\beacces\b|\berofs\b/i;

export interface SpanFileResolutionContext {
  readonly rootDir?: string;
  readonly sourceFiles?: ReadonlyArray<string>;
}

function normalizePosixPath(input: string): string {
  const clean = input.replace(/\\/g, '/');
  const isAbs = clean.startsWith('/');
  const out: string[] = [];
  for (const part of clean.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') {
        out.pop();
      } else if (!isAbs) {
        out.push('..');
      }
    } else {
      out.push(part);
    }
  }
  return isAbs ? `/${out.join('/')}` : out.join('/');
}

/**
 * Resolves relative or unnormalized `span.file` paths emitted by `vericore-cli`
 * (e.g. `rtl/top.sv` or `../../../../../tmp/proj/rtl/top.sv`) into canonical
 * absolute paths so Files tree diagnostic dots, VEdit gutter markers, and click-to-jump
 * resolve reliably against the active workspace.
 */
export function canonicalizeSpanFilePath(
  rawFile: string,
  pathCtx?: SpanFileResolutionContext,
): string {
  const trimmed = rawFile.trim();
  if (!trimmed) return rawFile;
  const unprefixed = trimmed.startsWith('file://') ? trimmed.slice('file://'.length) : trimmed;
  const normalized = normalizePosixPath(unprefixed);
  if (normalized.startsWith('/')) {
    return normalized;
  }

  const stripped = normalized.replace(/^(?:\.\.\/)+/, '');
  if (pathCtx?.sourceFiles && pathCtx.sourceFiles.length > 0) {
    const absCandidate = `/${stripped}`;
    const exactAbs = pathCtx.sourceFiles.find((f) => normalizePosixPath(f) === absCandidate);
    if (exactAbs) {
      return normalizePosixPath(exactAbs);
    }
    const suffix = `/${stripped}`;
    const suffixMatches = pathCtx.sourceFiles.filter((f) =>
      normalizePosixPath(f).endsWith(suffix),
    );
    if (suffixMatches.length === 1 && suffixMatches[0]) {
      return normalizePosixPath(suffixMatches[0]);
    }
  }

  if (normalized.startsWith('../') && pathCtx?.rootDir) {
    const rootNoLead = normalizePosixPath(pathCtx.rootDir).replace(/^\/+/, '').replace(/\/+$/, '');
    if (rootNoLead && (stripped === rootNoLead || stripped.startsWith(`${rootNoLead}/`))) {
      return `/${stripped}`;
    }
  }

  if (pathCtx?.rootDir) {
    const rootClean = pathCtx.rootDir.replace(/\/+$/, '');
    return normalizePosixPath(`${rootClean}/${normalized}`);
  }
  return normalized;
}

/**
 * Computes a deterministic 64-bit hex fingerprint (dual FNV-1a 32-bit lanes) for a string
 * using pure JS with zero Node.js crypto dependencies.
 */
function deterministicPathHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Returns `true` when a `vericore/workspace/buildIndex` failure indicates that the default
 * `<root_dir>/.vericore/cache` directory is not writable (e.g. read-only NFS release baseline).
 */
export function isReadOnlyCacheError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return READONLY_CACHE_ERR_RE.test(msg);
}

/**
 * Computes a user-private fallback cache directory strictly inside the `0700` daemon socket
 * directory (e.g. `/tmp/vplatform-<uid>/vericore-cache/<hash>`) so read-only workspaces index
 * cleanly without polluting or colliding across users on shared servers.
 */
export function computeFallbackCacheDir(
  rootDir: string,
  socketPath?: string,
): string | undefined {
  if (!socketPath) return undefined;
  const lastSlash = socketPath.lastIndexOf('/');
  if (lastSlash <= 0) return undefined;
  const socketDir = socketPath.slice(0, lastSlash);
  return `${socketDir}/vericore-cache/${deterministicPathHash(rootDir)}`;
}

/**
 * `vericore-formal` writes counterexample VCDs with `$timescale 1ns` and `#(cycle * 10)`
 * timestamps (`10ns = 10_000ps` per cycle).
 */
const VERICORE_FORMAL_CYCLE_PS = 10_000n;

function isRealSourceSpan(span?: RawVeriCoreSpan | null): span is RawVeriCoreSpan {
  if (!span || !span.file) return false;
  const file = span.file.trim();
  return file.length > 0 && file !== '<graph>' && file !== '<synthetic>';
}

function mapSeverity(raw?: string): DiagSeverity {
  switch ((raw ?? '').toLowerCase()) {
    case 'error':
      return 'Error';
    case 'warning':
      return 'Warning';
    case 'info':
      return 'Info';
    default:
      return 'Hint';
  }
}

function mapTier(raw?: string): EvaluatedDiagnostic['tier'] {
  switch ((raw ?? '').toUpperCase()) {
    case 'L1':
      return 'L1';
    case 'L2':
      return 'L2';
    case 'L3':
      return 'L3';
    case 'L4':
      return 'L4';
    case 'SIM':
      return 'Sim';
    default:
      return 'L2';
  }
}

/**
 * Computes a deterministic identity key for correlating a `vericore-rpc` finding
 * across unfiltered cluster indices and filtered/paginated diagnostic queries.
 */
export function diagnosticIdentityKey(f: RawVeriCoreEvaluatedFinding['finding']): string {
  const fp = (f.ast_fingerprint ?? '').trim();
  return [
    f.rule_id,
    f.hier_path ?? '',
    f.signal ?? '',
    fp,
    f.span.file,
    String(f.span.start_line),
    String(f.span.start_col),
    f.message,
  ].join('|');
}

/**
 * Resolves the best `hier_path` (including leaf signal net when separate) to pass to
 * `vericore/analysis/getConeOfInfluence` for a finding.
 */
export function resolveDiagnosticHierPath(
  hierPath?: string | null,
  signal?: string | null,
): string {
  const cleanHier = (hierPath ?? '').trim();
  const cleanSig = (signal ?? '').trim().replace(/\[.*$/, '');
  if (!cleanSig) {
    return cleanHier.replace(/\[.*$/, '');
  }
  if (!cleanHier) {
    return cleanSig;
  }
  const lastSeg = cleanHier.split('.').pop()?.replace(/\[.*$/, '') ?? '';
  if (lastSeg === cleanSig) {
    return cleanHier.replace(/\[.*$/, '');
  }
  return `${cleanHier}.${cleanSig}`;
}

/**
 * Translates an engine-neutral `TargetSnapshot` into `vericore/workspace/configure` params,
 * routing `.vhd`/`.vhdl` sources into `vhdl_files` and `.vcilm`/`.lib` assets cleanly.
 */
export function buildConfigureParams(snapshot: TargetSnapshot): Record<string, unknown> {
  const sourceFiles: string[] = [];
  const vhdlFiles: string[] = [];
  // CI-VeriCore's `lib_dirs` RPC parameter is for Liberty cell libraries.
  const hdlSources = new Set([...snapshot.sourceFiles, ...(snapshot.librarySourceFiles ?? [])]);
  for (const file of hdlSources) {
    if (VHDL_EXT_RE.test(file)) {
      vhdlFiles.push(file);
    } else {
      sourceFiles.push(file);
    }
  }

  const libdbFiles: string[] = [];
  const libFiles: string[] = [];
  const vcilmFiles: string[] = [];
  for (const libPath of snapshot.libdbPaths) {
    if (VCILM_EXT_RE.test(libPath)) {
      vcilmFiles.push(libPath);
    } else if (LIB_TEXT_EXT_RE.test(libPath)) {
      libFiles.push(libPath);
    } else {
      libdbFiles.push(libPath);
    }
  }

  const normalizedRoot = snapshot.rootDir.replace(/\/+$/, '') || '/';
  const defaultCacheDir =
    normalizedRoot === '/' ? '/.vericore/cache' : `${normalizedRoot}/.vericore/cache`;

  const params: Record<string, unknown> = {
    root_dir: snapshot.rootDir,
    cache_dir: defaultCacheDir,
    source_files: sourceFiles,
    vhdl_files: vhdlFiles,
    include_dirs: snapshot.includeDirs,
    defines: snapshot.defines,
    libdb_files: libdbFiles,
    lib_files: libFiles,
    vcilm_files: vcilmFiles,
    sgdc_files: snapshot.constraintPaths,
  };
  // configure updates only fields present in the request. Auto must clear an earlier Top.
  const top = snapshot.topModule?.trim();
  params.top_modules = top ? [top] : [];
  if (snapshot.policyPaths[0]) {
    params.policy_path = snapshot.policyPaths[0];
  }
  if (snapshot.waiverPaths[0]) {
    params.waiver_path = snapshot.waiverPaths[0];
  }
  return params;
}

/**
 * Translates a raw `vericore-rpc` `EvaluatedFinding` into a neutral `EvaluatedDiagnostic`.
 */
export function mapEvaluatedFinding(
  raw: RawVeriCoreEvaluatedFinding,
  index: number,
  overrides?: {
    readonly clusterId?: string;
    readonly id?: string;
    readonly pathCtx?: SpanFileResolutionContext;
  },
): EvaluatedDiagnostic {
  const f = raw.finding;
  const span = createSourceSpan1Based({
    file: canonicalizeSpanFilePath(f.span.file, overrides?.pathCtx),
    start_line: Math.max(1, f.span.start_line),
    start_col: Math.max(1, f.span.start_col),
    end_line: Math.max(1, f.span.end_line),
    end_col: Math.max(1, f.span.end_col),
  });
  const hier = f.hier_path ?? '';
  const fp = f.ast_fingerprint ?? `${f.rule_id}:${span.file}:${span.start_line}:${index}`;
  return {
    id: overrides?.id ?? `${PROVIDER_ID}:${f.rule_id}:${fp}:${index}`,
    providerId: PROVIDER_ID,
    rule_id: f.rule_id,
    rule_name: f.rule_name ?? f.rule_id,
    tier: mapTier(f.tier),
    severity: mapSeverity(f.severity),
    message: f.message,
    span,
    hier_path: hier,
    signal: f.signal ?? undefined,
    ast_fingerprint: fp,
    cluster_id: raw.cluster_id ?? overrides?.clusterId ?? undefined,
    waived_by: raw.waived_by ?? null,
    ref_tags: f.ref_tags ?? [],
    has_quick_fix: Boolean(f.quick_fix ?? f.suggested_fix),
  };
}

export function mapHierarchyNodes(
  rawModules: ReadonlyArray<{
    module: string;
    file?: string | null;
    children?: string[];
    active_findings?: number;
  }>,
): HierarchyNodeSummary[] {
  return rawModules.map((m) => ({
    module: m.module,
    hierPath: m.module,
    file: m.file ?? undefined,
    children: m.children ?? [],
    activeFindings: m.active_findings ?? 0,
  }));
}

export function mapRootCauseClusters(
  rawClusters: ReadonlyArray<RawVeriCoreRootCauseCluster>,
  indexedDiagnosticIds?: ReadonlyMap<number, string>,
): RootCauseCluster[] {
  return rawClusters.map((c) => {
    const resolvedRootId =
      c.root_diagnostic_id ??
      (typeof c.root_finding_index === 'number'
        ? indexedDiagnosticIds?.get(c.root_finding_index)
        : undefined) ??
      (c.root_hier_path && c.root_hier_path.trim().length > 0 ? c.root_hier_path : undefined) ??
      c.cluster_id;

    let summary = c.summary;
    if (!summary) {
      if (c.root_rule_id && c.root_message) {
        const hierPrefix = c.root_hier_path ? `${c.root_hier_path}: ` : '';
        summary = `[${c.root_rule_id}] ${hierPrefix}${c.root_message}`;
      } else {
        summary = c.root_message ?? c.root_hier_path ?? c.cluster_id;
      }
    }

    const derivedCount =
      typeof c.derived_count === 'number'
        ? c.derived_count
        : Array.isArray(c.derived_finding_indices)
          ? c.derived_finding_indices.length
          : 0;

    let affectedPaths: string[];
    if (Array.isArray(c.affected_hier_paths)) {
      affectedPaths = [...c.affected_hier_paths];
    } else {
      const seen = new Set<string>();
      affectedPaths = [];
      for (const candidate of [c.root_hier_path, ...(c.affected_modules ?? [])]) {
        const trimmed = candidate?.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          affectedPaths.push(trimmed);
        }
      }
    }

    return {
      providerId: PROVIDER_ID,
      cluster_id: c.cluster_id,
      root_diagnostic_id: resolvedRootId,
      summary,
      derived_count: derivedCount,
      affected_hier_paths: affectedPaths,
    };
  });
}

function mapConeNodeKind(rawKind?: string): SchematicNodeKind {
  switch ((rawKind ?? '').toLowerCase()) {
    case 'seq_flop':
    case 'flop':
    case 'register':
      return 'seq_flop';
    case 'latch':
      return 'latch';
    case 'module_box':
    case 'module':
      return 'module_box';
    case 'port_feedthrough':
    case 'port':
      return 'port_feedthrough';
    case 'blackbox_cell':
    case 'blackbox':
      return 'blackbox_cell';
    case 'bus_bundle':
    case 'bus':
      return 'bus_bundle';
    case 'net_tie':
    case 'signal':
    case 'net':
      return 'net_tie';
    case 'comb_loop_net':
    case 'comb_op':
    default:
      return 'comb_op';
  }
}

function mapConeNodeHighlight(
  rawHighlight?: string,
  isLoopMember?: boolean,
): NonNullable<SchematicNode['highlight']> {
  switch ((rawHighlight ?? '').toLowerCase()) {
    case 'root_cause':
    case 'anchor':
      return 'root_cause';
    case 'loop_member':
      return 'loop_member';
    case 'clock_domain':
      return 'clock_domain';
    case 'x_source':
      return 'x_source';
    case 'cone':
    case 'none':
    case '':
      return isLoopMember ? 'loop_member' : 'none';
    default:
      return isLoopMember ? 'loop_member' : 'none';
  }
}

export function mapConeSubgraph(
  rawCone: {
    nodes?: Array<{
      id?: string;
      hier_path?: string;
      label?: string;
      kind?: string;
      span?: RawVeriCoreSpan | null;
      highlight?: string;
      is_loop_member?: boolean;
    }>;
    edges?: Array<{
      id?: string;
      from: string;
      to: string;
      signal?: string;
      width?: number;
      is_loop_edge?: boolean;
    }>;
  },
  revision: number,
  diagnosticId?: string,
  pathCtx?: SpanFileResolutionContext,
): ConeSubgraph {
  const nodes: SchematicNode[] = (rawCone.nodes ?? []).map((n, idx) => ({
    id: n.id ?? n.hier_path ?? `n_${idx}`,
    kind: mapConeNodeKind(n.kind),
    label: n.label ?? n.hier_path ?? `node_${idx}`,
    hier_path: n.hier_path ?? n.id ?? `n_${idx}`,
    span: isRealSourceSpan(n.span)
      ? createSourceSpan1Based({
          file: canonicalizeSpanFilePath(n.span.file, pathCtx),
          start_line: Math.max(1, n.span.start_line),
          start_col: Math.max(1, n.span.start_col),
          end_line: Math.max(1, n.span.end_line),
          end_col: Math.max(1, n.span.end_col),
        })
      : undefined,
    highlight: mapConeNodeHighlight(n.highlight, n.is_loop_member),
  }));
  const edges: SchematicEdge[] = (rawCone.edges ?? []).map((e, idx) => ({
    id: e.id ?? `e_${idx}`,
    from: e.from,
    to: e.to,
    signal: e.signal ?? '',
    width: e.width ?? 1,
    is_loop_edge: e.is_loop_edge,
  }));
  return {
    providerId: PROVIDER_ID,
    revision,
    diagnostic_id: diagnosticId,
    nodes,
    edges,
  };
}

function buildKeySignalAnchors(
  moduleName: string,
  samples?: ReadonlyArray<RawVcdSignalSample>,
  fallbackSignal?: string | null,
): ObjectAnchor[] {
  const seen = new Set<string>();
  const anchors: ObjectAnchor[] = [];
  const pushSignal = (rawSig?: string | null) => {
    const trimmed = rawSig?.trim();
    if (!trimmed) return;
    const hier =
      moduleName && !trimmed.startsWith(`${moduleName}.`) && trimmed !== moduleName
        ? `${moduleName}.${trimmed}`
        : trimmed;
    if (seen.has(hier)) return;
    seen.add(hier);
    anchors.push({
      hier_path: hier,
      module_name: moduleName || hier.split('.')[0] || hier,
    });
  };

  for (const sample of samples ?? []) {
    pushSignal(sample.signal);
  }
  if (anchors.length === 0) {
    pushSignal(fallbackSignal);
  }
  return anchors;
}

/**
 * Extracts neutral `TraceJumpSpec` waveform jump payloads from a `vericore/analysis/runFormal`
 * job snapshot (`FormalJobSnapshot`).
 */
export function mapFormalReportToTraceSpecs(
  snapshot: RawFormalJobSnapshot | null | undefined,
  pathCtx?: SpanFileResolutionContext,
): TraceJumpSpec[] {
  const report = snapshot?.report;
  if (!report) return [];
  const moduleName = report.module_name || snapshot.module_name || '';
  const specs: TraceJumpSpec[] = [];
  const seenPaths = new Set<string>();

  for (const res of report.results ?? []) {
    const cex = res.counterexample;
    if (!cex?.vcd_path || seenPaths.has(cex.vcd_path)) continue;
    seenPaths.add(cex.vcd_path);
    const prop = res.property;
    const originSpan = isRealSourceSpan(prop?.span)
      ? createSourceSpan1Based({
          file: canonicalizeSpanFilePath(prop.span.file, pathCtx),
          start_line: Math.max(1, prop.span.start_line),
          start_col: Math.max(1, prop.span.start_col),
          end_line: Math.max(1, prop.span.end_line),
          end_col: Math.max(1, prop.span.end_col),
        })
      : undefined;
    specs.push({
      source: 'formal',
      wavePath: cex.vcd_path,
      focusTimePs: BigInt(Math.max(0, Math.trunc(cex.trigger_cycle))) * VERICORE_FORMAL_CYCLE_PS,
      keySignals: buildKeySignalAnchors(moduleName, cex.key_signals, prop?.signal),
      originSpan,
      diagnosticId: prop?.rule_id ?? prop?.id ?? undefined,
    });
  }

  for (const art of report.vcd_artifacts ?? []) {
    if (!art?.vcd_path || seenPaths.has(art.vcd_path)) continue;
    seenPaths.add(art.vcd_path);
    specs.push({
      source: 'formal',
      wavePath: art.vcd_path,
      focusTimePs: BigInt(Math.max(0, Math.trunc(art.trigger_cycle))) * VERICORE_FORMAL_CYCLE_PS,
      keySignals: buildKeySignalAnchors(moduleName, art.key_signals),
    });
  }

  return specs;
}
