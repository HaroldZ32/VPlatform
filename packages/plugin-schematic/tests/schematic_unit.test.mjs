import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import { createSourceSpan1Based } from '@vplatform/contracts';
import SchematicPlugin, {
  SchematicCanvasController,
  SpatialIndex2D,
  classifyLiveValue,
  computeSchematicLayout,
  detectCombLoops,
} from '../dist/index.js';

function createMockCanvas2D() {
  const calls = [];
  const texts = [];
  const ctx = {
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    font: '11px monospace',
    shadowBlur: 0,
    save: () => calls.push('save'),
    restore: () => calls.push('restore'),
    clearRect: () => calls.push('clearRect'),
    setTransform: () => calls.push('setTransform'),
    beginPath: () => calls.push('beginPath'),
    closePath: () => calls.push('closePath'),
    moveTo: () => calls.push('moveTo'),
    lineTo: () => calls.push('lineTo'),
    rect: () => calls.push('rect'),
    fillRect: () => calls.push('fillRect'),
    strokeRect: () => calls.push('strokeRect'),
    fill: () => calls.push('fill'),
    stroke: () => calls.push('stroke'),
    setLineDash: () => calls.push('setLineDash'),
    fillText: (text) => {
      calls.push('fillText');
      texts.push(text);
    },
  };
  return { ctx, calls, texts };
}

function buildSyntheticCone(nodeCount) {
  const nodes = [];
  const edges = [];
  for (let i = 0; i < nodeCount; i += 1) {
    const kind =
      i < 4 ? 'port_feedthrough' : i % 5 === 0 ? 'seq_flop' : i % 7 === 0 ? 'module_box' : 'comb_op';
    nodes.push({
      id: `n_${i}`,
      kind,
      label: `cell_${i}`,
      hier_path: `soc_top.u_core.cell_${i}`,
      ports: [
        { id: 'd', name: 'd', dir: 'in', width: i % 3 === 0 ? 32 : 1, role: 'data' },
        { id: 'clk', name: 'clk', dir: 'in', width: 1, role: 'clk' },
        { id: 'q', name: 'q', dir: 'out', width: i % 3 === 0 ? 32 : 1, role: 'data' },
      ],
    });
    if (i >= 4) {
      edges.push({
        id: `e_${i}_a`,
        from: `n_${i - 4}:q`,
        to: `n_${i}:d`,
        signal: `sig_${i - 4}`,
        width: i % 3 === 0 ? 32 : 1,
      });
      if (i >= 7 && i % 2 === 0) {
        edges.push({
          id: `e_${i}_b`,
          from: `n_${i - 7}:q`,
          to: `n_${i}:d`,
          signal: `bus_${i - 7}`,
          width: 16,
        });
      }
    }
  }
  return {
    providerId: 'mock-engine',
    revision: 1,
    diagnostic_id: 'diag-100',
    rule_id: 'TIMING_CONE',
    nodes,
    edges,
  };
}

test('M2-T1 AC: 100-node logic cone layout completes strictly under 80ms with zero overlapping nodes', () => {
  const cone = buildSyntheticCone(100);
  const res = computeSchematicLayout(cone);

  assert.equal(res.nodes.length, 100);
  assert.ok(
    res.layoutDurationMs < 80,
    `100-node layout must complete in < 80ms (AC), took ${res.layoutDurationMs}ms`,
  );
  assert.equal(res.capped, false);

  // Verify zero node-box overlaps anywhere in the 100-node layout.
  for (let i = 0; i < res.nodes.length; i += 1) {
    const a = res.nodes[i];
    for (let j = i + 1; j < res.nodes.length; j += 1) {
      const b = res.nodes[j];
      const overlaps =
        a.x < b.x + b.width &&
        a.x + a.width > b.x &&
        a.y < b.y + b.height &&
        a.y + a.height > b.y;
      assert.equal(overlaps, false, `nodes ${a.id} and ${b.id} must not overlap`);
    }
  }
});

test('CombLoop Tarjan detection highlights cycle nodes & edges while keeping DAG layering intact', () => {
  const graph = {
    providerId: 'mock-engine',
    revision: 3,
    rule_id: 'COMB_LOOP',
    nodes: [
      { id: 'in_a', kind: 'port_feedthrough', label: 'in_a', hier_path: 'top.in_a' },
      { id: 'g1', kind: 'comb_op', label: 'xor_1', hier_path: 'top.u_loop.xor_1', highlight: 'root_cause' },
      { id: 'g2', kind: 'comb_op', label: 'and_2', hier_path: 'top.u_loop.and_2' },
      { id: 'out_y', kind: 'port_feedthrough', label: 'out_y', hier_path: 'top.out_y' },
    ],
    edges: [
      { id: 'e0', from: 'in_a', to: 'g1', signal: 'in_a', width: 1 },
      { id: 'e1', from: 'g1', to: 'g2', signal: 'loop_ab', width: 1 },
      { id: 'e2', from: 'g2', to: 'g1', signal: 'loop_ba', width: 1 },
      { id: 'e3', from: 'g2', to: 'out_y', signal: 'out_y', width: 1 },
    ],
  };

  const loop = detectCombLoops(graph.nodes, graph.edges);
  assert.equal(loop.loopNodeIds.has('g1'), true);
  assert.equal(loop.loopNodeIds.has('g2'), true);
  assert.equal(loop.loopNodeIds.has('in_a'), false);
  assert.equal(loop.loopEdgeIds.has('e1'), true);
  assert.equal(loop.loopEdgeIds.has('e2'), true);

  const layout = computeSchematicLayout(graph);
  assert.equal(layout.loopNodeCount, 2);
  assert.equal(layout.loopEdgeCount, 2);
  const feedbackEdge = layout.edges.find((e) => e.id === 'e2');
  assert.equal(feedbackEdge?.isLoopEdge, true);
  assert.ok((feedbackEdge?.points.length ?? 0) >= 4, 'loop feedback edge routes cleanly outside boxes');
});

test('Incremental fan-in / fan-out expansion preserves 0-px anchor drift on existing nodes with 0 overlaps', () => {
  const initialGraph = {
    providerId: 'mock-engine',
    revision: 1,
    nodes: [
      { id: 'alu', kind: 'comb_op', label: 'u_alu', hier_path: 'top.u_alu' },
      { id: 'reg', kind: 'seq_flop', label: 'u_reg', hier_path: 'top.u_reg' },
    ],
    edges: [{ id: 'e_ar', from: 'alu', to: 'reg', signal: 'alu_res', width: 32 }],
  };

  const baseLayout = computeSchematicLayout(initialGraph);
  const anchors = new Map(baseLayout.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));

  const expandedGraph = {
    ...initialGraph,
    revision: 2,
    nodes: [
      ...initialGraph.nodes,
      { id: 'drv_a', kind: 'seq_flop', label: 'op_a_q', hier_path: 'top.op_a_q' },
      { id: 'drv_b', kind: 'seq_flop', label: 'op_b_q', hier_path: 'top.op_b_q' },
      { id: 'sink_out', kind: 'module_box', label: 'u_wb', hier_path: 'top.u_wb' },
    ],
    edges: [
      ...initialGraph.edges,
      { id: 'e_da', from: 'drv_a', to: 'alu', signal: 'op_a', width: 32 },
      { id: 'e_db', from: 'drv_b', to: 'alu', signal: 'op_b', width: 32 },
      { id: 'e_so', from: 'reg', to: 'sink_out', signal: 'wb_data', width: 32 },
    ],
  };

  const expandedLayout = computeSchematicLayout(expandedGraph, { anchors });
  for (const prev of baseLayout.nodes) {
    const after = expandedLayout.nodes.find((n) => n.id === prev.id);
    assert.ok(after, `anchored node ${prev.id} must remain present`);
    assert.equal(after.anchored, true);
    assert.equal(after.x, prev.x, `anchored node ${prev.id} X must not jump`);
    assert.equal(after.y, prev.y, `anchored node ${prev.id} Y must not jump`);
  }

  const drvA = expandedLayout.nodes.find((n) => n.id === 'drv_a');
  const alu = expandedLayout.nodes.find((n) => n.id === 'alu');
  const sinkOut = expandedLayout.nodes.find((n) => n.id === 'sink_out');
  const reg = expandedLayout.nodes.find((n) => n.id === 'reg');
  assert.ok(drvA.x < alu.x, 'fan-in driver placed to the left of anchored target');
  assert.ok(sinkOut.x > reg.x, 'fan-out sink placed to the right of anchored driver');

  // Verify 0 overlaps among all 5 nodes.
  for (let i = 0; i < expandedLayout.nodes.length; i += 1) {
    const a = expandedLayout.nodes[i];
    for (let j = i + 1; j < expandedLayout.nodes.length; j += 1) {
      const b = expandedLayout.nodes[j];
      const overlap =
        a.x < b.x + b.width &&
        a.x + a.width > b.x &&
        a.y < b.y + b.height &&
        a.y + a.height > b.y;
      assert.equal(overlap, false, `${a.id} must not overlap ${b.id}`);
    }
  }
});

test('SpatialIndex2D STR R-tree matches brute-force search and CanvasController maintains strict 0 FPS idle', async () => {
  const index = new SpatialIndex2D(4);
  const items = Array.from({ length: 60 }, (_, i) => ({
    minX: (i % 10) * 50,
    minY: Math.floor(i / 10) * 40,
    maxX: (i % 10) * 50 + 30,
    maxY: Math.floor(i / 10) * 40 + 25,
    data: `item_${i}`,
  }));
  index.load(items);

  const query = { minX: 90, minY: 35, maxX: 260, maxY: 145 };
  const indexedIds = new Set(index.search(query).map((x) => x.data));
  const bruteIds = new Set(
    items
      .filter(
        (x) =>
          x.minX <= query.maxX &&
          x.maxX >= query.minX &&
          x.minY <= query.maxY &&
          x.maxY >= query.minY,
      )
      .map((x) => x.data),
  );
  assert.deepEqual(indexedIds, bruteIds);

  // Verify strict 0 FPS idle repaint rate & VNC Crisp Mode on CanvasController.
  const { ctx, texts } = createMockCanvas2D();
  const controller = new SchematicCanvasController({
    ctx2d: ctx,
    width: 800,
    height: 500,
    vncCrisp: true,
  });

  const layout = computeSchematicLayout(buildSyntheticCone(12), {
    liveValues: new Map([['sig_0', "1'bx"], ['sig_1', "8'hA5"]]),
  });
  controller.setLayout(layout, { autoFit: true });
  controller.paintNow();
  assert.equal(controller.getPaintCount(), 1);
  assert.equal(controller.isPendingPaint(), false);
  assert.ok(texts.includes("1'bx"));
  assert.ok(texts.includes("8'hA5"));

  // Wait 120ms idle — MUST perform 0 repaints (strict 0 FPS idle over VNC!).
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(controller.getPaintCount(), 1, 'idle schematic canvas must strictly stay at 0 FPS');

  // Hit-testing node center returns exact node via R-tree.
  const n0 = layout.nodes[0];
  const hit = controller.hitTestWorld(n0.x + n0.width * 0.5, n0.y + n0.height * 0.5);
  assert.equal(hit?.kind, 'node');
  assert.equal(hit?.id, n0.id);

  // Verify classifyLiveValue distinguishes 0x hex prefix vs Verilog unknown X/Z.
  assert.equal(classifyLiveValue('0xDEADBEEF'), 'normal');
  assert.equal(classifyLiveValue("8'hA5"), 'normal');
  assert.equal(classifyLiveValue("8'hX5"), 'x');
  assert.equal(classifyLiveValue("4'b10z0"), 'z');

  controller.dispose();
});

test('SchematicPlugin integrates ctx.schematic, ctx.sourcemap upstream jump, live values, and clean LIFO unmount', async () => {
  const ctx = new Context();
  const commands = new Map();
  const openedSpans = [];
  const providers = new Map();
  let activeGraph;
  let lastAnnotations;

  class MockCommand extends Service {
    constructor(c) {
      super(c, 'command');
    }
    registerCommand(cmd) {
      commands.set(cmd.id, cmd);
      const off = () => commands.delete(cmd.id);
      this.ctx.effect(() => off);
      return off;
    }
    async executeCommand(id, ...args) {
      const cmd = commands.get(id);
      if (!cmd) throw new Error(`missing command ${id}`);
      return cmd.handler(...args);
    }
    listCommands() {
      return Array.from(commands.values()).map(({ handler: _h, ...m }) => m);
    }
  }

  class MockLayout extends Service {
    constructor(c) {
      super(c, 'layout');
      this.panels = [];
      this.crisp = true;
    }
    registerPanelComponent(_name, _factory) {
      return () => {};
    }
    openPanel(spec) {
      this.panels.push(spec);
      return () => {};
    }
    closePanel() {}
    listPanels() {
      return this.panels;
    }
    setVncCrispMode(v) {
      this.crisp = v;
    }
    isVncCrispMode() {
      return this.crisp;
    }
    exportLayoutJson() {
      return {};
    }
    restoreLayoutJson() {}
  }

  class MockSchematic extends Service {
    constructor(c) {
      super(c, 'schematic');
    }
    registerDataProvider(p) {
      providers.set(p.id, p);
      return () => providers.delete(p.id);
    }
    listDataProviders() {
      return Array.from(providers.values());
    }
    renderSubgraph(graph, opts) {
      activeGraph = graph;
      this.ctx[Context.root].emit('schematic/graphChanged', {
        graph,
        mode: opts?.mode ?? 'replace',
        reason: opts?.reason ?? 'direct',
      });
    }
    async openConeForDiagnostic(providerId, diagnosticId) {
      const p = providers.get(providerId);
      const g = await p.getConeForDiagnostic(diagnosticId);
      activeGraph = g;
      this.ctx[Context.root].emit('schematic/graphChanged', {
        graph: g,
        mode: 'replace',
        reason: 'diagnostic-cone',
      });
      return g;
    }
    async openModuleBlock(modName) {
      const p = providers.values().next().value;
      const g = await p.getModuleBlockGraph(modName);
      activeGraph = g;
      this.ctx[Context.root].emit('schematic/graphChanged', {
        graph: g,
        mode: 'replace',
        reason: 'module-block',
      });
      return g;
    }
    async traceFanIn(anchor, opts) {
      const p = providers.values().next().value;
      const delta = await p.traceFanIn(anchor, opts ?? { stopAt: 'seq', maxDepth: 3 });
      const nodeMap = new Map(activeGraph.nodes.map((n) => [n.id, n]));
      for (const n of delta.nodes) if (!nodeMap.has(n.id)) nodeMap.set(n.id, n);
      const edgeMap = new Map(activeGraph.edges.map((e) => [e.id, e]));
      for (const e of delta.edges) if (!edgeMap.has(e.id)) edgeMap.set(e.id, e);
      activeGraph = {
        ...activeGraph,
        nodes: Array.from(nodeMap.values()),
        edges: Array.from(edgeMap.values()),
      };
      this.ctx[Context.root].emit('schematic/graphChanged', {
        graph: activeGraph,
        mode: 'merge',
        reason: 'fan-in',
      });
      return activeGraph;
    }
    async traceFanOut() {
      return undefined;
    }
    async tracePathBetween() {
      return undefined;
    }
    getActiveGraph() {
      return activeGraph;
    }
    clear() {
      activeGraph = undefined;
      this.ctx[Context.root].emit('schematic/graphCleared');
    }
    annotateLiveValues(timePs, valuesByHierPath) {
      lastAnnotations = { timePs, values: new Map(valuesByHierPath) };
      this.ctx[Context.root].emit('schematic/liveValuesUpdated', lastAnnotations);
    }
    getLastAnnotations() {
      return lastAnnotations;
    }
  }

  class MockEditor extends Service {
    constructor(c) {
      super(c, 'editor');
    }
    async openSpan(span) {
      openedSpans.push(span);
    }
  }

  class MockHierarchy extends Service {
    constructor(c) {
      super(c, 'hierarchy');
    }
    setActiveInstance(instance) {
      this.active = instance;
    }
  }

  const genSpan = createSourceSpan1Based({
    file: '/proj/build/Alu.sv',
    start_line: 42,
    start_col: 5,
    end_line: 42,
    end_col: 18,
  });
  const scalaSpan = createSourceSpan1Based({
    file: '/proj/src/main/scala/Alu.scala',
    start_line: 19,
    start_col: 7,
    end_line: 19,
    end_col: 24,
  });

  class MockSourceMap extends Service {
    constructor(c) {
      super(c, 'sourcemap');
    }
    async resolveUpstream(span) {
      if (span.file.endsWith('/Alu.sv')) {
        return { generator: 'chisel-firtool', generatedSpan: span, upstreamSpan: scalaSpan };
      }
      return undefined;
    }
  }

  await ctx.use(MockCommand);
  await ctx.use(MockLayout);
  await ctx.use(MockSchematic);
  await ctx.use(MockEditor);
  await ctx.use(MockHierarchy);
  await ctx.use(MockSourceMap);

  const moduleRequests = [];
  ctx.schematic.registerDataProvider({
    id: 'mock-provider',
    getModuleBlockGraph: async (moduleName, instancePath) => {
      moduleRequests.push([moduleName, instancePath]);
      return {
        providerId: 'mock-provider', revision: moduleRequests.length, moduleName, instancePath: 'top.u_alu',
        nodes: [
          { id: 'in', kind: 'port_feedthrough', label: 'a', hier_path: 'top.u_alu.a', span: genSpan },
          { id: 'op', kind: 'comb_op', label: 'sum', hier_path: 'top.u_alu.sum', span: genSpan },
          { id: 'reg', kind: 'module_box', label: 'r · reg8', moduleName: 'reg8', hier_path: 'top.u_alu.r', span: genSpan },
        ], edges: [],
      };
    },
    getConeForDiagnostic: async (diagId) => ({
      providerId: 'mock-provider',
      revision: 1,
      diagnostic_id: diagId,
      rule_id: 'LATCH_INFER',
      nodes: [
        {
          id: 'u_alu',
          kind: 'comb_op',
          label: 'AluComb',
          hier_path: 'soc_top.u_alu',
          span: genSpan,
          highlight: 'root_cause',
        },
      ],
      edges: [],
    }),
    traceFanIn: async () => ({
      providerId: 'mock-provider',
      revision: 1,
      nodes: [
        { id: 'u_in', kind: 'seq_flop', label: 'in_reg', hier_path: 'soc_top.in_reg' },
        { id: 'u_alu', kind: 'comb_op', label: 'AluComb', hier_path: 'soc_top.u_alu', span: genSpan },
      ],
      edges: [{ id: 'e_in', from: 'u_in', to: 'u_alu', signal: 'in_data', width: 8 }],
    }),
  });

  const mockCanvas = createMockCanvas2D();
  const fork = ctx.plugin(SchematicPlugin, {
    canvasContext: mockCanvas.ctx,
    scheduleFrame: (cb) => {
      cb();
      return () => {};
    },
  });
  await Promise.resolve();

  // 1. Open diagnostic cone via neutral command.
  const layout1 = await ctx.command.executeCommand('schematic.openCone', 'mock-provider', 'd-1');
  assert.equal(layout1.nodes.length, 1);
  const aluPos1 = { x: layout1.nodes[0].x, y: layout1.nodes[0].y };

  // 2. Incremental anchored fan-in preserves u_alu coordinates verbatim.
  const layout2 = await ctx.command.executeCommand('schematic.expandFanIn', 'u_alu');
  assert.equal(layout2.nodes.length, 2);
  const aluAfter = layout2.nodes.find((n) => n.id === 'u_alu');
  assert.equal(aluAfter.x, aluPos1.x);
  assert.equal(aluAfter.y, aluPos1.y);

  // 3. Live waveform values update edge overlay with exactly +1 repaint.
  const stateBefore = await ctx.command.executeCommand('schematic.getState');
  ctx.schematic.annotateLiveValues(50000n, new Map([['in_data', "8'hX3"]]));
  const stateAfter = await ctx.command.executeCommand('schematic.getState');
  assert.equal(stateAfter.paintCount, stateBefore.paintCount + 1);
  assert.equal(stateAfter.liveTimePs, 50000n);
  assert.equal(stateAfter.layout.edges[0].liveValue, "8'hX3");
  assert.equal(stateAfter.layout.edges[0].liveValueState, 'x');

  // 4. Jump to node source automatically resolves upstream Scala span via ctx.sourcemap!
  const upJump = await ctx.command.executeCommand('schematic.jumpToNodeSource', 'u_alu', {
    preferUpstream: true,
  });
  assert.equal(upJump.jumped, true);
  assert.equal(upJump.usedUpstream, true);
  assert.equal(upJump.generator, 'chisel-firtool');
  assert.equal(openedSpans[0].file, '/proj/src/main/scala/Alu.scala');
  assert.equal(openedSpans[0].start_line, 19);

  // 5. Explicit RTL jump bypasses sourcemap and opens generated Alu.sv.
  const rtlJump = await ctx.command.executeCommand('schematic.jumpToNodeSource', 'u_alu', {
    preferUpstream: false,
  });
  assert.equal(rtlJump.usedUpstream, false);
  assert.equal(openedSpans[1].file, '/proj/build/Alu.sv');
  assert.equal(ctx.hierarchy.active.activeHierPath, 'soc_top.u_alu', 'diagnostic cones retain the node path');

  // 6. Analysis revision drift flags cone as stale non-intrusively.
  ctx.emit('analysis/revisionChanged', {
    providerId: 'mock-provider',
    revision: 2,
    snapshotId: 'snap-2',
    activeFindings: 1,
    waivedFindings: 0,
    affectedUris: [],
  });
  const staleState = await ctx.command.executeCommand('schematic.getState');
  assert.equal(staleState.revisionStale, true);

  // A module refresh must use its definition and instance, even when the first node is a port.
  await ctx.command.executeCommand('schematic.openModuleBlock', 'alu');
  for (const id of ['in', 'op']) {
    await ctx.command.executeCommand('schematic.jumpToNodeSource', id, { preferUpstream: false });
    assert.equal(ctx.hierarchy.active.moduleName, 'alu');
    assert.equal(ctx.hierarchy.active.activeHierPath, 'top.u_alu', 'the next trace must start at the instance');
  }
  await ctx.command.executeCommand('schematic.jumpToNodeSource', 'reg', { preferUpstream: false });
  assert.equal(ctx.hierarchy.active.moduleName, 'reg8');
  assert.equal(ctx.hierarchy.active.activeHierPath, 'top.u_alu.r');
  const panelOpens = ctx.layout.listPanels().length;
  ctx.emit('analysis/revisionChanged', { providerId: 'mock-provider', revision: 2 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(moduleRequests, [['alu', undefined], ['alu', 'top.u_alu']]);
  assert.equal(ctx.layout.listPanels().length, panelOpens, 'background refresh must not steal focus');
  assert.equal((await ctx.command.executeCommand('schematic.getState')).activeGraph.revision, 2);

  // 7. Clean LIFO disposal removes commands cleanly.
  await fork.dispose();
  assert.equal(
    ctx.command.listCommands().some((c) => c.id.startsWith('schematic.')),
    false,
  );
  await ctx.fiber.dispose();
});

test('Regression: registered feedback (seq_flop -> comb_op -> seq_flop) is NOT flagged as CombLoop', () => {
  const syncFeedbackGraph = {
    providerId: 'mock-engine',
    revision: 1,
    nodes: [
      { id: 'acc_q', kind: 'seq_flop', label: 'acc_q', hier_path: 'top.acc_q' },
      { id: 'adder', kind: 'comb_op', label: 'add_1', hier_path: 'top.add_1' },
    ],
    edges: [
      { id: 'e_q_to_add', from: 'acc_q', to: 'adder', signal: 'acc_q', width: 8 },
      { id: 'e_add_to_d', from: 'adder', to: 'acc_q', signal: 'acc_d', width: 8 },
    ],
  };

  const loop = detectCombLoops(syncFeedbackGraph.nodes, syncFeedbackGraph.edges);
  assert.equal(loop.loopNodeIds.size, 0, 'synchronous flip-flop breaks combinational loop');
  assert.equal(loop.loopEdgeIds.size, 0);

  const layout = computeSchematicLayout(syncFeedbackGraph);
  assert.equal(layout.loopNodeCount, 0);
  assert.equal(layout.loopEdgeCount, 0);
  assert.equal(layout.nodes.length, 2);
  assert.equal(layout.edges.length, 2);
});

test('Regression: layer-skipping bypass edge (A -> C over B) routes cleanly around intermediate node box B', () => {
  const skipGraph = {
    providerId: 'mock-engine',
    revision: 1,
    nodes: [
      { id: 'A', kind: 'comb_op', label: 'node_A', hier_path: 'top.A' },
      { id: 'B', kind: 'comb_op', label: 'node_B', hier_path: 'top.B' },
      { id: 'C', kind: 'comb_op', label: 'node_C', hier_path: 'top.C' },
    ],
    edges: [
      { id: 'e_ab', from: 'A', to: 'B', signal: 'ab', width: 8 },
      { id: 'e_bc', from: 'B', to: 'C', signal: 'bc', width: 8 },
      { id: 'e_ac', from: 'A', to: 'C', signal: 'bypass_ac', width: 8 },
    ],
  };

  const layout = computeSchematicLayout(skipGraph);
  const nodeB = layout.nodes.find((n) => n.id === 'B');
  const bypass = layout.edges.find((e) => e.id === 'e_ac');
  assert.ok(nodeB && bypass);
  assert.ok(bypass.points.length >= 4, 'layer-skipping bypass must route around B via orthogonal detour');

  for (let i = 0; i < bypass.points.length - 1; i += 1) {
    const p1 = bypass.points[i];
    const p2 = bypass.points[i + 1];
    if (p1.y === p2.y) {
      const minX = Math.min(p1.x, p2.x);
      const maxX = Math.max(p1.x, p2.x);
      const hitsB =
        p1.y >= nodeB.y && p1.y <= nodeB.y + nodeB.height && maxX >= nodeB.x && minX <= nodeB.x + nodeB.width;
      assert.equal(hitsB, false, `horizontal bypass segment ${i} must not cut through B`);
    } else if (p1.x === p2.x) {
      const minY = Math.min(p1.y, p2.y);
      const maxY = Math.max(p1.y, p2.y);
      const hitsB =
        p1.x >= nodeB.x && p1.x <= nodeB.x + nodeB.width && maxY >= nodeB.y && minY <= nodeB.y + nodeB.height;
      assert.equal(hitsB, false, `vertical bypass segment ${i} must not cut through B`);
    }
  }
});

test('Regression: live waveform values arriving while async layout is pending are reapplied on layout completion', async () => {
  const ctx = new Context();
  const commands = new Map();
  let activeGraph;
  let lastAnnotations;

  class MockCommand extends Service {
    constructor(c) {
      super(c, 'command');
    }
    registerCommand(cmd) {
      commands.set(cmd.id, cmd);
      return () => commands.delete(cmd.id);
    }
    async executeCommand(id, ...args) {
      return commands.get(id).handler(...args);
    }
    listCommands() {
      return Array.from(commands.values());
    }
  }
  class MockLayout extends Service {
    constructor(c) {
      super(c, 'layout');
    }
    registerPanelComponent() {
      return () => {};
    }
    openPanel() {
      return () => {};
    }
    closePanel() {}
    listPanels() {
      return [];
    }
    setVncCrispMode() {}
    isVncCrispMode() {
      return true;
    }
    exportLayoutJson() {
      return {};
    }
    restoreLayoutJson() {}
  }
  class MockSchematic extends Service {
    constructor(c) {
      super(c, 'schematic');
    }
    registerDataProvider() {
      return () => {};
    }
    listDataProviders() {
      return [];
    }
    renderSubgraph(graph, opts) {
      activeGraph = graph;
      this.ctx[Context.root].emit('schematic/graphChanged', {
        graph,
        mode: opts?.mode ?? 'replace',
        reason: opts?.reason ?? 'direct',
      });
    }
    async openConeForDiagnostic() {
      return undefined;
    }
    async openModuleBlock() {
      return undefined;
    }
    async traceFanIn() {
      return undefined;
    }
    async traceFanOut() {
      return undefined;
    }
    async tracePathBetween() {
      return undefined;
    }
    getActiveGraph() {
      return activeGraph;
    }
    clear() {}
    annotateLiveValues(timePs, valuesByHierPath) {
      lastAnnotations = { timePs, values: new Map(valuesByHierPath) };
      this.ctx[Context.root].emit('schematic/liveValuesUpdated', lastAnnotations);
    }
    getLastAnnotations() {
      return lastAnnotations;
    }
  }

  await ctx.use(MockCommand);
  await ctx.use(MockLayout);
  await ctx.use(MockSchematic);

  let releaseLayout;
  const delayedRunner = {
    compute: async (graph, opts) => {
      const preComputed = computeSchematicLayout(graph, opts);
      await new Promise((r) => {
        releaseLayout = r;
      });
      return preComputed;
    },
    dispose: () => {},
  };

  const mockCanvas = createMockCanvas2D();
  const fork = ctx.plugin(SchematicPlugin, {
    layoutRunner: delayedRunner,
    canvasContext: mockCanvas.ctx,
    scheduleFrame: (cb) => {
      cb();
      return () => {};
    },
  });
  await Promise.resolve();

  // Start async layout with empty liveValues.
  const renderP = ctx.command.executeCommand('schematic.renderSubgraph', {
    providerId: 'mock',
    revision: 1,
    nodes: [
      { id: 'n1', kind: 'seq_flop', label: 'r1', hier_path: 'top.r1' },
      { id: 'n2', kind: 'comb_op', label: 'c2', hier_path: 'top.c2' },
    ],
    edges: [{ id: 'e1', from: 'n1', to: 'n2', signal: 'sig_live', width: 8 }],
  });

  // Waveform cursor update arrives WHILE async layout worker is still computing!
  ctx.schematic.annotateLiveValues(77700n, new Map([['sig_live', "8'hF0"]]));
  releaseLayout();
  const finalLayout = await renderP;

  assert.equal(finalLayout.edges[0].liveValue, "8'hF0");
  const st = await ctx.command.executeCommand('schematic.getState');
  assert.equal(st.liveTimePs, 77700n);
  assert.equal(st.layout.edges[0].liveValue, "8'hF0");

  await fork.dispose();
  await ctx.fiber.dispose();
});

test('Regression: revision refresh syncs SchematicService activeGraph (for fan-in) and cancels when navigating away', async () => {
  const ctx = new Context();
  const commands = new Map();
  const providers = new Map();
  let activeGraph;

  class MockCommand extends Service {
    constructor(c) {
      super(c, 'command');
    }
    registerCommand(cmd) {
      commands.set(cmd.id, cmd);
      return () => commands.delete(cmd.id);
    }
    async executeCommand(id, ...args) {
      return commands.get(id).handler(...args);
    }
    listCommands() {
      return Array.from(commands.values());
    }
  }
  class MockLayout extends Service {
    constructor(c) {
      super(c, 'layout');
    }
    registerPanelComponent() {
      return () => {};
    }
    openPanel() {
      return () => {};
    }
    closePanel() {}
    listPanels() {
      return [];
    }
    setVncCrispMode() {}
    isVncCrispMode() {
      return true;
    }
    exportLayoutJson() {
      return {};
    }
    restoreLayoutJson() {}
  }
  class MockSchematic extends Service {
    constructor(c) {
      super(c, 'schematic');
    }
    registerDataProvider(p) {
      providers.set(p.id, p);
      return () => providers.delete(p.id);
    }
    listDataProviders() {
      return Array.from(providers.values());
    }
    renderSubgraph(graph, opts) {
      activeGraph = { ...graph, nodes: [...graph.nodes], edges: [...graph.edges] };
      this.ctx[Context.root].emit('schematic/graphChanged', {
        graph: activeGraph,
        mode: opts?.mode ?? 'replace',
        reason: opts?.reason ?? 'direct',
      });
    }
    async openConeForDiagnostic(providerId, diagnosticId) {
      const p = providers.get(providerId);
      const g = await p.getConeForDiagnostic(diagnosticId);
      this.renderSubgraph(g, { mode: 'replace', reason: 'diagnostic-cone' });
      return activeGraph;
    }
    async openModuleBlock() {
      return undefined;
    }
    async traceFanIn(anchor, opts) {
      const p = providers.values().next().value;
      const delta = await p.traceFanIn(anchor, opts ?? { stopAt: 'seq', maxDepth: 2 });
      const nodeMap = new Map(activeGraph.nodes.map((n) => [n.id, n]));
      for (const n of delta.nodes) if (!nodeMap.has(n.id)) nodeMap.set(n.id, n);
      const edgeMap = new Map(activeGraph.edges.map((e) => [e.id, e]));
      for (const e of delta.edges) if (!edgeMap.has(e.id)) edgeMap.set(e.id, e);
      activeGraph = {
        ...activeGraph,
        nodes: Array.from(nodeMap.values()),
        edges: Array.from(edgeMap.values()),
      };
      this.ctx[Context.root].emit('schematic/graphChanged', {
        graph: activeGraph,
        mode: 'merge',
        reason: 'fan-in',
      });
      return activeGraph;
    }
    async traceFanOut() {
      return undefined;
    }
    async tracePathBetween() {
      return undefined;
    }
    getActiveGraph() {
      return activeGraph;
    }
    clear() {}
    annotateLiveValues() {}
    getLastAnnotations() {
      return undefined;
    }
  }

  await ctx.use(MockCommand);
  await ctx.use(MockLayout);
  await ctx.use(MockSchematic);

  let rev = 1;
  let releaseDelayedRefresh;
  let delayNextDiagA = false;

  ctx.schematic.registerDataProvider({
    id: 'prov',
    getConeForDiagnostic: async (diagId) => {
      if (diagId === 'diag-A' && delayNextDiagA) {
        delayNextDiagA = false;
        await new Promise((r) => {
          releaseDelayedRefresh = r;
        });
      }
      if (diagId === 'diag-B') {
        return {
          providerId: 'prov',
          revision: rev,
          diagnostic_id: 'diag-B',
          nodes: [{ id: 'node_B', kind: 'comb_op', label: 'B_gate', hier_path: 'top.B' }],
          edges: [],
        };
      }
      return {
        providerId: 'prov',
        revision: rev,
        diagnostic_id: 'diag-A',
        nodes:
          rev === 1
            ? [
                { id: 'keep', kind: 'seq_flop', label: 'keep_q', hier_path: 'top.keep' },
                { id: 'obsolete', kind: 'net_tie', label: 'old_err', hier_path: 'top.old' },
              ]
            : [{ id: 'keep', kind: 'seq_flop', label: 'keep_q', hier_path: 'top.keep' }],
        edges:
          rev === 1
            ? [{ id: 'e_old', from: 'obsolete', to: 'keep', signal: 'old_sig', width: 1 }]
            : [],
      };
    },
    traceFanIn: async () => ({
      providerId: 'prov',
      revision: rev,
      nodes: [
        { id: 'new_drv', kind: 'comb_op', label: 'drv', hier_path: 'top.drv' },
        { id: 'keep', kind: 'seq_flop', label: 'keep_q', hier_path: 'top.keep' },
      ],
      edges: [{ id: 'e_drv', from: 'new_drv', to: 'keep', signal: 'drv_sig', width: 1 }],
    }),
  });

  const fork = ctx.plugin(SchematicPlugin, {
    canvasContext: createMockCanvas2D().ctx,
    scheduleFrame: (cb) => {
      cb();
      return () => {};
    },
  });
  await Promise.resolve();

  // 1. Open diag-A at rev 1, then publish rev 2 -> refresh must update SchematicService.activeGraph
  // so subsequent traceFanIn does NOT resurrect removed `obsolete` node!
  await ctx.command.executeCommand('schematic.openCone', 'prov', 'diag-A');
  assert.equal(ctx.schematic.getActiveGraph().nodes.length, 2);

  rev = 2;
  ctx.emit('analysis/revisionChanged', {
    providerId: 'prov',
    revision: 2,
    snapshotId: 's2',
    activeFindings: 1,
    waivedFindings: 0,
    affectedUris: [],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctx.schematic.getActiveGraph().revision, 2);
  assert.equal(ctx.schematic.getActiveGraph().nodes.length, 1);

  const afterFanIn = await ctx.command.executeCommand('schematic.expandFanIn', 'keep');
  assert.equal(
    afterFanIn.nodes.some((n) => n.id === 'obsolete'),
    false,
    'fan-in after revision refresh must NOT resurrect obsolete node removed in rev 2',
  );
  assert.equal(afterFanIn.nodes.length, 2);

  // 2. Pending revision refresh for diag-A MUST be cancelled if user navigates to diag-B!
  delayNextDiagA = true;
  rev = 3;
  ctx.emit('analysis/revisionChanged', {
    providerId: 'prov',
    revision: 3,
    snapshotId: 's3',
    activeFindings: 1,
    waivedFindings: 0,
    affectedUris: [],
  });
  await Promise.resolve();
  // User switches to diag-B BEFORE diag-A's rev-3 refresh resolves.
  await ctx.command.executeCommand('schematic.openCone', 'prov', 'diag-B');
  releaseDelayedRefresh();
  await new Promise((r) => setTimeout(r, 20));

  const finalState = await ctx.command.executeCommand('schematic.getState');
  assert.equal(
    finalState.activeGraph.diagnostic_id,
    'diag-B',
    'stale pending refresh for diag-A must not overwrite newly opened diag-B',
  );
  assert.equal(ctx.schematic.getActiveGraph().diagnostic_id, 'diag-B');

  await fork.dispose();
  await ctx.fiber.dispose();
});

test('a signal tree fits the mounted panel, renders expressions and preserves manual zoom', () => {
  const { ctx, texts } = createMockCanvas2D();
  const controller = new SchematicCanvasController({ ctx2d: ctx, width: 500, height: 400 });
  const graph = buildSyntheticCone(8);
  graph.nodes = graph.nodes.map(n => ({ ...n, ports: [], detail: 'y = a & b' }));
  controller.setLayout(computeSchematicLayout(graph), { autoFit: true });
  const initial = controller.getViewport();
  controller.attachContext(ctx, 1100, 600);
  assert.ok(controller.getViewport().scale > initial.scale);
  controller.paintNow();
  assert.ok(texts.includes('y = a & b'));
  controller.zoomAt(1.25);
  const manual = controller.getViewport();
  controller.attachContext(ctx, 800, 480);
  assert.deepEqual(controller.getViewport(), manual);
  controller.dispose();
});

test('folded parallel paths do not invent loops or live values and controls can be restored', () => {
  const graph = {
    providerId: 'demo', revision: 1, moduleName: 'top',
    nodes: [
      { id: 'clk', hier_path: 'top.clk', label: 'clk', kind: 'port_feedthrough' },
      { id: 'rst', hier_path: 'top.rst', label: 'rst', kind: 'port_feedthrough' },
      { id: 'a', hier_path: 'top', label: '+ Registers', groupSize: 12, kind: 'bus_bundle' },
      { id: 'b', hier_path: 'top', label: '+ Logic', groupSize: 12, kind: 'bus_bundle' },
    ],
    edges: [
      { id: 'clock', from: 'clk', to: 'a', width: 1, role: 'clk', signal: 'clk' },
      { id: 'reset', from: 'rst', to: 'a', width: 1, role: 'rst', signal: 'rst' },
      { id: 'ab', from: 'a', to: 'b', width: 8, bundleSize: 3, signal: 'out' },
      { id: 'ba', from: 'b', to: 'a', width: 8, signal: 'feedback' },
    ],
  };
  const layout = computeSchematicLayout(graph, { liveValues: new Map([['out', '1']]) });
  assert.equal(layout.loopEdgeCount, 0);
  assert.equal(layout.detachedClockResetEdgeCount, 2);
  assert.equal(layout.nodes.find(n => n.id === 'a').resetDomain, 'rst');
  assert.equal(layout.edges.find(e => e.id === 'ab').liveValue, undefined);
  assert.equal(computeSchematicLayout(graph, { hideGlobalClockResetWires: false }).edges.length, 4);
});
