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

interface FallbackDomScaffold {
  readonly root: HTMLElement;
  readonly tabs: HTMLElement;
  readonly empty: HTMLElement;
  readonly workspaceArea: HTMLElement;
  readonly posInfo: HTMLElement;
  readonly diffSlot: HTMLElement;
  readonly textarea: HTMLTextAreaElement;
  readonly diagList: HTMLElement;
  activeUri?: string;
  callbacks: EditorPanelCallbacks;
}

const scaffoldByContainer = new WeakMap<HTMLElement, FallbackDomScaffold>();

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

  const empty = document.createElement('p');
  empty.className = 'vp-vedit-empty';
  empty.textContent = 'Select a file from Files or a finding to open in VEdit.';

  const workspaceArea = document.createElement('div');
  workspaceArea.className = 'vp-vedit-workspace';

  const toolbar = document.createElement('div');
  toolbar.className = 'vp-vedit-toolbar';
  const posInfo = document.createElement('span');

  const saveBtn = document.createElement('button');
  saveBtn.textContent = 'Save';
  const upstreamBtn = document.createElement('button');
  upstreamBtn.textContent = 'Upstream Source';
  const closeBtn = document.createElement('button');
  closeBtn.textContent = 'Close';
  toolbar.append(posInfo, saveBtn, upstreamBtn, closeBtn);

  const diffSlot = document.createElement('div');
  diffSlot.className = 'vp-vedit-diff-slot';

  const textarea = document.createElement('textarea');
  textarea.className = 'vp-vedit-textarea';
  textarea.spellcheck = false;

  const diagList = document.createElement('ul');
  diagList.className = 'vp-vedit-diag-list';

  workspaceArea.append(toolbar, diffSlot, textarea, diagList);
  root.append(tabs, empty, workspaceArea);
  container.append(root);

  const scaffold: FallbackDomScaffold = {
    root,
    tabs,
    empty,
    workspaceArea,
    posInfo,
    diffSlot,
    textarea,
    diagList,
    callbacks,
  };

  saveBtn.addEventListener('click', () => {
    if (scaffold.activeUri) scaffold.callbacks.onSaveDoc(scaffold.activeUri);
  });
  upstreamBtn.addEventListener('click', () => scaffold.callbacks.onJumpUpstream());
  closeBtn.addEventListener('click', () => {
    if (scaffold.activeUri) scaffold.callbacks.onCloseDoc(scaffold.activeUri);
  });
  textarea.addEventListener('input', () => {
    if (scaffold.activeUri) scaffold.callbacks.onEditDoc(scaffold.activeUri, textarea.value);
  });

  scaffoldByContainer.set(container, scaffold);
  return scaffold;
}

/**
 * Renders the crisp fallback editor UI while preserving the focused `<textarea>` DOM node
 * across buffer updates so typing, selection, and CJK IME composition are never interrupted.
 */
export function renderFallbackEditorPanel(
  container: HTMLElement,
  model: EditorPanelRenderModel,
  callbacks: EditorPanelCallbacks,
): void {
  const s = ensureScaffold(container, callbacks);

  // Update tab bar in place.
  s.tabs.innerHTML = '';
  for (const doc of model.openDocs) {
    const tab = document.createElement('button');
    tab.className =
      doc.uri === model.activeDoc?.uri ? 'vp-vedit-tab vp-vedit-tab-active' : 'vp-vedit-tab';
    const name = doc.path.split('/').pop() ?? doc.path;
    tab.textContent = `${name}${doc.isDirty ? ' ●' : ''} [${doc.languageId}]`;
    tab.addEventListener('click', () => s.callbacks.onSelectDoc(doc.uri));
    s.tabs.append(tab);
  }

  if (!model.activeDoc) {
    s.activeUri = undefined;
    s.textarea.value = '';
    s.empty.style.display = '';
    s.workspaceArea.style.display = 'none';
    return;
  }

  const active = model.activeDoc;
  s.activeUri = active.uri;
  s.empty.style.display = 'none';
  s.workspaceArea.style.display = '';

  const ln = (active.activeRange?.start.line ?? 0) + 1;
  const col = (active.activeRange?.start.character ?? 0) + 1;
  s.posInfo.textContent = `${active.path} — Ln ${ln}, Col ${col} (UTF-16) | ${model.diagnostics.length} diagnostic(s)`;

  // Update Patch Diff Preview slot without touching the persistent textarea.
  s.diffSlot.innerHTML = '';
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
    s.diffSlot.append(diffBox);
  }

  // Only mutate textarea.value when external text diverges (switching tabs, patch apply, reload)
  // so keystroke-driven rerenders never reset cursor selection or interrupt IME composition.
  if (s.textarea.value !== model.activeText) {
    s.textarea.value = model.activeText;
  }

  // Update diagnostics list in place.
  s.diagList.innerHTML = '';
  for (const d of model.diagnostics) {
    const li = document.createElement('li');
    const sev = d.severity === 1 ? 'ERR' : d.severity === 2 ? 'WARN' : 'INFO';
    li.textContent = `[${sev}] L${d.range.start.line + 1}:${d.range.start.character + 1} ${d.code ?? ''} ${d.message}`;
    s.diagList.append(li);
  }
}
