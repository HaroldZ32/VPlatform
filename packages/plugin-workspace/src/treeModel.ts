import type {
  EvaluatedDiagnostic,
  FilelistDiagnostic,
  GeneratorSpec,
  SimVerificationSpec,
  TargetSnapshot,
  ToolchainStatusItem,
  WatchedAssetChange,
  WatchedAssetStatus,
  WorkspaceFileNode,
  WorkspaceFilesListing,
  WorkspaceTargetSummary,
} from '@vplatform/contracts';

export type DiagnosticSeverityDot = 'error' | 'warning' | 'clean';

export interface FileDiagnosticSummary {
  readonly errorCount: number;
  readonly warningCount: number;
  readonly dot: DiagnosticSeverityDot;
}

export interface FilesTreeNodeView {
  readonly name: string;
  readonly path: string;
  readonly isDir: boolean;
  readonly inFilelist: boolean;
  readonly diagnostic: FileDiagnosticSummary;
  readonly children: ReadonlyArray<FilesTreeNodeView>;
}

export interface ExternalFileItemView {
  readonly displayName: string;
  readonly fullPath: string;
  readonly diagnostic: FileDiagnosticSummary;
}

export interface FilesTreeViewModel {
  readonly rootDir: string;
  readonly targetName: string;
  readonly filelistCount: number;
  readonly tree: ReadonlyArray<FilesTreeNodeView>;
  readonly fromFilelistLabel: string;
  readonly externalFiles: ReadonlyArray<ExternalFileItemView>;
}

export interface ProjectPanelViewModel {
  readonly hasWorkspace: boolean;
  readonly rootDir: string;
  readonly snapshotId: string;
  readonly targetName: string;
  readonly kind: string;
  readonly topModule: string;
  readonly targets: ReadonlyArray<WorkspaceTargetSummary>;
  readonly filelists: ReadonlyArray<string>;
  readonly sourceCount: number;
  readonly externalCount: number;
  readonly includeDirs: ReadonlyArray<string>;
  readonly defines: ReadonlyArray<string>;
  readonly libdbPaths: ReadonlyArray<string>;
  readonly constraintPaths: ReadonlyArray<string>;
  readonly generators: ReadonlyArray<GeneratorSpec>;
  readonly verification: ReadonlyArray<SimVerificationSpec>;
  readonly missingVariables: ReadonlyArray<string>;
  readonly diagnostics: ReadonlyArray<FilelistDiagnostic>;
  readonly toolchainStatuses: ReadonlyArray<ToolchainStatusItem>;
  readonly watchedAssets: ReadonlyArray<WatchedAssetStatus>;
  readonly lastHotReloadChanges: ReadonlyArray<WatchedAssetChange>;
  readonly autoHotReloadEnabled: boolean;
}

function emptyDiag(): FileDiagnosticSummary {
  return { errorCount: 0, warningCount: 0, dot: 'clean' };
}

function makeDiag(errors: number, warnings: number): FileDiagnosticSummary {
  const dot: DiagnosticSeverityDot = errors > 0 ? 'error' : warnings > 0 ? 'warning' : 'clean';
  return { errorCount: errors, warningCount: warnings, dot };
}

/**
 * Aggregates engine-neutral active (non-waived) diagnostics by canonical file path.
 */
export function indexDiagnosticsByFile(
  diagnostics: ReadonlyArray<EvaluatedDiagnostic>,
): Map<string, FileDiagnosticSummary> {
  const counts = new Map<string, { errors: number; warnings: number }>();
  for (const item of diagnostics) {
    if (item.waived_by) continue;
    const filePath = item.span.file;
    const cur = counts.get(filePath) ?? { errors: 0, warnings: 0 };
    if (item.severity === 'Error') {
      cur.errors += 1;
    } else if (item.severity === 'Warning') {
      cur.warnings += 1;
    }
    counts.set(filePath, cur);
  }
  const result = new Map<string, FileDiagnosticSummary>();
  for (const [file, c] of counts) {
    result.set(file, makeDiag(c.errors, c.warnings));
  }
  return result;
}

function annotateNodes(
  nodes: ReadonlyArray<WorkspaceFileNode>,
  diagByFile: ReadonlyMap<string, FileDiagnosticSummary>,
): FilesTreeNodeView[] {
  return nodes.map((node) => {
    if (node.isDir) {
      const children = annotateNodes(node.children ?? [], diagByFile);
      let errors = 0;
      let warnings = 0;
      for (const ch of children) {
        errors += ch.diagnostic.errorCount;
        warnings += ch.diagnostic.warningCount;
      }
      return {
        name: node.name,
        path: node.path,
        isDir: true,
        inFilelist: node.inFilelist,
        diagnostic: makeDiag(errors, warnings),
        children,
      };
    }
    return {
      name: node.name,
      path: node.path,
      isDir: false,
      inFilelist: node.inFilelist,
      diagnostic: diagByFile.get(node.path) ?? emptyDiag(),
      children: [],
    };
  });
}

function basename(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

/**
 * Builds the pure view-model for the `Files` panel including the `From filelist (N)`
 * group for external IP files residing outside `rootDir`.
 */
export function buildFilesTreeViewModel(
  snapshot: TargetSnapshot | undefined,
  listing: WorkspaceFilesListing | undefined,
  diagnostics: ReadonlyArray<EvaluatedDiagnostic> = [],
): FilesTreeViewModel {
  const diagByFile = indexDiagnosticsByFile(diagnostics);
  const extPaths = listing?.externalFiles ?? snapshot?.externalFiles ?? [];
  const externalFiles: ExternalFileItemView[] = extPaths.map((fullPath) => ({
    displayName: basename(fullPath),
    fullPath,
    diagnostic: diagByFile.get(fullPath) ?? emptyDiag(),
  }));

  return {
    rootDir: snapshot?.rootDir ?? listing?.rootDir ?? '',
    targetName: snapshot?.targetName ?? '',
    filelistCount: listing?.filelistCount ?? snapshot?.sourceFiles.length ?? 0,
    tree: annotateNodes(listing?.tree ?? [], diagByFile),
    fromFilelistLabel: `From filelist (${externalFiles.length})`,
    externalFiles,
  };
}

/**
 * Builds the pure view-model for the `Project` panel (targets, filelists, defines,
 * generator/verification slots, missing variables prompt, and toolchain status).
 */
export function buildProjectPanelViewModel(
  snapshot: TargetSnapshot | undefined,
  targets: ReadonlyArray<WorkspaceTargetSummary>,
  toolchainStatuses: ReadonlyArray<ToolchainStatusItem> = [],
  hotReload?: {
    readonly watchedAssets?: ReadonlyArray<WatchedAssetStatus>;
    readonly lastHotReloadChanges?: ReadonlyArray<WatchedAssetChange>;
    readonly autoHotReloadEnabled?: boolean;
  },
): ProjectPanelViewModel {
  const watchedAssets = hotReload?.watchedAssets ?? [];
  const lastHotReloadChanges = hotReload?.lastHotReloadChanges ?? [];
  const autoHotReloadEnabled = Boolean(hotReload?.autoHotReloadEnabled);
  if (!snapshot) {
    return {
      hasWorkspace: false,
      rootDir: '',
      snapshotId: '',
      targetName: '',
      kind: 'lint',
      topModule: '',
      targets,
      filelists: [],
      sourceCount: 0,
      externalCount: 0,
      includeDirs: [],
      defines: [],
      libdbPaths: [],
      constraintPaths: [],
      generators: [],
      verification: [],
      missingVariables: [],
      diagnostics: [],
      toolchainStatuses,
      watchedAssets,
      lastHotReloadChanges,
      autoHotReloadEnabled,
    };
  }

  return {
    hasWorkspace: true,
    rootDir: snapshot.rootDir,
    snapshotId: snapshot.snapshotId,
    targetName: snapshot.targetName,
    kind: snapshot.kind,
    topModule: snapshot.topModule ?? '(auto)',
    targets,
    filelists: snapshot.filelists,
    sourceCount: snapshot.sourceFiles.length,
    externalCount: snapshot.externalFiles.length,
    includeDirs: snapshot.includeDirs,
    defines: snapshot.defines,
    libdbPaths: snapshot.libdbPaths,
    constraintPaths: snapshot.constraintPaths,
    generators: snapshot.generators ?? [],
    verification: snapshot.verification ?? [],
    missingVariables: snapshot.missingVariables,
    diagnostics: snapshot.diagnostics,
    toolchainStatuses,
    watchedAssets,
    lastHotReloadChanges,
    autoHotReloadEnabled,
  };
}
