import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import { createLspRange0Based, createSourceSpan1Based } from '@vplatform/contracts';
import VEditEditorService, {
  detectLanguageId,
  highlightSourceToHtml,
  renderFallbackEditorPanel,
} from '../dist/index.js';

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
  assert.equal(detectLanguageId('/proj/alu.vhd'), 'vhdl');
  assert.equal(detectLanguageId('/proj/alu.vhdl'), 'vhdl');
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

test('renderFallbackEditorPanel preserves textarea DOM identity and avoids resetting value during typing', () => {
  class MockElement {
    classList = { add: name => { this.className += ' ' + name; } };
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.className = '';
      this.textContent = '';
      this.spellcheck = true;
      this.style = { display: '' };
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this._value = '';
      this.valueSetterCount = 0;
      this.htmlWrites = 0;
      this.html = '';
    }
    get value() {
      return this._value;
    }
    set value(v) {
      this.valueSetterCount += 1;
      this._value = String(v);
    }
    get innerHTML() {
      return this.html;
    }
    set innerHTML(val) {
      this.htmlWrites += 1;
      this.html = val;
      if (val === '') {
        for (const ch of this.children) ch.parentNode = null;
        this.children.length = 0;
      }
    }
    append(...nodes) {
      for (const n of nodes) {
        n.parentNode = this;
        this.children.push(n);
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
    dispatchEvent(type) {
      for (const fn of this.listeners.get(type) ?? []) fn();
    }
  }

  function findByTag(node, tag) {
    if (node.tagName === tag) return node;
    for (const ch of node.children) {
      const found = findByTag(ch, tag);
      if (found) return found;
    }
    return undefined;
  }

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new MockElement(tag),
  };

  try {
    const container = new MockElement('div');
    let currentText = 'module a; endmodule';
    let version = 1;
    let diagnostics = [];
    const diagnosticsRange = { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } };
    const docA = {
      uri: 'file:///proj/a.sv',
      path: '/proj/a.sv',
      languageId: 'systemverilog',
      version: 1,
      isDirty: false,
      lineCount: 1,
    };
    const docB = {
      uri: 'file:///proj/b.sv',
      path: '/proj/b.sv',
      languageId: 'systemverilog',
      version: 1,
      isDirty: false,
      lineCount: 1,
    };

    const callbacks = {
      onSelectDoc() {},
      onEditDoc(_uri, text) {
        currentText = text;
        const edited = { ...docA, version: ++version, isDirty: true, lineCount: text.split('\n').length };
        renderFallbackEditorPanel(
          container,
          {
            activeDoc: edited,
            activeText: currentText,
            openDocs: [edited, docB],
            diagnostics,
            decorations: [],
          },
          callbacks,
        );
      },
      onSaveDoc() {},
      onCloseDoc() {},
      onJumpUpstream() {},
    };

    renderFallbackEditorPanel(
      container,
      {
        activeDoc: docA,
        activeText: currentText,
        openDocs: [docA, docB],
        diagnostics: [],
        decorations: [],
      },
      callbacks,
    );

    const textareaBefore = findByTag(container, 'TEXTAREA');
    assert.ok(textareaBefore, 'fallback editor must mount a textarea');
    assert.equal(textareaBefore.value, 'module a; endmodule');
    const setsAfterInitial = textareaBefore.valueSetterCount;

    // Simulate user typing into the textarea (mutates _value directly like browser input, then fires input).
    textareaBefore._value = 'module a; // 中文输入\nendmodule';
    textareaBefore.dispatchEvent('input');

    const textareaAfter = findByTag(container, 'TEXTAREA');
    assert.equal(
      textareaAfter,
      textareaBefore,
      'typing rerender must preserve the exact same textarea DOM node',
    );
    assert.equal(
      textareaAfter.valueSetterCount,
      setsAfterInitial,
      'rerender matching current textarea.value must not reassign value (preserves cursor & IME)',
    );

    const tabs = container.children[0].children[0];
    const gutter = findByTag(container, 'TEXTAREA').parentNode.parentNode.children[0];
    const tabWrites = tabs.htmlWrites;
    const gutterWrites = gutter.htmlWrites;
    textareaBefore._value = 'module a; // 中文输入法\nendmodule';
    textareaBefore.dispatchEvent('input');
    assert.equal(tabs.htmlWrites, tabWrites, 'typing into a dirty tab must retain the tab bar');
    assert.equal(gutter.htmlWrites, gutterWrites, 'same-line typing must retain the gutter');
    assert.equal(textareaBefore.valueSetterCount, setsAfterInitial);

    diagnostics = [{ range: diagnosticsRange, severity: 2, message: 'warning' },
      { range: diagnosticsRange, severity: 1, message: 'error "quoted"' }];
    textareaBefore.dispatchEvent('input');
    assert.match(gutter.innerHTML, /vp-gutter-err.*error &quot;quoted&quot;/);
    assert.doesNotMatch(gutter.innerHTML, /vp-gutter-warn/);

    // Switching tabs updates textarea.value in place while still preserving the same textarea node.
    renderFallbackEditorPanel(
      container,
      {
        activeDoc: docB,
        activeText: 'module b; endmodule',
        openDocs: [docA, docB],
        diagnostics: [],
        decorations: [],
      },
      callbacks,
    );
    assert.equal(findByTag(container, 'TEXTAREA'), textareaBefore);
    assert.equal(textareaBefore.value, 'module b; endmodule');

    const lines = Array.from({ length: 86 }, (_, i) => `wire w_${i};`);
    lines.splice(30, 3, '/* comment starts', 'wire inside_comment;', 'comment ends */');
    lines.splice(64, 2, 'string s = "first line', 'second <line>";');
    const source = `${lines.join('\n')}\n`;
    const highlighted = { ...docA, lineCount: lines.length + 1 };
    renderFallbackEditorPanel(container, {
      activeDoc: highlighted,
      activeText: source,
      openDocs: [highlighted, docB],
      diagnostics: [],
      decorations: [],
    }, callbacks);
    const overlay = findByTag(container, 'PRE');
    const renderedHtml = () => overlay.innerHTML + overlay.children.map((child) => child.innerHTML).join('');
    assert.equal(renderedHtml(), `${highlightSourceToHtml(source, docA.languageId)}\n`);
    assert.ok(overlay.children.length > 1, 'long HDL should use more than one highlight block');
    const unchangedBlock = overlay.children[0];
    const unchangedWrites = unchangedBlock.htmlWrites;
    const editedSource = source.replace('second <line>', 'second &line');
    textareaBefore._value = editedSource;
    textareaBefore.dispatchEvent('input');
    assert.equal(renderedHtml(), `${highlightSourceToHtml(editedSource, docA.languageId)}\n`);
    assert.equal(overlay.children[0], unchangedBlock);
    assert.equal(unchangedBlock.htmlWrites, unchangedWrites);

    const basic = new MockElement('div');
    let edited;
    renderFallbackEditorPanel(basic, {
      activeDoc: highlighted, activeText: source, openDocs: [highlighted], diagnostics: [], decorations: [],
    }, { ...callbacks, plainTextOnly: true, onEditDoc: (_uri, text) => { edited = text; } });
    const plain = findByTag(basic, 'TEXTAREA');
    assert.equal(plain.value, source);
    assert.match(plain.className, /vp-vedit-plain/);
    assert.equal(findByTag(basic, 'PRE'), undefined);
    assert.equal(plain.parentNode.parentNode.children.length, 1, 'no per-line gutter in recovery mode');
    plain.value = editedSource;
    plain.dispatchEvent('input');
    assert.equal(edited, editedSource);
  } finally {
    globalThis.document = prevDocument;
  }
});

test('overlapping saves share a write per revision and save only explicitly requested edits', async () => {
  const path = '/proj/repeat.sv';
  const files = new Map([[path, 'original']]);
  const env = createMockKernelForEditor(files);
  await env.init();
  const fiber = env.root.use(VEditEditorService, { openPanelOnStart: false });
  await fiber;
  const { editor, command } = env.root;
  const { uri } = await editor.openFile(path);
  editor.updateBuffer(uri, 'first');
  const first = editor.saveDocument(uri);
  const repeat = command.executeCommand('editor.save');
  editor.updateBuffer(uri, 'second');
  const second = editor.saveDocument(path);
  const again = editor.saveDocument(uri);
  editor.updateBuffer(uri, 'unsaved');
  const states = await Promise.all([first, repeat, second, again]);
  assert.ok(states.every(state => state.isDirty));
  assert.equal(files.get(path), 'second');
  assert.equal(editor.getDocumentText(uri), 'unsaved');
  assert.deepEqual(env.lspNotified.filter(n => n.method === 'textDocument/didSave')
    .map(n => n.params.text), ['first', 'second']);

  files.set(path, 'external edit');
  const attempts = await Promise.allSettled([editor.saveDocument(uri), editor.saveDocument(path)]);
  for (const result of attempts) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /changed on disk/);
  }
  assert.equal(files.get(path), 'external edit');
  files.set(path, 'second');
  assert.equal((await editor.saveDocument(uri)).isDirty, false);
  await fiber.dispose();
  await env.root.fiber.dispose();
});

test('saveDocument keeps document dirty and reports written snapshot if buffer changes mid-save', async () => {
  const files = new Map([['/proj/race.sv', 'module race; // v0\nendmodule\n']]);
  const env = createMockKernelForEditor(files);
  await env.init();

  const pendingWrites = [];
  const writtenSnapshots = [];
  const dirtyEvents = [];
  env.root.on('editor/bufferDirty', (ev) => dirtyEvents.push(ev));

  const didSaves = [];
  env.root.lsp.registerLanguageServer({
    id: 'mock-sv-save',
    languageIds: ['systemverilog'],
    request: async () => undefined,
    notify: (method, params) => {
      if (method === 'textDocument/didSave') didSaves.push(params);
    },
  });

  const editorFiber = env.root.use(VEditEditorService, {
    openPanelOnStart: false,
    fsIo: {
      readText: async (p) => {
        const clean = p.replace(/^file:\/\//, '');
        return { path: clean, uri: `file://${clean}`, text: files.get(clean) };
      },
      writeText: (p, text) =>
        new Promise((resolve) => {
          const clean = p.replace(/^file:\/\//, '');
          pendingWrites.push(() => {
            files.set(clean, text);
            writtenSnapshots.push(text);
            resolve({ path: clean, uri: `file://${clean}` });
          });
        }),
    },
  });
  await editorFiber;

  await env.root.editor.openFile('/proj/race.sv');
  env.root.editor.updateBuffer('/proj/race.sv', 'module race; // v1\nendmodule\n');

  // Start async save of v1, then immediately edit buffer to v2 before write completes.
  const save1Promise = env.root.editor.saveDocument('/proj/race.sv');
  await Promise.resolve();
  assert.equal(pendingWrites.length, 1);
  env.root.editor.updateBuffer('/proj/race.sv', 'module race; // v2\nendmodule\n');

  // Complete the in-flight write of v1.
  pendingWrites.shift()();
  const stateAfterSave1 = await save1Promise;

  assert.deepEqual(writtenSnapshots, ['module race; // v1\nendmodule\n']);
  assert.equal(stateAfterSave1.isDirty, true, 'newer in-memory edit v2 must stay dirty after v1 save completes');
  assert.equal(env.root.editor.getOpenDocuments()[0].isDirty, true);
  assert.equal(didSaves.length, 1);
  assert.equal(didSaves[0].text, 'module race; // v1\nendmodule\n');
  assert.equal(dirtyEvents.at(-1)?.isDirty, true);

  // Saving again writes v2 and clears dirty flag.
  const save2Promise = env.root.editor.saveDocument('/proj/race.sv');
  await Promise.resolve();
  pendingWrites.shift()();
  const stateAfterSave2 = await save2Promise;
  assert.equal(stateAfterSave2.isDirty, false);
  assert.equal(files.get('/proj/race.sv'), 'module race; // v2\nendmodule\n');

  await editorFiber.dispose();
  await env.root.fiber.dispose();
});

test('highlightSourceToHtml highlights SystemVerilog, VHDL, Tcl, escapes HTML, and caps oversized text', () => {
  const svHtml = highlightSourceToHtml(
    '// comment <tag>\nmodule top #(parameter W = 8\'hFF) (\n  input logic clk,\n  output logic [7:0] q\n);\n  `define MACRO 1\n  $display("hi & bye");\nendmodule',
    'systemverilog',
  );
  assert.match(svHtml, /<span class="vp-syn-comment">\/\/ comment &lt;tag&gt;<\/span>/);
  assert.match(svHtml, /<span class="vp-syn-keyword">module<\/span>/);
  assert.match(svHtml, /<span class="vp-syn-type">logic<\/span>/);
  assert.match(svHtml, /<span class="vp-syn-number">8'hFF<\/span>/);
  assert.match(svHtml, /<span class="vp-syn-preproc">`define<\/span>/);
  assert.match(svHtml, /<span class="vp-syn-func">\$display<\/span>/);
  assert.match(svHtml, /<span class="vp-syn-string">"hi &amp; bye"<\/span>/);

  const vhdlHtml = highlightSourceToHtml('-- vhdl comment\nentity alu is\n  port (a : in std_logic);\nend entity;', 'vhdl');
  assert.match(vhdlHtml, /<span class="vp-syn-comment">-- vhdl comment<\/span>/);
  assert.match(vhdlHtml, /<span class="vp-syn-keyword">entity<\/span>/);
  assert.match(vhdlHtml, /<span class="vp-syn-type">std_logic<\/span>/);

  const tclHtml = highlightSourceToHtml('# constraint\ncreate_clock -period 10 [get_ports clk]', 'tcl');
  assert.match(tclHtml, /<span class="vp-syn-comment"># constraint<\/span>/);
  assert.match(tclHtml, /<span class="vp-syn-keyword">create_clock<\/span>/);

  // Oversized text falls back cleanly to HTML-escaped plain text without emitting span tags.
  const huge = '<wire> '.repeat(30_000);
  const hugeHtml = highlightSourceToHtml(huge, 'systemverilog');
  assert.equal(hugeHtml.includes('<span'), false);
  assert.ok(hugeHtml.startsWith('&lt;wire&gt; '));
});

test('editor.saveAll, editor.format, and editor.gotoDefinition execute end-to-end against LSP', async () => {
  const files = new Map([
    ['/proj/top.sv', 'module top;\n  sub u0();\nendmodule\n'],
    ['/proj/sub.sv', 'module sub;\nendmodule\n'],
  ]);
  const env = createMockKernelForEditor(files);
  await env.init();

  env.root.lsp.registerLanguageServer({
    id: 'mock-sv-lsp',
    languageIds: ['systemverilog'],
    request: async (method) => {
      if (method === 'textDocument/definition') {
        return {
          uri: 'file:///proj/sub.sv',
          range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } },
        };
      }
      if (method === 'textDocument/formatting') {
        return [
          {
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 11 } },
            newText: '    sub u0();',
          },
        ];
      }
      return undefined;
    },
    notify() {},
  });

  const editorFiber = env.root.use(VEditEditorService, { openPanelOnStart: false });
  await editorFiber;

  await env.root.editor.openFile('/proj/top.sv');
  // Format via command applies TextEdit[] into active buffer.
  const formattedEdits = await env.root.command.executeCommand('editor.format');
  assert.equal(Array.isArray(formattedEdits), true);
  assert.equal(formattedEdits.length, 1);
  assert.equal(
    env.root.editor.getDocumentText('/proj/top.sv'),
    'module top;\n    sub u0();\nendmodule\n',
  );
  assert.equal(env.root.editor.getOpenDocuments()[0].isDirty, true);

  // SaveAll persists dirty documents.
  await env.root.command.executeCommand('editor.saveAll');
  assert.equal(files.get('/proj/top.sv'), 'module top;\n    sub u0();\nendmodule\n');
  assert.equal(env.root.editor.getOpenDocuments()[0].isDirty, false);

  // GotoDefinition jumps to sub.sv and sets it as the active document.
  const defRes = await env.root.command.executeCommand('editor.gotoDefinition', { line: 1, character: 4 });
  assert.ok(defRes);
  const docs = env.root.editor.getOpenDocuments();
  assert.equal(docs.length, 2);
  const subDoc = docs.find((d) => d.path === '/proj/sub.sv');
  assert.ok(subDoc);
  assert.equal(subDoc.activeRange?.start.line, 0);
  assert.equal(subDoc.activeRange?.start.character, 7);

  await editorFiber.dispose();
  await env.root.fiber.dispose();
});

test('editor.format discards stale LSP edits if the document version changes mid-request', async () => {
  const files = new Map([['/proj/race_fmt.sv', 'module m;\n  wire a;\nendmodule\n']]);
  const env = createMockKernelForEditor(files);
  await env.init();

  let resolveFormat;
  env.root.lsp.registerLanguageServer({
    id: 'mock-slow-fmt',
    languageIds: ['systemverilog'],
    request: async (method) => {
      if (method === 'textDocument/formatting') {
        return new Promise((resolve) => {
          resolveFormat = resolve;
        });
      }
      return undefined;
    },
    notify() {},
  });

  const editorFiber = env.root.use(VEditEditorService, { openPanelOnStart: false });
  await editorFiber;
  await env.root.editor.openFile('/proj/race_fmt.sv');

  // Start async format against v1, then user inserts a line (v2) before LSP responds.
  const fmtPromise = env.root.command.executeCommand('editor.format');
  const userEdited = 'module m;\n  wire newly_typed;\n  wire a;\nendmodule\n';
  env.root.editor.updateBuffer('/proj/race_fmt.sv', userEdited);

  // LSP returns stale whole-file edits computed for v1.
  resolveFormat([
    {
      range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
      newText: 'module m;\n    wire a;\nendmodule\n',
    },
  ]);
  const applied = await fmtPromise;
  assert.deepEqual(applied, [], 'stale formatting edits must be rejected when doc.version moved');
  assert.equal(
    env.root.editor.getDocumentText('/proj/race_fmt.sv'),
    userEdited,
    'newer user edits must never be overwritten by stale formatting response',
  );

  await editorFiber.dispose();
  await env.root.fiber.dispose();
});

test('renderFallbackEditorPanel scrolls to requested activeRange even on two-render openSpan sequence', () => {
  class ScrollMockEl {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.className = '';
      this.textContent = '';
      this.style = { display: '' };
      this.children = [];
      this.parentNode = null;
      this.scrollTop = 0;
      this.scrollLeft = 0;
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
        n.parentNode = this;
        this.children.push(n);
      }
    }
    addEventListener() {}
  }

  function findByClass(node, cls) {
    if (node.className === cls) return node;
    for (const ch of node.children) {
      const found = findByClass(ch, cls);
      if (found) return found;
    }
    return undefined;
  }

  const prevDocument = globalThis.document;
  globalThis.document = { createElement: (tag) => new ScrollMockEl(tag) };
  try {
    const container = new ScrollMockEl('div');
    const longText = Array.from({ length: 150 }, (_, i) => `wire w_${i};`).join('\n');
    const baseDoc = {
      uri: 'file:///proj/big.sv',
      path: '/proj/big.sv',
      languageId: 'systemverilog',
      version: 1,
      isDirty: false,
      lineCount: 150,
    };
    const noopCallbacks = {
      onSelectDoc() {},
      onEditDoc() {},
      onSaveDoc() {},
      onCloseDoc() {},
      onJumpUpstream() {},
    };

    // Pass 1: openFile() renders destination document before activeRange is assigned.
    renderFallbackEditorPanel(
      container,
      { activeDoc: baseDoc, activeText: longText, openDocs: [baseDoc], diagnostics: [], decorations: [] },
      noopCallbacks,
    );
    const textarea = findByClass(container, 'vp-vedit-textarea');
    const highlight = findByClass(container, 'vp-vedit-highlight');
    const gutter = findByClass(container, 'vp-vedit-gutter');
    assert.equal(textarea.scrollTop, 0);

    // Pass 2: openSpan() assigns activeRange at line 100 with empty decorations (switchedDoc=false).
    const jumpedDoc = {
      ...baseDoc,
      activeRange: createLspRange0Based({
        uri: baseDoc.uri,
        start: { line: 100, character: 0 },
        end: { line: 100, character: 8 },
      }),
    };
    renderFallbackEditorPanel(
      container,
      { activeDoc: jumpedDoc, activeText: longText, openDocs: [jumpedDoc], diagnostics: [], decorations: [] },
      noopCallbacks,
    );
    const expectedTop = 100 * 21 - 120;
    assert.equal(textarea.scrollTop, expectedTop, 'must scroll to requested activeRange on second render');
    assert.equal(highlight.scrollTop, expectedTop);
    assert.equal(gutter.scrollTop, expectedTop);

    // Pass 3: jumping to another line in the same file scrolls again.
    const jumpedDoc2 = {
      ...baseDoc,
      activeRange: createLspRange0Based({
        uri: baseDoc.uri,
        start: { line: 40, character: 2 },
        end: { line: 40, character: 6 },
      }),
    };
    renderFallbackEditorPanel(
      container,
      { activeDoc: jumpedDoc2, activeText: longText, openDocs: [jumpedDoc2], diagnostics: [], decorations: [] },
      noopCallbacks,
    );
    const expectedTop2 = 40 * 21 - 120;
    assert.equal(textarea.scrollTop, expectedTop2);
  } finally {
    globalThis.document = prevDocument;
  }
});


test('workspace replace refreshes clean documents and never overwrites edits made during a write', async () => {
  const path = '/proj/replace.sv';
  const files = new Map([[path, 'module old; endmodule\n']]);
  const env = createMockKernelForEditor(files);
  await env.init();
  await env.root.use(VEditEditorService, { openPanelOnStart: false });
  const editor = env.root.editor;
  const doc = await editor.openFile(path);
  const lock = () => editor.withExternalWrites([path], async () => {
    files.set(path, 'module new; endmodule\n');
    return { value: 'done', modifiedPaths: [path] };
  });
  editor.updateBuffer(doc.uri, '// dirty\n');
  await assert.rejects(lock(), /save or close/i);
  assert.equal(files.get(path), 'module old; endmodule\n');
  editor.updateBuffer(doc.uri, files.get(path));
  assert.equal(await lock(), 'done');
  assert.equal(editor.getDocumentText(doc.uri), files.get(path));
  assert.equal(editor.getDocumentState(doc.uri).isDirty, false);

  let finishWrite;
  const replacing = editor.withExternalWrites([path], () => new Promise((resolve) => {
    finishWrite = () => {
      files.set(path, 'module replaced; endmodule\n');
      resolve({ value: 'partial', modifiedPaths: [path] });
    };
  }));
  editor.updateBuffer(doc.uri, '// new edit\n');
  await assert.rejects(editor.saveDocument(doc.uri), /in progress/);
  finishWrite();
  assert.equal(await replacing, 'partial');
  assert.equal(editor.getDocumentText(doc.uri), '// new edit\n');
  await assert.rejects(editor.saveDocument(doc.uri), /changed on disk/);
  assert.equal(files.get(path), 'module replaced; endmodule\n');
  await env.root.fiber.dispose();
});

test('patch approval rejects closed, reopened, and changed-then-restored documents', async () => {
  const path = '/proj/preview.sv';
  const originalText = 'module old; endmodule\n';
  const env = createMockKernelForEditor(new Map([[path, originalText]]));
  await env.init();
  const reviewers = [];
  await env.root.use(VEditEditorService, {
    openPanelOnStart: false,
    diffReviewer: () => new Promise((resolve) => reviewers.push(resolve)),
  });
  const editor = env.root.editor;
  const documentRevision = await editor.openFile(path);
  const request = { uri: documentRevision.uri, title: 'Rename', originalText, proposedText: 'module new; endmodule\n' };
  const closing = editor.previewPatchDiff({ ...request, documentRevision });
  await Promise.resolve();
  editor.closeDocument(path);
  assert.equal(await closing, 'rejected');
  const reopened = await editor.openFile(path);
  assert.notEqual(documentRevision.documentId, reopened.documentId);
  reviewers.shift()('accepted');
  assert.equal(await editor.previewPatchDiff({ ...request, documentRevision }), 'rejected');

  const editing = editor.previewPatchDiff({ ...request, documentRevision: reopened });
  await Promise.resolve();
  editor.updateBuffer(path, '// new edit\n');
  editor.updateBuffer(path, originalText);
  reviewers.shift()('accepted');
  assert.equal(await editing, 'rejected');
  assert.equal(editor.getDocumentText(path), originalText);
  await env.root.fiber.dispose();
});

test('standalone project and filelist buffers have syntax tokens without a workspace or language server', async () => {
  const config = '[targets.lint]\ntop_module = "chip"\nlib_names = ["a.lib"]\n';
  const env = createMockKernelForEditor(new Map([['/tmp/vplatform.toml', config]]));
  await env.init();
  await env.root.use(VEditEditorService, { openPanelOnStart: false });
  const doc = await env.root.editor.openFile('/tmp/vplatform.toml');
  assert.ok(env.panels.has('vp-vedit-editor'));
  assert.equal(doc.languageId, 'toml');
  const html = highlightSourceToHtml(config, doc.languageId);
  assert.match(html, /vp-syn-keyword">\[targets.lint\]/);
  assert.match(html, /vp-syn-preproc">top_module/);
  assert.match(html, /vp-syn-string">"a.lib"/);
  assert.match(highlightSourceToHtml('src/top.sv', detectLanguageId('rtl.flist')), /vp-syn-string/);
  await env.root.fiber.dispose();
});

test('oversized RTL tokenizes visible blocks as the editor scrolls', async () => {
  const { createHighlightOverlay } = await import('../dist/highlightOverlay.js');
  const previousDocument = globalThis.document;
  const previousObserver = globalThis.IntersectionObserver;
  const nodes = [];
  let notify;
  try {
    globalThis.document = { createElement: () => ({}) };
    globalThis.IntersectionObserver = class {
      constructor(callback) { notify = callback; }
      observe(node) { nodes.push(node); }
      disconnect() { nodes.length = 0; }
    };
    const pre = { append() {} };
    const overlay = createHighlightOverlay(pre);
    const line = 'wire selected_signal; // <html>\n';
    overlay.update(line.repeat(6100), 'systemverilog');
    assert.ok(nodes.length > 100);
    const first = nodes[0];
    const last = nodes.at(-1);
    assert.ok(!first.innerHTML.includes('<span'));
    notify([{ target: first, isIntersecting: true }]);
    assert.match(first.innerHTML, /vp-syn-type">wire/);
    assert.match(first.innerHTML, /&lt;html&gt;/);
    notify([{ target: first, isIntersecting: false }, { target: last, isIntersecting: true }]);
    assert.equal(first.textContent, line.repeat(32));
    assert.match(last.innerHTML, /vp-syn-type">wire/);
    overlay.clear();
    assert.equal(nodes.length, 0);
  } finally {
    globalThis.document = previousDocument;
    globalThis.IntersectionObserver = previousObserver;
  }
});

test('encoding changes protect dirty buffers and preserve the selected encoding on subsequent saves', async () => {
  const path = '/proj/local.sv';
  const uri = 'file://' + path;
  let disk = { path, uri, text: '// 中文\r\n', encoding: 'gbk', bom: false };
  const env = createMockKernelForEditor(new Map());
  await env.init();
  const writes = [];
  const reads = [];
  await env.root.use(VEditEditorService, {
    openPanelOnStart: false,
    fsIo: {
      async readText(file, independent, encoding) {
        reads.push(encoding);
        return encoding === 'utf-16le' ? { ...disk, encoding, text: '// reinterpret\n' } : disk;
      },
      async writeText(file, text, encoding, bom) {
        writes.push({ text, encoding, bom });
        if (encoding === 'gbk' && text.includes('🧪')) throw new Error('Character not supported');
        disk = { path, uri, text, encoding, bom: encoding === 'utf-8-bom' };
        return { path, uri };
      },
    },
  });
  const editor = env.root.editor;
  await editor.openFile(path);
  editor.updateBuffer(uri, '// 中文🧪\r\n');
  const change = (mode, encoding) => env.root.command.executeCommand('editor.encoding', mode, encoding, uri);
  await change('Reopen', 'utf-16le');
  assert.deepEqual(reads, [undefined], 'dirty buffers must block a re-decode before reading');
  assert.equal(editor.getDocumentText(uri), '// 中文🧪\r\n');
  await assert.rejects(editor.saveDocument(uri), /not supported/);
  assert.equal(editor.getDocumentState(uri).isDirty, true);
  assert.equal(disk.text, '// 中文\r\n');
  await change('Save', 'utf-8-bom');
  assert.deepEqual(reads, [undefined, 'gbk', 'gbk']);
  assert.equal(disk.text, '// 中文🧪\r\n');
  assert.equal(editor.getDocumentState(uri).isDirty, false);
  editor.updateBuffer(uri, '// changed\r\n');
  await editor.saveDocument(uri);
  assert.equal(reads.at(-1), 'utf-8-bom');
  assert.deepEqual(writes.at(-1), { text: '// changed\r\n', encoding: 'utf-8-bom', bom: true });
  disk = { ...disk, bom: false };
  await assert.rejects(editor.saveDocument(uri), /changed on disk/);
  await change('Reopen', 'utf-16le');
  assert.equal(editor.getDocumentText(uri), '// reinterpret\n');
  assert.equal(editor.getDocumentState(uri).isDirty, false);
  await env.root.fiber.dispose();
});

test('format uses active indentation options, preserves CRLF and does not duplicate final newline', async () => {
  const path = '/proj/layout.sv';
  const env = createMockKernelForEditor(new Map([[path, 'module m;\r\nwire x;\r\nendmodule\r\n']]));
  await env.init();
  const options = { tabSize: 8, insertSpaces: false };
  const requests = [];
  env.root.lsp.registerLanguageServer({
    id: 'mock-layout', languageIds: ['systemverilog'], notify() {},
    async request(method, params) {
      if (method !== 'textDocument/formatting') return;
      requests.push(params.options);
      return [{
        range: { start: { line: 0, character: 0 }, end: { line: 2, character: 9 } },
        newText: 'module m;\n\twire x;  // alignment\nendmodule\n',
      }];
    },
  });
  await env.root.use(VEditEditorService, { openPanelOnStart: false });
  await env.root.editor.openFile(path);
  env.root.editor.surface = { indentOptions: () => options, dispose() {} };
  await env.root.command.executeCommand('editor.format');
  assert.deepEqual(requests, [options]);
  assert.equal(env.root.editor.getDocumentText(path), 'module m;\r\n\twire x;  // alignment\r\nendmodule\r\n');
  await env.root.fiber.dispose();
});

test('format rejects delayed edits for a closed and reopened document even when versions match', async () => {
  const path = '/proj/reopened.sv';
  const files = new Map([[path, 'module m; endmodule']]);
  const env = createMockKernelForEditor(files);
  await env.init();
  const pending = Promise.withResolvers();
  env.root.lsp.registerLanguageServer({
    id: 'mock-format', languageIds: ['systemverilog'], notify() {},
    request: () => pending.promise,
  });
  await env.root.use(VEditEditorService, { openPanelOnStart: false });
  await env.root.editor.openFile(path);
  const action = env.root.command.executeCommand('editor.format');
  env.root.editor.closeDocument(path);
  files.set(path, 'module newer; endmodule');
  await env.root.editor.openFile(path);
  pending.resolve([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } }, newText: 'stale' }]);
  assert.deepEqual(await action, []);
  assert.equal(env.root.editor.getDocumentText(path), files.get(path));
  await env.root.fiber.dispose();
});

test('provider refresh preserves each language server, ignores stale revisions and removes waived diagnostics', async () => {
  const path = '/proj/两层.sv';
  const env = createMockKernelForEditor(new Map([[path, 'module top; endmodule']]));
  await env.init();
  await env.root.use(VEditEditorService);
  const editor = env.root.editor;
  const { uri } = await editor.openFile(path);
  const span = createSourceSpan1Based({ file: path, start_line: 1, start_col: 8, end_line: 1, end_col: 11 });
  const item = { providerId: 'rules', span, severity: 'Error', message: 'bad module', rule_id: 'M1' };
  const range = { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } };
  env.root.diagnostics.queryDiagnostics = async ({ offset }) =>
    ({ total: 2, items: offset ? [item] : [{ ...item, message: 'ignored', waived_by: 'W1' }] });
  const push = (id, diagnostics, version = 1) => env.root.lsp.pushNotification(
    id, ['systemverilog'], 'textDocument/publishDiagnostics', { uri, diagnostics, version });
  push('lint', [{ range, message: 'lint warning', severity: 2 }]);
  push('types', [{ range, message: 'type info', severity: 3 }]);
  env.root.emit('analysis/revisionChanged', { providerId: 'rules', revision: 2 });
  await new Promise(resolve => setImmediate(resolve));
  const messages = () => editor.getDiagnosticsForUri(uri).map(d => d.message).sort();
  assert.deepEqual(messages(), ['bad module', 'lint warning', 'type info']);
  push('lint', []);
  editor.updateBuffer(uri, 'module top; endmodule\n');
  push('types', [], 1);
  assert.deepEqual(messages(), ['bad module', 'type info']);
  push('types', [], 2);
  assert.deepEqual(messages(), ['bad module']);
  await env.root.fiber.dispose();
});

test('module boundaries ignore fake declarations and multiline comments', async () => {
  const { modules } = await import('../dist/problems.js');
  const code = [
    '// module wrong;', 'module automatic top;', '  string name = "endmodule";', 'endmodule',
    '/* module ignore;', 'endmodule */', 'module leaf;', 'endmodule',
  ].join('\n');
  assert.deepEqual(modules(code), [{ name: 'top', first: 1, last: 3 }, { name: 'leaf', first: 6, last: 7 }]);
});

test('jump history follows actual target ranges and failed opens do not consume forward entries', async () => {
  const files = new Map([['/proj/a.sv', 'module a; endmodule'], ['/proj/b.sv', 'module b; endmodule']]);
  const env = createMockKernelForEditor(files);
  await env.init();
  await env.root.use(VEditEditorService);
  const editor = env.root.editor;
  const jump = file => editor.openSpan(createSourceSpan1Based({
    file, start_line: 1, start_col: 8, end_line: 1, end_col: 9,
  }));
  await jump('/proj/a.sv');
  await jump('/proj/b.sv');
  await env.root.command.executeCommand('editor.back');
  assert.equal(editor.activeUri, 'file:///proj/a.sv');
  await assert.rejects(jump('/proj/missing.sv'));
  await env.root.command.executeCommand('editor.forward');
  assert.equal(editor.activeUri, 'file:///proj/b.sv');
  assert.equal(editor.getDocumentState('/proj/b.sv').activeRange.start.character, 7);
  await env.root.fiber.dispose();
});

test('split views share dirty documents and publish actual focus changes, including revisited files', async () => {
  const env = createMockKernelForEditor(new Map([['/a.sv', 'a'], ['/b.sv', 'b']]));
  await env.init();
  const { root } = env;
  await root.use(VEditEditorService, { openPanelOnStart: false });
  const changes = [];
  root.on('editor/activeDocumentChanged', doc => changes.push(doc?.path));
  const editor = root.editor;
  await editor.openFile('/a.sv');
  await editor.openFile('/b.sv');
  await editor.openFile('/a.sv');
  await root.command.executeCommand('editor.splitRight');
  editor.updateBuffer('/a.sv', 'dirty');
  await root.command.executeCommand('editor.close');
  assert.equal(editor.getOpenDocuments().length, 2);
  assert.equal(editor.getActiveDocument().isDirty, true);
  assert.equal(editor.getDocumentText('/a.sv'), 'dirty');
  editor.closeDocument('/a.sv');
  editor.closeDocument('/b.sv');
  assert.deepEqual(changes, ['/a.sv', '/b.sv', '/a.sv', '/b.sv', undefined]);
  await root.fiber.dispose();
});

test('quick tracing skips the results panel, records history and never steals focus from a newer request', async t => {
  const env = createMockKernelForEditor(new Map([
    ['/proj/top.sv', 'module top; wire a; endmodule'],
    ['/proj/leaf.sv', 'module leaf;\nassign y = ~a;\nendmodule'],
  ]));
  const { root } = env;
  t.after(() => root.fiber.dispose());
  await env.init();
  const span = createSourceSpan1Based({ file: '/proj/leaf.sv', start_line: 2, start_col: 8, end_line: 2, end_col: 14 });
  const edge = { from: 'top.u.a', to: 'top.u.y', kind: 'CombAssign', span };
  const single = { edges: [edge], instancePaths: ['top'], truncated: false };
  let response = single;
  const requests = [];
  await root.use(class extends Service {
    constructor(ctx) { super(ctx, 'hierarchy'); }
    getActiveInstance() {}
    traceSignal(q) { requests.push(q); return response; }
  });
  await root.use(VEditEditorService, { openPanelOnStart: false });
  const start = { line: 0, character: 17 };
  await root.editor.openSpan(createLspRange0Based({ uri: 'file:///proj/top.sv', start, end: start }));
  const run = name => root.command.executeCommand('editor.' + name);
  await run('loads');
  assert.equal(requests[0].mode, 'navigate');
  assert.equal(root.editor.getActiveDocument().path, '/proj/leaf.sv');
  assert.deepEqual(root.editor.getActiveDocument().activeRange.start, { line: 1, character: 7 });
  assert.equal(env.panels.has('vp-vedit-results'), false);
  await run('back');
  assert.equal(root.editor.getActiveDocument().path, '/proj/top.sv');
  assert.deepEqual(root.editor.getActiveDocument().activeRange.start, start);

  let release;
  response = new Promise(resolve => { release = resolve; });
  const pending = run('drivers');
  const graph = { title: 'Load Tree', nodes: [], edges: [] };
  response = { ...single, graph };
  let shown;
  root.command.registerCommand({ id: 'schematic.renderSubgraph', handler: g => { shown = g; } });
  await run('loadTree');
  assert.equal(requests.at(-1).mode, 'tree');
  assert.deepEqual(shown, graph);
  release(single);
  await pending;
  assert.equal(root.editor.getActiveDocument().path, '/proj/top.sv');
  response = { ...single, edges: [edge, { ...edge, to: 'top.u.other' }] };
  await run('loads');
  assert.equal(env.panels.has('vp-vedit-results'), true);
  assert.equal(root.editor.getActiveDocument().path, '/proj/top.sv');
});

test('LSP completion flushes unsaved text first and rejects stale document or server replies', async t => {
  const files = new Map([['/proj/a.sv', 'module a;'], ['/proj/b.py', 'b']]);
  const env = createMockKernelForEditor(files);
  await env.init();
  t.after(() => env.root.fiber.dispose());
  await env.root.use(VEditEditorService, { largeFileLineThreshold: 1, defaultLargeFileDebounceMs: 1000 });
  const { editor, command, lsp } = env.root;
  const { uri } = await editor.openFile('/proj/a.sv');
  const position = { line: 1, character: '/*中😀*/ a.'.length };
  const complete = context => command.executeCommand('editor.completion', position, context);
  assert.equal(await complete(), undefined);

  const calls = [];
  let reply = [{ label: 'port' }];
  const server = {
    id: 'sv', languageIds: ['systemverilog'], triggerCharacters: ['.'],
    request(method, params) { calls.push({ method, params }); return Promise.resolve(reply); },
    notify(method, params) { calls.push({ method, params }); },
  };
  const off = lsp.registerLanguageServer(server);
  env.root.emit('lsp/serverRegistered', server);
  const text = 'module a;\n/*中😀*/ a.';
  editor.updateBuffer(uri, text);
  assert.deepEqual(calls.map(c => c.method), ['textDocument/didOpen']);
  const context = { triggerKind: 2, triggerCharacter: '.' };
  assert.deepEqual(await complete(context), reply);
  assert.deepEqual(calls.slice(1), [
    { method: 'textDocument/didChange', params: { textDocument: { uri, version: 2 }, contentChanges: [{ text }] } },
    { method: 'textDocument/completion', params: { textDocument: { uri }, position, context } },
  ]);
  await complete();
  assert.deepEqual(calls.at(-1).params.context, { triggerKind: 1 });

  for (const change of [
    () => editor.updateBuffer(uri, text + 'p'),
    () => editor.openFile('/proj/b.py'),
    () => { off(); env.root.emit('lsp/serverUnregistered', server); },
  ]) {
    await editor.openFile(uri);
    const pending = Promise.withResolvers();
    reply = pending.promise;
    const result = complete();
    assert.equal(calls.at(-1).method, 'textDocument/completion');
    await change();
    pending.resolve([{ label: 'obsolete' }]);
    assert.equal(await result, undefined);
  }
});
