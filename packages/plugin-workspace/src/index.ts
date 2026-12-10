import type { Context } from 'cordis';
import type {
  EvaluatedDiagnostic,
  TargetSnapshot,
  WorkspaceFilesListing,
} from '@vplatform/contracts';
import { renderFilesPanel, renderProjectPanel } from './panels.js';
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
export { renderFilesPanel, renderProjectPanel } from './panels.js';

export const name = 'vp-plugin-workspace';
export const inject = ['workspace', 'layout', 'command', 'diagnostics'] as const;

export interface WorkspacePluginConfig {
  /** Auto-open Files and Project panels on activation (defaults to true). */
  readonly openPanelsOnStart?: boolean;
}

/**
 * Built-in zero-privilege Workspace & Filelist Explorer plugin.
 *
 * Depends strictly on `cordis` and `@vplatform/contracts`:
 * - Owns `Files` (`workspace-files`) and `Project` (`workspace-project`) Dockview panels.
 * - Exposes neutral commands (`workspace.open`, `workspace.reload`, `workspace.switchTarget`,
 *   `workspace.resolveMissingVariables`, view-model query helpers).
 * - Subscribes to `'workspace/snapshotChanged'` and `'analysis/revisionChanged'` to keep
 *   file diagnostic dots, `From filelist (N)`, and missing-variable prompts in sync.
 */
export function apply(ctx: Context, config: WorkspacePluginConfig = {}): void {
  let latestListing: WorkspaceFilesListing | undefined;
  let latestDiagnostics: ReadonlyArray<EvaluatedDiagnostic> = [];
  let filesContainer: HTMLElement | undefined;
  let projectContainer: HTMLElement | undefined;
  let disposed = false;

  ctx.effect(() => () => {
    disposed = true;
    filesContainer = undefined;
    projectContainer = undefined;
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

  const refreshListing = async (): Promise<void> => {
    if (!ctx.workspace.getActiveSnapshot()) {
      latestListing = undefined;
      return;
    }
    try {
      const listing = await ctx.workspace.listFiles(8);
      if (!disposed) {
        latestListing = listing;
      }
    } catch {
      if (!disposed) {
        latestListing = undefined;
      }
    }
  };

  const computeFilesViewModel = (): FilesTreeViewModel =>
    buildFilesTreeViewModel(ctx.workspace.getActiveSnapshot(), latestListing, latestDiagnostics);

  const computeProjectViewModel = async (): Promise<ProjectPanelViewModel> => {
    const statuses = await ctx.workspace.getAllToolchainStatuses();
    return buildProjectPanelViewModel(
      ctx.workspace.getActiveSnapshot(),
      ctx.workspace.getTargets(),
      statuses,
    );
  };

  const rerenderPanels = async (): Promise<void> => {
    if (disposed) return;
    if (filesContainer) {
      renderFilesPanel(filesContainer, computeFilesViewModel(), {
        onOpenFile: (filePath) => {
          void ctx.command.executeCommand('editor.openFile', filePath).catch(() => {});
        },
        onReload: () => {
          void ctx.command.executeCommand('workspace.reload');
        },
      });
    }
    if (projectContainer) {
      const vm = await computeProjectViewModel();
      if (disposed || !projectContainer) return;
      renderProjectPanel(projectContainer, vm, {
        onSwitchTarget: (targetName) => {
          void ctx.command.executeCommand('workspace.switchTarget', targetName);
        },
        onReload: () => {
          void ctx.command.executeCommand('workspace.reload');
        },
        onResolveMissingVariables: (vars) => {
          void ctx.command.executeCommand('workspace.resolveMissingVariables', vars);
        },
      });
    }
  };

  const syncAll = async (): Promise<void> => {
    await Promise.all([refreshListing(), refreshDiagnostics()]);
    if (!disposed) {
      await rerenderPanels();
    }
  };

  // Commands (auto-disposed via Cordis Fiber LIFO cleanup on unmount).
  ctx.command.registerCommand({
    id: 'workspace.open',
    title: 'Workspace: Open Folder',
    category: 'Workspace',
    handler: async (
      rootDir: unknown,
      options?: unknown,
    ) => {
      if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
        throw new Error('workspace.open requires a non-empty rootDir string');
      }
      const res = await ctx.workspace.openWorkspace(
        rootDir,
        options as { targetName?: string; variables?: Record<string, string> } | undefined,
      );
      await syncAll();
      return res;
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.reload',
    title: 'Workspace: Reload Filelists & Config',
    category: 'Workspace',
    handler: async () => {
      const snap = await ctx.workspace.reload();
      await syncAll();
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
      await syncAll();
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
      await syncAll();
      return snap;
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.getFilesViewModel',
    title: 'Workspace: Get Files Tree ViewModel',
    category: 'Workspace',
    handler: async () => {
      await Promise.all([refreshListing(), refreshDiagnostics()]);
      return computeFilesViewModel();
    },
  });

  ctx.command.registerCommand({
    id: 'workspace.getProjectViewModel',
    title: 'Workspace: Get Project Panel ViewModel',
    category: 'Workspace',
    handler: async () => computeProjectViewModel(),
  });

  // Panel components (auto-disposed on unmount).
  ctx.layout.registerPanelComponent('workspace-files', (el) => {
    filesContainer = el;
    void rerenderPanels();
    return () => {
      if (filesContainer === el) filesContainer = undefined;
    };
  });

  ctx.layout.registerPanelComponent('workspace-project', (el) => {
    projectContainer = el;
    void rerenderPanels();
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
  ctx.on('workspace/snapshotChanged', (_snapshot: TargetSnapshot) => {
    void syncAll();
  });

  ctx.on('analysis/revisionChanged', () => {
    void refreshDiagnostics().then(() => rerenderPanels());
  });

  // Synchronize any already-open workspace and active diagnostics immediately upon activation
  // (e.g. when the plugin mounts or reactivates after the host already loaded a workspace).
  void syncAll();
}

const WorkspacePlugin = { name, inject, apply };
export default WorkspacePlugin;
