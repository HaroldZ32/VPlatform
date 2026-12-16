import type { ConeSubgraph, SchematicEdge, SchematicNode } from '@vplatform/contracts';

export interface ParsedPortRef {
  readonly nodeId: string;
  readonly portId?: string;
}

/**
 * Resolves `SchematicEdge.from` / `to` endpoints supporting both plain `"nodeId"`
 * and port-qualified `"nodeId:portId"` references even when node IDs contain colons.
 */
export function parsePortRef(ref: string, knownNodeIds: ReadonlySet<string>): ParsedPortRef {
  if (knownNodeIds.has(ref)) {
    return { nodeId: ref };
  }
  const sep = ref.lastIndexOf(':');
  if (sep > 0) {
    const candidateNode = ref.slice(0, sep);
    const candidatePort = ref.slice(sep + 1);
    if (knownNodeIds.has(candidateNode)) {
      return { nodeId: candidateNode, portId: candidatePort || undefined };
    }
    return { nodeId: candidateNode, portId: candidatePort || undefined };
  }
  return { nodeId: ref };
}

export interface CombLoopReport {
  readonly loopNodeIds: ReadonlySet<string>;
  readonly loopEdgeIds: ReadonlySet<string>;
  readonly sccs: ReadonlyArray<ReadonlyArray<string>>;
}

/**
 * Iterative Tarjan strongly-connected-component analysis (`O(V + E)`, zero recursion overflow)
 * detecting combinational cycles (multi-node loops and self-loops) while excluding sequential
 * flip-flop boundaries (`kind === 'seq_flop'`), which legally break combinational paths on a clock
 * edge. Provider-supplied explicit `is_loop_edge` / `loop_member` annotations are always preserved.
 */
export function detectCombLoops(
  nodes: ReadonlyArray<SchematicNode>,
  edges: ReadonlyArray<SchematicEdge>,
): CombLoopReport {
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const knownNodeIds = new Set(nodesById.keys());
  // A cycle through a folded group can involve unrelated member signals.
  const isBoundary = (nodeId: string): boolean => {
    const node = nodesById.get(nodeId);
    return node?.kind === 'seq_flop' || Boolean(node?.groupSize);
  };

  const combNodes = nodes.filter((n) => n.kind !== 'seq_flop');
  const adj = new Map<string, Array<{ to: string; edgeId: string }>>();
  for (const n of combNodes) {
    adj.set(n.id, []);
  }
  const resolvedEdges: Array<{ id: string; from: string; to: string; explicitLoop: boolean }> = [];
  for (const e of edges) {
    const src = parsePortRef(e.from, knownNodeIds).nodeId;
    const dst = parsePortRef(e.to, knownNodeIds).nodeId;
    if (!knownNodeIds.has(src) || !knownNodeIds.has(dst)) continue;
    resolvedEdges.push({ id: e.id, from: src, to: dst, explicitLoop: Boolean(e.is_loop_edge) });
    if (!isBoundary(src) && !isBoundary(dst)) {
      adj.get(src)!.push({ to: dst, edgeId: e.id });
    }
  }

  let nextIndex = 0;
  const indexOf = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const tarjanStack: string[] = [];
  const sccs: string[][] = [];

  interface Frame {
    readonly v: string;
    edgeIdx: number;
  }

  for (const n of combNodes) {
    if (indexOf.has(n.id)) continue;
    const callStack: Frame[] = [{ v: n.id, edgeIdx: 0 }];
    indexOf.set(n.id, nextIndex);
    lowlink.set(n.id, nextIndex);
    nextIndex += 1;
    tarjanStack.push(n.id);
    onStack.add(n.id);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      const outgoing = adj.get(frame.v) ?? [];
      if (frame.edgeIdx < outgoing.length) {
        const w = outgoing[frame.edgeIdx]!.to;
        frame.edgeIdx += 1;
        if (!indexOf.has(w)) {
          indexOf.set(w, nextIndex);
          lowlink.set(w, nextIndex);
          nextIndex += 1;
          tarjanStack.push(w);
          onStack.add(w);
          callStack.push({ v: w, edgeIdx: 0 });
        } else if (onStack.has(w)) {
          lowlink.set(frame.v, Math.min(lowlink.get(frame.v)!, indexOf.get(w)!));
        }
      } else {
        if (lowlink.get(frame.v) === indexOf.get(frame.v)) {
          const component: string[] = [];
          while (tarjanStack.length > 0) {
            const w = tarjanStack.pop()!;
            onStack.delete(w);
            component.push(w);
            if (w === frame.v) break;
          }
          if (component.length > 1) {
            sccs.push(component);
          } else if (component.length === 1) {
            const single = component[0]!;
            const hasSelfLoop = (adj.get(single) ?? []).some((e) => e.to === single);
            if (hasSelfLoop) {
              sccs.push(component);
            }
          }
        }
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1]!;
          lowlink.set(parent.v, Math.min(lowlink.get(parent.v)!, lowlink.get(frame.v)!));
        }
      }
    }
  }

  const loopNodeIds = new Set<string>();
  const sccIdByNode = new Map<string, number>();
  sccs.forEach((comp, idx) => {
    for (const id of comp) {
      loopNodeIds.add(id);
      sccIdByNode.set(id, idx);
    }
  });

  const loopEdgeIds = new Set<string>();
  for (const e of resolvedEdges) {
    const sccFrom = sccIdByNode.get(e.from);
    const sccTo = sccIdByNode.get(e.to);
    if (e.explicitLoop || (sccFrom !== undefined && sccFrom === sccTo)) {
      loopEdgeIds.add(e.id);
      if (e.explicitLoop) {
        loopNodeIds.add(e.from);
        loopNodeIds.add(e.to);
      }
    }
  }

  for (const n of nodes) {
    if (n.highlight === 'loop_member') {
      loopNodeIds.add(n.id);
    }
  }

  return { loopNodeIds, loopEdgeIds, sccs };
}

export type LiveValueState = 'normal' | 'x' | 'z';

/**
 * Classifies Verilog/SystemVerilog live signal strings (e.g. `"8'hA5"`, `"1'bx"`, `"4'b10zz"`,
 * `"0xDEAD"`) without confusing a leading `0x` hex prefix for an unknown `X` bit.
 */
export function classifyLiveValue(raw: string | undefined): LiveValueState {
  if (!raw) return 'normal';
  let digits = raw.trim();
  if (!digits) return 'normal';

  const svRadix = digits.indexOf("'");
  if (svRadix >= 0 && svRadix + 1 < digits.length) {
    let bodyStart = svRadix + 1;
    if (digits[bodyStart] === 's' || digits[bodyStart] === 'S') {
      bodyStart += 1;
    }
    if (bodyStart < digits.length && /[bBoOdDhH]/.test(digits[bodyStart]!)) {
      bodyStart += 1;
    }
    digits = digits.slice(bodyStart);
  } else if (/^0[xXbBoO]/.test(digits)) {
    digits = digits.slice(2);
  }

  if (/[xX?]/.test(digits)) return 'x';
  if (/[zZ]/.test(digits)) return 'z';
  return 'normal';
}

/**
 * Matches an edge against a `hier_path -> liveValue` lookup map emitted by `ctx.waveform`.
 */
export function resolveLiveValueForEdge(
  edge: SchematicEdge,
  nodesById: ReadonlyMap<string, SchematicNode>,
  valuesByHierPath: ReadonlyMap<string, string>,
): string | undefined {
  if (edge.bundleSize || valuesByHierPath.size === 0) return edge.liveValue;
  const known = new Set(nodesById.keys());
  const srcNode = nodesById.get(parsePortRef(edge.from, known).nodeId);
  const dstNode = nodesById.get(parsePortRef(edge.to, known).nodeId);

  const candidates: string[] = [edge.signal];
  if (srcNode?.hier_path) {
    candidates.push(`${srcNode.hier_path}.${edge.signal}`);
    const lastDot = srcNode.hier_path.lastIndexOf('.');
    if (lastDot > 0) {
      candidates.push(`${srcNode.hier_path.slice(0, lastDot)}.${edge.signal}`);
    }
    candidates.push(srcNode.hier_path);
  }
  if (dstNode?.hier_path) {
    candidates.push(`${dstNode.hier_path}.${edge.signal}`);
  }
  candidates.push(edge.id);

  for (const key of candidates) {
    const found = valuesByHierPath.get(key);
    if (found !== undefined) return found;
  }
  return edge.liveValue;
}

export interface GlobalClockResetFilterResult {
  readonly visibleEdges: SchematicEdge[];
  readonly detachedEdgeCount: number;
  readonly inferredClockDomains: ReadonlyMap<string, string>;
  readonly inferredResetDomains: ReadonlyMap<string, string>;
}

/**
 * Identifies global clock/reset distribution wires (`port.role === 'clk' | 'rst'`) so the canvas
 * can render compact per-node clock/reset pill badges instead of full-canvas routing clutter.
 */
export function filterGlobalClockResetEdges(
  graph: ConeSubgraph,
  hideGlobalClockResetWires: boolean,
): GlobalClockResetFilterResult {
  const nodesById = new Map(graph.nodes.map((n) => [n.id, n]));
  const knownIds = new Set(nodesById.keys());
  const inferredClockDomains = new Map<string, string>();
  const inferredResetDomains = new Map<string, string>();

  const visibleEdges: SchematicEdge[] = [];
  let detachedEdgeCount = 0;

  for (const edge of graph.edges) {
    const srcRef = parsePortRef(edge.from, knownIds);
    const dstRef = parsePortRef(edge.to, knownIds);
    const dstNode = nodesById.get(dstRef.nodeId);
    const dstPort =
      dstNode?.ports && dstRef.portId
        ? dstNode.ports.find((p) => p.id === dstRef.portId || p.name === dstRef.portId)
        : undefined;
    const srcNode = nodesById.get(srcRef.nodeId);
    const srcPort =
      srcNode?.ports && srcRef.portId
        ? srcNode.ports.find((p) => p.id === srcRef.portId || p.name === srcRef.portId)
        : undefined;

    const role = edge.role ?? dstPort?.role ?? srcPort?.role;
    const isGlobalClkRst = role === 'clk' || role === 'rst';

    if (dstNode && role === 'clk' && !dstNode.clockDomain && !inferredClockDomains.has(dstNode.id)) {
      inferredClockDomains.set(dstNode.id, edge.signal);
    }
    if (dstNode && role === 'rst' && !dstNode.resetDomain && !inferredResetDomains.has(dstNode.id)) {
      inferredResetDomains.set(dstNode.id, edge.signal);
    }

    if (hideGlobalClockResetWires && isGlobalClkRst && !edge.is_loop_edge) {
      detachedEdgeCount += 1;
      continue;
    }
    visibleEdges.push(edge);
  }

  return {
    visibleEdges,
    detachedEdgeCount,
    inferredClockDomains,
    inferredResetDomains,
  };
}
