import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import { createSourceSpan1Based } from '@vplatform/contracts';
import ChipInsightPlugin, {
  VirtualDiagnosticStore,
  buildHierarchyTree,
  buildRcaFoldedRows,
  buildSarif210Report,
  computeVirtualWindow,
  disposeFindingsScaffold,
  getFindingsViewportHeight,
  renderFindingsPanel,
  renderHierarchyPanel,
  triggerSarifBrowserDownload,
} from '../dist/index.js';

function makeFinding(idx, overrides = {}) {
  return {
    id: `diag-${idx}`,
    providerId: 'mock-lint',
    rule_id: `RULE-${(idx % 5) + 1}`,
    rule_name: `Synthetic Rule ${(idx % 5) + 1}`,
    tier: 'L2',
    severity: idx % 10 === 0 ? 'Error' : 'Warning',
    message: `Synthetic finding #${idx}`,
    span: createSourceSpan1Based({
      file: `/proj/rtl/mod_${idx % 50}.sv`,
      start_line: (idx % 200) + 1,
      start_col: 3,
      end_line: (idx % 200) + 1,
      end_col: 12,
    }),
    hier_path: `soc_top.u_blk_${idx % 20}.u_leaf_${idx % 5}`,
    signal: `sig_${idx % 8}`,
    ast_fingerprint: `fp-${idx}`,
    ref_tags: ['lint'],
    has_quick_fix: false,
    waived_by: null,
    ...overrides,
  };
}

class MockElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.className = '';
    this.textContent = '';
    this.type = '';
    this.placeholder = '';
    this.checked = false;
    this.scrollTop = 0;
    this.clientHeight = 560;
    this.dataset = {};
    this.href = '';
    this.download = '';
    this.clicked = 0;
    this.style = {
      display: '',
      flexDirection: '',
      flex: '',
      minHeight: '',
      maxHeight: '',
      overflow: '',
      height: '',
      transform: '',
      overflowY: '',
      position: '',
      top: '',
      left: '',
      right: '',
      paddingLeft: '',
    };
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this._value = '';
  }
  click() {
    this.clicked += 1;
    this.dispatchEvent('click');
  }
  appendChild(node) {
    this.append(node);
    return node;
  }
  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
  }
  get value() {
    return this._value;
  }
  set value(v) {
    this._value = String(v);
  }
  get innerHTML() {
    return '';
  }
  set innerHTML(val) {
    if (val === '') {
      for (const ch of this.children) ch.parentNode = null;
      this.children.length = 0;
    }
  }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'object' && n !== null) {
        n.parentNode = this;
        this.children.push(n);
      }
    }
  }
  addEventListener(type, fn) {
    let arr = this.listeners.get(type);
    if (!arr) {
      arr = [];
      this.listeners.set(type, arr);
    }
    arr.push(fn);
  }
  dispatchEvent(type, ev = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

function findByClass(node, cls) {
  if (node.className && node.className.split(' ').includes(cls)) return node;
  for (const ch of node.children) {
    const f = findByClass(ch, cls);
    if (f) return f;
  }
  return undefined;
}

test('100,000 findings virtual table maintains bounded LRU RAM, recycled DOM pool, and >60fps frame budget', async () => {
  const TOTAL = 100_000;
  let fetchCalls = 0;
  const store = new VirtualDiagnosticStore(
    async (q) => {
      fetchCalls += 1;
      const start = Math.max(0, q.offset);
      const end = Math.min(TOTAL, start + q.limit);
      const items = [];
      for (let i = start; i < end; i += 1) {
        items.push(makeFinding(i));
      }
      return { total: TOTAL, items };
    },
    { pageSize: 200, maxCachedPages: 10 },
  );

  await store.ensureRangeLoaded(0, 35);
  assert.equal(store.getTotalCount(), TOTAL);
  assert.equal(store.getRow(0)?.id, 'diag-0');

  // Install minimal mock DOM to benchmark real renderFindingsPanel recycled pool across 120 frames.
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => new MockElement(tag) };
  try {
    const container = new MockElement('div');
    const rowHeight = 28;
    const viewportHeight = 560; // 20 visible rows + 6*2 overscan -> ~33 pooled rows max
    const callbacks = {
      onFilterChange() {},
      onScroll() {},
      onJumpToFinding() {},
      onJumpUpstream() {},
      onInspectCone() {},
      onRequestQuickWaive() {},
      onSubmitQuickWaive() {},
      onExportSarif() {},
      onRefresh() {},
    };

    const initialWin = computeVirtualWindow({
      totalCount: TOTAL,
      scrollTop: 0,
      viewportHeight,
      rowHeight,
      overscan: 6,
    });
    renderFindingsPanel(
      container,
      {
        filter: store.getFilter(),
        providers: [{ id: 'mock-lint', displayName: 'Mock Lint' }],
        window: initialWin,
        visibleRows: store.getLoadedRowsInRange(initialWin.startIndex, initialWin.endIndex),
        clusters: [],
      },
      callbacks,
    );

    const rowsLayer = findByClass(container, 'vp-ci-rows-layer');
    const ruleInputInitial = container.children[0].children[0].children[3];
    assert.ok(rowsLayer, 'rows layer must exist');
    assert.ok(rowsLayer.children.length <= 40, `expected bounded DOM pool <= 40, got ${rowsLayer.children.length}`);

    // Pre-fetch pages for 120 scroll positions spanning 0 .. 99,990 and measure pure render frame cost.
    const maxScroll = TOTAL * rowHeight - viewportHeight;
    const scrollPositions = Array.from({ length: 120 }, (_, frame) =>
      Math.floor((frame / 119) * maxScroll),
    );

    // Warm one sweep of LRU cache & verify LRU cap NEVER exceeds maxCachedPages (10).
    for (const pos of scrollPositions) {
      const w = computeVirtualWindow({
        totalCount: TOTAL,
        scrollTop: pos,
        viewportHeight,
        rowHeight,
        overscan: 6,
      });
      await store.ensureRangeLoaded(w.startIndex, w.endIndex);
      assert.ok(
        store.getCachedPageCount() <= 10,
        `LRU cache must stay <= 10 pages, got ${store.getCachedPageCount()}`,
      );
    }

    // Measure 120 consecutive scroll frames (O(visibleRows) window calculation + recycled row DOM update).
    const t0 = performance.now();
    for (const pos of scrollPositions) {
      const w = computeVirtualWindow({
        totalCount: TOTAL,
        scrollTop: pos,
        viewportHeight,
        rowHeight,
        overscan: 6,
      });
      renderFindingsPanel(
        container,
        {
          filter: store.getFilter(),
          providers: [{ id: 'mock-lint', displayName: 'Mock Lint' }],
          scrollTop: pos,
          window: w,
          visibleRows: store.getLoadedRowsInRange(w.startIndex, w.endIndex),
          clusters: [],
        },
        callbacks,
      );
    }
    const elapsedMs = performance.now() - t0;
    const avgFrameMs = elapsedMs / scrollPositions.length;

    const scrollViewport = findByClass(container, 'vp-ci-viewport');
    assert.equal(scrollViewport?.scrollTop, scrollPositions.at(-1));
    // Resetting scrollTop to 0 (e.g. on filter change) synchronizes viewport scrollTop cleanly.
    renderFindingsPanel(
      container,
      {
        filter: store.getFilter(),
        providers: [{ id: 'mock-lint', displayName: 'Mock Lint' }],
        scrollTop: 0,
        window: initialWin,
        visibleRows: store.getLoadedRowsInRange(initialWin.startIndex, initialWin.endIndex),
        clusters: [],
      },
      callbacks,
    );
    assert.equal(scrollViewport?.scrollTop, 0);

    assert.ok(
      avgFrameMs < 16.6,
      `100k virtual scroll must stay well under 16.6ms (60fps), measured ${avgFrameMs.toFixed(3)}ms/frame`,
    );
    assert.ok(
      rowsLayer.children.length <= 40,
      `recycled DOM row pool must stay <= 40 across 100k rows, got ${rowsLayer.children.length}`,
    );
    assert.equal(
      container.children[0].children[0].children[3],
      ruleInputInitial,
      'filter input DOM node must be preserved across rerenders',
    );
    assert.ok(fetchCalls > 1, 'paged store should lazily fetch scrolled pages');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('buildHierarchyTree builds nested rollups, guards cycles, and filters branches cleanly', () => {
  const flat = [
    { module: 'soc_top', hierPath: 'soc_top', children: ['u_cpu', 'u_dma'], activeFindings: 1 },
    { module: 'cpu_core', hierPath: 'soc_top.u_cpu', children: ['u_alu'], activeFindings: 2 },
    { module: 'alu', hierPath: 'soc_top.u_cpu.u_alu', children: ['soc_top'], activeFindings: 5 }, // deliberate cycle back to soc_top
    { module: 'dma', hierPath: 'soc_top.u_dma', children: [], activeFindings: 0 },
  ];

  const tree = buildHierarchyTree(flat);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].hierPath, 'soc_top');
  assert.equal(tree[0].directFindings, 1);
  assert.equal(tree[0].rolledUpFindings, 8);
  assert.equal(tree[0].children[0].hierPath, 'soc_top.u_cpu');
  assert.equal(tree[0].children[0].rolledUpFindings, 7);
  assert.equal(tree[0].children[0].children[0].hierPath, 'soc_top.u_cpu.u_alu');
  assert.equal(tree[0].children[0].children[0].children.length, 0, 'cycle edge must be broken cleanly');

  const filtered = buildHierarchyTree(flat, 'alu');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].children.length, 1);
  assert.equal(filtered[0].children[0].children[0].module, 'alu');
});

test('buildSarif210Report produces spec-compliant SARIF 2.1.0 with partialFingerprints and waiver suppressions', () => {
  const d1 = makeFinding(1, { waived_by: 'W-1' });
  const d2 = makeFinding(2, { providerId: 'sim-assert', severity: 'Error' });
  const waivers = [
    {
      id: 'W-1',
      rule_id: d1.rule_id,
      hier_path: d1.hier_path,
      author: 'ic-lead',
      reason: 'intentional CDC synchronizer',
      ticket: 'SOC-42',
    },
  ];
  const sarif = buildSarif210Report({
    diagnostics: [d1, d2],
    waivers,
    providerNames: new Map([
      ['mock-lint', 'Static RTL Lint'],
      ['sim-assert', 'Simulation Assertions'],
    ]),
  });

  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs.length, 2);
  const lintRun = sarif.runs.find((r) => r.tool.driver.name === 'Static RTL Lint');
  assert.ok(lintRun);
  assert.equal(lintRun.results[0].partialFingerprints['vplatform/astFingerprint/v1'], d1.ast_fingerprint);
  assert.equal(lintRun.results[0].suppressions?.[0].guid, 'W-1');
  assert.equal(lintRun.results[0].suppressions?.[0].justification, 'intentional CDC synchronizer');
  const simRun = sarif.runs.find((r) => r.tool.driver.name === 'Simulation Assertions');
  assert.equal(simRun?.results[0].level, 'error');
});

test('ChipInsightPlugin supports 0-provider startup, object-level waiver lifecycle, promote, stale audit, upstream jump, and clean unmount', async () => {
  const root = new Context();
  const commands = new Map();
  const panels = new Map();
  const openedSpans = [];
  const writtenFiles = new Map();

  let activeFindingsData = [
    makeFinding(1, {
      id: 'f-latch',
      rule_id: 'LINT-LATCH',
      hier_path: 'soc_top.u_alu',
      signal: 'q',
      ast_fingerprint: 'fp-latch-q',
      span: createSourceSpan1Based({
        file: '/proj/build/GeneratedAlu.sv',
        start_line: 14,
        start_col: 5,
        end_line: 14,
        end_col: 12,
      }),
    }),
  ];
  const waiversList = [
    {
      id: 'W-STALE-OLD',
      rule_id: 'LINT-OLD',
      hier_path: 'soc_top.u_removed',
      author: 'legacy',
      reason: 'obsolete block',
    },
  ];

  const diagProviders = new Map();
  const waiverProviders = new Map();
  const hierProviders = new Map();

  class MockTransport extends Service {
    constructor(ctx) {
      super(ctx, 'transport');
      this.mode = 'mock';
    }
    async request(method, params) {
      if (method === 'host/fs.writeText') {
        writtenFiles.set(params.path, params.text);
        return { ok: true, path: params.path, uri: `file://${params.path}` };
      }
      throw new Error(`unexpected method ${method}`);
    }
    notify() {}
    onNotification() {
      return () => {};
    }
    openBinaryStream() {
      return { write() {}, close() {} };
    }
  }

  class MockDiag extends Service {
    constructor(ctx) {
      super(ctx, 'diagnostics');
    }
    registerProvider(p) {
      diagProviders.set(p.id, p);
      return () => diagProviders.delete(p.id);
    }
    listProviders() {
      return Array.from(diagProviders.values());
    }
    async queryDiagnostics(q) {
      const p = diagProviders.values().next().value;
      if (!p) return { total: 0, items: [] };
      const res = await p.getDiagnostics(q);
      return { total: res.total, items: res.items };
    }
    async getRootCauseClusters() {
      return [];
    }
  }

  class MockWaiver extends Service {
    constructor(ctx) {
      super(ctx, 'waiver');
    }
    registerProvider(p) {
      waiverProviders.set(p.id, p);
      return () => waiverProviders.delete(p.id);
    }
    getProvider(id) {
      return id ? waiverProviders.get(id) : waiverProviders.values().next().value;
    }
    listProviders() {
      return Array.from(waiverProviders.values());
    }
  }

  class MockHier extends Service {
    constructor(ctx) {
      super(ctx, 'hierarchy');
      this.active = undefined;
    }
    registerProvider(p) {
      hierProviders.set(p.id, p);
      return () => hierProviders.delete(p.id);
    }
    async getTree(f) {
      const p = hierProviders.values().next().value;
      return p ? p.getTree(f) : [];
    }
    getActiveInstance() {
      return this.active;
    }
    setActiveInstance(inst) {
      this.active = inst;
      this.ctx[Context.root].emit('hierarchy/activeInstanceChanged', inst);
    }
  }

  class MockLayout extends Service {
    constructor(ctx) {
      super(ctx, 'layout');
    }
    registerPanelComponent() {
      return () => {};
    }
    openPanel(spec) {
      panels.set(spec.id, spec);
      const off = () => panels.delete(spec.id);
      this.ctx.effect(() => off);
      return off;
    }
    closePanel(id) {
      panels.delete(id);
    }
    listPanels() {
      return Array.from(panels.values());
    }
    setVncCrispMode() {}
    isVncCrispMode() {
      return false;
    }
    exportLayoutJson() {
      return {};
    }
    restoreLayoutJson() {}
  }

  class MockCommand extends Service {
    constructor(ctx) {
      super(ctx, 'command');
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
      return Array.from(commands.values());
    }
  }

  class MockEditor extends Service {
    constructor(ctx) {
      super(ctx, 'editor');
    }
    async openSpan(span) {
      openedSpans.push(span);
    }
  }

  class MockSourceMap extends Service {
    constructor(ctx) {
      super(ctx, 'sourcemap');
    }
    async resolveUpstream(span) {
      if (span.file.endsWith('GeneratedAlu.sv')) {
        return {
          generator: 'spinalhdl',
          generatedSpan: span,
          upstreamSpan: createSourceSpan1Based({
            file: '/proj/src/Alu.scala',
            start_line: 42,
            start_col: 9,
            end_line: 42,
            end_col: 20,
          }),
        };
      }
      return undefined;
    }
  }

  await root.use(MockTransport);
  await root.use(MockDiag);
  await root.use(MockWaiver);
  await root.use(MockHier);
  await root.use(MockLayout);
  await root.use(MockCommand);
  await root.use(MockEditor);
  await root.use(MockSourceMap);

  // 1. Mount ChipInsight with ZERO providers -> degrades cleanly with 0 errors.
  const ciFiber = root.use(ChipInsightPlugin);
  await ciFiber;
  await new Promise((r) => setImmediate(r));
  let state = await root.command.executeCommand('chipinsight.getState');
  assert.equal(state.findingsTotal, 0);
  assert.equal(state.hierarchyTree.length, 0);
  assert.equal(panels.size, 3);

  // 2. Register neutral mock providers and trigger revisionChanged.
  root.diagnostics.registerProvider({
    id: 'mock-lint',
    displayName: 'Mock Lint',
    getDiagnostics: async (q) => {
      const filtered = activeFindingsData.filter(
        (d) =>
          (q.include_waived || !d.waived_by) &&
          (!q.hier_prefix || d.hier_path.startsWith(q.hier_prefix)),
      );
      return { total: filtered.length, revision: 1, items: filtered.slice(q.offset, q.offset + q.limit) };
    },
  });
  root.hierarchy.registerProvider({
    id: 'mock-lint',
    getTree: async () => [
      {
        module: 'soc_top',
        hierPath: 'soc_top',
        children: ['u_alu'],
        activeFindings: 0,
      },
      {
        module: 'alu',
        hierPath: 'soc_top.u_alu',
        children: [],
        activeFindings: activeFindingsData.filter((d) => !d.waived_by).length,
      },
    ],
  });
  root.waiver.registerProvider({
    id: 'mock-lint',
    formatLabel: '.mock.toml',
    list: async () => ({
      waivers: [...waiversList],
      usages: waiversList.map((w) => ({
        waiver_id: w.id,
        hit_count: activeFindingsData.filter((d) => d.waived_by === w.id).length,
      })),
    }),
    add: async (entry) => {
      waiversList.push(entry);
      activeFindingsData = activeFindingsData.map((d) =>
        d.rule_id === entry.rule_id && d.hier_path === entry.hier_path
          ? { ...d, waived_by: entry.id }
          : d,
      );
      const activeCount = activeFindingsData.filter((d) => !d.waived_by).length;
      const waivedCount = activeFindingsData.filter((d) => Boolean(d.waived_by)).length;
      return { ok: true, active_findings: activeCount, waived_findings: waivedCount };
    },
    remove: async (id) => {
      const idx = waiversList.findIndex((w) => w.id === id);
      if (idx >= 0) waiversList.splice(idx, 1);
      activeFindingsData = activeFindingsData.map((d) =>
        d.waived_by === id ? { ...d, waived_by: null } : d,
      );
      return {
        removed: idx >= 0,
        active_findings: activeFindingsData.filter((d) => !d.waived_by).length,
      };
    },
    audit: async () => ({
      total_findings: activeFindingsData.length,
      waived_findings: activeFindingsData.filter((d) => Boolean(d.waived_by)).length,
      active_findings: activeFindingsData.filter((d) => !d.waived_by).length,
      stale_waivers: waiversList.filter(
        (w) => !activeFindingsData.some((d) => d.waived_by === w.id),
      ),
    }),
  });

  state = await root.command.executeCommand('chipinsight.refresh');
  assert.equal(state.findingsTotal, 1);
  assert.equal(state.hierarchyTree[0].rolledUpFindings, 1);
  assert.equal(state.audit.stale_waivers.length, 1);
  assert.equal(state.audit.stale_waivers[0].id, 'W-STALE-OLD');

  // 3. Jump to finding with preferUpstream -> resolves through ctx.sourcemap to Alu.scala:42!
  await root.command.executeCommand('chipinsight.jumpToFinding', state.visibleRows[0].item, {
    preferUpstream: true,
  });
  assert.equal(openedSpans[0].file, '/proj/src/Alu.scala');
  assert.equal(openedSpans[0].start_line, 42);
  assert.equal(root.hierarchy.getActiveInstance().moduleName, 'alu');
  await assert.rejects(root.command.executeCommand('chipinsight.addWaiver', {
    id: 'W-OTHER', rule_id: 'LINT-LATCH', hier_path: 'soc_top.u_alu', author: 'test', reason: 'test',
  }, 'different-engine'), /No waiver provider/);
  assert.equal(waiversList.length, 1);

  // 4. Add object-level waiver -> broadcasts analysis/revisionChanged & refreshes tree counts to 0!
  const revEvents = [];
  root.on('analysis/revisionChanged', (ev) => revEvents.push(ev));
  const addRes = await root.command.executeCommand('chipinsight.addWaiver', {
    id: 'W-ALU-LATCH',
    rule_id: 'LINT-LATCH',
    hier_path: 'soc_top.u_alu',
    signal: 'q',
    ast_fingerprint: 'fp-latch-q',
    author: 'harold',
    reason: 'clock-gating latch verified by signoff',
  });
  assert.equal(addRes.ok, true);
  assert.equal(revEvents.length, 1, 'addWaiver must ensure analysis/revisionChanged broadcasts');

  state = await root.command.executeCommand('chipinsight.getState');
  assert.equal(state.findingsTotal, 0);
  assert.equal(state.hierarchyTree[0].rolledUpFindings, 0);
  assert.equal(state.audit.waived_findings, 1);

  // 5. Promote waivers with SoC prefix.
  const promoted = await root.command.executeCommand('chipinsight.promoteWaivers', 'chip_top.u_sub');
  assert.ok(promoted.some((w) => w.hier_path === 'chip_top.u_sub.soc_top.u_alu'));

  // 6. Export SARIF 2.1.0 to file via zero-port host/fs.writeText.
  const sarif = await root.command.executeCommand('chipinsight.exportSarif', {
    outputPath: '/proj/out/report.sarif',
  });
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0].results[0].suppressions?.[0].guid, 'W-ALU-LATCH');
  assert.ok(writtenFiles.has('/proj/out/report.sarif'));

  // 7. Remove waiver -> finding reappears immediately.
  const rmRes = await root.command.executeCommand('chipinsight.removeWaiver', 'W-ALU-LATCH');
  assert.equal(rmRes.removed, true);
  state = await root.command.executeCommand('chipinsight.getState');
  assert.equal(state.findingsTotal, 1);
  assert.equal(state.hierarchyTree[0].rolledUpFindings, 1);

  // 8. Unmount ChipInsight -> 0 leaked panels/commands.
  await ciFiber.dispose();
  assert.equal(panels.size, 0);
  assert.equal(commands.size, 0);
  await root.fiber.dispose();
});

test('Findings viewport constrains height in both flex and auto-height hosts and measures real clientHeight', () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => new MockElement(tag) };
  try {
    const flexHost = new MockElement('div');
    flexHost.clientHeight = 320;
    const win = computeVirtualWindow({
      totalCount: 10000,
      scrollTop: 0,
      viewportHeight: 260,
      rowHeight: 28,
    });
    const dummyCallbacks = {
      onFilterChange() {},
      onScroll() {},
      onJumpToFinding() {},
      onJumpUpstream() {},
      onInspectCone() {},
      onRequestQuickWaive() {},
      onSubmitQuickWaive() {},
      onExportSarif() {},
      onRefresh() {},
    };
    renderFindingsPanel(
      flexHost,
      {
        filter: {
          includeWaived: false,
          ruleId: '',
          hierPrefix: '',
          clusterId: '',
          severity: 'All',
          groupByCluster: false,
        },
        providers: [],
        viewportHeight: 260,
        window: win,
        visibleRows: [{ index: 0, item: makeFinding(0) }],
        clusters: [],
      },
      dummyCallbacks,
    );

    const rootEl = findByClass(flexHost, 'vp-ci-findings');
    const viewportEl = findByClass(flexHost, 'vp-ci-viewport');
    assert.equal(rootEl?.style.display, 'flex');
    assert.equal(rootEl?.style.height, '100%');
    assert.equal(rootEl?.style.overflow, 'hidden');
    assert.equal(viewportEl?.style.flex, '1 1 0');
    assert.equal(viewportEl?.style.minHeight, '0');
    assert.equal(viewportEl?.style.overflowY, 'auto');
    viewportEl.clientHeight = 250;
    assert.equal(getFindingsViewportHeight(flexHost), 250);
    disposeFindingsScaffold(flexHost);

    // Unbounded auto-height container (`clientHeight === 0`) receives explicit bounded viewportHeight.
    const autoHost = new MockElement('div');
    autoHost.clientHeight = 0;
    renderFindingsPanel(
      autoHost,
      {
        filter: {
          includeWaived: false,
          ruleId: '',
          hierPrefix: '',
          clusterId: '',
          severity: 'All',
          groupByCluster: false,
        },
        providers: [],
        viewportHeight: 380,
        window: win,
        visibleRows: [{ index: 0, item: makeFinding(0) }],
        clusters: [],
      },
      dummyCallbacks,
    );
    const autoViewport = findByClass(autoHost, 'vp-ci-viewport');
    assert.equal(autoViewport?.style.height, '380px');
    disposeFindingsScaffold(autoHost);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('VirtualDiagnosticStore severity filter yields exact contiguous filtered rows across multi-page datasets', async () => {
  const TOTAL = 1000;
  // Only index 999 is an Error; 0..998 are Warnings.
  const store = new VirtualDiagnosticStore(
    async (q) => {
      const start = Math.max(0, q.offset);
      const end = Math.min(TOTAL, start + q.limit);
      const items = [];
      for (let i = start; i < end; i += 1) {
        items.push(makeFinding(i, { severity: i === 999 ? 'Error' : 'Warning' }));
      }
      return { total: TOTAL, items };
    },
    { pageSize: 200, maxCachedPages: 5 },
  );

  store.setFilter({ severity: 'Error' });
  await store.ensureRangeLoaded(0, 20);

  assert.equal(store.getTotalCount(), 1, 'filtered total must reflect exact Error count (1), not 1000');
  assert.equal(store.getRow(0)?.id, 'diag-999', 'Error at raw index 999 must appear at contiguous row 0');
  const rows = store.getLoadedRowsInRange(0, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].index, 0);
  assert.equal(rows[0].item?.id, 'diag-999');
});

test('SARIF export does not truncate >50k findings, rejects incomplete providers, delegates native single provider, and UI download persists artifact', async () => {
  // 1. Over 50,000 findings (55,000) synthesized without silent truncation.
  const root = new Context();
  const commands = new Map();
  const diagProviders = new Map();
  let mode = 'large-55k';

  class SvcDiag extends Service {
    constructor(ctx) {
      super(ctx, 'diagnostics');
    }
    registerProvider(p) {
      diagProviders.set(p.id, p);
      return () => diagProviders.delete(p.id);
    }
    listProviders() {
      return Array.from(diagProviders.values());
    }
    async queryDiagnostics(q) {
      const p = diagProviders.values().next().value;
      const r = await p.getDiagnostics(q);
      return { total: r.total, items: r.items };
    }
    async getRootCauseClusters() {
      return [];
    }
  }
  class SvcWaiver extends Service {
    constructor(ctx) {
      super(ctx, 'waiver');
    }
    registerProvider() {
      return () => {};
    }
    getProvider() {
      return undefined;
    }
    listProviders() {
      return [];
    }
  }
  class SvcHier extends Service {
    constructor(ctx) {
      super(ctx, 'hierarchy');
    }
    registerProvider() {
      return () => {};
    }
    async getTree() {
      return [];
    }
    getActiveInstance() {
      return undefined;
    }
    setActiveInstance() {}
  }
  class SvcLayout extends Service {
    constructor(ctx) {
      super(ctx, 'layout');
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
      return false;
    }
    exportLayoutJson() {
      return {};
    }
    restoreLayoutJson() {}
  }
  class SvcCmd extends Service {
    constructor(ctx) {
      super(ctx, 'command');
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

  await root.use(SvcDiag);
  await root.use(SvcWaiver);
  await root.use(SvcHier);
  await root.use(SvcLayout);
  await root.use(SvcCmd);

  root.diagnostics.registerProvider({
    id: 'bulk-engine',
    displayName: 'Bulk Engine',
    getDiagnostics: async (q) => {
      if (mode === 'incomplete') {
        const items = q.offset === 0 ? [makeFinding(0)] : [];
        return { total: 500, revision: 1, items };
      }
      const total = 55_000;
      const start = Math.max(0, q.offset);
      const end = Math.min(total, start + q.limit);
      const items = [];
      for (let i = start; i < end; i += 1) {
        items.push(makeFinding(i, { providerId: 'bulk-engine' }));
      }
      return { total, revision: 1, items };
    },
  });

  const ciFiber = root.use(ChipInsightPlugin, { openPanelsOnStart: false });
  await ciFiber;

  const fullSarif = await root.command.executeCommand('chipinsight.exportSarif');
  assert.equal(
    fullSarif.runs[0].results.length,
    55_000,
    'SARIF export must include all 55,000 findings without silent 50k truncation',
  );

  // 2. Incomplete provider response throws instead of emitting a truncated SARIF report.
  mode = 'incomplete';
  await assert.rejects(
    () => root.command.executeCommand('chipinsight.exportSarif'),
    /Incomplete SARIF export/,
  );

  // 3. Single provider implementing native exportSarif is delegated to by default.
  diagProviders.clear();
  let nativeExportCalls = 0;
  root.diagnostics.registerProvider({
    id: 'native-engine',
    displayName: 'Native Engine',
    getDiagnostics: async () => ({ total: 0, revision: 1, items: [] }),
    exportSarif: async (outPath) => {
      nativeExportCalls += 1;
      return { version: '2.1.0', native: true, outPath };
    },
  });
  const nativeRes = await root.command.executeCommand('chipinsight.exportSarif');
  assert.equal(nativeExportCalls, 1);
  assert.equal(nativeRes.native, true);

  // 4. Browser SARIF download triggers a real <a download> click and revokes Blob URL.
  const prevDoc = globalThis.document;
  const prevCreateObj = URL.createObjectURL;
  const prevRevokeObj = URL.revokeObjectURL;
  const createdAnchors = [];
  const revokedUrls = [];
  globalThis.document = {
    body: new MockElement('body'),
    createElement: (tag) => {
      const el = new MockElement(tag);
      if (tag === 'a') createdAnchors.push(el);
      return el;
    },
  };
  URL.createObjectURL = () => 'blob:vplatform-test-sarif';
  URL.revokeObjectURL = (u) => revokedUrls.push(u);
  try {
    const ok = triggerSarifBrowserDownload(nativeRes, 'vplatform-findings.sarif');
    assert.equal(ok, true);
    assert.equal(createdAnchors.length, 1);
    assert.equal(createdAnchors[0].download, 'vplatform-findings.sarif');
    assert.equal(createdAnchors[0].href, 'blob:vplatform-test-sarif');
    assert.equal(createdAnchors[0].clicked, 1);
    assert.deepEqual(revokedUrls, ['blob:vplatform-test-sarif']);
  } finally {
    globalThis.document = prevDoc;
    URL.createObjectURL = prevCreateObj;
    URL.revokeObjectURL = prevRevokeObj;
  }

  await ciFiber.dispose();
  await root.fiber.dispose();
});

test('M2-T2 Graph-RCA folding collapses derived warnings under root cause and expands/folds on command', async () => {
  const items = [
    makeFinding(1, {
      id: 'd-derived-1',
      rule_id: 'CDC-SYNC',
      severity: 'Warning',
      cluster_id: 'RCA-CLK-1',
      hier_path: 'soc_top.u_dma.r1',
      message: 'derived unsynced crossing 1',
    }),
    makeFinding(2, {
      id: 'd-root-1',
      rule_id: 'CLK-UNDCL',
      severity: 'Error',
      cluster_id: 'RCA-CLK-1',
      hier_path: 'soc_top.u_clkgen',
      message: 'root missing clock constraint',
    }),
    makeFinding(3, {
      id: 'd-derived-2',
      rule_id: 'CDC-SYNC',
      severity: 'Warning',
      cluster_id: 'RCA-CLK-1',
      hier_path: 'soc_top.u_dma.r2',
      message: 'derived unsynced crossing 2',
    }),
    makeFinding(4, {
      id: 'd-standalone',
      rule_id: 'WIDTH-MISMATCH',
      severity: 'Warning',
      hier_path: 'soc_top.u_alu',
      message: 'standalone width warning',
    }),
  ];
  const rcaClusters = [
    {
      providerId: 'mock-lint',
      cluster_id: 'RCA-CLK-1',
      root_diagnostic_id: 'd-root-1',
      summary: 'Missing clock constraint causes 2 downstream CDC warnings',
      derived_count: 2,
      affected_hier_paths: ['soc_top.u_clkgen', 'soc_top.u_dma.r1', 'soc_top.u_dma.r2'],
    },
  ];

  // Pure model: collapsed by default folds 2 derived items into 1 root + 1 standalone = 2 rows.
  const folded = buildRcaFoldedRows(items, rcaClusters, new Set());
  assert.equal(folded.rows.length, 2);
  assert.equal(folded.hiddenDerivedCount, 2);
  assert.equal(folded.rows[0].kind, 'cluster-root');
  assert.equal(folded.rows[0].item.id, 'd-root-1');
  assert.equal(folded.rows[0].derivedCount, 2);
  assert.equal(folded.rows[0].collapsed, true);
  assert.equal(folded.rows[1].kind, 'standalone');

  // Expanded reveals derived children immediately below root at depth 1.
  const expanded = buildRcaFoldedRows(items, rcaClusters, new Set(['RCA-CLK-1']));
  assert.equal(expanded.rows.length, 4);
  assert.equal(expanded.hiddenDerivedCount, 0);
  assert.equal(expanded.rows[0].item.id, 'd-root-1');
  assert.equal(expanded.rows[1].kind, 'cluster-derived');
  assert.equal(expanded.rows[1].depth, 1);
  assert.equal(expanded.rows[2].kind, 'cluster-derived');
  assert.equal(expanded.rows[3].kind, 'standalone');

  // Full ChipInsight plugin integration for toggleCluster / collapseAllClusters / expandAllClusters.
  const root = new Context();
  const commands = new Map();
  class MockDiag extends Service {
    constructor(c) {
      super(c, 'diagnostics');
    }
    registerProvider() {
      return () => {};
    }
    listProviders() {
      return [{ id: 'mock-lint', displayName: 'Mock Lint' }];
    }
    async queryDiagnostics(q) {
      return { total: items.length, items: items.slice(q.offset, q.offset + q.limit) };
    }
    async getRootCauseClusters() {
      return rcaClusters;
    }
  }
  class MockWaiver extends Service {
    constructor(c) {
      super(c, 'waiver');
    }
    registerProvider() {
      return () => {};
    }
    getProvider() {
      return undefined;
    }
    listProviders() {
      return [];
    }
  }
  class MockHier extends Service {
    constructor(c) {
      super(c, 'hierarchy');
    }
    registerProvider() {
      return () => {};
    }
    async getTree() {
      return [];
    }
    getActiveInstance() {
      return undefined;
    }
    setActiveInstance() {}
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
  await root.use(MockDiag);
  await root.use(MockWaiver);
  await root.use(MockHier);
  await root.use(MockLayout);
  await root.use(MockCommand);

  const ciFiber = root.use(ChipInsightPlugin, { openPanelsOnStart: false });
  await ciFiber;

  // Enable Graph-RCA folding -> 4 flat findings fold cleanly to 2 visible rows (2 derived folded).
  let st = await root.command.executeCommand('chipinsight.setFilter', { groupByCluster: true });
  assert.equal(st.findingsTotal, 2);
  assert.equal(st.hiddenDerivedCount, 2);
  assert.equal(st.visibleRows[0].item.id, 'd-root-1');
  assert.equal(st.visibleRows[0].rca?.collapsed, true);

  // Toggle cluster open -> reveals both derived alerts immediately beneath root.
  st = await root.command.executeCommand('chipinsight.toggleCluster', 'RCA-CLK-1');
  assert.equal(st.findingsTotal, 4);
  assert.equal(st.hiddenDerivedCount, 0);
  assert.equal(st.visibleRows[1].rca?.kind, 'cluster-derived');

  // Collapse all -> back to 2 rows in one click.
  st = await root.command.executeCommand('chipinsight.collapseAllClusters');
  assert.equal(st.findingsTotal, 2);
  assert.equal(st.hiddenDerivedCount, 2);

  // Expand all -> back to 4 rows.
  st = await root.command.executeCommand('chipinsight.expandAllClusters');
  assert.equal(st.findingsTotal, 4);
  assert.equal(st.hiddenDerivedCount, 0);

  await ciFiber.dispose();
  await root.fiber.dispose();
});

test('Hierarchy presents an invalid Top notice and still lets users open a source node', () => {
  const previous = globalThis.document;
  globalThis.document = { createElement: tag => new MockElement(tag) };
  try {
    const host = new MockElement('div');
    const roots = buildHierarchyTree([{
      module: 'top', hierPath: 'top', file: '/proj/rtl/top.sv', children: [], activeFindings: 0,
    }]);
    const notice = 'Top "bad" not found. Showing all modules.';
    let opened;
    renderHierarchyPanel(host, { roots, notice, filterText: '', topModule: 'bad' }, {
      onOpenSource: node => { opened = node; },
      onSetTop() {}, onFilterChange() {}, onSelectNode() {},
      onOpenBlockSchematic() {}, onClearSelection() {}, onRefresh() {},
    });
    assert.ok(findByClass(host, 'vp-ci-hier-tree').children.some(el => el.textContent === notice));
    const row = findByClass(host, 'vp-ci-hier-row');
    row.dispatchEvent('dblclick', { target: row });
    assert.equal(opened.file, '/proj/rtl/top.sv');
  } finally {
    globalThis.document = previous;
  }
});

test('review counts all pages per provider, filters exact file and discards obsolete responses', async () => {
  const { collectRules, createReview } = await import('../dist/review.js');
  const file = '/proj/rtl/mod_0.sv';
  const items = [makeFinding(0), makeFinding(5), makeFinding(50)];
  const provider = {
    id: 'mock-lint', displayName: 'Lint',
    async getDiagnostics(q) {
      assert.equal(q.hier_prefix, 'soc_top');
      return { revision: 1, total: items.length, items: items.slice(q.offset, q.offset + 1) };
    },
  };
  const report = {
    id: 'report', displayName: 'Imported',
    async getDiagnostics() {
      return { revision: 1, total: 1, items: [makeFinding(0, { providerId: 'report', severity: 'Hint' })] };
    },
  };
  const store = new VirtualDiagnosticStore(q => provider.getDiagnostics(q));
  store.setFilter({ file, hierPrefix: 'soc_top' });
  await store.ensureRangeLoaded(0, 20);
  assert.equal(store.getTotalCount(), 2);
  assert.equal(store.getRow(1).id, 'diag-50');
  const filter = store.getFilter();
  const providers = [provider, report];
  const summary = await collectRules(providers, filter, () => true);
  assert.deepEqual(summary.counts, { All: 3, Error: 2, Warning: 0, Info: 0, Hint: 1 });
  assert.deepEqual(summary.rules.map(r => [r.providerId, r.id, r.counts.All]),
    [['mock-lint', 'RULE-1', 2], ['report', 'RULE-1', 1]]);
  let current = true;
  const obsolete = collectRules(providers, filter, () => current);
  current = false;
  assert.equal(await obsolete, undefined);
  await assert.rejects(collectRules([{ ...provider, getDiagnostics: async () =>
    ({ total: 1, items: [], revision: 1 }) }], filter, () => true), /Incomplete/);

  const prevDoc = globalThis.document;
  const prevOption = globalThis.Option;
  globalThis.document = { createElement: tag => new MockElement(tag) };
  globalThis.Option = MockElement;
  try {
    const host = new MockElement('div');
    const changes = [];
    const view = createReview(host, { filter: patch => changes.push(patch) });
    view({ providers, filter, summary, target: 'top', selected: items[0] });
    assert.equal(findByClass(host, 'vp-ci-run').disabled, true);
    assert.equal(findByClass(host, 'vp-ci-detail-message').textContent, items[0].message);
    assert.equal(findByClass(host, 'vp-ci-waive'), undefined);
    findByClass(host, 'vp-ci-rules').children[2].click();
    assert.deepEqual(changes.pop(), { providerIds: ['report'], ruleId: 'RULE-1', clusterId: '' });
    findByClass(host, 'vp-ci-totals').children[1].click();
    assert.equal(changes.pop().severity, 'Error');
  } finally {
    globalThis.document = prevDoc;
    globalThis.Option = prevOption;
  }
});

test('RCA roots and exported waiver reasons are scoped to the originating provider', () => {
  const findings = ['a', 'b'].flatMap(providerId => [0, 1].map(i =>
    makeFinding(i, { providerId, cluster_id: 'shared', waived_by: 'W1' })));
  const folded = buildRcaFoldedRows(findings, [{
    providerId: 'a', cluster_id: 'shared', root_diagnostic_id: 'diag-1', derived_count: 1,
  }], new Set(['a\0shared']));
  assert.deepEqual(folded.rows.map(row => [row.item.providerId, row.item.id]),
    [['a', 'diag-1'], ['a', 'diag-0'], ['b', 'diag-0']]);
  const sarif = buildSarif210Report({
    diagnostics: findings,
    waivers: ['a', 'b'].map(providerId => ({ providerId, id: 'W1', reason: 'From ' + providerId })),
  });
  assert.deepEqual(sarif.runs.map(run => run.results[0].suppressions[0].justification), ['From a', 'From b']);
});
