import {
  createSourceSpan1Based,
  type DaemonHandle,
  type HierarchyNodeSummary,
  type SignalTrace,
  type SignalTraceQuery,
} from '@vplatform/contracts';
import {
  canonicalizeSpanFilePath,
  mapHierarchyNodes,
  type RawVeriCoreSpan,
  type SpanFileResolutionContext,
} from './adapter.js';

export async function readModuleTree(
  daemon: DaemonHandle,
  paths?: SpanFileResolutionContext,
  top?: string,
): Promise<HierarchyNodeSummary[]> {
  // The RPC's module parameter is an exact node lookup, not a subtree query.
  const { modules } = await daemon.request<{}, { modules?: Parameters<typeof mapHierarchyNodes>[0] }>(
    'vericore/hierarchy/getTree', {},
  );
  const all = mapHierarchyNodes(modules ?? []).map(node => ({
    ...node,
    file: node.file ? canonicalizeSpanFilePath(node.file, paths) : undefined,
  }));
  if (!top) return all;
  const byName = new Map(all.map(node => [node.module, node]));
  const result: HierarchyNodeSummary[] = [];
  const pending = new Set([top]);
  for (const name of pending) {
    const node = byName.get(name);
    if (!node) continue;
    result.push(node);
    for (const child of node.children) pending.add(child);
  }
  return result;
}

interface OutlineSymbol {
  name: string;
  kind: number;
  detail?: string;
}

interface GraphEdge {
  from_hier: string;
  from_net: string;
  from_msb: number;
  from_lsb: number;
  to_hier: string;
  to_net: string;
  to_msb: number;
  to_lsb: number;
  kind: string;
  span?: RawVeriCoreSpan;
}

interface ResolvedSymbol {
  span?: RawVeriCoreSpan | null;
  drivers?: GraphEdge[];
  loads?: GraphEdge[];
}

// Limit RPC work on heavily replicated IPs. Report a partial result explicitly.
const MAX_INSTANCES = 64;

async function findInstances(
  daemon: DaemonHandle,
  tree: HierarchyNodeSummary[],
  target: string,
): Promise<{ paths: string[]; truncated: boolean }> {
  // getTree contains module definitions. Only request outlines of the target's
  // ancestors to recover actual instance names (including repeated instances).
  const parents = new Map<string, HierarchyNodeSummary[]>();
  for (const node of tree) {
    for (const child of node.children) {
      const list = parents.get(child) ?? [];
      list.push(node);
      parents.set(child, list);
    }
  }

  const outlines = new Map<string, Map<string, string[]>>();
  const instances = async (node: HierarchyNodeSummary, child: string): Promise<string[]> => {
    if (!node.file) return [];
    let byBinding = outlines.get(node.file);
    if (!byBinding) {
      const syms = await daemon.request<{ textDocument: { uri: string } }, OutlineSymbol[]>(
        'textDocument/documentSymbol', { textDocument: { uri: `file://${node.file}` } },
      );
      byBinding = new Map();
      let parent: string | undefined;
      for (const sym of syms ?? []) {
        if (sym.kind === 2) parent = sym.name;
        // The engine's flat LSP outline encodes instance type as "child (0-bit)".
        if (!parent || sym.kind !== 19 || !sym.detail) continue;
        const key = `${parent}.${sym.detail.replace(/\s+\(\d+-bit\)$/, '')}`;
        const names = byBinding.get(key) ?? [];
        names.push(sym.name);
        byBinding.set(key, names);
      }
      outlines.set(node.file, byBinding);
    }
    return byBinding.get(`${node.module}.${child}`) ?? [];
  };

  const paths = new Set<string>();
  let truncated = false;
  const visit = async (mod: string, suffix: string, seen: Set<string>): Promise<void> => {
    if (seen.has(mod)) return;
    if (paths.size >= MAX_INSTANCES) {
      truncated = true;
      return;
    }
    const callers = parents.get(mod);
    if (!callers) {
      paths.add(mod + suffix);
      return;
    }
    const next = new Set(seen).add(mod);
    for (const parent of callers) {
      for (const instance of await instances(parent, mod)) {
        await visit(parent.module, `.${instance}${suffix}`, next);
        if (truncated) return;
      }
    }
  };
  await visit(target, '', new Set());
  return { paths: [...paths], truncated };
}

function endpoint(hier: string, signal: string, msb: number, lsb: number): string {
  const suffix = msb === lsb ? (lsb ? `[${lsb}]` : '') : `[${msb}:${lsb}]`;
  return `${hier}.${signal}${suffix}`;
}

export async function traceDependencies(
  daemon: DaemonHandle,
  query: SignalTraceQuery,
  paths?: SpanFileResolutionContext,
  top?: string,
): Promise<SignalTrace> {
  const candidates = query.instancePath
    ? { paths: [query.instancePath], truncated: false }
    : await findInstances(daemon, await readModuleTree(daemon, paths, top), query.moduleName);
  const edges: SignalTrace['edges'] = [];
  const instancePaths: string[] = [];
  for (const instance of candidates.paths) {
    const symbol = await daemon.request<{ hier_path: string }, ResolvedSymbol>(
      'vericore/hierarchy/resolveSymbol', { hier_path: `${instance}.${query.signal}` },
    );
    if (!symbol.span && !symbol.drivers?.length && !symbol.loads?.length) continue;
    instancePaths.push(instance);
    for (const edge of symbol[query.direction] ?? []) {
      const span = edge.span;
      edges.push({
        from: endpoint(edge.from_hier, edge.from_net, edge.from_msb, edge.from_lsb),
        to: endpoint(edge.to_hier, edge.to_net, edge.to_msb, edge.to_lsb),
        kind: edge.kind,
        span: span?.file && !span.file.startsWith('<')
          ? createSourceSpan1Based({ ...span, file: canonicalizeSpanFilePath(span.file, paths) })
          : undefined,
      });
    }
  }
  return { edges, instancePaths, truncated: candidates.truncated };
}
