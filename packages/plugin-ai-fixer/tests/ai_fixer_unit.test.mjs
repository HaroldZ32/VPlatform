import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import { createSourceSpan1Based } from '@vplatform/contracts';
import AiFixerPlugin, {
  buildUnifiedDiffPreview,
  deterministicRtlPatchGenerator,
} from '../dist/index.js';

const LATCH_RTL = [
  'module alu_ctrl(',
  '  input  logic en,',
  '  input  logic [7:0] a,',
  '  output logic [7:0] y',
  ');',
  '  always_comb begin',
  '    if (en) begin',
  '      y = a;',
  '    end',
  '  end',
  'endmodule',
  '',
].join('\n');

const BLOCKING_FF_RTL = [
  'module reg_stage(',
  '  input  logic clk,',
  '  input  logic d,',
  '  output logic q',
  ');',
  '  always_ff @(posedge clk) begin',
  '    q = d;',
  '  end',
  'endmodule',
  '',
].join('\n');

const INCOMPLETE_CASE_RTL = [
  'module mux2(',
  '  input  logic [1:0] sel,',
  '  output logic y',
  ');',
  '  always_comb begin',
  '    case (sel)',
  '      2\'b00: y = 1\'b0;',
  '      2\'b01: y = 1\'b1;',
  '    endcase',
  '  end',
  'endmodule',
  '',
].join('\n');

test('deterministicRtlPatchGenerator produces clean structural patches for latch, blocking-in-ff, and incomplete case', async () => {
  const latchFinding = {
    id: 'd-latch-1',
    providerId: 'synth-lint',
    rule_id: 'RTL-LATCH-01',
    rule_name: 'Inferred Latch',
    tier: 'L2',
    severity: 'Error',
    message: "Signal 'y' infers a latch in always_comb",
    span: createSourceSpan1Based({
      file: '/proj/rtl/alu_ctrl.sv',
      start_line: 8,
      start_col: 7,
      end_line: 8,
      end_col: 13,
    }),
    hier_path: 'soc_top.u_alu_ctrl',
    signal: 'y',
    ast_fingerprint: 'fp-latch-y',
    ref_tags: [],
    has_quick_fix: true,
  };

  const latchPatches = await deterministicRtlPatchGenerator.generate({
    finding: latchFinding,
    uri: 'file:///proj/rtl/alu_ctrl.sv',
    filePath: '/proj/rtl/alu_ctrl.sv',
    languageId: 'systemverilog',
    originalText: LATCH_RTL,
    snippet: LATCH_RTL,
  });
  assert.equal(latchPatches.length, 1);
  assert.ok(latchPatches[0].proposedText.includes("y = '0;"));
  assert.ok(latchPatches[0].diffPreview.includes("+    y = '0;"));

  const blockingPatches = await deterministicRtlPatchGenerator.generate({
    finding: {
      ...latchFinding,
      id: 'd-blk-1',
      rule_id: 'RTL-BLOCKING-FF',
      message: 'Blocking assignment in always_ff',
      signal: 'q',
      span: createSourceSpan1Based({
        file: '/proj/rtl/reg_stage.sv',
        start_line: 7,
        start_col: 5,
        end_line: 7,
        end_col: 11,
      }),
    },
    uri: 'file:///proj/rtl/reg_stage.sv',
    filePath: '/proj/rtl/reg_stage.sv',
    languageId: 'systemverilog',
    originalText: BLOCKING_FF_RTL,
    snippet: BLOCKING_FF_RTL,
  });
  assert.equal(blockingPatches.length, 1);
  assert.ok(blockingPatches[0].proposedText.includes('q <= d;'));

  const casePatches = await deterministicRtlPatchGenerator.generate({
    finding: {
      ...latchFinding,
      id: 'd-case-1',
      rule_id: 'RTL-FULL-CASE',
      message: 'Incomplete case statement without default branch',
      signal: 'y',
      span: createSourceSpan1Based({
        file: '/proj/rtl/mux2.sv',
        start_line: 6,
        start_col: 5,
        end_line: 9,
        end_col: 12,
      }),
    },
    uri: 'file:///proj/rtl/mux2.sv',
    filePath: '/proj/rtl/mux2.sv',
    languageId: 'systemverilog',
    originalText: INCOMPLETE_CASE_RTL,
    snippet: INCOMPLETE_CASE_RTL,
  });
  assert.equal(casePatches.length, 1);
  assert.ok(casePatches[0].proposedText.includes("default: y = '0;"));

  const diff = buildUnifiedDiffPreview(BLOCKING_FF_RTL, blockingPatches[0].proposedText, 'reg_stage.sv');
  assert.ok(diff.includes('-    q = d;'));
  assert.ok(diff.includes('+    q <= d;'));

  const combNbaRtl = [
    'module comb_assign(input logic a, output logic y);',
    '  always_comb begin',
    '    y <= a;',
    '  end',
    'endmodule',
    '',
  ].join('\n');
  const combPatches = await deterministicRtlPatchGenerator.generate({
    finding: {
      ...latchFinding,
      id: 'd-nba-comb',
      rule_id: 'RTL-NBA-COMB',
      message: 'Non-blocking assignment in combinational block',
      signal: 'y',
      span: createSourceSpan1Based({
        file: '/proj/rtl/comb_assign.sv',
        start_line: 3,
        start_col: 5,
        end_line: 3,
        end_col: 11,
      }),
    },
    uri: 'file:///proj/rtl/comb_assign.sv',
    filePath: '/proj/rtl/comb_assign.sv',
    languageId: 'systemverilog',
    originalText: combNbaRtl,
    snippet: combNbaRtl,
  });
  assert.equal(combPatches.length, 1);
  assert.ok(combPatches[0].proposedText.includes('    y = a;'));
});

test('AiFixerPlugin verifies candidate patches in sandbox, presents PatchVerificationBadge for human approval, and serves zero-port MCP bridge', async () => {
  const ctx = new Context();
  const commands = new Map();
  const docs = new Map([['file:///proj/rtl/alu_ctrl.sv', LATCH_RTL]]);
  const previewRequests = [];
  let nextPreviewDecision = 'accepted';

  const finding = {
    id: 'diag-latch-42',
    providerId: 'mock-engine',
    rule_id: 'RTL-LATCH-01',
    rule_name: 'Inferred Latch',
    tier: 'L2',
    severity: 'Error',
    message: "Signal 'y' infers a latch in always_comb",
    span: createSourceSpan1Based({
      file: '/proj/rtl/alu_ctrl.sv',
      start_line: 8,
      start_col: 7,
      end_line: 8,
      end_col: 13,
    }),
    hier_path: 'soc_top.u_alu_ctrl',
    signal: 'y',
    cluster_id: 'RCA-LATCH-1',
    ast_fingerprint: 'fp-latch-42',
    ref_tags: [],
    has_quick_fix: true,
  };

  class MockDiag extends Service {
    constructor(c) {
      super(c, 'diagnostics');
    }
    registerProvider() {
      return () => {};
    }
    listProviders() {
      return [];
    }
    async queryDiagnostics() {
      return { total: 1, items: [finding] };
    }
    async getRootCauseClusters() {
      return [
        {
          providerId: 'mock-engine',
          cluster_id: 'RCA-LATCH-1',
          root_diagnostic_id: finding.id,
          summary: 'Latch on y propagates X to output bus',
          derived_count: 1,
          affected_hier_paths: ['soc_top.u_alu_ctrl'],
        },
      ];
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
      return [
        {
          id: 'mock-engine',
          getConeForDiagnostic: async (diagId) => ({
            providerId: 'mock-engine',
            revision: 1,
            diagnostic_id: diagId,
            nodes: [{ id: 'u_y', kind: 'latch', label: 'y_latch', hier_path: 'soc_top.u_alu_ctrl.y' }],
            edges: [],
          }),
        },
      ];
    }
  }

  class MockAi extends Service {
    constructor(c) {
      super(c, 'ai');
    }
    registerPatchSandboxVerifier() {
      return () => {};
    }
    async verifyCandidatePatch(_lang, _uri, proposedText, targetRuleIds) {
      const hasDefault = proposedText.includes("y = '0;");
      const hasSyntaxErr = proposedText.includes('SYNTAX_ERROR');
      return {
        verifierId: 'mock-sandbox',
        verifierName: 'Mock RTL Sandbox',
        revision: 7,
        passed: hasDefault && !hasSyntaxErr,
        resolvedRuleIds: hasDefault && !hasSyntaxErr ? (targetRuleIds ?? []) : [],
        newErrorCount: hasSyntaxErr ? 2 : 0,
      };
    }
  }

  class MockEditor extends Service {
    constructor(c) {
      super(c, 'editor');
    }
    async openFile() {
      return { uri: 'file:///proj/rtl/alu_ctrl.sv', path: '/proj/rtl/alu_ctrl.sv', languageId: 'systemverilog', version: 1, isDirty: false, lineCount: 11 };
    }
    getDocumentText(u) {
      return docs.get(u.startsWith('file://') ? u : `file://${u}`);
    }
    updateBuffer(u, text) {
      const uri = u.startsWith('file://') ? u : `file://${u}`;
      docs.set(uri, text);
      return { uri, path: uri.slice(7), languageId: 'systemverilog', version: 2, isDirty: true, lineCount: text.split('\n').length };
    }
    async previewPatchDiff(req) {
      previewRequests.push(req);
      return nextPreviewDecision;
    }
  }

  class MockSourceMap extends Service {
    constructor(c) {
      super(c, 'sourcemap');
    }
    async resolveUpstream(span) {
      return {
        generator: 'spinalhdl',
        generatedSpan: span,
        upstreamSpan: createSourceSpan1Based({
          file: '/proj/src/AluCtrl.scala',
          start_line: 14,
          start_col: 5,
          end_line: 14,
          end_col: 18,
        }),
      };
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

  await ctx.use(MockDiag);
  await ctx.use(MockSchematic);
  await ctx.use(MockAi);
  await ctx.use(MockEditor);
  await ctx.use(MockSourceMap);
  await ctx.use(MockLayout);
  await ctx.use(MockCommand);

  const fork = ctx.plugin(AiFixerPlugin);
  await Promise.resolve();

  // 1. Failing candidate patch is blocked by sandbox verifier (never previewed or applied!).
  const failed = await ctx.command.executeCommand('aiFixer.proposeFix', 'diag-latch-42', {
    proposedText: 'SYNTAX_ERROR module broken;',
  });
  assert.equal(failed.status, 'verification-failed');
  assert.equal(failed.verificationBadge?.passed, false);
  assert.equal(failed.verificationBadge?.newErrorCount, 2);
  assert.equal(previewRequests.length, 0);
  assert.equal(docs.get('file:///proj/rtl/alu_ctrl.sv'), LATCH_RTL);

  // 2. Rejected verified patch leaves editor buffer untouched.
  nextPreviewDecision = 'rejected';
  const rejected = await ctx.command.executeCommand('aiFixer.proposeFix', 'diag-latch-42');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.verificationBadge?.passed, true);
  assert.equal(rejected.verificationBadge?.newErrorCount, 0);
  assert.deepEqual(rejected.verificationBadge?.resolvedRuleIds, ['RTL-LATCH-01']);
  assert.equal(rejected.upstreamMapping?.upstreamSpan.file, '/proj/src/AluCtrl.scala');
  assert.equal(docs.get('file:///proj/rtl/alu_ctrl.sv'), LATCH_RTL);

  // 3. Accepted verified patch updates live buffer and passes PatchVerificationBadge to Diff modal.
  nextPreviewDecision = 'accepted';
  const applied = await ctx.command.executeCommand('aiFixer.proposeFix', 'diag-latch-42');
  assert.equal(applied.status, 'applied');
  assert.equal(applied.coneNodeCount, 1);
  assert.equal(applied.cluster?.cluster_id, 'RCA-LATCH-1');
  assert.equal(previewRequests[previewRequests.length - 1].verificationBadge?.passed, true);
  assert.ok(docs.get('file:///proj/rtl/alu_ctrl.sv').includes("y = '0;"));

  // 4. Zero-port MCP Bridge supports initialize, tools/list, and tools/call.
  const initRes = await ctx.command.executeCommand('aiFixer.mcpHandleRequest', {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {},
  });
  assert.equal(initRes.result.serverInfo.name, 'vplatform-mcp');

  const listRes = await ctx.command.executeCommand('aiFixer.mcpHandleRequest', {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
  });
  assert.equal(listRes.result.tools.length, 6);

  const callVerify = await ctx.command.executeCommand('aiFixer.mcpHandleRequest', {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'vplatform_verify_candidate_patch',
      arguments: {
        uri: 'file:///proj/rtl/alu_ctrl.sv',
        proposed_text: docs.get('file:///proj/rtl/alu_ctrl.sv'),
        target_rule_ids: ['RTL-LATCH-01'],
      },
    },
  });
  assert.equal(callVerify.result.isError, false);
  const parsedBadge = JSON.parse(callVerify.result.content[0].text).verificationBadge;
  assert.equal(parsedBadge.passed, true);
  assert.equal(parsedBadge.newErrorCount, 0);

  // 5. Clean LIFO unmount removes all aiFixer.* commands.
  await fork.dispose();
  assert.equal(
    ctx.command.listCommands().filter((c) => c.id.startsWith('aiFixer.')).length,
    0,
  );
  await ctx.fiber.dispose();
});
