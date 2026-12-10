import assert from 'node:assert/strict';
import test from 'node:test';
import { createSourceSpan1Based } from '@vplatform/contracts';
import {
  InMemoryHostTransport,
  createWorkbenchKernel,
  extractCordisPluginExport,
} from '../dist/index.js';

test('Cordis kernel mounts external plugin, wires all neutral services, and LIFO-disposes on unmount', async () => {
  const transport = new InMemoryHostTransport();
  const pluginModules = new Map();

  // Synthetic out-of-tree analysis & generator plugin exercising all neutral registries.
  pluginModules.set('vp-ext-synth', {
    name: 'vp-ext-synth',
    inject: ['lsp', 'diagnostics', 'waiver', 'sourcemap', 'command', 'ai', 'layout'],
    apply(ctx) {
      ctx.lsp.registerLanguageServer({
        id: 'synth-hdl-lsp',
        languageIds: ['systemverilog', 'verilog'],
        priority: 10,
        request: async (method, params) => ({ echoedMethod: method, params }),
        notify: () => {},
      });

      ctx.diagnostics.registerProvider({
        id: 'synth-lint',
        displayName: 'Synthetic Lint',
        getDiagnostics: async () => ({ total: 1, revision: 3, items: [] }),
      });

      ctx.waiver.registerProvider({
        id: 'synth-waiver',
        formatLabel: '.mock.toml',
        list: async () => ({ waivers: [], usages: [] }),
        add: async () => ({ ok: true, active_findings: 0, waived_findings: 1 }),
        remove: async () => ({ removed: true, active_findings: 1 }),
        audit: async () => ({
          total_findings: 1,
          waived_findings: 1,
          active_findings: 0,
          stale_waivers: [],
        }),
      });

      ctx.sourcemap.registerProvider({
        id: 'synth-smap',
        supportsGeneratedFile: (file) => file.endsWith('Generated.sv'),
        mapToUpstream: async (generated) => ({
          generator: 'mock-hcl',
          generatedSpan: generated,
          upstreamSpan: createSourceSpan1Based({
            file: 'src/MyBus.scala',
            start_line: 42,
            start_col: 5,
            end_line: 42,
            end_col: 20,
          }),
        }),
      });

      ctx.ai.registerPatchSandboxVerifier({
        id: 'synth-verifier',
        displayName: 'Synthetic Sandbox',
        languageIds: ['systemverilog'],
        verifyPatch: async () => ({
          verifierId: 'synth-verifier',
          verifierName: 'Synthetic Sandbox',
          revision: 4,
          passed: true,
          resolvedRuleIds: ['RULE-1'],
          newErrorCount: 0,
        }),
      });

      ctx.command.registerCommand({
        id: 'synth.ping',
        title: 'Synthetic Ping',
        handler: () => 'pong',
      });

      ctx.layout.openPanel({
        id: 'synth-panel',
        title: 'Synthetic Panel',
        component: 'synth-view',
      });
    },
  });

  // Deliberately faulty plugin to verify degraded crash isolation.
  pluginModules.set('vp-ext-broken', () => {
    throw new Error('simulated plugin init failure');
  });

  const ctx = await createWorkbenchKernel({
    transport,
    vncCrisp: true,
    pluginResolver: async (rec) => pluginModules.get(rec.id),
  });

  ctx.pluginLoader.registerDiscovered([
    {
      id: 'vp-ext-synth',
      root_dir: '/tmp/plugins/vp-ext-synth',
      tier: 'shared-path',
      manifest: {
        schema_version: 1,
        plugin: { id: 'vp-ext-synth', name: 'Synth', version: '0.1.0', license: 'MIT' },
        engines: { vplatform: '>=0.1.0 <1.0.0' },
        activation: { events: ['onLanguage:systemverilog'] },
        web: { entry: 'web/index.mjs' },
      },
    },
    {
      id: 'vp-ext-broken',
      root_dir: '/tmp/plugins/vp-ext-broken',
      tier: 'user-data',
      manifest: {
        schema_version: 1,
        plugin: { id: 'vp-ext-broken', name: 'Broken', version: '0.1.0', license: 'MIT' },
        engines: { vplatform: '>=0.1.0 <1.0.0' },
        activation: { events: ['onProfile:test'] },
        web: { entry: 'web/index.mjs' },
      },
    },
  ]);

  // 1. Lazy activation triggers only matching plugin.
  await ctx.pluginLoader.activateForEvent('onLanguage:systemverilog');
  assert.equal(ctx.lsp.getActiveServer('systemverilog')?.id, 'synth-hdl-lsp');
  assert.equal(ctx.diagnostics.listProviders().length, 1);
  assert.equal(ctx.waiver.listProviders().length, 1);
  assert.equal(await ctx.command.executeCommand('synth.ping'), 'pong');
  assert.equal(ctx.layout.listPanels().length, 1);
  assert.equal(ctx.layout.isVncCrispMode(), true);

  const lspReply = await ctx.lsp.request('systemverilog', 'textDocument/hover', { line: 1 });
  assert.deepEqual(lspReply, { echoedMethod: 'textDocument/hover', params: { line: 1 } });

  const upstream = await ctx.sourcemap.resolveUpstream(
    createSourceSpan1Based({
      file: '/build/Generated.sv',
      start_line: 88,
      start_col: 1,
      end_line: 88,
      end_col: 10,
    }),
  );
  assert.equal(upstream?.upstreamSpan.file, 'src/MyBus.scala');
  assert.equal(upstream?.upstreamSpan.start_line, 42);

  const badge = await ctx.ai.verifyCandidatePatch('systemverilog', 'file:///a.sv', 'module a; endmodule');
  assert.equal(badge?.passed, true);

  // 2. Faulty plugin transitions cleanly to degraded without harming workbench.
  await ctx.pluginLoader.activateForEvent('onProfile:test');
  const brokenStatus = ctx.pluginLoader.listStatuses().find((s) => s.id === 'vp-ext-broken');
  assert.equal(brokenStatus?.state, 'degraded');
  assert.match(brokenStatus?.error ?? '', /simulated plugin init failure/);

  // 3. Unmounting plugin unwinds 100% of registered effects via Cordis Fiber LIFO disposal.
  await ctx.pluginLoader.unmountPlugin('vp-ext-synth');
  assert.equal(ctx.lsp.getActiveServer('systemverilog'), undefined);
  assert.equal(ctx.diagnostics.listProviders().length, 0);
  assert.equal(ctx.waiver.listProviders().length, 0);
  assert.equal(ctx.command.listCommands().length, 0);
  assert.equal(ctx.layout.listPanels().length, 0);
  assert.equal(
    await ctx.sourcemap.resolveUpstream(
      createSourceSpan1Based({
        file: '/build/Generated.sv',
        start_line: 88,
        start_col: 1,
        end_line: 88,
        end_col: 10,
      }),
    ),
    undefined,
  );
  assert.equal(
    await ctx.ai.verifyCandidatePatch('systemverilog', 'file:///a.sv', 'module a; endmodule'),
    undefined,
  );

  // 4. Child plugin injecting only `daemon` and `task` (via plugin.toml services.consume, WITHOUT `transport`)
  //    works cleanly and auto-disposes notification subscriptions on unmount.
  const receivedDaemonEvents = [];
  transport.handle('host/daemon.ensureStarted', (p) => ({
    daemon_id: p.daemon_id,
    pid: 4242,
    socket_path: '/tmp/mock.sock',
  }));
  transport.handle('host/task.list', () => ({
    tasks: [{ task_id: 't-1', label: 'cocotb pytest', owner_plugin_id: 'vp-ext-runner' }],
  }));

  let runnerHandle;
  pluginModules.set('vp-ext-runner', async (pctx) => {
    runnerHandle = await pctx.daemon.ensureStarted({
      daemonId: 'mock-d',
      pluginId: 'vp-ext-runner',
      command: '/bin/true',
      args: [],
      envMode: 'platform-bundled',
      transport: 'unix-socket',
      framing: 'content-length-jsonrpc',
    });
    runnerHandle.onNotification('custom/ping', (ev) => receivedDaemonEvents.push(ev));
    const activeTasks = await pctx.task.listActiveTasks();
    assert.equal(activeTasks.length, 1);
    assert.equal(activeTasks[0].taskId, 't-1');
  });

  ctx.pluginLoader.registerDiscovered([
    {
      id: 'vp-ext-runner',
      root_dir: '/tmp/plugins/vp-ext-runner',
      tier: 'shared-path',
      manifest: {
        schema_version: 1,
        plugin: { id: 'vp-ext-runner', name: 'Runner', version: '0.1.0', license: 'MIT' },
        engines: { vplatform: '>=0.1.0 <1.0.0' },
        activation: { events: ['onProfile:runner'] },
        services: { consume: ['daemon', 'task'] },
        web: { entry: 'web/index.mjs' },
      },
    },
  ]);

  await ctx.pluginLoader.activateForEvent('onProfile:runner');
  assert.equal(runnerHandle?.pid, 4242);
  transport.emitNotification('host/daemon.notification', {
    daemon_id: 'mock-d',
    method: 'custom/ping',
    params: { n: 1 },
  });
  assert.equal(receivedDaemonEvents.length, 1);

  await ctx.pluginLoader.unmountPlugin('vp-ext-runner');
  transport.emitNotification('host/daemon.notification', {
    daemon_id: 'mock-d',
    method: 'custom/ping',
    params: { n: 2 },
  });
  assert.equal(receivedDaemonEvents.length, 1, 'daemon notification listener must auto-dispose on unmount');

  await ctx.fiber.dispose();
});

test('DiagnosticKernelService paginates accurately across multiple diagnostic providers', async () => {
  const ctx = await createWorkbenchKernel({ transport: new InMemoryHostTransport() });

  const makeItems = (providerId, count) =>
    Array.from({ length: count }, (_, i) => ({
      id: `${providerId}-${i}`,
      providerId,
      rule_id: 'R1',
      rule_name: 'Rule 1',
      tier: 'L2',
      severity: 'Warning',
      message: `msg ${i}`,
      span: createSourceSpan1Based({
        file: '/proj/a.sv',
        start_line: i + 1,
        start_col: 1,
        end_line: i + 1,
        end_col: 2,
      }),
      hier_path: 'top.u_a',
      ast_fingerprint: `fp-${providerId}-${i}`,
      ref_tags: [],
      has_quick_fix: false,
    }));

  const itemsA = makeItems('engine-a', 60);
  const itemsB = makeItems('engine-b', 60);
  const itemsC = makeItems('engine-c', 30);

  for (const [id, data] of [
    ['engine-a', itemsA],
    ['engine-b', itemsB],
    ['engine-c', itemsC],
  ]) {
    ctx.diagnostics.registerProvider({
      id,
      displayName: id,
      getDiagnostics: async (q) => ({
        total: data.length,
        revision: 1,
        items: data.slice(q.offset, q.offset + q.limit),
      }),
    });
  }

  // Straddling boundary between engine-a [50..60) and engine-b [0..10).
  const page1 = await ctx.diagnostics.queryDiagnostics({ offset: 50, limit: 20 });
  assert.equal(page1.total, 150);
  assert.equal(page1.items.length, 20);
  assert.equal(page1.items[0].id, 'engine-a-50');
  assert.equal(page1.items[9].id, 'engine-a-59');
  assert.equal(page1.items[10].id, 'engine-b-0');
  assert.equal(page1.items[19].id, 'engine-b-9');

  // Deep into engine-b and engine-c.
  const page2 = await ctx.diagnostics.queryDiagnostics({ offset: 115, limit: 15 });
  assert.equal(page2.total, 150);
  assert.equal(page2.items.length, 15);
  assert.equal(page2.items[0].id, 'engine-b-55');
  assert.equal(page2.items[4].id, 'engine-b-59');
  assert.equal(page2.items[5].id, 'engine-c-0');
  assert.equal(page2.items[14].id, 'engine-c-9');

  await ctx.fiber.dispose();
});

test('SchematicKernelService emits graphChanged, merges fan-in/out, guards stale loads, and snapshots live values', async () => {
  const ctx = await createWorkbenchKernel({ transport: new InMemoryHostTransport() });
  const events = [];
  ctx.on('schematic/graphChanged', (ev) => events.push(ev));
  const liveUpdates = [];
  ctx.on('schematic/liveValuesUpdated', (ev) => liveUpdates.push(ev));

  let resolveSlow;
  ctx.schematic.registerDataProvider({
    id: 'synth-engine',
    getConeForDiagnostic: async (diagId) => {
      if (diagId === 'slow-diag') {
        await new Promise((r) => {
          resolveSlow = r;
        });
      }
      return {
        providerId: 'synth-engine',
        revision: 1,
        diagnostic_id: diagId,
        nodes: [{ id: `n-${diagId}`, kind: 'comb_op', label: diagId, hier_path: `top.${diagId}` }],
        edges: [],
      };
    },
    traceFanIn: async (anchor) => ({
      providerId: 'synth-engine',
      revision: 2,
      nodes: [
        { id: 'n-driver', kind: 'seq_flop', label: 'driver_q', hier_path: 'top.driver_q' },
        { id: 'n-fast-diag', kind: 'comb_op', label: 'fast-diag', hier_path: anchor.hier_path },
      ],
      edges: [
        { id: 'e-driver', from: 'n-driver', to: 'n-fast-diag', signal: 'driver_q', width: 8 },
      ],
    }),
  });

  // Launch slow request first, then overtake with fast request; stale slow request must be ignored.
  const slowP = ctx.schematic.openConeForDiagnostic('synth-engine', 'slow-diag');
  const fastRes = await ctx.schematic.openConeForDiagnostic('synth-engine', 'fast-diag');
  resolveSlow();
  const slowRes = await slowP;

  assert.equal(slowRes, undefined, 'stale diagnostic cone load must be discarded');
  assert.equal(fastRes?.diagnostic_id, 'fast-diag');
  assert.equal(ctx.schematic.getActiveGraph()?.nodes.length, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].mode, 'replace');
  assert.equal(events[0].reason, 'diagnostic-cone');

  // Fan-in merges into activeGraph without losing existing nodes.
  const merged = await ctx.schematic.traceFanIn({ hier_path: 'top.fast-diag', module_name: 'top' });
  assert.equal(merged?.nodes.length, 2);
  assert.equal(merged?.edges.length, 1);
  assert.equal(events[1].mode, 'merge');
  assert.equal(events[1].reason, 'fan-in');

  // Live waveform annotations snapshot values defensively.
  const inputMap = new Map([['top.driver_q', "8'hA5"]]);
  ctx.schematic.annotateLiveValues(12500n, inputMap);
  inputMap.set('top.driver_q', "8'h00");
  assert.equal(ctx.schematic.getLastAnnotations()?.values.get('top.driver_q'), "8'hA5");
  assert.equal(liveUpdates.length, 1);
  assert.equal(liveUpdates[0].timePs, 12500n);

  ctx.schematic.clear();
  assert.equal(ctx.schematic.getActiveGraph(), undefined);
  await ctx.fiber.dispose();
});

test('extractCordisPluginExport accepts both function exports and Cordis { name, inject, apply } plugin objects', () => {
  const rec = {
    id: 'vp-ext-obj',
    manifest: {
      schema_version: 1,
      plugin: { id: 'vp-ext-obj', name: 'Obj', version: '0.1.0', license: 'MIT' },
      engines: { vplatform: '>=0.1.0, <1.0.0' },
      web: { entry: 'web/index.mjs', export_name: 'default' },
    },
  };

  const fnExport = () => {};
  assert.equal(extractCordisPluginExport({ default: fnExport }, rec), fnExport);

  const objExport = { name: 'vp-ext-obj', inject: ['workspace'], apply() {} };
  assert.equal(extractCordisPluginExport({ default: objExport }, rec), objExport);

  assert.throws(
    () => extractCordisPluginExport({ default: { notApply: 123 } }, rec),
    /does not export a Cordis plugin function or \{ apply \} object/,
  );
});
