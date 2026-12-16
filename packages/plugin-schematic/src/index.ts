import type { Context } from 'cordis';
import type {} from '@vplatform/contracts';
import type {
  ConeSubgraph,
  ModuleView,
  ObjectAnchor,
  SchematicChangeReason,
  SchematicGraphChangeMode,
  SourceSpan1Based,
} from '@vplatform/contracts';
import {
  SchematicCanvasController,
  mountSchematicDom,
  type Canvas2DLike,
  type MountedSchematicDom,
  type ViewportTransform,
} from './canvasRenderer.js';
import { classifyLiveValue, resolveLiveValueForEdge } from './graphModel.js';
import {
  computeSchematicLayout,
  createInlineLayoutRunner,
  createWebWorkerLayoutRunner,
  type LayoutNode,
  type NodeAnchorCoord,
  type SchematicLayoutResult,
  type SchematicLayoutRunner,
} from './layoutEngine.js';

export {
  SchematicCanvasController,
  mountSchematicDom,
  type Canvas2DLike,
  type HitTestResult,
  type MountedSchematicDom,
  type SchematicCanvasCallbacks,
  type ViewportTransform,
} from './canvasRenderer.js';
export {
  classifyLiveValue,
  detectCombLoops,
  filterGlobalClockResetEdges,
  parsePortRef,
  resolveLiveValueForEdge,
  type CombLoopReport,
  type LiveValueState,
} from './graphModel.js';
export {
  computeSchematicLayout,
  createInlineLayoutRunner,
  createWebWorkerLayoutRunner,
  type LayoutEdge,
  type LayoutNode,
  type LayoutPort,
  type NodeAnchorCoord,
  type SchematicLayoutOptions,
  type SchematicLayoutResult,
  type SchematicLayoutRunner,
} from './layoutEngine.js';
export {
  SpatialIndex2D,
  bboxesIntersect,
  distancePointToPolyline,
  type BBox,
  type Point2D,
  type SpatialItem,
} from './spatialIndex.js';

export const name = 'vp-plugin-schematic';
export const inject = ['schematic', 'layout', 'command'] as const;

export interface SchematicPluginConfig {
  /** Open the Dockview Schematic panel immediately on mount (defaults to false; opens on first graph). */
  readonly openPanelOnStart?: boolean;
  /** Optional custom layout runner (e.g. WebWorker or deterministic test runner). */
  readonly layoutRunner?: SchematicLayoutRunner;
  /** Optional WebWorker module URL when offloading layout in browser Micro-Client. */
  readonly workerUrl?: string;
  /** Optional injected Canvas2D context for headless verification. */
  readonly canvasContext?: Canvas2DLike;
  /** Custom frame scheduler for deterministic unit testing of 0-FPS idle behavior. */
  readonly scheduleFrame?: (cb: () => void) => () => void;
  /** Hide global `clk`/`rst` fanout wires as compact node badges by default (defaults to true). */
  readonly hideGlobalClockResetWires?: boolean;
  /** Incrementally refresh the active logic cone when its provider publishes a newer analysis revision (defaults to true). */
  readonly autoRefreshOnRevisionChange?: boolean;
}

export interface SchematicJumpOutcome {
  readonly jumped: boolean;
  readonly usedUpstream: boolean;
  readonly generator?: string;
  readonly span?: SourceSpan1Based;
  readonly reason?: string;
}

export interface SchematicPluginState {
  readonly activeGraph: ConeSubgraph | undefined;
  readonly layout: SchematicLayoutResult | undefined;
  readonly selectedNodeId: string | undefined;
  readonly viewport: ViewportTransform;
  readonly paintCount: number;
  readonly hideGlobalClockResetWires: boolean;
  readonly liveTimePs: bigint | undefined;
  readonly revisionStale: boolean;
  readonly anchoredNodeCount: number;
}

/**
 * Built-in zero-privilege On-Demand Schematic Canvas plugin (`vp-plugin-schematic`).
 *
 * Strictly engine-neutral (depends only on `cordis` + `@vplatform/contracts`):
 * - Consumes `ctx.schematic` (`SchematicDataProvider` Stage-A module block & Stage-B logic cones).
 * - Runs anchored layered Sugiyama layout + Manhattan channel routing (`< 80ms` for 100 nodes)
 *   with 0-px anchor drift on incremental fan-in / fan-out expansion.
 * - Uses STR 2D R-Tree spatial indexing (`SpatialIndex2D`) for viewport culling & picking.
 * - Strictly event-driven Canvas2D rendering: **0 FPS idle** over VNC, with `VNC Crisp Mode`.
 * - Integrates `ctx.sourcemap` for automatic upstream source jump (e.g. generated RTL -> `.scala`).
 */
export function apply(ctx: Context, config: SchematicPluginConfig = {}): void {
  const layoutRunner: SchematicLayoutRunner =
    config.layoutRunner ??
    (config.workerUrl ? createWebWorkerLayoutRunner(config.workerUrl) : createInlineLayoutRunner());

  const controller = new SchematicCanvasController({
    ctx2d: config.canvasContext,
    vncCrisp: ctx.layout.isVncCrispMode(),
    scheduleFrame: config.scheduleFrame,
  });

  let activeGraph: ConeSubgraph | undefined;
  let activeConeQuery:
    | { readonly kind: 'diagnostic'; readonly providerId: string; readonly diagnosticId: string }
    | { readonly kind: 'module'; readonly providerId: string; readonly moduleName: string; readonly instancePath?: string }
    | undefined;
  let currentLayout: SchematicLayoutResult | undefined;
  let anchors = new Map<string, NodeAnchorCoord>();
  let hideGlobalClockResetWires = config.hideGlobalClockResetWires ?? true;
  const autoRefreshOnRevisionChange = config.autoRefreshOnRevisionChange ?? true;
  let liveValues: ReadonlyMap<string, string> = new Map();
  let liveTimePs: bigint | undefined;
  let revisionStale = false;
  let layoutGen = 0;
  let revisionRefreshGen = 0;
  let preserveAnchorsOnNextReplace = false;
  let lastApplyPromise: Promise<SchematicLayoutResult | undefined> = Promise.resolve(undefined);
  let panelOpened = false;
  let mountedDom: MountedSchematicDom | undefined;
  let disposed = false;

  ctx.effect(() => () => {
    disposed = true;
    layoutGen += 1;
    mountedDom?.dispose();
    mountedDom = undefined;
    controller.dispose();
    layoutRunner.dispose();
    anchors.clear();
  });

  const formatStatusText = (): string => {
    if (!currentLayout) {
      return `Schematic ready (0 FPS idle, VNC Crisp: ${controller.isVncCrispMode() ? 'ON' : 'OFF'})`;
    }
    const parts = [
      `${currentLayout.nodes.length} nodes`,
      `${currentLayout.edges.length} edges`,
      `layout ${currentLayout.layoutDurationMs}ms`,
    ];
    if (activeGraph?.title) parts.unshift(activeGraph.title);
    if (currentLayout.loopEdgeCount > 0) {
      parts.push(`CombLoop: ${currentLayout.loopNodeCount}n/${currentLayout.loopEdgeCount}e`);
    }
    if (currentLayout.detachedClockResetEdgeCount > 0) {
      parts.push(`clk/rst badges: ${currentLayout.detachedClockResetEdgeCount}`);
    }
    if (currentLayout.capped) {
      parts.push(`capped ${currentLayout.nodes.length}/${currentLayout.originalNodeCount}`);
    }
    if (liveTimePs !== undefined) {
      parts.push(`T=${liveTimePs.toString()}ps`);
    }
    if (revisionStale) {
      parts.push('STALE');
    }
    return parts.join(' | ');
  };

  const updateGroups = (node = controller.getSelectedNode()) => {
    const view = activeGraph?.moduleView;
    mountedDom?.updateGroups(Boolean(view), Boolean(view?.expanded.length), node);
  };

  const ensurePanelOpen = (focus = false): void => {
    if (disposed || (panelOpened && !focus)) return;
    panelOpened = true;
    ctx.layout.openPanel({
      id: 'vp-schematic-canvas',
      title: 'Schematic',
      component: 'schematic-canvas',
      location: 'center',
    });
  };

  const overlayLiveValues = (
    layout: SchematicLayoutResult,
    graph: ConeSubgraph,
    values: ReadonlyMap<string, string>,
  ): SchematicLayoutResult => {
    const nodesById = new Map(graph.nodes.map((n) => [n.id, n]));
    const updatedEdges = layout.edges.map((le) => {
      const nextVal = resolveLiveValueForEdge(le.edge, nodesById, values);
      return {
        ...le,
        liveValue: nextVal,
        liveValueState: classifyLiveValue(nextVal),
      };
    });
    return { ...layout, edges: updatedEdges };
  };

  const applyGraph = async (
    graph: ConeSubgraph,
    mode: SchematicGraphChangeMode,
    reason: SchematicChangeReason,
    opts?: { readonly preserveAnchors?: boolean },
  ): Promise<SchematicLayoutResult | undefined> => {
    if (disposed) return undefined;
    ensurePanelOpen(mode === 'replace' && !opts?.preserveAnchors && (reason === 'direct' || reason === 'module-block'));
    controller.setVncCrispMode(ctx.layout.isVncCrispMode());

    const gen = ++layoutGen;
    const preserveAnchors = Boolean(opts?.preserveAnchors) || mode === 'merge';
    const useAnchors = preserveAnchors && anchors.size > 0 ? new Map(anchors) : undefined;
    if (mode === 'replace') {
      if (!preserveAnchors) {
        anchors.clear();
      }
      revisionStale = false;
      controller.setRevisionStale(false);
    }

    if (reason === 'diagnostic-cone' && graph.diagnostic_id) {
      activeConeQuery = {
        kind: 'diagnostic',
        providerId: graph.providerId,
        diagnosticId: graph.diagnostic_id,
      };
    } else if ((reason === 'module-block' || reason === 'module-view') && (graph.moduleName || graph.nodes.length > 0)) {
      activeConeQuery = {
        kind: 'module',
        providerId: graph.providerId,
        moduleName: graph.moduleName ?? graph.nodes[0]!.label,
        instancePath: graph.instancePath,
      };
    } else if (reason === 'path' || (reason === 'direct' && mode === 'replace')) {
      activeConeQuery = undefined;
    }

    const previousGroups = activeGraph?.moduleView?.expanded ?? [];
    const rawResult = await layoutRunner.compute(graph, {
      anchors: useAnchors,
      layerGap: graph.nodes.some(node => node.detail) ? 48 : undefined,
      hideGlobalClockResetWires,
      liveValues,
    });
    if (disposed || gen !== layoutGen) return undefined;

    // Reapply the latest live-value snapshot so waveform updates arriving during async
    // layout computation are never overwritten or dropped.
    const result = overlayLiveValues(rawResult, graph, liveValues);
    activeGraph = graph;
    currentLayout = result;
    anchors = new Map(result.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
    controller.setLiveTimestamp(liveTimePs, false);
    controller.setLayout(result, { autoFit: mode === 'replace' && !preserveAnchors });
    if (reason === 'module-view') {
      const expanded = graph.moduleView?.expanded.filter(key => !previousGroups.includes(key)).at(-1);
      const members = expanded ? result.nodes.filter(n => n.node.parentGroup === expanded) : [];
      const focus = graph.moduleView?.focus ?? members[Math.floor(members.length / 2)]?.id;
      if (focus) controller.revealNode(focus);
      else controller.fitToView();
    }
    updateGroups();
    mountedDom?.updateStatusBar(formatStatusText());
    return result;
  };

  const applyLiveValueOverlay = (
    timePs: bigint,
    valuesByHierPath: ReadonlyMap<string, string>,
  ): void => {
    if (disposed) return;
    liveTimePs = timePs;
    liveValues = new Map(valuesByHierPath);
    if (!currentLayout || !activeGraph) {
      controller.setLiveTimestamp(timePs, true);
      return;
    }

    controller.setLiveTimestamp(timePs, false);
    currentLayout = overlayLiveValues(currentLayout, activeGraph, liveValues);
    controller.setLayout(currentLayout, { autoFit: false });
    mountedDom?.updateStatusBar(formatStatusText());
  };

  const anchorOfNode = (node: LayoutNode): ObjectAnchor => {
    const modName = node.node.moduleName ?? activeGraph?.moduleName ?? (node.node.hier_path.split('.')[0] || node.node.label);
    return {
      hier_path: node.node.hier_path,
      module_name: modName,
    };
  };

  const jumpToNodeSource = async (
    nodeOrId?: LayoutNode | string,
    opts?: { preferUpstream?: boolean },
  ): Promise<SchematicJumpOutcome> => {
    const targetNode: LayoutNode | undefined =
      typeof nodeOrId === 'string'
        ? currentLayout?.nodes.find((n) => n.id === nodeOrId)
        : (nodeOrId ?? controller.getSelectedNode());
    if (!targetNode) {
      return { jumped: false, usedUpstream: false, reason: 'no schematic node selected' };
    }

    controller.selectNode(targetNode.id);

    // Sync active hierarchy instance context when hierarchy service is mounted.
    const hierarchy = ctx.get('hierarchy');
    if (hierarchy && activeGraph) {
      // VEdit appends the next traced signal to this instance path.
      const node = targetNode.node;
      const isInstance = node.kind === 'module_box' || node.kind === 'blackbox_cell';
      hierarchy.setActiveInstance({
        providerId: activeGraph.providerId,
        revision: activeGraph.revision,
        activeHierPath: isInstance ? node.hier_path : activeGraph.instancePath ?? node.hier_path,
        moduleName: node.moduleName ?? activeGraph.moduleName ?? node.label,
        resolvedParams: {},
      });
    }

    const span = targetNode.node.span;
    if (!span) {
      return {
        jumped: false,
        usedUpstream: false,
        reason: `node '${targetNode.id}' has no SourceSpan1Based anchor`,
      };
    }

    const preferUpstream = opts?.preferUpstream ?? true;
    const editor = ctx.get('editor');
    if (preferUpstream) {
      const sourcemap = ctx.get('sourcemap');
      const upstream = await sourcemap?.resolveUpstream(span);
      if (upstream) {
        if (editor) {
          await editor.openSpan(upstream.upstreamSpan, { focus: true, highlight: true });
        }
        return {
          jumped: Boolean(editor),
          usedUpstream: true,
          generator: upstream.generator,
          span: upstream.upstreamSpan,
        };
      }
    }

    if (editor) {
      await editor.openSpan(span, { focus: true, highlight: true });
    }
    return {
      jumped: Boolean(editor),
      usedUpstream: false,
      span,
    };
  };

  const changeView = async (view: ModuleView): Promise<ConeSubgraph | undefined> => {
    const base = activeGraph;
    if (!base?.moduleName || !base.moduleView) return undefined;
    mountedDom?.updateStatusBar('Loading module connections…');
    try {
      const graph = await ctx.schematic.openModuleBlock(base.moduleName, base.instancePath, view);
      if (graph) await lastApplyPromise;
      return graph;
    } catch (error) {
      if (activeGraph === base) mountedDom?.updateStatusBar(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  };

  const expandGroup = (node: LayoutNode) =>
    changeView({ expanded: [...(activeGraph?.moduleView?.expanded ?? []), node.id] });
  const foldGroup = (node?: LayoutNode) => {
    const expanded = activeGraph?.moduleView?.expanded ?? [];
    const key = node?.node.parentGroup ?? expanded.at(-1);
    return changeView({ expanded: expanded.filter(id => id !== key && !id.startsWith(key + '/')) });
  };

  const expandDirection = async (
    direction: 'in' | 'out',
    nodeOrId?: LayoutNode | string,
    opts?: { stopAt?: 'seq' | 'port' | 'module'; maxDepth?: number; providerId?: string },
  ): Promise<ConeSubgraph | undefined> => {
    const targetNode: LayoutNode | undefined =
      typeof nodeOrId === 'string'
        ? currentLayout?.nodes.find((n) => n.id === nodeOrId)
        : (nodeOrId ?? controller.getSelectedNode());
    if (!targetNode) return undefined;
    if (activeGraph?.moduleView && currentLayout) {
      // Traverse visible wires up to the nearest folded frontier. Never pass
      // synthetic group IDs to a signal cone provider.
      const seen = new Set([targetNode.id]);
      let frontier = new Set(seen);
      for (let level = 0; level < (opts?.maxDepth ?? 3) && frontier.size; level++) {
        const next = new Set<string>();
        for (const edge of currentLayout.edges) {
          const here = direction === 'in' ? edge.toNodeId : edge.fromNodeId;
          const there = direction === 'in' ? edge.fromNodeId : edge.toNodeId;
          if (frontier.has(here) && !seen.has(there)) {
            next.add(there);
            seen.add(there);
          }
        }
        const groups = currentLayout.nodes.filter(n => n.node.groupSize && next.has(n.id));
        if (groups.length) {
          return changeView({ expanded: [...activeGraph.moduleView.expanded, ...groups.map(n => n.id)] });
        }
        frontier = next;
      }
      if (targetNode.node.groupSize) return expandGroup(targetNode);
    }
    const anchor = anchorOfNode(targetNode);
    return direction === 'in'
      ? ctx.schematic.traceFanIn(anchor, opts)
      : ctx.schematic.traceFanOut(anchor, opts);
  };

  // Register Dockview panel component.
  ctx.layout.registerPanelComponent('schematic-canvas', (container) => {
    mountedDom?.dispose();
    mountedDom = mountSchematicDom(container, controller, {
      onExpandGroup: node => { void expandGroup(node); },
      onCollapseGroup: node => { void foldGroup(node); },
      onOverview: () => { void changeView({ expanded: [] }); },
      onFind: focus => { void changeView({ expanded: activeGraph?.moduleView?.expanded ?? [], focus }); },
      onSelectEdge: edge => {
        updateGroups();
        mountedDom?.updateStatusBar(edge?.edge.signal ?? formatStatusText());
      },
      onSelectNode: node => {
        updateGroups(node);
        if (node?.node.groupSize) {
          mountedDom?.updateStatusBar([node.node.label, node.node.detail, 'Double-click to expand'].join(' · '));
          return;
        }
        mountedDom?.updateStatusBar(node?.node.detail
          ? [node.node.hier_path, node.node.detail].join(' · ') : formatStatusText());
      },
      onActivateNode: (node, preferUpstream) => {
        if (node.node.groupSize) void expandGroup(node);
        else void jumpToNodeSource(node, { preferUpstream });
      },
      onExpandFanIn: (node) => {
        void expandDirection('in', node);
      },
      onExpandFanOut: (node) => {
        void expandDirection('out', node);
      },
      onToggleClkRstWires: () => {
        hideGlobalClockResetWires = !hideGlobalClockResetWires;
        if (activeGraph) {
          void applyGraph(activeGraph, 'merge', 'direct');
        }
      },
      onClear: () => {
        ctx.schematic.clear();
      },
      onContextMenu: (pos, hit) => {
        const menu = ctx.get('contextMenu');
        if (!menu) return;
        const copyText = (txt: string) => {
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(txt).catch(() => {});
          }
        };
        if (hit?.kind === 'node' && hit.node) {
          const node = hit.node;
          const fold = node.node.parentGroup ? [{
            label: 'Fold Enclosing Group', action: () => void foldGroup(node),
          }] : [];
          if (node.node.groupSize) {
            menu.show(pos, [
              { label: 'Expand Group', action: () => void expandGroup(node) },
              { label: 'Expand Fan-In', action: () => void expandDirection('in', node) },
              { label: 'Expand Fan-Out', action: () => void expandDirection('out', node) },
              ...fold,
              { label: 'Module Overview', action: () => void changeView({ expanded: [] }) },
            ]);
            return;
          }
          const childModule = node.node.moduleName;
          menu.show(pos, [
            ...fold,
            ...(childModule ? [{
              label: 'Open Module Schematic · ' + childModule,
              action: () => void ctx.schematic.openModuleBlock(childModule, node.node.hier_path),
            }] : []),
            { label: 'Expand Fan-In', action: () => void expandDirection('in', node) },
            { label: 'Expand Fan-Out', action: () => void expandDirection('out', node) },
            { separator: true },
            { label: 'Jump to RTL Source', action: () => void jumpToNodeSource(node, { preferUpstream: false }) },
            { label: 'Jump to Upstream Source', action: () => void jumpToNodeSource(node, { preferUpstream: true }) },
            { label: 'Copy Hierarchy Path', action: () => copyText(node.node.hier_path) },
            { separator: true },
            { label: 'Fit to View', action: () => controller.fitToView(true) },
            { label: 'Clear Canvas', danger: true, action: () => ctx.schematic.clear() },
          ]);
        } else {
          menu.show(pos, [
            { label: 'Fit to View', action: () => controller.fitToView(true) },
            { label: 'Zoom In (+)', action: () => controller.zoomAt(1.2) },
            { label: 'Zoom Out (-)', action: () => controller.zoomAt(1 / 1.2) },
            { separator: true },
            {
              label: hideGlobalClockResetWires ? 'Show Clock / Reset Wires' : 'Hide Global Clock / Reset Wires',
              action: () => {
                hideGlobalClockResetWires = !hideGlobalClockResetWires;
                if (activeGraph) void applyGraph(activeGraph, 'merge', 'direct');
              },
            },
            { separator: true },
            { label: 'Clear Canvas', danger: true, action: () => ctx.schematic.clear() },
          ]);
        }
      },
    });
    mountedDom.updateStatusBar(formatStatusText());
    updateGroups();
    return () => {
      mountedDom?.dispose();
      mountedDom = undefined;
      panelOpened = false;
    };
  });

  if (config.openPanelOnStart) {
    ensurePanelOpen();
  }

  // Subscribe to neutral schematic, waveform live-value, and analysis revision events.
  ctx.on('schematic/graphChanged', (ev) => {
    const preserveAnchors = preserveAnchorsOnNextReplace && ev.mode === 'replace';
    preserveAnchorsOnNextReplace = false;
    // Invalidate any in-flight revision refresh whenever the user navigates to a different graph.
    if (ev.mode === 'replace' && !preserveAnchors) {
      revisionRefreshGen += 1;
    }
    const incremental = ev.reason === 'module-view' && !ev.graph.moduleView?.focus && !!ev.graph.moduleView?.expanded.length;
    lastApplyPromise = applyGraph(ev.graph, ev.mode, ev.reason, { preserveAnchors: preserveAnchors || incremental });
  });

  ctx.on('schematic/graphCleared', () => {
    layoutGen += 1;
    revisionRefreshGen += 1;
    lastApplyPromise = Promise.resolve(undefined);
    activeGraph = undefined;
    activeConeQuery = undefined;
    currentLayout = undefined;
    anchors.clear();
    revisionStale = false;
    controller.setRevisionStale(false);
    controller.setLayout(undefined);
    updateGroups();
    mountedDom?.updateStatusBar(formatStatusText());
  });

  ctx.on('schematic/liveValuesUpdated', (ev) => {
    applyLiveValueOverlay(ev.timePs, ev.values);
  });

  ctx.on('analysis/revisionChanged', (ev) => {
    if (!activeGraph || activeGraph.providerId !== ev.providerId || ev.revision <= activeGraph.revision) {
      return;
    }
    revisionStale = true;
    controller.setRevisionStale(true);
    mountedDom?.updateStatusBar(formatStatusText());

    if (!autoRefreshOnRevisionChange || !activeConeQuery || activeConeQuery.providerId !== ev.providerId) {
      return;
    }
    const provider = ctx.schematic
      .listDataProviders()
      .find((p) => p.id === activeConeQuery!.providerId);
    if (!provider) return;

    const myRefreshGen = ++revisionRefreshGen;
    const query = activeConeQuery;
    const fetchPromise =
      query.kind === 'diagnostic' && provider.getConeForDiagnostic
        ? provider.getConeForDiagnostic(query.diagnosticId)
        : query.kind === 'module' && provider.getModuleBlockGraph
          ? provider.getModuleBlockGraph(query.moduleName, query.instancePath, activeGraph.moduleView
              ? { expanded: activeGraph.moduleView.expanded } : undefined)
          : undefined;
    if (!fetchPromise) return;

    void fetchPromise
      .then(async (refreshed) => {
        const stillMatchesQuery =
          activeConeQuery &&
          activeConeQuery.kind === query.kind &&
          activeConeQuery.providerId === query.providerId &&
          (query.kind === 'diagnostic'
            ? activeConeQuery.kind === 'diagnostic' &&
              activeConeQuery.diagnosticId === query.diagnosticId
            : activeConeQuery.kind === 'module' && activeConeQuery.moduleName === query.moduleName);
        if (
          disposed ||
          myRefreshGen !== revisionRefreshGen ||
          !stillMatchesQuery ||
          !refreshed ||
          refreshed.revision < ev.revision
        ) {
          return;
        }
        // Publish through `ctx.schematic.renderSubgraph` so `SchematicService.getActiveGraph()`
        // and subsequent `traceFanIn`/`traceFanOut` merges operate on the refreshed snapshot while
        // preserving exact 0-px anchors for surviving nodes.
        preserveAnchorsOnNextReplace = true;
        try {
          ctx.schematic.renderSubgraph(query.kind === 'module'
            ? { ...refreshed, moduleName: query.moduleName, instancePath: query.instancePath } : refreshed, {
            mode: 'replace',
            reason: query.kind === 'diagnostic' ? 'diagnostic-cone' : 'module-block',
          });
        } finally {
          preserveAnchorsOnNextReplace = false;
        }
        await lastApplyPromise;
      })
      .catch(() => {
        // Retain non-intrusive stale banner if incremental refresh fails.
      });
  });

  // Hydrate any graph or live annotations already present in `ctx.schematic` before mount.
  const preExistingAnnotations = ctx.schematic.getLastAnnotations();
  if (preExistingAnnotations) {
    liveTimePs = preExistingAnnotations.timePs;
    liveValues = new Map(preExistingAnnotations.values);
    controller.setLiveTimestamp(liveTimePs);
  }
  const preExistingGraph = ctx.schematic.getActiveGraph();
  if (preExistingGraph) {
    lastApplyPromise = applyGraph(preExistingGraph, 'replace', preExistingGraph.moduleName ? 'module-block' : 'direct');
  }

  // Register neutral commands.
  ctx.command.registerCommand({
    id: 'schematic.openCone',
    title: 'Schematic: Open Fault Logic Cone for Diagnostic',
    category: 'Schematic',
    handler: async (providerId: unknown, diagnosticId: unknown) => {
      if (typeof diagnosticId !== 'string') {
        throw new Error('schematic.openCone requires (providerId, diagnosticId)');
      }
      const prov = typeof providerId === 'string' ? providerId : '';
      const graph = await ctx.schematic.openConeForDiagnostic(prov, diagnosticId);
      if (graph) {
        await lastApplyPromise;
      }
      return currentLayout;
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.openModuleBlock',
    title: 'Schematic: Open Module Block Diagram',
    category: 'Schematic',
    handler: async (moduleName: unknown) => {
      if (typeof moduleName !== 'string' || !moduleName.trim()) {
        throw new Error('schematic.openModuleBlock requires a moduleName string');
      }
      const graph = await ctx.schematic.openModuleBlock(moduleName);
      if (graph) {
        await lastApplyPromise;
      }
      return currentLayout;
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.renderSubgraph',
    title: 'Schematic: Render ConeSubgraph',
    category: 'Schematic',
    handler: async (graph: unknown, rawOpts?: unknown) => {
      if (!graph || typeof graph !== 'object') {
        throw new Error('schematic.renderSubgraph requires a ConeSubgraph object');
      }
      const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : undefined) as
        | { mode?: SchematicGraphChangeMode; reason?: SchematicChangeReason }
        | undefined;
      const mode = opts?.mode ?? 'replace';
      const reason = opts?.reason ?? 'direct';
      ctx.schematic.renderSubgraph(graph as ConeSubgraph, { mode, reason });
      await lastApplyPromise;
      return currentLayout;
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.expandFanIn',
    title: 'Schematic: Expand Upstream Fan-In (Anchored)',
    category: 'Schematic',
    handler: async (nodeId?: unknown, rawOpts?: unknown) => {
      const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : undefined) as
        | { stopAt?: 'seq' | 'port' | 'module'; maxDepth?: number; providerId?: string }
        | undefined;
      const merged = await expandDirection(
        'in',
        typeof nodeId === 'string' ? nodeId : undefined,
        opts,
      );
      if (merged) {
        await lastApplyPromise;
      }
      return currentLayout;
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.expandFanOut',
    title: 'Schematic: Expand Downstream Fan-Out (Anchored)',
    category: 'Schematic',
    handler: async (nodeId?: unknown, rawOpts?: unknown) => {
      const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : undefined) as
        | { stopAt?: 'seq' | 'port' | 'module'; maxDepth?: number; providerId?: string }
        | undefined;
      const merged = await expandDirection(
        'out',
        typeof nodeId === 'string' ? nodeId : undefined,
        opts,
      );
      if (merged) {
        await lastApplyPromise;
      }
      return currentLayout;
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.tracePath',
    title: 'Schematic: Trace Path Between Two Anchors',
    category: 'Schematic',
    handler: async (src: unknown, dst: unknown, providerId?: unknown) => {
      if (!src || !dst || typeof src !== 'object' || typeof dst !== 'object') {
        throw new Error('schematic.tracePath requires (srcAnchor, dstAnchor)');
      }
      const graph = await ctx.schematic.tracePathBetween(
        src as ObjectAnchor,
        dst as ObjectAnchor,
        typeof providerId === 'string' ? providerId : undefined,
      );
      if (graph) {
        await lastApplyPromise;
      }
      return currentLayout;
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.selectNode',
    title: 'Schematic: Select Node by ID',
    category: 'Schematic',
    handler: (nodeId?: unknown) => {
      controller.selectNode(typeof nodeId === 'string' ? nodeId : undefined);
      mountedDom?.updateStatusBar(formatStatusText());
      return controller.getSelectedNode();
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.jumpToNodeSource',
    title: 'Schematic: Jump to Node Source (with Upstream SourceMap)',
    category: 'Schematic',
    handler: async (nodeId?: unknown, rawOpts?: unknown) => {
      const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : undefined) as
        | { preferUpstream?: boolean }
        | undefined;
      return jumpToNodeSource(typeof nodeId === 'string' ? nodeId : undefined, opts);
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.fitView',
    title: 'Schematic: Fit View',
    category: 'Schematic',
    handler: () => {
      controller.fitToView(true);
      return controller.getViewport();
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.zoom',
    title: 'Schematic: Zoom Viewport',
    category: 'Schematic',
    handler: (factor: unknown) => {
      const num = typeof factor === 'number' && Number.isFinite(factor) && factor > 0 ? factor : 1.2;
      controller.zoomAt(num);
      return controller.getViewport();
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.toggleClockResetWires',
    title: 'Schematic: Toggle Global Clock/Reset Wires',
    category: 'Schematic',
    handler: async () => {
      hideGlobalClockResetWires = !hideGlobalClockResetWires;
      if (activeGraph) {
        await applyGraph(activeGraph, 'merge', 'direct');
      }
      return { hideGlobalClockResetWires };
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.paintNow',
    title: 'Schematic: Flush Pending Canvas Paint',
    category: 'Schematic',
    handler: () => ({
      painted: controller.paintNow(),
      paintCount: controller.getPaintCount(),
    }),
  });

  ctx.command.registerCommand({
    id: 'schematic.clear',
    title: 'Schematic: Clear Canvas',
    category: 'Schematic',
    handler: () => {
      ctx.schematic.clear();
      return { cleared: true };
    },
  });

  ctx.command.registerCommand({
    id: 'schematic.getState',
    title: 'Schematic: Inspect Current State',
    category: 'Schematic',
    handler: (): SchematicPluginState => ({
      activeGraph,
      layout: currentLayout,
      selectedNodeId: controller.getSelectedNode()?.id,
      viewport: controller.getViewport(),
      paintCount: controller.getPaintCount(),
      hideGlobalClockResetWires,
      liveTimePs,
      revisionStale,
      anchoredNodeCount: anchors.size,
    }),
  });
}

const SchematicPlugin = { name, inject, apply };
export default SchematicPlugin;
