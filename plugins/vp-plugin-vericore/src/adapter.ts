import {
  createSourceSpan1Based,
  type ConeSubgraph,
  type DiagSeverity,
  type EvaluatedDiagnostic,
  type HierarchyNodeSummary,
  type RootCauseCluster,
  type SchematicEdge,
  type SchematicNode,
  type TargetSnapshot,
} from '@vplatform/contracts';

export const PROVIDER_ID = 'vp-plugin-vericore';

/** Raw `vericore/analysis/getDiagnostics` item serialized by `vericore-rpc`. */
export interface RawVeriCoreEvaluatedFinding {
  readonly finding: {
    readonly rule_id: string;
    readonly rule_name?: string;
    readonly tier?: string;
    readonly severity?: string;
    readonly message: string;
    readonly span: {
      readonly file: string;
      readonly start_line: number;
      readonly start_col: number;
      readonly end_line: number;
      readonly end_col: number;
    };
    readonly hier_path?: string;
    readonly signal?: string | null;
    readonly ast_fingerprint?: string;
    readonly ref_tags?: string[];
    readonly suggested_fix?: unknown;
  };
  readonly waived_by?: string | null;
  readonly cluster_id?: string | null;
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
 * Translates an engine-neutral `TargetSnapshot` into `vericore/workspace/configure` params.
 */
export function buildConfigureParams(snapshot: TargetSnapshot): Record<string, unknown> {
  const params: Record<string, unknown> = {
    root_dir: snapshot.rootDir,
    source_files: snapshot.sourceFiles,
    include_dirs: snapshot.includeDirs,
    defines: snapshot.defines,
    libdb_files: snapshot.libdbPaths,
    sgdc_files: snapshot.constraintPaths,
  };
  if (snapshot.topModule) {
    params.top_modules = [snapshot.topModule];
  }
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
): EvaluatedDiagnostic {
  const f = raw.finding;
  const span = createSourceSpan1Based({
    file: f.span.file,
    start_line: Math.max(1, f.span.start_line),
    start_col: Math.max(1, f.span.start_col),
    end_line: Math.max(1, f.span.end_line),
    end_col: Math.max(1, f.span.end_col),
  });
  const hier = f.hier_path ?? '';
  const fp = f.ast_fingerprint ?? `${f.rule_id}:${span.file}:${span.start_line}:${index}`;
  return {
    id: `${PROVIDER_ID}:${f.rule_id}:${fp}:${index}`,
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
    cluster_id: raw.cluster_id ?? undefined,
    waived_by: raw.waived_by ?? null,
    ref_tags: f.ref_tags ?? [],
    has_quick_fix: Boolean(f.suggested_fix),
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
  rawClusters: ReadonlyArray<{
    cluster_id: string;
    root_diagnostic_id?: string;
    summary?: string;
    derived_count?: number;
    affected_hier_paths?: string[];
  }>,
): RootCauseCluster[] {
  return rawClusters.map((c) => ({
    providerId: PROVIDER_ID,
    cluster_id: c.cluster_id,
    root_diagnostic_id: c.root_diagnostic_id ?? c.cluster_id,
    summary: c.summary ?? c.cluster_id,
    derived_count: c.derived_count ?? 0,
    affected_hier_paths: c.affected_hier_paths ?? [],
  }));
}

export function mapConeSubgraph(
  rawCone: {
    nodes?: Array<{
      id?: string;
      hier_path?: string;
      label?: string;
      kind?: string;
      span?: { file: string; start_line: number; start_col: number; end_line: number; end_col: number };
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
): ConeSubgraph {
  const nodes: SchematicNode[] = (rawCone.nodes ?? []).map((n, idx) => ({
    id: n.id ?? n.hier_path ?? `n_${idx}`,
    kind: n.kind === 'seq_flop' ? 'seq_flop' : n.kind === 'latch' ? 'latch' : 'comb_op',
    label: n.label ?? n.hier_path ?? `node_${idx}`,
    hier_path: n.hier_path ?? n.id ?? `n_${idx}`,
    span: n.span
      ? createSourceSpan1Based({
          file: n.span.file,
          start_line: Math.max(1, n.span.start_line),
          start_col: Math.max(1, n.span.start_col),
          end_line: Math.max(1, n.span.end_line),
          end_col: Math.max(1, n.span.end_col),
        })
      : undefined,
    highlight: n.is_loop_member ? 'loop_member' : 'none',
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
