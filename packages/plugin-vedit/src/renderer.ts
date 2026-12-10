import type {
  EditorDecorationSpec,
  EditorDocumentState,
  LspDiagnosticItem,
  PatchPreviewRequest,
} from '@vplatform/contracts';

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
  readonly activeDoc?: EditorDocumentState;
  readonly activeText: string;
  readonly openDocs: ReadonlyArray<EditorDocumentState>;
  readonly diagnostics: ReadonlyArray<LspDiagnosticItem>;
  readonly decorations: ReadonlyArray<EditorDecorationSpec>;
  readonly pendingDiff?: {
    readonly req: PatchPreviewRequest;
    readonly resolve: (decision: 'accepted' | 'rejected') => void;
  };
}

export interface EditorPanelCallbacks {
  onSelectDoc(uri: string): void;
  onEditDoc(uri: string, text: string): void;
  onSaveDoc(uri: string): void;
  onCloseDoc(uri: string): void;
  onJumpUpstream(): void;
}

/**
 * Renders the crisp fallback editor UI (used when no external Monaco runtime is attached).
 */
export function renderFallbackEditorPanel(
  container: HTMLElement,
  model: EditorPanelRenderModel,
  callbacks: EditorPanelCallbacks,
): void {
  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-vedit-root';

  // Tab bar
  const tabs = document.createElement('div');
  tabs.className = 'vp-vedit-tabs';
  for (const doc of model.openDocs) {
    const tab = document.createElement('button');
    tab.className =
      doc.uri === model.activeDoc?.uri ? 'vp-vedit-tab vp-vedit-tab-active' : 'vp-vedit-tab';
    const name = doc.path.split('/').pop() ?? doc.path;
    tab.textContent = `${name}${doc.isDirty ? ' ●' : ''} [${doc.languageId}]`;
    tab.addEventListener('click', () => callbacks.onSelectDoc(doc.uri));
    tabs.append(tab);
  }
  root.append(tabs);

  if (!model.activeDoc) {
    const empty = document.createElement('p');
    empty.className = 'vp-vedit-empty';
    empty.textContent = 'Select a file from Files or a finding to open in VEdit.';
    root.append(empty);
    container.append(root);
    return;
  }

  const active = model.activeDoc;
  const toolbar = document.createElement('div');
  toolbar.className = 'vp-vedit-toolbar';

  const posInfo = document.createElement('span');
  const ln = (active.activeRange?.start.line ?? 0) + 1;
  const col = (active.activeRange?.start.character ?? 0) + 1;
  posInfo.textContent = `${active.path} — Ln ${ln}, Col ${col} (UTF-16) | ${model.diagnostics.length} diagnostic(s)`;

  const saveBtn = document.createElement('button');
  saveBtn.textContent = 'Save';
  saveBtn.addEventListener('click', () => callbacks.onSaveDoc(active.uri));

  const upstreamBtn = document.createElement('button');
  upstreamBtn.textContent = 'Upstream Source';
  upstreamBtn.addEventListener('click', () => callbacks.onJumpUpstream());

  const closeBtn = document.createElement('button');
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', () => callbacks.onCloseDoc(active.uri));

  toolbar.append(posInfo, saveBtn, upstreamBtn, closeBtn);
  root.append(toolbar);

  // Patch Diff Preview overlay (when requested by AI fixer or quick fix).
  if (model.pendingDiff) {
    const { req, resolve } = model.pendingDiff;
    const diffBox = document.createElement('div');
    diffBox.className = 'vp-vedit-diff-preview';
    const heading = document.createElement('strong');
    heading.textContent = `Patch Preview: ${req.title}`;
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

    const acceptBtn = document.createElement('button');
    acceptBtn.textContent = 'Accept Patch';
    acceptBtn.addEventListener('click', () => resolve('accepted'));
    const rejectBtn = document.createElement('button');
    rejectBtn.textContent = 'Reject';
    rejectBtn.addEventListener('click', () => resolve('rejected'));
    diffBox.append(acceptBtn, rejectBtn);
    root.append(diffBox);
  }

  const textarea = document.createElement('textarea');
  textarea.className = 'vp-vedit-textarea';
  textarea.value = model.activeText;
  textarea.spellcheck = false;
  textarea.addEventListener('input', () => callbacks.onEditDoc(active.uri, textarea.value));
  root.append(textarea);

  if (model.diagnostics.length > 0) {
    const diagList = document.createElement('ul');
    diagList.className = 'vp-vedit-diag-list';
    for (const d of model.diagnostics) {
      const li = document.createElement('li');
      const sev = d.severity === 1 ? 'ERR' : d.severity === 2 ? 'WARN' : 'INFO';
      li.textContent = `[${sev}] L${d.range.start.line + 1}:${d.range.start.character + 1} ${d.code ?? ''} ${d.message}`;
      diagList.append(li);
    }
    root.append(diagList);
  }

  container.append(root);
}
