import type { DiagSeverity, EvaluatedDiagnostic, RootCauseCluster } from '@vplatform/contracts';

export type RcaFoldedRowKind = 'cluster-root' | 'cluster-derived' | 'standalone';

export interface RcaFoldedRow {
  readonly kind: RcaFoldedRowKind;
  readonly item: EvaluatedDiagnostic;
  readonly depth: 0 | 1;
  readonly clusterId?: string;
  readonly cluster?: RootCauseCluster;
  readonly collapsed?: boolean;
  readonly derivedCount: number;
}

export interface RcaFoldedResult {
  readonly rows: ReadonlyArray<RcaFoldedRow>;
  readonly clusterCount: number;
  readonly hiddenDerivedCount: number;
  readonly totalInputItems: number;
}

const SEVERITY_RANK: Record<DiagSeverity, number> = {
  Error: 0,
  Warning: 1,
  Info: 2,
  Hint: 3,
};

/**
 * Groups diagnostics sharing the same `cluster_id` into collapsible Graph-RCA trees.
 *
 * - Each cluster renders a single `cluster-root` row (preferring `cluster.root_diagnostic_id`,
 *   falling back to highest severity / first occurrence).
 * - Derived findings are collapsed by default (`!expandedClusterIds.has(clusterId)`) so teams
 *   can fold hundreds of downstream cascade warnings into one root cause with a single click.
 * - Expanding a cluster reveals its `cluster-derived` rows immediately beneath the root at `depth: 1`.
 */
export function buildRcaFoldedRows(
  items: ReadonlyArray<EvaluatedDiagnostic>,
  clusters: ReadonlyArray<RootCauseCluster>,
  expandedClusterIds: ReadonlySet<string>,
): RcaFoldedResult {
  const clusterByKey = new Map<string, RootCauseCluster>();
  const clusterByIdFallback = new Map<string, RootCauseCluster>();
  for (const c of clusters) {
    clusterByKey.set(`${c.providerId}\0${c.cluster_id}`, c);
    if (!clusterByIdFallback.has(c.cluster_id)) {
      clusterByIdFallback.set(c.cluster_id, c);
    }
  }

  // Group items by (providerId, cluster_id) while preserving first-seen order.
  const clusterMembers = new Map<string, EvaluatedDiagnostic[]>();
  const clusterOrderKeyByItem = new Map<EvaluatedDiagnostic, string>();
  for (const item of items) {
    const cid = item.cluster_id?.trim();
    if (!cid) continue;
    const key = `${item.providerId}\0${cid}`;
    let list = clusterMembers.get(key);
    if (!list) {
      list = [];
      clusterMembers.set(key, list);
    }
    list.push(item);
    clusterOrderKeyByItem.set(item, key);
  }

  const emittedClusters = new Set<string>();
  const rows: RcaFoldedRow[] = [];
  let hiddenDerivedCount = 0;

  for (const item of items) {
    const key = clusterOrderKeyByItem.get(item);
    if (!key) {
      rows.push({
        kind: 'standalone',
        item,
        depth: 0,
        derivedCount: 0,
      });
      continue;
    }

    if (emittedClusters.has(key)) {
      continue;
    }
    emittedClusters.add(key);

    const members = clusterMembers.get(key)!;
    const cid = item.cluster_id!.trim();
    const meta = clusterByKey.get(key) ?? clusterByIdFallback.get(cid);

    let rootIdx = -1;
    if (meta?.root_diagnostic_id) {
      rootIdx = members.findIndex((m) => m.id === meta.root_diagnostic_id);
    }
    if (rootIdx < 0) {
      // Pick highest-severity finding (stable tie-break by first occurrence).
      rootIdx = 0;
      let bestRank = SEVERITY_RANK[members[0]!.severity] ?? 99;
      for (let i = 1; i < members.length; i += 1) {
        const rank = SEVERITY_RANK[members[i]!.severity] ?? 99;
        if (rank < bestRank) {
          bestRank = rank;
          rootIdx = i;
        }
      }
    }

    const rootItem = members[rootIdx]!;
    const derived = members.filter((_, idx) => idx !== rootIdx);
    const expanded = expandedClusterIds.has(key) || expandedClusterIds.has(cid);
    const collapsed = !expanded;

    rows.push({
      kind: 'cluster-root',
      item: rootItem,
      depth: 0,
      clusterId: cid,
      cluster: meta,
      collapsed,
      derivedCount: derived.length,
    });

    if (expanded) {
      for (const child of derived) {
        rows.push({
          kind: 'cluster-derived',
          item: child,
          depth: 1,
          clusterId: cid,
          cluster: meta,
          derivedCount: 0,
        });
      }
    } else {
      hiddenDerivedCount += derived.length;
    }
  }

  return {
    rows,
    clusterCount: emittedClusters.size,
    hiddenDerivedCount,
    totalInputItems: items.length,
  };
}
