import type { Context } from 'cordis';
import type { LspRange0Based, LspDiagnosticItem } from '@vplatform/contracts';
import { monaco as m, options, grammarReady, setWorkspaceDefines } from './languages.js';
import { boundKey } from './shortcuts.js';
import { createSearch } from './find.js';
import type { EditorPanelCallbacks, EditorPanelRenderModel } from './renderer.js';

const encodings = ['utf-8', 'utf-8-bom', 'gbk', 'gb18030', 'utf-16le', 'utf-16be'];
const range = (r: LspDiagnosticItem['range']) => new m.Range(
  r.start.line + 1, r.start.character + 1, r.end.line + 1, r.end.character + 1);

export function createSurface(ctx: Context, container: HTMLElement, callbacks: EditorPanelCallbacks,
  cursorChanged: () => void, models: Map<string, m.editor.ITextModel>) {
  const host = container.querySelector<HTMLElement>('.vp-vedit-body')!;
  host.replaceChildren();
  host.classList.add('vp-monaco');
  const area = document.createElement('div');
  area.className = 'vp-code';
  const status = document.createElement('div');
  status.className = 'vp-editor-status';
  const location = document.createElement('span');
  const editor = m.editor.create(area, {
    ...options(), contextmenu: false, model: null, glyphMargin: true,
    multiCursorModifier: 'alt', renderValidationDecorations: 'on', inlineSuggest: { enabled: true },
  });
  host.append(area, status);
  const views = new Map<string, m.editor.ICodeEditorViewState>();
  let uri = '';
  let applying = false;
  let active: EditorPanelRenderModel | undefined;
  let lastRange: LspRange0Based | undefined;
  const report = (error: unknown) => ctx.get('activity')?.failure('VEdit', 'Editor action failed', error);
  void grammarReady.catch(report);
  setWorkspaceDefines(ctx.get('workspace')?.getActiveSnapshot()?.defines);
  const off = ctx.on('workspace/snapshotChanged', snap => setWorkspaceDefines(snap.defines));
  function command(id: string, ...args: unknown[]) {
    void ctx.command.executeCommand(id, ...args).catch(report);
  }
  const find = createSearch(host, editor, (before, after) => command('editor.compare', {
    title: 'Replace preview', left: { title: uri, text: before }, right: { title: 'After replacement', text: after },
  }), ctx.transport);
  const jumps = editor.createDecorationsCollection();
  const markers = editor.createDecorationsCollection();
  const extra = editor.createDecorationsCollection();
  const problems = document.createElement('button');
  problems.onclick = () => command('editor.problems');
  const makeSelect = (title: string, choices: string[], action: (value: string) => void) => {
    const control = document.createElement('select');
    control.title = title;
    control.setAttribute('aria-label', title);
    control.add(new Option(title, ''));
    for (const choice of choices) control.add(new Option(choice, choice));
    control.onchange = () => {
      const value = control.value;
      control.selectedIndex = 0;
      if (value) action(value);
    };
    return control;
  };
  function position() {
    const pos = editor.getPosition();
    return pos ? { line: pos.lineNumber - 1, character: pos.column - 1 } : undefined;
  }
  function indentOptions() {
    const model = editor.getModel();
    const { tabSize = 4, insertSpaces = true } = model?.getOptions() ?? {};
    return { tabSize, insertSpaces };
  }
  const indent = makeSelect('Indentation', [
    'Detect', 'Use spaces', 'Use tabs', ...Array.from({length: 16}, (_, i) => 'Width ' + (i + 1)),
    'Convert to spaces', 'Convert to tabs',
  ], value => {
    const model = editor.getModel()!;
    if (value === 'Detect') model.detectIndentation(true, 4);
    else if (value.startsWith('Width')) {
      // detectIndentation stores a numeric indentSize, independent of tabSize.
      // Change both so Tab, Enter and LSP formatting use the same width.
      const tabSize = Number(value.slice(6));
      model.updateOptions({ tabSize, indentSize: tabSize });
    }
    else {
      const insertSpaces = value.endsWith('spaces');
      if (value.startsWith('Convert')) {
        action(insertSpaces ? 'editor.action.indentationToSpaces' : 'editor.action.indentationToTabs');
      }
      model.updateOptions({ insertSpaces });
    }
    try { localStorage.setItem('vplatform.editor.indent', JSON.stringify(value === 'Detect' ? null : indentOptions())); }
    catch { /* In-memory settings still work. */ }
    updateStatus();
  });
  const eol = makeSelect('Line endings', ['LF', 'CRLF'], value => {
    editor.pushUndoStop();
    editor.getModel()?.pushEOL(value === 'LF' ? m.editor.EndOfLineSequence.LF : m.editor.EndOfLineSequence.CRLF);
    editor.pushUndoStop();
    updateStatus();
  });
  const encoding = makeSelect('Encoding', ['Reopen', 'Save'].flatMap(mode =>
    encodings.map(enc => mode + ' as ' + enc.toUpperCase())), value => {
      const [mode, enc] = value.split(' as ');
      command('editor.encoding', mode, enc!.toLowerCase(), uri);
    });
  const language = document.createElement('span');
  status.append(problems, location, indent, encoding, eol, language);
  function updateStatus() {
    const model = editor.getModel();
    const pos = editor.getPosition();
    if (!model || !pos) return;
    const selections = editor.getSelections() ?? [];
    const count = selections.reduce((sum, s) => sum + model.getValueLengthInRange(s), 0);
    location.textContent = 'Ln ' + pos.lineNumber + ', Col ' + pos.column +
      (count ? ' · ' + count + ' selected' : '') + (selections.length > 1 ? ' · ' + selections.length + ' cursors' : '');
    const opts = indentOptions();
    indent.options[0]!.text = (opts.insertSpaces ? 'Spaces' : 'Tab') + ' · ' + opts.tabSize;
    eol.options[0]!.text = model.getEOL() === '\n' ? 'LF' : 'CRLF';
    language.textContent = model.getLanguageId();
  }
  editor.onDidChangeModelOptions(updateStatus);
  function reveal(target: LspRange0Based, highlight = true) {
    const model = editor.getModel();
    if (!model || target.uri !== uri) return;
    const selection = model.validateRange(range(target));
    const start = selection.getStartPosition();
    const word = selection.isEmpty() ? model.getWordAtPosition(start) : null;
    const mark = word ? new m.Range(start.lineNumber, word.startColumn, start.lineNumber, word.endColumn) : selection;
    editor.focus();
    editor.setPosition(start);
    editor.revealRangeInCenter(mark, m.editor.ScrollType.Immediate);
    jumps.set(highlight ? [
      { range: mark, options: { className: 'vp-jump-line', isWholeLine: true } },
      { range: mark, options: { className: 'vp-jump-target', overviewRuler: {
        color: '#e9ac24', position: m.editor.OverviewRulerLane.Full } } },
    ] : []);
    lastRange = target;
  }
  function action(id: string) {
    if (!editor.getModel()) return;
    editor.focus();
    if (id === 'find' || id === 'replace') return find.open(id === 'replace');
    if (id === 'lineEnds' || id === 'lastColumn') {
      const model = editor.getModel()!;
      const rows = new Set<number>();
      for (const s of editor.getSelections() ?? []) {
        const end = s.endLineNumber - (s.endColumn === 1 && s.startLineNumber !== s.endLineNumber ? 1 : 0);
        for (let i = s.startLineNumber; i <= end; i++) rows.add(i);
      }
      const lines = [...rows].filter(line => id !== 'lastColumn' || model.getLineLength(line));
      if (!lines.length) return;
      editor.setSelections(lines.map(line => {
        const col = model.getLineMaxColumn(line);
        const length = id === 'lastColumn' ? [...model.getLineContent(line)].at(-1)?.length ?? 0 : 0;
        return new m.Selection(line, col - length, line, col);
      }));
      return;
    }
    const alias: Record<string, string> = { cut: 'editor.action.clipboardCutAction', copy: 'editor.action.clipboardCopyAction',
      paste: 'editor.action.clipboardPasteAction', selectAll: 'editor.action.selectAll' };
    editor.trigger('vedit', alias[id] ?? id, null);
  }
  const bindings: Record<string, () => void> = {
    'Ctrl+f': () => action('find'), 'Ctrl+h': () => action('replace'),
    'Ctrl+s': () => callbacks.onSaveDoc(uri), 'Alt+Shift+i': () => action('lineEnds'),
    'Alt+Shift+end': () => action('lastColumn'), 'Alt+Shift+f': () => callbacks.onFormatDoc?.(),
    'f12': () => callbacks.onGotoDefinition?.(position()), 'Shift+f12': () => callbacks.onFindReferences?.(position()),
    'f8': () => callbacks.onNavigateDiagnostic?.(true), 'Shift+f8': () => callbacks.onNavigateDiagnostic?.(false),
    'Alt+arrowleft': () => command('editor.back'), 'Alt+arrowright': () => command('editor.forward'),
    'Alt+Shift+d': () => command('editor.drivers'), 'Alt+Shift+l': () => command('editor.loads'),
  };
  host.addEventListener('keydown', event => {
    if (event.isComposing || !editor.hasTextFocus()) return;
    const key = boundKey(event);
    if (!key) { event.preventDefault(); event.stopPropagation(); return; }
    let run = bindings[key];
    if (find.visible && key === 'escape') run = find.close;
    if (key === 'f3' || key === 'Shift+f3') run = () => find.move(event.shiftKey ? -1 : 1);
    if (run) { event.preventDefault(); event.stopPropagation(); run(); }
  }, true);
  editor.onMouseDown(e => {
    if (e.target.position && (e.event.ctrlKey || e.event.metaKey) && e.event.leftButton) {
      callbacks.onGotoDefinition?.({ line: e.target.position.lineNumber - 1, character: e.target.position.column - 1 });
    }
  });
  // Capture the native event before Monaco or the shell suppresses the browser menu.
  const contextMenu = (event: MouseEvent) => {
    const pos = editor.getTargetAtClientPoint(event.clientX, event.clientY)?.position ?? editor.getPosition();
    const model = editor.getModel();
    if (!pos || !model) return;
    event.preventDefault();
    event.stopPropagation();
    editor.focus();
    if (!editor.getSelection()?.containsPosition(pos)) editor.setPosition(pos);
    const selectedText = model.getValueInRange(editor.getSelection()!);
    callbacks.onEditorContextMenu?.({ x: event.clientX, y: event.clientY }, {
      line: pos.lineNumber - 1, character: pos.column - 1, selectedText,
      wordAtCursor: selectedText || model.getWordAtPosition(pos)?.word || '', hasSelection: !!selectedText,
    });
  };
  area.addEventListener('contextmenu', contextMenu, true);
  let completion: { model: m.editor.ITextModel; pos: m.Position; text: string } | undefined;
  const inline = m.languages.registerInlineCompletionsProvider('*', {
    provideInlineCompletions(model, pos) {
      if (completion?.model !== model || !completion.pos.equals(pos)) return;
      return { items: [{ insertText: completion.text, range: m.Range.fromPositions(pos) }] };
    },
    freeInlineCompletions() {},
  });
  let generation = 0;
  function cancel() { generation++; completion = undefined; }
  async function trigger() {
    const model = editor.getModel();
    const pos = editor.getPosition();
    if (!model || !pos || !editor.getSelection()?.isEmpty()) return false;
    editor.focus();
    const id = ++generation;
    const text = model.getValue();
    const offset = model.getOffsetAt(pos);
    const value = await callbacks.onInlineCompletion?.(text.slice(0, offset), text.slice(offset));
    if (!value || id !== generation || editor.getModel() !== model) return false;
    completion = { model, pos, text: value };
    action('editor.action.inlineSuggest.trigger');
    return true;
  }
  type Completion = { label: string; insertText?: string; insertTextFormat?: number; detail?: string; kind?: number };
  const kinds = m.languages.CompletionItemKind;
  const completionKinds: Record<number, m.languages.CompletionItemKind> = {
    5: kinds.Field, 6: kinds.Variable, 7: kinds.Class, 9: kinds.Module, 14: kinds.Keyword, 21: kinds.Constant,
  };
  const suggestions = m.languages.registerCompletionItemProvider('*', {
    triggerCharacters: ['.', ':'],
    async provideCompletionItems(model, pos, _context, token) {
      if (!active?.focused || model !== editor.getModel() || !ctx.lsp.getActiveServer(model.getLanguageId())) return;
      const response = await ctx.command.executeCommand<Completion[] | { items: Completion[] }>('editor.completion',
        { line: pos.lineNumber - 1, character: pos.column - 1 }).catch(() => undefined);
      const items = Array.isArray(response) ? response : response?.items;
      if (token.isCancellationRequested || !Array.isArray(items) || editor.getModel() !== model) return;
      const word = model.getWordUntilPosition(pos);
      return { suggestions: items.map(item => ({
        label: item.label, detail: item.detail, insertText: item.insertText ?? item.label,
        insertTextRules: item.insertTextFormat === 2 ? m.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
        kind: completionKinds[item.kind ?? 0] ?? kinds.Text,
        range: new m.Range(pos.lineNumber, word.startColumn, pos.lineNumber, pos.column),
      })) };
    },
  });
  const hover = m.languages.registerHoverProvider('*', {
    async provideHover(model, pos, token) {
      if (!active?.focused || model !== editor.getModel() || !ctx.lsp.getActiveServer(model.getLanguageId())) return;
      const response = await ctx.command.executeCommand<{ contents?: unknown }>('editor.hover',
        { line: pos.lineNumber - 1, character: pos.column - 1 }).catch(() => undefined);
      if (token.isCancellationRequested || !response?.contents) return;
      const values = Array.isArray(response.contents) ? response.contents : [response.contents];
      return { contents: values.map(v => ({ value: typeof v === 'string' ? v : String(v?.value ?? '') })) };
    },
  });
  editor.onDidChangeCursorSelection(event => {
    if (event.source === 'code.jump') {
      jumps.set([{ range: event.selection, options: { className: 'vp-jump-line', isWholeLine: true } }]);
    }
    cancel();
    updateStatus();
    if (!applying) cursorChanged();
  });
  editor.onDidChangeModelContent(() => {
    if (applying || active?.focused === false) return;
    cancel();
    jumps.clear();
    callbacks.onEditDoc(uri, editor.getValue());
  });
  function render(panel: EditorPanelRenderModel) {
    const doc = panel.activeDoc;
    const previous = active;
    active = panel;
    const switched = uri !== doc?.uri;
    if (switched && uri) {
      const saved = editor.saveViewState();
      if (saved) views.set(uri, saved);
    }
    applying = true;
    try {
      uri = doc?.uri ?? '';
      if (!doc) editor.setModel(null);
      for (const key of views.keys()) {
        if (!panel.openDocs.some(d => d.uri === key)) views.delete(key);
      }
      if (!doc) return;
      let model = models.get(uri);
      if (!model) {
        model = m.editor.createModel(panel.activeText, doc.languageId, m.Uri.file(doc.path));
        models.set(uri, model);
        let pref;
        try { pref = JSON.parse(localStorage.getItem('vplatform.editor.indent') ?? 'null'); } catch { /* optional */ }
        if (pref && Number.isInteger(pref.tabSize) && pref.tabSize >= 1 && pref.tabSize <= 16 &&
            typeof pref.insertSpaces === 'boolean') {
          model.updateOptions({ tabSize: pref.tabSize, indentSize: pref.tabSize, insertSpaces: pref.insertSpaces });
        }
        else model.detectIndentation(true, 4);
      }
      if (switched) {
        editor.setModel(model);
        if (views.has(uri)) editor.restoreViewState(views.get(uri)!);
        if (panel.focused) editor.focus();
      }
      if (model.getValue() !== panel.activeText) {
        model.pushStackElement();
        const eol = panel.activeText.match(/\r?\n/)?.[0];
        if (eol && model.getEOL() !== eol) {
          model.pushEOL(eol === '\n' ? m.editor.EndOfLineSequence.LF : m.editor.EndOfLineSequence.CRLF);
        }
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text: panel.activeText }], () => null);
        model.pushStackElement();
      }
      if (switched || previous?.diagnostics !== panel.diagnostics) {
        const severity = [m.MarkerSeverity.Info, m.MarkerSeverity.Error, m.MarkerSeverity.Warning, m.MarkerSeverity.Info, m.MarkerSeverity.Hint];
        m.editor.setModelMarkers(model, 'vedit', panel.diagnostics.map(d => {
          const r = model.validateRange(range(d.range));
          return { ...r, severity: severity[d.severity ?? 3]!, message: d.message, source: d.source,
            code: d.code === undefined ? undefined : String(d.code) };
        }));
        const levels = new Map<number, number>();
        for (const d of panel.diagnostics) {
          const line = d.range.start.line + 1;
          levels.set(line, Math.min(levels.get(line) ?? 3, d.severity ?? 3));
        }
        markers.set([...levels].map(([line, sev]) => ({
          range: new m.Range(line, 1, line, 1), options: { glyphMarginClassName: 'vp-problem-dot vp-problem-level-' + sev },
        })));
        problems.textContent = 'Problems · ' + panel.diagnostics.length;
      }
      extra.set(panel.decorations.map(d => ({ range: range(d.range), options: {
        className: d.className, hoverMessage: d.hoverMessage ? { value: d.hoverMessage } : undefined,
      } })));
      if (panel.focused && doc.activeRange && doc.activeRange !== lastRange) reveal(doc.activeRange, panel.highlight);
      encoding.options[0]!.text = (panel.encoding ?? 'utf-8').toUpperCase();
      updateStatus();
    } finally { applying = false; }
  }
  return { render, reveal, action, position, indentOptions, trigger, cancel,
    insert(text: string) { editor.focus(); editor.trigger('vedit', 'type', { text }); },
    dispose() {
      off(); suggestions.dispose(); hover.dispose(); inline.dispose(); editor.dispose();
      area.removeEventListener('contextmenu', contextMenu, true);
    },
  };
}
