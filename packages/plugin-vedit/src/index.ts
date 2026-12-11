import { Context, Service } from 'cordis';
import {
  createSourceSpan1Based,
  toLspRange,
  toOneBasedSpan,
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
  renderFallbackEditorPanel,
  type MonacoRuntimeAdapter,
} from './renderer.js';

export { detectLanguageId, fileUriToPath, normalizeUri, pathToFileUri } from './languageDetect.js';
export { highlightSourceToHtml } from './syntaxHighlight.js';
export { renderFallbackEditorPanel, type MonacoRuntimeAdapter } from './renderer.js';

export interface FileBufferIO {
  readText(pathOrUri: string): Promise<{ path: string; uri: string; text: string }>;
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
  uri: string;
  path: string;
  languageId: string;
  text: string;
  savedText: string;
  lastSavedVersion: number;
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
      readText: async (pathOrUri) =>
        transport.request<{ path: string }, { path: string; uri: string; text: string }>(
          'host/fs.readText',
          { path: pathOrUri },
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

    const loaded = await this.getFsIo().readText(filePath);
    const uri = normalizeUri(loaded.uri || loaded.path);
    const docPath = fileUriToPath(uri);
    const languageId = detectLanguageId(docPath);
    const doc: InternalDoc = {
      uri,
      path: docPath,
      languageId,
      text: loaded.text,
      savedText: loaded.text,
      lastSavedVersion: 1,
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

    this.rerender();
    void this.refreshActiveDocumentDiagnosticsFromProviders();
    return this.toState(doc);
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
    // Always flush any debounced didChange BEFORE saving so LSP sees latest buffer version.
    this.flushPendingDidChange(doc);

    // Snapshot the exact text and version being written so concurrent edits during async I/O stay dirty.
    const textWritten = doc.text;
    const versionWritten = doc.version;
    await this.getFsIo().writeText(doc.path, textWritten);
    if (this.disposed || this.docs.get(uri) !== doc) {
      return this.toState(doc);
    }
    if (versionWritten >= doc.lastSavedVersion) {
      doc.lastSavedVersion = versionWritten;
      doc.savedText = textWritten;
    }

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

  async previewPatchDiff(req: PatchPreviewRequest): Promise<'accepted' | 'rejected'> {
    const targetUri = normalizeUri(req.uri);
    const existingBefore = this.docs.get(targetUri);
    if (existingBefore && existingBefore.text !== req.originalText) {
      return 'rejected';
    }

    if (this.cfg.diffReviewer) {
      const decision = await this.cfg.diffReviewer(req);
      const existingAfter = this.docs.get(targetUri);
      if (decision === 'accepted' && existingAfter) {
        if (existingAfter.text !== req.originalText) {
          return 'rejected';
        }
        this.updateBuffer(req.uri, req.proposedText);
      }
      return decision;
    }

    if (!this.container) {
      return 'rejected';
    }

    return new Promise<'accepted' | 'rejected'>((resolve) => {
      if (this.pendingDiff) {
        this.pendingDiff.resolve('rejected');
      }
      this.pendingDiff = {
        req,
        resolve: (decision) => {
          this.pendingDiff = undefined;
          const existingAfter = this.docs.get(targetUri);
          let finalDecision = decision;
          if (decision === 'accepted' && existingAfter) {
            if (existingAfter.text !== req.originalText) {
              finalDecision = 'rejected';
            } else {
              this.updateBuffer(req.uri, req.proposedText);
            }
          }
          this.rerender();
          resolve(finalDecision);
        },
      };
      this.rerender();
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
          void this.saveDocument(uri);
        },
        onCloseDoc: (uri) => {
          this.closeDocument(uri);
        },
        onJumpUpstream: () => {
          void this.ctx.get('command')?.executeCommand('editor.jumpToUpstreamSource');
        },
        onFormatDoc: () => {
          void this.ctx.get('command')?.executeCommand('editor.format');
        },
        onGotoDefinition: (pos) => {
          void this.ctx.get('command')?.executeCommand('editor.gotoDefinition', pos);
        },
      },
    );
  }

  private focusEditorPanel(): void {
    const layout = this.ctx.get('layout');
    if (!layout) return;
    if (layout.listPanels().some((p) => p.id === 'vp-vedit-editor')) {
      layout.openPanel({
        id: 'vp-vedit-editor',
        title: 'VEdit',
        component: 'vedit-editor',
        location: 'center',
      });
    }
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
