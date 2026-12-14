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
  type InlayHintItem,
  type LspDiagnosticItem,
  type LspPublishDiagnosticsParams,
  type LspRange0Based,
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
  type MonacoRuntimeAdapter,
} from './renderer.js';

export { detectLanguageId, fileUriToPath, normalizeUri, pathToFileUri } from './languageDetect.js';
export { highlightSourceToHtml } from './syntaxHighlight.js';
export { renderFallbackEditorPanel, type MonacoRuntimeAdapter } from './renderer.js';

export interface FileBufferIO {
  readText(pathOrUri: string, independent?: boolean): Promise<{ path: string; uri: string; text: string }>;
  writeText(pathOrUri: string, text: string): Promise<{ path: string; uri: string }>;
}

export interface VEditPluginConfig {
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
  lines: string[];
  version: number;
  activeRange?: LspRange0Based;
  debounceTimer?: ReturnType<typeof setTimeout>;
  pendingLspSync: boolean;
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
 *   `definition`, `hover`, `formatting`) strictly through neutral `ctx.lsp`.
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
  private readonly diagnosticsByUri = new Map<string, LspDiagnosticItem[]>();
  private readonly decorationLayers = new Map<string, EditorDecorationSpec[]>();
  private readonly inlayProviders = new Map<
    string,
    (uri: string, range: LspRange0Based) => Promise<InlayHintItem[]>
  >();
  private activeUri: string | undefined;
  private container: HTMLElement | undefined;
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
      this.cfg.monacoAdapter?.dispose();
      if (this.container) cancelFallbackInlineCompletion(this.container);
      this.container = undefined;
    });

    // Subscribe to neutral LSP `textDocument/publishDiagnostics` pushed by ANY language server.
    const lsp = ctx.get('lsp');
    if (lsp) {
      lsp.onNotification<LspPublishDiagnosticsParams>('textDocument/publishDiagnostics', (ev) => {
        if (this.disposed) return;
        const uri = normalizeUri(ev.params.uri);
        this.diagnosticsByUri.set(uri, ev.params.diagnostics ?? []);
        if (this.cfg.monacoAdapter) {
          this.cfg.monacoAdapter.setDiagnostics(uri, ev.params.diagnostics ?? []);
        }
        this.rerender();
      });
    }

    // Re-sync diagnostics markers when an analysis/waiver plugin signals revision change.
    ctx.on('analysis/revisionChanged', () => {
      void this.refreshActiveDocumentDiagnosticsFromProviders();
    });

    // When a language server activates lazily AFTER documents are already open, sync `didOpen`.
    ctx.on('lsp/serverRegistered', ({ languageIds }) => {
      if (this.disposed) return;
      const activeLsp = ctx.get('lsp');
      if (!activeLsp) return;
      for (const doc of this.docs.values()) {
        if (!languageIds.includes(doc.languageId)) continue;
        activeLsp.notify(doc.languageId, 'textDocument/didOpen', {
          textDocument: {
            uri: doc.uri,
            languageId: doc.languageId,
            version: doc.version,
            text: doc.text,
          },
        });
      }
    });

    ctx.on('editor/inlineCompletionCancelled', () => {
      if (this.container) cancelFallbackInlineCompletion(this.container);
    });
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
      readText: async (pathOrUri, independent = false) =>
        transport.request<{ path: string; independent: boolean }, { path: string; uri: string; text: string }>(
          'host/fs.readText',
          { path: pathOrUri, independent },
        ),
      writeText: async (pathOrUri, text) =>
        transport.request<{ path: string; text: string }, { path: string; uri: string }>(
          'host/fs.writeText',
          { path: pathOrUri, text },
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
      lines: splitLines(loaded.text),
      version: 1,
      pendingLspSync: false,
    };
    this.docs.set(uri, doc);
    if (opts?.focus ?? true) {
      this.activeUri = uri;
      this.focusEditorPanel();
    }

    const lsp = this.ctx.get('lsp');
    lsp?.notify(doc.languageId, 'textDocument/didOpen', {
      textDocument: {
        uri: doc.uri,
        languageId: doc.languageId,
        version: doc.version,
        text: doc.text,
      },
    });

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
    const targetPath = isOneBasedSpan(span) ? span.file : fileUriToPath(span.uri);
    const state = await this.openFile(targetPath, { focus: opts?.focus ?? true });
    const doc = this.docs.get(state.uri);
    if (!doc) return;

    const lspRange: LspRange0Based = isOneBasedSpan(span)
      ? toLspRange(span, doc.uri, (line1) => doc.lines[line1 - 1])
      : span;

    doc.activeRange = lspRange;
    if (opts?.focus ?? true) {
      this.activeUri = doc.uri;
    }
    this.rerender();
    if (opts?.focus ?? true) {
      scrollFallbackEditorToPosition(this.container, lspRange.start.line, lspRange.start.character);
    }
  }

  updateBuffer(uriOrPath: string, text: string): EditorDocumentState {
    const uri = normalizeUri(uriOrPath);
    const doc = this.docs.get(uri);
    if (!doc) {
      throw new Error(`Document not open in VEdit: '${uri}'`);
    }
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

  private async writeSnapshot(doc: InternalDoc, textWritten: string): Promise<EditorDocumentState> {
    const uri = doc.uri;
    if (this.disposed || this.docs.get(uri) !== doc) return this.toState(doc);
    const io = this.getFsIo();
    const current = await io.readText(doc.path);
    if (this.disposed || this.docs.get(uri) !== doc) return this.toState(doc);
    if (current.text !== doc.savedText || normalizeUri(current.uri || current.path) !== uri) {
      throw new Error(`'${doc.path}' changed on disk. Keep your edits and reopen the file to reconcile them before saving.`);
    }
    await io.writeText(doc.path, textWritten);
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
    this.diagnosticsByUri.delete(uri);
    const lsp = this.ctx.get('lsp');
    lsp?.notify(doc.languageId, 'textDocument/didClose', {
      textDocument: { uri: doc.uri },
    });
    if (this.activeUri === uri) {
      this.activeUri = this.docs.keys().next().value;
    }
    this.rerender();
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
    if (!diagnosticsSvc || this.docs.size === 0 || this.disposed) return;
    try {
      const page = await diagnosticsSvc.queryDiagnostics({ limit: 5000, offset: 0 });
      if (this.disposed) return;
      for (const doc of this.docs.values()) {
        const mapped: LspDiagnosticItem[] = [];
        for (const item of page.items) {
          if (item.waived_by) continue;
          if (normalizeUri(item.span.file) !== doc.uri) continue;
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
            source: item.providerId,
            message: item.message,
          });
        }
        this.diagnosticsByUri.set(doc.uri, mapped);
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

  async triggerInlineCompletion(): Promise<boolean> {
    return this.container ? triggerFallbackInlineCompletion(this.container) : false;
  }

  private showSaveError(error: unknown): void {
    this.saveError = error instanceof Error ? error.message : String(error);
    this.ctx.get('activity')?.failure('VEdit', 'Save failed', error);
    this.rerender();
  }

  private rerender(): void {
    if (this.disposed) return;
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

    if (!this.container) return;
    renderFallbackEditorPanel(
      this.container,
      {
        activeDoc: activeDoc ? this.toState(activeDoc) : undefined,
        activeText: activeDoc?.text ?? '',
        openDocs: this.getOpenDocuments(),
        diagnostics: activeDoc ? this.getDiagnosticsForUri(activeDoc.uri) : [],
        decorations: activeDoc ? this.getDecorations(activeDoc.uri) : [],
        pendingDiff: this.pendingDiff,
        saveError: this.saveError,
      },
      {
        onSelectDoc: (uri) => {
          this.activeUri = uri;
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
          this.closeDocument(uri);
        },
        onInlineCompletion: async (prefix, suffix) => {
          const command = this.ctx.get('command');
          if (!command?.listCommands().some(({ id }) => id === 'fim.complete')) return undefined;
          const result = await command.executeCommand('fim.complete', prefix, suffix);
          if (typeof result === 'object' && result !== null && 'ok' in result && result.ok &&
              'completion' in result && typeof result.completion === 'string') {
            return result.completion;
          }
          return undefined;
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
          this.showEditorContextMenu(pos, info);
        },
        onTabContextMenu: (pos, doc, idx, total) => {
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
    const cursor = getFallbackEditorCursor(this.container) ??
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
    doc.activeRange = {
      __coordBrand: 'lsp-0based-utf16',
      uri: doc.uri,
      start: target.range.start,
      end: target.range.end,
    };
    scrollFallbackEditorToPosition(this.container, target.range.start.line, target.range.start.character);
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
    const relPath = this.relativeToWorkspace(doc.path);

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
        shortcut: 'Ctrl+F',
        action: () => performFallbackEditorEditAction(this.container, 'find'),
      },
      { separator: true },
      { sectionHeader: 'Language Server' },
      {
        label: 'Go to Definition',
        shortcut: 'F12',
        disabled: !hasLsp,
        tooltip: lspDisabledTip,
        action: () => void this.ctx.get('command')?.executeCommand('editor.gotoDefinition', cursorPos),
      },
      {
        label: 'Find References',
        shortcut: 'Shift+F12',
        disabled: !hasLsp,
        tooltip: lspDisabledTip,
        action: () => void this.ctx.get('command')?.executeCommand('editor.findReferences', cursorPos),
      },
      {
        label: 'Format Document',
        shortcut: 'Shift+Alt+F',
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
      {
        label: 'Trigger Inline Completion',
        shortcut: 'Alt+\\',
        action: () => void this.triggerInlineCompletion(),
      },
      { separator: true },
      { sectionHeader: 'Project' },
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
        label: 'Show Line Blame (VCS)',
        action: () => {
          this.ctx.get('layout')?.openPanel({
            id: 'vp-vcs-panel',
            title: 'Source Control',
            component: 'vcs-panel',
            location: 'left',
          });
          void this.ctx.get('command')?.executeCommand('vcs.blame', relPath).catch(() => {});
        },
      },
      { separator: true },
      { sectionHeader: 'Diagnostics' },
      {
        label: 'Next Diagnostic',
        shortcut: 'F8',
        disabled: !hasDiags,
        tooltip: hasDiags ? undefined : 'No diagnostics in this file',
        action: () => void this.navigateDiagnostic(true),
      },
      {
        label: 'Previous Diagnostic',
        shortcut: 'Shift+F8',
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
    const openUris = Array.from(this.docs.keys());

    menu.show(pos, [
      {
        label: 'Close',
        action: () => this.closeDocument(doc.uri),
      },
      {
        label: 'Close Others',
        disabled: total <= 1,
        action: () => {
          for (const u of openUris) {
            if (u !== doc.uri) this.closeDocument(u);
          }
        },
      },
      {
        label: 'Close to the Left',
        disabled: index <= 0,
        action: () => {
          for (const u of openUris.slice(0, index)) {
            this.closeDocument(u);
          }
        },
      },
      {
        label: 'Close to the Right',
        disabled: index + 1 >= total,
        action: () => {
          for (const u of openUris.slice(index + 1)) {
            this.closeDocument(u);
          }
        },
      },
      {
        label: 'Close All',
        action: () => {
          for (const u of openUris) {
            this.closeDocument(u);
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

  private registerCommands(ctx: Context): void {
    const command = ctx.get('command');
    if (!command) return;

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
        if (target) this.closeDocument(target);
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
          getFallbackEditorCursor(this.container) ??
          doc.activeRange?.start ?? { line: 0, character: 0 };
        const result = await ctx.get('lsp')?.request(doc.languageId, 'textDocument/references', {
          textDocument: { uri: doc.uri },
          position,
          context: { includeDeclaration: true },
        });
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
          doc.activeRange?.start ?? { line: 0, character: 0 };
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
          doc.activeRange?.start ?? { line: 0, character: 0 };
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
      keybinding: 'Ctrl+Shift+F',
      handler: async () => {
        const doc = this.activeUri ? this.docs.get(this.activeUri) : undefined;
        if (!doc) return [];
        this.flushPendingDidChange(doc);
        const targetUri = doc.uri;
        const expectedVersion = doc.version;
        const edits =
          (await ctx.get('lsp')?.request<
            unknown,
            Array<{
              range: {
                start: { line: number; character: number };
                end: { line: number; character: number };
              };
              newText: string;
            }>
          >(doc.languageId, 'textDocument/formatting', {
            textDocument: { uri: targetUri },
            options: { tabSize: 4, insertSpaces: true },
          })) ?? [];
        const latestDoc = this.docs.get(targetUri);
        if (this.disposed || !latestDoc || latestDoc.version !== expectedVersion) {
          return [];
        }
        if (Array.isArray(edits) && edits.length > 0) {
          let nextText = latestDoc.text;
          const sorted = [...edits].sort((a, b) => {
            if (b.range.start.line !== a.range.start.line) {
              return b.range.start.line - a.range.start.line;
            }
            return b.range.start.character - a.range.start.character;
          });
          const lineStarts = (txt: string): number[] => {
            const starts = [0];
            for (let i = 0; i < txt.length; i += 1) {
              if (txt.charCodeAt(i) === 10) starts.push(i + 1);
            }
            return starts;
          };
          const toOff = (starts: number[], txtLen: number, line: number, ch: number): number => {
            const base = starts[Math.max(0, Math.min(line, starts.length - 1))] ?? txtLen;
            return Math.min(base + Math.max(0, ch), txtLen);
          };
          for (const edit of sorted) {
            const starts = lineStarts(nextText);
            const sOff = toOff(starts, nextText.length, edit.range.start.line, edit.range.start.character);
            const eOff = toOff(starts, nextText.length, edit.range.end.line, edit.range.end.character);
            nextText = `${nextText.slice(0, sOff)}${edit.newText}${nextText.slice(eOff)}`;
          }
          if (nextText !== latestDoc.text) {
            this.updateBuffer(latestDoc.uri, nextText);
          }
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
        const span1: SourceSpan1Based = doc.activeRange
          ? toOneBasedSpan(doc.activeRange, doc.path, (line0) => doc.lines[line0])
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

    layout.registerPanelComponent('vedit-editor', (el) => {
      this.container = el;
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
          if (this.container === el) this.container = undefined;
        };
      }
      this.rerender();
      return () => {
        cancelFallbackInlineCompletion(el);
        if (this.container === el) this.container = undefined;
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
