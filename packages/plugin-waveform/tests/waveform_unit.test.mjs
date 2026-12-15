import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import { createLspRange0Based, createSourceSpan1Based } from '@vplatform/contracts';
import WaveformPlugin, {
  decodeVpw1Frame,
  LodBucketKind,
  ScopePrefixMapper,
  WaveCanvasController,
} from '../dist/index.js';

function buildSyntheticVpw1Bytes({
  bucketCount = 100,
  startTimePs = 0n,
  endTimePs = 20_000n,
  tracks = [
    {
      handleId: 1,
      bitWidth: 8,
      runs: [
        { kind: LodBucketKind.StableX, len: 50 },
        { kind: LodBucketKind.StableBus, len: 40 },
        { kind: LodBucketKind.MultiToggleWithXZ, len: 10 },
      ],
      labels: [{ bucket: 50, text: '0xA5' }],
    },
  ],
} = {}) {
  const parts = [];
  const hdr = new Uint8Array(32);
  const hv = new DataView(hdr.buffer);
  hdr.set([0x56, 0x50, 0x57, 0x31], 0); // "VPW1"
  hv.setUint16(4, 1, true);
  hv.setUint16(6, tracks.length, true);
  hv.setUint32(8, bucketCount, true);
  hv.setBigUint64(12, startTimePs, true);
  hv.setBigUint64(20, endTimePs, true);
  hv.setUint32(28, 1, true);
  parts.push(hdr);

  const enc = new TextEncoder();
  for (const t of tracks) {
    const th = new Uint8Array(12);
    const tv = new DataView(th.buffer);
    tv.setUint32(0, t.handleId, true);
    tv.setUint32(4, t.bitWidth, true);
    tv.setUint16(8, t.runs.length, true);
    tv.setUint16(10, t.labels.length, true);
    parts.push(th);

    for (const r of t.runs) {
      const rb = new Uint8Array(3);
      const rv = new DataView(rb.buffer);
      rb[0] = r.kind;
      rv.setUint16(1, r.len, true);
      parts.push(rb);
    }
    for (const l of t.labels) {
      const txt = enc.encode(l.text);
      const lb = new Uint8Array(3 + txt.byteLength);
      const lv = new DataView(lb.buffer);
      lv.setUint16(0, l.bucket, true);
      lb[2] = txt.byteLength;
      lb.set(txt, 3);
      parts.push(lb);
    }
  }
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

test('decodeVpw1Frame decodes subarray slices cleanly and rejects corrupted frames', () => {
  const raw = buildSyntheticVpw1Bytes();
  // Wrap inside a larger ArrayBuffer with non-zero byteOffset to verify DataView offset safety.
  const padded = new Uint8Array(raw.byteLength + 16);
  padded.set(raw, 7);
  const slice = padded.subarray(7, 7 + raw.byteLength);

  const decoded = decodeVpw1Frame(slice);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.bucketCount, 100);
  assert.equal(decoded.startTimePs, 0n);
  assert.equal(decoded.endTimePs, 20_000n);
  assert.equal(decoded.tracks.length, 1);
  assert.equal(decoded.tracks[0].runs.length, 3);
  assert.equal(decoded.tracks[0].runs[2].kind, LodBucketKind.MultiToggleWithXZ);
  assert.equal(decoded.tracks[0].labels[0].text, '0xA5');

  assert.throws(() => decodeVpw1Frame(new Uint8Array(8)), /Truncated/);
  assert.throws(() => decodeVpw1Frame(new Uint8Array(32)), /Invalid VPW1 magic/);
});

test('ScopePrefixMapper performs segment-safe RTL <-> Wave prefix remapping', () => {
  const mapper = new ScopePrefixMapper({ rtlPrefix: 'soc_top', wavePrefix: 'tb.dut' });
  assert.equal(mapper.rtlToWave('soc_top.u_alu.bus[7:0]'), 'tb.dut.u_alu.bus[7:0]');
  assert.equal(mapper.rtlToWave('soc_top_alt.clk'), 'soc_top_alt.clk');
  assert.equal(mapper.waveToRtl('tb.dut.u_alu.bus[7:0]'), 'soc_top.u_alu.bus[7:0]');
});

test('WaveCanvasController maintains strict 0 FPS idle when no viewport/cursor events occur', async () => {
  const ctrl = new WaveCanvasController({
    vncCrisp: true,
    scheduleFrame: (cb) => {
      const t = setTimeout(cb, 1);
      return () => clearTimeout(t);
    },
  });
  ctrl.setFrame(decodeVpw1Frame(buildSyntheticVpw1Bytes()), [], 5_000n);
  await new Promise((r) => setTimeout(r, 15));
  const afterFirstPaint = ctrl.getPaintCount();
  assert.equal(afterFirstPaint, 1);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ctrl.getPaintCount(), afterFirstPaint, 'must remain strictly 0 FPS while idle');
  ctrl.detach();
});

test('WaveformPlugin delivers WCP control, 3-window cursor back-annotation (VEdit + Schematic), and openCounterexampleOrFailureTrace', async () => {
  const ctx = new Context();
  const commands = new Map();
  const openedSpans = [];
  const schematicAnnotations = [];
  const cursorEvents = [];
  const inlayProviders = new Map();
  const decorationLayers = new Map();
  const closedSessions = [];
  const openBinListeners = new Map();

  const rtlUri = 'file:///proj/rtl/alu.sv';
  const rtlText = 'module alu(input logic clk, output logic [7:0] data, output logic err);\n  assign err = 1\'b0;\nendmodule\n';

  class MockTransport extends Service {
    constructor(c) {
      super(c, 'transport');
      this.mode = 'micro-client-stdio';
    }
    async request(method, params) {
      if (method === 'host/wave.open') {
        return {
          session_id: 'wave-99',
          path: params.path,
          format: 'fst',
          backend_id: 'builtin-wellen',
          timescale: '1ns',
          timescale_fs: 1_000_000,
          timescale_ps: 1_000,
          min_time_ps: 0,
          max_time_ps: 20_000,
          scope_count: 2,
          signal_count: 3,
          index_ms: 2,
        };
      }
      if (method === 'host/wave.queryValuesAtTime') {
        const t = BigInt(params.time_ps);
        const values = {};
        for (const p of params.paths) {
          if (p.endsWith('data')) values[p] = t === 15_000n ? '0xFZ' : '0xA5';
          else if (p.endsWith('err')) values[p] = t === 15_000n ? 'X' : '0';
          else if (p.endsWith('clk')) values[p] = '1';
        }
        return { session_id: params.session_id, time_ps: Number(t), values };
      }
      if (method === 'host/wave.queryViewportLod') {
        const bytes = buildSyntheticVpw1Bytes({
          startTimePs: BigInt(params.start_time_ps),
          endTimePs: BigInt(params.end_time_ps),
        });
        const listener = openBinListeners.get(params.stream_id);
        if (listener) {
          listener(bytes, 0x01); // FLAG_END_OF_STREAM over fd 4
        }
        return {
          session_id: params.session_id,
          stream_id: params.stream_id,
          delivered_via_binary_pipe: Boolean(listener),
          byte_len: bytes.byteLength,
          signal_count: 1,
          bucket_count: 100,
        };
      }
      if (method === 'host/wave.close') {
        closedSessions.push(params.session_id);
        return { session_id: params.session_id, closed: true };
      }
      return {};
    }
    notify() {}
    onNotification() {
      return () => {};
    }
    openBinaryStream(streamId, onChunk) {
      openBinListeners.set(streamId, onChunk);
      return {
        write() {},
        close() {
          openBinListeners.delete(streamId);
        },
      };
    }
  }

  class MockWaveform extends Service {
    constructor(c) {
      super(c, 'waveform');
      this.provider = undefined;
    }
    registerProvider(p) {
      this.provider = p;
      const off = () => {
        if (this.provider === p) this.provider = undefined;
      };
      this.ctx.effect(() => off);
      return off;
    }
    getProvider() {
      return this.provider;
    }
    async loadWaveform(p, sm) {
      return this.provider.loadWaveform(p, sm);
    }
    async addSignals(a) {
      return this.provider.addSignals(a);
    }
    async setCursor(t) {
      return this.provider.setCursor(t);
    }
    async queryValuesAtTime(h, t) {
      return this.provider.queryValuesAtTime(h, t);
    }
    async openCounterexampleOrFailureTrace(spec) {
      return this.provider.openCounterexampleOrFailureTrace(spec);
    }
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
    getActiveGraph() {
      return {
        providerId: 'mock',
        revision: 1,
        nodes: [
          { id: 'n_data', kind: 'comb_op', label: 'data', hier_path: 'soc_top.u_alu.data' },
          { id: 'n_err', kind: 'port_out', label: 'err', hier_path: 'soc_top.u_alu.err' },
        ],
        edges: [],
      };
    }
    annotateLiveValues(timePs, valuesByHierPath) {
      schematicAnnotations.push({ timePs, values: new Map(valuesByHierPath) });
    }
  }

  class MockEditor extends Service {
    constructor(c) {
      super(c, 'editor');
    }
    getOpenDocuments() {
      return [{ uri: rtlUri, path: '/proj/rtl/alu.sv', languageId: 'systemverilog', version: 1, isDirty: false, lineCount: 3 }];
    }
    getDocumentText(uri) {
      return uri === rtlUri ? rtlText : undefined;
    }
    async openSpan(span) {
      openedSpans.push(span);
    }
    registerInlayProvider(id, fn) {
      inlayProviders.set(id, fn);
      const off = () => inlayProviders.delete(id);
      this.ctx.effect(() => off);
      return off;
    }
    registerDecorationLayer(id, specs) {
      decorationLayers.set(id, specs);
      const off = () => decorationLayers.delete(id);
      this.ctx.effect(() => off);
      return off;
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
      return commands.get(id).handler(...args);
    }
    listCommands() {
      return Array.from(commands.values());
    }
  }

  await ctx.use(MockTransport);
  await ctx.use(MockWaveform);
  await ctx.use(MockSchematic);
  await ctx.use(MockEditor);
  await ctx.use(MockLayout);
  await ctx.use(MockCommand);

  ctx.on('waveform/cursorChanged', (ev) => cursorEvents.push(ev));

  const fork = ctx.plugin(WaveformPlugin, {
    scheduleFrame: (cb) => {
      cb();
      return () => {};
    },
  });
  await Promise.resolve();

  // 1. Formal / simulation counterexample trace jump opens waveform, adds signals,
  //    locks cursor on failing cycle 15_000ps, back-annotates Schematic + VEdit, and opens originSpan!
  const originSpan = createSourceSpan1Based({
    file: '/proj/rtl/alu.sv',
    start_line: 2,
    start_col: 3,
    end_line: 2,
    end_col: 18,
  });
  await ctx.waveform.openCounterexampleOrFailureTrace({
    source: 'formal',
    wavePath: '/proj/sim/cex.fst',
    focusTimePs: 15_000n,
    keySignals: [
      { hier_path: 'soc_top.u_alu.data' },
      { hier_path: 'soc_top.u_alu.err' },
    ],
    scopeMap: { rtlPrefix: 'soc_top', wavePrefix: 'tb.dut' },
    originSpan,
    diagnosticId: 'FORMAL-ASSERT-01',
  });

  const st = await ctx.command.executeCommand('waveform.getState');
  assert.equal(st.sessionId, 'wave-99');
  assert.equal(st.cursorTimePs, 15_000n);
  assert.equal(st.activeTraceJump?.source, 'formal');
  assert.ok(st.lastLodByteLen > 32 && st.lastLodByteLen <= 32_768);
  assert.equal(st.cursorValues['soc_top.u_alu.data'], '0xFZ');
  assert.equal(st.cursorValues['soc_top.u_alu.err'], 'X');

  // Verify 3-window back-annotation:
  // (a) waveform/cursorChanged emitted
  assert.ok(cursorEvents.some((e) => e.timePs === 15_000n));
  // (b) Schematic received X/Z live values
  const lastSch = schematicAnnotations[schematicAnnotations.length - 1];
  assert.equal(lastSch.timePs, 15_000n);
  assert.equal(lastSch.values.get('soc_top.u_alu.data'), '0xFZ');
  assert.equal(lastSch.values.get('soc_top.u_alu.err'), 'X');
  // (c) VEdit inlay provider & decoration layer reflect live values at cursor
  const inlayFn = inlayProviders.get('vp-plugin-waveform-values');
  assert.ok(inlayFn, 'VEdit live inlay provider must be registered');
  const hints = await inlayFn(
    rtlUri,
    createLspRange0Based({
      uri: rtlUri,
      start: { line: 0, character: 0 },
      end: { line: 2, character: 0 },
    }),
  );
  assert.ok(hints.some((h) => h.label === ' = 0xFZ'));
  assert.ok(hints.some((h) => h.label === ' = X'));
  assert.ok(decorationLayers.get('vp-plugin-waveform-cursor')?.length >= 1);
  // (d) Origin span opened in editor
  assert.equal(openedSpans.length, 1);
  assert.equal(openedSpans[0].file, '/proj/rtl/alu.sv');

  // 2. WCP Bridge handles greeting, get_item_list, set_cursor, and add_variables cleanly.
  const greet = await ctx.command.executeCommand('waveform.wcpDispatch', { type: 'greeting' });
  assert.equal(greet.type, 'greeting');
  assert.ok(greet.commands.includes('set_cursor'));

  const wcpCursor = await ctx.command.executeCommand('waveform.wcpDispatch', {
    type: 'command',
    command: 'set_cursor',
    timestamp: '10000',
  });
  assert.equal(wcpCursor.type, 'event');
  assert.equal(wcpCursor.event, 'cursor_set');
  assert.equal(wcpCursor.timestamp, '10000');
  const afterWcp = await ctx.command.executeCommand('waveform.getState');
  assert.equal(afterWcp.cursorValues['soc_top.u_alu.data'], '0xA5');

  // 3. Clean LIFO unmount removes commands, provider, inlay hints, decorations, and closes host session.
  await fork.dispose();
  assert.equal(ctx.command.listCommands().filter((c) => c.id.startsWith('waveform.')).length, 0);
  assert.equal(ctx.waveform.getProvider(), undefined);
  assert.equal(inlayProviders.size, 0);
  assert.equal(decorationLayers.size, 0);
  assert.deepEqual(closedSessions, ['wave-99']);

  await ctx.fiber.dispose();
});

test('Regression: WaveformPlugin auto-opens panel on load, paginates recursive add_scope, and blocks cross-instance value leaks', async () => {
  const ctx = new Context();
  const commands = new Map();
  const openedPanels = [];
  const inlayProviders = new Map();
  const decorationLayers = new Map();

  const ubUri = 'file:///proj/rtl/u_b.sv';
  const ubText = 'module u_b(input logic [7:0] data);\nendmodule\n';
  const otherUri = 'file:///proj/rtl/other.sv';
  const otherText = 'module other(input logic [7:0] data);\nendmodule\n';

  // Generate 300 signals in parent scope (requiring 2 pages of 256) + 2 in child scope.
  const parentSignals = Array.from({ length: 300 }, (_, i) => ({
    handle_id: i + 1,
    name: `sig_${i}`,
    full_path: `top.u_a.sig_${i}`,
    width: 1,
    var_type: 'Wire',
  }));
  const childSignals = [
    { handle_id: 401, name: 'data', full_path: 'top.u_a.sub.data', width: 8, var_type: 'Wire' },
    { handle_id: 402, name: 'valid', full_path: 'top.u_a.sub.valid', width: 1, var_type: 'Wire' },
  ];

  class MockTransport extends Service {
    constructor(c) {
      super(c, 'transport');
      this.mode = 'mock';
    }
    async request(method, params) {
      if (method === 'host/wave.open') {
        return {
          session_id: 'wave-reg',
          path: params.path,
          format: 'vcd',
          backend_id: 'builtin-wellen',
          timescale: '1ns',
          timescale_fs: 1_000_000,
          timescale_ps: 1_000,
          min_time_ps: 0,
          max_time_ps: 10_000,
          scope_count: 2,
          signal_count: 302,
          index_ms: 1,
        };
      }
      if (method === 'host/wave.listScopes') {
        return {
          scopes:
            params.parent_path === 'top.u_a'
              ? [{ name: 'sub', full_path: 'top.u_a.sub', kind: 'Module', children_count: 0, signal_count: 2 }]
              : [],
        };
      }
      if (method === 'host/wave.listSignals') {
        const list = params.scope_path === 'top.u_a' ? parentSignals : params.scope_path === 'top.u_a.sub' ? childSignals : [];
        return {
          total: list.length,
          signals: list.slice(params.offset, params.offset + params.limit),
        };
      }
      if (method === 'host/wave.queryValuesAtTime') {
        return {
          session_id: params.session_id,
          time_ps: Number(params.time_ps),
          values: { 'top.u_a.data': '0xAA' },
        };
      }
      if (method === 'host/wave.queryViewportLod') {
        return {
          session_id: params.session_id,
          stream_id: params.stream_id,
          delivered_via_binary_pipe: false,
          byte_len: 0,
          payload_bytes: Array.from(buildSyntheticVpw1Bytes()),
        };
      }
      return {};
    }
    notify() {}
    onNotification() { return () => {}; }
    openBinaryStream() { return { write() {}, close() {} }; }
  }

  class MockWaveform extends Service {
    constructor(c) { super(c, 'waveform'); this.provider = undefined; }
    registerProvider(p) { this.provider = p; return () => { this.provider = undefined; }; }
    getProvider() { return this.provider; }
    async loadWaveform(p, sm) { return this.provider.loadWaveform(p, sm); }
    async addSignals(a) { return this.provider.addSignals(a); }
    async setCursor(t) { return this.provider.setCursor(t); }
    async queryValuesAtTime(h, t) { return this.provider.queryValuesAtTime(h, t); }
    async openCounterexampleOrFailureTrace(s) { return this.provider.openCounterexampleOrFailureTrace(s); }
  }

  class MockSchematic extends Service {
    constructor(c) { super(c, 'schematic'); }
    registerDataProvider() { return () => {}; }
    listDataProviders() { return []; }
    getActiveGraph() { return undefined; }
    annotateLiveValues() {}
  }

  class MockHierarchy extends Service {
    constructor(c) { super(c, 'hierarchy'); }
    registerProvider() { return () => {}; }
    async getTree() { return []; }
    getActiveInstance() {
      // Active instance is `top.u_b`, while waveform only has `top.u_a.data`!
      return {
        providerId: 'mock',
        revision: 1,
        activeHierPath: 'top.u_b',
        moduleName: 'u_b',
        resolvedParams: {},
      };
    }
    setActiveInstance() {}
  }

  class MockEditor extends Service {
    constructor(c) { super(c, 'editor'); }
    getOpenDocuments() {
      return [
        { uri: ubUri, path: '/proj/rtl/u_b.sv', languageId: 'systemverilog', version: 1, isDirty: false, lineCount: 2 },
        { uri: otherUri, path: '/proj/rtl/other.sv', languageId: 'systemverilog', version: 1, isDirty: false, lineCount: 2 },
      ];
    }
    getDocumentText(uri) {
      if (uri === ubUri) return ubText;
      if (uri === otherUri) return otherText;
      return undefined;
    }
    async openSpan() {}
    registerInlayProvider(id, fn) { inlayProviders.set(id, fn); return () => inlayProviders.delete(id); }
    registerDecorationLayer(id, specs) { decorationLayers.set(id, specs); return () => decorationLayers.delete(id); }
  }

  class MockLayout extends Service {
    constructor(c) { super(c, 'layout'); }
    registerPanelComponent() { return () => {}; }
    openPanel(spec) {
      openedPanels.push(spec);
      return () => {};
    }
    closePanel() {}
    listPanels() { return openedPanels; }
    setVncCrispMode() {}
    isVncCrispMode() { return true; }
    exportLayoutJson() { return {}; }
    restoreLayoutJson() {}
  }

  class MockCommand extends Service {
    constructor(c) { super(c, 'command'); }
    registerCommand(cmd) { commands.set(cmd.id, cmd); return () => commands.delete(cmd.id); }
    async executeCommand(id, ...args) { return commands.get(id).handler(...args); }
    listCommands() { return Array.from(commands.values()); }
  }

  await ctx.use(MockTransport);
  await ctx.use(MockWaveform);
  await ctx.use(MockSchematic);
  await ctx.use(MockHierarchy);
  await ctx.use(MockEditor);
  await ctx.use(MockLayout);
  await ctx.use(MockCommand);

  // Mount with openPanelOnStart: false (matching micro-client bootstrap).
  const fork = ctx.plugin(WaveformPlugin, {
    openPanelOnStart: false,
    scheduleFrame: (cb) => { cb(); return () => {}; },
  });
  await Promise.resolve();
  assert.equal(openedPanels.length, 0);

  // 1. Opening a waveform automatically opens vp-waveform-panel!
  await ctx.waveform.loadWaveform('/proj/sim/reg.vcd');
  assert.ok(openedPanels.some((p) => p.id === 'vp-waveform-panel'));

  // 2. Recursive WCP add_scope paginates ALL 300 parent signals + 2 child scope signals (= 302).
  const addScopeRes = await ctx.command.executeCommand('waveform.wcpDispatch', {
    type: 'command',
    command: 'add_scope',
    scope: 'top.u_a',
    recursive: true,
  });
  assert.equal(addScopeRes.type, 'response');
  assert.equal(addScopeRes.ids.length, 302);

  // 3. Scoped lookup miss (`top.u_b.data` absent while `top.u_a.data = 0xAA` present)
  //    must NOT leak `top.u_a.data` into `u_b.sv` or unrelated `other.sv`!
  await ctx.waveform.setCursor(5_000n);
  const inlayFn = inlayProviders.get('vp-plugin-waveform-values');
  const ubHints = await inlayFn(
    ubUri,
    createLspRange0Based({ uri: ubUri, start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }),
  );
  const otherHints = await inlayFn(
    otherUri,
    createLspRange0Based({ uri: otherUri, start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }),
  );
  assert.equal(ubHints.length, 0, 'u_b must not inherit top.u_a.data on scoped miss');
  assert.equal(otherHints.length, 0, 'unrelated module other.sv must not be annotated');
  assert.equal(decorationLayers.size, 0, 'no cross-instance decorations should be registered');

  await fork.dispose();
  await ctx.fiber.dispose();
});
