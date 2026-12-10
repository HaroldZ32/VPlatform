import assert from 'node:assert/strict';
import test from 'node:test';
import { createSourceSpan1Based } from '@vplatform/contracts';
import { InMemoryHostTransport, createWorkbenchKernel } from '../dist/index.js';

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
