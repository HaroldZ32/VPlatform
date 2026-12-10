import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import { createLspRange0Based, createSourceSpan1Based } from '@vplatform/contracts';
import VEditEditorService, { detectLanguageId } from '../dist/index.js';

function createMockKernelForEditor(filesMap) {
  const root = new Context();
  const commands = new Map();
  const panels = new Map();
  const lspServers = new Map();
  const lspNotifListeners = new Map();
  const lspNotified = [];

  class MockTransport extends Service {
    constructor(ctx) {
      super(ctx, 'transport');
      this.mode = 'mock';
    }
    async request(method, params) {
      if (method === 'host/fs.readText') {
        const p = params.path.replace(/^file:\/\//, '');
        if (!filesMap.has(p)) throw new Error(`missing file ${p}`);
        return { path: p, uri: `file://${p}`, text: filesMap.get(p) };
      }
      if (method === 'host/fs.writeText') {
        const p = params.path.replace(/^file:\/\//, '');
        filesMap.set(p, params.text);
        return { ok: true, path: p, uri: `file://${p}` };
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
    getActiveServer(languageId) {
      for (const s of lspServers.values()) {
        if (s.languageIds.includes(languageId)) return s;
      }
      return undefined;
    }
    listServers() {
      return Array.from(lspServers.values());
    }
    async request(languageId, method, params) {
      const s = this.getActiveServer(languageId);
      if (!s) return undefined;
      return s.request(method, params);
    }
    notify(languageId, method, params) {
      lspNotified.push({ languageId, method, params });
      const s = this.getActiveServer(languageId);
      s?.notify(method, params);
    }
    onNotification(method, handler) {
      let set = lspNotifListeners.get(method);
      if (!set) {
        set = new Set();
        lspNotifListeners.set(method, set);
      }
      set.add(handler);
      const off = () => set.delete(handler);
      this.ctx.effect(() => off);
      return off;
    }
    pushNotification(serverId, languageIds, method, params) {
      const set = lspNotifListeners.get(method);
      if (!set) return;
      for (const fn of set) fn({ serverId, languageIds, params });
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

  class MockDiagnostics extends Service {
    constructor(ctx) {
      super(ctx, 'diagnostics');
    }
    registerProvider() {
      return () => {};
    }
    listProviders() {
      return [];
    }
    async queryDiagnostics() {
      return { total: 0, items: [] };
    }
    async getRootCauseClusters() {
      return [];
    }
  }

  class MockSourceMap extends Service {
    constructor(ctx) {
      super(ctx, 'sourcemap');
      this.upstream = undefined;
    }
    registerProvider() {
      return () => {};
    }
    async resolveUpstream() {
      return this.upstream;
    }
    async resolveGenerated() {
      return [];
    }
  }

  return {
    root,
    commands,
    panels,
    lspNotified,
    async init() {
      await root.use(MockTransport);
      await root.use(MockLsp);
      await root.use(MockLayout);
      await root.use(MockCommand);
      await root.use(MockDiagnostics);
      await root.use(MockSourceMap);
    },
  };
}

test('detectLanguageId handles RTL, Scala HDL, Python cocotb, and constraints', () => {
  assert.equal(detectLanguageId('/proj/alu.sv'), 'systemverilog');
  assert.equal(detectLanguageId('/proj/alu.v'), 'verilog');
  assert.equal(detectLanguageId('/proj/Crossbar.scala'), 'scala');
  assert.equal(detectLanguageId('/proj/test_alu.py'), 'python');
  assert.equal(detectLanguageId('/proj/top.sgdc'), 'tcl');
  assert.equal(detectLanguageId('/proj/soc.f'), 'filelist');
});

test('VEdit enforces CJK UTF-8 -> UTF-16 0-offset jump, 50ms large-file debounce, diff preview, and graceful 0-LSP startup', async () => {
  const cjkLine = '// 中文注释 wire sig_a;';
  // UTF-8 bytes before "sig_a": "// " (3) + "中文注释" (12) + " wire " (6) = 21 bytes -> 1-based byte col 22
  // UTF-16 code units before "sig_a": "// " (3) + "中文注释" (4) + " wire " (6) = 13 -> 0-based UTF-16 col 13
  const files = new Map([
    ['/proj/alu.sv', `${cjkLine}\nmodule alu; endmodule\n`],
    ['/proj/large.sv', Array.from({ length: 2100 }, (_, i) => `wire w_${i};`).join('\n')],
    ['/proj/test_alu.py', 'import cocotb\n'],
  ]);

  const env = createMockKernelForEditor(files);
  await env.init();

  let diffReviewed = 0;
  const editorFiber = env.root.use(VEditEditorService, {
    defaultLargeFileDebounceMs: 40,
    diffReviewer: async (req) => {
      diffReviewed += 1;
      assert.equal(req.verificationBadge?.passed, true);
      return 'accepted';
    },
  });
  await editorFiber;

  // 1. Works cleanly with ZERO LSP servers installed (graceful degradation).
  await env.root.editor.openSpan(
    createSourceSpan1Based({
      file: '/proj/alu.sv',
      start_line: 1,
      start_col: 22,
      end_line: 1,
      end_col: 26,
    }),
  );
  const openDocs = env.root.editor.getOpenDocuments();
  assert.equal(openDocs.length, 1);
  assert.equal(openDocs[0].languageId, 'systemverilog');
  assert.equal(openDocs[0].activeRange?.start.line, 0);
  assert.equal(
    openDocs[0].activeRange?.start.character,
    13,
    'CJK comment line must convert UTF-8 byte col 22 -> UTF-16 col 13 with 0 offset',
  );

  // 2. Register an LSP server AFTER alu.sv is already open -> lsp/serverRegistered syncs didOpen!
  const svChanges = [];
  const svOpens = [];
  env.root.lsp.registerLanguageServer({
    id: 'mock-sv-lsp',
    languageIds: ['systemverilog'],
    largeFileDebounceMs: 40,
    request: async (method) => ({ server: 'mock-sv-lsp', method }),
    notify: (method, params) => {
      if (method === 'textDocument/didOpen') svOpens.push(params.textDocument.uri);
      if (method === 'textDocument/didChange') svChanges.push(params.textDocument.version);
    },
  });
  env.root.emit('lsp/serverRegistered', { id: 'mock-sv-lsp', languageIds: ['systemverilog'] });
  assert.deepEqual(svOpens, ['file:///proj/alu.sv']);

  // Push diagnostics from mock LSP -> stored on editor per URI.
  env.root.lsp.pushNotification('mock-sv-lsp', ['systemverilog'], 'textDocument/publishDiagnostics', {
    uri: 'file:///proj/alu.sv',
    diagnostics: [
      {
        range: { start: { line: 0, character: 13 }, end: { line: 0, character: 18 } },
        severity: 2,
        code: 'LINT-001',
        message: 'unused wire sig_a',
      },
    ],
  });
  assert.equal(env.root.editor.getDiagnosticsForUri('/proj/alu.sv').length, 1);

  // 3. Large file (>2000 lines) coalesces rapid edits via 40ms debounce into a SINGLE didChange.
  await env.root.editor.openFile('/proj/large.sv');
  svChanges.length = 0;
  env.root.editor.updateBuffer('/proj/large.sv', `${files.get('/proj/large.sv')}\n// edit 1`);
  env.root.editor.updateBuffer('/proj/large.sv', `${files.get('/proj/large.sv')}\n// edit 2`);
  env.root.editor.updateBuffer('/proj/large.sv', `${files.get('/proj/large.sv')}\n// edit 3`);
  assert.equal(svChanges.length, 0, 'large file didChange must be debounced immediately after edit');

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(svChanges.length, 1, 'rapid large-file edits must coalesce into one didChange');
  assert.equal(svChanges[0], 4);

  // 4. Patch diff preview accepts & applies buffer update cleanly, then saves via host/fs.writeText.
  const decision = await env.root.editor.previewPatchDiff({
    title: 'Fix latch',
    uri: 'file:///proj/alu.sv',
    originalText: env.root.editor.getDocumentText('/proj/alu.sv'),
    proposedText: '// 中文注释 fixed\nmodule alu; endmodule\n',
    verificationBadge: {
      verifierId: 'sandbox',
      verifierName: 'Sandbox',
      revision: 2,
      passed: true,
      resolvedRuleIds: ['LINT-001'],
      newErrorCount: 0,
    },
  });
  assert.equal(decision, 'accepted');
  assert.equal(diffReviewed, 1);
  await env.root.editor.saveDocument('/proj/alu.sv');
  assert.equal(files.get('/proj/alu.sv'), '// 中文注释 fixed\nmodule alu; endmodule\n');

  // 5. Decoration layer & inlay provider LIFO disposal on child plugin unmount.
  const decoFiber = env.root.use({
    name: 'mock-overlay',
    inject: ['editor'],
    apply(pctx) {
      pctx.editor.registerDecorationLayer('overlay-1', [
        {
          range: createLspRange0Based({
            uri: 'file:///proj/alu.sv',
            start: { line: 0, character: 0 },
            end: { line: 0, character: 5 },
          }),
          className: 'vp-highlight',
        },
      ]);
    },
  });
  await decoFiber;
  assert.equal(env.root.editor.getDecorations('/proj/alu.sv').length, 1);
  await decoFiber.dispose();
  assert.equal(env.root.editor.getDecorations('/proj/alu.sv').length, 0);

  // 6. Unmount VEdit -> 0 leaked panels/commands.
  await editorFiber.dispose();
  assert.equal(env.panels.size, 0);
  assert.equal(env.commands.size, 0);
  await env.root.fiber.dispose();
});
