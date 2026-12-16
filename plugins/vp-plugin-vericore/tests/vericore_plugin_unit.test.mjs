import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import VeriCorePlugin, {
  buildConfigureParams,
  canonicalizeSpanFilePath,
  computeFallbackCacheDir,
  isReadOnlyCacheError,
  mapConeSubgraph,
  mapEvaluatedFinding,
  mapFormalReportToTraceSpecs,
  mapRootCauseClusters,
  resolveDiagnosticHierPath,
} from '../web/index.mjs';

function buildMinimalKernel({
  toolAvailable = true,
  editorBuffers = undefined,
  onGetDiagnostics = undefined,
  onGetClusters = undefined,
  onGetCone = undefined,
  hierarchyRequests = {},
  onRunFormal = undefined,
  onBuildIndex = undefined,
  extensionRequests = {},
  socketPath = '/tmp/vplatform-1000/vp-plugin-vericore_daemon-1.sock',
  extraExtensions = [],
  includeCommandAndWaveform = false,
  sourceFiles = ['/proj/soc/rtl/alu.sv'],
  libdbPaths = [],
} = {}) {
  const root = new Context();
  const daemonCalls = [];
  const transportCalls = [];
  const waveformTraces = [];
  const notifHandlers = new Map();
  const hostEvents = new Map();
  let generation = 1;
  let host = 1;
  const stops = [];
  let stopped = false;
  let diagCallCount = 0;

  const lspServers = new Map();
  const diagProviders = new Map();
  const waiverProviders = new Map();
  const hierProviders = new Map();
  const schemProviders = new Map();
  const aiVerifiers = new Map();
  const toolchainProviders = new Map();
  const commands = new Map();

  const snapshot = {
    snapshotId: 'snap-100',
    targetName: 'lint',
    kind: 'lint',
    rootDir: '/proj/soc',
    topModule: 'soc_top',
    paramOverrides: {},
    filelists: ['/proj/soc/rtl.f'],
    sourceFiles,
    externalFiles: [],
    includeDirs: ['/proj/soc/inc'],
    defines: ['SYNTH=1'],
    libdbPaths,
    constraintPaths: [],
    policyPaths: [],
    waiverPaths: [],
    variables: {},
    missingVariables: [],
    diagnostics: [],
  };

  class MockTransport extends Service {
    constructor(ctx) {
      super(ctx, 'transport');
      this.mode = 'mock';
    }
    async request(method, params) {
      transportCalls.push({ method, params });
      if (method === 'host/tool.resolve') {
        if (!toolAvailable) {
          return { available: false, source: 'missing', resolved_path: null, note: 'not installed' };
        }
        return {
          available: true,
          source: 'platform-bundled',
          resolved_path: '/opt/mock/vericore-cli',
          note: 'mock binary',
        };
      }
      if (method === 'host/fs.readText') {
        return { path: '/proj/soc/rtl/alu.sv', uri: params.path, text: 'module alu; endmodule\n' };
      }
      throw new Error(`unexpected transport method ${method}`);
    }
    notify() {}
    onNotification(method, callback) {
      hostEvents.set(method, callback);
      return () => hostEvents.delete(method);
    }
    openBinaryStream() {
      return { write() {}, close() {} };
    }
  }

  class MockDaemon extends Service {
    constructor(ctx) {
      super(ctx, 'daemon');
    }
    async ensureStarted(spec) {
      const instance = generation;
      const session = host;
      daemonCalls.push({ op: 'start', spec, generation: instance, host: session });
      return {
        daemonId: spec.daemonId,
        pid: 9000 + instance,
        generation: instance,
        hostSession: String(session),
        socketPath: instance === 1 ? socketPath : `/tmp/vplatform-1000/host-9000-${instance}.sock`,
        request: async (method, params, options) => {
          assert.equal(instance, generation, 'daemon requests use the current generation');
          assert.equal(session, host, 'daemon requests use the current host');
          daemonCalls.push({ op: 'request', method, params, generation: instance, host: session });
          if (extensionRequests[method]) return extensionRequests[method](params, options);
          if (method === 'initialize') {
            return {
              capabilities: {
                experimental: {
                  vericoreExtensions: [
                    'vericore/workspace/configure',
                    'vericore/workspace/buildIndex',
                    'vericore/analysis/getDiagnostics',
                    'vericore/analysis/getConeOfInfluence',
                    'vericore/waiver/add',
                    'vericore/waiver/audit',
                    ...extraExtensions,
                  ],
                },
              },
            };
          }
          if (method === 'vericore/workspace/configure') {
            return { ok: true };
          }
          if (method === 'vericore/workspace/buildIndex') {
            if (onBuildIndex) {
              return onBuildIndex(params);
            }
            return { ok: true };
          }
          if (method === 'vericore/waiver/audit') {
            return { total_findings: 1, waived_findings: 0, active_findings: 1, stale_waivers: [] };
          }
          if (method === 'vericore/waiver/add') {
            return { ok: true, active_findings: 0, waived_findings: 1 };
          }
          if (method === 'vericore/analysis/getDiagnostics') {
            diagCallCount += 1;
            if (onGetDiagnostics) {
              return onGetDiagnostics(diagCallCount, params);
            }
            return {
              total: 1,
              revision: 2,
              items: [
                {
                  finding: {
                    rule_id: 'VC-LINT-001',
                    rule_name: 'Latch Inferred',
                    tier: 'L2',
                    severity: 'Warning',
                    message: 'Latch inferred on q',
                    span: {
                      file: '/proj/soc/rtl/alu.sv',
                      start_line: 3,
                      start_col: 5,
                      end_line: 3,
                      end_col: 12,
                    },
                    hier_path: 'soc_top.u_alu',
                    ast_fingerprint: 'fp-latch',
                  },
                  waived_by: null,
                },
              ],
            };
          }
          if (hierarchyRequests[method]) return hierarchyRequests[method](params);
          if (method === 'vericore/hierarchy/getTree') {
            return {
              modules: [
                { module: 'soc_top', file: '/proj/soc/rtl/alu.sv', children: ['alu'], active_findings: 1 },
              ],
            };
          }
          if (method === 'vericore/analysis/getRootCauseClusters') {
            if (onGetClusters) {
              return onGetClusters(params);
            }
            return { total: 0, clusters: [] };
          }
          if (method === 'vericore/analysis/getConeOfInfluence') {
            if (onGetCone) {
              return onGetCone(params);
            }
            return {
              nodes: [{ id: 'n1', hier_path: 'soc_top.u_alu.q', label: 'q', kind: 'latch' }],
              edges: [],
            };
          }
          if (method === 'vericore/analysis/runFormal') {
            if (onRunFormal) {
              return onRunFormal(params);
            }
            return { job_id: 'formal-1', module_name: params.module, state: 'degraded', report: null };
          }
          return {};
        },
        notify: (method, params) => {
          daemonCalls.push({ op: 'notify', method, params });
        },
        onNotification: (method, fn) => {
          notifHandlers.set(method, fn);
          return () => notifHandlers.delete(method);
        },
        stop: async () => {
          stops.push({ host: session, generation: instance });
          if (session === host && instance === generation) stopped = true;
        },
      };
    }
    async getStatus() {
      return 'running';
    }
    async stop() {
      stops.push({ unscoped: true });
      stopped = true;
    }
  }

  class MockWorkspace extends Service {
    constructor(ctx) {
      super(ctx, 'workspace');
    }
    getActiveSnapshot() {
      return snapshot;
    }
    setActiveSnapshot() {}
    getTargets() {
      return [];
    }
    async openWorkspace() {
      throw new Error('unused');
    }
    async switchTarget() {
      return snapshot;
    }
    async reload() {
      return snapshot;
    }
    async updateVariables() {
      return snapshot;
    }
    async listFiles() {
      return { rootDir: snapshot.rootDir, tree: [], externalFiles: [], filelistCount: 1 };
    }
    registerToolchainStatusProvider(id, fn) {
      toolchainProviders.set(id, fn);
      const off = () => toolchainProviders.delete(id);
      this.ctx.effect(() => off);
      return off;
    }
    async getAllToolchainStatuses() {
      const out = [];
      for (const fn of toolchainProviders.values()) out.push(...(await fn()));
      return out;
    }
  }

  class MockLsp extends Service {
    constructor(ctx) {
      super(ctx, 'lsp');
    }
    registerLanguageServer(reg) {
      lspServers.set(reg.id, reg);
      const off = () => lspServers.delete(reg.id);
      this.ctx.effect(() => off);
      return off;
    }
    getActiveServer(lang) {
      return Array.from(lspServers.values()).find((s) => s.languageIds.includes(lang));
    }
    listServers() {
      return Array.from(lspServers.values());
    }
    async request(lang, m, p) {
      return this.getActiveServer(lang)?.request(m, p);
    }
    notify(lang, m, p) {
      this.getActiveServer(lang)?.notify(m, p);
    }
    onNotification() {
      return () => {};
    }
  }

  class MockHier extends Service {
    constructor(ctx) {
      super(ctx, 'hierarchy');
    }
    registerProvider(p) {
      hierProviders.set(p.id, p);
      const off = () => hierProviders.delete(p.id);
      this.ctx.effect(() => off);
      return off;
    }
    async getTree(f) {
      return hierProviders.values().next().value?.getTree(f) ?? [];
    }
    getActiveInstance() {
      return undefined;
    }
    setActiveInstance() {}
  }

  class MockDiag extends Service {
    constructor(ctx) {
      super(ctx, 'diagnostics');
    }
    registerProvider(p) {
      diagProviders.set(p.id, p);
      const off = () => diagProviders.delete(p.id);
      this.ctx.effect(() => off);
      return off;
    }
    listProviders() {
      return Array.from(diagProviders.values());
    }
    async queryDiagnostics(q) {
      const p = diagProviders.values().next().value;
      return p ? p.getDiagnostics(q) : { total: 0, items: [] };
    }
    async getRootCauseClusters() {
      const p = diagProviders.values().next().value;
      return p?.getRootCauseClusters ? p.getRootCauseClusters() : [];
    }
  }

  class MockWaiver extends Service {
    constructor(ctx) {
      super(ctx, 'waiver');
    }
    registerProvider(p) {
      waiverProviders.set(p.id, p);
      const off = () => waiverProviders.delete(p.id);
      this.ctx.effect(() => off);
      return off;
    }
    getProvider() {
      return waiverProviders.values().next().value;
    }
    listProviders() {
      return Array.from(waiverProviders.values());
    }
  }

  class MockSchematic extends Service {
    constructor(ctx) {
      super(ctx, 'schematic');
    }
    registerDataProvider(p) {
      schemProviders.set(p.id, p);
      const off = () => schemProviders.delete(p.id);
      this.ctx.effect(() => off);
      return off;
    }
    listDataProviders() {
      return Array.from(schemProviders.values());
    }
    async openConeForDiagnostic(id, d) {
      return schemProviders.get(id)?.getConeForDiagnostic?.(d);
    }
    async openModuleBlock(m) {
      return schemProviders.values().next().value?.getModuleBlockGraph?.(m);
    }
    annotateLiveValues() {}
  }

  class MockAi extends Service {
    constructor(ctx) {
      super(ctx, 'ai');
    }
    registerPatchSandboxVerifier(v) {
      aiVerifiers.set(v.id, v);
      const off = () => aiVerifiers.delete(v.id);
      this.ctx.effect(() => off);
      return off;
    }
    async verifyCandidatePatch(lang, uri, proposedText, targetRuleIds) {
      const v = aiVerifiers.values().next().value;
      return v?.verifyPatch({ uri, proposedText, targetRuleIds });
    }
  }

  class MockEditor extends Service {
    constructor(ctx) {
      super(ctx, 'editor');
    }
    getDocumentText(uri) {
      return editorBuffers?.get(uri);
    }
  }

  class MockCommand extends Service {
    constructor(ctx) {
      super(ctx, 'command');
    }
    registerCommand(cmd) {
      commands.set(cmd.id, cmd);
      return () => {
        commands.delete(cmd.id);
      };
    }
    async executeCommand(id, ...args) {
      const cmd = commands.get(id);
      if (!cmd) throw new Error(`Unknown command ${id}`);
      return cmd.handler(...args);
    }
    listCommands() {
      return Array.from(commands.values());
    }
  }

  class MockWaveform extends Service {
    constructor(ctx) {
      super(ctx, 'waveform');
      this.provider = {
        id: 'mock-wcp',
        loadWaveform: async () => {},
        addSignals: async () => {},
        setCursor: async () => {},
        queryValuesAtTime: async () => ({}),
        openCounterexampleOrFailureTrace: async (spec) => {
          waveformTraces.push(spec);
        },
      };
    }
    getProvider() {
      return this.provider;
    }
    async openCounterexampleOrFailureTrace(spec) {
      await this.provider.openCounterexampleOrFailureTrace(spec);
    }
  }

  return {
    root,
    daemonCalls,
    transportCalls,
    waveformTraces,
    lspServers,
    diagProviders,
    waiverProviders,
    hierProviders,
    schemProviders,
    aiVerifiers,
    commands,
    isStopped: () => stopped,
    stops,
    daemonNotify(method, params) { notifHandlers.get(method)?.(params); },
    disconnectHost() {
      hostEvents.get('host/transport.closed')?.({ reason: 'reconnect' });
      host += 1;
      generation = 1;
    },
    connectHost() {
      hostEvents.get('host/transport.connected')?.({});
    },
    replaceDaemon() {
      const dispatch = hostEvents.get('host/daemon.statusChanged');
      const daemon_id = 'vp-plugin-vericore:daemon';
      dispatch?.({ daemon_id, generation, host_session: String(host), status: 'degraded' });
      generation += 1;
      dispatch?.({ daemon_id, generation, host_session: String(host), status: 'running' });
      dispatch?.({ daemon_id, generation: generation - 1, host_session: String(host), status: 'stopped' });
    },
    async init() {
      await root.use(MockTransport);
      await root.use(MockDaemon);
      await root.use(MockWorkspace);
      await root.use(MockLsp);
      await root.use(MockHier);
      await root.use(MockDiag);
      await root.use(MockWaiver);
      await root.use(MockSchematic);
      await root.use(MockAi);
      if (includeCommandAndWaveform) {
        await root.use(MockCommand);
        await root.use(MockWaveform);
      }
      if (editorBuffers) {
        await root.use(MockEditor);
      }
    },
  };
}

test('analysis settings command and provider navigate to the same registered page without launching a daemon', async t => {
  const env = buildMinimalKernel({ toolAvailable: false, includeCommandAndWaveform: true });
  t.after(() => env.root.fiber.dispose());
  await env.init();
  const opened = [];
  let registered;
  class Settings extends Service {
    constructor(ctx) { super(ctx, 'settings'); }
    registerPage(page) { registered = page; }
    open(id) { opened.push(id); }
  }
  await env.root.use(Settings);
  await env.root.use(VeriCorePlugin);
  assert.equal(registered.id, 'vp-plugin-vericore');
  await env.root.command.executeCommand('vericore.settings');
  await env.diagProviders.get(registered.id).openSettings();
  assert.deepEqual(opened, [registered.id, registered.id]);
  assert.equal(env.daemonCalls.length, 0);
});

test('vp-plugin-vericore degrades cleanly with 0 errors when vericore-cli binary is absent', async () => {
  const env = buildMinimalKernel({ toolAvailable: false });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;

  const statuses = await env.root.workspace.getAllToolchainStatuses();
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].tool, 'vericore-cli');
  assert.equal(statuses[0].available, false);
  assert.equal(statuses[0].source, 'missing');

  const diagPage = await env.root.diagnostics.queryDiagnostics({ offset: 0, limit: 10 });
  assert.equal(diagPage.total, 0);
  assert.equal(env.daemonCalls.length, 0);

  await fiber.dispose();
  await env.root.fiber.dispose();
});

test('adapter initializes and configures the replacement daemon before querying analysis', async () => {
  const env = buildMinimalKernel();
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  const loadDiagnostics = () => env.root.diagnostics.queryDiagnostics({ offset: 0, limit: 10 });
  assert.equal((await loadDiagnostics()).total, 1);
  const initial = env.daemonCalls.find((call) => call.method === 'vericore/workspace/configure');
  env.replaceDaemon();
  assert.equal((await loadDiagnostics()).total, 1);
  const requests = env.daemonCalls.filter((call) => call.generation === 2 && call.op === 'request');
  assert.deepEqual(requests.slice(0, 3).map((call) => call.method), [
    'initialize', 'vericore/workspace/configure', 'vericore/workspace/buildIndex',
  ]);
  assert.deepEqual(requests[1].params, initial.params);
  assert.ok(requests.some((call) => call.method === 'vericore/analysis/getDiagnostics'));
  assert.equal(env.daemonCalls.filter((call) => call.op === 'start').length, 2);
  await fiber.dispose();
  assert.ok(env.isStopped());
  await env.root.fiber.dispose();
});

test('adapter reinitializes on a new host even when it reuses an older daemon generation', async () => {
  const env = buildMinimalKernel();
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  const loadDiagnostics = () => env.root.diagnostics.queryDiagnostics({ offset: 0, limit: 10 });
  assert.equal((await loadDiagnostics()).total, 1);
  env.replaceDaemon();
  assert.equal((await loadDiagnostics()).total, 1);
  env.disconnectHost();
  env.connectHost();
  assert.equal((await loadDiagnostics()).total, 1);
  const requests = env.daemonCalls.filter((call) => call.host === 2 && call.op === 'request');
  assert.deepEqual(requests.slice(0, 3).map((call) => call.method), [
    'initialize', 'vericore/workspace/configure', 'vericore/workspace/buildIndex',
  ]);
  assert.ok(requests.every((call) => call.generation === 1));
  await fiber.dispose();
  assert.deepEqual(env.stops, [{ host: 2, generation: 1 }]);
  await env.root.fiber.dispose();
});

test('adapter disposal after disconnect does not stop a daemon in the replacement host', async () => {
  const env = buildMinimalKernel();
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  assert.equal((await env.root.diagnostics.queryDiagnostics({ offset: 0, limit: 10 })).total, 1);
  env.disconnectHost();
  await fiber.dispose();
  assert.deepEqual(env.stops, []);
  await env.root.fiber.dispose();
});

test('verifyPatch restores live unsaved editor buffer (even on error) and detects error-for-error regressions', async () => {
  const uri = 'file:///proj/soc/rtl/alu.sv';
  const liveUnsavedText = 'module alu; // UNSAVED LIVE EDIT\nendmodule\n';
  const candidateText = 'module alu; // CANDIDATE PATCH\nendmodule\n';

  const mkFinding = (ruleId, fp, line, msg) => ({
    finding: {
      rule_id: ruleId,
      rule_name: ruleId,
      tier: 'L1',
      severity: 'Error',
      message: msg,
      span: {
        file: '/proj/soc/rtl/alu.sv',
        start_line: line,
        start_col: 1,
        end_line: line,
        end_col: 10,
      },
      hier_path: 'soc_top.u_alu',
      ast_fingerprint: fp,
    },
    waived_by: null,
  });

  // Scenario 1: Patch fixes VC-ERR-A (1 error) but introduces brand-new VC-ERR-B (still 1 total error)
  // -> must report newErrorCount === 1 and passed === false, AND restore liveUnsavedText (not stale disk).
  let mode = 'swap-error';
  const env = buildMinimalKernel({
    toolAvailable: true,
    editorBuffers: new Map([[uri, liveUnsavedText]]),
    onGetDiagnostics: (callIdx) => {
      if (mode === 'swap-error') {
        if (callIdx === 1) {
          return { total: 1, revision: 10, items: [mkFinding('VC-ERR-A', 'fp-a', 5, 'undriven a')] };
        }
        return { total: 1, revision: 11, items: [mkFinding('VC-ERR-B', 'fp-b', 5, 'width mismatch b')] };
      }
      if (mode === 'line-shift-ok') {
        if (callIdx === 3) {
          return {
            total: 2,
            revision: 12,
            items: [
              mkFinding('VC-ERR-A', 'fp-a', 5, 'undriven a'),
              mkFinding('VC-ERR-C', 'fp-c', 20, 'unrelated pre-existing error'),
            ],
          };
        }
        return {
          total: 1,
          revision: 13,
          items: [mkFinding('VC-ERR-C', 'fp-c', 21, 'unrelated pre-existing error')],
        };
      }
      if (mode === 'throw-after') {
        if (callIdx === 5) {
          return { total: 1, revision: 14, items: [mkFinding('VC-ERR-A', 'fp-a', 5, 'undriven a')] };
        }
        throw new Error('daemon busy during verify');
      }
      return { total: 0, revision: 15, items: [] };
    },
  });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  await new Promise((r) => setImmediate(r));

  env.daemonCalls.length = 0;
  env.transportCalls.length = 0;
  const swapRes = await env.root.ai.verifyCandidatePatch('systemverilog', uri, candidateText, [
    'VC-ERR-A',
  ]);
  assert.deepEqual(swapRes.resolvedRuleIds, ['VC-ERR-A']);
  assert.equal(swapRes.newErrorCount, 1, 'replacing Error A with Error B must count as 1 new error');
  assert.equal(swapRes.passed, false, 'patch introducing a new error must fail verification');
  assert.equal(
    env.transportCalls.some((c) => c.method === 'host/fs.readText'),
    false,
    'open editor buffer must be preferred over stale disk host/fs.readText',
  );
  const didChanges1 = env.daemonCalls.filter(
    (c) => c.op === 'notify' && c.method === 'textDocument/didChange',
  );
  assert.equal(didChanges1.length, 2);
  assert.equal(didChanges1[0].params.contentChanges[0].text, candidateText);
  assert.equal(didChanges1[1].params.contentChanges[0].text, liveUnsavedText);

  // Scenario 2: Fixing target VC-ERR-A while unrelated pre-existing Error C shifts by 1 line passes.
  mode = 'line-shift-ok';
  const shiftRes = await env.root.ai.verifyCandidatePatch('systemverilog', uri, candidateText, [
    'VC-ERR-A',
  ]);
  assert.equal(shiftRes.newErrorCount, 0);
  assert.equal(shiftRes.passed, true);

  // Scenario 3: Post-patch getDiagnostics throws -> restore didChange STILL executes in finally.
  mode = 'throw-after';
  env.daemonCalls.length = 0;
  await assert.rejects(
    () => env.root.ai.verifyCandidatePatch('systemverilog', uri, candidateText, ['VC-ERR-A']),
    /daemon busy during verify/,
  );
  const didChanges3 = env.daemonCalls.filter(
    (c) => c.op === 'notify' && c.method === 'textDocument/didChange',
  );
  assert.equal(didChanges3.length, 2, 'finally block must restore buffer even when post-patch query throws');
  assert.equal(didChanges3[1].params.contentChanges[0].text, liveUnsavedText);

  await fiber.dispose();
  await env.root.fiber.dispose();
});

test('vp-plugin-vericore bridges LSP, diagnostics, waiver, hierarchy, schematic, and cleans up on unmount', async () => {
  const env = buildMinimalKernel({ toolAvailable: true });
  await env.init();

  const revEvents = [];
  env.root.on('analysis/revisionChanged', (ev) => revEvents.push(ev));

  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  await new Promise((r) => setImmediate(r));

  assert.ok(env.daemonCalls.some((c) => c.method === 'initialize'));
  const completion = env.daemonCalls.find(c => c.method === 'initialize').params.capabilities.textDocument.completion;
  assert.equal(completion.contextSupport, true);
  assert.equal(completion.completionItem.snippetSupport, true);
  assert.equal(completion.completionItem.insertReplaceSupport, true);
  assert.ok(completion.completionList.itemDefaults.includes('editRange'));
  assert.ok(env.daemonCalls.some((c) => c.method === 'vericore/workspace/configure'));
  assert.ok(env.daemonCalls.some((c) => c.method === 'vericore/workspace/buildIndex'));

  const diags = await env.root.diagnostics.queryDiagnostics({ offset: 0, limit: 50 });
  assert.equal(diags.total, 1);
  assert.equal(diags.items[0].rule_id, 'VC-LINT-001');
  assert.equal(diags.items[0].span.__coordBrand, 'eda-1based-utf8');
  assert.equal(diags.items[0].span.start_line, 3);

  const tree = await env.root.hierarchy.getTree();
  assert.equal(tree[0].module, 'soc_top');

  const cone = await env.root.schematic.openConeForDiagnostic('vp-plugin-vericore', 'soc_top.u_alu.q');
  assert.equal(cone?.nodes[0].kind, 'latch');

  const prevRevs = revEvents.length;
  const wRes = await env.root.waiver.getProvider().add({
    id: 'W-1',
    rule_id: 'VC-LINT-001',
    hier_path: 'soc_top.u_alu',
    author: 'ic',
    reason: 'intentional latch',
  });
  assert.equal(wRes.ok, true);
  assert.ok(revEvents.length > prevRevs, 'waiver add must broadcast analysis/revisionChanged');

  // Unmount unwinds 100% of providers and stops daemon cleanly.
  await fiber.dispose();
  assert.equal(env.lspServers.size, 0);
  assert.equal(env.diagProviders.size, 0);
  assert.equal(env.waiverProviders.size, 0);
  assert.equal(env.hierProviders.size, 0);
  assert.equal(env.schemProviders.size, 0);
  assert.equal(env.aiVerifiers.size, 0);
  assert.equal(env.isStopped(), true);

  await env.root.fiber.dispose();
});

test('adapter maps CI-VeriCore 0.1.0 RootCauseCluster, ConeGraph, VHDL configure, quick_fix, and Formal VCD accurately', () => {
  // 1. Mixed SV + VHDL-2008 + .vcilm/.lib/.libdb routing.
  const cfg = buildConfigureParams({
    snapshotId: 'snap-vhdl',
    targetName: 'mixed',
    kind: 'lint',
    rootDir: '/proj/soc',
    topModule: 'soc_top',
    paramOverrides: {},
    filelists: [],
    sourceFiles: ['/proj/soc/rtl/top.sv', '/proj/soc/rtl/sub.vhd', '/proj/soc/rtl/pkg.VHDL'],
    externalFiles: [],
    includeDirs: ['/proj/soc/inc'],
    defines: ['SYNTH=1'],
    libDirs: ['/proj/soc/models'],
    librarySourceFiles: ['/proj/soc/models/child.sv', '/proj/soc/rtl/top.sv'],
    libdbPaths: ['/proj/libs/std.libdb', '/proj/libs/ip.vcilm', '/proj/libs/cell.lib'],
    constraintPaths: ['/proj/soc/clk.sgdc'],
    policyPaths: ['/proj/soc/.vericore.toml'],
    waiverPaths: ['/proj/soc/.vcw.toml'],
    variables: {},
    missingVariables: [],
    diagnostics: [],
  });
  assert.deepEqual(cfg.top_modules, ['soc_top']);
  assert.deepEqual(cfg.source_files, ['/proj/soc/rtl/top.sv', '/proj/soc/models/child.sv']);
  assert.deepEqual(cfg.vhdl_files, ['/proj/soc/rtl/sub.vhd', '/proj/soc/rtl/pkg.VHDL']);
  assert.equal(cfg.lib_dirs, undefined);
  assert.deepEqual(cfg.libdb_files, ['/proj/libs/std.libdb']);
  assert.deepEqual(cfg.vcilm_files, ['/proj/libs/ip.vcilm']);
  assert.deepEqual(cfg.lib_files, ['/proj/libs/cell.lib']);

  // 2. RuleFinding.quick_fix -> has_quick_fix & resolveDiagnosticHierPath.
  const mappedDiag = mapEvaluatedFinding(
    {
      finding: {
        rule_id: 'VC-L2-INFER-LATCH',
        rule_name: 'Inferred Latch',
        tier: 'L2',
        severity: 'Warning',
        message: 'Latch inferred on q',
        span: { file: '/proj/soc/rtl/top.sv', start_line: 12, start_col: 3, end_line: 12, end_col: 10 },
        hier_path: 'soc_top.u_alu',
        signal: 'q',
        ast_fingerprint: 'abcdef01',
        quick_fix: { title: 'Add default assignment' },
      },
      waived_by: null,
    },
    0,
    { clusterId: 'rca-0001' },
  );
  assert.equal(mappedDiag.has_quick_fix, true);
  assert.equal(mappedDiag.cluster_id, 'rca-0001');
  assert.equal(resolveDiagnosticHierPath('soc_top.u_alu', 'q'), 'soc_top.u_alu.q');
  assert.equal(resolveDiagnosticHierPath('soc_top.u_alu.q', 'q'), 'soc_top.u_alu.q');
  assert.equal(resolveDiagnosticHierPath('soc_top.u_alu.q[7:0]', 'q'), 'soc_top.u_alu.q');

  // 3. Real CI-VeriCore 0.1.0 RootCauseCluster schema.
  const idxMap = new Map([[0, mappedDiag.id]]);
  const clusters = mapRootCauseClusters(
    [
      {
        cluster_id: 'rca-0001',
        root_finding_index: 0,
        root_rule_id: 'VC-L2-UNDRIVEN-SIGNAL',
        root_hier_path: 'soc_top.u_alu.bus_x',
        root_message: 'Signal bus_x has no driver',
        derived_finding_indices: [1, 2],
        affected_modules: ['soc_top', 'u_alu', 'u_mac'],
      },
    ],
    idxMap,
  );
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].root_diagnostic_id, mappedDiag.id);
  assert.equal(
    clusters[0].summary,
    '[VC-L2-UNDRIVEN-SIGNAL] soc_top.u_alu.bus_x: Signal bus_x has no driver',
  );
  assert.equal(clusters[0].derived_count, 2);
  assert.deepEqual(clusters[0].affected_hier_paths, [
    'soc_top.u_alu.bus_x',
    'soc_top',
    'u_alu',
    'u_mac',
  ]);

  // 4. Real CI-VeriCore 0.1.0 ConeGraph (`anchor` / `loop_member` / `cone`, `signal` / `comb_loop_net`, `<graph>` span).
  const cone = mapConeSubgraph(
    {
      anchor: 'loop_blk.x',
      direction: 'both',
      nodes: [
        {
          id: 'n1',
          kind: 'comb_loop_net',
          label: 'x (loop_blk)',
          hier_path: 'loop_blk.x',
          span: { file: '/proj/soc/rtl/loop_blk.sv', start_line: 2, start_col: 1, end_line: 2, end_col: 20 },
          highlight: 'anchor',
        },
        {
          id: 'n2',
          kind: 'comb_loop_net',
          label: 'y (loop_blk)',
          hier_path: 'loop_blk.y',
          span: { file: '<graph>', start_line: 1, start_col: 1, end_line: 1, end_col: 1 },
          highlight: 'loop_member',
        },
        {
          id: 'n3',
          kind: 'signal',
          label: 'a (loop_blk)',
          hier_path: 'loop_blk.a',
          span: { file: '/proj/soc/rtl/loop_blk.sv', start_line: 1, start_col: 1, end_line: 1, end_col: 10 },
          highlight: 'cone',
        },
      ],
      edges: [
        { from: 'n1', to: 'n2', signal: 'x', width: 1, is_loop_edge: true },
        { from: 'n3', to: 'n1', signal: 'a', width: 1, is_loop_edge: false },
      ],
    },
    3,
    mappedDiag.id,
  );
  assert.equal(cone.nodes[0].highlight, 'root_cause');
  assert.equal(cone.nodes[0].kind, 'comb_op');
  assert.equal(cone.nodes[0].span?.file, '/proj/soc/rtl/loop_blk.sv');
  assert.equal(cone.nodes[1].highlight, 'loop_member');
  assert.equal(cone.nodes[1].span, undefined, 'synthetic <graph> spans must be omitted');
  assert.equal(cone.nodes[2].kind, 'net_tie');
  assert.equal(cone.nodes[2].highlight, 'none');

  // 5. FormalJobSnapshot -> TraceJumpSpec (10ns = 10_000ps per cycle).
  const traces = mapFormalReportToTraceSpecs({
    job_id: 'formal-1',
    module_name: 'div_unit',
    state: 'completed',
    report: {
      module_name: 'div_unit',
      status: 'completed',
      results: [
        {
          property: {
            id: 'prop-div0',
            rule_id: 'VC-L4-DIV-BY-ZERO',
            signal: 'divisor',
            span: {
              file: '/proj/soc/rtl/div_unit.sv',
              start_line: 18,
              start_col: 5,
              end_line: 18,
              end_col: 25,
            },
          },
          verdict: 'falsified',
          counterexample: {
            vcd_path: '/tmp/vericore_formal_artifacts/div_unit_r1_cex.vcd',
            total_cycles: 5,
            trigger_cycle: 3,
            key_signals: [
              { signal: 'divisor', width: 8, value: '00000000' },
              { signal: 'div_unit.valid', width: 1, value: '1' },
            ],
          },
        },
      ],
    },
  });
  assert.equal(traces.length, 1);
  assert.equal(traces[0].source, 'formal');
  assert.equal(traces[0].wavePath, '/tmp/vericore_formal_artifacts/div_unit_r1_cex.vcd');
  assert.equal(traces[0].focusTimePs, 30_000n);
  assert.deepEqual(
    traces[0].keySignals.map((k) => k.hier_path),
    ['div_unit.divisor', 'div_unit.valid'],
  );
  assert.equal(traces[0].originSpan?.file, '/proj/soc/rtl/div_unit.sv');
  assert.equal(traces[0].diagnosticId, 'VC-L4-DIV-BY-ZERO');
});

test('vp-plugin-vericore resolves diagnosticId to real hier_path, correlates RCA clusters, supports VHDL, and runs formal -> waveform', async () => {
  const coneRequests = [];
  const formalRequests = [];
  const env = buildMinimalKernel({
    toolAvailable: true,
    includeCommandAndWaveform: true,
    sourceFiles: ['/proj/soc/rtl/loop_blk.sv', '/proj/soc/rtl/vhdl_buf.vhd'],
    extraExtensions: ['vericore/analysis/getRootCauseClusters', 'vericore/analysis/runFormal'],
    onGetDiagnostics: () => ({
      total: 2,
      revision: 7,
      items: [
        {
          finding: {
            rule_id: 'VC-L3-COMB-LOOP',
            rule_name: 'Combinational Loop',
            tier: 'L3',
            severity: 'Error',
            message: 'Combinational loop detected on loop_blk.x',
            span: {
              file: '/proj/soc/rtl/loop_blk.sv',
              start_line: 2,
              start_col: 3,
              end_line: 2,
              end_col: 18,
            },
            hier_path: 'loop_blk',
            signal: 'x',
            ast_fingerprint: 'fp-loop-x',
          },
          waived_by: null,
        },
        {
          finding: {
            rule_id: 'VC-L2-UNDRIVEN-SIGNAL',
            rule_name: 'Undriven Signal',
            tier: 'L2',
            severity: 'Warning',
            message: 'Signal y has no driver',
            span: {
              file: '/proj/soc/rtl/loop_blk.sv',
              start_line: 3,
              start_col: 3,
              end_line: 3,
              end_col: 10,
            },
            hier_path: 'loop_blk',
            signal: 'y',
            ast_fingerprint: 'fp-undriven-y',
          },
          waived_by: null,
        },
      ],
    }),
    onGetClusters: () => ({
      total: 1,
      clusters: [
        {
          cluster_id: 'rca-0001',
          root_finding_index: 0,
          root_rule_id: 'VC-L3-COMB-LOOP',
          root_hier_path: 'loop_blk.x',
          root_message: 'Combinational loop detected on loop_blk.x',
          derived_finding_indices: [1],
          affected_modules: ['loop_blk'],
        },
      ],
    }),
    onGetCone: (params) => {
      coneRequests.push(params);
      return {
        anchor: params.hier_path,
        direction: params.direction,
        nodes: [
          { id: 'n1', kind: 'comb_loop_net', label: 'x (loop_blk)', hier_path: 'loop_blk.x', highlight: 'anchor' },
          { id: 'n2', kind: 'comb_loop_net', label: 'y (loop_blk)', hier_path: 'loop_blk.y', highlight: 'loop_member' },
        ],
        edges: [{ from: 'n1', to: 'n2', signal: 'x', width: 1, is_loop_edge: true }],
      };
    },
    onRunFormal: (params) => {
      formalRequests.push(params);
      // Simulate real async FormalJobManager lifecycle: submit -> running -> completed.
      if (params.job_id === 'formal-9') {
        if (formalRequests.length === 2) {
          return { job_id: 'formal-9', module_name: 'loop_blk', state: 'running', report: null };
        }
        return {
          job_id: 'formal-9',
          module_name: 'loop_blk',
          state: 'completed',
          report: {
            module_name: 'loop_blk',
            status: 'completed',
            results: [
              {
                property: {
                  id: 'p-oob',
                  rule_id: 'VC-L4-DYNAMIC-OOB',
                  signal: 'idx',
                  span: {
                    file: '/proj/soc/rtl/loop_blk.sv',
                    start_line: 2,
                    start_col: 1,
                    end_line: 2,
                    end_col: 10,
                  },
                },
                verdict: 'falsified',
                counterexample: {
                  vcd_path: '/tmp/formal/loop_blk_cex.vcd',
                  total_cycles: 4,
                  trigger_cycle: 2,
                  key_signals: [{ signal: 'idx', width: 4, value: '1111' }],
                },
              },
            ],
          },
        };
      }
      return {
        job_id: 'formal-9',
        module_name: params.module,
        state: 'queued',
        report: null,
      };
    },
  });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  await new Promise((r) => setImmediate(r));

  // Verify VHDL routing in configure call AND VHDL LSP registration.
  const cfgCall = env.daemonCalls.find((c) => c.method === 'vericore/workspace/configure');
  assert.deepEqual(cfgCall.params.source_files, ['/proj/soc/rtl/loop_blk.sv']);
  assert.deepEqual(cfgCall.params.vhdl_files, ['/proj/soc/rtl/vhdl_buf.vhd']);
  assert.ok(env.root.lsp.getActiveServer('vhdl'), 'vhdl languageId must be registered with LSP router');

  // Verify diagnostics get cluster_id populated & root_diagnostic_id matches diagnostic ID!
  const diags = await env.root.diagnostics.queryDiagnostics({ offset: 0, limit: 50 });
  assert.equal(diags.items[0].cluster_id, 'rca-0001');
  assert.equal(diags.items[1].cluster_id, 'rca-0001');

  const clusters = await env.root.diagnostics.getRootCauseClusters();
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].root_diagnostic_id, diags.items[0].id);
  assert.equal(clusters[0].derived_count, 1);
  assert.ok(clusters[0].summary.includes('VC-L3-COMB-LOOP'));

  // Verify getConeForDiagnostic resolves synthetic diagnostic ID -> real hier_path `loop_blk.x`!
  const cone = await env.root.schematic.openConeForDiagnostic('vp-plugin-vericore', diags.items[0].id);
  assert.equal(coneRequests.length, 1);
  assert.equal(coneRequests[0].hier_path, 'loop_blk.x');
  assert.equal(cone.nodes[0].highlight, 'root_cause');
  assert.equal(cone.nodes[1].highlight, 'loop_member');

  // Verify vericore.runFormal submits async (`wait: false`), polls `{ job_id }` until terminal,
  // and jumps waveform to counterexample VCD without hitting the 30s single-RPC deadline.
  const formalRes = await env.root.command.executeCommand('vericore.runFormal', {
    module: 'loop_blk',
    maxDepth: 12,
    timeoutSec: 120,
    pollIntervalMs: 10,
  });
  assert.equal(formalRequests.length, 3);
  assert.equal(formalRequests[0].module, 'loop_blk');
  assert.equal(formalRequests[0].wait, false);
  assert.equal(formalRequests[0].max_depth, 12);
  assert.equal(formalRequests[0].timeout_sec, 120);
  assert.deepEqual(formalRequests[1], { job_id: 'formal-9' });
  assert.deepEqual(formalRequests[2], { job_id: 'formal-9' });
  assert.equal(formalRes.ok, true);
  assert.equal(formalRes.waveformOpened, true);
  assert.equal(env.waveformTraces.length, 1);
  assert.equal(env.waveformTraces[0].wavePath, '/tmp/formal/loop_blk_cex.vcd');
  assert.equal(env.waveformTraces[0].focusTimePs, 20_000n);

  // Verify `wait: false` returns the queued job immediately without polling.
  formalRequests.length = 0;
  const asyncRes = await env.root.command.executeCommand('vericore.runFormal', {
    module: 'loop_blk',
    wait: false,
  });
  assert.equal(formalRequests.length, 1);
  assert.equal(asyncRes.ok, true);
  assert.equal(asyncRes.state, 'queued');
  assert.equal(asyncRes.jobId, 'formal-9');

  // Unmount cleanly removes command too.
  await fiber.dispose();
  assert.equal(env.commands.has('vericore.runFormal'), false);
  await env.root.fiber.dispose();
});

test('ensureClusterIndex paginates beyond single page and preserves absolute finding indices', async () => {
  const totalFindings = 2_005;
  const allFindings = Array.from({ length: totalFindings }, (_, i) => ({
    finding: {
      rule_id: i === 2_002 ? 'VC-L2-UNDRIVEN-SIGNAL' : 'VC-L3-UNDRIVEN-IN-TERM',
      rule_name: i === 2_002 ? 'Undriven Signal' : 'Undriven Input',
      tier: i === 2_002 ? 'L2' : 'L3',
      severity: 'Warning',
      message: `Finding #${i}`,
      span: {
        file: '/proj/soc/rtl/big_soc.sv',
        start_line: i + 1,
        start_col: 1,
        end_line: i + 1,
        end_col: 12,
      },
      hier_path: `soc_top.u_${i}`,
      signal: `sig_${i}`,
      ast_fingerprint: `fp-${i}`,
    },
    waived_by: null,
  }));

  const diagQueries = [];
  const env = buildMinimalKernel({
    toolAvailable: true,
    extraExtensions: ['vericore/analysis/getRootCauseClusters'],
    onGetDiagnostics: (_callIdx, params) => {
      diagQueries.push(params);
      const offset = params.offset ?? 0;
      const limit = params.limit ?? 500;
      const filtered = allFindings.filter(
        (item) =>
          (!params.rule_id || item.finding.rule_id === params.rule_id) &&
          (!params.hier_prefix || item.finding.hier_path.startsWith(params.hier_prefix)),
      );
      return {
        total: filtered.length,
        revision: 42,
        items: filtered.slice(offset, offset + limit),
      };
    },
    onGetClusters: () => ({
      total: 1,
      clusters: [
        {
          cluster_id: 'rca-tail',
          root_finding_index: 2_002,
          root_rule_id: 'VC-L2-UNDRIVEN-SIGNAL',
          root_hier_path: 'soc_top.u_2002.sig_2002',
          root_message: 'Finding #2002',
          derived_finding_indices: [2_003, 2_004],
          affected_modules: ['soc_top'],
        },
      ],
    }),
  });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  await new Promise((r) => setImmediate(r));

  // Filtered query matching findings on page 2 (> 2000) must still correlate `cluster_id` and `root_diagnostic_id`!
  const filteredPage = await env.root.diagnostics.queryDiagnostics({
    rule_id: 'VC-L2-UNDRIVEN-SIGNAL',
    offset: 0,
    limit: 50,
  });
  assert.equal(filteredPage.total, 1);
  assert.equal(filteredPage.items[0].cluster_id, 'rca-tail');

  const clusters = await env.root.diagnostics.getRootCauseClusters();
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].root_diagnostic_id, filteredPage.items[0].id);
  assert.equal(clusters[0].derived_count, 2);

  // Confirm pagination fetched page 1 (offset 0) AND page 2 (offset 2000).
  assert.ok(diagQueries.some((q) => q.offset === 0 && q.include_waived === true));
  assert.ok(diagQueries.some((q) => q.offset === 2_000 && q.include_waived === true));

  await fiber.dispose();
  await env.root.fiber.dispose();
});

test('syncWorkspaceSnapshot falls back to user-private 0700 cache_dir when workspace root is read-only', async () => {
  assert.equal(isReadOnlyCacheError(new Error('I/O error at /ro/.vericore/cache: Permission denied (os error 13)')), true);
  assert.equal(isReadOnlyCacheError(new Error('Read-only file system (os error 30)')), true);
  assert.equal(isReadOnlyCacheError(new Error('syntax error in top.sv')), false);

  const fallback = computeFallbackCacheDir('/nfs/release/soc_v1', '/tmp/vplatform-1000/vp-plugin-vericore_daemon-1.sock');
  assert.ok(fallback && fallback.startsWith('/tmp/vplatform-1000/vericore-cache/'));

  let buildAttempts = 0;
  const revEvents = [];
  const env = buildMinimalKernel({
    toolAvailable: true,
    onBuildIndex: () => {
      buildAttempts += 1;
      if (buildAttempts === 1) {
        throw new Error('RPC -32000: I/O error at /proj/soc/.vericore/cache/ilm: Permission denied (os error 13)');
      }
      return { ok: true };
    },
  });
  await env.init();
  env.root.on('analysis/revisionChanged', (ev) => revEvents.push(ev));

  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  await new Promise((r) => setTimeout(r, 20));

  const cfgCalls = env.daemonCalls.filter((c) => c.method === 'vericore/workspace/configure');
  assert.equal(cfgCalls.length, 2, 'must reconfigure once with private fallback cache_dir');
  assert.equal(cfgCalls[0].params.cache_dir, '/proj/soc/.vericore/cache');
  assert.ok(
    String(cfgCalls[1].params.cache_dir).startsWith('/tmp/vplatform-1000/vericore-cache/'),
    `expected user-private 0700 fallback cache_dir, got ${cfgCalls[1].params.cache_dir}`,
  );
  assert.equal(buildAttempts, 2);
  assert.ok(revEvents.length >= 1, 'fallback buildIndex must emit analysis/revisionChanged');

  await fiber.dispose();
  await env.root.fiber.dispose();
});

test('canonicalizeSpanFilePath normalizes relative and ../.. daemon spans back to canonical workspace paths', () => {
  const pathCtx = {
    rootDir: '/tmp/rtl-proj',
    sourceFiles: ['/tmp/rtl-proj/rtl/top_mixed.sv', '/tmp/rtl-proj/rtl/loop_blk.sv', '/shared/ip/axi.sv'],
  };
  assert.equal(canonicalizeSpanFilePath('rtl/top_mixed.sv', pathCtx), '/tmp/rtl-proj/rtl/top_mixed.sv');
  assert.equal(
    canonicalizeSpanFilePath('../../../../../tmp/rtl-proj/rtl/loop_blk.sv', pathCtx),
    '/tmp/rtl-proj/rtl/loop_blk.sv',
  );
  assert.equal(
    canonicalizeSpanFilePath('../../../../shared/ip/axi.sv', pathCtx),
    '/shared/ip/axi.sv',
  );
  assert.equal(
    canonicalizeSpanFilePath('inc/defs.svh', pathCtx),
    '/tmp/rtl-proj/inc/defs.svh',
  );
  assert.equal(
    canonicalizeSpanFilePath('file:///tmp/rtl-proj/rtl/../rtl/top_mixed.sv', pathCtx),
    '/tmp/rtl-proj/rtl/top_mixed.sv',
  );
});

test('Top scopes the full DAG and signal traces follow elaborated instances and directed edges', async () => {
  const span = { file: 'rtl/alu.sv', start_line: 5, start_col: 13, end_line: 5, end_col: 18 };
  const modules = [
    { module: 'soc_top', file: 'rtl/top.sv', children: ['sub'] },
    { module: 'sub', file: 'rtl/top.sv', children: ['alu'] },
    { module: 'alu', file: 'rtl/alu.sv', children: [] },
    { module: 'unrelated', children: ['alu'] },
  ];
  const env = buildMinimalKernel({
    extraExtensions: ['vericore/hierarchy/resolveSymbol'],
    hierarchyRequests: {
      'vericore/hierarchy/getTree': ({ module }) => ({
        modules: module ? modules.filter(node => node.module === module) : modules,
      }),
      'textDocument/documentSymbol': () => [
        { kind: 2, name: 'soc_top' },
        { kind: 19, name: 'u_slice', detail: 'sub (0-bit)' },
        { kind: 2, name: 'sub' },
        { kind: 19, name: 'u0', detail: 'alu (0-bit)' },
        { kind: 19, name: 'u1', detail: 'alu (0-bit)' },
      ],
      'vericore/hierarchy/resolveSymbol': ({ hier_path }) => {
        const path = hier_path.slice(0, -2);
        const edge = {
          from_hier: path, from_net: 'a', from_msb: 3, from_lsb: 0,
          to_hier: path, to_net: 'y', to_msb: 0, to_lsb: 0, kind: 'CombAssign', span,
        };
        return {
          span, drivers: [edge],
          loads: [{ ...edge, kind: 'PortBindOut', from_net: 'y', from_msb: 0,
            to_hier: 'soc_top.u_slice', to_net: 'out' }],
        };
      },
    },
  });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  try {
    const tree = await env.root.hierarchy.getTree('soc_top');
    assert.deepEqual(tree.map(node => node.module), ['soc_top', 'sub', 'alu']);
    assert.equal(tree[0].file, '/proj/soc/rtl/top.sv');
    assert.deepEqual(await env.root.hierarchy.getTree('missing'), []);
    assert.equal((await env.root.hierarchy.getTree()).length, 4);
    const provider = env.hierProviders.values().next().value;
    const query = { moduleName: 'alu', signal: 'y', direction: 'drivers' };
    const drivers = await provider.traceSignal(query);
    assert.deepEqual(drivers.instancePaths, ['soc_top.u_slice.u0', 'soc_top.u_slice.u1']);
    assert.equal(drivers.edges[1].span.__coordBrand, 'eda-1based-utf8');
    assert.equal(drivers.edges[1].span.file, '/proj/soc/rtl/alu.sv');
    assert.equal(drivers.edges[1].from, 'soc_top.u_slice.u1.a[3:0]');
    assert.equal(drivers.edges[1].to, 'soc_top.u_slice.u1.y');
    const loads = await provider.traceSignal({ ...query, instancePath: 'soc_top.u_slice.u0', direction: 'loads' });
    assert.equal(loads.edges.length, 1);
    assert.equal(loads.edges[0].to, 'soc_top.u_slice.out');
    assert.equal(loads.edges[0].kind, 'PortBindOut');
    assert.equal(env.daemonCalls.filter(c => c.method === 'textDocument/documentSymbol').length, 1);
    assert.deepEqual(buildConfigureParams({ ...env.root.workspace.getActiveSnapshot(), topModule: '' }).top_modules, []);
  } finally {
    await fiber.dispose();
    await env.root.fiber.dispose();
  }
});

test('runAnalysis rebuilds the current snapshot, rejects stale targets and recovers after failure', async () => {
  let builds = 0;
  const env = buildMinimalKernel({
    onBuildIndex() {
      if (++builds === 2) throw new Error('index failed');
      return { ok: true };
    },
  });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  await new Promise(resolve => setImmediate(resolve));
  const [provider] = env.root.diagnostics.listProviders();
  const snapshot = env.root.workspace.getActiveSnapshot();
  const revisions = [];
  env.root.on('analysis/revisionChanged', ev => revisions.push(ev));
  await assert.rejects(provider.runAnalysis({ ...snapshot, snapshotId: 'old' }), /target/);
  await assert.rejects(provider.runAnalysis(snapshot), /index failed/);
  assert.equal(revisions.length, 0);
  await provider.runAnalysis(snapshot);
  assert.equal(builds, 3);
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].snapshotId, snapshot.snapshotId);
  assert.equal(revisions[0].providerId, provider.id);
  await fiber.dispose();
  await env.root.fiber.dispose();
});

const analysisStatus = 'vericore/workspace/analysisStatus';
const analysisFinished = 'vericore/workspace/analysisFinished';
const getPolicy = 'vericore/workspace/getPolicy';
const reloadPolicy = 'vericore/workspace/reloadConstraints';
const runLint = 'vericore/analysis/runLint';
const build = 'vericore/workspace/buildIndex';

test('background jobs publish only matching final results and defer diagnostics while indexing', async () => {
  const indexing = Promise.withResolvers();
  const accepted = { state: 'running', method: build, phase: 'index', job_id: 42, elapsed_ms: 45000 };
  const env = buildMinimalKernel({
    extraExtensions: [analysisStatus, runLint],
    extensionRequests: {
      [build](params, options) {
        assert.deepEqual(params, { wait_ms: 0 });
        assert.equal(options.timeoutMs, 0);
        indexing.resolve();
        return accepted;
      },
      [analysisStatus]() { throw new Error('notification should have completed the job'); },
    },
  });
  await env.init();
  const events = [];
  env.root.on('analysis/revisionChanged', event => events.push(event));
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  try {
    const [provider] = env.root.diagnostics.listProviders();
    const pending = provider.getDiagnostics({ offset: 0, limit: 10 });
    await indexing.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.match(provider.getProgress().message, /#42.*45 s/);
    env.daemonNotify(analysisFinished, { ...accepted, job_id: 41, state: 'completed', result: {} });
    assert.equal(events.length, 0);
    assert.equal(env.daemonCalls.some(c => c.method?.endsWith('getDiagnostics')), false);
    env.daemonNotify(analysisFinished, { ...accepted, state: 'completed', result: { active_findings: 7, waived_findings: 2 } });
    assert.equal((await pending).total, 1);
    assert.equal(provider.getProgress(), undefined);
    assert.equal(events.length, 1);
    assert.equal(events[0].activeFindings, 7);
    assert.equal(events[0].waivedFindings, 2);
  } finally { await fiber.dispose(); await env.root.fiber.dispose(); }
});

test('explicit lint and policy reload use the project wait budget, poll, and recover from failed or replaced jobs', async () => {
  let status;
  const env = buildMinimalKernel({
    extraExtensions: [analysisStatus, runLint, getPolicy, reloadPolicy],
    includeCommandAndWaveform: true,
    extensionRequests: {
      [getPolicy]: () => ({ policy: { profile: 'LINT_RTL', analysis: { rpc_wait_ms: 55 } }, rules: [] }),
      [runLint](params) {
        assert.equal(params.wait_ms, 55);
        return { state: 'running', job_id: 100, method: runLint, phase: 'design' };
      },
      [analysisStatus]: () => status,
      [reloadPolicy](params) {
        assert.equal(params.policy_path, null);
        assert.equal(params.wait_ms, 55);
        return { active_findings: 1, waived_findings: 0 };
      },
    },
  });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin, { pollIntervalMs: 10 });
  await fiber;
  try {
    const [provider] = env.root.diagnostics.listProviders();
    const snapshot = env.root.workspace.getActiveSnapshot();
    await provider.getDiagnostics({ offset: 0, limit: 1 });
    const events = [];
    env.root.on('analysis/revisionChanged', event => events.push(event));
    status = { state: 'failed', job_id: 100, method: runLint, error: { message: 'policy rejected' } };
    await assert.rejects(provider.runAnalysis(snapshot), /policy rejected/);
    status = { state: 'completed', job_id: 101, method: runLint, result: {} };
    await assert.rejects(provider.runAnalysis(snapshot), /replaced/);
    assert.equal(events.length, 0);
    status = { ...status, job_id: 100, result: { active_findings: 9, waived_findings: 4 } };
    await provider.runAnalysis(snapshot);
    assert.equal(events[0].activeFindings, 9);
    await env.root.command.executeCommand('vericore.reloadPolicy');
    assert.equal(events[1].activeFindings, 1);
    assert.equal(provider.getProgress(), undefined);
  } finally { await fiber.dispose(); await env.root.fiber.dispose(); }
});

test('legacy engines use synchronous results without a fixed request deadline', async () => {
  const env = buildMinimalKernel({ extensionRequests: {
    [build](params, options) {
      assert.deepEqual(params, {});
      assert.equal(options.timeoutMs, 0);
      return { active_findings: 1, waived_findings: 0 };
    },
  } });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  try {
    const [provider] = env.root.diagnostics.listProviders();
    await provider.runAnalysis(env.root.workspace.getActiveSnapshot());
    assert.equal(env.daemonCalls.some(c => c.method === analysisStatus), false);
  } finally { await fiber.dispose(); await env.root.fiber.dispose(); }
});

test('functional profile uses the target module and reports solver verdicts separately from job success', async () => {
  const env = buildMinimalKernel({
    extraExtensions: [getPolicy, runLint, 'vericore/analysis/runFormal'],
    includeCommandAndWaveform: true,
    extensionRequests: {
      [getPolicy]: () => ({ policy: { profile: 'LINT_FUNCTIONAL_RTL' }, rules: [] }),
    },
    onRunFormal(params) {
      assert.equal(params.module, 'soc_top');
      assert.equal(params.timeout_sec, 300);
      assert.equal(params.wait, false);
      return { job_id: 'formal-1', module_name: params.module, state: 'completed',
        report: { module_name: params.module, status: 'completed', results: [{ verdict: 'falsified' }] } };
    },
  });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  try {
    const [provider] = env.root.diagnostics.listProviders();
    await provider.runAnalysis(env.root.workspace.getActiveSnapshot());
    assert.match(provider.getProgress().message, /soc_top.*1 falsified/);
    assert.equal(provider.getProgress().running, false);
    assert.equal(env.daemonCalls.some(c => c.method === runLint), false);
  } finally { await fiber.dispose(); await env.root.fiber.dispose(); }
});

test('failed startup does not repeat a long build until an explicit retry', async () => {
  let builds = 0;
  const env = buildMinimalKernel({
    onBuildIndex() {
      if (++builds === 1) throw new Error('invalid project');
      return { active_findings: 0, waived_findings: 0 };
    },
  });
  await env.init();
  const fiber = env.root.use(VeriCorePlugin);
  await fiber;
  try {
    const [provider] = env.root.diagnostics.listProviders();
    await assert.rejects(provider.getDiagnostics({}), /invalid project/);
    assert.equal(builds, 1);
    await provider.runAnalysis(env.root.workspace.getActiveSnapshot());
    assert.equal(builds, 2);
    assert.equal(provider.getProgress(), undefined);
  } finally { await fiber.dispose(); await env.root.fiber.dispose(); }
});

test('signal navigation follows only verified wires and tree mode preserves hierarchy, logic and feedback', async t => {
  const file = '/proj/soc/rtl/alu.sv';
  const lines = ['assign t = x;', 'child u(.a(t), .b(~en), .y(q));', 'assign w = a;', 'assign y = w & b;',
    'assign z = q;', 'assign p = ~x;', 's <= x;', 'assign j = k;', 'assign k = j;', 'if (enable) c = x;'];
  const buffers = new Map([[file, lines.join('\n')]]);
  const edges = [];
  function connect(src, dst, line, expr, kind = 'CombAssign', label = 'top.assign@1') {
    const start_col = lines[line - 1].indexOf(expr) + 1;
    assert.ok(start_col > 0);
    const span = { file, start_line: line, start_col, end_line: line, end_col: start_col + expr.length };
    const [from_net, from_hier] = src.split('.').reverse();
    const [to_net, to_hier] = dst.split('.').reverse();
    edges.push({
      from_hier: from_hier ? 'top.' + from_hier : 'top', from_net, from_msb: 0, from_lsb: 0,
      to_hier: to_hier ? 'top.' + to_hier : 'top', to_net, to_msb: 0, to_lsb: 0,
      kind, label, span,
    });
  }
  connect('x', 't', 1, 't = x');
  connect('t', 'u.a', 2, 't', 'PortBindIn');
  connect('en', 'u.b', 2, '~en', 'PortBindIn');
  connect('u.y', 'q', 2, 'q', 'PortBindOut');
  connect('u.a', 'u.w', 3, 'w = a');
  connect('u.w', 'u.y', 4, 'y = w & b');
  connect('u.b', 'u.y', 4, 'y = w & b');
  connect('q', 'z', 5, 'z = q');
  const visited = [];
  const env = buildMinimalKernel({
    editorBuffers: buffers,
    extraExtensions: ['vericore/hierarchy/resolveSymbol'],
    hierarchyRequests: {
      'vericore/hierarchy/resolveSymbol': ({ hier_path }) => {
        visited.push(hier_path);
        return {
          drivers: edges.filter(e => e.to_hier + '.' + e.to_net === hier_path),
          loads: edges.filter(e => e.from_hier + '.' + e.from_net === hier_path),
        };
      },
    },
  });
  t.after(() => env.root.fiber.dispose());
  await env.init();
  await env.root.use(VeriCorePlugin);
  const provider = env.hierProviders.values().next().value;
  const trace = (signal, direction, mode = 'navigate') =>
    provider.traceSignal({ moduleName: 'top', instancePath: 'top', signal, direction, mode });
  const drivers = await trace('z', 'drivers');
  assert.deepEqual(visited, ['top.z', 'top.q', 'top.u.y']);
  assert.deepEqual(drivers.edges.map(e => e.span.start_line), [4, 4]);
  const loads = await trace('x', 'loads');
  assert.deepEqual(loads.edges.map(e => e.span.start_line), [4]);
  assert.equal((await trace('en', 'loads')).edges[0].span.start_line, 2, 'inverted input is logic');
  assert.equal((await trace('t', 'drivers')).edges[0].span.start_line, 1, 'port boundary retains a location');
  const { graph } = await trace('z', 'drivers', 'tree');
  assert.equal(graph.nodes.length, 9);
  assert.equal(graph.edges.length, 8);
  assert.equal(graph.nodes.find(n => n.id === 'top.z').highlight, 'root_cause');
  assert.equal(graph.nodes.find(n => n.id === 'top.u.y').detail, 'y = w & b');
  assert.equal(graph.nodes.find(n => n.id === 'top.u.a').kind, 'port_feedthrough');
  assert.equal(graph.nodes.find(n => n.id === 'top.u.b').kind, 'comb_op');
  assert.equal((await trace('x', 'loads', 'tree')).graph.edges.length, 6);
  connect('x', 'p', 6, 'p = ~x');
  connect('x', 's', 7, 's <= x', 'SeqAssign');
  connect('x', 'c', 10, 'c = x', 'CombAssign', 'top.always_comb@1');
  assert.deepEqual((await trace('x', 'loads')).edges.map(e => e.span.start_line).sort((a, b) => a - b), [4, 6, 7, 10]);
  connect('j', 'k', 9, 'k = j');
  connect('k', 'j', 8, 'j = k');
  visited.length = 0;
  assert.equal((await trace('j', 'drivers')).truncated, true);
  assert.deepEqual(visited, ['top.j', 'top.k']);
  const cycle = await trace('j', 'loads', 'tree');
  assert.equal(cycle.graph.nodes.length, 2);
  assert.equal(cycle.graph.edges.length, 2);
  assert.equal(cycle.truncated, false);
  lines.push('wire alias = p;', 'assign out = (alias);');
  buffers.set(file, lines.join('\n'));
  connect('p', 'alias', 11, 'p');
  connect('alias', 'out', 12, 'out = (alias)');
  assert.deepEqual((await trace('out', 'drivers')).edges.map(e => e.span.start_line), [6]);
  for (let i = 0; i < 160; i++) connect('x', 'sink' + i, 7, 's <= x', 'SeqAssign');
  const large = await trace('x', 'loads', 'tree');
  assert.equal(large.truncated, true);
  assert.match(large.graph.title, /partial/);
  assert.equal(large.graph.nodes.length, 150);
  const ids = new Set(large.graph.nodes.map(node => node.id));
  assert.ok(large.graph.edges.every(edge => ids.has(edge.from) && ids.has(edge.to)));
});

test('module schematics stop at instance pins and resolve leaf logic in the requested replica', async t => {
  const file = '/proj/soc/rtl/alu.sv';
  const text = 'always_ff @(posedge clk) q <= d;';
  const span = { file, start_line: 1, end_line: 1, start_col: 26, end_col: 32 };
  const edge = (from_hier, from_net, to_hier, to_net, kind) => ({
    from_hier, from_net, to_hier, to_net, kind, from_msb: 7, from_lsb: 0, to_msb: 7, to_lsb: 0,
  });
  const deps = ['a', 'b'].flatMap(name => {
    const path = 'soc_top.' + name;
    return [
      edge('soc_top', 'x', path, 'd', 'PortBindIn'),
      edge(path, 'q', 'soc_top', 'out_' + name, 'PortBindOut'),
      { ...edge(path, 'd', path, 'q', 'SeqAssign'), span },
    ];
  });
  const port = (name, direction, width = 8) => ({ name, direction, width });
  const env = buildMinimalKernel({
    editorBuffers: new Map([[file, text]]),
    extraExtensions: ['vericore/hierarchy/getIlmSummary', 'vericore/hierarchy/resolveSymbol'],
    hierarchyRequests: {
      'vericore/hierarchy/getTree': () => ({ modules: [
        { module: 'soc_top', file, children: ['reg8'] }, { module: 'reg8', file },
      ] }),
      'textDocument/documentSymbol': () => [
        { kind: 2, name: 'soc_top' }, { kind: 19, name: 'a', detail: 'reg8 (0-bit)' },
        { kind: 19, name: 'b', detail: 'reg8 (0-bit)' }, { kind: 2, name: 'reg8' },
      ],
      'vericore/hierarchy/getIlmSummary': ({ module }) => module === 'soc_top'
        ? { ports: [port('x', 'Input'), port('out_a', 'Output'), port('out_b', 'Output')] }
        : { ports: [port('clk', 'Input', 1), port('d', 'Input'), port('q', 'Output')],
            clock_reset_roles: [{ port_name: 'clk', role: 'Clock' }] },
      'vericore/hierarchy/resolveSymbol': ({ hier_path }) => ({
        drivers: deps.filter(e => e.to_hier + '.' + e.to_net === hier_path),
        loads: deps.filter(e => e.from_hier + '.' + e.from_net === hier_path),
      }),
    },
  });
  t.after(() => env.root.fiber.dispose());
  await env.init();
  await env.root.use(VeriCorePlugin);
  const provider = env.root.schematic.listDataProviders()[0];
  const top = await provider.getModuleBlockGraph('soc_top');
  assert.equal(top.nodes.filter(n => n.moduleName === 'reg8').length, 2);
  assert.equal(top.edges.length, 4);
  assert.ok(top.edges.some(e => e.from === 'soc_top.x' && e.to === 'soc_top.b:d' && e.width === 8));
  assert.ok(top.edges.some(e => e.from === 'soc_top.a:q' && e.to === 'soc_top.out_a'));
  assert.equal((await provider.getModuleBlockGraph('reg8')).instancePath, 'soc_top.a');
  const leaf = await provider.getModuleBlockGraph('reg8', 'soc_top.b');
  assert.equal(leaf.nodes.length, 4);
  assert.ok(leaf.nodes.every(n => n.hier_path.startsWith('soc_top.b.')));
  const flop = leaf.nodes.find(n => n.kind === 'seq_flop');
  assert.equal(flop.detail, 'DFF · q <= d');
  assert.equal(flop.span.file, file);
  assert.ok(leaf.edges.some(e => e.from === 'soc_top.b.clk' && e.to === flop.id));
  assert.ok(leaf.edges.some(e => e.from === flop.id && e.to === 'soc_top.b.q'));
  assert.ok(!env.daemonCalls.some(c => c.method === 'vericore/analysis/getConeOfInfluence'));
});

test('module interface summaries provide bounded feedthroughs without symbol resolution', async t => {
  const env = buildMinimalKernel({
    extraExtensions: ['vericore/hierarchy/getIlmSummary'],
    hierarchyRequests: {
      'vericore/hierarchy/getIlmSummary': () => ({
        ports: Array.from({ length: 160 }, (_, i) => ({
          name: 'p' + i, direction: i ? 'Output' : 'Input', width: 4,
        })),
        feedthroughs: [{ in_port: 'p0', out_port: 'p1', in_msb: 3, in_lsb: 0 }],
      }),
    },
  });
  t.after(() => env.root.fiber.dispose());
  await env.init();
  await env.root.use(VeriCorePlugin);
  const graph = await env.root.schematic.openModuleBlock('soc_top');
  // Grouping replaces the previous partial prefix of 150 ports. Account for
  // all 160 ports inside the same budget and retain the original feedthrough.
  assert.match(graph.title, /Grouped.*Interface/);
  assert.ok(graph.nodes.length < 150);
  assert.equal(graph.nodes.reduce((n, node) => n + (node.groupSize ?? 1), 0), 160);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].width, 4);
  assert.ok(graph.nodes.some(n => n.id === graph.edges[0].to && n.groupSize));
  const end = await env.root.schematic.listDataProviders()[0].getModuleBlockGraph('soc_top', 'soc_top',
    { expanded: [], focus: 'p159' });
  assert.equal(end.moduleView.focus, 'soc_top.p159');
  assert.ok(end.nodes.some(n => n.id === 'soc_top.p159' && n.detail === 'OUT'));
});

test('large module views expose late logic and instance pins within a bounded query budget', async t => {
  const file = '/proj/soc/rtl/alu.sv';
  const nets = Array.from({ length: 1024 }, (_, i) => 'sum_' + i);
  const source = ['module soc_top;', ...nets.map(n => 'assign ' + n + ' = x + 1;'), 'endmodule'];
  const link = (from_net, to_net) => ({
    from_hier: 'soc_top', from_net, from_msb: 7, from_lsb: 0, to_hier: 'soc_top', to_net,
    to_msb: 7, to_lsb: 0, kind: 'CombAssign', label: 'soc_top.assign@1',
  });
  const requests = [];
  const env = buildMinimalKernel({
    editorBuffers: new Map([[file, source.join('\n')]]),
    extraExtensions: ['vericore/hierarchy/getIlmSummary', 'vericore/hierarchy/resolveSymbol'],
    hierarchyRequests: {
      'textDocument/documentSymbol': () => [
        { kind: 2, name: 'soc_top', selectionRange: { start: { line: 0, character: 7 } } },
        ...nets.map(name => ({ name, kind: 13, detail: 'wire (8-bit)' })),
        ...nets.slice(0, 200).map((_, i) => ({ kind: 19, name: 'u' + i, detail: 'alu (0-bit)' })),
      ],
      'vericore/hierarchy/getIlmSummary': ({ module }) => ({
        ports: [{ name: module === 'alu' ? 'a' : 'x', direction: 'Input', width: 8 }],
      }),
      'vericore/hierarchy/resolveSymbol': ({ hier_path }) => {
        requests.push(hier_path);
        if (hier_path === 'soc_top.x') return { loads: nets.map(n => link('x', n)) };
        if (hier_path === 'soc_top.u193.a') return {
          drivers: [{ ...link('sum_37', 'a'), kind: 'PortBindIn', to_hier: 'soc_top.u193' }],
        };
        const name = hier_path.split('.')[1];
        return { drivers: name.startsWith('sum_') ? [link('x', name)] : [] };
      },
    },
  });
  t.after(() => env.root.fiber.dispose());
  await env.init();
  await env.root.use(VeriCorePlugin);
  const provider = env.root.schematic.listDataProviders()[0];
  const open = async (expanded, focus) => {
    requests.length = 0;
    const graph = await provider.getModuleBlockGraph('soc_top', 'soc_top', { expanded, focus });
    assert.ok(requests.length <= 150);
    assert.ok(graph.nodes.length <= 150 && graph.edges.length <= 1000);
    assert.equal(graph.nodes.reduce((total, n) => total + (n.groupSize ?? 1), 0), 1225);
    return graph;
  };
  const overview = await open([]);
  const group = overview.nodes.find(n => n.label.includes('Arithmetic'));
  assert.ok(group.groupSize > 100);
  assert.ok(overview.edges.some(e => e.from === 'soc_top.x' && e.to === group.id && e.bundleSize === group.groupSize));
  assert.match(overview.title, /Sampled links/);
  const expanded = await open([group.id]);
  assert.ok(expanded.nodes.some(n => n.parentGroup === group.id));
  assert.ok(!expanded.nodes.some(n => n.id === group.id));
  const found = await open([group.id], 'sum_1019');
  assert.ok(requests.includes('soc_top.sum_1019'));
  assert.equal(found.nodes.find(n => n.id === found.moduleView.focus).kind, 'comb_op');
  assert.ok(found.edges.some(e => e.from === 'soc_top.x' && e.to === 'soc_top.sum_1019'));
  const child = await open([], 'soc_top.u193');
  assert.ok(child.nodes.some(n => n.id === 'soc_top.u193' && n.ports.some(p => p.id === 'a')));
  assert.ok(child.edges.some(e => e.to === 'soc_top.u193:a' && child.nodes.some(n => n.id === e.from && n.groupSize)));
  await assert.rejects(open([], 'absent'), /No signal or instance/);
  assert.deepEqual((await open([])).nodes, overview.nodes);
});
