import type { Context } from 'cordis';
import { diffArrays } from 'diff';
import type { editor, languages } from 'monaco-editor/esm/vs/editor/editor.api.js';
import type { EditorPanelRenderModel } from './renderer.js';

interface LineCommit {
  line: number;
  short_hash: string;
  author: string;
  time: number;
  subject: string;
}

// Map the editor's one-based lines back to disk once per dirty version. Zero
// denotes inserted/replaced text. Decline expensive or ambiguous mappings.
function savedLines(panel: EditorPanelRenderModel) {
  const { savedText, activeText, activeDoc } = panel;
  if (savedText === undefined || savedText.length + activeText.length > 1024 * 1024 ||
      !activeDoc || activeDoc.lineCount > 20_000) return;
  const original = savedText.split(/\r?\n/, 20_001);
  if (original.length > 20_000) return;
  const parts = diffArrays(original, activeText.split(/\r?\n/),
    { timeout: 8, maxEditLength: 128 });
  if (!parts) return;
  const result = new Uint32Array(activeDoc.lineCount + 1);
  let before = 1, after = 1;
  for (const part of parts) {
    if (part.added) after += part.count;
    else if (part.removed) before += part.count;
    else for (let i = 0; i < part.count; i++) result[after++] = before++;
  }
  return result;
}

// Commit metadata is untrusted. Render it literally, including links and images.
function literal(text: string) {
  return text.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/[!-/:-@\[-`{-~]/g, c => '&#' + c.charCodeAt(0) + ';');
}

function describe(line: number, entry: LineCommit) {
  if (/^0+$/.test(entry.short_hash)) return `**Uncommitted changes** · L${line}`;
  const date = new Date(entry.time * 1000);
  const time = Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
  return `**${literal(entry.author)}** · ${time} · \`${entry.short_hash}\` · L${line}\n\n${literal(entry.subject)}`;
}

/** An independent Monaco provider lets diagnostics and LSP hover render while Git runs. */
export function registerLineHistory(api: Pick<typeof languages, 'registerHoverProvider'>, ctx: Context,
  editor: editor.ICodeEditor, current: () => EditorPanelRenderModel | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let mapping: { version: number; lines?: Uint32Array } | undefined;
  let cache: { expires: number; entries: LineCommit[] | null } | undefined;
  let pending: Promise<void> | undefined;
  function invalidate() {
    clearTimeout(timer);
    generation++;
    mapping = cache = undefined;
  }
  const off = ctx.on('vcs/statusChanged', invalidate);
  const saved = ctx.on('editor/bufferDirty', event => {
    if (event.uri === current()?.activeDoc?.uri) invalidate();
  });
  const switched = editor.onDidChangeModel(invalidate);
  const edited = editor.onDidChangeModelContent(invalidate);
  const selected = editor.onDidChangeCursorSelection(event => {
    clearTimeout(timer);
    const s = event.selection;
    if (s.isEmpty() || s.startLineNumber !== s.endLineNumber || event.secondarySelections.length ||
        (event.source !== 'mouse' && event.source !== 'keyboard')) return;
    timer = setTimeout(() => {
      if (current()?.focused && editor.hasTextFocus()) {
        editor.trigger('vedit', 'editor.action.showHover', { focus: 'noAutoFocus' });
      }
    }, 350);
  });

  const provider = api.registerHoverProvider('*', {
    async provideHover(model, pos, token) {
      const panel = current();
      const doc = panel?.activeDoc;
      const line = pos.lineNumber;
      const id = generation;
      const relevant = () => {
        const selection = editor.getSelection();
        return id === generation && !token.isCancellationRequested && current()?.focused &&
          model === editor.getModel() && selection && line >= selection.startLineNumber &&
          line <= selection.endLineNumber && !(line === selection.endLineNumber &&
            selection.endColumn === 1 && selection.startLineNumber !== line);
      };
      if (!panel || !doc || !doc.path.startsWith('/') || !relevant()) return;
      // Monaco adds an empty cursor line after the last newline. Git has no
      // corresponding line, and querying it can fail an otherwise valid window.
      if (line === doc.lineCount && (!panel.activeText || panel.activeText.endsWith('\n'))) return;
      let diskLine = line;
      if (doc.isDirty) {
        if (mapping?.version !== doc.version) mapping = { version: doc.version, lines: savedLines(panel) };
        if (!mapping.lines) return { contents: [{ value: 'Save to see line history.' }] };
        diskLine = mapping.lines[line]!;
        if (!diskLine) return { contents: [{ value: `**Unsaved changes** · L${line}` }] };
      }
      // Monaco already delays pointer hovers. Serialize misses so a slow query
      // never builds a backlog, and recheck cancellation before any follow-up.
      while (pending) {
        await pending;
        if (!relevant()) return;
      }
      const find = () => cache?.entries?.find(entry => entry.line === diskLine);
      if (!cache || cache.expires < Date.now() || (cache.entries && !find())) {
        cache = undefined;
        const params = { active_file: doc.path, line: diskLine };
        pending = ctx.transport.request<typeof params, LineCommit[] | null>('host/vcs.blame', params)
          .then(entries => {
            if (id === generation && (entries === null || Array.isArray(entries))) {
              cache = { entries, expires: Date.now() + 15_000 };
            }
          }).catch(() => {}).finally(() => { pending = undefined; });
        await pending;
      }
      const entry = find();
      if (entry && relevant()) return { contents: [{ value: describe(line, entry) }] };
    },
  });
  return { dispose() {
    invalidate();
    off(); saved(); switched.dispose(); edited.dispose(); selected.dispose(); provider.dispose();
  } };
}
