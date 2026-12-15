import type { SchematicNodeKind } from '@vplatform/contracts';
import type { LayoutEdge, LayoutNode, SchematicLayoutResult } from './layoutEngine.js';
import {
  SpatialIndex2D,
  distancePointToPolyline,
  type BBox,
  type SpatialItem,
} from './spatialIndex.js';

/** Minimal Canvas2D context subset compatible with both DOM CanvasRenderingContext2D and headless mocks. */
export interface Canvas2DLike {
  save(): void;
  restore(): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fill(): void;
  stroke(): void;
  setLineDash(segments: number[]): void;
  fillText(text: string, x: number, y: number): void;
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  font: string;
  textAlign?: string;
  textBaseline?: string;
  shadowBlur?: number;
}

export interface ViewportTransform {
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
}

export interface HitTestResult {
  readonly kind: 'node' | 'edge';
  readonly id: string;
  readonly node?: LayoutNode;
  readonly edge?: LayoutEdge;
}

export interface SchematicCanvasCallbacks {
  readonly onSelectNode?: (node: LayoutNode | undefined) => void;
  readonly onSelectEdge?: (edge: LayoutEdge | undefined) => void;
  readonly onActivateNode?: (node: LayoutNode, preferUpstream: boolean) => void;
  readonly onExpandFanIn?: (node: LayoutNode) => void;
  readonly onExpandFanOut?: (node: LayoutNode) => void;
  readonly onToggleClkRstWires?: () => void;
  readonly onClear?: () => void;
  readonly onExpandGroup?: (node: LayoutNode) => void;
  readonly onCollapseGroup?: (node?: LayoutNode) => void;
  readonly onOverview?: () => void;
  readonly onFind?: (name: string) => void;
  readonly onContextMenu?: (
    pos: { readonly x: number; readonly y: number },
    hit: HitTestResult | undefined,
  ) => void;
}

interface Palette {
  readonly bg: string;
  readonly grid: string;
  readonly text: string;
  readonly textMuted: string;
  readonly edge: string;
  readonly edgeBus: string;
  readonly edgeLoop: string;
  readonly edgeSelected: string;
  readonly nodeFill: Record<SchematicNodeKind, string>;
  readonly nodeBorder: string;
  readonly nodeSelected: string;
  readonly highlightRootCause: string;
  readonly highlightLoop: string;
  readonly highlightClock: string;
  readonly highlightX: string;
  readonly valueNormalBg: string;
  readonly valueXBg: string;
  readonly valueZBg: string;
}

const DARK_PALETTE: Palette = {
  bg: '#141820',
  grid: '#1f2633',
  text: '#e6edf3',
  textMuted: '#9aa7b8',
  edge: '#7d8fa8',
  edgeBus: '#58a6ff',
  edgeLoop: '#ff5c7c',
  edgeSelected: '#f2cc60',
  nodeFill: {
    module_box: '#1c2536',
    port_feedthrough: '#1e2c26',
    comb_op: '#222733',
    seq_flop: '#1b2838',
    latch: '#2d2438',
    blackbox_cell: '#252126',
    bus_bundle: '#1b2b34',
    net_tie: '#272a20',
  },
  nodeBorder: '#4c5d75',
  nodeSelected: '#f2cc60',
  highlightRootCause: '#f85149',
  highlightLoop: '#ff5c7c',
  highlightClock: '#39c5cf',
  highlightX: '#d29922',
  valueNormalBg: '#1f3b2c',
  valueXBg: '#6e1d27',
  valueZBg: '#5e4414',
};

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 4.0;

/**
 * Event-driven, strictly **0 FPS idle** Canvas2D controller backed by `SpatialIndex2D`.
 *
 * - NEVER creates a continuous `requestAnimationFrame` polling loop.
 * - Coalesces dirty notifications into at most ONE paint frame per state mutation.
 * - Supports VNC Crisp Mode (integer pixel snapping, flat fills, zero shadows/animations).
 */
export class SchematicCanvasController {
  private layout: SchematicLayoutResult | undefined;
  private readonly nodeIndex = new SpatialIndex2D<LayoutNode>(9);
  private readonly edgeIndex = new SpatialIndex2D<LayoutEdge>(9);
  private viewport: ViewportTransform = { panX: 0, panY: 0, scale: 1 };
  private fitting = false;
  private width = 800;
  private height = 520;
  private dpr = 1;
  private vncCrisp = false;
  private selectedNodeId: string | undefined;
  private selectedEdgeId: string | undefined;
  private hoveredNodeId: string | undefined;
  private liveTimePs: bigint | undefined;
  private revisionStale = false;

  private ctx2d: Canvas2DLike | undefined;
  private dirty = false;
  private pendingScheduled = false;
  private cancelScheduled: (() => void) | undefined;
  private paintCount = 0;
  private disposed = false;

  private readonly scheduleFrame: (cb: () => void) => () => void;

  constructor(opts?: {
    ctx2d?: Canvas2DLike;
    width?: number;
    height?: number;
    dpr?: number;
    vncCrisp?: boolean;
    scheduleFrame?: (cb: () => void) => () => void;
  }) {
    this.ctx2d = opts?.ctx2d;
    if (opts?.width) this.width = Math.max(100, opts.width);
    if (opts?.height) this.height = Math.max(80, opts.height);
    if (opts?.dpr) this.dpr = Math.max(1, opts.dpr);
    this.vncCrisp = Boolean(opts?.vncCrisp);
    this.scheduleFrame =
      opts?.scheduleFrame ??
      ((cb) => {
        if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
          const handle = requestAnimationFrame(cb);
          return () => cancelAnimationFrame(handle);
        }
        const timer = setTimeout(cb, 0);
        return () => clearTimeout(timer);
      });
  }

  attachContext(ctx2d: Canvas2DLike | undefined, width?: number, height?: number, dpr?: number): void {
    this.ctx2d = ctx2d;
    if (width !== undefined) this.width = Math.max(100, width);
    if (height !== undefined) this.height = Math.max(80, height);
    if (dpr !== undefined) this.dpr = Math.max(1, dpr);
    // Dockview can mount the canvas before the panel receives its final size.
    if (this.fitting) this.fitToView(false);
    this.markDirty();
  }

  resize(width: number, height: number, dpr = this.dpr): void {
    const nextW = Math.max(100, Math.round(width));
    const nextH = Math.max(80, Math.round(height));
    const nextDpr = Math.max(1, dpr);
    if (nextW === this.width && nextH === this.height && nextDpr === this.dpr) return;
    this.width = nextW;
    this.height = nextH;
    this.dpr = nextDpr;
    if (this.fitting) this.fitToView(false);
    this.markDirty();
  }

  setVncCrispMode(enabled: boolean): void {
    if (this.vncCrisp === enabled) return;
    this.vncCrisp = enabled;
    this.markDirty();
  }

  isVncCrispMode(): boolean {
    return this.vncCrisp;
  }

  setRevisionStale(stale: boolean): void {
    if (this.revisionStale === stale) return;
    this.revisionStale = stale;
    this.markDirty();
  }

  setLiveTimestamp(timePs: bigint | undefined, triggerRepaint = true): void {
    if (this.liveTimePs === timePs) return;
    this.liveTimePs = timePs;
    if (triggerRepaint) this.markDirty();
  }

  setLayout(result: SchematicLayoutResult | undefined, opts?: { autoFit?: boolean }): void {
    this.layout = result;
    if (!result) {
      this.nodeIndex.clear();
      this.edgeIndex.clear();
      this.selectedNodeId = undefined;
      this.selectedEdgeId = undefined;
      this.hoveredNodeId = undefined;
      this.markDirty();
      return;
    }

    const nodeItems: Array<SpatialItem<LayoutNode>> = result.nodes.map((n) => ({
      minX: n.x,
      minY: n.y,
      maxX: n.x + n.width,
      maxY: n.y + n.height,
      data: n,
    }));
    const edgeItems: Array<SpatialItem<LayoutEdge>> = result.edges.map((e) => ({
      minX: e.bbox.minX - 6,
      minY: e.bbox.minY - 6,
      maxX: e.bbox.maxX + 6,
      maxY: e.bbox.maxY + 6,
      data: e,
    }));
    this.nodeIndex.load(nodeItems);
    this.edgeIndex.load(edgeItems);

    if (this.selectedNodeId && !result.nodes.some((n) => n.id === this.selectedNodeId)) {
      this.selectedNodeId = undefined;
    }
    if (this.selectedEdgeId && !result.edges.some((e) => e.id === this.selectedEdgeId)) {
      this.selectedEdgeId = undefined;
    }
    if (opts?.autoFit) {
      this.fitToView(false);
    }
    this.markDirty();
  }

  getLayout(): SchematicLayoutResult | undefined {
    return this.layout;
  }

  getViewport(): ViewportTransform {
    return this.viewport;
  }

  getPaintCount(): number {
    return this.paintCount;
  }

  isPendingPaint(): boolean {
    return this.pendingScheduled;
  }

  getSelectedNode(): LayoutNode | undefined {
    if (!this.layout || !this.selectedNodeId) return undefined;
    return this.layout.nodes.find((n) => n.id === this.selectedNodeId);
  }

  selectNode(nodeId: string | undefined): void {
    if (this.selectedNodeId === nodeId && this.selectedEdgeId === undefined) return;
    this.selectedNodeId = nodeId;
    this.selectedEdgeId = undefined;
    this.markDirty();
  }

  selectEdge(edgeId: string | undefined): void {
    if (this.selectedEdgeId === edgeId && this.selectedNodeId === undefined) return;
    this.selectedEdgeId = edgeId;
    this.selectedNodeId = undefined;
    this.markDirty();
  }

  setHoveredNode(nodeId: string | undefined): void {
    if (this.hoveredNodeId === nodeId) return;
    this.hoveredNodeId = nodeId;
    this.markDirty();
  }

  fitToView(triggerRepaint = true): void {
    if (!this.layout) return;
    this.fitting = true;
    const b = this.layout.bounds;
    const bw = Math.max(1, b.maxX - b.minX);
    const bh = Math.max(1, b.maxY - b.minY);
    const pad = 28;
    const scale = Math.max(
      MIN_ZOOM,
      Math.min(1.5, Math.min((this.width - pad * 2) / bw, (this.height - pad * 2) / bh)),
    );
    const panX = (this.width - bw * scale) * 0.5 - b.minX * scale;
    const panY = (this.height - bh * scale) * 0.5 - b.minY * scale;
    this.viewport = {
      panX: this.vncCrisp ? Math.round(panX) : panX,
      panY: this.vncCrisp ? Math.round(panY) : panY,
      scale,
    };
    if (triggerRepaint) this.markDirty();
  }

  revealNode(id: string): void {
    const node = this.layout?.nodes.find(n => n.id === id);
    if (!node) return;
    this.selectNode(id);
    this.fitting = false;
    const scale = Math.max(0.85, this.viewport.scale);
    this.viewport = {
      scale,
      panX: Math.round(this.width / 2 - scale * (node.x + node.width / 2)),
      panY: Math.round(this.height / 2 - scale * (node.y + node.height / 2)),
    };
    this.markDirty();
  }

  panBy(dx: number, dy: number): void {
    if (dx === 0 && dy === 0) return;
    this.fitting = false;
    const panX = this.viewport.panX + dx;
    const panY = this.viewport.panY + dy;
    this.viewport = {
      ...this.viewport,
      panX: this.vncCrisp ? Math.round(panX) : panX,
      panY: this.vncCrisp ? Math.round(panY) : panY,
    };
    this.markDirty();
  }

  zoomAt(factor: number, screenX = this.width * 0.5, screenY = this.height * 0.5): void {
    const nextScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.viewport.scale * factor));
    if (nextScale === this.viewport.scale) return;
    this.fitting = false;
    const worldX = (screenX - this.viewport.panX) / this.viewport.scale;
    const worldY = (screenY - this.viewport.panY) / this.viewport.scale;
    const panX = screenX - worldX * nextScale;
    const panY = screenY - worldY * nextScale;
    this.viewport = {
      panX: this.vncCrisp ? Math.round(panX) : panX,
      panY: this.vncCrisp ? Math.round(panY) : panY,
      scale: nextScale,
    };
    this.markDirty();
  }

  screenToWorld(screenX: number, screenY: number): { x: number; y: number } {
    return {
      x: (screenX - this.viewport.panX) / this.viewport.scale,
      y: (screenY - this.viewport.panY) / this.viewport.scale,
    };
  }

  /** Queries visible world rectangle using `SpatialIndex2D`. */
  getVisibleWorldBounds(): BBox {
    const topLeft = this.screenToWorld(0, 0);
    const botRight = this.screenToWorld(this.width, this.height);
    return {
      minX: topLeft.x,
      minY: topLeft.y,
      maxX: botRight.x,
      maxY: botRight.y,
    };
  }

  /** O(log N) hit-test against indexed nodes first, then orthogonal edge polylines. */
  hitTestScreen(screenX: number, screenY: number): HitTestResult | undefined {
    const world = this.screenToWorld(screenX, screenY);
    return this.hitTestWorld(world.x, world.y);
  }

  hitTestWorld(worldX: number, worldY: number): HitTestResult | undefined {
    const nodeHits = this.nodeIndex.hitTestPoint(worldX, worldY, 2);
    if (nodeHits.length > 0) {
      const picked = nodeHits[nodeHits.length - 1]!.data;
      return { kind: 'node', id: picked.id, node: picked };
    }
    const edgeTolerance = 6 / Math.max(0.25, this.viewport.scale);
    const edgeCandidates = this.edgeIndex.hitTestPoint(worldX, worldY, edgeTolerance);
    let bestEdge: LayoutEdge | undefined;
    let bestDist = edgeTolerance;
    for (const item of edgeCandidates) {
      const d = distancePointToPolyline(worldX, worldY, item.data.points);
      if (d <= bestDist) {
        bestDist = d;
        bestEdge = item.data;
      }
    }
    if (bestEdge) {
      return { kind: 'edge', id: bestEdge.id, edge: bestEdge };
    }
    return undefined;
  }

  /** Marks scene dirty and schedules AT MOST ONE coalesced repaint (never loops when idle). */
  markDirty(): void {
    if (this.disposed) return;
    this.dirty = true;
    if (this.pendingScheduled) return;
    this.pendingScheduled = true;
    this.cancelScheduled = this.scheduleFrame(() => {
      this.pendingScheduled = false;
      this.cancelScheduled = undefined;
      if (this.disposed || !this.dirty) return;
      this.paintNow();
    });
  }

  /** Executes a single deterministic Canvas2D repaint immediately if dirty (or forced). */
  paintNow(force = false): boolean {
    if (this.disposed) return false;
    if (!force && !this.dirty) return false;
    this.dirty = false;
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = undefined;
      this.pendingScheduled = false;
    }

    const ctx = this.ctx2d;
    if (!ctx) return false;

    this.paintCount += 1;
    const p = DARK_PALETTE;
    const snap = (v: number): number => (this.vncCrisp ? Math.round(v) + 0.5 : v);

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if ('shadowBlur' in ctx) {
      ctx.shadowBlur = 0;
    }
    ctx.fillStyle = p.bg;
    ctx.fillRect(0, 0, this.width, this.height);

    if (!this.layout || this.layout.nodes.length === 0) {
      ctx.fillStyle = p.textMuted;
      ctx.font = '13px monospace';
      ctx.fillText(
        this.layout?.moduleName
          ? `No indexed ports or instances for ${this.layout.moduleName}.`
          : 'No schematic cone loaded. Click "Inspect Cone" in ChipInsight or open a module block.',
        24,
        42,
      );
      ctx.restore();
      return true;
    }

    const visibleWorld = this.getVisibleWorldBounds();
    const visibleEdges = this.edgeIndex.search(visibleWorld);
    const visibleNodes = this.nodeIndex.search(visibleWorld);

    ctx.setTransform(
      this.dpr * this.viewport.scale,
      0,
      0,
      this.dpr * this.viewport.scale,
      this.dpr * this.viewport.panX,
      this.dpr * this.viewport.panY,
    );

    // 1. Draw visible orthogonal edges (culled by SpatialIndex2D).
    for (const item of visibleEdges) {
      const e = item.data;
      const isSelected = e.id === this.selectedEdgeId;
      const isBus = e.edge.width > 1;
      ctx.save();
      ctx.beginPath();
      ctx.strokeStyle = isSelected
        ? p.edgeSelected
        : e.isLoopEdge
          ? p.edgeLoop
          : e.liveValueState === 'x'
            ? p.highlightRootCause
            : e.liveValueState === 'z'
              ? p.highlightX
              : isBus
                ? p.edgeBus
                : p.edge;
      ctx.lineWidth = isSelected ? 2.5 : isBus ? 2.2 : 1.25;
      ctx.setLineDash(e.isLoopEdge ? [6, 3] : []);

      e.points.forEach((pt, idx) => {
        if (idx === 0) ctx.moveTo(snap(pt.x), snap(pt.y));
        else ctx.lineTo(snap(pt.x), snap(pt.y));
      });
      ctx.stroke();

      // Arrowhead at destination pin.
      if (e.points.length >= 2) {
        const tail = e.points[e.points.length - 1]!;
        const prev = e.points[e.points.length - 2]!;
        const dx = tail.x - prev.x;
        const dy = tail.y - prev.y;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const size = 6;
        ctx.beginPath();
        ctx.setLineDash([]);
        ctx.fillStyle = ctx.strokeStyle;
        ctx.moveTo(tail.x, tail.y);
        ctx.lineTo(tail.x - ux * size - uy * 3, tail.y - uy * size + ux * 3);
        ctx.lineTo(tail.x - ux * size + uy * 3, tail.y - uy * size - ux * 3);
        ctx.closePath();
        ctx.fill();
      }

      // Signal & wide-bus label + live waveform value pill.
      const sigLabel = e.edge.bundleSize ? '×' + e.edge.bundleSize : isBus ? `${e.edge.signal}[${e.edge.width}]` : e.edge.signal;
      ctx.font = '10px monospace';
      ctx.fillStyle = e.isLoopEdge ? p.edgeLoop : p.textMuted;
      // In module views each net already has a labelled terminal. Repeating
      // its name on every fan-out obscures adjacent bus connections.
      if (!this.layout?.moduleName || isSelected || e.edge.bundleSize) {
        ctx.fillText(sigLabel, Math.round(e.labelPoint.x), Math.round(e.labelPoint.y));
      }

      if (e.liveValue) {
        const badgeText = e.liveValue;
        const bx = Math.round(e.labelPoint.x);
        const by = Math.round(e.labelPoint.y + 4);
        const bw = Math.max(36, badgeText.length * 6.5 + 8);
        ctx.fillStyle =
          e.liveValueState === 'x'
            ? p.valueXBg
            : e.liveValueState === 'z'
              ? p.valueZBg
              : p.valueNormalBg;
        ctx.fillRect(bx, by, bw, 14);
        ctx.fillStyle = p.text;
        ctx.fillText(badgeText, bx + 4, by + 11);
      }
      ctx.restore();
    }

    // 2. Draw visible EDA schematic nodes (culled by SpatialIndex2D).
    for (const item of visibleNodes) {
      const n = item.data;
      const isSelected = n.id === this.selectedNodeId;
      const isHovered = n.id === this.hoveredNodeId;
      const hl = n.node.highlight;

      const borderColor = isSelected
        ? p.nodeSelected
        : hl === 'root_cause'
          ? p.highlightRootCause
          : n.isLoopMember || hl === 'loop_member'
            ? p.highlightLoop
            : hl === 'x_source'
              ? p.highlightX
              : hl === 'clock_domain'
                ? p.highlightClock
                : isHovered
                  ? '#8cb4ff'
                  : p.nodeBorder;

      ctx.save();
      ctx.fillStyle = p.nodeFill[n.node.kind] ?? p.nodeFill.comb_op;
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = isSelected || hl === 'root_cause' || n.isLoopMember ? 2 : 1.2;
      ctx.setLineDash(n.isLoopMember ? [5, 3] : []);

      const rx = snap(n.x);
      const ry = snap(n.y);
      const terminal = this.layout?.moduleName && n.node.kind === 'port_feedthrough';
      if (terminal) {
        const output = n.node.detail === 'OUT';
        const left = output ? rx + 10 : rx;
        const right = output ? rx + n.width : rx + n.width - 10;
        ctx.beginPath();
        ctx.moveTo(left, ry);
        ctx.lineTo(right, ry);
        ctx.lineTo(rx + n.width, ry + n.height / 2);
        ctx.lineTo(right, ry + n.height);
        ctx.lineTo(left, ry + n.height);
        ctx.lineTo(rx, ry + n.height / 2);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillRect(rx, ry, n.width, n.height);
        ctx.strokeRect(rx, ry, n.width, n.height);
      }

      // Kind-specific visual cues.
      ctx.setLineDash([]);
      if (n.node.kind === 'seq_flop') {
        // Clock chevron triangle at bottom-left of D-FF.
        ctx.beginPath();
        ctx.moveTo(rx, ry + n.height - 14);
        ctx.lineTo(rx + 8, ry + n.height - 9);
        ctx.lineTo(rx, ry + n.height - 4);
        ctx.stroke();
      } else if (n.node.kind === 'bus_bundle') {
        ctx.strokeRect(rx + 3, ry + 3, n.width - 6, n.height - 6);
      } else if (n.node.kind === 'module_box') {
        ctx.fillStyle = '#26354d';
        ctx.fillRect(rx + 1, ry + 1, n.width - 2, 22);
      }

      // Header label.
      ctx.fillStyle = p.text;
      if (n.node.detail && !n.ports.length) {
        const limit = Math.floor((n.width - 16) / 8.5);
        const label = n.node.label;
        const detail = n.node.detail;
        ctx.font = 'bold 14px monospace';
        ctx.fillText(label.length > limit ? '…' + label.slice(1 - limit) : label, rx + 8, ry + 19);
        ctx.font = '13px monospace';
        ctx.fillStyle = p.textMuted;
        ctx.fillText(detail.length > limit ? detail.slice(0, limit - 1) + '…' : detail, rx + 8, ry + 39);
      } else {
        ctx.font = 'bold 11px monospace';
        ctx.fillText(n.node.label, Math.round(n.x + 8), Math.round(n.y + 16));
      }

      // Fixed-order port pins.
      ctx.font = '10px monospace';
      for (const port of n.ports) {
        ctx.fillStyle = port.role === 'clk' ? p.highlightClock : p.edgeBus;
        ctx.fillRect(Math.round(port.x - 3), Math.round(port.y - 3), 6, 6);
        ctx.fillStyle = p.textMuted;
        const portLabel = port.width > 1 ? `${port.name}[${port.width}]` : port.name;
        const labelX =
          port.dir === 'in'
            ? Math.round(port.x + 6)
            : Math.round(port.x - Math.min(n.width * 0.45, portLabel.length * 6.2 + 6));
        ctx.fillText(portLabel, labelX, Math.round(port.y + 3));
      }

      // Clock/Reset domain pill footer (when global wires detached or domain annotated).
      if (n.clockDomain || n.resetDomain) {
        const badge = [
          n.clockDomain ? `clk:${n.clockDomain}` : '',
          n.resetDomain ? `rst:${n.resetDomain}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        ctx.fillStyle = p.highlightClock;
        ctx.font = '9px monospace';
        ctx.fillText(badge, Math.round(n.x + 8), Math.round(n.y + n.height - 5));
      }
      ctx.restore();
    }

    // 3. Revision drift banner (if analysis revision moved ahead of cone revision).
    if (this.revisionStale) {
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.fillStyle = '#5e4414';
      ctx.fillRect(10, 10, 290, 22);
      ctx.fillStyle = p.text;
      ctx.font = '11px monospace';
      ctx.fillText('Cone revision stale — refresh to sync', 18, 25);
    }

    ctx.restore();
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.dirty = false;
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = undefined;
    }
    this.pendingScheduled = false;
    this.ctx2d = undefined;
    this.nodeIndex.clear();
    this.edgeIndex.clear();
  }
}

export interface MountedSchematicDom {
  readonly updateStatusBar: (text: string) => void;
  readonly updateGroups: (grouped: boolean, expanded: boolean, selection?: LayoutNode) => void;
  readonly dispose: () => void;
}

/**
 * Mounts the Dockview Schematic panel scaffold (compact toolbar + high-DPI Canvas2D + status bar)
 * and binds pointer/wheel/resize listeners cleanly with full teardown on panel/plugin disposal.
 */
export function mountSchematicDom(
  container: HTMLElement,
  controller: SchematicCanvasController,
  callbacks: SchematicCanvasCallbacks,
): MountedSchematicDom {
  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-schematic-panel';

  const toolbar = document.createElement('div');
  toolbar.className = 'vp-schematic-toolbar';

  const mkBtn = (label: string, title: string, onClick: () => void): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vp-btn vp-schematic-btn';
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener('click', onClick);
    return btn;
  };

  toolbar.append(
    mkBtn('Fit', 'Fit schematic cone to viewport', () => controller.fitToView(true)),
    mkBtn('+', 'Zoom in', () => controller.zoomAt(1.2)),
    mkBtn('-', 'Zoom out', () => controller.zoomAt(1 / 1.2)),
    mkBtn('Fan-In', 'Expand upstream fan-in from selected node', () => {
      const sel = controller.getSelectedNode();
      if (sel) callbacks.onExpandFanIn?.(sel);
    }),
    mkBtn('Fan-Out', 'Expand downstream fan-out from selected node', () => {
      const sel = controller.getSelectedNode();
      if (sel) callbacks.onExpandFanOut?.(sel);
    }),
    mkBtn('Source', 'Jump to selected node RTL source', () => {
      const sel = controller.getSelectedNode();
      if (sel) callbacks.onActivateNode?.(sel, false);
    }),
    mkBtn('Upstream', 'Jump to upstream HDL source via ctx.sourcemap', () => {
      const sel = controller.getSelectedNode();
      if (sel) callbacks.onActivateNode?.(sel, true);
    }),
    mkBtn('Clk/Rst', 'Toggle global clock/reset wires', () => callbacks.onToggleClkRstWires?.()),
    mkBtn('Clear', 'Clear schematic canvas', () => callbacks.onClear?.()),
  );

  const groupTools = document.createElement('div');
  groupTools.className = 'vp-schematic-groups';
  groupTools.hidden = true;
  const expand = mkBtn('Expand', 'Expand the selected group (double-click)', () => {
    const sel = controller.getSelectedNode();
    if (sel?.node.groupSize) callbacks.onExpandGroup?.(sel);
  });
  const fold = mkBtn('Fold', 'Fold the enclosing group or last expanded group', () =>
    callbacks.onCollapseGroup?.(controller.getSelectedNode()));
  const overview = mkBtn('Overview', 'Collapse all groups and fit module', () => callbacks.onOverview?.());
  const find = document.createElement('input');
  find.className = 'vp-schematic-find';
  find.placeholder = 'Signal or instance';
  find.title = 'Reveal by name, including folded groups (Enter)';
  const submit = () => { if (find.value.trim()) callbacks.onFind?.(find.value.trim()); };
  find.addEventListener('keydown', ev => {
    ev.stopPropagation();
    if (ev.key === 'Enter') submit();
  });
  groupTools.append(expand, fold, overview, find, mkBtn('Find', find.title, submit));
  toolbar.append(groupTools);

  const stage = document.createElement('div');
  stage.className = 'vp-schematic-stage';

  const canvas = document.createElement('canvas');
  canvas.className = 'vp-schematic-canvas';
  stage.appendChild(canvas);

  const statusBar = document.createElement('div');
  statusBar.className = 'vp-schematic-status';
  statusBar.textContent = 'Schematic ready (0 FPS idle)';

  root.append(toolbar, stage, statusBar);
  container.appendChild(root);

  const syncCanvasSize = () => {
    const rectW = stage.clientWidth > 40 ? stage.clientWidth : 800;
    const rectH = stage.clientHeight > 40 ? stage.clientHeight : 480;
    const dpr = typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1;
    canvas.width = Math.round(rectW * dpr);
    canvas.height = Math.round(rectH * dpr);
    canvas.style.width = `${rectW}px`;
    canvas.style.height = `${rectH}px`;
    const ctx2d =
      typeof canvas.getContext === 'function'
        ? (canvas.getContext('2d') as unknown as Canvas2DLike | null)
        : null;
    controller.attachContext(ctx2d ?? undefined, rectW, rectH, dpr);
  };
  syncCanvasSize();

  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  const getLocalCoords = (ev: MouseEvent): { x: number; y: number } => {
    const rect = typeof canvas.getBoundingClientRect === 'function'
      ? canvas.getBoundingClientRect()
      : { left: 0, top: 0 };
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  };

  const onMouseDown = (ev: MouseEvent) => {
    if (ev.button !== 0) return;
    const pos = getLocalCoords(ev);
    const hit = controller.hitTestScreen(pos.x, pos.y);
    if (hit?.kind === 'node') {
      controller.selectNode(hit.id);
      callbacks.onSelectNode?.(hit.node);
    } else if (hit?.kind === 'edge') {
      controller.selectEdge(hit.id);
      callbacks.onSelectEdge?.(hit.edge);
    } else {
      dragging = true;
      lastX = ev.clientX;
      lastY = ev.clientY;
    }
  };

  const onContextMenu = (ev: MouseEvent) => {
    if (!callbacks.onContextMenu) return;
    ev.preventDefault();
    ev.stopPropagation();
    const pos = getLocalCoords(ev);
    const hit = controller.hitTestScreen(pos.x, pos.y);
    if (hit?.kind === 'node') {
      controller.selectNode(hit.id);
      callbacks.onSelectNode?.(hit.node);
    } else if (hit?.kind === 'edge') {
      controller.selectEdge(hit.id);
      callbacks.onSelectEdge?.(hit.edge);
    }
    callbacks.onContextMenu({ x: ev.clientX, y: ev.clientY }, hit);
  };

  const onMouseMove = (ev: MouseEvent) => {
    if (dragging) {
      const dx = ev.clientX - lastX;
      const dy = ev.clientY - lastY;
      lastX = ev.clientX;
      lastY = ev.clientY;
      controller.panBy(dx, dy);
      return;
    }
    const pos = getLocalCoords(ev);
    const hit = controller.hitTestScreen(pos.x, pos.y);
    controller.setHoveredNode(hit?.kind === 'node' ? hit.id : undefined);
  };

  const onMouseUp = () => {
    dragging = false;
  };

  const onDblClick = (ev: MouseEvent) => {
    const pos = getLocalCoords(ev);
    const hit = controller.hitTestScreen(pos.x, pos.y);
    if (hit?.kind === 'node' && hit.node) {
      if (hit.node.node.groupSize) callbacks.onExpandGroup?.(hit.node);
      else callbacks.onActivateNode?.(hit.node, true);
    }
  };

  const onWheel = (ev: WheelEvent) => {
    ev.preventDefault();
    const pos = getLocalCoords(ev);
    const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
    controller.zoomAt(factor, pos.x, pos.y);
  };

  canvas.addEventListener('mousedown', onMouseDown);
  canvas.addEventListener('mousemove', onMouseMove);
  canvas.addEventListener('mouseup', onMouseUp);
  canvas.addEventListener('mouseleave', onMouseUp);
  canvas.addEventListener('dblclick', onDblClick);
  canvas.addEventListener('contextmenu', onContextMenu);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  let resizeObserver: ResizeObserver | undefined;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => syncCanvasSize());
    resizeObserver.observe(stage);
  }

  return {
    updateGroups: (grouped, expanded, selection) => {
      groupTools.hidden = !grouped;
      expand.disabled = !selection?.node.groupSize;
      fold.disabled = !expanded;
      overview.disabled = !expanded;
    },
    updateStatusBar: (text: string) => {
      statusBar.textContent = text;
    },
    dispose: () => {
      resizeObserver?.disconnect();
      canvas.removeEventListener('mousedown', onMouseDown);
      canvas.removeEventListener('mousemove', onMouseMove);
      canvas.removeEventListener('mouseup', onMouseUp);
      canvas.removeEventListener('mouseleave', onMouseUp);
      canvas.removeEventListener('dblclick', onDblClick);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('wheel', onWheel);
      controller.attachContext(undefined);
    },
  };
}
