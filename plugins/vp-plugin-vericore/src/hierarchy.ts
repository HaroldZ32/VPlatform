import {
  createSourceSpan1Based,
  utf8Col1ToUtf16Col0,
  type ConeSubgraph,
  type SchematicNode,
  type SourceSpan1Based,
  type DaemonHandle,
  type HierarchyNodeSummary,
  type SignalTrace,
  type SignalTraceQuery,
} from '@vplatform/contracts';
import {
  canonicalizeSpanFilePath,
  PROVIDER_ID,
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

export interface OutlineSymbol {
  selectionRange?: { start: { line: number; character: number } };
  name: string;
  kind: number;
  detail?: string;
}

export interface GraphEdge {
  from_hier: string;
  from_net: string;
  from_msb: number;
  from_lsb: number;
  to_hier: string;
  to_net: string;
  to_msb: number;
  to_lsb: number;
  kind: string;
  label?: string;
  span?: RawVeriCoreSpan;
}

export interface ResolvedSymbol {
  span?: RawVeriCoreSpan | null;
  drivers?: GraphEdge[];
  loads?: GraphEdge[];
}

// Limit RPC work on heavily replicated IPs. Report a partial result explicitly.
const MAX_INSTANCES = 64;

export async function findInstances(
  daemon: DaemonHandle,
  tree: HierarchyNodeSummary[],
  target: string,
  limit = MAX_INSTANCES,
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
    if (paths.size >= limit) {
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

type TraceEdge = SignalTrace['edges'][number];
export type ReadSource = (file: string) => Promise<string>;

export function sourceReader(readSource: ReadSource) {
  const files = new Map<string, Promise<string[]>>();
  return async (span?: SourceSpan1Based) => {
    if (!span) return '';
    let lines = files.get(span.file);
    if (!lines) {
      lines = readSource(span.file).then(text => text.split(/\r?\n/)).catch(() => []);
      files.set(span.file, lines);
    }
    const rows = (await lines).slice(span.start_line - 1, span.end_line);
    if (rows.length !== span.end_line - span.start_line + 1) return '';
    const last = rows.length - 1;
    rows[last] = rows[last]!.slice(0, utf8Col1ToUtf16Col0(rows[last]!, span.end_col));
    rows[0] = rows[0]!.slice(utf8Col1ToUtf16Col0(rows[0]!, span.start_col));
    return rows.join('\n').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
  };
}

// A single dependency can still be an inverter, a conditional assignment or a
// register. Only bypass a binding when the indexed expression proves it is a wire.
export function isWire(edge: GraphEdge, source: string) {
  let expr = source.replace(/\s/g, '');
  if (edge.kind === 'CombAssign') {
    if (!/\.assign(?:@\d+)?$/.test(edge.label ?? '')) return false;
    // Net initializers have only the RHS in the source span.
    const lhs = edge.to_net + '=';
    if (expr.startsWith(lhs)) expr = expr.slice(lhs.length);
  } else if (edge.kind !== 'PortBindIn' && edge.kind !== 'PortBindOut') {
    return false;
  }
  while (expr.startsWith('(') && expr.endsWith(')')) expr = expr.slice(1, -1);
  return expr === (edge.kind === 'PortBindOut' ? edge.to_net : edge.from_net);
}

export function nodeDetail(edge: GraphEdge, source: string) {
  if (edge.kind === 'PortBindIn') return 'IN · ' + (source || edge.from_net);
  if (edge.kind === 'PortBindOut') return 'OUT · ' + edge.from_net;
  if (edge.kind === 'SeqAssign') return 'DFF · ' + (source || edge.from_net);
  return source || edge.kind;
}

export const MAX_TRACE_NODES = 150; // Local cone budget in Contract 4.
export const MAX_TRACE_EDGES = 1000;

export async function traceDependencies(
  daemon: DaemonHandle,
  query: SignalTraceQuery,
  paths: SpanFileResolutionContext | undefined,
  top: string | undefined,
  revision: number,
  readSource: ReadSource,
): Promise<SignalTrace> {
  const candidates = query.instancePath
    ? { paths: [query.instancePath], truncated: false }
    : await findInstances(daemon, await readModuleTree(daemon, paths, top), query.moduleName);
  const location = (span?: RawVeriCoreSpan | null) => span?.file && !span.file.startsWith('<')
    ? createSourceSpan1Based({ ...span, file: canonicalizeSpanFilePath(span.file, paths) }) : undefined;
  const edges: TraceEdge[] = [];
  const instancePaths: string[] = [];
  const readExpression = sourceReader(readSource);
  const drivers = query.direction === 'drivers';
  const tree = query.mode === 'tree';
  const nodes = new Map<string, SchematicNode>();
  const links: ConeSubgraph['edges'] = [];
  const roots = new Map(candidates.paths.map(instance => [instance + '.' + query.signal, instance]));
  type Step = { path: string; via?: TraceEdge; ancestors?: Set<string> };
  const queue: Step[] = [...roots.keys()].map(path => ({ path }));
  const seen = new Set(roots.keys());
  let truncated = candidates.truncated;
  let count = 0;
  for (const { path, via, ancestors } of queue) {
    const symbol = await daemon.request<{ hier_path: string }, ResolvedSymbol>(
      'vericore/hierarchy/resolveSymbol', { hier_path: path },
    );
    const root = roots.get(path);
    if (root) {
      if (!symbol.span && !symbol.drivers?.length && !symbol.loads?.length) continue;
      instancePaths.push(root);
    }
    const outgoing = symbol[query.direction] ?? [];
    if (tree) {
      const node = nodes.get(path);
      nodes.set(path, { id: path, hier_path: path, label: path, kind: 'net_tie', detail: 'Net', ...node,
        span: node?.span ?? location(symbol.span), highlight: root ? 'root_cause' : undefined });
    } else if (via && !outgoing.length) {
      // A chain ending at an external port has no logic inside this design.
      edges.push({ ...via, span: location(symbol.span) ?? via.span });
    }
    for (const edge of outgoing) {
      if (query.mode && ++count > MAX_TRACE_EDGES) { truncated = true; break; }
      const span = location(edge.span);
      const item = {
        from: endpoint(edge.from_hier, edge.from_net, edge.from_msb, edge.from_lsb),
        to: endpoint(edge.to_hier, edge.to_net, edge.to_msb, edge.to_lsb),
        kind: edge.kind, span,
      };
      if (!query.mode) { edges.push(item); continue; }
      const from = edge.from_hier + '.' + edge.from_net;
      const to = edge.to_hier + '.' + edge.to_net;
      const next = drivers ? from : to;
      const source = tree || edge.kind === 'CombAssign' || edge.kind.startsWith('PortBind')
        ? await readExpression(span) : '';
      const wire = isWire(edge, source);
      if (!tree && !wire) { edges.push(item); continue; }
      if ((!seen.has(next) && seen.size >= MAX_TRACE_NODES) || (!tree && (next === path || ancestors?.has(next)))) {
        truncated = true;
        if (!tree) edges.push(item);
        continue;
      }
      if (tree) {
        const dest = nodes.get(to);
        const kind = edge.kind === 'SeqAssign' ? 'seq_flop' : wire ? 'port_feedthrough' : 'comb_op';
        nodes.set(to, { id: to, label: to, hier_path: to, ...dest, kind,
          detail: nodeDetail(edge, source), span: span ?? dest?.span });
        links.push({ id: 'trace-' + links.length, from, to, signal: edge.from_net,
          width: Math.abs(edge.from_msb - edge.from_lsb) + 1 });
        edges.push(item);
      }
      if (!seen.has(next)) {
        seen.add(next);
        queue.push({ path: next, via: item, ancestors: tree ? undefined : new Set(ancestors).add(path) });
      }
    }
  }
  const result = { edges, instancePaths, truncated };
  if (!tree || !links.length) return result;
  const title = (drivers ? 'Driver Tree' : 'Load Tree') + ' · ' + query.signal + (truncated ? ' (partial)' : '');
  return { ...result, graph: { providerId: PROVIDER_ID, revision, title, nodes: [...nodes.values()], edges: links } };
}
