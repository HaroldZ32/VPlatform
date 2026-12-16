import type { Context } from 'cordis';
import type { LspRange0Based, LspServerRegistration } from '@vplatform/contracts';
import type { editor, IPosition, IRange, IDisposable, languages } from 'monaco-editor/esm/vs/editor/editor.api.js';
import type { EditorPanelCallbacks } from './renderer.js';

type Range = Pick<LspRange0Based, 'start' | 'end'>;
type EditRange = Range | { insert: Range; replace: Range };
interface Defaults {
  editRange?: EditRange;
  insertTextFormat?: number;
  commitCharacters?: string[];
}
interface Item extends Omit<Defaults, 'editRange'> {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: string | { kind: string; value: string };
  sortText?: string;
  filterText?: string;
  preselect?: boolean;
  insertText?: string;
  textEditText?: string;
  textEdit?: { newText: string } & ({ range: Range } | { insert: Range; replace: Range });
  additionalTextEdits?: { range: Range; newText: string }[];
}
type Result = Item[] | { items: Item[]; isIncomplete?: boolean; itemDefaults?: Defaults } | null;

function documentation(doc: Item['documentation']) {
  if (typeof doc === 'string') return doc;
  if (typeof doc?.value !== 'string') return;
  return doc.kind === 'markdown' ? { value: doc.value } : doc.value;
}

function asRange(model: editor.ITextModel, range: Range): IRange | undefined {
  const start = range?.start;
  const end = range?.end;
  if (!start || !end || ![start.line, start.character, end.line, end.character].every(Number.isInteger)) return;
  const result = {
    startLineNumber: start.line + 1, startColumn: start.character + 1,
    endLineNumber: end.line + 1, endColumn: end.character + 1,
  };
  // Don't let Monaco clamp or reverse a malformed edit into a different part of the file.
  return model.validateRange(result).equalsRange(result) ? result : undefined;
}

function completionRange(model: editor.ITextModel, pos: IPosition, edit: EditRange) {
  if (!edit || typeof edit !== 'object') return;
  const single = (range: Range) => {
    const r = asRange(model, range);
    if (r && r.startLineNumber === pos.lineNumber && r.endLineNumber === pos.lineNumber &&
        r.startColumn <= pos.column && pos.column <= r.endColumn) return r;
  };
  if ('start' in edit) return single(edit);
  const insert = single(edit.insert);
  const replace = single(edit.replace);
  if (insert && replace && insert.startColumn === replace.startColumn && insert.endColumn <= replace.endColumn) {
    return { insert, replace };
  }
}

function additionalEdits(model: editor.ITextModel, edits: NonNullable<Item['additionalTextEdits']>, main: IRange) {
  const result: editor.ISingleEditOperation[] = [];
  const ranges = [main];
  for (const edit of edits) {
    const range = asRange(model, edit?.range);
    if (!range || typeof edit.newText !== 'string') return;
    ranges.push(range);
    result.push({ range, text: edit.newText });
  }
  ranges.sort((a, b) => a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn);
  for (let i = 1; i < ranges.length; i++) {
    const a = ranges[i - 1]!, b = ranges[i]!;
    if (a.endLineNumber > b.startLineNumber ||
        (a.endLineNumber === b.startLineNumber && a.endColumn > b.startColumn) ||
        (a.startLineNumber === b.startLineNumber && a.startColumn === b.startColumn)) return;
  }
  return result;
}

// LSP CompletionItemKind starts at 1 and uses a different order from Monaco.
export function registerCompletions(api: typeof languages, ctx: Context, pane: editor.ICodeEditor,
  focused: () => boolean, request: EditorPanelCallbacks['onCompletion']) {
  const k = api.CompletionItemKind;
  const kinds = [k.Text, k.Method, k.Function, k.Constructor, k.Field, k.Variable, k.Class,
    k.Interface, k.Module, k.Property, k.Unit, k.Value, k.Enum, k.Keyword, k.Snippet, k.Color,
    k.File, k.Reference, k.Folder, k.EnumMember, k.Constant, k.Struct, k.Event, k.Operator, k.TypeParameter];

  function convert(raw: Result | undefined, model: editor.ITextModel, pos: IPosition, startColumn: number): languages.CompletionList | undefined {
    const list = Array.isArray(raw) ? { items: raw } : raw;
    if (!Array.isArray(list?.items)) return;
    const defaults = list.itemDefaults;
    const fallback = { startLineNumber: pos.lineNumber, startColumn,
      endLineNumber: pos.lineNumber, endColumn: pos.column };
    const suggestions: languages.CompletionItem[] = [];
    for (const item of list.items) {
      if (typeof item?.label !== 'string' || !item.label) continue;
      const edit = item.textEdit;
      if (edit && (typeof edit !== 'object' || ('range' in edit && !edit.range))) continue;
      const source = edit ? ('range' in edit ? edit.range : edit) : defaults?.editRange;
      const range = source ? completionRange(model, pos, source) : fallback;
      const insertText = edit ? edit.newText :
        (defaults?.editRange ? item.textEditText : undefined) ?? item.insertText ?? item.label;
      if (!range || typeof insertText !== 'string') continue;
      const extra = item.additionalTextEdits;
      const additionalTextEdits = Array.isArray(extra)
        ? additionalEdits(model, extra, 'replace' in range ? range.replace : range) : undefined;
      if (extra && !additionalTextEdits) continue;
      suggestions.push({
        label: item.label, kind: kinds[(item.kind ?? 1) - 1] ?? k.Text, detail: item.detail,
        documentation: documentation(item.documentation),
        sortText: typeof item.sortText === 'string' ? item.sortText : undefined,
        filterText: typeof item.filterText === 'string' ? item.filterText : undefined, preselect: item.preselect,
        commitCharacters: item.commitCharacters ?? defaults?.commitCharacters,
        insertText, range, additionalTextEdits,
        insertTextRules: (item.insertTextFormat ?? defaults?.insertTextFormat) === 2
          ? api.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
      });
    }
    return { suggestions, incomplete: list.isIncomplete === true };
  }

  // Monaco caches trigger characters at registration time. Keep the provider scoped to
  // the pane's current language, so word suggestions remain available as a fallback.
  let registration: IDisposable | undefined;
  let server: LspServerRegistration | undefined;
  let language: string | undefined;
  function refresh() {
    const id = pane.getModel()?.getLanguageId();
    const next = id ? ctx.lsp.getActiveServer(id) : undefined;
    if (id === language && next === server) return;
    language = id;
    server = next;
    registration?.dispose();
    registration = undefined;
    if (!id || !next || !request) return;
    registration = api.registerCompletionItemProvider(id, {
      triggerCharacters: next.triggerCharacters,
      async provideCompletionItems(model, pos, context, token) {
        const current = () => !token.isCancellationRequested && server === next && focused() && pane.getModel() === model;
        if (!current()) return;
        const version = model.getVersionId();
        const start = model.getWordUntilPosition(pos).startColumn;
        const result = await request({ line: pos.lineNumber - 1, character: pos.column - 1 }, {
          triggerKind: context.triggerKind + 1, triggerCharacter: context.triggerCharacter,
        }).catch(() => undefined);
        if (!current()) return;
        if (model.getVersionId() !== version) {
          // Monaco refilters a pending request as the word grows. Its edit ranges are
          // now stale, so restart at the latest cursor instead of dropping the popup.
          const cursor = pane.getPosition();
          if (cursor?.lineNumber === pos.lineNumber && cursor.column > pos.column &&
              pane.hasTextFocus() && pane.getSelection()?.isEmpty() &&
              model.getWordUntilPosition(cursor).startColumn === start) {
            pane.trigger('vedit', 'editor.action.triggerSuggest', { auto: true });
          }
          return;
        }
        return convert(result as Result | undefined, model, pos, start);
      },
    });
  }
  const registered = ctx.on('lsp/serverRegistered', refresh);
  const removed = ctx.on('lsp/serverUnregistered', refresh);
  const modelChanged = pane.onDidChangeModel(refresh);
  const languageChanged = pane.onDidChangeModelLanguage(refresh);
  refresh();
  return { dispose() {
    registered();
    removed();
    modelChanged.dispose();
    languageChanged.dispose();
    server = undefined;
    registration?.dispose();
  } };
}
