import type {
  EditorDecorationSpec,
  EditorDocumentState,
  LspDiagnosticItem,
  LspPosition0Based,
  PatchPreviewRequest,
} from '@vplatform/contracts';
import { preferences } from './preferences.js';
import { createHighlightOverlay } from './highlightOverlay.js';
import { createInlineCompletion } from './inlineCompletion.js';

/**
 * Optional Monaco runtime binding seam. When Monaco is loaded in a browser/Micro-Client
 * renderer, it attaches here without forcing `monaco-editor` into the core kernel or headless tests.
 */
export interface MonacoRuntimeAdapter {
  mount(container: HTMLElement): void;
  setDocument(doc: {
    uri: string;
    languageId: string;
    text: string;
    activeLine0?: number;
    activeChar0?: number;
  }): void;
  setDiagnostics(uri: string, items: ReadonlyArray<LspDiagnosticItem>): void;
  setDecorations(uri: string, items: ReadonlyArray<EditorDecorationSpec>): void;
  onUserEdit(cb: (uri: string, text: string) => void): () => void;
  dispose(): void;
}

export interface EditorPanelRenderModel {
  readonly focused?: boolean;
  readonly encoding?: string;
  readonly highlight?: boolean;
  readonly activeDoc?: EditorDocumentState;
  readonly activeText: string;
  readonly savedText?: string;
  readonly saveError?: string;
  readonly openDocs: ReadonlyArray<EditorDocumentState>;
  readonly diagnostics: ReadonlyArray<LspDiagnosticItem>;
  readonly decorations: ReadonlyArray<EditorDecorationSpec>;
  readonly pendingDiff?: {
    readonly req: PatchPreviewRequest;
    readonly resolve: (decision: 'accepted' | 'rejected') => void;
  };
}

export interface EditorContextMenuInfo {
  readonly line: number;
  readonly character: number;
  readonly selectedText: string;
  readonly wordAtCursor: string;
  readonly hasSelection: boolean;
}

export interface EditorPanelCallbacks {
  surface?: ReturnType<typeof import('./surface.js').createSurface>;
  readonly plainTextOnly?: boolean;
  onDrag?(uri?: string): void;
  onSplit?(): void;
  onSelectDoc(uri: string): void;
  onEditDoc(uri: string, text: string): void;
  onSaveDoc(uri: string): void;
  onCloseDoc(uri: string): void;
  onJumpUpstream(): void;
  onCompletion?(position: LspPosition0Based, context: { triggerKind: number; triggerCharacter?: string }): Promise<unknown>;
  onInlineCompletion?(prefix: string, suffix: string): Promise<string | undefined>;
  onCompletionError?(error: unknown): void;
  onFormatDoc?(): void;
  onGotoDefinition?(pos?: { line: number; character: number }): void;
  onFindReferences?(pos?: { line: number; character: number }): void;
  onNavigateDiagnostic?(forward: boolean): void;
  onEditorContextMenu?(
    pos: { readonly x: number; readonly y: number },
    info: EditorContextMenuInfo,
  ): void;
  onTabContextMenu?(
    pos: { readonly x: number; readonly y: number },
    doc: EditorDocumentState,
    index: number,
    total: number,
  ): void;
}

interface FallbackDomScaffold {
  readonly root: HTMLElement;
  readonly tabs: HTMLElement;
  readonly empty: HTMLElement;
  readonly workspaceArea: HTMLElement;
  readonly breadcrumb: HTMLElement;
  readonly posInfo: HTMLElement;
  readonly langBadge: HTMLElement;
  readonly findBar: HTMLElement;
  readonly findInput: HTMLInputElement;
  readonly findCaseChk: HTMLInputElement;
  readonly findCountEl: HTMLElement;
  readonly diffSlot: HTMLElement;
  readonly saveStatus: HTMLElement;
  readonly inlineCompletion: ReturnType<typeof createInlineCompletion>;
  readonly gutter: HTMLElement;
  readonly highlightPre: HTMLElement;
  readonly highlight: ReturnType<typeof createHighlightOverlay>;
  readonly textarea: HTMLTextAreaElement;
  readonly diagSection: HTMLElement;
  readonly diagHeader: HTMLElement;
  readonly diagList: HTMLElement;
  activeUri?: string;
  activeDoc?: EditorDocumentState;
  activeLang: string;
  openDocs: ReadonlyArray<EditorDocumentState>;
  tabsActiveUri?: string;
  lastScrolledRangeKey?: string;
  gutterLineCount: number;
  gutterActiveLine?: number;
  diagnostics?: ReadonlyArray<LspDiagnosticItem>;
  findOpen: boolean;
  findMatches: number[];
  findMatchIdx: number;
  callbacks: EditorPanelCallbacks;
}

const scaffoldByContainer = new WeakMap<HTMLElement, FallbackDomScaffold>();

export async function triggerFallbackInlineCompletion(container: HTMLElement): Promise<boolean> {
  const scaffold = scaffoldByContainer.get(container);
  if (!scaffold?.activeDoc) return false;
  scaffold.textarea.focus();
  return scaffold.inlineCompletion.trigger();
}

export function cancelFallbackInlineCompletion(container: HTMLElement): void {
  scaffoldByContainer.get(container)?.inlineCompletion.cancel();
}

export function performFallbackEditorEditAction(
  container: HTMLElement | undefined,
  action: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll' | 'find',
): void {
  if (!container) return;
  const s = scaffoldByContainer.get(container);
  if (!s) return;
  if (s.callbacks.surface) return s.callbacks.surface.action(action);
  if (action === 'find') {
    s.findOpen = true;
    s.findBar.style.display = 'flex';
    s.findInput.focus?.();
    s.findInput.select?.();
    updateFindMatches(s, false);
    return;
  }
  s.textarea.focus?.();
  if (action === 'selectAll') {
    s.textarea.select?.();
    return;
  }
  if (action === 'copy') {
    const sel = s.textarea.value.slice(s.textarea.selectionStart ?? 0, s.textarea.selectionEnd ?? 0);
    if (sel && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(sel).catch(() => {});
    } else if (typeof document !== 'undefined') {
      document.execCommand?.('copy');
    }
    return;
  }
  if (action === 'cut') {
    const start = s.textarea.selectionStart ?? 0;
    const end = s.textarea.selectionEnd ?? start;
    const sel = s.textarea.value.slice(start, end);
    if (sel) {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(sel).catch(() => {});
      }
      s.textarea.value = `${s.textarea.value.slice(0, start)}${s.textarea.value.slice(end)}`;
      s.textarea.setSelectionRange?.(start, start);
      s.textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return;
  }
  if (action === 'paste') {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      void navigator.clipboard
        .readText()
        .then((clip) => {
          if (!clip) return;
          insertSnippetInFallbackEditor(container, clip);
        })
        .catch(() => {
          if (typeof document !== 'undefined') document.execCommand?.('paste');
        });
    } else if (typeof document !== 'undefined') {
      document.execCommand?.('paste');
    }
    return;
  }
  if (typeof document !== 'undefined') {
    document.execCommand?.(action);
  }
}

export function insertSnippetInFallbackEditor(
  container: HTMLElement | undefined,
  snippet: string,
): void {
  if (!container) return;
  const s = scaffoldByContainer.get(container);
  if (!s || !s.activeUri) return;
  if (s.callbacks.surface) return s.callbacks.surface.insert(snippet);
  const start = s.textarea.selectionStart ?? s.textarea.value.length;
  const end = s.textarea.selectionEnd ?? start;
  const before = s.textarea.value.slice(0, start);
  const after = s.textarea.value.slice(end);
  s.textarea.value = `${before}${snippet}${after}`;
  const caret = start + snippet.length;
  s.textarea.focus?.();
  s.textarea.setSelectionRange?.(caret, caret);
  s.textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

export function scrollFallbackEditorToPosition(
  container: HTMLElement | undefined,
  line0: number,
  col0 = 0,
): void {
  if (!container) return;
  const s = scaffoldByContainer.get(container);
  if (!s) return;
  scrollTextareaToLine(s, line0, col0);
}

export function getFallbackEditorCursor(
  container: HTMLElement | undefined,
): { line: number; character: number } | undefined {
  if (!container) return undefined;
  const s = scaffoldByContainer.get(container);
  if (!s) return undefined;
  const pos = computeCursorLineCol(s.textarea.value, s.textarea.selectionStart ?? 0);
  return { line: pos.line - 1, character: pos.col - 1 };
}

function extractWordAtOffset(text: string, offset: number): string {
  const safe = Math.max(0, Math.min(offset, text.length));
  const isWord = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
  let start = safe;
  while (start > 0 && isWord(text[start - 1] ?? '')) start -= 1;
  let end = safe;
  while (end < text.length && isWord(text[end] ?? '')) end += 1;
  return text.slice(start, end);
}

function computeCursorLineCol(text: string, offset: number): { line: number; col: number } {
  const safe = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < safe; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNl = i;
    }
  }
  return { line, col: safe - lastNl };
}

function offsetForLineCol(text: string, line0: number, col0: number): number {
  let curLine = 0;
  let idx = 0;
  while (curLine < line0 && idx < text.length) {
    const nl = text.indexOf('\n', idx);
    if (nl === -1) return text.length;
    idx = nl + 1;
    curLine += 1;
  }
  const nextNl = text.indexOf('\n', idx);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  return Math.min(idx + Math.max(0, col0), lineEnd);
}

function scrollTextareaToLine(s: FallbackDomScaffold, line0: number, col0 = 0): void {
  const targetOffset = offsetForLineCol(s.textarea.value, line0, col0);
  s.textarea.focus?.();
  s.textarea.setSelectionRange?.(targetOffset, targetOffset);
  const lineHeightPx = 21;
  const targetTop = Math.max(0, line0 * lineHeightPx - 120);
  s.textarea.scrollTop = targetTop;
  s.highlightPre.scrollTop = targetTop;
  s.gutter.scrollTop = targetTop;
  s.posInfo.textContent = `Ln ${line0 + 1}, Col ${col0 + 1}`;
}

function updateFindMatches(s: FallbackDomScaffold, jumpToMatch = false): void {
  const query = s.findInput.value;
  s.findMatches = [];
  if (!query) {
    s.findMatchIdx = -1;
    s.findCountEl.textContent = '';
    return;
  }
  const haystack = s.findCaseChk.checked ? s.textarea.value : s.textarea.value.toLowerCase();
  const needle = s.findCaseChk.checked ? query : query.toLowerCase();
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, pos);
    if (found === -1) break;
    s.findMatches.push(found);
    pos = found + Math.max(1, needle.length);
  }
  if (s.findMatches.length === 0) {
    s.findMatchIdx = -1;
    s.findCountEl.textContent = '0 matches';
    return;
  }
  if (s.findMatchIdx < 0 || s.findMatchIdx >= s.findMatches.length) {
    s.findMatchIdx = 0;
  }
  s.findCountEl.textContent = `${s.findMatchIdx + 1} / ${s.findMatches.length}`;
  if (jumpToMatch) {
    const start = s.findMatches[s.findMatchIdx]!;
    const end = start + query.length;
    const { line } = computeCursorLineCol(s.textarea.value, start);
    s.textarea.setSelectionRange?.(start, end);
    const lineHeightPx = 21;
    const top = Math.max(0, (line - 1) * lineHeightPx - 120);
    s.textarea.scrollTop = top;
    s.highlightPre.scrollTop = top;
    s.gutter.scrollTop = top;
    s.posInfo.textContent = `Ln ${line}, Col ${computeCursorLineCol(s.textarea.value, start).col}`;
  }
}

function syncGutter(
  s: FallbackDomScaffold,
  lineCount: number,
  diagnostics: ReadonlyArray<LspDiagnosticItem>,
  activeLine1: number,
  diagnosticsChanged: boolean,
): void {
  if (s.gutterLineCount === lineCount && s.gutterActiveLine === activeLine1 && !diagnosticsChanged) return;

  const diagByLine = new Map<number, { sev: number; msg: string }>();
  for (const d of diagnostics) {
    const ln1 = d.range.start.line + 1;
    const sev = d.severity ?? 2;
    const prev = diagByLine.get(ln1);
    if (!prev || sev < prev.sev) {
      diagByLine.set(ln1, { sev, msg: `${d.code ? `[${d.code}] ` : ''}${d.message}` });
    }
  }

  const gutterParts: string[] = [];
  for (let ln = 1; ln <= lineCount; ln += 1) {
    const d = diagByLine.get(ln);
    const activeCls = ln === activeLine1 ? ' vp-gutter-active' : '';
    const dotHtml = d
      ? `<span class="vp-gutter-dot ${d.sev === 1 ? 'vp-gutter-err' : 'vp-gutter-warn'}" title="${d.msg.replace(/"/g, '&quot;')}">●</span>`
      : '<span class="vp-gutter-dot"></span>';
    gutterParts.push(`<div class="vp-gutter-line${activeCls}">${dotHtml}<span>${ln}</span></div>`);
  }
  s.gutter.innerHTML = gutterParts.join('');
  s.gutterLineCount = lineCount;
  s.gutterActiveLine = activeLine1;
}

function ensureScaffold(
  container: HTMLElement,
  callbacks: EditorPanelCallbacks,
): FallbackDomScaffold {
  const existing = scaffoldByContainer.get(container);
  if (existing && existing.root.parentNode === container) {
    existing.callbacks = callbacks;
    return existing;
  }

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-vedit-root';

  const tabs = document.createElement('div');
  tabs.className = 'vp-vedit-tabs';

  const empty = document.createElement('div');
  empty.className = 'vp-vedit-empty';
  const emptyTitle = document.createElement('div');
  emptyTitle.className = 'vp-vedit-empty-title';
  emptyTitle.textContent = 'VEdit HDL Code Editor';
  const emptyHint = document.createElement('div');
  emptyHint.className = 'vp-vedit-empty-hint';
  emptyHint.textContent =
    'Select a file from the Files panel, click a Finding, or press Ctrl+P to Quick Open.';
  empty.append(emptyTitle, emptyHint);

  const workspaceArea = document.createElement('div');
  workspaceArea.className = 'vp-vedit-workspace';

  const toolbar = document.createElement('div');
  toolbar.className = 'vp-vedit-toolbar';
  const breadcrumb = document.createElement('span');
  breadcrumb.className = 'vp-vedit-breadcrumb';
  const metaRight = document.createElement('div');
  metaRight.className = 'vp-vedit-toolbar-actions';
  const posInfo = document.createElement('span');
  posInfo.className = 'vp-vedit-pos';
  const langBadge = document.createElement('span');
  langBadge.className = 'vp-vedit-lang-badge';

  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'vp-btn vp-btn-sm';
  saveBtn.textContent = 'Save';
  saveBtn.title = 'Save document (Ctrl+S)';

  const findBtn = document.createElement('button');
  findBtn.type = 'button';
  findBtn.className = 'vp-btn vp-btn-sm';
  findBtn.textContent = 'Find';
  findBtn.title = 'Find in file (Ctrl+F)';

  const formatBtn = document.createElement('button');
  formatBtn.type = 'button';
  formatBtn.className = 'vp-btn vp-btn-sm';
  formatBtn.textContent = 'Format';
  formatBtn.title = 'Format document (Shift+Alt+F)';

  const defBtn = document.createElement('button');
  defBtn.type = 'button';
  defBtn.className = 'vp-btn vp-btn-sm';
  defBtn.textContent = 'Definition';
  defBtn.title = 'Go to Definition (F12)';

  const upstreamBtn = document.createElement('button');
  upstreamBtn.type = 'button';
  upstreamBtn.className = 'vp-btn vp-btn-sm';
  upstreamBtn.textContent = 'Upstream';
  upstreamBtn.title = 'Jump to upstream generator source';

  metaRight.append(posInfo, langBadge, saveBtn, findBtn, formatBtn, defBtn, upstreamBtn);
  toolbar.append(breadcrumb, metaRight);

  // Inline Find Bar (Ctrl+F).
  const findBar = document.createElement('div');
  findBar.className = 'vp-vedit-findbar';
  findBar.style.display = 'none';
  const findInput = document.createElement('input');
  findInput.type = 'text';
  findInput.className = 'vp-vedit-find-input';
  findInput.placeholder = 'Find in current file...';
  const findCaseLbl = document.createElement('label');
  findCaseLbl.className = 'vp-vedit-find-opt';
  const findCaseChk = document.createElement('input');
  findCaseChk.type = 'checkbox';
  const findCaseTxt = document.createElement('span');
  findCaseTxt.textContent = 'Aa';
  findCaseLbl.append(findCaseChk, findCaseTxt);
  const findPrevBtn = document.createElement('button');
  findPrevBtn.type = 'button';
  findPrevBtn.className = 'vp-btn vp-btn-sm';
  findPrevBtn.textContent = '↑';
  findPrevBtn.title = 'Previous match (Shift+Enter)';
  const findNextBtn = document.createElement('button');
  findNextBtn.type = 'button';
  findNextBtn.className = 'vp-btn vp-btn-sm';
  findNextBtn.textContent = '↓';
  findNextBtn.title = 'Next match (Enter)';
  const findCountEl = document.createElement('span');
  findCountEl.className = 'vp-vedit-find-count';
  const findCloseBtn = document.createElement('button');
  findCloseBtn.type = 'button';
  findCloseBtn.className = 'vp-btn vp-btn-sm';
  findCloseBtn.textContent = '×';
  findCloseBtn.title = 'Close find bar (Esc)';
  findBar.append(findInput, findCaseLbl, findPrevBtn, findNextBtn, findCountEl, findCloseBtn);

  const diffSlot = document.createElement('div');
  diffSlot.className = 'vp-vedit-diff-slot';
  const saveStatus = document.createElement('div');
  saveStatus.setAttribute?.('role', 'alert');

  // Code surface: line-number gutter + syntax-highlighted overlay + persistent focused textarea.
  const editorBody = document.createElement('div');
  editorBody.className = 'vp-vedit-body';

  const gutter = document.createElement('div');
  gutter.className = 'vp-vedit-gutter';
  gutter.setAttribute?.('aria-hidden', 'true');

  const codeStage = document.createElement('div');
  codeStage.className = 'vp-vedit-code-stage';

  const highlightPre = document.createElement('pre');
  highlightPre.className = 'vp-vedit-highlight';
  highlightPre.setAttribute?.('aria-hidden', 'true');

  const textarea = document.createElement('textarea');
  textarea.className = 'vp-vedit-textarea';
  textarea.spellcheck = false;
  textarea.setAttribute?.('autocapitalize', 'off');
  textarea.setAttribute?.('autocomplete', 'off');
  textarea.setAttribute?.('autocorrect', 'off');
  textarea.setAttribute?.('wrap', 'off');

  if (callbacks.plainTextOnly) {
    textarea.classList.add('vp-vedit-plain');
    codeStage.append(textarea);
    editorBody.append(codeStage);
  } else {
    codeStage.append(highlightPre, textarea);
    editorBody.append(gutter, codeStage);
  }

  const diagSection = document.createElement('div');
  diagSection.className = 'vp-vedit-diag-tray';
  const diagHeader = document.createElement('div');
  diagHeader.className = 'vp-vedit-diag-header';
  const diagList = document.createElement('ul');
  diagList.className = 'vp-vedit-diag-list';
  diagSection.append(diagHeader, diagList);

  workspaceArea.append(toolbar, findBar, diffSlot, saveStatus, editorBody, diagSection);
  if (callbacks.onSplit) {
    const split = document.createElement('button');
    split.type = 'button';
    split.textContent = '◫';
    split.className = 'vp-btn vp-btn-sm';
    split.title = 'Split Editor Right';
    split.addEventListener('click', () => scaffold.callbacks.onSplit?.());
    metaRight.append(split);
  }
  root.append(tabs, empty, workspaceArea);
  container.append(root);

  const scaffold: FallbackDomScaffold = {
    root,
    tabs,
    empty,
    workspaceArea,
    breadcrumb,
    posInfo,
    langBadge,
    findBar,
    findInput,
    findCaseChk,
    findCountEl,
    diffSlot,
    saveStatus,
    inlineCompletion: createInlineCompletion(textarea, highlightPre, async (prefix, suffix) =>
      scaffold.callbacks.plainTextOnly ? undefined : scaffold.callbacks.onInlineCompletion?.(prefix, suffix)),
    gutter,
    highlightPre,
    highlight: createHighlightOverlay(highlightPre),
    textarea,
    diagSection,
    diagHeader,
    diagList,
    activeLang: 'plaintext',
    openDocs: [],
    gutterLineCount: 0,
    findOpen: false,
    findMatches: [],
    findMatchIdx: -1,
    callbacks,
  };

  const openFindBar = () => {
    if (scaffold.callbacks.surface) return scaffold.callbacks.surface.action('find');
    scaffold.findOpen = true;
    findBar.style.display = 'flex';
    findInput.focus?.();
    findInput.select?.();
    updateFindMatches(scaffold, false);
  };

  const closeFindBar = () => {
    scaffold.findOpen = false;
    findBar.style.display = 'none';
    textarea.focus?.();
  };

  const updateCursorStatus = (text = textarea.value) => {
    const pos = computeCursorLineCol(text, textarea.selectionStart ?? 0);
    const label = `Ln ${pos.line}, Col ${pos.col}`;
    if (posInfo.textContent !== label) posInfo.textContent = label;
  };

  saveBtn.addEventListener('click', () => {
    if (scaffold.activeUri) scaffold.callbacks.onSaveDoc(scaffold.activeUri);
  });
  findBtn.addEventListener('click', openFindBar);
  formatBtn.addEventListener('click', () => scaffold.callbacks.onFormatDoc?.());
  defBtn.addEventListener('click', () => {
    if (scaffold.callbacks.surface) return scaffold.callbacks.onGotoDefinition?.(scaffold.callbacks.surface.position());
    const pos = computeCursorLineCol(textarea.value, textarea.selectionStart ?? 0);
    scaffold.callbacks.onGotoDefinition?.({ line: pos.line - 1, character: pos.col - 1 });
  });
  upstreamBtn.addEventListener('click', () => scaffold.callbacks.onJumpUpstream());

  findInput.addEventListener('input', () => {
    scaffold.findMatchIdx = 0;
    updateFindMatches(scaffold, true);
  });
  findCaseChk.addEventListener('change', () => {
    scaffold.findMatchIdx = 0;
    updateFindMatches(scaffold, true);
  });
  findNextBtn.addEventListener('click', () => {
    if (scaffold.findMatches.length > 0) {
      scaffold.findMatchIdx = (scaffold.findMatchIdx + 1) % scaffold.findMatches.length;
      updateFindMatches(scaffold, true);
    }
  });
  findPrevBtn.addEventListener('click', () => {
    if (scaffold.findMatches.length > 0) {
      scaffold.findMatchIdx =
        (scaffold.findMatchIdx - 1 + scaffold.findMatches.length) % scaffold.findMatches.length;
      updateFindMatches(scaffold, true);
    }
  });
  findCloseBtn.addEventListener('click', closeFindBar);
  findInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeFindBar();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      if (ev.shiftKey) {
        findPrevBtn.click();
      } else {
        findNextBtn.click();
      }
    }
  });

  textarea.addEventListener('scroll', () => {
    highlightPre.scrollTop = textarea.scrollTop;
    highlightPre.scrollLeft = textarea.scrollLeft;
    gutter.scrollTop = textarea.scrollTop;
  });

  textarea.addEventListener('input', () => {
    scaffold.inlineCompletion.cancel();
    const text = textarea.value;
    if (!scaffold.callbacks.plainTextOnly) scaffold.highlight.update(text, scaffold.activeLang);
    updateCursorStatus(text);
    if (scaffold.activeUri) scaffold.callbacks.onEditDoc(scaffold.activeUri, text);
  });

  textarea.addEventListener('blur', () => scaffold.inlineCompletion.cancel());
  textarea.addEventListener('compositionstart', () => scaffold.inlineCompletion.cancel());
  textarea.addEventListener('select', () => {
    scaffold.inlineCompletion.cursorChanged();
    updateCursorStatus();
  });
  textarea.addEventListener('keyup', () => {
    scaffold.inlineCompletion.cursorChanged();
    updateCursorStatus();
  });
  textarea.addEventListener('click', (ev) => {
    scaffold.inlineCompletion.cursorChanged();
    updateCursorStatus();
    if (ev.ctrlKey || ev.metaKey) {
      const pos = computeCursorLineCol(textarea.value, textarea.selectionStart ?? 0);
      scaffold.callbacks.onGotoDefinition?.({ line: pos.line - 1, character: pos.col - 1 });
    }
  });

  textarea.addEventListener('contextmenu', (ev) => {
    if (!scaffold.callbacks.onEditorContextMenu) return;
    ev.preventDefault();
    ev.stopPropagation();
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? start;
    const pos = computeCursorLineCol(textarea.value, start);
    const selectedText = textarea.value.slice(start, end);
    const wordAtCursor = selectedText.trim() || extractWordAtOffset(textarea.value, start);
    scaffold.callbacks.onEditorContextMenu(
      { x: ev.clientX, y: ev.clientY },
      {
        line: pos.line - 1,
        character: pos.col - 1,
        selectedText,
        wordAtCursor,
        hasSelection: end > start,
      },
    );
  });

  textarea.addEventListener('keydown', (ev) => {
    if (ev.isComposing) return;
    if (ev.key === 'Escape' && scaffold.inlineCompletion.cancel()) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      ev.stopPropagation();
      if (scaffold.activeUri) scaffold.callbacks.onSaveDoc(scaffold.activeUri);
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      openFindBar();
      return;
    }
    if (ev.key === 'F12' && ev.shiftKey) {
      ev.preventDefault();
      const pos = computeCursorLineCol(textarea.value, textarea.selectionStart ?? 0);
      scaffold.callbacks.onFindReferences?.({ line: pos.line - 1, character: pos.col - 1 });
      return;
    }
    if (ev.key === 'F12') {
      ev.preventDefault();
      const pos = computeCursorLineCol(textarea.value, textarea.selectionStart ?? 0);
      scaffold.callbacks.onGotoDefinition?.({ line: pos.line - 1, character: pos.col - 1 });
      return;
    }
    if (ev.key === 'F8') {
      ev.preventDefault();
      scaffold.callbacks.onNavigateDiagnostic?.(!ev.shiftKey);
      return;
    }
    if (ev.shiftKey && ev.altKey && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      scaffold.callbacks.onFormatDoc?.();
      return;
    }
    if (ev.key === 'Tab') {
      ev.preventDefault();
      if (!ev.shiftKey && scaffold.inlineCompletion.accept()) return;
      scaffold.inlineCompletion.cancel();
      const start = textarea.selectionStart ?? 0;
      const end = textarea.selectionEnd ?? start;
      const before = textarea.value.slice(0, start);
      const after = textarea.value.slice(end);
      const indent = preferences.insertSpaces ? ' '.repeat(preferences.tabSize) : '\t';
      textarea.value = before + indent + after;
      textarea.setSelectionRange?.(start + indent.length, start + indent.length);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });

  scaffoldByContainer.set(container, scaffold);
  return scaffold;
}

function syncTabs(s: FallbackDomScaffold, model: EditorPanelRenderModel): void {
  const previous = s.openDocs;
  const activeUri = model.activeDoc?.uri;
  const unchanged = s.tabsActiveUri === activeUri && previous.length === model.openDocs.length &&
    model.openDocs.every((doc, index) => {
      const old = previous[index];
      return old?.uri === doc.uri && old.path === doc.path && old.isDirty === doc.isDirty;
    });
  s.openDocs = model.openDocs;
  s.tabsActiveUri = activeUri;
  if (unchanged) return;

  s.tabs.innerHTML = '';
  for (const [idx, doc] of model.openDocs.entries()) {
    const isActive = doc.uri === activeUri;
    const tab = document.createElement('div');
    tab.className = isActive ? 'vp-vedit-tab vp-vedit-tab-active' : 'vp-vedit-tab';
    tab.title = doc.path;
    tab.draggable = true;
    tab.setAttribute?.('data-index', String(idx));
    tab.addEventListener('dragstart', event => {
      if (!event.dataTransfer) return;
      event.stopPropagation();
      event.dataTransfer.setData('application/x-vedit-tab', doc.uri);
      event.dataTransfer.effectAllowed = 'move';
      s.callbacks.onDrag?.(doc.uri);
    });
    tab.addEventListener('dragend', () => s.callbacks.onDrag?.());

    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'vp-vedit-tab-label';
    const name = doc.path.split('/').pop() ?? doc.path;
    label.textContent = `${name}${doc.isDirty ? ' ●' : ''}`;
    label.addEventListener('click', () => s.callbacks.onSelectDoc(doc.uri));

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'vp-vedit-tab-close';
    closeBtn.textContent = '×';
    closeBtn.title = `Close ${name}`;
    closeBtn.addEventListener('click', (ev) => {
      ev.stopPropagation?.();
      s.callbacks.onCloseDoc(doc.uri);
    });

    tab.addEventListener('contextmenu', (ev) => {
      const current = s.openDocs[idx];
      if (current?.uri !== doc.uri || !s.callbacks.onTabContextMenu) return;
      ev.preventDefault();
      ev.stopPropagation();
      s.callbacks.onTabContextMenu({ x: ev.clientX, y: ev.clientY }, current, idx, s.openDocs.length);
    });

    tab.append(label, closeBtn);
    s.tabs.append(tab);
  }
  const selected = s.tabs.querySelector?.<HTMLElement>('.vp-vedit-tab-active');
  if (selected) {
    const left = selected.offsetLeft;
    if (left < s.tabs.scrollLeft) s.tabs.scrollLeft = left;
    else if (left + selected.offsetWidth > s.tabs.scrollLeft + s.tabs.clientWidth) {
      s.tabs.scrollLeft = left + selected.offsetWidth - s.tabs.clientWidth;
    }
  }
}

/** Renders the fallback panel without replacing its focused textarea. */
export function renderFallbackEditorPanel(
  container: HTMLElement,
  model: EditorPanelRenderModel,
  callbacks: EditorPanelCallbacks,
): void {
  const s = ensureScaffold(container, callbacks);
  if (!callbacks.surface) {
    s.textarea.style.tabSize = s.highlightPre.style.tabSize = String(preferences.tabSize);
  }

  if (s.activeDoc?.documentId !== model.activeDoc?.documentId ||
      s.activeDoc?.version !== model.activeDoc?.version || s.activeDoc?.uri !== model.activeDoc?.uri) {
    s.inlineCompletion.cancel();
  }
  s.activeDoc = model.activeDoc;
  s.saveStatus.textContent = model.saveError ?? '';
  s.saveStatus.hidden = !model.saveError;
  syncTabs(s, model);

  if (callbacks.surface) {
    s.diagSection.style.display = 'none';
    s.posInfo.style.display = 'none';
    s.langBadge.style.display = 'none';
    s.findBar.style.display = 'none';
    callbacks.surface.render(model);
  }
  if (!model.activeDoc) {
    s.activeUri = undefined;
    s.activeLang = 'plaintext';
    s.textarea.value = '';
    s.diffSlot.innerHTML = '';
    s.highlight.clear();
    s.gutter.innerHTML = '';
    s.gutterLineCount = 0;
    s.lastScrolledRangeKey = undefined;
    s.empty.style.display = 'flex';
    s.workspaceArea.style.display = 'none';
    return;
  }

  const active = model.activeDoc;
  const switchedDoc = s.activeUri !== active.uri;
  s.activeUri = active.uri;
  s.activeLang = active.languageId;
  s.empty.style.display = 'none';
  s.workspaceArea.style.display = 'flex';

  const ln = (active.activeRange?.start.line ?? 0) + 1;
  s.breadcrumb.textContent = active.path;
  s.breadcrumb.title = active.path;
  s.langBadge.textContent = active.languageId.toUpperCase();

  // Update Patch Diff Preview slot without touching the persistent textarea.
  if (s.diffSlot.firstChild) s.diffSlot.innerHTML = '';
  if (model.pendingDiff) {
    const { req, resolve } = model.pendingDiff;
    const diffBox = document.createElement('div');
    diffBox.className = 'vp-vedit-diff-preview';
    const heading = document.createElement('strong');
    heading.textContent = `Patch Preview: ${req.title} (${req.uri})`;
    diffBox.append(heading);

    if (req.verificationBadge) {
      const badge = document.createElement('div');
      badge.className = req.verificationBadge.passed
        ? 'vp-patch-badge vp-patch-pass'
        : 'vp-patch-badge vp-patch-fail';
      badge.textContent = `[${req.verificationBadge.verifierName}] passed=${req.verificationBadge.passed} newErrors=${req.verificationBadge.newErrorCount}`;
      diffBox.append(badge);
    }

    const pre = document.createElement('pre');
    pre.textContent = `--- original\n${req.originalText}\n+++ proposed\n${req.proposedText}`;
    diffBox.append(pre);

    const actions = document.createElement('div');
    actions.className = 'vp-vedit-diff-actions';
    const acceptBtn = document.createElement('button');
    acceptBtn.type = 'button';
    acceptBtn.className = 'vp-btn vp-btn-primary';
    acceptBtn.textContent = 'Accept Patch';
    acceptBtn.addEventListener('click', () => resolve('accepted'));
    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'vp-btn';
    rejectBtn.textContent = 'Reject';
    rejectBtn.addEventListener('click', () => resolve('rejected'));
    actions.append(acceptBtn, rejectBtn);
    diffBox.append(actions);
    s.diffSlot.append(diffBox);
  }

  if (callbacks.surface) return;
  // Only mutate textarea.value when external text diverges (switching tabs, patch apply, reload)
  // so keystroke-driven rerenders never reset cursor selection or interrupt IME composition.
  if (s.textarea.value !== model.activeText) {
    s.textarea.value = model.activeText;
  }

  const diagnosticsChanged = s.diagnostics !== model.diagnostics &&
    (s.diagnostics?.length !== 0 || model.diagnostics.length !== 0);
  if (!callbacks.plainTextOnly) {
    s.highlight.update(model.activeText, active.languageId);
    syncGutter(s, active.lineCount, model.diagnostics, ln, diagnosticsChanged);
    s.inlineCompletion.render();
  }
  const cursor = computeCursorLineCol(s.textarea.value, s.textarea.selectionStart ?? 0);
  const cursorLabel = `Ln ${cursor.line}, Col ${cursor.col}`;
  if (s.posInfo.textContent !== cursorLabel) s.posInfo.textContent = cursorLabel;

  const rangeKey = active.activeRange
    ? `${active.uri}:${active.activeRange.start.line}:${active.activeRange.start.character}:${active.activeRange.end.line}:${active.activeRange.end.character}`
    : undefined;
  if (active.activeRange && (switchedDoc || rangeKey !== s.lastScrolledRangeKey)) {
    const lineHeightPx = 21;
    const top = Math.max(0, active.activeRange.start.line * lineHeightPx - 120);
    s.textarea.scrollTop = top;
    s.highlightPre.scrollTop = top;
    s.gutter.scrollTop = top;
    s.lastScrolledRangeKey = rangeKey;
  } else if (!active.activeRange && switchedDoc) {
    s.lastScrolledRangeKey = undefined;
  }

  if (!diagnosticsChanged) return;
  s.diagnostics = model.diagnostics;
  // Update the diagnostics tray only when its items change.
  s.diagList.innerHTML = '';
  if (model.diagnostics.length === 0) {
    s.diagSection.style.display = 'none';
  } else {
    s.diagSection.style.display = 'flex';
    const errCnt = model.diagnostics.filter((d) => d.severity === 1).length;
    const warnCnt = model.diagnostics.filter((d) => d.severity === 2).length;
    s.diagHeader.textContent = `File Diagnostics (${model.diagnostics.length}) — ${errCnt} error(s), ${warnCnt} warning(s)`;
    for (const d of model.diagnostics) {
      const li = document.createElement('li');
      const sevCls = d.severity === 1 ? 'vp-diag-err' : d.severity === 2 ? 'vp-diag-warn' : 'vp-diag-info';
      li.className = `vp-vedit-diag-row ${sevCls}`;
      const badge = document.createElement('span');
      badge.className = 'vp-vedit-diag-sev';
      badge.textContent = d.severity === 1 ? 'ERR' : d.severity === 2 ? 'WARN' : 'INFO';
      const loc = document.createElement('span');
      loc.className = 'vp-vedit-diag-loc';
      loc.textContent = `L${d.range.start.line + 1}:${d.range.start.character + 1}`;
      const code = document.createElement('span');
      code.className = 'vp-vedit-diag-code';
      code.textContent = d.code ? String(d.code) : '';
      const msg = document.createElement('span');
      msg.className = 'vp-vedit-diag-msg';
      msg.textContent = d.message;
      msg.title = d.message;
      li.append(badge, loc, code, msg);
      li.addEventListener('click', () => {
        scrollTextareaToLine(s, d.range.start.line, d.range.start.character);
      });
      s.diagList.append(li);
    }
  }
}
