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
  readonly hasChildren?: boolean;
  readonly vcsBadge?: string;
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
  readonly autoFilelists: ReadonlyArray<string>;
  readonly projectFilelists: ReadonlyArray<string>;
  readonly targetFilelists: ReadonlyArray<string>;
  readonly sourceCount: number;
  readonly externalCount: number;
  readonly includeDirs: ReadonlyArray<string>;
  readonly defines: ReadonlyArray<string>;
  readonly libdbPaths: ReadonlyArray<string>;
  readonly constraintPaths: ReadonlyArray<string>;
  readonly generators: ReadonlyArray<GeneratorSpec>;
  readonly verification: ReadonlyArray<SimVerificationSpec>;
  readonly variables: Readonly<Record<string, string>>;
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

function indexDiagnosticsByDir(
  diagByFile: ReadonlyMap<string, FileDiagnosticSummary>,
): Map<string, FileDiagnosticSummary> {
  const counts = new Map<string, { errors: number; warnings: number }>();
  for (const [filePath, summary] of diagByFile) {
    if (summary.errorCount === 0 && summary.warningCount === 0) continue;
    const normalized = filePath.replace(/\\/g, '/');
    let slash = normalized.lastIndexOf('/');
    while (slash > 0) {
      const dirPath = normalized.slice(0, slash);
      const cur = counts.get(dirPath) ?? { errors: 0, warnings: 0 };
      cur.errors += summary.errorCount;
      cur.warnings += summary.warningCount;
      counts.set(dirPath, cur);
      slash = normalized.lastIndexOf('/', slash - 1);
    }
  }
  const result = new Map<string, FileDiagnosticSummary>();
  for (const [dir, c] of counts) {
    result.set(dir, makeDiag(c.errors, c.warnings));
  }
  return result;
}

function annotateNodes(
  nodes: ReadonlyArray<WorkspaceFileNode>,
  diagByFile: ReadonlyMap<string, FileDiagnosticSummary>,
  diagByDir: ReadonlyMap<string, FileDiagnosticSummary>,
  loadedDirs?: ReadonlyMap<string, ReadonlyArray<WorkspaceFileNode>>,
  vcsByAbsPath?: ReadonlyMap<string, string>,
): FilesTreeNodeView[] {
  return nodes.map((node) => {
    if (node.isDir) {
      const rawChildren =
        node.children && node.children.length > 0
          ? node.children
          : (loadedDirs?.get(node.path) ?? []);
      const children = annotateNodes(rawChildren, diagByFile, diagByDir, loadedDirs, vcsByAbsPath);
      const dirDiag = diagByDir.get(node.path.replace(/\\/g, '/'));
      let errors = dirDiag?.errorCount ?? 0;
      let warnings = dirDiag?.warningCount ?? 0;
      if (!dirDiag) {
        for (const ch of children) {
          errors += ch.diagnostic.errorCount;
          warnings += ch.diagnostic.warningCount;
        }
      }
      const hasChildren =
        children.length > 0
          ? true
          : loadedDirs?.has(node.path)
            ? false
            : (node.hasChildren ?? false);
      return {
        name: node.name,
        path: node.path,
        isDir: true,
        inFilelist: node.inFilelist || children.some((c) => c.inFilelist),
        hasChildren,
        diagnostic: makeDiag(errors, warnings),
        children,
      };
    }
    return {
      name: node.name,
      path: node.path,
      isDir: false,
      inFilelist: node.inFilelist,
      vcsBadge: vcsByAbsPath?.get(node.path),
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
  options?: {
    readonly loadedDirs?: ReadonlyMap<string, ReadonlyArray<WorkspaceFileNode>>;
    readonly vcsByAbsPath?: ReadonlyMap<string, string>;
  },
): FilesTreeViewModel {
  const diagByFile = indexDiagnosticsByFile(diagnostics);
  const diagByDir = indexDiagnosticsByDir(diagByFile);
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
    tree: annotateNodes(
      listing?.tree ?? [],
      diagByFile,
      diagByDir,
      options?.loadedDirs,
      options?.vcsByAbsPath,
    ),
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
      autoFilelists: [],
      projectFilelists: [],
      targetFilelists: [],
      sourceCount: 0,
      externalCount: 0,
      includeDirs: [],
      defines: [],
      libdbPaths: [],
      constraintPaths: [],
      generators: [],
      verification: [],
      variables: {},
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
    autoFilelists: snapshot.autoFilelists ?? [],
    projectFilelists: snapshot.projectFilelists ?? [],
    targetFilelists: snapshot.targetFilelists ?? [],
    sourceCount: snapshot.sourceFiles.length,
    externalCount: snapshot.externalFiles.length,
    includeDirs: snapshot.includeDirs,
    defines: snapshot.defines,
    libdbPaths: snapshot.libdbPaths,
    constraintPaths: snapshot.constraintPaths,
    generators: snapshot.generators ?? [],
    verification: snapshot.verification ?? [],
    variables: snapshot.variables ?? {},
    missingVariables: snapshot.missingVariables,
    diagnostics: snapshot.diagnostics,
    toolchainStatuses,
    watchedAssets,
    lastHotReloadChanges,
    autoHotReloadEnabled,
  };
}
