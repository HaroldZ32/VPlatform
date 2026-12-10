import type { Context } from 'cordis';
import type {} from '@vplatform/contracts';

export const name = 'vp-plugin-vcs';
export const inject = ['transport', 'layout', 'command'] as const;

export type VcsBackend = 'none' | 'git' | 'svn';
export type VcsChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'conflict' | 'unknown';

export interface VcsChange {
  readonly path: string;
  readonly kind: VcsChangeKind;
  readonly staged: boolean;
}

export interface VcsStatusResponse {
  readonly backend: VcsBackend;
  readonly working_tree: string | null;
  readonly branch: string | null;
  readonly changes: VcsChange[];
  readonly note: string | null;
}

export interface VcsDiffResponse {
  readonly backend: VcsBackend;
  readonly path: string;
  readonly patch: string;
  readonly note: string | null;
}

export interface VcsCommitEntry {
  readonly hash: string;
  readonly short_hash: string;
  readonly author: string;
  readonly email: string;
  readonly time: number;
  readonly subject: string;
}

export interface VcsLogResponse {
  readonly backend: VcsBackend;
  readonly commits: VcsCommitEntry[];
  readonly offset: number;
  readonly has_more: boolean;
  readonly note: string | null;
}

export interface VcsWriteParams {
  readonly root?: string;
  readonly op: string;
  readonly paths?: string[];
  readonly message?: string;
  readonly author?: string;
  readonly amend?: boolean;
  readonly name?: string;
  readonly target?: string;
  readonly mode?: string;
  readonly set_upstream?: boolean;
  readonly confirmed?: boolean;
  readonly credential_user?: string;
  readonly credential_password?: string;
}

export interface VcsWriteResponse {
  readonly requires_confirmation: boolean;
  readonly op?: string;
  readonly prompt?: string;
  readonly outcome?: {
    readonly backend: VcsBackend;
    readonly op: string;
    readonly success: boolean;
    readonly stdout: string;
    readonly stderr: string;
  };
}

export interface VcsPluginConfig {
  readonly openPanelOnStart?: boolean;
}

interface VcsPanelScaffold {
  readonly root: HTMLElement;
  readonly headerEl: HTMLElement;
  readonly commitInput: HTMLInputElement;
  readonly confirmSlot: HTMLElement;
  readonly changesList: HTMLElement;
  readonly diffPre: HTMLElement;
  onRefresh: () => void;
  onCommit: (msg: string) => void;
  onStage: (path: string) => void;
  onDiff: (path: string) => void;
  onDiscard: (path: string) => void;
  onConfirmPending: () => void;
  onCancelPending: () => void;
}

const vcsScaffolds = new WeakMap<HTMLElement, VcsPanelScaffold>();

function ensureVcsScaffold(
  container: HTMLElement,
  cbs: Pick<
    VcsPanelScaffold,
    | 'onRefresh'
    | 'onCommit'
    | 'onStage'
    | 'onDiff'
    | 'onDiscard'
    | 'onConfirmPending'
    | 'onCancelPending'
  >,
): VcsPanelScaffold {
  const existing = vcsScaffolds.get(container);
  if (existing && existing.root.parentNode === container) {
    Object.assign(existing, cbs);
    return existing;
  }

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-vcs-panel';

  const top = document.createElement('div');
  top.className = 'vp-vcs-header';
  const headerEl = document.createElement('span');
  const refreshBtn = document.createElement('button');
  refreshBtn.textContent = 'Refresh';
  top.append(headerEl, refreshBtn);

  const commitBar = document.createElement('div');
  commitBar.className = 'vp-vcs-commit';
  const commitInput = document.createElement('input');
  commitInput.placeholder = 'Commit message';
  const commitBtn = document.createElement('button');
  commitBtn.textContent = 'Commit';
  commitBar.append(commitInput, commitBtn);

  const confirmSlot = document.createElement('div');
  confirmSlot.className = 'vp-vcs-confirm';

  const changesList = document.createElement('ul');
  changesList.className = 'vp-vcs-changes';

  const diffPre = document.createElement('pre');
  diffPre.className = 'vp-vcs-diff';

  root.append(top, commitBar, confirmSlot, changesList, diffPre);
  container.append(root);

  const scaffold: VcsPanelScaffold = {
    root,
    headerEl,
    commitInput,
    confirmSlot,
    changesList,
    diffPre,
    ...cbs,
  };

  refreshBtn.addEventListener('click', () => scaffold.onRefresh());
  commitBtn.addEventListener('click', () => {
    const msg = commitInput.value.trim();
    if (msg) {
      scaffold.onCommit(msg);
      commitInput.value = '';
    }
  });

  vcsScaffolds.set(container, scaffold);
  return scaffold;
}

/**
 * Built-in zero-privilege Git & Subversion (SVN) Source Control plugin.
 * Executes all VCS commands via `vplatform-host` (`vp-vcs`, strictly in `HostCleanEnv`).
 */
export function apply(ctx: Context, config: VcsPluginConfig = {}): void {
  let latestStatus: VcsStatusResponse | undefined;
  let latestDiff: VcsDiffResponse | undefined;
  let latestLog: VcsLogResponse | undefined;
  let pendingConfirm: { params: VcsWriteParams; prompt: string } | undefined;
  let container: HTMLElement | undefined;
  let disposed = false;

  ctx.effect(() => () => {
    disposed = true;
    container = undefined;
    pendingConfirm = undefined;
  });

  const fetchStatus = async (root?: string): Promise<VcsStatusResponse> => {
    const res = await ctx.transport.request<{ root?: string }, VcsStatusResponse>(
      'host/vcs.status',
      root ? { root } : {},
    );
    if (!disposed) {
      latestStatus = res;
      rerender();
    }
    return res;
  };

  const fetchDiff = async (path: string, root?: string): Promise<VcsDiffResponse> => {
    const res = await ctx.transport.request<{ root?: string; path: string }, VcsDiffResponse>(
      'host/vcs.diff',
      root ? { root, path } : { path },
    );
    if (!disposed) {
      latestDiff = res;
      rerender();
    }
    return res;
  };

  const fetchLog = async (opts?: {
    root?: string;
    offset?: number;
    limit?: number;
  }): Promise<VcsLogResponse> => {
    const res = await ctx.transport.request<Record<string, unknown>, VcsLogResponse>(
      'host/vcs.log',
      opts ?? {},
    );
    if (!disposed) {
      latestLog = res;
      rerender();
    }
    return res;
  };

  const executeWrite = async (params: VcsWriteParams): Promise<VcsWriteResponse> => {
    const res = await ctx.transport.request<VcsWriteParams, VcsWriteResponse>(
      'host/vcs.write',
      params,
    );
    if (res.requires_confirmation) {
      pendingConfirm = {
        params,
        prompt: res.prompt ?? `Confirm irreversible VCS operation '${params.op}'?`,
      };
      rerender();
      return res;
    }
    pendingConfirm = undefined;
    latestDiff = undefined;
    await fetchStatus(params.root).catch(() => {});
    return res;
  };

  const rerender = (): void => {
    if (disposed || !container) return;
    const backend = latestStatus?.backend ?? 'none';
    const s = ensureVcsScaffold(container, {
      onRefresh: () => {
        void fetchStatus().catch(() => {});
      },
      onCommit: (msg) => {
        const op = backend === 'svn' ? 'svn_commit' : 'git_commit';
        void executeWrite({ op, message: msg }).catch(() => {});
      },
      onStage: (filePath) => {
        const op = backend === 'svn' ? 'svn_add' : 'git_stage';
        void executeWrite({ op, paths: [filePath] }).catch(() => {});
      },
      onDiff: (filePath) => {
        void fetchDiff(filePath).catch(() => {});
      },
      onDiscard: (filePath) => {
        const op = backend === 'svn' ? 'svn_revert' : 'git_discard';
        void executeWrite({ op, paths: [filePath], confirmed: false }).catch(() => {});
      },
      onConfirmPending: () => {
        if (!pendingConfirm) return;
        const confirmedParams: VcsWriteParams = { ...pendingConfirm.params, confirmed: true };
        void executeWrite(confirmedParams).catch(() => {});
      },
      onCancelPending: () => {
        pendingConfirm = undefined;
        rerender();
      },
    });

    if (!latestStatus || latestStatus.backend === 'none') {
      s.headerEl.textContent = latestStatus?.note ?? 'No Git or SVN repository detected.';
    } else {
      const br = latestStatus.branch ? ` [${latestStatus.branch}]` : '';
      s.headerEl.textContent = `VCS: ${latestStatus.backend.toUpperCase()}${br} (${latestStatus.changes.length} change(s))`;
    }

    s.confirmSlot.innerHTML = '';
    if (pendingConfirm) {
      const box = document.createElement('div');
      box.className = 'vp-vcs-confirm-box';
      const msg = document.createElement('span');
      msg.textContent = pendingConfirm.prompt;
      const okBtn = document.createElement('button');
      okBtn.textContent = 'Confirm';
      okBtn.addEventListener('click', () => s.onConfirmPending());
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => s.onCancelPending());
      box.append(msg, okBtn, cancelBtn);
      s.confirmSlot.append(box);
    }

    s.changesList.innerHTML = '';
    for (const ch of latestStatus?.changes ?? []) {
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = `[${ch.kind}${ch.staged ? ':staged' : ''}] ${ch.path}`;
      const diffBtn = document.createElement('button');
      diffBtn.textContent = 'Diff';
      diffBtn.addEventListener('click', () => s.onDiff(ch.path));
      const stageBtn = document.createElement('button');
      stageBtn.textContent = backend === 'svn' ? 'Add' : 'Stage';
      stageBtn.addEventListener('click', () => s.onStage(ch.path));
      const discardBtn = document.createElement('button');
      discardBtn.textContent = backend === 'svn' ? 'Revert' : 'Discard';
      discardBtn.addEventListener('click', () => s.onDiscard(ch.path));
      li.append(label, diffBtn, stageBtn, discardBtn);
      s.changesList.append(li);
    }

    s.diffPre.textContent = latestDiff?.patch ?? '';
  };

  ctx.command.registerCommand({
    id: 'vcs.status',
    title: 'VCS: Refresh Repository Status',
    category: 'VCS',
    handler: async (root?: unknown) =>
      fetchStatus(typeof root === 'string' ? root : undefined),
  });

  ctx.command.registerCommand({
    id: 'vcs.diff',
    title: 'VCS: Diff File',
    category: 'VCS',
    handler: async (path: unknown, root?: unknown) => {
      if (typeof path !== 'string' || !path.trim()) {
        throw new Error('vcs.diff requires a relative path string');
      }
      return fetchDiff(path, typeof root === 'string' ? root : undefined);
    },
  });

  ctx.command.registerCommand({
    id: 'vcs.log',
    title: 'VCS: Fetch Commit Log',
    category: 'VCS',
    handler: async (opts?: unknown) =>
      fetchLog(
        opts && typeof opts === 'object'
          ? (opts as { root?: string; offset?: number; limit?: number })
          : undefined,
      ),
  });

  ctx.command.registerCommand({
    id: 'vcs.blame',
    title: 'VCS: Line Blame',
    category: 'VCS',
    handler: async (path: unknown, root?: unknown) => {
      if (typeof path !== 'string' || !path.trim()) {
        throw new Error('vcs.blame requires a relative path string');
      }
      return ctx.transport.request('host/vcs.blame', {
        path,
        ...(typeof root === 'string' ? { root } : {}),
      });
    },
  });

  ctx.command.registerCommand({
    id: 'vcs.write',
    title: 'VCS: Execute Validated Write Operation',
    category: 'VCS',
    handler: async (params: unknown) => {
      if (!params || typeof params !== 'object') {
        throw new Error('vcs.write requires a VcsWriteParams object');
      }
      return executeWrite(params as VcsWriteParams);
    },
  });

  ctx.command.registerCommand({
    id: 'vcs.getState',
    title: 'VCS: Get Current Source Control State',
    category: 'VCS',
    handler: () => ({
      latestStatus,
      latestDiff,
      latestLog,
      pendingConfirm,
    }),
  });

  ctx.layout.registerPanelComponent('vcs-panel', (el) => {
    container = el;
    rerender();
    return () => {
      if (container === el) container = undefined;
    };
  });

  if (config.openPanelOnStart ?? false) {
    ctx.layout.openPanel({
      id: 'vp-vcs-panel',
      title: 'Source Control',
      component: 'vcs-panel',
      location: 'left',
    });
  }

  ctx.on('workspace/snapshotChanged', (snap) => {
    void fetchStatus(snap.rootDir).catch(() => {});
  });
  ctx.on('editor/bufferDirty', (ev) => {
    if (!ev.isDirty) {
      void fetchStatus().catch(() => {});
    }
  });
}

const VcsPlugin = { name, inject, apply };
export default VcsPlugin;
