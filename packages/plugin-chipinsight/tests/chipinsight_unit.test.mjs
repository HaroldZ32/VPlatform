import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import { createSourceSpan1Based } from '@vplatform/contracts';
import ChipInsightPlugin, {
  VirtualDiagnosticStore,
  buildHierarchyTree,
  buildSarif210Report,
  computeVirtualWindow,
  renderFindingsPanel,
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
    this.style = { display: '', height: '', transform: '', overflowY: '', position: '', top: '', left: '', right: '', paddingLeft: '' };
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this._value = '';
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
