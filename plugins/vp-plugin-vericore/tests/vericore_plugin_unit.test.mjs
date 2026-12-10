import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import VeriCorePlugin from '../web/index.mjs';

function buildMinimalKernel({
  toolAvailable = true,
  editorBuffers = undefined,
  onGetDiagnostics = undefined,
} = {}) {
  const root = new Context();
  const daemonCalls = [];
  const transportCalls = [];
  const notifHandlers = new Map();
  let stopped = false;
  let diagCallCount = 0;

  const lspServers = new Map();
  const diagProviders = new Map();
  const waiverProviders = new Map();
  const hierProviders = new Map();
  const schemProviders = new Map();
  const aiVerifiers = new Map();
  const toolchainProviders = new Map();

  const snapshot = {
    snapshotId: 'snap-100',
    targetName: 'lint',
    kind: 'lint',
    rootDir: '/proj/soc',
    topModule: 'soc_top',
    paramOverrides: {},
    filelists: ['/proj/soc/rtl.f'],
    sourceFiles: ['/proj/soc/rtl/alu.sv'],
    externalFiles: [],
    includeDirs: ['/proj/soc/inc'],
    defines: ['SYNTH=1'],
    libdbPaths: [],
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
    onNotification() {
      return () => {};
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
      daemonCalls.push({ op: 'start', spec });
      return {
        daemonId: spec.daemonId,
        pid: 9001,
        request: async (method, params) => {
          daemonCalls.push({ op: 'request', method, params });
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
                  ],
                },
              },
            };
          }
          if (method === 'vericore/workspace/configure' || method === 'vericore/workspace/buildIndex') {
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
          if (method === 'vericore/hierarchy/getTree') {
            return {
              modules: [
                { module: 'soc_top', file: '/proj/soc/rtl/alu.sv', children: ['alu'], active_findings: 1 },
              ],
            };
          }
          if (method === 'vericore/analysis/getConeOfInfluence') {
            return {
              nodes: [{ id: 'n1', hier_path: 'soc_top.u_alu.q', label: 'q', kind: 'latch' }],
              edges: [],
            };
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
          stopped = true;
        },
      };
    }
    async getStatus() {
      return 'running';
    }
    async stop() {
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
      return [];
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

  return {
    root,
    daemonCalls,
    transportCalls,
    lspServers,
    diagProviders,
    waiverProviders,
    hierProviders,
    schemProviders,
    aiVerifiers,
    isStopped: () => stopped,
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
      if (editorBuffers) {
        await root.use(MockEditor);
      }
    },
  };
}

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
