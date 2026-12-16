import { Context, Service } from 'cordis';
import {
  createSourceSpan1Based,
  toLspRange,
  toOneBasedSpan,
  type ContextMenuItem,
  type Dispose,
  type EditorDecorationSpec,
  type EditorDocumentState,
  type EditorService,
  type EvaluatedDiagnostic,
  type InlayHintItem,
  type InlineCompletionProvider,
  type LspDiagnosticItem,
  type LspPublishDiagnosticsParams,
  type LspRange0Based,
  type LspServerRegistration,
  type PatchPreviewRequest,
  type SourceSpan1Based,
} from '@vplatform/contracts';
import {
  detectLanguageId,
  fileUriToPath,
  normalizeUri,
  pathToFileUri,
} from './languageDetect.js';
import {
  cancelFallbackInlineCompletion,
  getFallbackEditorCursor,
  insertSnippetInFallbackEditor,
  performFallbackEditorEditAction,
  renderFallbackEditorPanel,
  scrollFallbackEditorToPosition,
  triggerFallbackInlineCompletion,
  type EditorContextMenuInfo,
  type EditorPanelCallbacks,
  type MonacoRuntimeAdapter,
} from './renderer.js';

import { modules, problemsView, problemPanel, mergeDiagnostics, type Jump, type Problem } from './problems.js';
import { applyIndentation, mountPreferences, preferences } from './preferences.js';
import { shortcut, shortcutPanel } from './shortcuts.js';
export { shortcut } from './shortcuts.js';
import { EditorGroup, EditorGroups, type Edge } from './groups.js';
import { traceSignal } from './trace.js';
import type { Comparison } from './compare.js';

export { detectLanguageId, fileUriToPath, normalizeUri, pathToFileUri } from './languageDetect.js';
export { highlightSourceToHtml } from './syntaxHighlight.js';
export { renderFallbackEditorPanel, type MonacoRuntimeAdapter } from './renderer.js';

export interface FileBufferIO {
  readText(pathOrUri: string, independent?: boolean, encoding?: string): Promise<{ path: string; uri: string; text: string; encoding?: string; bom?: boolean }>;
  writeText(pathOrUri: string, text: string, encoding?: string, bom?: boolean): Promise<{ path: string; uri: string }>;
}

export interface VEditPluginConfig {
  readonly useMonaco?: boolean;
  /** Recovery mode uses a native textarea without a second copy of the source in the DOM. */
  readonly plainTextOnly?: boolean;
  /** Line threshold above which `didChange` notifications are debounced (default: 2000). */
  readonly largeFileLineThreshold?: number;
  /** Byte threshold above which `didChange` notifications are debounced (default: 131072 = 128 KiB). */
  readonly largeFileByteThreshold?: number;
  /** Default debounce delay in ms for large files when LSP server does not override (default: 50ms). */
  readonly defaultLargeFileDebounceMs?: number;
  /** Auto-open the central editor Dockview panel on activation (default: true). */
  readonly openPanelOnStart?: boolean;
  /** Optional filesystem I/O adapter (defaults to zero-port `host/fs.{readText,writeText}`). */
  readonly fsIo?: FileBufferIO;
  /** Optional external Monaco runtime adapter for browser/Micro-Client DOM. */
  readonly monacoAdapter?: MonacoRuntimeAdapter;
  /** Optional programmatic patch preview reviewer (for tests or automated approval policies). */
  readonly diffReviewer?: (req: PatchPreviewRequest) => Promise<'accepted' | 'rejected'>;
}

interface InternalDoc {
  readonly documentId: number;
  uri: string;
  path: string;
  languageId: string;
  text: string;
  savedText: string;
  encoding?: string;
  bom?: boolean;
  highlight?: boolean;
  lines: string[];
  version: number;
  activeRange?: LspRange0Based;
  debounceTimer?: ReturnType<typeof setTimeout>;
  pendingLspSync: boolean;
  server?: LspServerRegistration;
}

const utf8Encoder = new TextEncoder();

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function trackCallerEffect(ctx: Context, cleanup: () => void): Dispose {
  let done = false;
  const runOnce = () => {
    if (done) return;
    done = true;
    cleanup();
  };
  const cancel = ctx.effect(() => runOnce);
  return () => {
    runOnce();
    cancel();
  };
}

function isOneBasedSpan(span: SourceSpan1Based | LspRange0Based): span is SourceSpan1Based {
  return span.__coordBrand === 'eda-1based-utf8';
}

export const name = 'vp-plugin-vedit';
export const inject = ['transport', 'lsp', 'layout', 'command', 'diagnostics', 'sourcemap'] as const;

/**
 * Engine-neutral Cordis `EditorService` implementation (`packages/plugin-vedit`).
 *
 * - Routes LSP lifecycle (`didOpen`, adaptive-debounced `didChange`, `didSave`, `didClose`,
 *   `completion`, `definition`, `hover`, `formatting`) strictly through neutral `ctx.lsp`.
 * - Enforces exact CJK/emoji UTF-8 <-> UTF-16 column conversion via `@vplatform/contracts`.
 * - Works seamlessly with zero LSP servers installed (graceful degradation).
 */
export class VEditEditorService extends Service implements EditorService {
  static inject = ['transport', 'lsp', 'layout', 'command', 'diagnostics', 'sourcemap'];

  private readonly cfg: Required<
    Pick<
      VEditPluginConfig,
      'largeFileLineThreshold' | 'largeFileByteThreshold' | 'defaultLargeFileDebounceMs'
    >
  > &
    VEditPluginConfig;
  private readonly docs = new Map<string, InternalDoc>();
  private readonly externalWrites = new Set<string>();
  private readonly saving = new Map<string, {
    doc: InternalDoc;
    version: number;
    result: Promise<EditorDocumentState>;
  }>();
  private nextDocumentId = 0;
  private saveError: string | undefined;
  private readonly groups = new EditorGroups();
  private editorHost?: HTMLElement;
  private readonly models = new Map<string, import('monaco-editor').editor.ITextModel>();
  private lastActive?: string;
  private completionProvider?: InlineCompletionProvider;
  private dragging?: { group: EditorGroup; uri: string };
  private get surface() { return this.groups.current.surface; }
  private set surface(value: EditorPanelCallbacks['surface']) { this.groups.current.surface = value; }
  private get container() { return this.groups.current.element; }
  private get activeUri() { return this.groups.current.active; }
  private set activeUri(uri: string | undefined) {
    if (uri) this.groups.select(uri);
    else this.groups.current.active = undefined;
  }
  private providerProblems: Problem[] = [];
  private readonly lspItems = new Map<string, Map<string, LspDiagnosticItem[]>>();
  private readonly providerItems = new Map<string, LspDiagnosticItem[]>();
  private readonly back: LspRange0Based[] = [];
  private readonly forward: LspRange0Based[] = [];
  private problems?: ReturnType<typeof problemsView>;
  private diagnosticGeneration = 0;
  private traceGeneration = 0;
  private resultsHost?: HTMLElement;
  private results?: Awaited<ReturnType<typeof traceSignal>>;
  private moduleCache?: { uri: string; text: string; ranges: ReturnType<typeof modules> };
  private readonly diagnosticsByUri = new Map<string, LspDiagnosticItem[]>();
  private readonly decorationLayers = new Map<string, EditorDecorationSpec[]>();
  private readonly inlayProviders = new Map<
    string,
    (uri: string, range: LspRange0Based) => Promise<InlayHintItem[]>
  >();
  private pendingDiff:
    | {
        req: PatchPreviewRequest;
        resolve: (decision: 'accepted' | 'rejected') => void;
      }
    | undefined;
  private disposed = false;

  constructor(ctx: Context, config: VEditPluginConfig = {}) {
    super(ctx, 'editor');
    this.cfg = {
      largeFileLineThreshold: config.largeFileLineThreshold ?? 2000,
      largeFileByteThreshold: config.largeFileByteThreshold ?? 128 * 1024,
      defaultLargeFileDebounceMs: config.defaultLargeFileDebounceMs ?? 50,
      ...config,
    };

    // Dispose all pending debounce timers and any pending diff preview on plugin unmount.
    ctx.effect(() => () => {
      this.disposed = true;
      for (const doc of this.docs.values()) {
        if (doc.debounceTimer) {
          clearTimeout(doc.debounceTimer);
          doc.debounceTimer = undefined;
        }
      }
      if (this.pendingDiff) {
        this.pendingDiff.resolve('rejected');
        this.pendingDiff = undefined;
      }
      this.disposePanes();
      this.cfg.monacoAdapter?.dispose();
    });

    // Subscribe to neutral LSP `textDocument/publishDiagnostics` pushed by ANY language server.
    const lsp = ctx.get('lsp');
    if (lsp) {
      lsp.onNotification<LspPublishDiagnosticsParams>('textDocument/publishDiagnostics', (ev) => {
        if (this.disposed) return;
        const uri = normalizeUri(ev.params.uri);
        const doc = this.docs.get(uri);
        if (doc && ev.params.version != null && ev.params.version < doc.version) return;
        const servers = this.lspItems.get(uri) ?? new Map<string, LspDiagnosticItem[]>();
        servers.set(ev.serverId, ev.params.diagnostics ?? []);
        this.lspItems.set(uri, servers);
        this.mergeItems(uri);
        this.rerender();
      });
    }

    // Re-sync diagnostics markers when an analysis/waiver plugin signals revision change.
    ctx.on('analysis/revisionChanged', () => {
      void this.refreshActiveDocumentDiagnosticsFromProviders();
    });
    ctx.on('analysis/providersChanged', () => {
      if (this.docs.size || this.problems) void this.refreshActiveDocumentDiagnosticsFromProviders();
    });

    // A lazy or newly promoted server needs the current unsaved buffer before completion.
    const syncServer = ({ languageIds }: { languageIds: string[] }) => {
      if (this.disposed) return;
      for (const doc of this.docs.values()) {
        if (languageIds.includes(doc.languageId)) this.syncServer(doc);
      }
    };
    ctx.on('lsp/serverRegistered', syncServer);
    ctx.on('lsp/serverUnregistered', syncServer);

    ctx.on('workspace/snapshotChanged', () => {
      this.diagnosticGeneration++;
      this.lastProblemsKey = undefined;
      this.providerProblems = [];
      this.providerItems.clear();
      this.lspItems.clear();
      this.diagnosticsByUri.clear();
      this.traceGeneration++;
      this.results = undefined;
      this.renderResults();
      this.rerender();
      void this.refreshActiveDocumentDiagnosticsFromProviders();
    });
    ctx.on('editor/inlineCompletionCancelled', () => {
      this.cancelCompletions();
    });
    const settings = ctx.get('settings');
    settings?.registerPage({
      id: 'vedit.editor', title: 'VEdit · Editor',
      mount: host => mountPreferences(host, indentation => {
        if (indentation) for (const model of this.models.values()) applyIndentation(model);
        for (const group of this.groups.all) {
          if (group.surface) group.surface.applyPreferences();
          else if (group.element) this.renderGroup(group);
        }
      }, !this.cfg.useMonaco),
    });
    settings?.registerPage({ id: 'vedit.shortcuts', title: 'VEdit · Keyboard Shortcuts', mount: shortcutPanel });
    this.registerCommands(ctx);
    this.registerPanels(ctx);
  }

  private getFsIo(): FileBufferIO {
    if (this.cfg.fsIo) return this.cfg.fsIo;
    const transport = this.ctx.get('transport');
    if (!transport) {
      throw new Error('HostTransport unavailable for file I/O');
    }
    return {
      readText: async (pathOrUri, independent = false, encoding) =>
        transport.request<{ path: string; independent: boolean; encoding?: string }, { path: string; uri: string; text: string; encoding?: string; bom?: boolean }>(
          'host/fs.readText',
          { path: pathOrUri, independent, ...(encoding && { encoding }) },
        ),
      writeText: async (pathOrUri, text, encoding, bom) =>
        transport.request<{ path: string; text: string; encoding?: string; bom?: boolean }, { path: string; uri: string }>(
          'host/fs.writeText',
          { path: pathOrUri, text, ...(encoding && { encoding, bom }) },
        ),
    };
  }

  private toState(doc: InternalDoc): EditorDocumentState {
    return {
      documentId: doc.documentId,
      uri: doc.uri,
      path: doc.path,
      languageId: doc.languageId,
      version: doc.version,
      isDirty: doc.text !== doc.savedText,
      lineCount: doc.lines.length,
      activeRange: doc.activeRange,
    };
  }

  private isLargeDocument(doc: InternalDoc): boolean {
    return (
      doc.lines.length >= this.cfg.largeFileLineThreshold ||
      utf8Encoder.encode(doc.text).byteLength >= this.cfg.largeFileByteThreshold
    );
  }

  private syncServer(doc: InternalDoc) {
    const lsp = this.ctx.get('lsp');
    const server = lsp?.getActiveServer(doc.languageId);
    if (doc.server === server) return;
    doc.server = server;
    if (!server) return;
    doc.pendingLspSync = false;
    lsp?.notify(doc.languageId, 'textDocument/didOpen', {
      textDocument: { uri: doc.uri, languageId: doc.languageId, version: doc.version, text: doc.text },
    });
  }

  private flushPendingDidChange(doc: InternalDoc): void {
    if (doc.debounceTimer) {
      clearTimeout(doc.debounceTimer);
      doc.debounceTimer = undefined;
    }
    if (!doc.pendingLspSync) return;
    doc.pendingLspSync = false;
    const lsp = this.ctx.get('lsp');
    lsp?.notify(doc.languageId, 'textDocument/didChange', {
      textDocument: { uri: doc.uri, version: doc.version },
      contentChanges: [{ text: doc.text }],
    });
  }

  private async requestCompletion(position: unknown, context: unknown = { triggerKind: 1 }) {
    const doc = this.activeUri && this.docs.get(this.activeUri);
    const lsp = this.ctx.get('lsp');
    if (!doc || !lsp) return;
    const server = lsp.getActiveServer(doc.languageId);
    if (!server) return;
    const version = doc.version;
    this.flushPendingDidChange(doc);
    const response = await lsp.request(doc.languageId, 'textDocument/completion', {
      textDocument: { uri: doc.uri }, position, context,
    });
    if (this.disposed || this.activeUri !== doc.uri || this.docs.get(doc.uri) !== doc ||
        doc.version !== version || lsp.getActiveServer(doc.languageId) !== server) return;
    return response;
  }

  async openFile(filePath: string, opts?: { focus?: boolean }): Promise<EditorDocumentState> {
    const requestedUri = normalizeUri(filePath);
    const existing = this.docs.get(requestedUri);
    if (existing) {
      if (opts?.focus ?? true) {
        this.activeUri = existing.uri;
        this.focusEditorPanel();
      }
      this.rerender();
      return this.toState(existing);
    }

    const loaded = await this.getFsIo().readText(filePath, true);
    const uri = normalizeUri(loaded.uri || loaded.path);
    if (this.externalWrites.has(uri)) {
      throw new Error(`Workspace replace is writing '${loaded.path}'. Try opening it again after it finishes.`);
    }
    if (this.docs.has(uri)) return this.openFile(uri, opts);
    const docPath = fileUriToPath(uri);
    const languageId = detectLanguageId(docPath);
    const doc: InternalDoc = {
      documentId: ++this.nextDocumentId,
      uri,
      path: docPath,
      languageId,
      text: loaded.text,
      savedText: loaded.text,
      encoding: loaded.encoding, bom: loaded.bom,
      lines: splitLines(loaded.text),
      version: 1,
      pendingLspSync: false,
    };
    this.docs.set(uri, doc);
    this.groups.current.tabs.push(uri);
    if (opts?.focus ?? true) {
      this.activeUri = uri;
      this.focusEditorPanel();
    }

    this.syncServer(doc);

    const state = this.toState(doc);
    this.ctx[Context.root].emit('editor/documentOpened', state);
    this.rerender();
    void this.refreshActiveDocumentDiagnosticsFromProviders();
    return state;
  }

  async openSpan(
    span: SourceSpan1Based | LspRange0Based,
    opts?: { focus?: boolean; highlight?: boolean },
  ): Promise<void> {
    const previous = (opts?.focus ?? true) ? this.cursorRange() : undefined;
    const targetPath = isOneBasedSpan(span) ? span.file : fileUriToPath(span.uri);
    const state = await this.openFile(targetPath, { focus: opts?.focus ?? true });
    const doc = this.docs.get(state.uri);
    if (!doc) return;

    const lspRange: LspRange0Based = isOneBasedSpan(span)
      ? toLspRange(span, doc.uri, (line1) => doc.lines[line1 - 1])
      : span;

    if (previous) {
      this.back.push(previous);
      if (this.back.length > 200) this.back.shift();
      this.forward.length = 0;
    }
    doc.activeRange = { ...lspRange };
    doc.highlight = opts?.highlight ?? true;
    if (opts?.focus ?? true) {
      this.activeUri = doc.uri;
    }
    this.rerender();
    if (!this.surface && (opts?.focus ?? true)) {
      scrollFallbackEditorToPosition(this.container, lspRange.start.line, lspRange.start.character);
    }
  }

  updateBuffer(uriOrPath: string, text: string): EditorDocumentState {
    const uri = normalizeUri(uriOrPath);
    const doc = this.docs.get(uri);
    if (!doc) {
      throw new Error(`Document not open in VEdit: '${uri}'`);
    }
    doc.activeRange = undefined;
    doc.text = text;
    doc.lines = splitLines(text);
    doc.version += 1;
    doc.pendingLspSync = true;

    const lsp = this.ctx.get('lsp');
    const server = lsp?.getActiveServer(doc.languageId);
    const isLarge = this.isLargeDocument(doc);
    const debounceMs = isLarge
      ? (server?.largeFileDebounceMs ?? this.cfg.defaultLargeFileDebounceMs)
      : 0;

    if (doc.debounceTimer) {
      clearTimeout(doc.debounceTimer);
      doc.debounceTimer = undefined;
    }

    if (debounceMs > 0) {
      doc.debounceTimer = setTimeout(() => {
        if (!this.disposed) {
          this.flushPendingDidChange(doc);
        }
      }, debounceMs);
    } else {
      this.flushPendingDidChange(doc);
    }

    const state = this.toState(doc);
    this.ctx[Context.root].emit('editor/bufferDirty', {
      uri: doc.uri,
      languageId: doc.languageId,
      version: doc.version,
      isDirty: state.isDirty,
    });
    this.rerender();
    return state;
  }

  async saveDocument(uriOrPath: string): Promise<EditorDocumentState> {
    const uri = normalizeUri(uriOrPath);
    const doc = this.docs.get(uri);
    if (!doc) {
      throw new Error(`Document not open in VEdit: '${uri}'`);
    }
    const pending = this.saving.get(uri);
    if (this.externalWrites.has(uri) || (pending && pending.doc !== doc)) {
      throw new Error(`A write to '${doc.path}' is already in progress.`);
    }
    if (pending?.version === doc.version) return pending.result;

    // Repeated shortcuts share the same save. Queue newer requested snapshots in order.
    this.flushPendingDidChange(doc);
    const textWritten = doc.text;
    const write = () => this.writeSnapshot(doc, textWritten);
    const result = (pending ? pending.result.then(write) : write()).finally(() => {
      if (this.saving.get(uri)?.result === result) this.saving.delete(uri);
    });
    this.saving.set(uri, { doc, version: doc.version, result });
    return result;
  }

  private async writeSnapshot(doc: InternalDoc, textWritten: string, newEncoding?: string): Promise<EditorDocumentState> {
    const uri = doc.uri;
    if (this.disposed || this.docs.get(uri) !== doc) return this.toState(doc);
    const io = this.getFsIo();
    const current = await io.readText(doc.path, false, doc.encoding);
    if (this.disposed || this.docs.get(uri) !== doc) return this.toState(doc);
    if (current.text !== doc.savedText || (doc.bom !== undefined && current.bom !== undefined && current.bom !== doc.bom) ||
        normalizeUri(current.uri || current.path) !== uri) {
      throw new Error(`'${doc.path}' changed on disk. Keep your edits and reopen the file to reconcile them before saving.`);
    }
    await io.writeText(doc.path, textWritten, newEncoding ?? doc.encoding, newEncoding ? undefined : doc.bom);
    if (newEncoding) {
      doc.encoding = newEncoding;
      doc.bom = newEncoding === 'utf-8-bom' || newEncoding.startsWith('utf-16');
    }
    doc.savedText = textWritten;
    if (this.disposed || this.docs.get(uri) !== doc) return this.toState(doc);

    const lsp = this.ctx.get('lsp');
    lsp?.notify(doc.languageId, 'textDocument/didSave', {
      textDocument: { uri: doc.uri },
      text: textWritten,
    });

    const state = this.toState(doc);
    this.ctx[Context.root].emit('editor/bufferDirty', {
      uri: doc.uri,
      languageId: doc.languageId,
      version: doc.version,
      isDirty: state.isDirty,
    });
    this.rerender();
    return state;
  }

  closeDocument(uriOrPath: string): void {
    const uri = normalizeUri(uriOrPath);
    const doc = this.docs.get(uri);
    if (!doc) return;
    if (doc.debounceTimer) {
      clearTimeout(doc.debounceTimer);
      doc.debounceTimer = undefined;
    }
    this.docs.delete(uri);
    if (this.pendingDiff && normalizeUri(this.pendingDiff.req.uri) === uri) {
      this.pendingDiff.resolve('rejected');
    }
    this.ctx[Context.root].emit('editor/documentClosed', this.toState(doc));
    this.lastProblemsKey = undefined;
    this.diagnosticsByUri.delete(uri);
    this.lspItems.delete(uri);
    this.providerItems.delete(uri);
    const lsp = this.ctx.get('lsp');
    lsp?.notify(doc.languageId, 'textDocument/didClose', {
      textDocument: { uri: doc.uri },
    });
    for (const group of this.groups.all) group.remove(uri);
    this.rerender();
    this.models.get(uri)?.dispose();
    this.models.delete(uri);
  }

  getDocumentText(uriOrPath: string): string | undefined {
    return this.docs.get(normalizeUri(uriOrPath))?.text;
  }

  getDiagnosticsForUri(uriOrPath: string): ReadonlyArray<LspDiagnosticItem> {
    return this.diagnosticsByUri.get(normalizeUri(uriOrPath)) ?? [];
  }

  getDecorations(uriOrPath: string): ReadonlyArray<EditorDecorationSpec> {
    const targetUri = normalizeUri(uriOrPath);
    const out: EditorDecorationSpec[] = [];
    for (const list of this.decorationLayers.values()) {
      for (const spec of list) {
        if (normalizeUri(spec.range.uri) === targetUri) {
          out.push(spec);
        }
      }
    }
    return out;
  }

  getDocumentState(uriOrPath: string): EditorDocumentState | undefined {
    const doc = this.docs.get(normalizeUri(uriOrPath));
    return doc ? this.toState(doc) : undefined;
  }

  async withExternalWrites<T>(
    paths: readonly string[],
    write: () => Promise<{ readonly value: T; readonly modifiedPaths: readonly string[] }>,
  ): Promise<T> {
    const uris = new Set(paths.map(normalizeUri));
    for (const uri of uris) {
      const doc = this.docs.get(uri);
      if (doc && doc.savedText !== doc.text) {
        throw new Error(`Save or close '${doc.path}' before updating the file on disk.`);
      }
      if (this.externalWrites.has(uri) || this.saving.has(uri)) {
        throw new Error(`Wait for the current write to '${fileUriToPath(uri)}' before updating the file on disk.`);
      }
    }
    for (const uri of uris) this.externalWrites.add(uri);
    try {
      const result = await write();
      const refreshes = await Promise.allSettled(result.modifiedPaths.map(async (path) => {
        const uri = normalizeUri(path);
        const doc = this.docs.get(uri);
        if (!doc || doc.text !== doc.savedText) return;
        const version = doc.version;
        const loaded = await this.getFsIo().readText(path);
        if (this.disposed || this.docs.get(uri) !== doc || doc.version !== version) return;
        doc.savedText = loaded.text;
        doc.encoding = loaded.encoding;
        doc.bom = loaded.bom;
        this.updateBuffer(uri, loaded.text);
      }));
      for (const refresh of refreshes) {
        if (refresh.status === 'rejected') this.showSaveError(refresh.reason);
      }
      return result.value;
    } finally {
      for (const uri of uris) this.externalWrites.delete(uri);
    }
  }

  async previewPatchDiff(req: PatchPreviewRequest): Promise<'accepted' | 'rejected'> {
    const targetUri = normalizeUri(req.uri);
    const doc = this.docs.get(targetUri);
    if (!doc || this.disposed || this.externalWrites.has(targetUri) || doc.text !== req.originalText ||
        (req.documentRevision && (doc.documentId !== req.documentRevision.documentId ||
          doc.version !== req.documentRevision.version))) {
      return 'rejected';
    }
    const version = doc.version;
    const reviewer = this.cfg.diffReviewer;
    if (!reviewer && !this.container) return 'rejected';

    this.pendingDiff?.resolve('rejected');
    return new Promise<'accepted' | 'rejected'>((resolve, reject) => {
      const settle = (decision: 'accepted' | 'rejected') => {
        if (this.pendingDiff?.resolve !== settle) return;
        this.pendingDiff = undefined;
        const accepted = decision === 'accepted' && !this.disposed &&
          this.docs.get(targetUri) === doc && doc.version === version && !this.externalWrites.has(targetUri);
        if (accepted) this.updateBuffer(targetUri, req.proposedText);
        this.rerender();
        resolve(accepted ? 'accepted' : 'rejected');
      };
      this.pendingDiff = { req, resolve: settle };
      this.rerender();
      if (reviewer) {
        void Promise.resolve().then(() => reviewer(req)).then(settle, (error: unknown) => {
          if (this.pendingDiff?.resolve !== settle) return;
          this.pendingDiff = undefined;
          this.rerender();
          reject(error);
        });
      }
    });
  }

  registerInlayProvider(
    id: string,
    provider: (uri: string, range: LspRange0Based) => Promise<InlayHintItem[]>,
  ): Dispose {
    this.inlayProviders.set(id, provider);
    return trackCallerEffect(this.ctx, () => {
      if (this.inlayProviders.get(id) === provider) {
        this.inlayProviders.delete(id);
      }
    });
  }

  registerDecorationLayer(layerId: string, decorations: EditorDecorationSpec[]): Dispose {
    this.decorationLayers.set(layerId, decorations);
    this.syncDecorationsToAdapter();
    this.rerender();
    return trackCallerEffect(this.ctx, () => {
      if (this.decorationLayers.get(layerId) === decorations) {
        this.decorationLayers.delete(layerId);
        this.syncDecorationsToAdapter();
        this.rerender();
      }
    });
  }

  getOpenDocuments(): ReadonlyArray<EditorDocumentState> {
    return Array.from(this.docs.values()).map((d) => this.toState(d));
  }

  async queryInlayHints(uriOrPath: string, range: LspRange0Based): Promise<InlayHintItem[]> {
    const uri = normalizeUri(uriOrPath);
    const out: InlayHintItem[] = [];
    for (const provider of this.inlayProviders.values()) {
      out.push(...(await provider(uri, range)));
    }
    return out;
  }

  private async refreshActiveDocumentDiagnosticsFromProviders(): Promise<void> {
    const diagnosticsSvc = this.ctx.get('diagnostics');
    if (!diagnosticsSvc || this.disposed) return;
    const generation = ++this.diagnosticGeneration;
    try {
      const items: EvaluatedDiagnostic[] = [];
      do {
        const page = await diagnosticsSvc.queryDiagnostics({ limit: 1000, offset: items.length });
        if (this.disposed || generation !== this.diagnosticGeneration) return;
        items.push(...page.items);
        if (!page.items.length || items.length >= page.total) break;
      } while (true);
      this.lastProblemsKey = undefined;
      const openByUri = new Map<string, typeof items>();
      for (const item of items) {
        if (item.waived_by) continue;
        const uri = normalizeUri(item.span.file);
        if (!this.docs.has(uri)) continue;
        const list = openByUri.get(uri) ?? [];
        list.push(item);
        openByUri.set(uri, list);
      }
      this.providerProblems = items.filter(item => !item.waived_by).map(item => ({
        uri: normalizeUri(item.span.file), span: item.span, source: item.providerId,
        rule: item.rule_name || item.rule_id, message: item.message,
        severity: item.severity === 'Error' ? 1 : item.severity === 'Warning' ? 2 : 3,
      }));
      for (const doc of this.docs.values()) {
        const mapped: LspDiagnosticItem[] = [];
        for (const item of openByUri.get(doc.uri) ?? []) {
          const lspRange = toLspRange(item.span, doc.uri, (line1) => doc.lines[line1 - 1]);
          mapped.push({
            range: { start: lspRange.start, end: lspRange.end },
            severity:
              item.severity === 'Error'
                ? 1
                : item.severity === 'Warning'
                  ? 2
                  : item.severity === 'Info'
                    ? 3
                    : 4,
            code: item.rule_id,
            data: { rule: item.rule_name },
            source: item.providerId,
            message: item.message,
          });
        }
        this.providerItems.set(doc.uri, mapped);
        this.mergeItems(doc.uri);
      }
      this.rerender();
    } catch {
      // Graceful degradation if diagnostic provider is temporarily degraded.
    }
  }

  private syncDecorationsToAdapter(): void {
    if (!this.cfg.monacoAdapter || !this.activeUri) return;
    this.cfg.monacoAdapter.setDecorations(this.activeUri, this.getDecorations(this.activeUri));
  }

  getActiveDocument() {
    return this.activeUri ? this.getDocumentState(this.activeUri) : undefined;
  }

  private cancelCompletions() {
    for (const group of this.groups.all) {
      group.surface?.cancel();
      if (group.element) cancelFallbackInlineCompletion(group.element);
    }
  }

  registerInlineCompletionProvider(provider: InlineCompletionProvider): Dispose {
    this.cancelCompletions();
    this.completionProvider = provider;
    return trackCallerEffect(this.ctx, () => {
      if (this.completionProvider !== provider) return;
      this.completionProvider = undefined;
      this.cancelCompletions();
    });
  }

  async triggerInlineCompletion(): Promise<boolean> {
    if (this.surface) return this.surface.trigger();
    return this.container ? triggerFallbackInlineCompletion(this.container) : false;
  }

  private showSaveError(error: unknown): void {
    this.saveError = error instanceof Error ? error.message : String(error);
    this.ctx.get('activity')?.failure('VEdit', 'Save failed', error);
    this.rerender();
  }

  private disposePane(group: EditorGroup) {
    group.surface?.dispose();
    group.surface = undefined;
    group.callbacks = undefined;
    if (group.element) cancelFallbackInlineCompletion(group.element);
    group.element?.remove();
    group.element = undefined;
  }

  private disposePanes() {
    this.editorHost = undefined;
    for (const group of this.groups.all) this.disposePane(group);
    for (const model of this.models.values()) model.dispose();
    this.models.clear();
  }

  private closeTab(group: EditorGroup, uri: string) {
    if (!group.tabs.includes(uri)) return;
    if (!this.groups.all.some(other => other !== group && other.tabs.includes(uri))) {
      const doc = this.docs.get(uri);
      if (doc && doc.savedText !== doc.text && typeof document !== 'undefined' && document.body) {
        const dialog = document.createElement('dialog');
        dialog.className = 'vp-vedit-close-dialog';
        const message = document.createElement('p');
        message.textContent = 'Save changes to ' + doc.path + ' before closing?';
        dialog.append(message);
        const version = doc.version;
        for (const label of ['Save', 'Discard', 'Cancel']) {
          const button = document.createElement('button');
          button.className = 'vp-btn';
          button.textContent = label;
          button.onclick = () => {
            dialog.close();
            if (label === 'Cancel' || this.docs.get(uri) !== doc || doc.version !== version) return;
            if (label === 'Discard') this.closeDocument(uri);
            else void this.saveDocument(uri).then(saved => {
              if (!saved.isDirty && this.docs.get(uri) === doc && doc.text === doc.savedText) this.closeDocument(uri);
            }).catch(error => this.showSaveError(error));
          };
          dialog.append(button);
        }
        dialog.onclose = () => dialog.remove();
        document.body.append(dialog);
        dialog.showModal();
      } else this.closeDocument(uri);
    } else {
      group.remove(uri);
      this.rerender();
    }
  }

  private focusGroup(group: EditorGroup) {
    if (this.groups.current === group || !this.groups.all.includes(group)) return;
    this.groups.current = group;
    this.rerender();
  }

  private split(edge: Edge, uri = this.activeUri) {
    if (!uri || this.cfg.monacoAdapter) return;
    const source = this.groups.current;
    this.groups.move(source, uri, source, 0, edge, true);
    this.rerender();
  }

  private mountGroup(group: EditorGroup) {
    const el = document.createElement('div');
    el.className = 'vp-editor-group';
    group.element = el;
    el.addEventListener('focusin', () => this.focusGroup(group));
    el.addEventListener('pointerdown', () => this.focusGroup(group), true);
    const locate = (event: DragEvent) => {
      const target = event.target as HTMLElement;
      const tab = target.closest<HTMLElement>('.vp-vedit-tab');
      if (tab) {
        const box = tab.getBoundingClientRect();
        return { index: Number(tab.dataset.index) + Number(event.clientX > box.left + box.width / 2), tab };
      }
      const rect = el.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width;
      const y = (event.clientY - rect.top) / rect.height;
      const edge: Edge | undefined = target.closest('.vp-vedit-tabs') ? undefined :
        x < .25 ? 'left' : x > .75 ? 'right' : y < .25 ? 'top' : y > .75 ? 'bottom' : undefined;
      return { index: group.tabs.length, edge };
    };
    const clear = () => {
      delete el.dataset.drop;
      el.querySelector('[data-insert]')?.removeAttribute('data-insert');
    };
    el.addEventListener('dragover', event => {
      if (!this.dragging) return;
      event.preventDefault();
      event.stopPropagation();
      clear();
      const { index, tab, edge } = locate(event);
      if (tab) tab.dataset.insert = index === Number(tab.dataset.index) ? 'before' : 'after';
      else el.dataset.drop = edge ?? 'center';
    }, true);
    el.addEventListener('dragleave', event => { if (!el.contains(event.relatedTarget as Node | null)) clear(); });
    el.addEventListener('drop', event => {
      if (!this.dragging) return;
      event.preventDefault();
      event.stopPropagation();
      const { index, edge } = locate(event);
      clear();
      this.groups.move(this.dragging.group, this.dragging.uri, group, index, edge, !!edge);
      this.dragging = undefined;
      this.rerender();
    }, true);
    if (this.cfg.useMonaco && !this.cfg.plainTextOnly) {
      void import('./surface.js').then(({ createSurface }) => {
        if (this.disposed || group.element !== el || !group.callbacks) return;
        group.surface = createSurface(this.ctx, el, group.callbacks, () => this.refreshProblems(), this.models);
        this.rerender();
      }).catch(error => this.ctx.get('activity')?.failure('VEdit', 'Cannot start editor', error));
    }
    return el;
  }

  private rerender(): void {
    if (this.disposed) return;
    this.groups.prune(group => this.disposePane(group));
    if (this.lastActive !== this.activeUri) {
      this.lastActive = this.activeUri;
      this.ctx[Context.root].emit('editor/activeDocumentChanged', this.getActiveDocument());
    }
    const activeDoc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
    if (this.cfg.monacoAdapter && activeDoc) {
      this.cfg.monacoAdapter.setDocument({
        uri: activeDoc.uri,
        languageId: activeDoc.languageId,
        text: activeDoc.text,
        activeLine0: activeDoc.activeRange?.start.line,
        activeChar0: activeDoc.activeRange?.start.character,
      });
      this.cfg.monacoAdapter.setDiagnostics(
        activeDoc.uri,
        this.getDiagnosticsForUri(activeDoc.uri),
      );
      this.cfg.monacoAdapter.setDecorations(activeDoc.uri, this.getDecorations(activeDoc.uri));
      return;
    }

    const host = this.editorHost;
    if (host && !this.cfg.monacoAdapter) {
      const { all, current } = this.groups;
      this.groups.layout(host, group => this.mountGroup(group));
      for (const group of all) {
        group.element!.classList.toggle('vp-editor-focused', group === current);
        this.renderGroup(group);
      }
    }
    this.refreshProblems();
  }

  private renderGroup(group: EditorGroup) {
    const activeDoc = group.active ? this.docs.get(group.active) : undefined;
    renderFallbackEditorPanel(
      group.element!,
      {
        activeDoc: activeDoc ? this.toState(activeDoc) : undefined,
        activeText: activeDoc?.text ?? '',
        savedText: activeDoc?.savedText,
        encoding: activeDoc?.encoding,
        highlight: activeDoc?.highlight,
        focused: group === this.groups.current,
        openDocs: group.tabs.map(uri => this.toState(this.docs.get(uri)!)),
        diagnostics: activeDoc ? this.getDiagnosticsForUri(activeDoc.uri) : [],
        decorations: activeDoc ? this.getDecorations(activeDoc.uri) : [],
        pendingDiff: group === this.groups.current ? this.pendingDiff : undefined,
        saveError: this.saveError,
      },
      group.callbacks = {
        surface: group.surface,
        onDrag: uri => { this.dragging = uri ? { group, uri } : undefined; },
        onSplit: () => this.split('right', group.active),
        plainTextOnly: this.cfg.plainTextOnly,
        onSelectDoc: (uri) => {
          this.groups.current = group;
          group.active = uri;
          this.rerender();
        },
        onEditDoc: (uri, text) => {
          this.updateBuffer(uri, text);
        },
        onSaveDoc: (uri) => {
          this.saveError = undefined;
          this.rerender();
          void this.saveDocument(uri).catch((error: unknown) => this.showSaveError(error));
        },
        onCloseDoc: (uri) => {
          this.closeTab(group, uri);
        },
        onCompletion: (position, context) => this.requestCompletion(position, context),
        onInlineCompletion: async (prefix, suffix) => {
          const doc = group.active && this.docs.get(group.active);
          if (!doc || !this.completionProvider) return undefined;
          return this.completionProvider({ uri: doc.uri, languageId: doc.languageId, prefix, suffix });
        },
        onCompletionError: (error) => this.showSaveError(error),
        onJumpUpstream: () => {
          void this.ctx.get('command')?.executeCommand('editor.jumpToUpstreamSource');
        },
        onFormatDoc: () => {
          void this.ctx.get('command')?.executeCommand('editor.format');
        },
        onGotoDefinition: (pos) => {
          void this.ctx.get('command')?.executeCommand('editor.gotoDefinition', pos);
        },
        onFindReferences: (pos) => {
          void this.ctx.get('command')?.executeCommand('editor.findReferences', pos);
        },
        onNavigateDiagnostic: (forward) => {
          this.navigateDiagnostic(forward);
        },
        onEditorContextMenu: (pos, info) => {
          this.focusGroup(group);
          this.showEditorContextMenu(pos, info);
        },
        onTabContextMenu: (pos, doc, idx, total) => {
          this.focusGroup(group);
          this.showTabContextMenu(pos, doc, idx, total);
        },
      },
    );
  }

  private copyToClipboard(text: string): void {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
  }

  private relativeToWorkspace(fullPath: string): string {
    const root = this.ctx.get('workspace')?.getActiveSnapshot()?.rootDir;
    if (!root) return fullPath;
    const prefix = root.endsWith('/') ? root : `${root}/`;
    return fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : fullPath;
  }

  private navigateDiagnostic(forward: boolean): boolean {
    const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
    if (!doc) return false;
    const diags = [...this.getDiagnosticsForUri(doc.uri)].sort((a, b) =>
      a.range.start.line !== b.range.start.line
        ? a.range.start.line - b.range.start.line
        : a.range.start.character - b.range.start.character,
    );
    if (diags.length === 0) return false;
    const cursor = this.surface?.position() ?? getFallbackEditorCursor(this.container) ??
      doc.activeRange?.start ?? { line: 0, character: 0 };
    let target = diags[0]!;
    if (forward) {
      target =
        diags.find(
          (d) =>
            d.range.start.line > cursor.line ||
            (d.range.start.line === cursor.line && d.range.start.character > cursor.character),
        ) ?? diags[0]!;
    } else {
      const reversed = [...diags].reverse();
      target =
        reversed.find(
          (d) =>
            d.range.start.line < cursor.line ||
            (d.range.start.line === cursor.line && d.range.start.character < cursor.character),
        ) ?? diags[diags.length - 1]!;
    }
    if (this.surface) {
      const origin = this.cursorRange();
      if (origin) this.back.push(origin);
      this.forward.length = 0;
    }
    doc.highlight = true;
    doc.activeRange = {
      __coordBrand: 'lsp-0based-utf16',
      uri: doc.uri,
      start: target.range.start,
      end: target.range.end,
    };
    if (!this.surface) scrollFallbackEditorToPosition(this.container, target.range.start.line, target.range.start.character);
    this.rerender();
    return true;
  }

  private showEditorContextMenu(
    pos: { readonly x: number; readonly y: number },
    info: EditorContextMenuInfo,
  ): void {
    const menu = this.ctx.get('contextMenu');
    if (!menu) return;
    const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
    if (!doc) return;

    const lspServer = this.ctx.get('lsp')?.getActiveServer(doc.languageId);
    const hasLsp = Boolean(lspServer);
    const lspDisabledTip = hasLsp
      ? undefined
      : `No language server active for '${doc.languageId}'`;
    const diags = this.getDiagnosticsForUri(doc.uri);
    const hasDiags = diags.length > 0;
    const cursorPos = { line: info.line, character: info.character };
    const searchToken = info.wordAtCursor;

    const items: ContextMenuItem[] = [
      {
        label: 'Undo',
        shortcut: 'Ctrl+Z',
        action: () => performFallbackEditorEditAction(this.container, 'undo'),
      },
      {
        label: 'Redo',
        shortcut: 'Ctrl+Y',
        action: () => performFallbackEditorEditAction(this.container, 'redo'),
      },
      { separator: true },
      {
        label: 'Cut',
        shortcut: 'Ctrl+X',
        disabled: !info.hasSelection,
        action: () => performFallbackEditorEditAction(this.container, 'cut'),
      },
      {
        label: 'Copy',
        shortcut: 'Ctrl+C',
        disabled: !info.hasSelection,
        action: () => performFallbackEditorEditAction(this.container, 'copy'),
      },
      {
        label: 'Paste',
        shortcut: 'Ctrl+V',
        action: () => performFallbackEditorEditAction(this.container, 'paste'),
      },
      {
        label: 'Select All',
        shortcut: 'Ctrl+A',
        action: () => performFallbackEditorEditAction(this.container, 'selectAll'),
      },
      {
        label: 'Find in File…',
        shortcut: shortcut('Ctrl+f'),
        action: () => performFallbackEditorEditAction(this.container, 'find'),
      },
      { separator: true },
      { label: 'Replace…', shortcut: shortcut('Ctrl+h'), action: () => this.surface?.action('replace') },
      { label: 'Cursors at Line Ends', shortcut: shortcut('Alt+Shift+i'), action: () => this.surface?.action('lineEnds') },
      { label: 'Select Last Character of Each Line', shortcut: shortcut('Alt+Shift+end'), action: () => this.surface?.action('lastColumn') },
      { sectionHeader: 'Language Server' },
      ...(this.surface ? [{ label: 'Trigger Suggest', shortcut: 'Ctrl+Space',
        action: () => this.surface?.action('editor.action.triggerSuggest') }] : []),
      { label: 'Trace Drivers', shortcut: shortcut('Alt+Shift+d'), action: () => void this.trace('drivers', cursorPos) },
      { label: 'Trace Loads', shortcut: shortcut('Alt+Shift+l'), action: () => void this.trace('loads', cursorPos) },
      { label: 'Show Driver Tree', action: () => void this.trace('drivers', cursorPos, 'tree') },
      { label: 'Show Load Tree', action: () => void this.trace('loads', cursorPos, 'tree') },
      {
        label: 'Go to Definition',
        shortcut: shortcut('f12'),
        disabled: !hasLsp,
        tooltip: lspDisabledTip,
        action: () => void this.ctx.get('command')?.executeCommand('editor.gotoDefinition', cursorPos),
      },
      {
        label: 'Find References',
        shortcut: shortcut('Shift+f12'),
        disabled: !hasLsp,
        tooltip: lspDisabledTip,
        action: () => void this.ctx.get('command')?.executeCommand('editor.findReferences', cursorPos),
      },
      {
        label: 'Format Document',
        shortcut: shortcut('Alt+Shift+f'),
        disabled: !hasLsp,
        tooltip: lspDisabledTip,
        action: () => void this.ctx.get('command')?.executeCommand('editor.format'),
      },
      {
        label: 'Show Hover',
        disabled: !hasLsp,
        tooltip: lspDisabledTip,
        action: () => void this.ctx.get('command')?.executeCommand('editor.hover', cursorPos),
      },
      ...(this.completionProvider ? [{
        label: 'Trigger Inline Completion',
        action: () => void this.triggerInlineCompletion(),
      }] : []),
      { separator: true },
      { sectionHeader: 'Project' },
      ...(this.ctx.get('command')?.listCommands().some(cmd => cmd.id === 'chipinsight.showFile') ? [{
        label: 'Show File Findings in ChipInsight',
        action: async () => { await this.ctx.command.executeCommand('chipinsight.showFile', doc.path); },
      }] : []),
      {
        label: searchToken ? `Search '${searchToken}' in Workspace` : 'Search in Workspace…',
        shortcut: 'Ctrl+Shift+F',
        action: () => {
          this.ctx.get('layout')?.openPanel({
            id: 'vp-search-panel',
            title: 'Search',
            component: 'search-panel',
            location: 'left',
          });
          if (searchToken) {
            void this.ctx.get('command')?.executeCommand('search.query', searchToken).catch(() => {});
          }
        },
      },
      {
        label: 'Jump to Upstream Generated Source',
        action: () => void this.ctx.get('command')?.executeCommand('editor.jumpToUpstreamSource'),
      },
      {
        label: 'Reveal in Files Explorer',
        action: () => void this.ctx.get('command')?.executeCommand('workspace.revealFile', doc.path).catch(() => {}),
      },
      {
        label: 'Show File History',
        action: () => {
          this.ctx.get('layout')?.openPanel({
            id: 'vp-vcs-panel', title: 'Source Control', component: 'vcs-panel', location: 'left',
          });
          void this.ctx.get('command')?.executeCommand('vcs.fileHistory', doc.path).catch(() => {});
        },
      },
      {
        label: 'Show Line Blame (VCS)',
        action: () => {
          this.ctx.get('layout')?.openPanel({
            id: 'vp-vcs-panel',
            title: 'Source Control',
            component: 'vcs-panel',
            location: 'left',
          });
          void this.ctx.get('command')?.executeCommand('vcs.blame', doc.path).catch(() => {});
        },
      },
      { separator: true },
      { sectionHeader: 'Diagnostics' },
      {
        label: 'Next Diagnostic',
        shortcut: shortcut('f8'),
        disabled: !hasDiags,
        tooltip: hasDiags ? undefined : 'No diagnostics in this file',
        action: () => void this.navigateDiagnostic(true),
      },
      {
        label: 'Previous Diagnostic',
        shortcut: shortcut('Shift+f8'),
        disabled: !hasDiags,
        tooltip: hasDiags ? undefined : 'No diagnostics in this file',
        action: () => void this.navigateDiagnostic(false),
      },
      { separator: true },
      {
        label: 'Insert HDL Snippet',
        submenu: [
          {
            label: 'Module skeleton',
            action: () =>
              insertSnippetInFallbackEditor(
                this.container,
                'module new_module (\n  input  logic clk,\n  input  logic rst_n\n);\n\nendmodule\n',
              ),
          },
          {
            label: 'always_ff block',
            action: () =>
              insertSnippetInFallbackEditor(
                this.container,
                'always_ff @(posedge clk or negedge rst_n) begin\n  if (!rst_n) begin\n    \n  end else begin\n    \n  end\nend\n',
              ),
          },
          {
            label: 'case statement',
            action: () =>
              insertSnippetInFallbackEditor(
                this.container,
                'always_comb begin\n  case (sel)\n    default: ;\n  endcase\nend\n',
              ),
          },
        ],
      },
    ];

    menu.show(pos, items);
  }

  private showTabContextMenu(
    pos: { readonly x: number; readonly y: number },
    doc: EditorDocumentState,
    index: number,
    total: number,
  ): void {
    const menu = this.ctx.get('contextMenu');
    if (!menu) return;
    const group = this.groups.current;
    const openUris = [...group.tabs];
    const allUris = [...this.docs.keys()];

    menu.show(pos, [
      { label: 'Split Right', action: () => this.split('right', doc.uri) },
      { label: 'Split Down', action: () => this.split('bottom', doc.uri) },
      { label: 'Compare With…', disabled: allUris.length < 2,
        submenu: allUris.filter(u => u !== doc.uri).map(u => ({ label: this.relativeToWorkspace(fileUriToPath(u)),
          action: () => void this.ctx.command.executeCommand('editor.compareFiles', u, doc.uri) })) },
      {
        label: 'Close',
        action: () => this.closeTab(group, doc.uri),
      },
      {
        label: 'Close Others',
        disabled: total <= 1,
        action: () => {
          for (const u of openUris) {
            if (u !== doc.uri) this.closeTab(group, u);
          }
        },
      },
      {
        label: 'Close to the Left',
        disabled: index <= 0,
        action: () => {
          for (const u of openUris.slice(0, index)) {
            this.closeTab(group, u);
          }
        },
      },
      {
        label: 'Close to the Right',
        disabled: index + 1 >= total,
        action: () => {
          for (const u of openUris.slice(index + 1)) {
            this.closeTab(group, u);
          }
        },
      },
      {
        label: 'Close All',
        action: () => {
          for (const u of openUris) {
            this.closeTab(group, u);
          }
        },
      },
      { separator: true },
      {
        label: 'Save',
        shortcut: 'Ctrl+S',
        disabled: !doc.isDirty,
        action: () => void this.saveDocument(doc.uri).catch((e: unknown) => this.showSaveError(e)),
      },
      {
        label: 'Copy Path',
        disabled: !doc.path,
        action: () => this.copyToClipboard(doc.path),
      },
      {
        label: 'Copy Relative Path',
        disabled: !doc.path,
        action: () => this.copyToClipboard(this.relativeToWorkspace(doc.path)),
      },
      {
        label: 'Reveal in Files Explorer',
        disabled: !doc.path,
        action: () => void this.ctx.get('command')?.executeCommand('workspace.revealFile', doc.path).catch(() => {}),
      },
    ]);
  }

  private focusEditorPanel(): void {
    const layout = this.ctx.get('layout');
    if (!layout) return;
    layout.openPanel({
      id: 'vp-vedit-editor',
      title: 'VEdit',
      component: 'vedit-editor',
      location: 'center',
    });
  }

  private cursorRange(): LspRange0Based | undefined {
    if (!this.activeUri) return;
    const pos = this.surface?.position() ?? getFallbackEditorCursor(this.container);
    if (!pos) return this.docs.get(this.activeUri)?.activeRange;
    return { __coordBrand: 'lsp-0based-utf16', uri: this.activeUri, start: pos, end: pos };
  }

  private async navigateHistory(from: LspRange0Based[], to: LspRange0Based[]) {
    const target = from.at(-1);
    if (!target) return;
    const current = this.cursorRange();
    await this.openFile(target.uri);
    from.pop();
    if (current) to.push(current);
    const doc = this.docs.get(target.uri);
    if (!doc) return;
    doc.activeRange = { ...target };
    doc.highlight = true;
    this.rerender();
  }

  private mergeItems(uri: string) {
    this.diagnosticsByUri.set(uri, mergeDiagnostics(...(this.lspItems.get(uri)?.values() ?? []), this.providerItems.get(uri) ?? []));
    this.lastProblemsKey = undefined;
  }

  private moduleAt(doc: InternalDoc, line: number) {
    if (this.moduleCache?.uri !== doc.uri || this.moduleCache.text !== doc.text) {
      this.moduleCache = { uri: doc.uri, text: doc.text, ranges: modules(doc.text) };
    }
    return this.moduleCache.ranges.find(r => line >= r.first && line <= r.last);
  }

  private lastProblemsKey?: string;
  private refreshProblems() {
    if (!this.problems) return;
    const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
    const line = this.cursorRange()?.start.line ?? 0;
    const mod = doc && this.moduleAt(doc, line);
    const key = JSON.stringify([doc?.uri, mod]);
    if (key === this.lastProblemsKey) return;
    this.lastProblemsKey = key;
    const all = this.providerProblems.filter(p => !this.docs.has(p.uri));
    for (const [uri, list] of this.diagnosticsByUri) {
      for (const item of list) {
        all.push({
          uri, rule: String(item.data?.rule || item.code || item.message.split('\n')[0]),
          severity: item.severity ?? 3, source: item.source, message: item.message,
          span: { __coordBrand: 'lsp-0based-utf16', uri, ...item.range },
        });
      }
    }
    this.problems({ uri: doc?.uri, mod }, all);
  }

  private renderResults() {
    const el = this.resultsHost;
    if (!el) return;
    el.replaceChildren();
    if (!this.results) return;
    const title = document.createElement('strong');
    title.textContent = this.results.label;
    el.append(title);
    for (const { label, span } of this.results.results) {
      const button = document.createElement('button');
      const location = span && ('start' in span ? span.uri + ':' + (span.start.line + 1) : span.file + ':' + span.start_line);
      button.textContent = label + (location ? '    ' + this.relativeToWorkspace(fileUriToPath(location)) : '');
      button.disabled = !span;
      if (span) button.onclick = () => void this.openSpan(span).catch(error => this.ctx.get('activity')?.failure('VEdit', 'Jump failed', error));
      el.append(button);
    }
  }

  private showResults(result: Awaited<ReturnType<typeof traceSignal>>) {
    this.results = result;
    this.ctx.layout.openPanel({ id: 'vp-vedit-results', component: 'vedit-results', title: 'Signal & References', location: 'bottom' });
    this.renderResults();
  }

  private async trace(direction: 'drivers' | 'loads', pos?: {line: number; character: number},
    mode: 'navigate' | 'tree' = 'navigate') {
    const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
    const origin = this.cursorRange()?.start;
    const target = pos ?? origin;
    if (!doc || !target) return;
    const generation = ++this.traceGeneration;
    const version = doc.version;
    this.flushPendingDidChange(doc);
    const current = () => !this.disposed && generation === this.traceGeneration && doc.uri === this.activeUri;
    try {
      const result = await traceSignal(this.ctx, doc, target, direction, this.moduleAt(doc, target.line)?.name, mode);
      if (!current()) return;
      if (version !== doc.version || this.docs.get(doc.uri) !== doc) {
        this.showResults({ label: 'Source changed. Trace again.', results: [] });
        return;
      }
      const cursor = this.cursorRange()?.start;
      if (cursor?.line !== origin?.line || cursor?.character !== origin?.character) return;
      if (result.jump) {
        await this.openSpan(result.jump);
      } else if (result.graph && this.ctx.command.listCommands().some(cmd => cmd.id === 'schematic.renderSubgraph')) {
        await this.ctx.command.executeCommand('schematic.renderSubgraph', result.graph);
      } else {
        this.showResults(result);
      }
      return result;
    } catch (err) {
      if (current()) this.showResults({ label: String(err), results: [] });
    }
  }

  private async changeEncoding(mode: unknown, encoding: unknown, uri: unknown) {
    if (typeof uri !== 'string' || typeof encoding !== 'string') return;
    const doc = this.docs.get(uri);
    if (!doc) return;
    if (this.saving.has(uri) || this.externalWrites.has(uri)) throw new Error('Wait for the current save to finish.');
    this.saveError = undefined;
    if (mode === 'Reopen') {
      if (doc.savedText !== doc.text) throw new Error('Save your changes before reopening with another encoding.');
      const version = doc.version;
      const loaded = await this.getFsIo().readText(doc.path, false, encoding);
      if (this.disposed || this.docs.get(uri) !== doc || doc.version !== version ||
          this.saving.has(uri) || this.externalWrites.has(uri) || normalizeUri(loaded.uri || loaded.path) !== uri) {
        throw new Error('Document changed while reopening.');
      }
      doc.savedText = loaded.text;
      doc.encoding = loaded.encoding ?? encoding;
      doc.bom = loaded.bom;
      this.updateBuffer(uri, loaded.text);
    } else if (mode === 'Save') {
      this.flushPendingDidChange(doc);
      const result = this.writeSnapshot(doc, doc.text, encoding).finally(() => {
        if (this.saving.get(uri)?.result === result) this.saving.delete(uri);
      });
      this.saving.set(uri, { doc, version: doc.version, result });
      await result;
    }
  }

  private comparisonId = 0;
  private async openComparison(request: Comparison) {
    if (!request?.left || !request.right) return;
    const side = async (path?: string) => {
      if (!path) return;
      const state = await this.openFile(path, { focus: false });
      const doc = this.docs.get(state.uri)!;
      let expected = doc.version;
      const change = (text: string) => {
        if (this.docs.get(doc.uri) !== doc || doc.version !== expected || this.externalWrites.has(doc.uri)) {
          throw new Error('VEdit buffer changed. Reopen comparison before applying changes.');
        }
        if (text !== doc.text) expected = this.updateBuffer(doc.uri, text).version;
      };
      const ensureSaved = (text: string) => {
        if (this.docs.get(doc.uri) !== doc || doc.version !== expected || doc.text !== text ||
            doc.savedText !== text || this.externalWrites.has(doc.uri) || this.saving.has(doc.uri)) {
          throw new Error('Working buffer has changed. Review the current file before marking it resolved.');
        }
      };
      return { doc, change, ensureSaved, save: async (text: string) => {
        change(text);
        const result = await this.saveDocument(doc.uri);
        if (result.isDirty || result.version !== expected || this.docs.get(doc.uri) !== doc) throw new Error('Buffer changed while saving.');
      } };
    };
    const left = await side(request.leftPath);
    const right = await side(request.path);
    if (request.base && (!right || right.doc.savedText !== right.doc.text ||
        (request.workingText !== undefined && right.doc.text !== request.workingText))) {
      throw new Error('The working copy has changed. Save or reconcile your edits before merging.');
    }
    const { mountComparison } = await import('./compare.js');
    const id = 'vedit-compare-' + (++this.comparisonId);
    const unregister = this.ctx.layout.registerPanelComponent(id, host => {
      const dispose = mountComparison(host, {
        ...request,
        left: left ? { ...request.left, text: left.doc.text } : request.left,
        right: !request.base && right ? { ...request.right, text: right.doc.text } : request.right,
        onResolved: request.onResolved && right ? async text => {
          right.ensureSaved(text);
          await request.onResolved!(text);
        } : undefined,
        onChange: (key, text) => (key === 'left' ? left : right)?.change(text),
      }, async (key, text) => {
        const target = key === 'left' ? left : right;
        if (!target) throw new Error('Read-only version');
        await target.save(text);
      });
      return () => { dispose(); unregister(); };
    });
    this.ctx.layout.openPanel({ id, component: id, title: request.title, location: 'center' });
  }

  private registerCommands(ctx: Context): void {
    const command = ctx.get('command');
    if (!command) return;

    const add = (name: string, title: string, handler: (...args: unknown[]) => unknown, keybinding?: string) =>
      command.registerCommand({ id: 'editor.' + name, title, category: 'Editor', handler, keybinding });
    add('nextGroup', 'Next Editor Group', () => {
      const { all, current } = this.groups;
      const next = all[(all.indexOf(current) + 1) % all.length]!;
      this.focusGroup(next);
      next.element?.querySelector<HTMLElement>('textarea')?.focus();
    });
    add('singleGroup', 'Single Editor Group', () => {
      const { all, current } = this.groups;
      current.tabs = [...new Set(all.flatMap(group => group.tabs))];
      for (const group of all) if (group !== current) group.tabs = [];
      this.rerender();
    });
    add('splitRight', 'Split Editor Right', () => this.split('right'));
    add('splitDown', 'Split Editor Down', () => this.split('bottom'));
    add('drivers', 'Trace Drivers', () => this.trace('drivers'), 'Alt+Shift+D');
    add('loads', 'Trace Loads', () => this.trace('loads'), 'Alt+Shift+L');
    add('driverTree', 'Show Driver Tree', () => this.trace('drivers', undefined, 'tree'));
    add('loadTree', 'Show Load Tree', () => this.trace('loads', undefined, 'tree'));
    add('problems', 'Show Problems', () => ctx.layout.openPanel(problemPanel), 'Ctrl+Shift+M');
    add('back', 'Go Back', () => this.navigateHistory(this.back, this.forward), 'Alt+Left');
    add('forward', 'Go Forward', () => this.navigateHistory(this.forward, this.back), 'Alt+Right');
    add('encoding', 'Change Encoding', (mode, encoding, uri) =>
      this.changeEncoding(mode, encoding, uri).catch(error => this.showSaveError(error)));
    add('compare', 'Compare Versions', request => this.openComparison(request as Comparison));
    add('compareFiles', 'Compare Two Open Files', (first, second) => {
      const open = [...this.docs.values()];
      const a = typeof first === 'string' ? this.docs.get(normalizeUri(first)) : open.find(d => d.uri !== this.activeUri);
      const b = this.docs.get(typeof second === 'string' ? normalizeUri(second) : this.activeUri ?? '');
      if (!a || !b || a === b) throw new Error('Open two different files to compare.');
      return this.openComparison({ title: 'Compare files', leftPath: a.path, path: b.path,
        left: { title: a.path, text: a.text }, right: { title: b.path, text: b.text } });
    });
    add('completion', 'Trigger Suggest', (pos, context) => {
      if (pos) return this.requestCompletion(pos, context);
      this.surface?.action('editor.action.triggerSuggest');
    }, 'Ctrl+Space');
    add('edit', 'Edit', id => {
      if (typeof id === 'string') this.surface?.action(id);
    });

    command.registerCommand({
      id: 'editor.openFile',
      title: 'Editor: Open File',
      category: 'Editor',
      handler: async (filePath: unknown) => {
        if (typeof filePath !== 'string' || filePath.trim().length === 0) {
          throw new Error('editor.openFile requires a filePath string');
        }
        return this.openFile(filePath);
      },
    });

    command.registerCommand({
      id: 'editor.openSpan',
      title: 'Editor: Open Source Span',
      category: 'Editor',
      handler: async (span: unknown) => {
        await this.openSpan(span as SourceSpan1Based | LspRange0Based);
      },
    });

    command.registerCommand({
      id: 'editor.save',
      title: 'Editor: Save Active Document',
      category: 'Editor',
      keybinding: 'Ctrl+S',
      handler: async (uri?: unknown) => {
        const target = typeof uri === 'string' ? uri : this.activeUri;
        if (!target) return undefined;
        return this.saveDocument(target);
      },
    });

    command.registerCommand({
      id: 'editor.saveAll',
      title: 'Editor: Save All Dirty Documents',
      category: 'Editor',
      handler: async () => {
        const saved: EditorDocumentState[] = [];
        for (const doc of this.docs.values()) {
          if (doc.text !== doc.savedText) {
            saved.push(await this.saveDocument(doc.uri));
          }
        }
        return saved;
      },
    });

    command.registerCommand({
      id: 'editor.close',
      title: 'Editor: Close Active Document',
      category: 'Editor',
      handler: (uri?: unknown) => {
        const target = typeof uri === 'string' ? uri : this.activeUri;
        if (typeof uri === 'string') this.closeDocument(uri);
        else if (target) this.closeTab(this.groups.current, target);
      },
    });

    command.registerCommand({
      id: 'editor.closeOthers',
      title: 'Editor: Close Other Documents',
      category: 'Editor',
      handler: (keepUri?: unknown) => {
        const target = typeof keepUri === 'string' ? normalizeUri(keepUri) : this.activeUri;
        for (const u of Array.from(this.docs.keys())) {
          if (u !== target) this.closeDocument(u);
        }
      },
    });

    command.registerCommand({
      id: 'editor.closeAll',
      title: 'Editor: Close All Documents',
      category: 'Editor',
      handler: () => {
        for (const u of Array.from(this.docs.keys())) {
          this.closeDocument(u);
        }
      },
    });

    command.registerCommand({
      id: 'editor.findReferences',
      title: 'Editor: Find References',
      category: 'Editor',
      keybinding: 'Shift+F12',
      handler: async (pos?: unknown) => {
        const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
        if (!doc) return undefined;
        this.flushPendingDidChange(doc);
        const position =
          (pos as { line: number; character: number } | undefined) ??
          this.surface?.position() ?? getFallbackEditorCursor(this.container) ??
          doc.activeRange?.start ?? { line: 0, character: 0 };
        const result = await ctx.get('lsp')?.request(doc.languageId, 'textDocument/references', {
          textDocument: { uri: doc.uri },
          position,
          context: { includeDeclaration: true },
        });
        if (Array.isArray(result) && result.length !== 1) {
          this.traceGeneration++;
          this.showResults({ label: 'References (' + result.length + ')', results: result.flatMap(loc =>
            loc?.uri && loc.range?.start ? [{ label: 'Column ' + (loc.range.start.character + 1),
              span: { __coordBrand: 'lsp-0based-utf16' as const, uri: loc.uri, ...loc.range } }] : []) });
        }
        if (Array.isArray(result) && result.length === 1) {
          const loc = result[0] as {
            uri?: string;
            range?: {
              start: { line: number; character: number };
              end: { line: number; character: number };
            };
          };
          if (loc?.uri && loc.range?.start) {
            await this.openSpan(
              {
                __coordBrand: 'lsp-0based-utf16',
                uri: loc.uri,
                start: loc.range.start,
                end: loc.range.end,
              },
              { focus: true, highlight: true },
            ).catch(() => {});
          }
        }
        return result;
      },
    });

    command.registerCommand({
      id: 'editor.nextDiagnostic',
      title: 'Editor: Next Diagnostic in File',
      category: 'Editor',
      keybinding: 'F8',
      handler: () => this.navigateDiagnostic(true),
    });

    command.registerCommand({
      id: 'editor.previousDiagnostic',
      title: 'Editor: Previous Diagnostic in File',
      category: 'Editor',
      keybinding: 'Shift+F8',
      handler: () => this.navigateDiagnostic(false),
    });

    command.registerCommand({
      id: 'editor.gotoDefinition',
      title: 'Editor: Go to Definition',
      category: 'Editor',
      keybinding: 'F12',
      handler: async (pos?: unknown) => {
        const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
        if (!doc) return undefined;
        this.flushPendingDidChange(doc);
        const position =
          (pos as { line: number; character: number } | undefined) ??
          this.surface?.position() ?? doc.activeRange?.start ?? { line: 0, character: 0 };
        const result = await ctx.get('lsp')?.request(doc.languageId, 'textDocument/definition', {
          textDocument: { uri: doc.uri },
          position,
        });
        const firstLoc = Array.isArray(result) ? result[0] : result;
        if (
          firstLoc &&
          typeof firstLoc === 'object' &&
          typeof (firstLoc as { uri?: unknown }).uri === 'string' &&
          (firstLoc as { range?: { start?: { line?: number; character?: number } } }).range?.start
        ) {
          const loc = firstLoc as {
            uri: string;
            range: {
              start: { line: number; character: number };
              end: { line: number; character: number };
            };
          };
          await this.openSpan(
            {
              __coordBrand: 'lsp-0based-utf16',
              uri: loc.uri,
              start: loc.range.start,
              end: loc.range.end,
            },
            { focus: true, highlight: true },
          ).catch(() => {});
        }
        return result;
      },
    });

    command.registerCommand({
      id: 'editor.hover',
      title: 'Editor: Hover Info',
      category: 'Editor',
      handler: async (pos?: unknown) => {
        const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
        if (!doc) return undefined;
        this.flushPendingDidChange(doc);
        const position =
          (pos as { line: number; character: number } | undefined) ??
          this.surface?.position() ?? doc.activeRange?.start ?? { line: 0, character: 0 };
        return ctx.get('lsp')?.request(doc.languageId, 'textDocument/hover', {
          textDocument: { uri: doc.uri },
          position,
        });
      },
    });

    command.registerCommand({
      id: 'editor.format',
      title: 'Editor: Format Document',
      category: 'Editor',
      keybinding: 'Shift+Alt+F',
      handler: async () => {
        const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
        if (!doc) return [];
        this.flushPendingDidChange(doc);
        const targetUri = doc.uri;
        const expectedVersion = doc.version;
        const options = this.surface?.indentOptions() ?? { tabSize: preferences.tabSize, insertSpaces: preferences.insertSpaces };
        const edits =
          (await ctx.get('lsp')?.request<
            unknown,
            Array<{ range: LspDiagnosticItem['range']; newText: string }>
          >(doc.languageId, 'textDocument/formatting', {
            textDocument: { uri: targetUri },
            options,
          })) ?? [];
        const latestDoc = this.docs.get(targetUri);
        if (this.disposed || latestDoc !== doc || doc.version !== expectedVersion || !Array.isArray(edits)) {
          return [];
        }
        if (edits.length) {
          // LSP ranges are UTF-16 positions in the *original* model. Compute
          // offsets once, retaining the file's EOL even for a Unix formatter.
          const original = doc.text;
          const eol = original.match(/\r?\n/)?.[0] ?? '\n';
          const starts = [0];
          for (let i = 0; i < original.length; i++) {
            if (original.charCodeAt(i) === 10) starts.push(i + 1);
          }
          const offset = ({ line, character }: { line: number; character: number }) => {
            const start = starts[line];
            if (start === undefined) return original.length;
            return start + Math.max(0, Math.min(doc.lines[line]!.length, character));
          };
          const replacements = edits.map(edit => ({
            start: offset(edit.range.start),
            end: offset(edit.range.end),
            text: edit.newText.replace(/\r?\n/g, eol),
          })).sort((a, b) => a.start - b.start || a.end - b.end);
          const chunks: string[] = [];
          let cursor = 0;
          for (const { start, end, text } of replacements) {
            if (start < cursor || end < start) throw new Error('The formatter returned overlapping or invalid edits.');
            chunks.push(original.slice(cursor, start), text);
            cursor = end;
            // Some full-file formatters stop their range at the last nonempty
            // line but include its terminator in the replacement.
            if (replacements.length === 1 && start === 0 && text.endsWith(eol) &&
                original.slice(end) === eol) cursor = original.length;
          }
          chunks.push(original.slice(cursor));
          const nextText = chunks.join('');
          if (nextText !== original) this.updateBuffer(targetUri, nextText);
        }
        return edits;
      },
    });

    command.registerCommand({
      id: 'editor.jumpToUpstreamSource',
      title: 'Editor: Jump to Upstream Generated Source',
      category: 'Editor',
      handler: async () => {
        const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
        const sourcemap = ctx.get('sourcemap');
        if (!doc || !sourcemap) return undefined;
        const target = this.cursorRange() ?? doc.activeRange;
        const span1: SourceSpan1Based = target
          ? toOneBasedSpan(target, doc.path, (line0) => doc.lines[line0])
          : createSourceSpan1Based({
              file: doc.path,
              start_line: 1,
              start_col: 1,
              end_line: 1,
              end_col: 1,
            });
        const mapped = await sourcemap.resolveUpstream(span1);
        if (mapped) {
          await this.openSpan(mapped.upstreamSpan, { focus: true, highlight: true });
        }
        return mapped;
      },
    });
  }

  private registerPanels(ctx: Context): void {
    const layout = ctx.get('layout');
    if (!layout) return;

    layout.registerPanelComponent('vedit-problems', el => {
      this.lastProblemsKey = undefined;
      this.problems = problemsView(el, span => void this.openSpan(span));
      this.refreshProblems();
      void this.refreshActiveDocumentDiagnosticsFromProviders();
      return () => { this.problems = undefined; };
    });
    layout.registerPanelComponent('vedit-results', el => {
      el.classList.add('vp-trace-results');
      this.resultsHost = el;
      this.renderResults();
      return () => { this.resultsHost = undefined; };
    });
    layout.registerPanelComponent('vedit-editor', (el) => {
      this.editorHost = el;
      el.classList.add('vp-editor-groups');
      if (this.cfg.monacoAdapter) {
        this.cfg.monacoAdapter.mount(el);
        const offEdit = this.cfg.monacoAdapter.onUserEdit((uri, text) => {
          if (this.docs.has(normalizeUri(uri))) {
            this.updateBuffer(uri, text);
          }
        });
        this.rerender();
        return () => {
          offEdit();
          if (this.editorHost === el) this.editorHost = undefined;
        };
      }
      this.rerender();
      return () => {
        if (this.editorHost === el) this.disposePanes();
      };
    });

    if (this.cfg.openPanelOnStart ?? true) {
      layout.openPanel({
        id: 'vp-vedit-editor',
        title: 'VEdit',
        component: 'vedit-editor',
        location: 'center',
      });
    }
  }
}

export default VEditEditorService;
