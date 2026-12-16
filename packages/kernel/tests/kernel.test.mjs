import assert from 'node:assert/strict';
import test from 'node:test';
import { createSourceSpan1Based, FLAG_END_OF_STREAM } from '@vplatform/contracts';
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
  const failure = ctx.activity.list().find(e => e.source === 'vp-ext-broken' && e.level === 'error');
  assert.match(failure.message, /simulated plugin init failure/);
  assert.equal(failure.span.file, '/tmp/plugins/vp-ext-broken/plugin.toml');

  // 3. Unmounting plugin unwinds 100% of registered effects via Cordis Fiber LIFO disposal.
  const removed = [];
  ctx.on('lsp/serverUnregistered', event => removed.push(event));
  await ctx.pluginLoader.unmountPlugin('vp-ext-synth');
  assert.deepEqual(removed, [{ id: 'synth-hdl-lsp', languageIds: ['systemverilog', 'verilog'] }]);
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

test('lazy command and workspace activation deduplicate concurrent requests', async () => {
  const transport = new InMemoryHostTransport();
  transport.handle('host/workspace.listFiles', ({ max_depth }) => {
    assert.equal(max_depth, 3);
    return {
      rootDir: '/project', externalFiles: [], filelistCount: 0,
      tree: [{ name: 'scripts', isDir: true, children: [{ name: 'nested', isDir: true, children: [
        { name: 'test_alu.py', isDir: false },
      ] }] }],
    };
  });
  const mounts = [];
  const kernel = await createWorkbenchKernel({
    transport,
    pluginResolver: async ({ id }) => ({
      name: id,
      inject: ['command'],
      apply(ctx) {
        mounts.push(id);
        if (id === 'probe-command') {
          ctx.command.registerCommand({ id: 'probe.run', title: 'Probe', handler: () => 'ran' });
        }
      },
    }),
  });
  const discovered = (id, event) => ({
    id, root_dir: `/plugins/${id}`, tier: 'shared-path',
    manifest: {
      schema_version: 1,
      plugin: { id, name: id, version: '0.1.0', license: 'MIT' },
      engines: { vplatform: '0.1.0' },
      activation: { events: [event] },
    },
  });
  kernel.pluginLoader.registerDiscovered([
    discovered('probe-command', 'onCommand:probe.run'),
    discovered('probe-existing', 'onCommand:probe.existing'),
    discovered('probe-workspace', 'onWorkspaceContains:scripts/**/test_*.py'),
    discovered('probe-missing', 'onWorkspaceContains:other/**/test_*.py'),
  ]);
  kernel.command.registerCommand({ id: 'probe.existing', title: 'Existing', handler: () => 'existing' });
  assert.deepEqual(kernel.pluginLoader.listActivationCommands(), ['probe.existing', 'probe.run']);
  assert.deepEqual(mounts, []);
  kernel.workspace.setActiveSnapshot({ rootDir: '/project', targetName: 'lint', kind: 'lint' });
  assert.deepEqual(await Promise.all([
    kernel.command.executeCommand('probe.run'), kernel.command.executeCommand('probe.run'),
  ]), ['ran', 'ran']);
  assert.equal(await kernel.command.executeCommand('probe.existing'), 'existing');
  await Promise.all([
    kernel.pluginLoader.activateForWorkspace('/project'), kernel.pluginLoader.activateForWorkspace('/project'),
  ]);
  assert.deepEqual(mounts, ['probe-command', 'probe-existing', 'probe-workspace']);
  await kernel.pluginLoader.unmountPlugin('probe-command');
  assert.deepEqual(kernel.pluginLoader.listActivationCommands(), ['probe.existing']);
  await assert.rejects(() => kernel.command.executeCommand('probe.run'), /Command not found/);
  await kernel.fiber.dispose();
});

test('task startup captures early signals and completion waits for binary EOS', async () => {
  const transport = new InMemoryHostTransport();
  const kernel = await createWorkbenchKernel({ transport });
  let streamId;
  const output = [];
  transport.handle('host/task.spawn', (p) => {
    streamId = p.stream_id;
    transport.emitBinaryChunk(streamId, Uint8Array.of(65));
    transport.emitNotification('host/task.output', { stream_id: streamId, task_id: 'fast', text: 'duplicate' });
    transport.emitNotification('host/task.finished', {
      stream_id: streamId, task_id: 'fast', state: 'exited', exit_code: 0,
      duration_ms: 1, output_truncated: false,
    });
    return { task_id: 'fast', pid: 123, stream_id: streamId, output_channel: 'binary' };
  });
  const task = await kernel.task.spawnTask({ label: 'fast', ownerPluginId: 'test', command: '/bin/true' },
    (chunk) => output.push(...chunk));
  let completed = false;
  void task.done.then(() => { completed = true; });
  await Promise.resolve();
  assert.equal(completed, false);
  assert.deepEqual(output, [65]);
  transport.emitBinaryChunk(streamId, Uint8Array.of(66), FLAG_END_OF_STREAM);
  assert.equal((await task.done).exitCode, 0);
  assert.deepEqual(output, [65, 66]);
  await kernel.fiber.dispose();
});

test('task startup replays JSON output before an early exit on a control-only connection', async () => {
  const transport = new InMemoryHostTransport();
  const kernel = await createWorkbenchKernel({ transport });
  transport.handle('host/task.spawn', (p) => {
    const base = { stream_id: p.stream_id, task_id: 'fallback' };
    transport.emitNotification('host/task.output', { ...base, text: 'hello' });
    transport.emitNotification('host/task.finished', {
      ...base, state: 'exited', exit_code: 0, duration_ms: 1, output_truncated: false,
    });
    return { ...base, pid: 42, output_channel: 'jsonrpc' };
  });
  const output = [];
  const task = await kernel.task.spawnTask({ label: 'fallback', ownerPluginId: 'test', command: '/bin/true' },
    (chunk) => output.push(new TextDecoder().decode(chunk)));
  assert.equal((await task.done).taskId, 'fallback');
  assert.deepEqual(output, ['hello']);
  await kernel.fiber.dispose();
});

test('disposing the task owner rejects completion, cancels only its stream, and suppresses late data', { timeout: 1000 }, async () => {
  const transport = new InMemoryHostTransport();
  const kernel = await createWorkbenchKernel({ transport });
  const cancelled = [];
  const chunks = [];
  transport.handle('host/task.spawn', ({ stream_id }) => ({ task_id: 'owned', pid: 42, stream_id, output_channel: 'binary' }));
  transport.handle('host/task.cancel', (params) => { cancelled.push(params); return { cancelled: true }; });
  let started;
  const plugin = kernel.use({
    inject: ['task'],
    apply(ctx) {
      started = ctx.task.spawnTask({ label: 'owned', ownerPluginId: 'test', command: '/bin/true' },
        (chunk) => chunks.push(...chunk));
    },
  });
  await plugin;
  const run = await started;
  const completion = assert.rejects(run.done, /task owner was disposed/i);
  await plugin.dispose();
  transport.emitBinaryChunk(run.streamId, Uint8Array.of(65), FLAG_END_OF_STREAM);
  transport.emitNotification('host/task.finished', {
    stream_id: run.streamId, task_id: run.taskId, state: 'cancelled', exit_code: null,
    duration_ms: 1, output_truncated: false,
  });
  await completion;
  assert.deepEqual(cancelled, [{ task_id: 'owned', stream_id: run.streamId }]);
  assert.deepEqual(chunks, []);
  await kernel.fiber.dispose();
});

test('disposing during task startup rejects immediately and cancels a late spawn acknowledgement', { timeout: 1000 }, async () => {
  const transport = new InMemoryHostTransport();
  const kernel = await createWorkbenchKernel({ transport });
  const cancelled = [];
  let acknowledge;
  let streamId;
  transport.handle('host/task.spawn', ({ stream_id }) => new Promise((resolve) => {
    streamId = stream_id;
    acknowledge = () => resolve({ task_id: 'late', pid: 42, stream_id, output_channel: 'binary' });
  }));
  transport.handle('host/task.cancel', (params) => { cancelled.push(params); return { cancelled: true }; });
  let spawned;
  const plugin = kernel.use({
    inject: ['task'],
    apply(ctx) { spawned = ctx.task.spawnTask({ label: 'late', ownerPluginId: 'test', command: '/bin/true' }); },
  });
  await plugin;
  const startup = assert.rejects(spawned, /task owner was disposed/i);
  await plugin.dispose();
  await startup;
  acknowledge();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(cancelled, [{ task_id: 'late', stream_id: streamId }]);
  await kernel.fiber.dispose();
});

test('task completion remains observable after the disconnect turn', async () => {
  const transport = new InMemoryHostTransport();
  const kernel = await createWorkbenchKernel({ transport });
  transport.handle('host/task.spawn', ({ stream_id }) => ({
    task_id: 'late-observer', pid: 42, stream_id, output_channel: 'binary',
  }));
  try {
    const run = await kernel.task.spawnTask({ label: 'late observer', ownerPluginId: 'test', command: '/bin/true' });
    transport.emitNotification('host/transport.closed', { reason: 'test shutdown' });
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(run.done, /host disconnected.*test shutdown/i);
  } finally {
    await kernel.fiber.dispose();
  }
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

test('ContextMenuKernelService manages menu lifecycle, headers, submenus, and disposal', async () => {
  const transport = new InMemoryHostTransport();
  const kernel = await createWorkbenchKernel({ transport });
  try {
    assert.equal(kernel.contextMenu.isOpen(), false);
    assert.deepEqual(kernel.contextMenu.getLastItems(), []);

    const items = [
      { sectionHeader: 'Project' },
      { label: 'Open File', shortcut: 'Enter', action: () => {} },
      { separator: true },
      {
        label: 'Insert HDL Snippet',
        submenu: [{ label: 'always_ff', action: () => {} }],
      },
      { label: 'Delete', danger: true, disabled: true, tooltip: 'Read-only' },
    ];

    kernel.contextMenu.show({ x: 120, y: 80 }, items);
    assert.equal(kernel.contextMenu.isOpen(), true);
    assert.equal(kernel.contextMenu.getLastItems().length, 5);
    assert.equal(kernel.contextMenu.getLastItems()[3].submenu?.length, 1);

    kernel.contextMenu.hide();
    assert.equal(kernel.contextMenu.isOpen(), false);
  } finally {
    await kernel.fiber.dispose();
  }
});

test('context menus survive hidden input scrolling but close on visible scroll or window changes', async () => {
  const kernel = await createWorkbenchKernel({ transport: new InMemoryHostTransport() });
  class TextArea {}
  const listeners = new Map();
  const menu = {
    style: {}, append() {}, setAttribute() {}, remove() {}, addEventListener() {},
    getBoundingClientRect: () => ({ width: 100, height: 100 }),
    contains: target => target === menu,
  };
  const dom = {
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: type => listeners.delete(type),
  };
  globalThis.document = { ...dom, body: { append() {} }, querySelectorAll: () => [], createElement: () => menu };
  globalThis.window = { ...dom, innerWidth: 800, innerHeight: 600, getComputedStyle: el => el.style };
  globalThis.HTMLTextAreaElement = TextArea;
  try {
    const service = kernel.contextMenu;
    const show = () => service.show({ x: 20, y: 30 }, [{ label: 'Copy' }]);
    const input = new TextArea();
    input.style = { overflow: 'hidden' };
    show();
    listeners.get('scroll')({ target: input });
    assert.equal(service.isOpen(), true, 'caret alignment in the hidden editor input');
    listeners.get('wheel')({ target: menu });
    listeners.get('scroll')({ target: menu });
    assert.equal(service.isOpen(), true, 'scrolling within a long menu');
    input.style.overflow = 'auto';
    listeners.get('scroll')({ target: input });
    assert.equal(service.isOpen(), false, 'scrolling a visible textarea');
    for (const [type, target] of [
      ['scroll', document], ['wheel', document], ['mousedown', document], ['blur', window], ['resize', window],
    ]) {
      show();
      listeners.get(type)({ target });
      assert.equal(service.isOpen(), false, type);
      assert.equal(listeners.size, 0);
    }
  } finally {
    await kernel.fiber.dispose();
    delete globalThis.HTMLTextAreaElement;
    delete globalThis.window;
    delete globalThis.document;
  }
});

test('signal trace requests use provider priority and distinguish unsupported from empty results', async () => {
  const ctx = await createWorkbenchKernel({ transport: new InMemoryHostTransport() });
  const query = { moduleName: 'leaf', direction: 'loads', signal: 'data' };
  assert.equal(await ctx.hierarchy.traceSignal(query), undefined);
  const calls = [];
  const register = (id, priority, result) => ctx.hierarchy.registerProvider({
    id, priority, getTree: async () => [],
    async traceSignal(q) { calls.push(id); assert.deepEqual(q, query); return result; },
  });
  const empty = { instancePaths: ['top.u1'], edges: [], truncated: false };
  register('other', 1, empty);
  register('graph', 2, empty);
  register('unavailable', 3, undefined);
  assert.deepEqual(await ctx.hierarchy.traceSignal(query), empty);
  assert.deepEqual(calls, ['unavailable', 'graph']);
  await ctx.fiber.dispose();
});

test('locale packs fall back by language, support replacements and release translations on disposal', async () => {
  const ctx = await createWorkbenchKernel({ transport: new InMemoryHostTransport() });
  const events = [];
  ctx.on('i18n/changed', locale => events.push(locale));
  const pack = ctx.use({
    name: 'language-pack-test', inject: ['i18n'],
    apply(plugin) { plugin.i18n.registerMessages('zh', { 'test.files': '{count} 个文件' }); },
  });
  await pack;
  ctx.i18n.setLocale('zh-CN');
  const label = () => ctx.i18n.t('test.files', '{count} files', { count: 2 });
  assert.equal(label(), '2 个文件');
  const off = ctx.i18n.registerMessages('zh-CN', { 'test.files': '文件 {count}' });
  assert.equal(label(), '文件 2');
  off();
  assert.equal(label(), '2 个文件');
  await pack.dispose();
  assert.equal(label(), '2 files');
  assert.equal(events.at(-1), 'zh-CN');
  await ctx.fiber.dispose();
});
