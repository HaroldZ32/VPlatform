import { Context } from 'cordis';
import { openSvnComparison, type SvnComparisonQuery, type SvnComparisonResult } from './svnCompare.js';
import type { ContextMenuItem } from '@vplatform/contracts';
import {
  getCapabilitySummaryLine,
  getVcsActionCapability,
  type VcsActionId,
  type VcsBackend,
  type VcsBlameResponse,
  type VcsChange,
  type VcsCommitDetailResponse,
  type VcsCommitEntry,
  type VcsDiffResponse,
  type VcsInfoResponse,
  type VcsLogResponse,
  type VcsPluginConfig,
  type VcsRefEntry,
  type VcsRemoteEntry,
  type VcsStatusResponse,
  type VcsWriteParams,
  type VcsWriteResponse,
} from './types.js';

export * from './types.js';

export const name = 'vp-plugin-vcs';
export const inject = ['transport', 'layout', 'command'] as const;

type TopTab = 'working-tree' | 'history';
type HistoryDetailTab = 'commit' | 'file-history' | 'blame' | 'compare';
type ActiveDialog =
  | { readonly kind: 'commit' }
  | { readonly kind: 'branch'; readonly startPoint?: string; readonly renameFrom?: string }
  | { readonly kind: 'tag'; readonly target?: string }
  | { readonly kind: 'remote'; readonly editName?: string; readonly editUrl?: string }
  | { readonly kind: 'workspace' }
  | { readonly kind: 'resolve'; readonly path: string };

const HISTORY_PAGE_SIZE = 50;

function copyText(text: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {});
  }
}

function formatEpoch(sec: number): string {
  if (!sec || !Number.isFinite(sec)) return '—';
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function statusLetter(ch: VcsChange): string {
  if (ch.raw_status && ch.raw_status.trim()) return ch.raw_status.trim();
  if (ch.untracked) return '?';
  switch (ch.kind) {
    case 'added':
      return 'A';
    case 'modified':
      return 'M';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    case 'conflict':
      return 'C';
    default:
      return '?';
  }
}

function renderColorizedDiff(container: HTMLElement, patch: string, emptyNote: string): void {
  container.innerHTML = '';
  if (!patch.trim()) {
    const empty = document.createElement('div');
    empty.className = 'vp-vcs-diff-empty';
    empty.textContent = emptyNote;
    container.append(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const line of patch.split('\n')) {
    const div = document.createElement('div');
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('Index:') || line.startsWith('===')) {
      div.className = 'vp-vcs-diff-line vp-vcs-diff-meta';
    } else if (line.startsWith('@@')) {
      div.className = 'vp-vcs-diff-line vp-vcs-diff-hunk';
    } else if (line.startsWith('+')) {
      div.className = 'vp-vcs-diff-line vp-vcs-diff-add';
    } else if (line.startsWith('-')) {
      div.className = 'vp-vcs-diff-line vp-vcs-diff-del';
    } else {
      div.className = 'vp-vcs-diff-line';
    }
    div.textContent = line || ' ';
    frag.append(div);
  }
  container.append(frag);
}

/**
 * Built-in zero-privilege Git & Subversion (SVN) Source Control plugin.
 *
 * UI faithfully follows VEdit's two-tab (`Working tree` + `History`), three-column
 * (`Refs / SVN Info` | `Changes & Staged` | `Diff`), two-row capability-gated action bar,
 * while extending History, Commit Detail, Blame, Cleanup, and Resolve to Subversion.
 */
export function apply(ctx: Context, config: VcsPluginConfig = {}): void {
  let latestStatus: VcsStatusResponse | undefined;
  let latestInfo: VcsInfoResponse | undefined;
  let latestDiff: VcsDiffResponse | undefined;
  let latestLog: VcsLogResponse | undefined;
  let latestFileLog: { path: string; log: VcsLogResponse } | undefined;
  let latestCommitDetail: VcsCommitDetailResponse | undefined;
  let latestBlame: VcsBlameResponse | undefined;
  let latestCompare: VcsDiffResponse | undefined;
  let svnFiles: { query: SvnComparisonQuery; files: string[] } | undefined;
  let comparisonGeneration = 0;
  let pendingConfirm: { params: VcsWriteParams; prompt: string } | undefined;

  let activeTab: TopTab = 'working-tree';
  let historySubTab: HistoryDetailTab = 'commit';
  let activeDialog: ActiveDialog | undefined;
  let selectedChangePath: string | undefined;
  let selectedChangeStaged = false;
  const checkedCommitPaths = new Set<string>();
  let commitDraft = '';
  let commitAuthorDraft = '';
  let commitAmendDraft = false;
  let commitPending = false;
  let loading = false;
  let panelMessage = '';
  let panelError = '';
  let historyOffset = 0;
  let historyQuery = '';
  let historyFilePath = '';
  let selectedHistoryHash: string | undefined;
  const compareSelection: string[] = [];

  let container: HTMLElement | undefined;
  let disposed = false;

  ctx.effect(() => () => {
    disposed = true;
    container = undefined;
    pendingConfirm = undefined;
    activeDialog = undefined;
  });

  const emitStatusSummary = (): void => {
    const backend = latestStatus?.backend ?? 'none';
    const changes = latestStatus?.changes ?? [];
    const changedPaths: Record<string, string> = {};
    let conflictCount = 0;
    for (const ch of changes) {
      changedPaths[ch.path] = statusLetter(ch);
      if (ch.kind === 'conflict') conflictCount += 1;
    }
    ctx[Context.root].emit('vcs/statusChanged', {
      backend,
      workingTree: latestStatus?.working_tree ?? null,
      branch: latestInfo?.branch ?? latestStatus?.branch ?? null,
      revision: latestInfo?.revision ?? null,
      changeCount: changes.length,
      conflictCount,
      changedPaths,
    });
  };

  const fetchStatus = async (root?: string, checkRemote = false): Promise<VcsStatusResponse> => {
    loading = true;
    rerender();
    try {
      const payload: Record<string, unknown> = {};
      if (root) payload.root = root;
      if (checkRemote) payload.check_remote = true;
      const res = await ctx.transport.request<Record<string, unknown>, VcsStatusResponse>(
        'host/vcs.status',
        payload,
      );
      if (!disposed) {
        if (latestStatus?.working_tree !== res.working_tree || latestStatus?.backend !== res.backend) {
          latestDiff = undefined;
        }
        latestStatus = res;
        // Prune checked paths no longer present.
        const alive = new Set(res.changes.map((c) => c.path));
        for (const p of [...checkedCommitPaths]) {
          if (!alive.has(p)) checkedCommitPaths.delete(p);
        }
        if (selectedChangePath && !alive.has(selectedChangePath)) {
          latestDiff = undefined;
          selectedChangePath = res.changes[0]?.path;
          selectedChangeStaged = Boolean(res.changes[0]?.staged);
        } else if (!selectedChangePath && res.changes.length > 0) {
          selectedChangePath = res.changes[0]?.path;
          selectedChangeStaged = Boolean(res.changes[0]?.staged);
        }
        emitStatusSummary();
      }
      return res;
    } finally {
      loading = false;
      rerender();
    }
  };

  const fetchInfo = async (root?: string): Promise<VcsInfoResponse | undefined> => {
    try {
      const res = await ctx.transport.request<{ root?: string }, VcsInfoResponse>(
        'host/vcs.info',
        root ? { root } : {},
      );
      if (!disposed) {
        latestInfo = res;
        emitStatusSummary();
        rerender();
      }
      return res;
    } catch {
      return undefined;
    }
  };

  const editorCanCompare = () => ctx.command.listCommands().some((cmd) => cmd.id === 'editor.compare');
  // The VCS panel also works without VEdit. Match the routing used by fetchDiff and fetchCompare.
  const canCompareSvnInEditor = () => latestStatus?.backend === 'svn' && !!latestStatus.working_tree && editorCanCompare();

  const refreshAll = async (root?: string, checkRemote = false): Promise<void> => {
    panelError = '';
    await fetchStatus(root, checkRemote);
    await fetchInfo(root);
    if (selectedChangePath && latestStatus && latestStatus.backend !== 'none' && !canCompareSvnInEditor()) {
      await fetchDiff(selectedChangePath, root, selectedChangeStaged).catch(() => {});
    }
    if (activeTab === 'history' && latestStatus?.backend !== 'none') {
      await fetchLog({ root, offset: historyOffset, limit: HISTORY_PAGE_SIZE, query: historyQuery || undefined }).catch(() => {});
    }
  };

  const compareSvn = async (query: SvnComparisonQuery): Promise<SvnComparisonResult> => {
    const generation = ++comparisonGeneration;
    const current = () => !disposed && generation === comparisonGeneration;
    const result = await openSvnComparison(ctx, query, current, async () => {
      if (disposed || !query.path || latestStatus?.working_tree !== query.root) {
        throw new Error('The active working copy changed. Reopen this SVN conflict.');
      }
      const resolved = await executeWrite({
        op: 'svn_resolve', root: query.root, paths: [query.path], mode: 'working',
      });
      if (!resolved.outcome?.success) throw new Error(resolved.outcome?.stderr || 'SVN resolve failed.');
    });
    if (current() && query.from && query.to) {
      svnFiles = { query, files: result.files };
      activeTab = 'history';
      historySubTab = 'compare';
      rerender();
    }
    return result;
  };

  const fetchDiff = async (
    filePath: string,
    root?: string,
    staged = false,
  ): Promise<VcsDiffResponse | SvnComparisonResult> => {
    if (editorCanCompare()) {
      const status = !latestStatus || root ? await fetchStatus(root) : latestStatus;
      if (status.backend === 'svn' && status.working_tree) {
        selectedChangePath = filePath;
        selectedChangeStaged = false;
        return compareSvn({ root: status.working_tree, path: filePath });
      }
    }
    const params: Record<string, unknown> = { path: filePath };
    if (root) params.root = root;
    if (staged) params.staged = true;
    const res = await ctx.transport.request<Record<string, unknown>, VcsDiffResponse>(
      'host/vcs.diff',
      params,
    );
    if (!disposed) {
      latestDiff = res;
      selectedChangePath = filePath;
      selectedChangeStaged = staged;
      rerender();
    }
    return res;
  };

  const fetchLog = async (opts?: {
    root?: string;
    offset?: number;
    limit?: number;
    path?: string;
    query?: string;
  }): Promise<VcsLogResponse> => {
    const res = await ctx.transport.request<Record<string, unknown>, VcsLogResponse>(
      'host/vcs.log',
      opts ?? {},
    );
    if (!disposed) {
      if (opts?.path) {
        latestFileLog = { path: opts.path, log: res };
        historyFilePath = opts.path;
        activeTab = 'history';
        historySubTab = 'file-history';
      } else {
        latestLog = res;
        historyOffset = res.offset;
      }
      rerender();
    }
    return res;
  };

  const fetchCommitDetail = async (revision: string, root?: string): Promise<VcsCommitDetailResponse> => {
    const res = await ctx.transport.request<Record<string, unknown>, VcsCommitDetailResponse>(
      'host/vcs.show',
      { revision, ...(root ? { root } : {}) },
    );
    if (!disposed) {
      latestCommitDetail = res;
      selectedHistoryHash = revision;
      historySubTab = 'commit';
      rerender();
    }
    return res;
  };

  const fetchCompare = async (fromRev: string, toRev: string, root?: string, path?: string): Promise<VcsDiffResponse | SvnComparisonResult> => {
    if (editorCanCompare()) {
      const status = !latestStatus || root ? await fetchStatus(root) : latestStatus;
      if (status.backend === 'svn' && status.working_tree) {
        return compareSvn({ root: status.working_tree, from: fromRev, to: toRev, path });
      }
    }
    svnFiles = undefined;
    const res = await ctx.transport.request<Record<string, unknown>, VcsDiffResponse>(
      'host/vcs.compare',
      { from: fromRev, to: toRev, ...(root ? { root } : {}) },
    );
    if (!disposed) {
      latestCompare = res;
      activeTab = 'history';
      historySubTab = 'compare';
      rerender();
    }
    return res;
  };

  const fetchBlame = async (filePath: string, root?: string): Promise<VcsBlameResponse> => {
    const res = await ctx.transport.request<Record<string, unknown>, VcsBlameResponse>(
      'host/vcs.blame',
      { path: filePath, ...(root ? { root } : {}) },
    );
    if (!disposed) {
      latestBlame = res;
      historyFilePath = filePath;
      activeTab = 'history';
      historySubTab = 'blame';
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
    if (res.outcome?.success) {
      latestDiff = undefined;
      panelMessage = res.outcome.stdout.trim().split('\n')[0] || `Completed ${params.op}.`;
      await fetchStatus(params.root).catch(reportError);
      if (container) {
        await fetchInfo(params.root).catch(() => {});
      }
    }
    rerender();
    return res;
  };

  const reportError = (err: unknown): void => {
    panelError = err instanceof Error ? err.message : String(err);
    rerender();
  };

  const runPanelAction = async <T>(action: () => Promise<T>): Promise<T | undefined> => {
    panelError = '';
    panelMessage = 'Working…';
    rerender();
    try {
      const value = await action();
      if (panelMessage === 'Working…') panelMessage = '';
      rerender();
      return value;
    } catch (err) {
      panelMessage = '';
      reportError(err);
      rerender();
      return undefined;
    }
  };

  const writeFromPanel = async (params: VcsWriteParams): Promise<boolean> => {
    const result = await executeWrite(params);
    if (result.requires_confirmation) return false;
    if (!result.outcome?.success) {
      reportError(
        result.outcome?.stderr.trim() || result.outcome?.stdout.trim() || `VCS operation '${params.op}' failed.`,
      );
      return false;
    }
    return true;
  };

  const openFileInEditor = (relPath: string): void => {
    const root = latestStatus?.working_tree;
    const full = root ? `${root.replace(/\/+$/, '')}/${relPath}` : relPath;
    void ctx.command.executeCommand('editor.openFile', full).catch(() => {});
  };

  const selectedChange = (): VcsChange | undefined => {
    if (!selectedChangePath) return undefined;
    return latestStatus?.changes.find(
      (c) => c.path === selectedChangePath && (latestStatus?.backend === 'svn' || c.staged === selectedChangeStaged),
    ) ?? latestStatus?.changes.find((c) => c.path === selectedChangePath);
  };

  const showChangeContextMenu = (
    pos: { readonly x: number; readonly y: number },
    ch: VcsChange,
  ): void => {
    const menu = ctx.get('contextMenu');
    if (!menu) return;
    const backend = latestStatus?.backend ?? 'none';
    const useVEdit = canCompareSvnInEditor();
    const items: ContextMenuItem[] = [
      { label: 'Open File in Editor', action: () => openFileInEditor(ch.path) },
      { label: useVEdit ? (ch.kind === 'conflict' ? 'Open Three-Way Merge' : 'Compare in VEdit') : 'View Diff', action: () => void runPanelAction(() => fetchDiff(ch.path, undefined, ch.staged)) },
      { label: 'File History', action: () => void runPanelAction(() => fetchLog({ path: ch.path, limit: HISTORY_PAGE_SIZE })) },
      { label: 'Blame / Annotate', action: () => void runPanelAction(() => fetchBlame(ch.path)) },
      { separator: true },
    ];

    if (backend === 'svn') {
      items.push(
        {
          label: 'SVN Add',
          disabled: !ch.untracked,
          tooltip: ch.untracked ? 'Schedule unversioned file for addition' : 'Already versioned in Subversion',
          action: () => void runPanelAction(() => writeFromPanel({ op: 'svn_add', paths: [ch.path] })),
        },
        {
          label: 'SVN Revert…',
          danger: true,
          disabled: Boolean(ch.untracked),
          tooltip: ch.untracked ? 'Untracked files cannot be reverted by SVN' : 'Discard local changes permanently',
          action: () => void runPanelAction(() => writeFromPanel({ op: 'svn_revert', paths: [ch.path], confirmed: false })),
        },
        {
          label: 'SVN Remove…',
          danger: true,
          disabled: Boolean(ch.untracked),
          tooltip: ch.untracked ? 'File is not under Subversion control' : 'Schedule file for deletion in SVN',
          action: () => void runPanelAction(() => writeFromPanel({ op: 'svn_remove', paths: [ch.path], confirmed: false })),
        },
        {
          label: 'SVN Update This File',
          action: () => void runPanelAction(() => writeFromPanel({ op: 'svn_update', paths: [ch.path] })),
        },
        {
          label: 'SVN Resolve Conflict',
          disabled: ch.kind !== 'conflict',
          tooltip: ch.kind === 'conflict' ? 'Choose conflict resolution strategy' : 'File is not in conflict',
          submenu:
            ch.kind === 'conflict'
              ? [
                  ...(useVEdit ? [{
                    label: 'Open Three-Way Merge…',
                    action: () => void runPanelAction(() => fetchDiff(ch.path)),
                  }] : []),
                  {
                    label: 'Accept Working Copy (--accept=working)',
                    action: () =>
                      void runPanelAction(() => writeFromPanel({ op: 'svn_resolve', paths: [ch.path], mode: 'working' })),
                  },
                  {
                    label: 'Accept Mine Full (--accept=mine-full)',
                    action: () =>
                      void runPanelAction(() => writeFromPanel({ op: 'svn_resolve', paths: [ch.path], mode: 'mine-full' })),
                  },
                  {
                    label: 'Accept Theirs Full (--accept=theirs-full)',
                    action: () =>
                      void runPanelAction(() => writeFromPanel({ op: 'svn_resolve', paths: [ch.path], mode: 'theirs-full' })),
                  },
                  {
                    label: 'Accept Base (--accept=base)',
                    action: () =>
                      void runPanelAction(() => writeFromPanel({ op: 'svn_resolve', paths: [ch.path], mode: 'base' })),
                  },
                ]
              : undefined,
        },
        {
          label: 'SVN Lock / Unlock',
          submenu: [
            {
              label: 'Acquire Lock (svn lock)',
              action: () => void runPanelAction(() => writeFromPanel({ op: 'svn_lock', paths: [ch.path] })),
            },
            {
              label: 'Release Lock (svn unlock)',
              action: () => void runPanelAction(() => writeFromPanel({ op: 'svn_unlock', paths: [ch.path] })),
            },
          ],
        },
      );
    } else if (backend === 'git') {
      items.push(
        {
          label: ch.staged ? 'Unstage' : 'Stage',
          action: () =>
            void runPanelAction(() =>
              writeFromPanel({ op: ch.staged ? 'git_unstage' : 'git_stage', paths: [ch.path] }),
            ),
        },
        {
          label: 'Discard Changes…',
          danger: true,
          action: () =>
            void runPanelAction(() =>
              writeFromPanel({ op: ch.untracked ? 'git_clean' : 'git_discard', paths: [ch.path], confirmed: false }),
            ),
        },
      );
    }

    items.push(
      { separator: true },
      { label: 'Copy Relative Path', action: () => copyText(ch.path) },
    );
    menu.show(pos, items);
  };

  const showRefContextMenu = (
    pos: { readonly x: number; readonly y: number },
    ref: VcsRefEntry,
  ): void => {
    const menu = ctx.get('contextMenu');
    if (!menu) return;
    const currentBranch = latestInfo?.branch ?? latestStatus?.branch ?? '';
    const items: ContextMenuItem[] = [];

    if (ref.kind === 'branch') {
      items.push(
        {
          label: 'Switch to this branch',
          disabled: ref.current,
          action: () => void runPanelAction(() => writeFromPanel({ op: 'git_branch_switch', name: ref.name })),
        },
        {
          label: 'Merge into the current branch',
          disabled: ref.current,
          action: () => void runPanelAction(() => writeFromPanel({ op: 'git_merge', target: ref.name })),
        },
        {
          label: 'Rebase the current branch onto this',
          disabled: ref.current,
          action: () => void runPanelAction(() => writeFromPanel({ op: 'git_rebase', target: ref.name })),
        },
        {
          label: 'Reset the current branch here',
          submenu: [
            {
              label: 'Soft (keep index & working tree)',
              action: () =>
                void runPanelAction(() =>
                  writeFromPanel({ op: 'git_reset', target: ref.name, mode: 'soft', confirmed: false }),
                ),
            },
            {
              label: 'Mixed (reset index, keep working tree)',
              action: () =>
                void runPanelAction(() =>
                  writeFromPanel({ op: 'git_reset', target: ref.name, mode: 'mixed', confirmed: false }),
                ),
            },
            {
              label: 'Hard (discard all local changes)',
              danger: true,
              action: () =>
                void runPanelAction(() =>
                  writeFromPanel({ op: 'git_reset', target: ref.name, mode: 'hard', confirmed: false }),
                ),
            },
          ],
        },
        { separator: true },
        {
          label: 'Create a branch here…',
          action: () => {
            activeDialog = { kind: 'branch', startPoint: ref.name };
            rerender();
          },
        },
        {
          label: 'Rename…',
          action: () => {
            activeDialog = { kind: 'branch', renameFrom: ref.name };
            rerender();
          },
        },
        {
          label: 'Delete branch…',
          danger: true,
          disabled: ref.current,
          tooltip: ref.current ? 'Cannot delete the currently checked-out branch' : undefined,
          action: () =>
            void runPanelAction(() =>
              writeFromPanel({ op: 'git_branch_delete', name: ref.name, confirmed: false }),
            ),
        },
        {
          label: 'Set as upstream',
          disabled: !currentBranch || ref.current,
          action: () =>
            void runPanelAction(() =>
              writeFromPanel({ op: 'git_set_upstream', name: currentBranch, target: ref.name }),
            ),
        },
      );
    } else if (ref.kind === 'tag') {
      items.push(
        {
          label: 'Check out this tag',
          action: () => void runPanelAction(() => writeFromPanel({ op: 'git_checkout', name: ref.name })),
        },
        {
          label: 'Delete tag…',
          danger: true,
          action: () =>
            void runPanelAction(() =>
              writeFromPanel({ op: 'git_tag_delete', name: ref.name, confirmed: false }),
            ),
        },
      );
    } else {
      items.push(
        {
          label: 'Track this branch',
          disabled: !currentBranch,
          action: () =>
            void runPanelAction(() =>
              writeFromPanel({ op: 'git_set_upstream', name: currentBranch, target: ref.name }),
            ),
        },
        {
          label: 'Check out (detached HEAD)',
          action: () => void runPanelAction(() => writeFromPanel({ op: 'git_checkout', name: ref.name })),
        },
      );
    }

    items.push({ separator: true }, { label: 'Copy Ref Name', action: () => copyText(ref.name) });
    menu.show(pos, items);
  };

  const showRemoteContextMenu = (
    pos: { readonly x: number; readonly y: number },
    remote: VcsRemoteEntry,
  ): void => {
    const menu = ctx.get('contextMenu');
    if (!menu) return;
    menu.show(pos, [
      {
        label: 'Change URL…',
        action: () => {
          activeDialog = { kind: 'remote', editName: remote.name, editUrl: remote.url };
          rerender();
        },
      },
      {
        label: 'Remove remote…',
        danger: true,
        action: () =>
          void runPanelAction(() =>
            writeFromPanel({ op: 'git_remote_remove', name: remote.name, confirmed: false }),
          ),
      },
      { separator: true },
      { label: 'Copy URL', action: () => copyText(remote.url) },
    ]);
  };

  const showHistoryCommitMenu = (
    pos: { readonly x: number; readonly y: number },
    commit: VcsCommitEntry,
    index: number,
    allCommits: ReadonlyArray<VcsCommitEntry>,
  ): void => {
    const menu = ctx.get('contextMenu');
    if (!menu) return;
    const prevCommit = allCommits[index + 1];
    const items: ContextMenuItem[] = [
      {
        label: 'View Commit Details & Patch',
        action: () => void runPanelAction(() => fetchCommitDetail(commit.hash)),
      },
      {
        label: 'Compare with Previous Commit',
        disabled: !prevCommit,
        action: () => {
          if (prevCommit) void runPanelAction(() => fetchCompare(prevCommit.hash, commit.hash));
        },
      },
      {
        label: 'Compare Checked Commits (2)',
        disabled: compareSelection.length < 2,
        action: () => {
          if (compareSelection.length >= 2) {
            void runPanelAction(() => fetchCompare(compareSelection[1]!, compareSelection[0]!));
          }
        },
      },
      { separator: true },
      { label: 'Copy Revision / Hash', action: () => copyText(commit.hash) },
      { label: 'Copy Subject', action: () => copyText(commit.subject) },
    ];
    menu.show(pos, items);
  };

  const buildHeaderText = (): string => {
    const backend = latestStatus?.backend ?? latestInfo?.backend ?? 'none';
    if (backend === 'none') {
      return latestStatus?.note ?? 'Not a Git or Subversion working tree';
    }
    const label = backend === 'svn' ? 'Subversion' : 'Git';
    const branch = latestInfo?.branch ?? latestStatus?.branch;
    const upstream = latestInfo?.upstream;
    const rev = latestInfo?.revision;
    const count = latestStatus?.changes.length ?? 0;
    const parts = [label];
    if (branch) parts.push(branch);
    if (upstream) parts.push(`→ ${upstream}`);
    if (rev) parts.push(`@ ${rev}`);
    return `${parts.join(' ')} · ${count} changed file(s)`;
  };

  const renderDialogDrawer = (backend: VcsBackend): HTMLElement | null => {
    if (!activeDialog) return null;
    const drawer = document.createElement('div');
    drawer.className = 'vp-vcs-dialog-drawer';

    const closeBtn = () => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'vp-btn vp-btn-sm';
      b.textContent = 'Cancel';
      b.addEventListener('click', () => {
        activeDialog = undefined;
        rerender();
      });
      return b;
    };

    if (activeDialog.kind === 'commit') {
      const form = document.createElement('form');
      form.className = 'vp-vcs-drawer-form';
      const title = document.createElement('strong');
      title.textContent =
        backend === 'svn' ? 'Commit Working Copy (SVN)' : 'Commit Changes (Git)';
      const msgArea = document.createElement('textarea');
      msgArea.rows = 3;
      msgArea.className = 'vp-input';
      msgArea.placeholder = 'Enter commit message…';
      msgArea.value = commitDraft;
      msgArea.addEventListener('input', () => {
        commitDraft = msgArea.value;
        submitBtn.disabled = commitPending || !commitDraft.trim();
      });

      form.append(title, msgArea);

      // Selective commit path summary
      const selCount = checkedCommitPaths.size;
      const scopeHint = document.createElement('div');
      scopeHint.className = 'vp-vcs-drawer-hint';
      scopeHint.textContent =
        selCount > 0
          ? `Committing ${selCount} checked file(s) only (uncheck all to commit all changes).`
          : backend === 'svn'
            ? 'Committing all modified/added/removed files in working copy.'
            : 'Committing currently staged changes (or check files to commit specific paths).';
      form.append(scopeHint);

      if (backend === 'git') {
        const gitRow = document.createElement('div');
        gitRow.className = 'vp-vcs-drawer-row';
        const authorIn = document.createElement('input');
        authorIn.className = 'vp-input';
        authorIn.placeholder = 'Optional author (Name <email>)';
        authorIn.value = commitAuthorDraft;
        authorIn.addEventListener('input', () => {
          commitAuthorDraft = authorIn.value;
        });
        const amendLbl = document.createElement('label');
        amendLbl.className = 'vp-vcs-check-lbl';
        const amendChk = document.createElement('input');
        amendChk.type = 'checkbox';
        amendChk.checked = commitAmendDraft;
        amendChk.addEventListener('change', () => {
          commitAmendDraft = amendChk.checked;
        });
        amendLbl.append(amendChk, ' Amend previous commit');
        gitRow.append(authorIn, amendLbl);
        form.append(gitRow);
      }

      const actions = document.createElement('div');
      actions.className = 'vp-vcs-drawer-actions';
      const submitBtn = document.createElement('button');
      submitBtn.type = 'submit';
      submitBtn.className = 'vp-btn vp-btn-sm vp-btn-primary';
      submitBtn.textContent = commitPending ? 'Committing…' : 'Commit';
      submitBtn.disabled = commitPending || !commitDraft.trim();
      actions.append(submitBtn, closeBtn());
      form.append(actions);

      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const msg = commitDraft.trim();
        if (!msg || commitPending) return;
        commitPending = true;
        rerender();
        try {
          const paths = checkedCommitPaths.size > 0 ? Array.from(checkedCommitPaths) : undefined;
          const ok = await runPanelAction(() =>
            writeFromPanel({
              op: backend === 'svn' ? 'svn_commit' : 'git_commit',
              message: msg,
              paths,
              author: backend === 'git' && commitAuthorDraft.trim() ? commitAuthorDraft.trim() : undefined,
              amend: backend === 'git' ? commitAmendDraft : false,
            }),
          );
          if (ok) {
            commitDraft = '';
            commitAmendDraft = false;
            checkedCommitPaths.clear();
            activeDialog = undefined;
          }
        } finally {
          commitPending = false;
          rerender();
        }
      });

      drawer.append(form);
      return drawer;
    }

    if (activeDialog.kind === 'branch') {
      const dlg = activeDialog;
      const form = document.createElement('form');
      form.className = 'vp-vcs-drawer-form';
      const title = document.createElement('strong');
      title.textContent = dlg.renameFrom ? `Rename Branch '${dlg.renameFrom}'` : 'Create Branch';
      const nameIn = document.createElement('input');
      nameIn.className = 'vp-input';
      nameIn.placeholder = dlg.renameFrom ? 'New branch name' : 'Branch name (e.g. feat/rtl-fix)';
      nameIn.value = dlg.renameFrom ?? '';
      const startIn = document.createElement('input');
      startIn.className = 'vp-input';
      startIn.placeholder = 'Optional start point (branch / tag / commit)';
      startIn.value = dlg.startPoint ?? '';
      const switchLbl = document.createElement('label');
      switchLbl.className = 'vp-vcs-check-lbl';
      const switchChk = document.createElement('input');
      switchChk.type = 'checkbox';
      switchChk.checked = true;
      switchLbl.append(switchChk, ' Switch to the new branch');

      form.append(title, nameIn);
      if (!dlg.renameFrom) form.append(startIn, switchLbl);
      const actions = document.createElement('div');
      actions.className = 'vp-vcs-drawer-actions';
      const ok = document.createElement('button');
      ok.type = 'submit';
      ok.className = 'vp-btn vp-btn-sm vp-btn-primary';
      ok.textContent = dlg.renameFrom ? 'Rename' : 'Create';
      actions.append(ok, closeBtn());
      form.append(actions);

      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const val = nameIn.value.trim();
        if (!val) return;
        activeDialog = undefined;
        if (dlg.renameFrom) {
          void runPanelAction(() =>
            writeFromPanel({ op: 'git_branch_rename', name: dlg.renameFrom, target: val }),
          );
        } else {
          void runPanelAction(async () => {
            const created = await writeFromPanel({
              op: 'git_branch_create',
              name: val,
              target: startIn.value.trim() || undefined,
            });
            if (created && switchChk.checked) {
              await writeFromPanel({ op: 'git_branch_switch', name: val });
            }
          });
        }
      });
      drawer.append(form);
      return drawer;
    }

    if (activeDialog.kind === 'tag') {
      const dlg = activeDialog;
      const form = document.createElement('form');
      form.className = 'vp-vcs-drawer-form';
      const title = document.createElement('strong');
      title.textContent = 'Create Tag';
      const nameIn = document.createElement('input');
      nameIn.className = 'vp-input';
      nameIn.placeholder = 'Tag name (e.g. v0.2.0)';
      const targetIn = document.createElement('input');
      targetIn.className = 'vp-input';
      targetIn.placeholder = 'Optional target commit/ref (defaults to HEAD)';
      targetIn.value = dlg.target ?? '';
      const actions = document.createElement('div');
      actions.className = 'vp-vcs-drawer-actions';
      const ok = document.createElement('button');
      ok.type = 'submit';
      ok.className = 'vp-btn vp-btn-sm vp-btn-primary';
      ok.textContent = 'Create Tag';
      actions.append(ok, closeBtn());
      form.append(title, nameIn, targetIn, actions);
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const val = nameIn.value.trim();
        if (!val) return;
        activeDialog = undefined;
        void runPanelAction(() =>
          writeFromPanel({ op: 'git_tag_create', name: val, target: targetIn.value.trim() || undefined }),
        );
      });
      drawer.append(form);
      return drawer;
    }

    if (activeDialog.kind === 'remote') {
      const dlg = activeDialog;
      const form = document.createElement('form');
      form.className = 'vp-vcs-drawer-form';
      const title = document.createElement('strong');
      title.textContent = dlg.editName ? `Change URL for '${dlg.editName}'` : 'Add Remote';
      const nameIn = document.createElement('input');
      nameIn.className = 'vp-input';
      nameIn.placeholder = 'Remote name (e.g. origin)';
      nameIn.value = dlg.editName ?? '';
      nameIn.disabled = Boolean(dlg.editName);
      const urlIn = document.createElement('input');
      urlIn.className = 'vp-input';
      urlIn.placeholder = 'Remote URL';
      urlIn.value = dlg.editUrl ?? '';
      const actions = document.createElement('div');
      actions.className = 'vp-vcs-drawer-actions';
      const ok = document.createElement('button');
      ok.type = 'submit';
      ok.className = 'vp-btn vp-btn-sm vp-btn-primary';
      ok.textContent = dlg.editName ? 'Update URL' : 'Add Remote';
      actions.append(ok, closeBtn());
      form.append(title, nameIn, urlIn, actions);
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const rName = (dlg.editName ?? nameIn.value).trim();
        const rUrl = urlIn.value.trim();
        if (!rName || !rUrl) return;
        activeDialog = undefined;
        void runPanelAction(() =>
          writeFromPanel({
            op: dlg.editName ? 'git_remote_set_url' : 'git_remote_add',
            name: rName,
            target: rUrl,
          }),
        );
      });
      drawer.append(form);
      return drawer;
    }

    if (activeDialog.kind === 'workspace') {
      const wrap = document.createElement('div');
      wrap.className = 'vp-vcs-drawer-form';
      const title = document.createElement('strong');
      const stashes = latestInfo?.stashes ?? [];
      title.textContent = `Git Stashes (${stashes.length})`;
      const saveRow = document.createElement('form');
      saveRow.className = 'vp-vcs-drawer-row';
      const msgIn = document.createElement('input');
      msgIn.className = 'vp-input';
      msgIn.placeholder = 'Optional stash message';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'vp-btn vp-btn-sm vp-btn-primary';
      saveBtn.textContent = 'Save Stash';
      saveRow.append(msgIn, saveBtn, closeBtn());
      saveRow.addEventListener('submit', (ev) => {
        ev.preventDefault();
        void runPanelAction(() =>
          writeFromPanel({ op: 'git_stash_save', message: msgIn.value.trim() || undefined }),
        );
      });
      wrap.append(title, saveRow);
      if (stashes.length > 0) {
        const ul = document.createElement('ul');
        ul.className = 'vp-vcs-stash-list';
        for (const st of stashes) {
          const li = document.createElement('li');
          const lbl = document.createElement('span');
          lbl.textContent = `${st.reference}: ${st.message}`;
          const popBtn = document.createElement('button');
          popBtn.type = 'button';
          popBtn.className = 'vp-btn vp-btn-sm';
          popBtn.textContent = 'Pop';
          popBtn.addEventListener('click', () =>
            void runPanelAction(() => writeFromPanel({ op: 'git_stash_pop', target: st.reference })),
          );
          const applyBtn = document.createElement('button');
          applyBtn.type = 'button';
          applyBtn.className = 'vp-btn vp-btn-sm';
          applyBtn.textContent = 'Apply';
          applyBtn.addEventListener('click', () =>
            void runPanelAction(() => writeFromPanel({ op: 'git_stash_apply', target: st.reference })),
          );
          const dropBtn = document.createElement('button');
          dropBtn.type = 'button';
          dropBtn.className = 'vp-btn vp-btn-sm';
          dropBtn.textContent = 'Drop…';
          dropBtn.addEventListener('click', () =>
            void runPanelAction(() =>
              writeFromPanel({ op: 'git_stash_drop', target: st.reference, confirmed: false }),
            ),
          );
          li.append(lbl, popBtn, applyBtn, dropBtn);
          ul.append(li);
        }
        wrap.append(ul);
      }
      drawer.append(wrap);
      return drawer;
    }

    // SVN Resolve Conflict drawer
    const dlg = activeDialog;
    const wrap = document.createElement('div');
    wrap.className = 'vp-vcs-drawer-form';
    const title = document.createElement('strong');
    title.textContent = `Resolve Subversion Conflict: ${dlg.path}`;
    const btnRow = document.createElement('div');
    btnRow.className = 'vp-vcs-drawer-actions';
    if (canCompareSvnInEditor()) {
      const merge = document.createElement('button');
      merge.type = 'button';
      merge.className = 'vp-btn vp-btn-primary vp-btn-sm';
      merge.textContent = 'Open Three-Way Merge…';
      merge.addEventListener('click', () => {
        activeDialog = undefined;
        void runPanelAction(() => fetchDiff(dlg.path));
      });
      btnRow.append(merge);
    }
    for (const [mode, label] of [
      ['working', 'Accept Working'],
      ['mine-full', 'Accept Mine'],
      ['theirs-full', 'Accept Theirs'],
      ['base', 'Accept Base'],
    ] as const) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'vp-btn vp-btn-sm';
      b.textContent = label;
      b.addEventListener('click', () => {
        activeDialog = undefined;
        void runPanelAction(() => writeFromPanel({ op: 'svn_resolve', paths: [dlg.path], mode }));
      });
      btnRow.append(b);
    }
    btnRow.append(closeBtn());
    wrap.append(title, btnRow);
    drawer.append(wrap);
    return drawer;
  };

  const renderWorkingTreeTab = (parent: HTMLElement): void => {
    const backend = latestStatus?.backend ?? 'none';
    const changes = latestStatus?.changes ?? [];
    const sel = selectedChange();
    const isSvn = backend === 'svn';
    const isGit = backend === 'git';
    const conflictCount = changes.filter((c) => c.kind === 'conflict').length;
    const hasGitOp = Boolean(isGit && latestInfo?.operation);

    // State box
    const stateBox = document.createElement('div');
    stateBox.className = 'vp-vcs-state-box';
    const header = document.createElement('div');
    header.className = 'vp-vcs-state-header';
    header.textContent = buildHeaderText();
    header.title = latestStatus?.working_tree ?? '';
    stateBox.append(header);

    if (loading) {
      const ld = document.createElement('div');
      ld.className = 'vp-vcs-loading';
      ld.textContent = 'Loading…';
      stateBox.append(ld);
    }
    if (panelError) {
      const err = document.createElement('div');
      err.className = 'vp-vcs-error';
      err.setAttribute('role', 'alert');
      err.textContent = panelError;
      stateBox.append(err);
    }
    if (panelMessage) {
      const msg = document.createElement('div');
      msg.className = 'vp-vcs-message';
      msg.textContent = panelMessage;
      stateBox.append(msg);
    }
    parent.append(stateBox);

    // Conflict banner (matches VEdit yellow banner for Git mid-op & SVN conflicts)
    if (hasGitOp || conflictCount > 0) {
      const banner = document.createElement('div');
      banner.className = 'vp-vcs-conflict-banner';
      banner.textContent = hasGitOp
        ? `Git ${latestInfo?.operation} in progress (${conflictCount} conflicted file(s)). Resolve conflicts, Stage them, then click Continue or Abort.`
        : `${conflictCount} conflicted file(s) detected. Select a conflicted file and click Resolve… (or right-click it).`;
      parent.append(banner);
    }

    // Two-row VEdit Action Bar with honest capability gating & tooltips
    const mkActionBtn = (
      id: VcsActionId,
      enabledOverride: boolean,
      onClick: () => void,
      extraTooltip?: string,
    ): HTMLButtonElement => {
      const cap = getVcsActionCapability(backend, id);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = id === 'commit' && cap.supported ? 'vp-btn vp-btn-sm vp-btn-primary' : 'vp-btn vp-btn-sm';
      btn.textContent = cap.label;
      btn.disabled = !cap.supported || !enabledOverride;
      btn.title = !cap.supported ? cap.tooltip : (extraTooltip ?? cap.tooltip);
      btn.addEventListener('click', onClick);
      return btn;
    };

    const actionBar = document.createElement('div');
    actionBar.className = 'vp-vcs-action-bars';

    const row1 = document.createElement('div');
    row1.className = 'vp-vcs-action-row';
    row1.append(
      mkActionBtn('refresh', true, () => void runPanelAction(() => refreshAll())),
      mkActionBtn(
        'stage',
        Boolean(sel && (isGit ? !sel.staged : sel.untracked)),
        () => {
          if (!sel) return;
          void runPanelAction(() =>
            writeFromPanel({ op: isSvn ? 'svn_add' : 'git_stage', paths: [sel.path] }),
          );
        },
        isSvn && sel && !sel.untracked ? 'Selected file is already versioned in Subversion' : undefined,
      ),
      mkActionBtn(
        'unstage',
        Boolean(isGit && sel && sel.staged),
        () => {
          if (!sel) return;
          void runPanelAction(() => writeFromPanel({ op: 'git_unstage', paths: [sel.path] }));
        },
      ),
      mkActionBtn(
        'discard',
        Boolean(sel && (!isSvn || !sel.untracked)),
        () => {
          if (!sel) return;
          const op = isSvn ? 'svn_revert' : sel.untracked ? 'git_clean' : 'git_discard';
          void runPanelAction(() => writeFromPanel({ op, paths: [sel.path], confirmed: false }));
        },
      ),
      mkActionBtn('commit', backend !== 'none', () => {
        activeDialog = activeDialog?.kind === 'commit' ? undefined : { kind: 'commit' };
        rerender();
      }),
      mkActionBtn(
        'remove',
        Boolean(isSvn && sel && !sel.untracked),
        () => {
          if (!sel) return;
          void runPanelAction(() =>
            writeFromPanel({ op: 'svn_remove', paths: [sel.path], confirmed: false }),
          );
        },
      ),
    );
    if (isSvn) {
      row1.append(
        mkActionBtn('cleanup', true, () => void runPanelAction(() => writeFromPanel({ op: 'svn_cleanup' }))),
        mkActionBtn('checkRemote', true, () => void runPanelAction(() => refreshAll(undefined, true))),
        mkActionBtn(
          'resolve',
          Boolean(sel && sel.kind === 'conflict'),
          () => {
            if (!sel) return;
            activeDialog = { kind: 'resolve', path: sel.path };
            rerender();
          },
          sel?.kind === 'conflict' ? undefined : 'Select a conflicted file first',
        ),
      );
    }

    const row2 = document.createElement('div');
    row2.className = 'vp-vcs-action-row';
    row2.append(
      mkActionBtn('fetch', isGit, () => void runPanelAction(() => writeFromPanel({ op: 'git_fetch' }))),
      mkActionBtn('pull', backend !== 'none', () =>
        void runPanelAction(() => writeFromPanel({ op: isSvn ? 'svn_update' : 'git_pull' })),
      ),
      mkActionBtn('push', isGit, () => void runPanelAction(() => writeFromPanel({ op: 'git_push' }))),
      mkActionBtn('branch', isGit, () => {
        activeDialog = activeDialog?.kind === 'branch' ? undefined : { kind: 'branch' };
        rerender();
      }),
      mkActionBtn('tag', isGit, () => {
        activeDialog = activeDialog?.kind === 'tag' ? undefined : { kind: 'tag' };
        rerender();
      }),
      mkActionBtn('remote', isGit, () => {
        activeDialog = activeDialog?.kind === 'remote' ? undefined : { kind: 'remote' };
        rerender();
      }),
      mkActionBtn(
        'workspace',
        isGit,
        () => {
          activeDialog = activeDialog?.kind === 'workspace' ? undefined : { kind: 'workspace' };
          rerender();
        },
        isGit ? `Stashes: ${latestInfo?.stashes.length ?? 0}` : undefined,
      ),
      mkActionBtn('continue', hasGitOp, () =>
        void runPanelAction(() =>
          writeFromPanel({ op: 'git_continue', target: latestInfo?.operation ?? 'merge' }),
        ),
      ),
      mkActionBtn('abort', hasGitOp, () =>
        void runPanelAction(() =>
          writeFromPanel({ op: 'git_abort', target: latestInfo?.operation ?? 'merge', confirmed: false }),
        ),
      ),
    );

    const capLine = document.createElement('div');
    capLine.className = 'vp-vcs-capability-line';
    capLine.textContent = getCapabilitySummaryLine(backend);

    actionBar.append(row1, row2, capLine);
    parent.append(actionBar);

    // Inline Confirmation Gate Banner
    if (pendingConfirm) {
      const confirmBox = document.createElement('div');
      confirmBox.className = 'vp-vcs-confirm-box';
      const msg = document.createElement('span');
      msg.textContent = pendingConfirm.prompt;
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'vp-btn vp-btn-sm vp-btn-danger';
      okBtn.textContent = 'Confirm';
      okBtn.addEventListener('click', () => {
        if (!pendingConfirm) return;
        const confirmedParams: VcsWriteParams = { ...pendingConfirm.params, confirmed: true };
        void runPanelAction(() => writeFromPanel(confirmedParams));
      });
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'vp-btn vp-btn-sm';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        pendingConfirm = undefined;
        rerender();
      });
      confirmBox.append(msg, okBtn, cancelBtn);
      parent.append(confirmBox);
    }

    // Active Inline Dialog Drawer (Commit / Branch / Tag / Remote / Workspace / Resolve)
    const drawer = renderDialogDrawer(backend);
    if (drawer) parent.append(drawer);

    if (backend === 'none') {
      const empty = document.createElement('div');
      empty.className = 'vp-empty-state';
      empty.textContent =
        'Not a Git or Subversion working tree. Open a directory checked out from SVN or Git to inspect changes, diff, history, and commit.';
      parent.append(empty);
      return;
    }

    // VEdit 3-Column Layout: [Refs / SVN Info] | [Changes (+ Staged for Git)] | [Colorized Diff]
    const cols = document.createElement('div');
    cols.className = 'vp-vcs-columns';

    // Col 1: Branches & Tags (Git) OR Working Copy Info (SVN)
    const col1 = document.createElement('div');
    col1.className = 'vp-vcs-col vp-vcs-col-refs';
    const col1Title = document.createElement('div');
    col1Title.className = 'vp-vcs-col-title';
    col1Title.textContent = isSvn ? 'Working Copy (SVN)' : 'Branches & Tags';
    const col1Body = document.createElement('div');
    col1Body.className = 'vp-vcs-col-body';

    if (isSvn) {
      const dl = document.createElement('dl');
      dl.className = 'vp-vcs-svn-info';
      const rows: Array<[string, string]> = [
        ['Branch / Path', latestInfo?.branch ?? '(unknown)'],
        ['Revision', latestInfo?.revision ?? '(run Refresh)'],
        ['Last Rev', latestInfo?.last_changed_rev ?? '—'],
        ['Last Author', latestInfo?.last_author ?? '—'],
        ['URL', latestInfo?.url ?? '—'],
        ['Repo Root', latestInfo?.repo_root ?? '—'],
      ];
      for (const [k, v] of rows) {
        const dt = document.createElement('dt');
        dt.textContent = k;
        const dd = document.createElement('dd');
        dd.textContent = v;
        dd.title = v;
        dl.append(dt, dd);
      }
      col1Body.append(dl);
    } else {
      const refs = latestInfo?.refs ?? [];
      const remotes = latestInfo?.remotes ?? [];
      const renderRefGroup = (groupTitle: string, items: VcsRefEntry[], emptyText: string) => {
        const sec = document.createElement('details');
        sec.open = true;
        sec.className = 'vp-vcs-ref-group';
        const sum = document.createElement('summary');
        sum.textContent = `${groupTitle} (${items.length})`;
        sec.append(sum);
        if (items.length === 0) {
          const p = document.createElement('div');
          p.className = 'vp-vcs-ref-empty';
          p.textContent = emptyText;
          sec.append(p);
        } else {
          const ul = document.createElement('ul');
          ul.className = 'vp-vcs-ref-list';
          for (const ref of items) {
            const li = document.createElement('li');
            li.className = ref.current ? 'vp-vcs-ref-item vp-vcs-ref-current' : 'vp-vcs-ref-item';
            li.textContent = `${ref.current ? '* ' : ''}${ref.name}`;
            li.title = `${ref.name} · ${ref.oid} (double-click to switch, right-click for actions)`;
            li.addEventListener('dblclick', () => {
              if (ref.kind === 'branch' && !ref.current) {
                void runPanelAction(() => writeFromPanel({ op: 'git_branch_switch', name: ref.name }));
              } else if (ref.kind !== 'branch') {
                void runPanelAction(() => writeFromPanel({ op: 'git_checkout', name: ref.name }));
              }
            });
            li.addEventListener('contextmenu', (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              showRefContextMenu({ x: ev.clientX, y: ev.clientY }, ref);
            });
            ul.append(li);
          }
          sec.append(ul);
        }
        col1Body.append(sec);
      };
      renderRefGroup('Branches', refs.filter((r) => r.kind === 'branch'), 'No local branches');
      renderRefGroup('Tags', refs.filter((r) => r.kind === 'tag'), 'No tags');
      renderRefGroup('Remote branches', refs.filter((r) => r.kind === 'remote_branch'), 'No remote branches');

      const remSec = document.createElement('details');
      remSec.open = true;
      remSec.className = 'vp-vcs-ref-group';
      const remSum = document.createElement('summary');
      remSum.textContent = `Remotes (${remotes.length})`;
      remSec.append(remSum);
      if (remotes.length === 0) {
        const p = document.createElement('div');
        p.className = 'vp-vcs-ref-empty';
        p.textContent = 'No remotes configured';
        remSec.append(p);
      } else {
        const ul = document.createElement('ul');
        ul.className = 'vp-vcs-ref-list';
        for (const rem of remotes) {
          const li = document.createElement('li');
          li.className = 'vp-vcs-ref-item';
          li.textContent = `${rem.name}  ${rem.url}`;
          li.title = `${rem.name} → ${rem.url} (right-click to edit/remove)`;
          li.addEventListener('contextmenu', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            showRemoteContextMenu({ x: ev.clientX, y: ev.clientY }, rem);
          });
          ul.append(li);
        }
        remSec.append(ul);
      }
      col1Body.append(remSec);
    }
    col1.append(col1Title, col1Body);

    // Col 2: Changes (+ Staged section hidden on SVN, matching VEdit!)
    const col2 = document.createElement('div');
    col2.className = 'vp-vcs-col vp-vcs-col-changes';

    const renderChangeList = (listTitle: string, list: VcsChange[]) => {
      const hdr = document.createElement('div');
      hdr.className = 'vp-vcs-col-title';
      hdr.textContent = `${listTitle} (${list.length})`;
      col2.append(hdr);

      const ul = document.createElement('ul');
      ul.className = 'vp-vcs-changes';
      if (list.length === 0) {
        const li = document.createElement('li');
        li.className = 'vp-vcs-ref-empty';
        li.textContent = listTitle === 'Staged' ? 'No staged changes' : 'Working tree is clean';
        ul.append(li);
      } else {
        for (const ch of list) {
          const li = document.createElement('li');
          const isSel =
            selectedChangePath === ch.path && (isSvn || selectedChangeStaged === ch.staged);
          li.className = isSel ? 'vp-vcs-change-row vp-vcs-selected' : 'vp-vcs-change-row';
          li.title = `${ch.path} (${ch.kind}) — click for diff, double-click to open, right-click for actions`;

          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.checked = checkedCommitPaths.has(ch.path);
          chk.title = 'Include in selective Commit';
          chk.addEventListener('click', (ev) => ev.stopPropagation());
          chk.addEventListener('change', () => {
            if (chk.checked) checkedCommitPaths.add(ch.path);
            else checkedCommitPaths.delete(ch.path);
            if (activeDialog?.kind === 'commit') rerender();
          });

          const code = document.createElement('span');
          code.className = `vp-vcs-status-pill vp-vcs-kind-${ch.kind}`;
          code.textContent = statusLetter(ch);

          const pathSpan = document.createElement('span');
          pathSpan.className = 'vp-vcs-change-path';
          pathSpan.textContent = ch.path;

          li.append(chk, code, pathSpan);
          li.addEventListener('click', () => {
            selectedChangePath = ch.path;
            selectedChangeStaged = ch.staged;
            void runPanelAction(() => fetchDiff(ch.path, undefined, ch.staged));
          });
          li.addEventListener('dblclick', () => openFileInEditor(ch.path));
          li.addEventListener('contextmenu', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            selectedChangePath = ch.path;
            selectedChangeStaged = ch.staged;
            showChangeContextMenu({ x: ev.clientX, y: ev.clientY }, ch);
          });
          ul.append(li);
        }
      }
      col2.append(ul);
    };

    if (isSvn) {
      // SVN hides Staged list completely (exact VEdit UX).
      renderChangeList('Changes', changes);
    } else {
      renderChangeList('Changes', changes.filter((c) => !c.staged));
      renderChangeList('Staged', changes.filter((c) => c.staged));
    }

    // Col 3: Colorized Unified Diff viewer
    const col3 = document.createElement('div');
    col3.className = 'vp-vcs-col vp-vcs-col-diff';
    const diffHdr = document.createElement('div');
    diffHdr.className = 'vp-vcs-col-title vp-vcs-diff-title';
    const diffLbl = document.createElement('span');
    const useVEdit = canCompareSvnInEditor();
    diffLbl.textContent = useVEdit ? 'VEdit' : latestDiff?.path ? `Diff — ${latestDiff.path}` : 'Diff';
    diffHdr.append(diffLbl);
    if (selectedChangePath) {
      const quickBtns = document.createElement('span');
      quickBtns.className = 'vp-vcs-diff-actions';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'vp-btn vp-btn-sm';
      openBtn.textContent = 'Open';
      openBtn.addEventListener('click', () => {
        if (selectedChangePath) openFileInEditor(selectedChangePath);
      });
      const blameBtn = document.createElement('button');
      blameBtn.type = 'button';
      blameBtn.className = 'vp-btn vp-btn-sm';
      blameBtn.textContent = 'Blame';
      blameBtn.addEventListener('click', () => {
        const targetPath = selectedChangePath;
        if (targetPath) void runPanelAction(() => fetchBlame(targetPath));
      });
      quickBtns.append(openBtn, blameBtn);
      diffHdr.append(quickBtns);
    }
    const diffBody = document.createElement('div');
    diffBody.className = 'vp-vcs-diff';
    if (useVEdit) {
      if (sel) {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'vp-btn vp-btn-sm vp-btn-primary';
        action.textContent = sel.kind === 'conflict' ? 'Open Three-Way Merge' : 'Compare with BASE';
        action.addEventListener('click', () => void runPanelAction(() => fetchDiff(sel.path)));
        const pathLabel = document.createElement('p');
        pathLabel.textContent = sel.path;
        diffBody.append(pathLabel, action);
      } else {
        diffBody.textContent = 'Select a changed file to compare in VEdit.';
      }
    } else {
      renderColorizedDiff(
        diffBody,
        latestDiff?.patch ?? '',
        latestDiff?.note
          ? `${latestDiff.path}: ${latestDiff.note}`
          : selectedChangePath
            ? 'No textual diff (untracked or unchanged).'
            : 'Select a changed file to inspect its unified diff.',
      );
    }
    col3.append(diffHdr, diffBody);

    cols.append(col1, col2, col3);
    parent.append(cols);
  };

  const renderHistoryTab = (parent: HTMLElement): void => {
    const backend = latestStatus?.backend ?? 'none';
    if (backend === 'none') {
      const empty = document.createElement('div');
      empty.className = 'vp-empty-state';
      empty.textContent = 'Open a Git or Subversion working tree to browse commit history and blame.';
      parent.append(empty);
      return;
    }

    // Search row (VEdit VcsHistoryPanel row 1)
    const searchForm = document.createElement('form');
    searchForm.className = 'vp-vcs-history-row';
    const qIn = document.createElement('input');
    qIn.className = 'vp-input';
    qIn.placeholder = 'Search commit messages / authors…';
    qIn.value = historyQuery;
    const searchBtn = document.createElement('button');
    searchBtn.type = 'submit';
    searchBtn.className = 'vp-btn vp-btn-sm vp-btn-primary';
    searchBtn.textContent = 'Search';
    const refBtn = document.createElement('button');
    refBtn.type = 'button';
    refBtn.className = 'vp-btn vp-btn-sm';
    refBtn.textContent = 'Refresh';
    refBtn.addEventListener('click', () => {
      void runPanelAction(() =>
        fetchLog({ offset: historyOffset, limit: HISTORY_PAGE_SIZE, query: historyQuery || undefined }),
      );
    });
    searchForm.append(qIn, searchBtn, refBtn);
    searchForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      historyQuery = qIn.value.trim();
      historyOffset = 0;
      void runPanelAction(() =>
        fetchLog({ offset: 0, limit: HISTORY_PAGE_SIZE, query: historyQuery || undefined }),
      );
    });

    // Paging & File Tools row (VEdit VcsHistoryPanel row 2)
    const toolsRow = document.createElement('div');
    toolsRow.className = 'vp-vcs-history-row';
    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'vp-btn vp-btn-sm';
    prevBtn.textContent = 'Previous';
    prevBtn.disabled = historyOffset <= 0;
    prevBtn.addEventListener('click', () => {
      const nextOff = Math.max(0, historyOffset - HISTORY_PAGE_SIZE);
      void runPanelAction(() =>
        fetchLog({ offset: nextOff, limit: HISTORY_PAGE_SIZE, query: historyQuery || undefined }),
      );
    });
    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'vp-btn vp-btn-sm';
    nextBtn.textContent = 'Next';
    nextBtn.disabled = !latestLog?.has_more;
    nextBtn.addEventListener('click', () => {
      const nextOff = historyOffset + HISTORY_PAGE_SIZE;
      void runPanelAction(() =>
        fetchLog({ offset: nextOff, limit: HISTORY_PAGE_SIZE, query: historyQuery || undefined }),
      );
    });
    const commits = latestLog?.commits ?? [];
    const pageLbl = document.createElement('span');
    pageLbl.className = 'vp-vcs-page-label';
    pageLbl.textContent =
      commits.length > 0
        ? `Commits ${historyOffset + 1}–${historyOffset + commits.length}`
        : '0 commits';

    const pathIn = document.createElement('input');
    pathIn.className = 'vp-input';
    pathIn.placeholder = 'File path (repo-relative)';
    pathIn.value = historyFilePath;
    pathIn.addEventListener('input', () => {
      historyFilePath = pathIn.value;
    });

    const fileHistBtn = document.createElement('button');
    fileHistBtn.type = 'button';
    fileHistBtn.className = 'vp-btn vp-btn-sm';
    fileHistBtn.textContent = 'File history';
    fileHistBtn.addEventListener('click', () => {
      const p = pathIn.value.trim();
      if (!p) return;
      void runPanelAction(() => fetchLog({ path: p, limit: HISTORY_PAGE_SIZE }));
    });

    const blameBtn = document.createElement('button');
    blameBtn.type = 'button';
    blameBtn.className = 'vp-btn vp-btn-sm';
    blameBtn.textContent = 'Blame';
    blameBtn.addEventListener('click', () => {
      const p = pathIn.value.trim();
      if (!p) return;
      void runPanelAction(() => fetchBlame(p));
    });

    const compareBtn = document.createElement('button');
    compareBtn.type = 'button';
    compareBtn.className = 'vp-btn vp-btn-sm';
    compareBtn.textContent = `Compare selected (${compareSelection.length}/2)`;
    compareBtn.disabled = compareSelection.length < 2;
    compareBtn.addEventListener('click', () => {
      if (compareSelection.length >= 2) {
        void runPanelAction(() => fetchCompare(compareSelection[1]!, compareSelection[0]!));
      }
    });

    toolsRow.append(prevBtn, nextBtn, pageLbl, pathIn, fileHistBtn, blameBtn, compareBtn);
    parent.append(searchForm, toolsRow);

    if (panelError) {
      const err = document.createElement('div');
      err.className = 'vp-vcs-error';
      err.textContent = panelError;
      parent.append(err);
    }

    // 2-Column History Split: Left 4-column table | Right 4-tab detail view
    const split = document.createElement('div');
    split.className = 'vp-vcs-history-split';

    const tableWrap = document.createElement('div');
    tableWrap.className = 'vp-vcs-history-table-wrap';
    const table = document.createElement('table');
    table.className = 'vp-vcs-history-table';
    const thead = document.createElement('thead');
    thead.innerHTML = '<tr><th></th><th>Rev</th><th>Date</th><th>Author</th><th>Subject</th></tr>';
    const tbody = document.createElement('tbody');

    for (const [idx, c] of commits.entries()) {
      const tr = document.createElement('tr');
      if (c.hash === selectedHistoryHash) tr.className = 'vp-vcs-selected';

      const tdChk = document.createElement('td');
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = compareSelection.includes(c.hash);
      chk.title = 'Select up to 2 commits to compare';
      chk.addEventListener('click', (ev) => ev.stopPropagation());
      chk.addEventListener('change', () => {
        const pos = compareSelection.indexOf(c.hash);
        if (chk.checked) {
          if (pos === -1) {
            if (compareSelection.length >= 2) compareSelection.shift();
            compareSelection.push(c.hash);
          }
        } else if (pos >= 0) {
          compareSelection.splice(pos, 1);
        }
        rerender();
      });
      tdChk.append(chk);

      const tdRev = document.createElement('td');
      tdRev.className = 'vp-vcs-mono';
      tdRev.textContent = c.short_hash;
      const tdDate = document.createElement('td');
      tdDate.className = 'vp-vcs-mono';
      tdDate.textContent = formatEpoch(c.time);
      const tdAuthor = document.createElement('td');
      tdAuthor.textContent = c.author || '—';
      const tdSubj = document.createElement('td');
      tdSubj.textContent = c.subject || '(no message)';
      tdSubj.title = c.subject;

      tr.append(tdChk, tdRev, tdDate, tdAuthor, tdSubj);
      tr.addEventListener('click', () => {
        selectedHistoryHash = c.hash;
        void runPanelAction(() => fetchCommitDetail(c.hash));
      });
      tr.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        showHistoryCommitMenu({ x: ev.clientX, y: ev.clientY }, c, idx, commits);
      });
      tbody.append(tr);
    }
    table.append(thead, tbody);
    tableWrap.append(table);

    // Right: 4-tab detail pane (Commit | File history | Blame | Compare)
    const detailPane = document.createElement('div');
    detailPane.className = 'vp-vcs-history-detail';

    const subTabs = document.createElement('div');
    subTabs.className = 'vp-vcs-subtabs';
    for (const [id, lbl] of [
      ['commit', 'Commit'],
      ['file-history', 'File history'],
      ['blame', 'Blame'],
      ['compare', 'Compare'],
    ] as const) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = historySubTab === id ? 'vp-vcs-tab-btn vp-vcs-tab-active' : 'vp-vcs-tab-btn';
      b.textContent = lbl;
      b.addEventListener('click', () => {
        historySubTab = id;
        rerender();
      });
      subTabs.append(b);
    }

    const detailBody = document.createElement('div');
    detailBody.className = 'vp-vcs-diff';

    if (historySubTab === 'commit') {
      if (!latestCommitDetail) {
        detailBody.textContent = 'Select a commit from the table to inspect its details and patch.';
      } else {
        const meta = document.createElement('pre');
        meta.className = 'vp-vcs-commit-meta';
        const lines = [
          `Revision: ${latestCommitDetail.revision}`,
          `Author:   ${latestCommitDetail.author}${latestCommitDetail.email ? ` <${latestCommitDetail.email}>` : ''}`,
          `Date:     ${formatEpoch(latestCommitDetail.time)}`,
          '',
          latestCommitDetail.message,
        ];
        if (latestCommitDetail.changed_paths.length > 0) {
          lines.push('', 'Changed paths:', ...latestCommitDetail.changed_paths.map((p) => `  ${p}`));
        }
        meta.textContent = lines.join('\n');
        const patchEl = document.createElement('div');
        if (canCompareSvnInEditor()) {
          const rev = Number(latestCommitDetail.revision.replace(/^r/, ''));
          const compare = document.createElement('button');
          compare.type = 'button';
          compare.className = 'vp-btn vp-btn-sm';
          compare.textContent = 'Compare this revision in VEdit';
          compare.disabled = !(rev > 0);
          compare.addEventListener('click', () =>
            void runPanelAction(() => fetchCompare(String(rev - 1), String(rev))));
          patchEl.append(compare);
        } else {
          renderColorizedDiff(patchEl, latestCommitDetail.patch, latestCommitDetail.note ?? '(no patch)');
        }
        detailBody.append(meta, patchEl);
      }
    } else if (historySubTab === 'file-history') {
      if (!latestFileLog) {
        detailBody.textContent = 'Enter a repo-relative file path above and click "File history" (or right-click a file).';
      } else {
        const pre = document.createElement('pre');
        pre.className = 'vp-vcs-commit-meta';
        pre.textContent = [
          `History of ${latestFileLog.path} (${latestFileLog.log.commits.length} commit(s))`,
          '',
          ...latestFileLog.log.commits.map(
            (c) => `${c.short_hash.padEnd(10)} ${formatEpoch(c.time)}  ${c.author.padEnd(14)} ${c.subject}`,
          ),
        ].join('\n');
        detailBody.append(pre);
      }
    } else if (historySubTab === 'blame') {
      if (!latestBlame) {
        detailBody.textContent = 'Enter a repo-relative file path above and click "Blame" (or right-click a file).';
      } else if (latestBlame.note && latestBlame.lines.length === 0) {
        detailBody.textContent = `Blame of ${latestBlame.path}: ${latestBlame.note}`;
      } else {
        const pre = document.createElement('pre');
        pre.className = 'vp-vcs-commit-meta';
        pre.textContent = [
          `Blame of ${latestBlame.path} (${latestBlame.lines.length} lines${latestBlame.truncated ? ', truncated' : ''})`,
          '',
          ...latestBlame.lines.map(
            (l) =>
              `${String(l.line).padStart(5)} ${l.short_hash.padEnd(8)} ${l.author.slice(0, 14).padEnd(14)} | ${l.text}`,
          ),
        ].join('\n');
        detailBody.append(pre);
      }
    } else {
      if (svnFiles && canCompareSvnInEditor()) {
        const { files, query } = svnFiles;
        const header = document.createElement('p');
        header.textContent = `${query.from} → ${query.to} · ${files.length} changed file(s)`;
        detailBody.append(header);
        for (const path of files) {
          const row = document.createElement('div');
          const compare = document.createElement('button');
          compare.type = 'button';
          compare.className = 'vp-btn vp-btn-sm';
          compare.textContent = path;
          compare.title = 'Compare in VEdit';
          compare.addEventListener('click', () => void runPanelAction(() => compareSvn({ ...query, path })));
          row.append(compare);
          detailBody.append(row);
        }
      } else if (!latestCompare) {
        detailBody.textContent = 'Check 2 commits in the table and click "Compare selected".';
      } else {
        renderColorizedDiff(
          detailBody,
          latestCompare.patch,
          latestCompare.note ?? `No differences between ${latestCompare.path}.`,
        );
      }
    }

    detailPane.append(subTabs, detailBody);
    split.append(tableWrap, detailPane);
    parent.append(split);
  };

  const rerender = (): void => {
    if (disposed || !container) return;
    container.innerHTML = '';

    const root = document.createElement('div');
    root.className = 'vp-vcs-panel';

    // Top-level VEdit Tab Bar: "Working tree" | "History"
    const tabBar = document.createElement('div');
    tabBar.className = 'vp-vcs-tabs';

    const wtTab = document.createElement('button');
    wtTab.type = 'button';
    wtTab.className = activeTab === 'working-tree' ? 'vp-vcs-tab-btn vp-vcs-tab-active' : 'vp-vcs-tab-btn';
    wtTab.textContent = 'Working tree';
    wtTab.addEventListener('click', () => {
      activeTab = 'working-tree';
      rerender();
    });

    const histTab = document.createElement('button');
    histTab.type = 'button';
    histTab.className = activeTab === 'history' ? 'vp-vcs-tab-btn vp-vcs-tab-active' : 'vp-vcs-tab-btn';
    histTab.textContent = 'History';
    histTab.addEventListener('click', () => {
      activeTab = 'history';
      rerender();
      if (!latestLog && latestStatus?.backend !== 'none') {
        void runPanelAction(() => fetchLog({ offset: 0, limit: HISTORY_PAGE_SIZE }));
      }
    });

    tabBar.append(wtTab, histTab);
    root.append(tabBar);

    const body = document.createElement('div');
    body.className = 'vp-vcs-tab-body';
    if (activeTab === 'working-tree') {
      renderWorkingTreeTab(body);
    } else {
      renderHistoryTab(body);
    }
    root.append(body);
    container.append(root);
  };

  // ---------------- Commands ----------------
  ctx.command.registerCommand({
    id: 'vcs.status',
    title: 'VCS: Refresh Repository Status',
    category: 'VCS',
    handler: async (root?: unknown) => fetchStatus(typeof root === 'string' ? root : undefined),
  });

  ctx.command.registerCommand({
    id: 'vcs.info',
    title: 'VCS: Fetch Repository Info & Refs',
    category: 'VCS',
    handler: async (root?: unknown) => fetchInfo(typeof root === 'string' ? root : undefined),
  });

  ctx.command.registerCommand({
    id: 'vcs.diff',
    title: 'VCS: Diff File',
    category: 'VCS',
    handler: async (path: unknown, root?: unknown) => {
      if (typeof path !== 'string' || !path.trim()) {
        throw new Error('vcs.diff requires a relative path string');
      }
      activeTab = 'working-tree';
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
          ? (opts as { root?: string; offset?: number; limit?: number; path?: string; query?: string })
          : undefined,
      ),
  });

  ctx.command.registerCommand({
    id: 'vcs.fileHistory',
    title: 'VCS: Show File History',
    category: 'VCS',
    handler: async (path: unknown, root?: unknown) => {
      if (typeof path !== 'string' || !path.trim()) {
        throw new Error('vcs.fileHistory requires a relative path string');
      }
      return fetchLog({
        path,
        root: typeof root === 'string' ? root : undefined,
        limit: HISTORY_PAGE_SIZE,
      });
    },
  });

  ctx.command.registerCommand({
    id: 'vcs.show',
    title: 'VCS: Show Commit Details',
    category: 'VCS',
    handler: async (revision: unknown, root?: unknown) => {
      if (typeof revision !== 'string' || !revision.trim()) {
        throw new Error('vcs.show requires a revision string');
      }
      return fetchCommitDetail(revision, typeof root === 'string' ? root : undefined);
    },
  });

  ctx.command.registerCommand({
    id: 'vcs.compare',
    title: 'VCS: Compare Two Revisions',
    category: 'VCS',
    handler: async (fromRev: unknown, toRev: unknown, root?: unknown, path?: unknown) => {
      if (typeof fromRev !== 'string' || typeof toRev !== 'string') {
        throw new Error('vcs.compare requires (fromRev, toRev)');
      }
      return fetchCompare(fromRev, toRev, typeof root === 'string' ? root : undefined, typeof path === 'string' ? path : undefined);
    },
  });

  ctx.command.registerCommand({
    id: 'vcs.blame',
    title: 'VCS: Line Blame',
    category: 'VCS',
    handler: async (path: unknown, root?: unknown) => {
      if (typeof path !== 'string' || !path.trim()) {
        throw new Error('vcs.blame requires a relative path string');
      }
      return fetchBlame(path, typeof root === 'string' ? root : undefined);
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
      latestInfo,
      latestDiff,
      latestLog,
      latestCommitDetail,
      latestBlame,
      pendingConfirm,
    }),
  });

  ctx.layout.registerPanelComponent('vcs-panel', (el) => {
    container = el;
    rerender();
    if (latestStatus && latestStatus.backend !== 'none' && !latestInfo) {
      void fetchInfo();
    }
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
    latestInfo = undefined;
    latestLog = undefined;
    latestFileLog = undefined;
    latestCommitDetail = undefined;
    latestBlame = undefined;
    latestCompare = undefined;
    svnFiles = undefined;
    comparisonGeneration++;
    selectedChangePath = undefined;
    checkedCommitPaths.clear();
    compareSelection.length = 0;
    void fetchStatus(snap.rootDir)
      .then(() => {
        if (container) void fetchInfo(snap.rootDir);
      })
      .catch(() => {});
  });
  ctx.on('editor/bufferDirty', (ev) => {
    if (!ev.isDirty) {
      void fetchStatus().catch(() => {});
    }
  });
}

const VcsPlugin = { name, inject, apply };
export default VcsPlugin;
