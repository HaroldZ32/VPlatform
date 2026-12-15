import type {
  ConeSubgraph,
  SchematicEdge,
  SchematicNode,
  SchematicNodeKind,
} from '@vplatform/contracts';
import {
  classifyLiveValue,
  detectCombLoops,
  filterGlobalClockResetEdges,
  parsePortRef,
  resolveLiveValueForEdge,
  type LiveValueState,
} from './graphModel.js';
import type { BBox, Point2D } from './spatialIndex.js';

export interface NodeAnchorCoord {
  readonly x: number;
  readonly y: number;
}

export interface LayoutPort {
  readonly id: string;
  readonly name: string;
  readonly dir: 'in' | 'out' | 'inout';
  readonly width: number;
  readonly role?: 'clk' | 'rst' | 'data';
  readonly x: number;
  readonly y: number;
}

export interface LayoutNode {
  readonly id: string;
  readonly node: SchematicNode;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rank: number;
  readonly anchored: boolean;
  readonly isLoopMember: boolean;
  readonly clockDomain?: string;
  readonly resetDomain?: string;
  readonly ports: ReadonlyArray<LayoutPort>;
}

export interface LayoutEdge {
  readonly id: string;
  readonly edge: SchematicEdge;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly fromPortId?: string;
  readonly toPortId?: string;
  readonly points: ReadonlyArray<Point2D>;
  readonly bbox: BBox;
  readonly labelPoint: Point2D;
  readonly isLoopEdge: boolean;
  readonly liveValue?: string;
  readonly liveValueState: LiveValueState;
}

export interface SchematicLayoutOptions {
  /** Existing node positions preserved verbatim during incremental fan-in / fan-out expansion. */
  readonly anchors?: ReadonlyMap<string, NodeAnchorCoord>;
  /** Horizontal gap between topological layers in px (defaults to 84). */
  readonly layerGap?: number;
  /** Vertical gap between sibling nodes in px (defaults to 28). */
  readonly nodeGap?: number;
  /** Replace global `clk`/`rst` fanout wires with compact node domain badges (defaults to true). */
  readonly hideGlobalClockResetWires?: boolean;
  /** Live waveform values keyed by hierarchical path / signal name. */
  readonly liveValues?: ReadonlyMap<string, string>;
  /** Contract 4 local-cone soft cap to guard against full-chip graph dumps (defaults to 250). */
  readonly maxNodesSoftCap?: number;
}

export interface SchematicLayoutResult {
  readonly moduleName?: string;
  readonly providerId: string;
  readonly revision: number;
  readonly diagnosticId?: string;
  readonly ruleId?: string;
  readonly nodes: ReadonlyArray<LayoutNode>;
  readonly edges: ReadonlyArray<LayoutEdge>;
  readonly bounds: BBox;
  readonly loopNodeCount: number;
  readonly loopEdgeCount: number;
  readonly detachedClockResetEdgeCount: number;
  readonly capped: boolean;
  readonly originalNodeCount: number;
  readonly layoutDurationMs: number;
}

export interface SchematicLayoutRunner {
  compute(graph: ConeSubgraph, opts?: SchematicLayoutOptions): Promise<SchematicLayoutResult>;
  dispose(): void;
}

const DEFAULT_LAYER_GAP = 84;
const DEFAULT_NODE_GAP = 28;
const DEFAULT_MAX_NODES_SOFT_CAP = 250;
const PORT_ROW_HEIGHT = 18;
const HEADER_HEIGHT = 26;
const BADGE_FOOTER_HEIGHT = 16;

function estimateNodeSize(
  node: SchematicNode,
  hasDomainBadge: boolean,
): { width: number; height: number } {
  const ports = node.ports ?? [];
  const inCount = ports.filter((p) => p.dir === 'in').length;
  const outCount = ports.filter((p) => p.dir !== 'in').length;
  const portRows = Math.max(inCount, outCount);

  const labelChars = Math.max(node.label.length, 6);
  const maxInName = ports
    .filter((p) => p.dir === 'in')
    .reduce((m, p) => Math.max(m, p.name.length + (p.width > 1 ? 4 : 0)), 0);
  const maxOutName = ports
    .filter((p) => p.dir !== 'in')
    .reduce((m, p) => Math.max(m, p.name.length + (p.width > 1 ? 4 : 0)), 0);

  const kindMinWidth: Record<SchematicNodeKind, number> = {
    module_box: 164,
    blackbox_cell: 152,
    seq_flop: 132,
    latch: 132,
    comb_op: 112,
    port_feedthrough: 118,
    bus_bundle: 124,
    net_tie: 96,
  };

  const width = Math.max(
    kindMinWidth[node.kind] ?? 120,
    node.detail ? Math.min(300, Math.max(node.label.length, node.detail.length) * 8.5 + 20) : 0,
    Math.min(300, Math.max(labelChars * 7.5 + 32, (maxInName + maxOutName) * 6.8 + 44)),
  );

  const baseHeight = !node.detail && (node.kind === 'net_tie' || node.kind === 'port_feedthrough') ? 38 : 54;
  const portsHeight = portRows > 0 ? HEADER_HEIGHT + portRows * PORT_ROW_HEIGHT + 10 : baseHeight;
  const height = Math.max(baseHeight, portsHeight) + (hasDomainBadge ? BADGE_FOOTER_HEIGHT : 0);
  return { width: Math.round(width), height: Math.round(height) };
}

function buildLayoutPorts(
  node: SchematicNode,
  x: number,
  y: number,
  width: number,
  height: number,
  hasDomainBadge: boolean,
): LayoutPort[] {
  const ports = node.ports ?? [];
  if (ports.length === 0) return [];
  const inPorts = ports.filter((p) => p.dir === 'in');
  const outPorts = ports.filter((p) => p.dir !== 'in');
  const usableTop = y + HEADER_HEIGHT + 4;
  const usableBottom = y + height - (hasDomainBadge ? BADGE_FOOTER_HEIGHT + 4 : 6);
  const span = Math.max(PORT_ROW_HEIGHT, usableBottom - usableTop);

  const placed: LayoutPort[] = [];
  inPorts.forEach((p, idx) => {
    const py =
      inPorts.length === 1
        ? usableTop + span * 0.5
        : usableTop + ((idx + 0.5) / inPorts.length) * span;
    placed.push({ ...p, x, y: Math.round(py) });
  });
  outPorts.forEach((p, idx) => {
    const py =
      outPorts.length === 1
        ? usableTop + span * 0.5
        : usableTop + ((idx + 0.5) / outPorts.length) * span;
    placed.push({ ...p, x: x + width, y: Math.round(py) });
  });
  return placed;
}

interface ResolvedEdgeRef {
  readonly edge: SchematicEdge;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly fromPortId?: string;
  readonly toPortId?: string;
  readonly isLoopEdge: boolean;
}

/**
 * Breaks directed cycles iteratively via DFS so topological layering always terminates on cyclic
 * `CombLoop` subgraphs while preserving true hardware edge orientation for routing & arrows.
 */
function findFeedbackEdges(
  nodeIds: ReadonlyArray<string>,
  edges: ReadonlyArray<ResolvedEdgeRef>,
): Set<string> {
  const adj = new Map<string, Array<{ to: string; edgeId: string }>>();
  for (const id of nodeIds) adj.set(id, []);
  for (const e of edges) {
    if (e.fromNodeId === e.toNodeId) continue;
    adj.get(e.fromNodeId)?.push({ to: e.toNodeId, edgeId: e.edge.id });
  }

  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const feedback = new Set<string>();
  for (const e of edges) {
    if (e.fromNodeId === e.toNodeId) {
      feedback.add(e.edge.id);
    }
  }

  for (const start of nodeIds) {
    if ((state.get(start) ?? 0) !== 0) continue;
    const stack: Array<{ v: string; idx: number }> = [{ v: start, idx: 0 }];
    state.set(start, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const outs = adj.get(top.v) ?? [];
      if (top.idx < outs.length) {
        const next = outs[top.idx]!;
        top.idx += 1;
        const st = state.get(next.to) ?? 0;
        if (st === 1) {
          feedback.add(next.edgeId);
        } else if (st === 0) {
          state.set(next.to, 1);
          stack.push({ v: next.to, idx: 0 });
        }
      } else {
        state.set(top.v, 2);
        stack.pop();
      }
    }
  }
  return feedback;
}

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  padX: number,
  padY: number,
): boolean {
  return (
    ax - padX < bx + bw &&
    ax + aw + padX > bx &&
    ay - padY < by + bh &&
    ay + ah + padY > by
  );
}

function resolveCollisionY(
  x: number,
  desiredY: number,
  width: number,
  height: number,
  fixedBoxes: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
  padX: number,
  padY: number,
): number {
  const overlapsAny = (candidateY: number): boolean =>
    fixedBoxes.some((b) => rectsOverlap(x, candidateY, width, height, b.x, b.y, b.width, b.height, padX, padY));

  if (!overlapsAny(desiredY)) {
    return Math.round(desiredY);
  }
  const step = Math.max(16, Math.round(height * 0.5 + padY));
  for (let k = 1; k <= 200; k += 1) {
    const down = desiredY + k * step;
    if (!overlapsAny(down)) return Math.round(down);
    const up = desiredY - k * step;
    if (!overlapsAny(up)) return Math.round(up);
  }
  const maxY = fixedBoxes.reduce((m, b) => Math.max(m, b.y + b.height), desiredY);
  return Math.round(maxY + padY * 2);
}

function computeFreshPositions(
  nodes: ReadonlyArray<SchematicNode>,
  sizes: ReadonlyMap<string, { width: number; height: number }>,
  resolvedEdges: ReadonlyArray<ResolvedEdgeRef>,
  layerGap: number,
  nodeGap: number,
): { positions: Map<string, { x: number; y: number; rank: number }> } {
  const nodeIds = nodes.map((n) => n.id);
  const feedback = findFeedbackEdges(nodeIds, resolvedEdges);

  const dagOut = new Map<string, string[]>();
  const dagIn = new Map<string, string[]>();
  const inDeg = new Map<string, number>();
  for (const id of nodeIds) {
    dagOut.set(id, []);
    dagIn.set(id, []);
    inDeg.set(id, 0);
  }

  for (const e of resolvedEdges) {
    if (e.fromNodeId === e.toNodeId) continue;
    // Reverse feedback edges ONLY in the temporary DAG used for rank assignment.
    const u = feedback.has(e.edge.id) ? e.toNodeId : e.fromNodeId;
    const v = feedback.has(e.edge.id) ? e.fromNodeId : e.toNodeId;
    dagOut.get(u)!.push(v);
    dagIn.get(v)!.push(u);
    inDeg.set(v, (inDeg.get(v) ?? 0) + 1);
  }

  // Kahn longest-path layering.
  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((inDeg.get(n.id) ?? 0) === 0) {
      rank.set(n.id, 0);
      queue.push(n.id);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    const ru = rank.get(u) ?? 0;
    for (const v of dagOut.get(u) ?? []) {
      rank.set(v, Math.max(rank.get(v) ?? 0, ru + 1));
      const nextDeg = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg === 0) {
        queue.push(v);
      }
    }
  }
  for (const n of nodes) {
    if (!rank.has(n.id)) rank.set(n.id, 0);
  }

  // Group into layers.
  let maxRank = 0;
  for (const r of rank.values()) {
    if (r > maxRank) maxRank = r;
  }
  const layers: string[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const n of nodes) {
    layers[rank.get(n.id) ?? 0]!.push(n.id);
  }

  // 4-pass forward/backward barycenter sweep to reduce wire crossings.
  const orderInLayer = new Map<string, number>();
  const refreshOrder = () => {
    for (const layer of layers) {
      layer.forEach((id, idx) => orderInLayer.set(id, idx));
    }
  };
  refreshOrder();

  for (let pass = 0; pass < 4; pass += 1) {
    // Forward pass (rank 1 -> maxRank)
    for (let r = 1; r <= maxRank; r += 1) {
      const layer = layers[r]!;
      layer.sort((a, b) => {
        const predA = dagIn.get(a) ?? [];
        const predB = dagIn.get(b) ?? [];
        const baryA =
          predA.length > 0
            ? predA.reduce((s, p) => s + (orderInLayer.get(p) ?? 0), 0) / predA.length
            : (orderInLayer.get(a) ?? 0);
        const baryB =
          predB.length > 0
            ? predB.reduce((s, p) => s + (orderInLayer.get(p) ?? 0), 0) / predB.length
            : (orderInLayer.get(b) ?? 0);
        if (baryA !== baryB) return baryA - baryB;
        return a.localeCompare(b);
      });
      layer.forEach((id, idx) => orderInLayer.set(id, idx));
    }
    // Backward pass (rank maxRank-1 -> 0)
    for (let r = maxRank - 1; r >= 0; r -= 1) {
      const layer = layers[r]!;
      layer.sort((a, b) => {
        const succA = dagOut.get(a) ?? [];
        const succB = dagOut.get(b) ?? [];
        const baryA =
          succA.length > 0
            ? succA.reduce((s, p) => s + (orderInLayer.get(p) ?? 0), 0) / succA.length
            : (orderInLayer.get(a) ?? 0);
        const baryB =
          succB.length > 0
            ? succB.reduce((s, p) => s + (orderInLayer.get(p) ?? 0), 0) / succB.length
            : (orderInLayer.get(b) ?? 0);
        if (baryA !== baryB) return baryA - baryB;
        return a.localeCompare(b);
      });
      layer.forEach((id, idx) => orderInLayer.set(id, idx));
    }
  }

  // Assign deterministic (x, y) coordinates centered per layer.
  const layerHeights = layers.map((layer) => {
    if (layer.length === 0) return 0;
    return (
      layer.reduce((sum, id) => sum + (sizes.get(id)?.height ?? 54), 0) +
      (layer.length - 1) * nodeGap
    );
  });
  const maxLayerHeight = Math.max(...layerHeights, 0);

  const positions = new Map<string, { x: number; y: number; rank: number }>();
  let cursorX = 36;
  for (let r = 0; r <= maxRank; r += 1) {
    const layer = layers[r]!;
    if (layer.length === 0) continue;
    const colWidth = layer.reduce((m, id) => Math.max(m, sizes.get(id)?.width ?? 120), 0);
    let cursorY = 36 + Math.round((maxLayerHeight - layerHeights[r]!) * 0.5);
    for (const id of layer) {
      const sz = sizes.get(id)!;
      const centeredX = cursorX + Math.round((colWidth - sz.width) * 0.5);
      positions.set(id, { x: centeredX, y: cursorY, rank: r });
      cursorY += sz.height + nodeGap;
    }
    cursorX += colWidth + layerGap;
  }

  return { positions };
}

function computeAnchoredPositions(
  nodes: ReadonlyArray<SchematicNode>,
  sizes: ReadonlyMap<string, { width: number; height: number }>,
  resolvedEdges: ReadonlyArray<ResolvedEdgeRef>,
  anchors: ReadonlyMap<string, NodeAnchorCoord>,
  layerGap: number,
  nodeGap: number,
): Map<string, { x: number; y: number; rank: number; anchored: boolean }> {
  const placed = new Map<string, { x: number; y: number; rank: number; anchored: boolean }>();
  const fixedBoxes: Array<{ x: number; y: number; width: number; height: number }> = [];

  // Step 1: lock every previously laid-out node to its EXACT anchor (0 px drift!).
  for (const n of nodes) {
    const anchor = anchors.get(n.id);
    if (!anchor) continue;
    const sz = sizes.get(n.id)!;
    placed.set(n.id, { x: anchor.x, y: anchor.y, rank: 0, anchored: true });
    fixedBoxes.push({ x: anchor.x, y: anchor.y, width: sz.width, height: sz.height });
  }

  // Adjacency for wave-based placement of newly added fan-in / fan-out nodes.
  const outNeighbors = new Map<string, string[]>();
  const inNeighbors = new Map<string, string[]>();
  for (const n of nodes) {
    outNeighbors.set(n.id, []);
    inNeighbors.set(n.id, []);
  }
  for (const e of resolvedEdges) {
    outNeighbors.get(e.fromNodeId)?.push(e.toNodeId);
    inNeighbors.get(e.toNodeId)?.push(e.fromNodeId);
  }

  const unplaced = nodes.filter((n) => !placed.has(n.id));
  const padX = Math.max(16, Math.round(layerGap * 0.25));
  const padY = Math.max(12, Math.round(nodeGap * 0.6));

  // Step 2: iteratively expand outward from anchored frontier so multi-hop fan-in/fan-out chains
  // form clean columns left/right of their target/source anchors with zero box overlap.
  let progress = true;
  while (progress) {
    progress = false;
    for (const n of unplaced) {
      if (placed.has(n.id)) continue;
      const sz = sizes.get(n.id)!;
      const placedTargets = (outNeighbors.get(n.id) ?? [])
        .map((id) => ({ id, pos: placed.get(id), sz: sizes.get(id) }))
        .filter((x): x is { id: string; pos: { x: number; y: number; rank: number; anchored: boolean }; sz: { width: number; height: number } } =>
          Boolean(x.pos && x.sz),
        );
      const placedSources = (inNeighbors.get(n.id) ?? [])
        .map((id) => ({ id, pos: placed.get(id), sz: sizes.get(id) }))
        .filter((x): x is { id: string; pos: { x: number; y: number; rank: number; anchored: boolean }; sz: { width: number; height: number } } =>
          Boolean(x.pos && x.sz),
        );

      if (placedTargets.length === 0 && placedSources.length === 0) continue;

      let targetX: number;
      let targetY: number;
      if (placedTargets.length > 0 && placedSources.length > 0) {
        const rightOfSources = Math.max(...placedSources.map((s) => s.pos.x + s.sz.width));
        const leftOfTargets = Math.min(...placedTargets.map((t) => t.pos.x));
        targetX = Math.round((rightOfSources + leftOfTargets - sz.width) * 0.5);
        const all = [...placedSources, ...placedTargets];
        targetY =
          all.reduce((sum, item) => sum + item.pos.y + item.sz.height * 0.5, 0) / all.length -
          sz.height * 0.5;
      } else if (placedTargets.length > 0) {
        // Fan-in node: place one column LEFT of its earliest placed target.
        const minTargetX = Math.min(...placedTargets.map((t) => t.pos.x));
        targetX = Math.round(minTargetX - sz.width - layerGap);
        targetY =
          placedTargets.reduce((sum, t) => sum + t.pos.y + t.sz.height * 0.5, 0) /
            placedTargets.length -
          sz.height * 0.5;
      } else {
        // Fan-out node: place one column RIGHT of its rightmost placed driver.
        const maxSourceRight = Math.max(...placedSources.map((s) => s.pos.x + s.sz.width));
        targetX = Math.round(maxSourceRight + layerGap);
        targetY =
          placedSources.reduce((sum, s) => sum + s.pos.y + s.sz.height * 0.5, 0) /
            placedSources.length -
          sz.height * 0.5;
      }

      const finalY = resolveCollisionY(targetX, targetY, sz.width, sz.height, fixedBoxes, padX, padY);
      placed.set(n.id, { x: targetX, y: finalY, rank: 0, anchored: false });
      fixedBoxes.push({ x: targetX, y: finalY, width: sz.width, height: sz.height });
      progress = true;
    }
  }

  // Step 3: any disconnected newly added nodes go cleanly below the existing bounding box.
  const baseLeft = fixedBoxes.length > 0 ? Math.min(...fixedBoxes.map((b) => b.x)) : 36;
  let bottomY = fixedBoxes.length > 0 ? Math.max(...fixedBoxes.map((b) => b.y + b.height)) + nodeGap : 36;
  for (const n of unplaced) {
    if (placed.has(n.id)) continue;
    const sz = sizes.get(n.id)!;
    const finalY = resolveCollisionY(baseLeft, bottomY, sz.width, sz.height, fixedBoxes, padX, padY);
    placed.set(n.id, { x: baseLeft, y: finalY, rank: 0, anchored: false });
    fixedBoxes.push({ x: baseLeft, y: finalY, width: sz.width, height: sz.height });
    bottomY = finalY + sz.height + nodeGap;
  }

  // Derive approximate horizontal column ranks from X coordinate ordering.
  const distinctXs = Array.from(new Set(Array.from(placed.values()).map((p) => p.x))).sort(
    (a, b) => a - b,
  );
  const rankByX = new Map(distinctXs.map((x, idx) => [x, idx]));
  for (const [id, pos] of placed.entries()) {
    placed.set(id, { ...pos, rank: rankByX.get(pos.x) ?? 0 });
  }
  return placed;
}

function resolvePinPoint(
  node: LayoutNode,
  portId: string | undefined,
  side: 'left' | 'right',
  fallbackIndex: number,
  fallbackTotal: number,
  signal?: string,
): Point2D {
  if (portId && node.ports.length > 0) {
    const exact = node.ports.find((p) => p.id === portId || p.name === portId);
    if (exact) {
      return { x: exact.x, y: exact.y };
    }
  }
  if (node.ports.length > 0) {
    const sidePorts = node.ports.filter((p) => (side === 'left' ? p.dir === 'in' : p.dir !== 'in'));
    if (sidePorts.length > 0) {
      const picked = sidePorts[fallbackIndex % sidePorts.length]!;
      return { x: picked.x, y: picked.y };
    }
  }
  const x = side === 'left' ? node.x : node.x + node.width;
  // The implicit DFF clock connects to the chevron, with data pins above it.
  if (side === 'left' && node.node.kind === 'seq_flop' && !node.ports.length) {
    const offset = signal && node.clockDomain === signal
      ? node.height - 9
      : Math.round((fallbackIndex + 1) * (node.height - 18) / (fallbackTotal + 1));
    return { x, y: node.y + offset };
  }
  if (node.node.kind === 'port_feedthrough') {
    return { x, y: Math.round(node.y + node.height / 2) };
  }
  const top = node.y + HEADER_HEIGHT + 4;
  const bottom = node.y + node.height - 6;
  const span = Math.max(8, bottom - top);
  const y =
    fallbackTotal <= 1
      ? Math.round(node.y + node.height * 0.5)
      : Math.round(top + ((fallbackIndex + 0.5) / fallbackTotal) * span);
  return { x, y };
}

function polylineBBox(points: ReadonlyArray<Point2D>): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

function orthogonalSegmentHitsNode(a: Point2D, b: Point2D, node: LayoutNode, pad: number): boolean {
  const left = node.x - pad;
  const right = node.x + node.width + pad;
  const top = node.y - pad;
  const bottom = node.y + node.height + pad;
  if (a.y === b.y) {
    const minX = Math.min(a.x, b.x);
    const maxX = Math.max(a.x, b.x);
    return a.y >= top && a.y <= bottom && maxX >= left && minX <= right;
  }
  if (a.x === b.x) {
    const minY = Math.min(a.y, b.y);
    const maxY = Math.max(a.y, b.y);
    return a.x >= left && a.x <= right && maxY >= top && minY <= bottom;
  }
  return false;
}

function findBlockingNodes(
  points: ReadonlyArray<Point2D>,
  nodes: ReadonlyArray<LayoutNode>,
  fromNodeId: string,
  toNodeId: string,
  pad = 4,
): LayoutNode[] {
  const blockers: LayoutNode[] = [];
  for (const node of nodes) {
    if (node.id === fromNodeId || node.id === toNodeId) continue;
    for (let i = 0; i < points.length - 1; i += 1) {
      if (orthogonalSegmentHitsNode(points[i]!, points[i + 1]!, node, pad)) {
        blockers.push(node);
        break;
      }
    }
  }
  return blockers;
}

/**
 * Computes a deterministic, 100% MIT anchored layered schematic layout with orthogonal Manhattan
 * channel routing, `CombLoop` cycle highlighting, wide-bus & live-value metadata, and strict
 * zero-drift anchoring for incremental fan-in/fan-out expansion.
 */
export function computeSchematicLayout(
  graph: ConeSubgraph,
  opts: SchematicLayoutOptions = {},
): SchematicLayoutResult {
  const started = performance.now();
  const layerGap = Math.max(40, opts.layerGap ?? DEFAULT_LAYER_GAP);
  const nodeGap = Math.max(12, opts.nodeGap ?? DEFAULT_NODE_GAP);
  const hideClkRst = opts.hideGlobalClockResetWires ?? true;
  const softCap = Math.max(10, opts.maxNodesSoftCap ?? DEFAULT_MAX_NODES_SOFT_CAP);

  const originalNodeCount = graph.nodes.length;
  const capped = originalNodeCount > softCap;
  const activeNodes = capped ? graph.nodes.slice(0, softCap) : graph.nodes;
  const activeNodeIds = new Set(activeNodes.map((n) => n.id));
  const nodesById = new Map(activeNodes.map((n) => [n.id, n]));

  const cappedGraph: ConeSubgraph = {
    ...graph,
    nodes: activeNodes,
    edges: graph.edges.filter((e) => {
      const s = parsePortRef(e.from, activeNodeIds).nodeId;
      const d = parsePortRef(e.to, activeNodeIds).nodeId;
      return activeNodeIds.has(s) && activeNodeIds.has(d);
    }),
  };

  const clkRstFilter = filterGlobalClockResetEdges(cappedGraph, hideClkRst);
  const loopReport = detectCombLoops(cappedGraph.nodes, clkRstFilter.visibleEdges);

  const resolvedEdges: ResolvedEdgeRef[] = clkRstFilter.visibleEdges
    .map((edge) => {
      const src = parsePortRef(edge.from, activeNodeIds);
      const dst = parsePortRef(edge.to, activeNodeIds);
      return {
        edge,
        fromNodeId: src.nodeId,
        toNodeId: dst.nodeId,
        fromPortId: src.portId,
        toPortId: dst.portId,
        isLoopEdge: loopReport.loopEdgeIds.has(edge.id),
      };
    })
    .filter((e) => activeNodeIds.has(e.fromNodeId) && activeNodeIds.has(e.toNodeId));

  const sizes = new Map<string, { width: number; height: number }>();
  for (const n of activeNodes) {
    const hasBadge = Boolean(
      n.clockDomain ||
        n.resetDomain ||
        clkRstFilter.inferredClockDomains.has(n.id) ||
        clkRstFilter.inferredResetDomains.has(n.id),
    );
    sizes.set(n.id, estimateNodeSize(n, hasBadge));
  }

  const anchors = opts.anchors;
  const hasUsableAnchor = Boolean(
    anchors && anchors.size > 0 && activeNodes.some((n) => anchors.has(n.id)),
  );

  const placedMap = new Map<string, { x: number; y: number; rank: number; anchored: boolean }>();
  if (hasUsableAnchor && anchors) {
    for (const [id, pos] of computeAnchoredPositions(
      activeNodes,
      sizes,
      resolvedEdges,
      anchors,
      layerGap,
      nodeGap,
    )) {
      placedMap.set(id, pos);
    }
  } else {
    const { positions } = computeFreshPositions(activeNodes, sizes, resolvedEdges, layerGap, nodeGap);
    for (const [id, pos] of positions) {
      placedMap.set(id, { ...pos, anchored: false });
    }
  }

  const layoutNodes: LayoutNode[] = activeNodes.map((n) => {
    const pos = placedMap.get(n.id) ?? { x: 36, y: 36, rank: 0, anchored: false };
    const sz = sizes.get(n.id)!;
    const clockDomain = n.clockDomain ?? clkRstFilter.inferredClockDomains.get(n.id);
    const resetDomain = n.resetDomain ?? clkRstFilter.inferredResetDomains.get(n.id);
    const hasBadge = Boolean(clockDomain || resetDomain);
    return {
      id: n.id,
      node: n,
      x: pos.x,
      y: pos.y,
      width: sz.width,
      height: sz.height,
      rank: pos.rank,
      anchored: pos.anchored,
      isLoopMember: loopReport.loopNodeIds.has(n.id),
      clockDomain,
      resetDomain,
      ports: buildLayoutPorts(n, pos.x, pos.y, sz.width, sz.height, hasBadge),
    };
  });
  const layoutNodeById = new Map(layoutNodes.map((n) => [n.id, n]));

  // Count fallback port slot indices per node side.
  const outTotals = new Map<string, number>();
  const inTotals = new Map<string, number>();
  for (const e of resolvedEdges) {
    outTotals.set(e.fromNodeId, (outTotals.get(e.fromNodeId) ?? 0) + 1);
    inTotals.set(e.toNodeId, (inTotals.get(e.toNodeId) ?? 0) + 1);
  }
  const outCursor = new Map<string, number>();
  const inCursor = new Map<string, number>();

  // Gutter track allocator so parallel forward edges stay cleanly separated.
  const gutterCounts = new Map<string, number>();
  const gutterIndices = new Map<string, number>();
  for (const e of resolvedEdges) {
    const s = layoutNodeById.get(e.fromNodeId)!;
    const d = layoutNodeById.get(e.toNodeId)!;
    const key = `${s.rank}->${d.rank}`;
    gutterCounts.set(key, (gutterCounts.get(key) ?? 0) + 1);
  }

  const liveMap = opts.liveValues ?? new Map<string, string>();
  let loopLaneCounter = 0;
  let bypassLaneCounter = 0;

  const layoutEdges: LayoutEdge[] = resolvedEdges.map((e) => {
    const srcNode = layoutNodeById.get(e.fromNodeId)!;
    const dstNode = layoutNodeById.get(e.toNodeId)!;
    const srcIdx = outCursor.get(e.fromNodeId) ?? 0;
    outCursor.set(e.fromNodeId, srcIdx + 1);
    const dstIdx = inCursor.get(e.toNodeId) ?? 0;
    inCursor.set(e.toNodeId, dstIdx + 1);

    const srcPin = resolvePinPoint(
      srcNode,
      e.fromPortId,
      'right',
      srcIdx,
      outTotals.get(e.fromNodeId) ?? 1,
    );
    const dstCount = inTotals.get(e.toNodeId) ?? 1;
    const dstPin = resolvePinPoint(dstNode, e.toPortId, 'left', dstIdx, dstCount, e.edge.signal);

    const isForward = dstPin.x >= srcPin.x + 20 && e.fromNodeId !== e.toNodeId;
    let points: Point2D[];
    let labelPoint: Point2D;

    if (isForward) {
      const gutterKey = `${srcNode.rank}->${dstNode.rank}`;
      const totalInGutter = gutterCounts.get(gutterKey) ?? 1;
      const trackIdx = gutterIndices.get(gutterKey) ?? 0;
      gutterIndices.set(gutterKey, trackIdx + 1);

      const gutterSpan = dstPin.x - srcPin.x;
      const margin = Math.min(18, gutterSpan * 0.2);
      const usable = Math.max(4, gutterSpan - margin * 2);
      const frac = totalInGutter === 1 ? 0.5 : (trackIdx + 0.5) / totalInGutter;
      const midX = Math.round(srcPin.x + margin + frac * usable);

      const candidatePoints: Point2D[] =
        srcPin.y === dstPin.y
          ? [srcPin, dstPin]
          : [srcPin, { x: midX, y: srcPin.y }, { x: midX, y: dstPin.y }, dstPin];

      const blockers = findBlockingNodes(candidatePoints, layoutNodes, e.fromNodeId, e.toNodeId);
      if (blockers.length === 0) {
        points = candidatePoints;
        labelPoint = {
          x: Math.round((srcPin.x + midX) * 0.5),
          y: srcPin.y - 6,
        };
      } else {
        // Layer-skipping or obstructed forward edge: allocate a dedicated orthogonal bypass lane
        // above or below all intermediate nodes spanning `(srcPin.x, dstPin.x)`.
        const laneIdx = bypassLaneCounter++;
        const stub = Math.min(layerGap * 0.45, 8 + (laneIdx % 4) * 4);
        const exitX = Math.round(srcPin.x + stub);
        const entryX = Math.round(dstPin.x - stub);
        const spanningNodes = layoutNodes.filter(
          (n) =>
            n.id !== e.fromNodeId &&
            n.id !== e.toNodeId &&
            n.x + n.width + 6 >= exitX &&
            n.x - 6 <= entryX,
        );
        const obs = spanningNodes.length > 0 ? spanningNodes : blockers;
        const minObsY = Math.min(...obs.map((n) => n.y), srcNode.y, dstNode.y);
        const maxObsY = Math.max(
          ...obs.map((n) => n.y + n.height),
          srcNode.y + srcNode.height,
          dstNode.y + dstNode.height,
        );
        const preferAbove = laneIdx % 2 === 0;
        const laneOffset = 18 + Math.floor(laneIdx / 2) * 14;
        let bypassY = Math.round(preferAbove ? minObsY - laneOffset : maxObsY + laneOffset);

        const buildBypass = (y: number): Point2D[] => [
          srcPin,
          { x: exitX, y: srcPin.y },
          { x: exitX, y },
          { x: entryX, y },
          { x: entryX, y: dstPin.y },
          dstPin,
        ];

        let routed = buildBypass(bypassY);
        for (let step = 1; step <= 16; step += 1) {
          if (findBlockingNodes(routed, layoutNodes, e.fromNodeId, e.toNodeId).length === 0) {
            break;
          }
          bypassY = Math.round(
            preferAbove ? minObsY - laneOffset - step * 16 : maxObsY + laneOffset + step * 16,
          );
          routed = buildBypass(bypassY);
        }

        points = routed;
        labelPoint = {
          x: Math.round((exitX + entryX) * 0.5),
          y: bypassY - 6,
        };
      }
    } else {
      // Backward, same-column, self-loop, or CombLoop feedback arc: route cleanly outside node boxes.
      const laneIdx = loopLaneCounter++;
      const stub = 20 + (laneIdx % 4) * 8;
      const routeAbove = laneIdx % 2 === 0;
      const topClearance = Math.min(srcNode.y, dstNode.y) - (22 + Math.floor(laneIdx / 2) * 16);
      const bottomClearance =
        Math.max(srcNode.y + srcNode.height, dstNode.y + dstNode.height) +
        (22 + Math.floor(laneIdx / 2) * 16);
      const laneY = Math.round(routeAbove ? topClearance : bottomClearance);
      const exitX = Math.round(srcPin.x + stub);
      const entryX = Math.round(dstPin.x - stub);
      points = [
        srcPin,
        { x: exitX, y: srcPin.y },
        { x: exitX, y: laneY },
        { x: entryX, y: laneY },
        { x: entryX, y: dstPin.y },
        dstPin,
      ];
      labelPoint = {
        x: Math.round((exitX + entryX) * 0.5),
        y: laneY - 6,
      };
    }

    const liveValue = resolveLiveValueForEdge(e.edge, nodesById, liveMap);
    return {
      id: e.edge.id,
      edge: e.edge,
      fromNodeId: e.fromNodeId,
      toNodeId: e.toNodeId,
      fromPortId: e.fromPortId,
      toPortId: e.toPortId,
      points,
      bbox: polylineBBox(points),
      labelPoint,
      isLoopEdge: e.isLoopEdge,
      liveValue,
      liveValueState: classifyLiveValue(liveValue),
    };
  });

  // Compute overall scene bounding box.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of layoutNodes) {
    if (n.x < minX) minX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.x + n.width > maxX) maxX = n.x + n.width;
    if (n.y + n.height > maxY) maxY = n.y + n.height;
  }
  for (const e of layoutEdges) {
    if (e.bbox.minX < minX) minX = e.bbox.minX;
    if (e.bbox.minY < minY) minY = e.bbox.minY;
    if (e.bbox.maxX > maxX) maxX = e.bbox.maxX;
    if (e.bbox.maxY > maxY) maxY = e.bbox.maxY;
  }
  const bounds: BBox =
    minX === Infinity
      ? { minX: 0, minY: 0, maxX: 400, maxY: 240 }
      : { minX: minX - 24, minY: minY - 24, maxX: maxX + 24, maxY: maxY + 24 };

  return {
    providerId: graph.providerId,
    moduleName: graph.moduleName,
    revision: graph.revision,
    diagnosticId: graph.diagnostic_id,
    ruleId: graph.rule_id,
    nodes: layoutNodes,
    edges: layoutEdges,
    bounds,
    loopNodeCount: loopReport.loopNodeIds.size,
    loopEdgeCount: loopReport.loopEdgeIds.size,
    detachedClockResetEdgeCount: clkRstFilter.detachedEdgeCount,
    capped,
    originalNodeCount,
    layoutDurationMs: Number((performance.now() - started).toFixed(3)),
  };
}

/** Inline synchronous-wrapped layout runner (default in headless Node and single-thread fallback). */
export function createInlineLayoutRunner(): SchematicLayoutRunner {
  return {
    compute: async (graph, opts) => computeSchematicLayout(graph, opts),
    dispose: () => {},
  };
}

/**
 * WebWorker layout runner adapter: offloads layout to a browser `Worker` when available and
 * transparently falls back to `createInlineLayoutRunner()` when running headless or restricted.
 */
export function createWebWorkerLayoutRunner(workerUrl?: string): SchematicLayoutRunner {
  if (!workerUrl || typeof Worker === 'undefined') {
    return createInlineLayoutRunner();
  }
  let worker: Worker | undefined;
  let seq = 0;
  const pending = new Map<
    number,
    { resolve: (r: SchematicLayoutResult) => void; reject: (e: unknown) => void }
  >();
  try {
    worker = new Worker(workerUrl, { type: 'module' });
    worker.onmessage = (ev: MessageEvent<{ id: number; result?: SchematicLayoutResult; error?: string }>) => {
      const entry = pending.get(ev.data.id);
      if (!entry) return;
      pending.delete(ev.data.id);
      if (ev.data.error) entry.reject(new Error(ev.data.error));
      else if (ev.data.result) entry.resolve(ev.data.result);
    };
    worker.onerror = () => {
      for (const entry of pending.values()) {
        entry.reject(new Error('schematic layout worker failed'));
      }
      pending.clear();
    };
  } catch {
    return createInlineLayoutRunner();
  }

  return {
    compute: (graph, opts) => {
      if (!worker) return Promise.resolve(computeSchematicLayout(graph, opts));
      const id = ++seq;
      const serializableOpts = opts
        ? {
            ...opts,
            anchors: opts.anchors ? Array.from(opts.anchors.entries()) : undefined,
            liveValues: opts.liveValues ? Array.from(opts.liveValues.entries()) : undefined,
          }
        : undefined;
      return new Promise<SchematicLayoutResult>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker!.postMessage({ id, graph, opts: serializableOpts });
      }).catch(() => computeSchematicLayout(graph, opts));
    },
    dispose: () => {
      worker?.terminate();
      worker = undefined;
      pending.clear();
    },
  };
}
