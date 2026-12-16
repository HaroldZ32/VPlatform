import type { Context } from 'cordis';
import type {
  ContextMenuItem,
  EvaluatedDiagnostic,
  TargetSnapshot,
  WatchedAssetChange,
  WatchedAssetStatus,
  WorkspaceDirListing,
  WorkspaceFileNode,
  WorkspaceFilelistScope,
  WorkspaceFilesListing,
} from '@vplatform/contracts';
import {
  clearFilesFilterInContainer,
  collapseAllFilesInContainer,
  disposeFilesScaffold,
  flattenVisibleFilesTree,
  getExpandedDirsInContainer,
  isFilelistFileName,
  markDirLoadingInContainer,
  pruneExpandedDirsInContainer,
  renderFilesPanel,
  renderProjectPanel,
  reorderScopedFilelist,
  requestFilesInlinePrompt,
  revealPathInFilesContainer,
  type FilesTreeFlatRow,
  type ScopedFilelistRow,
} from './panels.js';
import {
  buildFilesTreeViewModel,
  buildProjectPanelViewModel,
  type FilesTreeViewModel,
  type ProjectPanelViewModel,
} from './treeModel.js';

export {
  buildFilesTreeViewModel,
  buildProjectPanelViewModel,
  indexDiagnosticsByFile,
  type DiagnosticSeverityDot,
  type ExternalFileItemView,
  type FileDiagnosticSummary,
  type FilesTreeNodeView,
  type FilesTreeViewModel,
  type ProjectPanelViewModel,
} from './treeModel.js';
export {
  flattenVisibleFilesTree,
  isFilelistFileName,
  renderFilesPanel,
  renderProjectPanel,
  type FilesTreeFlatRow,
} from './panels.js';

export const name = 'vp-plugin-workspace';
export const inject = ['workspace', 'layout', 'command', 'diagnostics'] as const;

export interface WorkspacePluginConfig {
  /** Auto-open Files and Project panels on activation (defaults to true). */
  readonly openPanelsOnStart?: boolean;
  /** Optional hot-reload polling interval in ms (disabled by default; enable via command or UI). */
  readonly autoHotReloadIntervalMs?: number;
}

function copyTextToClipboard(text: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {});
  }
}

function toRelPath(rootDir: string, fullPath: string): string {
  if (!rootDir) return fullPath;
  const prefix = rootDir.endsWith('/') ? rootDir : `${rootDir}/`;
  return fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : fullPath;
}

function parentDirOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx > 0 ? filePath.slice(0, idx) : '/';
}

/**
 * Built-in zero-privilege Workspace & Filelist Explorer plugin.
 *
 * Depends strictly on `cordis` and `@vplatform/contracts`:
 * - Owns lazy-loaded, virtualized `Files` (`workspace-files`) and multi-filelist `Project` (`workspace-project`) panels.
 * - Exposes neutral commands (`workspace.open`, `workspace.reload`, `workspace.switchTarget`,
 *   `workspace.importFilelists`, `workspace.removeFilelist`, `workspace.setFilelists`,
 *   `workspace.revealFile`, `workspace.collapseAll`, FS CRUD commands, and view-model helpers).
 * - Subscribes to `'workspace/snapshotChanged'`, `'analysis/revisionChanged'`, and `'vcs/statusChanged'`.
 */
export function apply(ctx: Context, config: WorkspacePluginConfig = {}): void {
  let latestListing: WorkspaceFilesListing | undefined;
  let preview: Pick<TargetSnapshot, 'snapshotId' | 'rootDir'> | undefined;
  const currentTree = () => preview ?? ctx.workspace.getActiveSnapshot();
  let loadedDirs = new Map<string, WorkspaceFileNode[]>();
  const inFlightDirs = new Set<string>();
  let latestDiagnostics: ReadonlyArray<EvaluatedDiagnostic> = [];
  let vcsByAbsPath = new Map<string, string>();
  let vcsRoot: string | undefined;
  let watchedAssets: ReadonlyArray<WatchedAssetStatus> = [];
  let lastHotReloadChanges: ReadonlyArray<WatchedAssetChange> = [];
  let autoHotReloadEnabled = false;
  let hotReloadTimer: ReturnType<typeof setInterval> | undefined;
  let hotReloadInFlight = false;
  let filesContainer: HTMLElement | undefined;
  let projectContainer: HTMLElement | undefined;
  let lastSyncedSnapshotId: string | undefined;
  let lastListingRootDir: string | undefined;
  let filesReady = Promise.resolve();
  let disposed = false;

  const stopHotReloadTimer = (): void => {
    if (hotReloadTimer !== undefined) {
      clearInterval(hotReloadTimer);
      hotReloadTimer = undefined;
    }
    autoHotReloadEnabled = false;
  };

  ctx.effect(() => () => {
    disposed = true;
    stopHotReloadTimer();
    disposeFilesScaffold(filesContainer);
    filesContainer = undefined;
    projectContainer = undefined;
    loadedDirs.clear();
    inFlightDirs.clear();
  });

  const refreshDiagnostics = async (): Promise<void> => {
    try {
      const page = await ctx.diagnostics.queryDiagnostics({ limit: 5000, offset: 0 });
      if (!disposed) {
        latestDiagnostics = page.items;
      }
    } catch {
      if (!disposed) {
        latestDiagnostics = [];
      }
    }
  };

  const refreshListing = async (clearLazyCache = false): Promise<void> => {
    const snap = currentTree();
    if (!snap) {
      latestListing = undefined;
      loadedDirs.clear();
      lastListingRootDir = undefined;
      return;
    }
    const rootChanged = lastListingRootDir !== snap.rootDir;
    const expandedToRefresh =
      clearLazyCache && !rootChanged ? getExpandedDirsInContainer(filesContainer, snap.rootDir) : [];
    if (rootChanged) {
      latestListing = undefined;
      loadedDirs = new Map<string, WorkspaceFileNode[]>();
      lastListingRootDir = snap.rootDir;
    }
    try {
      // Depth 0 reads ONLY the workspace root's direct children (1 readdir, 0 recursion).
      // Deeper directories are loaded lazily on demand when expanded via `listDir`.
      const transport = ctx.get('transport');
      const listing = preview && transport
        ? await transport.request<unknown, WorkspaceFilesListing>('host/workspace.listFiles', {
            snapshot_id: preview.snapshotId, max_depth: 0,
          })
        : await ctx.workspace.listFiles(0);
      if (disposed || snap.snapshotId !== currentTree()?.snapshotId) return;
      latestListing = listing;

      // When invalidating the lazy cache for the SAME workspace root (e.g. `workspace.reload`
      // or hot-reload), refresh every currently expanded directory in parallel so expanded
      // folders never appear empty until collapsed and re-expanded.
      if (clearLazyCache && !rootChanged) {
        const nextLoaded = new Map<string, WorkspaceFileNode[]>();
        const missingDirs: string[] = [];
        if (expandedToRefresh.length > 0 && ctx.workspace.listDir) {
          const listDirFn = ctx.workspace.listDir.bind(ctx.workspace);
          await Promise.all(
            expandedToRefresh.map(async (dirPath) => {
              try {
                const res = await listDirFn(dirPath);
                nextLoaded.set(dirPath, [...res.entries]);
              } catch {
                missingDirs.push(dirPath);
              }
            }),
          );
        } else if (expandedToRefresh.length > 0) {
          // Fallback when host lacks `listDir`: clear stale expanded flags so UI stays honest.
          missingDirs.push(...expandedToRefresh);
        }
        if (!disposed && snap.snapshotId === currentTree()?.snapshotId) {
          loadedDirs = nextLoaded;
          pruneExpandedDirsInContainer(filesContainer, missingDirs);
        }
      }
    } catch {
      if (!disposed && snap.snapshotId === currentTree()?.snapshotId) {
        latestListing = undefined;
      }
    }
  };

  const refreshSingleDir = async (dirPath: string): Promise<void> => {
    const snap = currentTree();
    if (!snap || disposed) return;
    if (dirPath === snap.rootDir) {
      await refreshListing(false);
      rerenderFilesPanel();
      return;
    }
    if (!ctx.workspace.listDir) {
      await refreshListing(false);
      rerenderFilesPanel();
      return;
    }
    if (inFlightDirs.has(dirPath)) return;
    inFlightDirs.add(dirPath);
    markDirLoadingInContainer(filesContainer, dirPath, true);
    rerenderFilesPanel();
    try {
      const transport = ctx.get('transport');
      const res = preview && transport
        ? await transport.request<unknown, WorkspaceDirListing>('host/workspace.listDir', {
            snapshot_id: preview.snapshotId, dir: dirPath,
          })
        : await ctx.workspace.listDir(dirPath);
      if (!disposed && snap.snapshotId === currentTree()?.snapshotId) {
        loadedDirs.set(dirPath, res.entries);
      }
    } catch {
      // Leave the directory retryable after a failed or superseded read.
    } finally {
      inFlightDirs.delete(dirPath);
      markDirLoadingInContainer(filesContainer, dirPath, false);
      if (!disposed) rerenderFilesPanel();
    }
  };

  const refreshWatchedAssets = async (): Promise<void> => {
    if (!ctx.workspace.getActiveSnapshot()) {
      watchedAssets = [];
      return;
    }
    try {
      const assets = await ctx.workspace.getWatchedAssets();
      if (!disposed) {
        watchedAssets = assets;
      }
    } catch {
      if (!disposed) {
        watchedAssets = [];
      }
    }
  };

  const computeFilesViewModel = (): FilesTreeViewModel => preview
    ? buildFilesTreeViewModel(undefined, latestListing, [], { loadedDirs })
    : buildFilesTreeViewModel(ctx.workspace.getActiveSnapshot(), latestListing, latestDiagnostics, {
      loadedDirs,
      vcsByAbsPath,
    });

  const computeProjectViewModel = async (): Promise<ProjectPanelViewModel> => {
    const statuses = await ctx.workspace.getAllToolchainStatuses();
    return buildProjectPanelViewModel(
      ctx.workspace.getActiveSnapshot(),
      ctx.workspace.getTargets(),
      statuses,
      {
        watchedAssets,
        lastHotReloadChanges,
        autoHotReloadEnabled,
      },
    );
  };

  const checkHotReloadNow = async () => {
    if (disposed || hotReloadInFlight) {
      return { reloaded: false, changedAssets: [], watchedAssets: [...watchedAssets] };
    }
    hotReloadInFlight = true;
    try {
      const res = await ctx.workspace.checkHotReload();
      if (!disposed) {
        watchedAssets = res.watchedAssets;
        if (res.reloaded) {
          lastHotReloadChanges = res.changedAssets;
          await syncAll(true);
        } else {
          await rerenderProjectPanel();
        }
      }
      return res;
    } finally {
      hotReloadInFlight = false;
    }
  };

  const setAutoHotReload = (enabled: boolean, intervalMs = 1500): void => {
    stopHotReloadTimer();
    if (!enabled || disposed) {
      void rerenderProjectPanel();
      return;
    }
    autoHotReloadEnabled = true;
    const clampedMs = Math.max(250, intervalMs);
    hotReloadTimer = setInterval(() => {
      void checkHotReloadNow().catch(() => {});
    }, clampedMs);
    void rerenderProjectPanel();
  };

  const createFileInDir = async (parentDir: string, fileName: string): Promise<void> => {
    const transport = ctx.get('transport');
    if (!transport) throw new Error('Host transport unavailable');
    const clean = fileName.replace(/^\/+/, '');
    const fullPath = `${parentDir.replace(/\/+$/, '')}/${clean}`;
    await transport.request('host/fs.createFile', { path: fullPath, content: '' });
    await refreshSingleDir(parentDir);
    void ctx.command.executeCommand('editor.openFile', fullPath).catch(() => {});
  };

  const createFolderInDir = async (parentDir: string, folderName: string): Promise<void> => {
    const transport = ctx.get('transport');
    if (!transport) throw new Error('Host transport unavailable');
    const clean = folderName.replace(/^\/+/, '');
    const fullPath = `${parentDir.replace(/\/+$/, '')}/${clean}`;
    await transport.request('host/fs.mkdir', { path: fullPath });
    await refreshSingleDir(parentDir);
  };

  const renameEntry = async (oldPath: string, newName: string): Promise<void> => {
    const transport = ctx.get('transport');
    if (!transport) throw new Error('Host transport unavailable');
    const parent = parentDirOf(oldPath);
    const clean = newName.replace(/^\/+/, '');
    const newPath = `${parent.replace(/\/+$/, '')}/${clean}`;
    await transport.request('host/fs.rename', { oldPath, newPath });
    loadedDirs.delete(oldPath);
    await refreshSingleDir(parent);
  };

  const deleteEntry = async (targetPath: string): Promise<void> => {
    const transport = ctx.get('transport');
    if (!transport) throw new Error('Host transport unavailable');
    const parent = parentDirOf(targetPath);
    await transport.request('host/fs.delete', { path: targetPath });
    loadedDirs.delete(targetPath);
    await refreshSingleDir(parent);
  };

  const editFile = (filePath: string): void => {
    const id = ctx.command.listCommands().some(c => c.id === 'workbench.openTextFile')
      ? 'workbench.openTextFile' : 'editor.openFile';
    void ctx.command.executeCommand(id, filePath).catch(() => {});
  };

  const importFilelists = async (
    paths: ReadonlyArray<string>,
    scope: WorkspaceFilelistScope = 'project',
    persist = true,
  ) => {
    if (!ctx.workspace.importFilelists) {
      throw new Error('Workspace service does not support importing filelists');
    }
    const res = await ctx.workspace.importFilelists(paths, { scope, persist });
    await syncAll(false);
    return res;
  };

  const removeFilelist = async (
    filePath: string,
    scope: WorkspaceFilelistScope = 'project',
    persist = true,
  ) => {
    if (!ctx.workspace.removeFilelist) {
      throw new Error('Workspace service does not support removing filelists');
    }
    const res = await ctx.workspace.removeFilelist(filePath, { scope, persist });
    await syncAll(false);
    return res;
  };

  const setFilelists = async (
    paths: ReadonlyArray<string>,
    scope: WorkspaceFilelistScope = 'project',
    persist = true,
  ) => {
    if (!ctx.workspace.setFilelists) {
      throw new Error('Workspace service does not support updating filelists');
    }
    const res = await ctx.workspace.setFilelists(paths, { scope, persist });
    await syncAll(false);
    return res;
  };

  const promptImportFilelists = async (scope: WorkspaceFilelistScope = 'project'): Promise<void> => {
    const hasPicker = ctx.command.listCommands().some((c) => c.id === 'workbench.pickFilelists');
    if (hasPicker) {
      const picked = await ctx.command.executeCommand<string[] | undefined>('workbench.pickFilelists', {
        defaultPath: ctx.workspace.getActiveSnapshot()?.rootDir,
        scope,
      });
      if (Array.isArray(picked) && picked.length > 0) {
        await importFilelists(picked, scope, true);
      }
      return;
    }
    ctx.layout.openPanel({
      id: 'vp-workspace-project',
      title: 'Project',
      component: 'workspace-project',
      location: 'left',
    });
  };

  const revealFileInTree = async (filePath: string, expandFolder = false): Promise<void> => {
    const snap = ctx.workspace.getActiveSnapshot();
    if (!snap || !filePath) return;
    ctx.layout.openPanel({
      id: 'vp-workspace-files',
      title: 'Files',
      component: 'workspace-files',
      location: 'left',
    });
    const root = snap.rootDir.replace(/\/+$/, '');
    const ancestors: string[] = [];
    if (filePath.startsWith(`${root}/`)) {
      const relParts = filePath.slice(root.length + 1).split('/');
      let cur = root;
      if (!expandFolder) relParts.pop();
      for (const part of relParts) {
        cur = `${cur}/${part}`;
        ancestors.push(cur);
        if (!loadedDirs.has(cur) && ctx.workspace.listDir) {
          try {
            const listing = await ctx.workspace.listDir(cur);
            if (disposed || snap.snapshotId !== currentTree()?.snapshotId) return;
            loadedDirs.set(cur, listing.entries);
          } catch {
            // Stop descending if directory cannot be read.
            break;
          }
        }
      }
    }
    rerenderFilesPanel();
    revealPathInFilesContainer(filesContainer, filePath, ancestors);
  };

  const showFilesContextMenu = (
    pos: { readonly x: number; readonly y: number },
    row: FilesTreeFlatRow | undefined,
  ): void => {
    const menu = ctx.get('contextMenu');
    if (!menu) return;
    const snap = ctx.workspace.getActiveSnapshot();
    const rootDir = snap?.rootDir ?? '';
    const items: ContextMenuItem[] = [];

    if (!rootDir) {
      items.push({
        label: 'Open Workspace Folder…',
        shortcut: 'Ctrl+Shift+O',
        action: () => void ctx.command.executeCommand('workbench.openFolder').catch(() => {}),
      });
      menu.show(pos, items);
      return;
    }

    if (row?.kind === 'dir') {
      const dirPath = row.node.path;
      const dirName = row.node.name;
      items.push(
        {
          label: 'New File…',
          shortcut: 'Ctrl+N',
          action: () =>
            requestFilesInlinePrompt(filesContainer, {
              mode: 'new-file',
              targetPath: dirPath,
              label: `New file in ${dirName}:`,
              initialValue: 'untitled.sv',
            }),
        },
        {
          label: 'New Folder…',
          shortcut: 'Ctrl+Shift+N',
          action: () =>
            requestFilesInlinePrompt(filesContainer, {
              mode: 'new-folder',
              targetPath: dirPath,
              label: `New folder in ${dirName}:`,
              initialValue: 'new_folder',
            }),
        },
        { separator: true },
        {
          label: 'Rename…',
          shortcut: 'F2',
          action: () =>
            requestFilesInlinePrompt(filesContainer, {
              mode: 'rename',
              targetPath: dirPath,
              label: `Rename '${dirName}':`,
              initialValue: dirName,
            }),
        },
        {
          label: 'Delete…',
          shortcut: 'Del',
          danger: true,
          action: () =>
            requestFilesInlinePrompt(filesContainer, {
              mode: 'delete',
              targetPath: dirPath,
              label: `Delete folder '${dirName}' and all contents?`,
            }),
        },
        { separator: true },
        {
          label: 'Copy Path',
          action: () => copyTextToClipboard(dirPath),
        },
        {
          label: 'Copy Relative Path',
          action: () => copyTextToClipboard(toRelPath(rootDir, dirPath)),
        },
        { separator: true },
        {
          label: 'Refresh Folder',
          shortcut: 'F5',
          action: () => void refreshSingleDir(dirPath),
        },
        {
          label: 'Collapse All',
          action: () => collapseAllFilesInContainer(filesContainer),
        },
      );
    } else if (row?.kind === 'file') {
      const filePath = row.node.path;
      const fileName = row.node.name;
      const relPath = toRelPath(rootDir, filePath);
      const vcsPath = toRelPath(vcsRoot ?? rootDir, filePath);
      const isFl = isFilelistFileName(fileName);

      items.push({
        label: 'Open in Editor',
        action: () => void ctx.command.executeCommand('editor.openFile', filePath).catch(() => {}),
      });

      if (snap && ctx.workspace.saveProject) {
        const included = snap.sourceFiles.includes(filePath) || !!snap.librarySourceFiles?.includes(filePath);
        const label = included ? 'Remove from Project' : 'Add to Project';
        items.push({
          label, tooltip: 'Update project sources in vplatform.toml. The file stays on disk.',
          action: () => void ctx.workspace.saveProject!({
            snapshotId: snap.snapshotId, sourcePath: filePath, included: !included,
          }).then(() => refreshSingleDir(parentDirOf(filePath)))
            .catch(error => ctx.get('activity')?.failure('Files', label, error)),
        });
      }

      if (isFl) {
        items.push({ separator: true }, { sectionHeader: 'Project Filelist' });
        const isProject = snap?.projectFilelists?.includes(filePath) || snap?.autoFilelists?.includes(filePath);
        const isTarget = snap?.targetFilelists?.includes(filePath);
        if (isProject || isTarget) {
          items.push({
            label: isProject ? 'Remove from Project Filelists' : 'Remove from Target Filelists',
            danger: true,
            action: () => void removeFilelist(filePath, isProject ? 'project' : 'target', true).catch(() => {}),
          });
        } else {
          items.push(
            {
              label: 'Import as Project Filelist',
              action: () => void importFilelists([filePath], 'project', true).catch(() => {}),
            },
            {
              label: `Import into Active Target (${snap?.targetName ?? 'default'})`,
              action: () => void importFilelists([filePath], 'target', true).catch(() => {}),
            },
          );
        }
      }

      items.push(
        { separator: true },
        {
          label: 'Rename…',
          shortcut: 'F2',
          action: () =>
            requestFilesInlinePrompt(filesContainer, {
              mode: 'rename',
              targetPath: filePath,
              label: `Rename '${fileName}':`,
              initialValue: fileName,
            }),
        },
        {
          label: 'Delete…',
          shortcut: 'Del',
          danger: true,
          action: () =>
            requestFilesInlinePrompt(filesContainer, {
              mode: 'delete',
              targetPath: filePath,
              label: `Delete file '${fileName}' permanently?`,
            }),
        },
        { separator: true },
        {
          label: 'Copy Path',
          action: () => copyTextToClipboard(filePath),
        },
        {
          label: 'Copy Relative Path',
          action: () => copyTextToClipboard(relPath),
        },
        { separator: true },
        { sectionHeader: 'Source Control' },
        {
          label: 'VCS Diff',
          action: () => {
            ctx.layout.openPanel({
              id: 'vp-vcs-panel',
              title: 'Source Control',
              component: 'vcs-panel',
              location: 'left',
            });
            void ctx.command.executeCommand('vcs.diff', vcsPath).catch(() => {});
          },
        },
        {
          label: 'VCS File History',
          action: () => {
            ctx.layout.openPanel({
              id: 'vp-vcs-panel',
              title: 'Source Control',
              component: 'vcs-panel',
              location: 'left',
            });
            void ctx.command.executeCommand('vcs.fileHistory', vcsPath).catch(() => {});
          },
        },
        {
          label: 'VCS Blame / Annotate',
          action: () => {
            ctx.layout.openPanel({
              id: 'vp-vcs-panel',
              title: 'Source Control',
              component: 'vcs-panel',
              location: 'left',
            });
            void ctx.command.executeCommand('vcs.blame', vcsPath).catch(() => {});
          },
        },
        { separator: true },
        {
          label: 'Refresh',
          shortcut: 'F5',
          action: () => void ctx.command.executeCommand('workspace.reload'),
        },
        {
          label: 'Collapse All',
          action: () => collapseAllFilesInContainer(filesContainer),
        },
      );
    } else if (row?.kind === 'external-file') {
      const fullPath = row.item.fullPath;
      items.push(
        {
          label: 'Open in Editor',
          action: () => void ctx.command.executeCommand('editor.openFile', fullPath).catch(() => {}),
        },
        { separator: true },
        {
          label: 'Copy Path',
          action: () => copyTextToClipboard(fullPath),
        },
      );
    } else {
      items.push(
        {
          label: 'New File in Workspace Root…',
          shortcut: 'Ctrl+N',
          action: () =>
            requestFilesInlinePrompt(filesContainer, {
              mode: 'new-file',
              targetPath: rootDir,
              label: 'New file in workspace root:',
              initialValue: 'untitled.sv',
            }),
        },
        {
          label: 'New Folder in Workspace Root…',
          shortcut: 'Ctrl+Shift+N',
          action: () =>
            requestFilesInlinePrompt(filesContainer, {
              mode: 'new-folder',
              targetPath: rootDir,
              label: 'New folder in workspace root:',
              initialValue: 'new_folder',
            }),
        },
        { separator: true },
        {
          label: 'Import Filelist(s)…',
          action: () => void promptImportFilelists('project'),
        },
        { separator: true },
        {
          label: 'Refresh',
          shortcut: 'F5',
          action: () => void ctx.command.executeCommand('workspace.reload'),
        },
        {
          label: 'Collapse All',
          action: () => collapseAllFilesInContainer(filesContainer),
        },
      );
    }

    menu.show(pos, items);
  };

  const showFilelistContextMenu = (
    pos: { readonly x: number; readonly y: number },
    row: ScopedFilelistRow,
  ): void => {
    const menu = ctx.get('contextMenu');
    if (!menu) return;
    const filePath = row.path;
    const moveUp = reorderScopedFilelist(row, -1);
    const moveDown = reorderScopedFilelist(row, 1);
    menu.show(pos, [
      {
        label: 'Open in Editor',
        action: () => void ctx.command.executeCommand('editor.openFile', filePath).catch(() => {}),
      },
      {
        label: 'Reveal in Files',
        action: () => void revealFileInTree(filePath),
      },
      { separator: true },
      {
        label: 'Move Up',
        disabled: !moveUp,
        action: () => {
          if (!moveUp) return;
          void setFilelists(moveUp.nextPaths, moveUp.scope, true).catch(() => {});
        },
      },
      {
        label: 'Move Down',
        disabled: !moveDown,
        action: () => {
          if (!moveDown) return;
          void setFilelists(moveDown.nextPaths, moveDown.scope, true).catch(() => {});
        },
      },
      {
        label: 'Remove Filelist',
        danger: true,
        action: () => void removeFilelist(filePath, row.scope, true).catch(() => {}),
      },
      { separator: true },
      {
        label: 'Copy Path',
        action: () => copyTextToClipboard(filePath),
      },
      {
        label: 'Reload & Re-parse',
        action: () => void ctx.command.executeCommand('workspace.reload'),
      },
    ]);
  };

  const rerenderFilesPanel = (): void => {
    if (disposed || !filesContainer) return;
    renderFilesPanel(filesContainer, computeFilesViewModel(), {
      onOpenFile: (filePath) => {
        editFile(filePath);
      },
      onReload: () => {
        void ctx.command.executeCommand('workspace.reload');
      },
      onExpandDir: (dirPath) => {
        if (!loadedDirs.has(dirPath)) {
          void refreshSingleDir(dirPath);
        }
      },
      readOnly: Boolean(preview),
      onCreateFile: preview ? undefined : createFileInDir,
      onCreateFolder: preview ? undefined : createFolderInDir,
      onRenamePath: preview ? undefined : renameEntry,
      onDeletePath: preview ? undefined : deleteEntry,
      onContextMenu: preview ? undefined : showFilesContextMenu,
    });
  };

  const rerenderProjectPanel = async (): Promise<void> => {
    if (disposed || !projectContainer) return;
    const vm = await computeProjectViewModel();
    if (disposed || !projectContainer) return;
    renderProjectPanel(projectContainer, vm, {
      onSwitchTarget: (targetName) => ctx.command.executeCommand('workspace.switchTarget', targetName),
      onReload: () => {
        void ctx.command.executeCommand('workspace.reload');
      },
      onResolveMissingVariables: (vars) => {
        void ctx.command.executeCommand('workspace.resolveMissingVariables', vars);
      },
      onCheckHotReload: () => {
        void checkHotReloadNow();
      },
      onToggleAutoHotReload: (enabled) => {
        setAutoHotReload(enabled);
      },
      onOpenFolder: () => {
        void ctx.command.executeCommand('workbench.openFolder').catch(() => {});
      },
      onProjectSettings: () => {
        void ctx.command.executeCommand('workbench.projectSettings');
      },
      onPromptImportFilelists: (scope) => {
        if (ctx.command.listCommands().some(c => c.id === 'workbench.importFilelists')) {
          void ctx.command.executeCommand('workbench.importFilelists', scope);
          return;
        }
        void promptImportFilelists(scope);
      },
      onImportFilelistPaths: async (paths, scope) => {
        await importFilelists(paths, scope, true);
      },
      onRemoveFilelist: async (filePath, scope) => {
        await removeFilelist(filePath, scope, true);
      },
      onSetFilelists: async (paths, scope) => {
        await setFilelists(paths, scope, true);
      },
      onOpenFile: (filePath) => {
        editFile(filePath);
      },
      onFilelistContextMenu: showFilelistContextMenu,
    });
  };

  const syncAll = async (clearLazyCache = false): Promise<void> => {
    lastSyncedSnapshotId = ctx.workspace.getActiveSnapshot()?.snapshotId;
    // The file tree is usable before analysis and toolchain queries finish.
    let listed = false;
    const listing = refreshListing(clearLazyCache).then(() => {
      listed = true;
      rerenderFilesPanel();
    });
    filesReady = listing;
    const diagnostics = refreshDiagnostics().then(() => {
      if (listed) rerenderFilesPanel();
    });
    await Promise.all([listing, diagnostics, refreshWatchedAssets()]);
    if (!disposed) await rerenderProjectPanel();
  };

  // Commands (auto-disposed via Cordis Fiber LIFO cleanup on unmount).
  ctx.command.registerCommand({
    id: 'workspace.open',
    title: 'Workspace: Open Folder',
    category: 'Workspace',
    handler: async (rootDir: unknown, options?: unknown) => {
      if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
        throw new Error('workspace.open requires a non-empty rootDir string');
      }
      const previous = ctx.workspace.getActiveSnapshot()?.snapshotId;
      const res = await ctx.workspace.openWorkspace(
        rootDir,
        options as { targetName?: string; variables?: Record<string, string> } | undefined,
      );
      if (lastSyncedSnapshotId !== res.snapshot.snapshotId) {
        await syncAll(true);
      } else if (previous === res.snapshot.snapshotId) {
        // Opening the same project again does not emit snapshotChanged. Files
        // outside its filelists may still have been added or removed.
        filesReady = refreshListing(true).then(rerenderFilesPanel);
      }
      await filesReady;
      if (disposed || currentTree()?.snapshotId !== res.snapshot.snapshotId) return res;
      clearFilesFilterInContainer(filesContainer);
      const selected = rootDir.trim().replace(/\/+$/, '');
      const root = res.snapshot.rootDir.replace(/\/+$/, '');
      if (selected.startsWith(root + '/') && !selected.endsWith('/vplatform.toml')) {
        // Project discovery can resolve a parent of the folder chosen in the dialog.
        await revealFileInTree(selected, true);
      }
      return res;
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.reload',
    title: 'Workspace: Reload Filelists & Config',
    category: 'Workspace',
    handler: async () => {
      const snap = await ctx.workspace.reload();
      await syncAll(true);
      return snap;
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.switchTarget',
    title: 'Workspace: Switch Active Target',
    category: 'Workspace',
    handler: async (targetName: unknown) => {
      if (typeof targetName !== 'string' || targetName.trim().length === 0) {
        throw new Error('workspace.switchTarget requires a targetName string');
      }
      const snap = await ctx.workspace.switchTarget(targetName);
      await syncAll(false);
      return snap;
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.resolveMissingVariables',
    title: 'Workspace: Resolve Missing Filelist Variables',
    category: 'Workspace',
    handler: async (vars: unknown) => {
      if (!vars || typeof vars !== 'object') {
        throw new Error('workspace.resolveMissingVariables requires a Record<string, string>');
      }
      const snap = await ctx.workspace.updateVariables(vars as Record<string, string>);
      await syncAll(false);
      return snap;
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.importFilelists',
    title: 'Workspace: Import Filelist(s)',
    category: 'Workspace',
    handler: async (paths: unknown, options?: unknown) => {
      if (!Array.isArray(paths) || paths.length === 0) {
        const scope =
          options && typeof options === 'object' && 'scope' in options && (options as { scope?: string }).scope === 'target'
            ? 'target'
            : 'project';
        await promptImportFilelists(scope);
        return ctx.workspace.getActiveSnapshot();
      }
      const strPaths = paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
      const opts = (options && typeof options === 'object' ? options : {}) as {
        scope?: WorkspaceFilelistScope;
        persist?: boolean;
      };
      return importFilelists(strPaths, opts.scope ?? 'project', opts.persist ?? true);
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.removeFilelist',
    title: 'Workspace: Remove Filelist',
    category: 'Workspace',
    handler: async (filePath: unknown, options?: unknown) => {
      if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error('workspace.removeFilelist requires a file path string');
      }
      const opts = (options && typeof options === 'object' ? options : {}) as {
        scope?: WorkspaceFilelistScope;
        persist?: boolean;
      };
      return removeFilelist(filePath, opts.scope ?? 'project', opts.persist ?? true);
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.setFilelists',
    title: 'Workspace: Set Ordered Filelists',
    category: 'Workspace',
    handler: async (paths: unknown, options?: unknown) => {
      if (!Array.isArray(paths)) {
        throw new Error('workspace.setFilelists requires a string[]');
      }
      const strPaths = paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
      const opts = (options && typeof options === 'object' ? options : {}) as {
        scope?: WorkspaceFilelistScope;
        persist?: boolean;
      };
      return setFilelists(strPaths, opts.scope ?? 'project', opts.persist ?? true);
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.revealFile',
    title: 'Workspace: Reveal File in Files Explorer',
    category: 'Workspace',
    handler: async (filePath: unknown) => {
      if (typeof filePath === 'string' && filePath.trim()) {
        await revealFileInTree(filePath);
      }
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.collapseAll',
    title: 'Workspace: Collapse All Folders in Files Explorer',
    category: 'Workspace',
    handler: () => {
      collapseAllFilesInContainer(filesContainer);
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.getFilesViewModel',
    title: 'Workspace: Get Files Tree ViewModel',
    category: 'Workspace',
    handler: async () => {
      await Promise.all([refreshListing(false), refreshDiagnostics()]);
      return computeFilesViewModel();
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.getProjectViewModel',
    title: 'Workspace: Get Project Panel ViewModel',
    category: 'Workspace',
    handler: async () => {
      await refreshWatchedAssets();
      return computeProjectViewModel();
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.checkHotReload',
    title: 'Workspace: Check & Hot-Reload LibDB / Constraints',
    category: 'Workspace',
    handler: async () => checkHotReloadNow(),
  });

  ctx.command.registerCommand({
    id: 'workspace.getWatchedAssets',
    title: 'Workspace: List Watched LibDB & Constraint Assets',
    category: 'Workspace',
    handler: async () => {
      await refreshWatchedAssets();
      return watchedAssets;
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.setAutoHotReload',
    title: 'Workspace: Toggle Automatic LibDB / Constraint Hot-Reload',
    category: 'Workspace',
    handler: (enabled: unknown, intervalMs?: unknown) => {
      const ms = typeof intervalMs === 'number' && Number.isFinite(intervalMs) ? intervalMs : 1500;
      setAutoHotReload(Boolean(enabled), ms);
      return { autoHotReloadEnabled };
    },
  });

  // Panel components (auto-disposed on unmount).
  ctx.layout.registerPanelComponent('workspace-files', (el) => {
    filesContainer = el;
    rerenderFilesPanel();
    return () => {
      disposeFilesScaffold(el);
      if (filesContainer === el) filesContainer = undefined;
    };
  });

  ctx.layout.registerPanelComponent('workspace-project', (el) => {
    projectContainer = el;
    void rerenderProjectPanel();
    return () => {
      if (projectContainer === el) projectContainer = undefined;
    };
  });

  if (config.openPanelsOnStart ?? true) {
    ctx.layout.openPanel({
      id: 'vp-workspace-files',
      title: 'Files',
      component: 'workspace-files',
      location: 'left',
    });
    ctx.layout.openPanel({
      id: 'vp-workspace-project',
      title: 'Project',
      component: 'workspace-project',
      location: 'left',
    });
  }

  // Reactive subscriptions to neutral bus events (auto-unsubscribed on unmount).
  const transport = ctx.get('transport');
  if (transport) {
    ctx.effect(() => transport.onNotification<Pick<TargetSnapshot, 'snapshotId' | 'rootDir'>>(
      'workspace/opening', (root) => {
        // A request reply and the notification stream can arrive in either order.
        // Once committed, this root must never revert to its expired preview.
        if (root.rootDir === ctx.workspace.getActiveSnapshot()?.rootDir) return;
        preview = root;
        const browse = () => {
          if (!disposed && preview === root) void refreshListing().then(rerenderFilesPanel);
        };
        // Fast opens usually have a final snapshot before the next paint.
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(browse);
        else browse();
      },
    ));
    ctx.effect(() => transport.onNotification('host/transport.closed', () => {
      if (!preview) return;
      preview = undefined;
      latestListing = undefined;
      rerenderFilesPanel();
    }));
  }
  ctx.on('workspace/snapshotChanged', (snapshot: TargetSnapshot) => {
    const refreshExpanded = Boolean(preview) || lastListingRootDir !== snapshot.rootDir;
    preview = undefined;
    void syncAll(refreshExpanded);
  });

  ctx.on('workspace/assetsReloaded', (ev) => {
    lastHotReloadChanges = ev.changedAssets;
    void refreshWatchedAssets().then(() => rerenderProjectPanel());
  });

  ctx.on('analysis/revisionChanged', () => {
    void refreshDiagnostics().then(() => rerenderFilesPanel());
  });

  ctx.on('vcs/statusChanged', (ev) => {
    const next = new Map<string, string>();
    const root = ev.workingTree?.replace(/\/+$/, '');
    if (root && ev.changedPaths) {
      if (ev.changedPaths instanceof Map) {
        for (const [rel, code] of ev.changedPaths) {
          next.set(`${root}/${rel}`, code);
        }
      } else {
        for (const [rel, code] of Object.entries(ev.changedPaths)) {
          next.set(`${root}/${rel}`, code);
        }
      }
    }
    vcsRoot = root;
    vcsByAbsPath = next;
    rerenderFilesPanel();
  });

  if (config.autoHotReloadIntervalMs && config.autoHotReloadIntervalMs > 0) {
    setAutoHotReload(true, config.autoHotReloadIntervalMs);
  }

  void syncAll(false);
}

const WorkspacePlugin = { name, inject, apply };
export default WorkspacePlugin;
