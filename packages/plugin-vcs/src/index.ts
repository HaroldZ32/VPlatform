import { FileSelection, fileQuery, revisionMenu, type HistoryFile } from './svnHistory.js';
import { action, ask, browseRepository, fileActions, showPatch } from './svnActions.js';
import { Context } from 'cordis';
import { openSvnComparison, type SvnComparisonQuery, type SvnComparisonResult } from './svnCompare.js';
import type { ContextMenuItem, TargetSnapshot } from '@vplatform/contracts';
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

// SVN keeps selection local until commit. Git continues to use the actual index.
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
  let projectHistory = false;
  let selectedRoot: string | undefined;
  let copies: string[] = [];
  let remoteRefresh = false;
  let lastMessage = '';
  const closedCopies = new Set<string>();
  let fileRevision: { path: string; base: string; changed: string } | undefined;
  let revisionGeneration = 0;
  let inspected: { path: string; text: string } | undefined;
  let inspectVersion = 0;
  const inspectFile = async (path: string, target: HTMLElement) => {
    const root = latestStatus?.working_tree;
    const version = ++inspectVersion;
    const info = await readLocal(root + '/' + path).catch(() => undefined);
    if (disposed || version !== inspectVersion || selectedChangePath !== path || root !== latestStatus?.working_tree) return;
    const text = path.split('/').pop() + (info?.revision
      ? ' · BASE ' + info.revision + ' · Last changed ' + (info.last_changed_rev ?? '—') : ' · No local BASE');
    inspected = { path, text };
    const live = container?.querySelector?.<HTMLElement>('[data-inspected-file]');
    (live ?? target).textContent = text;
  };
  let updateRevision = '';
  let fileRoot = '';
  const fileSelection = new FileSelection();
  const scopePath = () => {
    const prefix = latestStatus?.working_tree?.replace(/\/+$/, '') + '/';
    return snapshot?.rootDir.startsWith(prefix) ? snapshot.rootDir.slice(prefix.length) : '';
  };
  let selectedHistoryHash: string | undefined;
  const compareSelection: string[] = [];

  let container: HTMLElement | undefined;
  let disposed = false;
  let statusVersion = 0;
  let infoVersion = 0;
  let fileVersion = 0;
  let logVersion = 0;
  let detailVersion = 0;
  const reverting = new Set<string>();
  let projectOnly = false;
  let snapshot = ctx.get?.('workspace')?.getActiveSnapshot();
  let projectFiles = new Set<string>();
  const projectDirs = new Set<string>();
  const syncProject = (snap?: TargetSnapshot) => {
    snapshot = snap;
    projectFiles = new Set(snap ? [
      ...snap.sourceFiles, ...snap.filelists, ...snap.librarySourceFiles ?? [],
      ...snap.libdbPaths ?? [], ...snap.constraintPaths ?? [], ...snap.policyPaths ?? [], ...snap.waiverPaths ?? [],
    ].map(p => p.startsWith('/') ? p : snap.rootDir + '/' + p) : []);
    projectDirs.clear();
    if (snap) projectDirs.add(snap.rootDir);
    for (const file of projectFiles) {
      for (let i = file.lastIndexOf('/'); i > 0; i = file.lastIndexOf('/', i - 1)) {
        const dir = file.slice(0, i);
        if (projectDirs.has(dir)) break;
        projectDirs.add(dir);
      }
    }
  };
  syncProject(snapshot);
  const visibleChanges = () => {
    const scope = scopePath();
    const all = latestStatus?.changes ?? [];
    const changes = scope && latestStatus?.backend === 'svn' ? all.filter(ch =>
      ch.path.startsWith(scope + '/') || (ch.is_directory && ch.path === scope)) : all;
    if (!projectOnly || !snapshot || latestStatus?.backend !== 'svn') return changes;
    const root = latestStatus.working_tree?.replace(/\/+$/, '') ?? '';
    return changes.filter(ch => {
      const path = ch.path === '.' ? root : root + '/' + ch.path;
      return (ch.is_directory ? projectDirs : projectFiles).has(path);
    });
  };
  const canSelect = (ch: VcsChange) => ch.kind !== 'conflict' && ch.raw_status !== '*' && ch.raw_status !== '!';
  const tr = (key: string, fallback: string) => ctx.get('i18n')?.t('vcs.' + key, fallback) ?? fallback;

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
      revision: latestInfo?.revision_range ?? latestInfo?.project_revision ?? latestInfo?.revision ?? null,
      fileRevision,
      changeCount: changes.length,
      conflictCount,
      changedPaths,
    });
  };

  const fetchStatus = async (root = selectedRoot, checkRemote = false): Promise<VcsStatusResponse> => {
    const version = ++statusVersion;
    loading = true;
    try {
      const payload: Record<string, unknown> = {};
      if (root) payload.root = root;
      if (checkRemote) payload.check_remote = true;
      const res = await ctx.transport.request<Record<string, unknown>, VcsStatusResponse>(
        'host/vcs.status',
        payload,
      );
      if (!disposed && version === statusVersion) {
        if (latestStatus?.working_tree !== res.working_tree || latestStatus?.backend !== res.backend) {
          latestDiff = latestInfo = latestLog = latestCommitDetail = latestFileLog = undefined;
          latestBlame = latestCompare = svnFiles = undefined;
          projectHistory = false;
          compareSelection.length = 0;
          updateRevision = '';
          infoVersion++;
          logVersion++;
          detailVersion++;
          fileVersion++;
          comparisonGeneration++;
          checkedCommitPaths.clear();
          pendingConfirm = undefined;
          activeDialog = undefined;
          commitDraft = '';
        }
        latestStatus = res;
        if (res.backend !== 'svn') { fileRevision = undefined; revisionGeneration++; }
        inspected = undefined;
        inspectVersion++;
        // Prune checked paths no longer present.
        const alive = new Set(visibleChanges().map(c => c.path));
        for (const p of [...checkedCommitPaths]) {
          if (!alive.has(p)) checkedCommitPaths.delete(p);
        }
        if (!selectedChangePath || !alive.has(selectedChangePath)) {
          latestDiff = undefined;
          const first = visibleChanges()[0];
          selectedChangePath = first?.path;
          selectedChangeStaged = Boolean(first?.staged);
        }
        emitStatusSummary();
      }
      return res;
    } finally {
      if (version === statusVersion) { loading = false; rerender(); }
    }
  };

  const readLocal = (path: string) =>
    ctx.transport.request<Record<string, unknown>, VcsInfoResponse>('host/vcs.info', { root: path, local_file: path });

  const refreshFileRevision = async (path = ctx.get?.('editor')?.getActiveDocument?.()?.path) => {
    const generation = ++revisionGeneration;
    if (fileRevision?.path !== path) {
      fileRevision = undefined;
      emitStatusSummary();
    }
    if (!path || (latestStatus?.backend !== 'svn' && !copies.some(p => path.startsWith(p + '/')))) return;
    const info = await readLocal(path).catch(() => undefined);
    if (disposed || generation !== revisionGeneration) return;
    fileRevision = info?.revision ? { path, base: info.revision, changed: info.last_changed_rev ?? '—' } : undefined;
    emitStatusSummary();
    if (container && activeTab === 'history' && historySubTab === 'file-history') rerender();
  };

  const fetchInfo = async (root = selectedRoot ?? snapshot?.rootDir, updated = false): Promise<VcsInfoResponse | undefined> => {
    const version = ++infoVersion;
    try {
      const res = await ctx.transport.request<Record<string, unknown>, VcsInfoResponse>(
        'host/vcs.info',
        { ...(root ? { root } : {}), ...(latestStatus?.backend === 'svn' ? { local_versions: true } : {}) },
      );
      if (!disposed && version === infoVersion) {
        latestInfo = res;
        if (res.backend === 'svn') {
          const key = 'vp.svn.lastUpdate:' + JSON.stringify([root ?? res.working_tree, res.url]);
          if (updated) updateRevision = res.project_revision ?? res.revision ?? '';
          try {
            if (updated) localStorage.setItem(key, updateRevision);
            else updateRevision = localStorage.getItem(key) ?? '';
          } catch { /* Session-only in restricted renderers. */ }
          void refreshFileRevision();
        }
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
  const canCompareSvnInEditor = () => editorCanCompare() && (
    (latestStatus?.backend === 'svn' && !!latestStatus.working_tree) ||
    (activeTab === 'history' && historySubTab === 'file-history' && latestFileLog?.log.backend === 'svn'));

  const refreshAll = async (root?: string, checkRemote = false): Promise<void> => {
    panelError = '';
    await fetchStatus(root, checkRemote);
    await fetchInfo(root);
    if (selectedChangePath && latestStatus && latestStatus.backend !== 'none'
        && !selectedChange()?.is_directory && !canCompareSvnInEditor()) {
      await fetchDiff(selectedChangePath, root, selectedChangeStaged).catch(() => {});
    }
    if (activeTab === 'history' && historySubTab === 'file-history') {
      latestFileLog = undefined;
      followEditor();
    } else if (activeTab === 'history' && latestStatus?.backend !== 'none') {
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
    if (current() && query.from && query.to && !query.path) {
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
    active_file?: string;
  }): Promise<VcsLogResponse> => {
    const version = opts?.path ? ++fileVersion : ++logVersion;
    if (opts?.path) {
      if (!opts.offset) fileSelection.reset();
      historyFilePath = opts.path;
      activeTab = 'history';
      historySubTab = 'file-history';
      latestFileLog = undefined;
      rerender();
    }
    const res: VcsLogResponse = await ctx.transport.request<Record<string, unknown>, VcsLogResponse>(
      'host/vcs.log',
      { ...(projectHistory && !opts?.path && scopePath() ? { path: scopePath() } : {}), ...opts,
        ...(opts?.root || selectedRoot ? { root: opts?.root ?? selectedRoot } : {}) },
    ).catch((error: unknown) => {
      if (!opts?.path || version === fileVersion) throw error;
      return { backend: 'svn' as const, commits: [], offset: 0, has_more: false, note: null };
    });
    if (!disposed && version === (opts?.path ? fileVersion : logVersion)) {
      if (opts?.path) {
        fileRoot = res.working_tree ?? opts.root ?? latestStatus?.working_tree ?? '';
        historyFilePath = res.path ?? opts.path;
        latestFileLog = { path: historyFilePath, log: res };
      } else {
        latestLog = res;
        historyOffset = res.offset;
      }
      rerender();
    }
    return res;
  };

  const fetchCommitDetail = async (revision: string, root?: string): Promise<VcsCommitDetailResponse> => {
    const version = ++detailVersion;
    historySubTab = 'commit';
    latestCommitDetail = undefined;
    selectedHistoryHash = revision;
    rerender();
    const res = await ctx.transport.request<Record<string, unknown>, VcsCommitDetailResponse>(
      'host/vcs.show',
      { revision, ...(root || selectedRoot ? { root: root ?? selectedRoot } : {}), ...(canCompareSvnInEditor() ? { include_patch: false } : {}) },
    );
    if (!disposed && version === detailVersion) {
      latestCommitDetail = res;
      if (container) {
        const detail = container.querySelector?.<HTMLElement>('[data-scroll="commit"]');
        if (detail) detail.scrollTop = 0;
      }
      selectedHistoryHash = revision;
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
      { from: fromRev, to: toRev, ...(root || selectedRoot ? { root: root ?? selectedRoot } : {}) },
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
      { path: filePath, ...(root || selectedRoot ? { root: root ?? selectedRoot } : {}) },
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
    if (selectedRoot && !params.root) params = { ...params, root: selectedRoot };
    const write = () => ctx.transport.request<VcsWriteParams, VcsWriteResponse>('host/vcs.write', params);
    const editor = ctx.get?.('editor');
    const root = latestStatus?.working_tree ?? params.root;
    const revert = params.op === 'svn_revert' && params.confirmed && root && (!params.root || params.root === root);
    const updatesFiles = root && (revert || ['svn_update','svn_merge','svn_switch','svn_move','svn_remove'].includes(params.op)
      || (params.op === 'svn_resolve' && params.mode !== 'working'));
    const paths = updatesFiles ? params.paths?.map(p => root + '/' + p)
      ?? editor?.getOpenDocuments?.().map(doc => doc.path).filter(path => path.startsWith(root + '/')) ?? [] : [];
    if (['svn_move','svn_remove'].includes(params.op) && paths.some(p => editor?.getDocumentState?.(p))) {
      throw new Error('Close the file before renaming or removing it.');
    }
    const before = latestStatus?.working_tree;
    if (params.op === 'svn_resolve' && params.mode && params.mode !== 'working' &&
        !window.confirm('Replace local contents using ' + params.mode + '?\n' + paths.join('\n'))) {
      throw new Error('Resolution cancelled.');
    }
    const res = updatesFiles && editor?.withExternalWrites
      ? await editor.withExternalWrites(paths, async () => {
          for (const path of paths) reverting.add(path);
          const value = await write();
          return { value, modifiedPaths: value.outcome?.success ? paths : [] };
        }).finally(() => { for (const path of paths) reverting.delete(path); })
      : await write();
    if (disposed || before !== latestStatus?.working_tree) return res;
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
      if (revert && latestStatus) {
        const restored = new Set(params.paths);
        const simple = !loading && params.paths?.length === 1 && latestStatus.changes.some(c =>
          restored.has(c.path) && c.kind === 'modified' && !c.out_of_date);
        latestStatus = { ...latestStatus, changes: latestStatus.changes.filter(c => !restored.has(c.path)) };
        for (const p of restored) checkedCommitPaths.delete(p);
        if (selectedChangePath && restored.has(selectedChangePath)) selectedChangePath = visibleChanges()[0]?.path;
        emitStatusSummary();
        // Reverting a single modified file restores BASE. Adds and conflicts can leave other files.
        if (!simple) void fetchStatus(params.root).catch(reportError);
      } else {
        await fetchStatus(params.root).catch(reportError);
        if (params.op !== 'svn_add' && (container || latestStatus?.backend === 'svn')) {
          const updated = params.op === 'svn_update' && !params.paths?.length;
          const refresh = fetchInfo(selectedRoot ?? snapshot?.rootDir ?? params.root, updated);
          if (updated) await refresh;
        }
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
    panelMessage = '';
    try {
      return await action();
    } catch (err) {
      reportError(err);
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

  const exportPatch = (files: VcsChange[]) => void runPanelAction(async () => {
    const paths = files.filter(ch => !ch.untracked && ch.raw_status !== '*').map(ch => ch.path);
    if (!paths.length) throw new Error('Add unversioned files to SVN before exporting a patch.');
    const diff = await ctx.transport.request<Record<string, unknown>, VcsDiffResponse>(
      'host/vcs.diff', { root: latestStatus?.working_tree, paths });
    if (!diff.patch) throw new Error(diff.note || 'No local differences.');
    showPatch(diff.patch);
  });

  const selectFiles = (files: VcsChange[]) => {
    if (commitPending) return;
    checkedCommitPaths.clear();
    for (const ch of files) if (canSelect(ch)) checkedCommitPaths.add(ch.path);
    rerender();
  };

  const discover = async (deep = false) => {
    const snap = snapshot;
    if (!snap) return;
    const found = await ctx.transport.request<Record<string, unknown>, string[]>('host/vcs.svnRoots', { root: snap.rootDir, deep });
    if (disposed || snap !== snapshot || !Array.isArray(found)) return;
    copies = [...new Set([...found, ...(selectedRoot ? [selectedRoot] : [])])];
    rerender();
  };

  const switchCopy = async (path?: string) => {
    if (commitPending) return;
    const root = path ?? snapshot?.rootDir;
    if (!root) return;
    const snap = snapshot;
    if (path) {
      const info = await ctx.transport.request<{ root: string }, VcsInfoResponse>('host/vcs.info', {root});
      if (snap !== snapshot || disposed) return;
      if (info.backend !== 'svn' || !info.working_tree) throw new Error('Choose an SVN working copy.');
      path = info.working_tree;
      closedCopies.delete(path);
      if (!copies.includes(path)) copies.push(path);
    }
    selectedRoot = path;
    historyQuery = '';
    historyOffset = 0;
    lastMessage = '';
    compareSelection.length = 0;
    positions.clear();
    activeTab = 'working-tree';
    await refreshAll(path ?? snapshot?.rootDir);
  };

  const showChangeContextMenu = (
    pos: { readonly x: number; readonly y: number },
    ch: VcsChange,
  ): void => {
    const menu = ctx.get('contextMenu');
    if (!menu) return;
    const backend = latestStatus?.backend ?? 'none';
    if (backend === 'svn' && ch.is_directory) {
      menu.show(pos, [
        { label: 'View Directory Patch', action: () => exportPatch([ch]) },
        { label: 'Copy Relative Path', action: () => copyText(ch.path) },
      ]);
      return;
    }
    const useVEdit = canCompareSvnInEditor();
    const items: ContextMenuItem[] = [
      { label: 'Open File in Editor', action: () => openFileInEditor(ch.path) },
      { label: useVEdit ? (ch.kind === 'conflict' ? 'Open Three-Way Merge' : 'Compare in VEdit') : 'View Diff', action: () => void runPanelAction(() => fetchDiff(ch.path, undefined, ch.staged)) },
      { label: 'File History', action: () => void runPanelAction(() => fetchLog({ path: ch.path, limit: HISTORY_PAGE_SIZE })) },
      { label: 'Blame / Annotate', action: () => void runPanelAction(() => fetchBlame(ch.path)) },
      { separator: true },
    ];

    if (backend === 'svn') {
      if (ch.untracked) {
        const path = latestStatus!.working_tree + '/' + ch.path;
        items.push({ label: 'Delete Unversioned File…', danger: true, action: () => void runPanelAction(async () => {
          if (!window.confirm('Permanently delete this unversioned file?\n' + path)) return;
          if (ctx.get('editor')?.getDocumentState?.(path)) throw new Error('Close the file before deleting it.');
          await ctx.transport.request('host/fs.delete', { path, unversioned_only: true });
          await fetchStatus();
        }) });
      }
      if (useVEdit) items.push({
        label: 'Compare With HEAD', disabled: ch.untracked || ch.kind === 'deleted',
        action: () => void runPanelAction(() => compareSvn({ root: latestStatus!.working_tree!, path: ch.path, from: 'HEAD', to: 'WORKING', file: {} })),
      });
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
          action: () => {
            pendingConfirm = {
              params: { op: 'svn_revert', root: latestStatus?.working_tree ?? undefined, paths: [ch.path] },
              prompt: 'Permanently revert local changes to',
            };
            rerender();
          },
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
        { separator: true },
        ...fileActions(ch, visibleChanges().filter(c => c.changelist === ch.changelist),
          p => void runPanelAction(() => writeFromPanel(p)), selectFiles, exportPatch),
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
    const rev = latestInfo?.project_revision ?? latestInfo?.revision;
    if (backend === 'svn') {
      const range = latestInfo?.revision_range;
      return ['Project BASE ' + (rev ?? '—'), range && range !== rev ? 'Mixed ' + range : '',
        updateRevision ? 'Last app update ' + updateRevision : ''].filter(Boolean).join(' · ');
    }
    const count = latestStatus?.changes.length ?? 0;
    const parts = [label];
    if (branch) parts.push(branch);
    if (upstream) parts.push(`→ ${upstream}`);
    if (rev) parts.push(`@ ${rev}`);
    return `${parts.join(' ')} · ${count} changed file(s)`;
  };

  const renderDialogDrawer = (backend: VcsBackend): HTMLElement | null => {
    const quick = backend !== 'none' && !activeDialog;
    if (!quick && !activeDialog) return null;
    const drawer = document.createElement('div');
    drawer.className = 'vp-vcs-dialog-drawer';

    const closeBtn = () => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'vp-btn vp-btn-sm';
      b.textContent = 'Cancel';
      b.addEventListener('click', () => {
        if (activeDialog?.kind === 'commit') { commitAmendDraft = false; commitAuthorDraft = ''; }
        activeDialog = undefined;
        rerender();
      });
      return b;
    };

    if (quick || activeDialog?.kind === 'commit') {
      const svn = backend === 'svn';
      const disabled = () => commitPending || !commitDraft.trim() || (svn && !checkedCommitPaths.size);
      if (quick) drawer.className = 'vp-vcs-quick';
      const form = document.createElement('form');
      form.className = 'vp-vcs-drawer-form';
      const title = document.createElement('strong');
      title.textContent =
        backend === 'svn' ? 'Commit Working Copy (SVN)' : 'Commit Changes (Git)';
      const msgArea = document.createElement('textarea');
      msgArea.rows = quick ? 2 : 3;
      msgArea.disabled = commitPending;
      msgArea.addEventListener('keydown', ev => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter' && !disabled()) {
          ev.preventDefault();
          form.requestSubmit();
        }
      });
      msgArea.className = 'vp-input';
      msgArea.placeholder = tr('message', 'Enter commit message…');
      msgArea.value = commitDraft;
      msgArea.addEventListener('input', () => {
        commitDraft = msgArea.value;
        submitBtn.disabled = disabled();
      });

      if (!quick) form.append(title);
      form.append(msgArea);

      // Selective commit path summary
      const selCount = checkedCommitPaths.size;
      const scopeHint = document.createElement('div');
      scopeHint.className = 'vp-vcs-drawer-hint';
      scopeHint.textContent = svn ? `Selected paths only (${selCount})` :
        selCount > 0 ? `Committing ${selCount} checked file(s) only.` : 'Committing currently staged changes.';
      if (!quick || !svn) form.append(scopeHint);

      if (backend === 'git' && !quick) {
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
      submitBtn.textContent = commitPending ? tr('committing', 'Committing…') : tr('commit', 'Commit');
      submitBtn.title = svn ? 'Commit only selected paths (Ctrl+Enter)' : scopeHint.textContent;
      submitBtn.disabled = disabled();
      actions.append(submitBtn);
      if (!quick) actions.append(closeBtn());
      form.append(actions);

      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const msg = commitDraft.trim();
        if (disabled()) return;
        commitPending = true;
        rerender();
        try {
          const paths = checkedCommitPaths.size > 0 ? Array.from(checkedCommitPaths) : undefined;
          const root = latestStatus?.working_tree ?? undefined;
          const ok = await runPanelAction(async () => {
            if (svn) {
              const selected = visibleChanges().filter(ch => checkedCommitPaths.has(ch.path) && canSelect(ch));
              if (!paths?.length || selected.length !== paths.length || !root) throw new Error('Review selected paths before committing.');
              const untracked = selected.filter(ch => ch.untracked).map(ch => ch.path);
              if (untracked.length && !await writeFromPanel({ op: 'svn_add', root, paths: untracked })) return false;
              if (latestStatus?.working_tree !== root) return false;
            }
            return writeFromPanel({
              root,
              op: backend === 'svn' ? 'svn_commit' : 'git_commit',
              message: msg,
              paths,
              author: !quick && backend === 'git' && commitAuthorDraft.trim() ? commitAuthorDraft.trim() : undefined,
              amend: !quick && backend === 'git' ? commitAmendDraft : false,
            });
          });
          if (ok && latestStatus?.working_tree === root) {
            latestLog = undefined;
            latestFileLog = undefined;
            lastMessage = msg;
            commitDraft = '';
            commitAmendDraft = false;
            commitAuthorDraft = '';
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

    if (!activeDialog) return null;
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
    const changes = visibleChanges();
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
    const fileLabel = document.createElement('div');
    fileLabel.className = 'vp-vcs-state-header';
    fileLabel.setAttribute('data-inspected-file', '');
    if (isSvn) {
      if (inspected && selectedChangePath === inspected.path) fileLabel.textContent = inspected.text;
      stateBox.append(fileLabel);
    }

    if (loading) {
      const ld = document.createElement('div');
      ld.className = 'vp-vcs-loading';
      ld.textContent = 'Loading…';
      stateBox.append(ld);
    }
    if (panelError || latestStatus?.note && isSvn) {
      const err = document.createElement('div');
      err.className = 'vp-vcs-error';
      err.setAttribute('role', 'alert');
      err.textContent = panelError || latestStatus?.note || '';
      stateBox.append(err);
    }
    if (panelMessage) {
      const msg = document.createElement('div');
      msg.className = 'vp-vcs-message';
      msg.textContent = panelMessage;
      stateBox.append(msg);
    }
    if (copies.length || selectedRoot) {
      const chooser = document.createElement('select');
      chooser.className = 'vp-input';
      chooser.title = 'Working copy';
      chooser.disabled = commitPending;
      for (const root of ['', ...copies.filter(p => !closedCopies.has(p) && (p !== snapshot?.rootDir && (p === selectedRoot || !snapshot?.rootDir.startsWith(p + '/'))))]) {
        const option = document.createElement('option');
        option.value = root;
        option.textContent = root || 'Workspace · ' + snapshot?.rootDir;
        option.selected = root === (selectedRoot ?? '');
        chooser.append(option);
      }
      chooser.addEventListener('change', () => void runPanelAction(() => switchCopy(chooser.value || undefined)));
      if (chooser.children.length > 1) stateBox.append(chooser);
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

    // Keep repository operations separate from single-file actions.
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
    const more = document.createElement('details');
    if (backend === 'none') row1.append(mkActionBtn('refresh', true, () => void runPanelAction(() => refreshAll())));
    if (isGit) row1.append(
      mkActionBtn('refresh', true, () => void runPanelAction(() => refreshAll())),
      mkActionBtn(
        'stage', Boolean(sel && !sel.staged), () => {
          if (sel) void runPanelAction(() => writeFromPanel({ op: 'git_stage', paths: [sel.path] }));
        },
      ),
      mkActionBtn('unstage', Boolean(sel?.staged), () => {
        if (sel) void runPanelAction(() => writeFromPanel({ op: 'git_unstage', paths: [sel.path] }));
      }),
      mkActionBtn('discard', Boolean(sel), () => {
        if (sel) void runPanelAction(() => writeFromPanel({
          op: sel.untracked ? 'git_clean' : 'git_discard', paths: [sel.path], confirmed: false,
        }));
      }),
      mkActionBtn('commit', true, () => {
        activeDialog = { kind: 'commit' };
        rerender();
      }),
    );
    if (!isSvn && snapshot) row1.append(action('Open SVN…', () => ask('Working copy', ['Directory'],
      ([path]) => void runPanelAction(() => switchCopy(path)))));
    if (isSvn) {
      row1.append(
        mkActionBtn('refresh', !loading, () => void runPanelAction(() => refreshAll())),
        mkActionBtn('pull', true, () => void runPanelAction(() => writeFromPanel({ op: 'svn_update' }))),
      );
      more.className = 'vp-vcs-more';
      const summary = document.createElement('summary');
      summary.textContent = '···';
      summary.title = 'Working copy information and actions';
      more.append(summary,
        mkActionBtn('cleanup', true, () => void runPanelAction(() => writeFromPanel({ op: 'svn_cleanup' }))),
        mkActionBtn('checkRemote', true, () => void runPanelAction(() => refreshAll(undefined, true))),
        mkActionBtn('commit', !!sel && canSelect(sel), () => {
          if (!checkedCommitPaths.size && selectedChangePath) checkedCommitPaths.add(selectedChangePath);
          activeDialog = { kind: 'commit' };
          rerender();
        }, 'Review selected paths or commit the current path'),
      );
      const selected = visibleChanges().filter(c => checkedCommitPaths.has(c.path));
      const tracked = selected.filter(c => !c.untracked).map(c => c.path);
      // Do not let a directory selection turn a file action into a recursive operation.
      const filesOnly = tracked.length > 0 && !selected.some(c => c.is_directory);
      const write = (params: VcsWriteParams) => void runPanelAction(() => writeFromPanel(params));
      const branch = (op: string, label: string) => action(label, () => ask(label,
        op === 'svn_branch' ? ['^/branches/name', 'Commit message'] : ['^/branches/name'],
        ([target, message]) => write({ op, target, message })));
      more.append(
        action('Reuse last message', () => { commitDraft = lastMessage; rerender(); }, !lastMessage || !!commitDraft),
        action('Select all', () => selectFiles(visibleChanges())),
        action('Clear selection', () => selectFiles([]), !selected.length),
        action('Changelist…', () => ask('Selected files', ['Changelist name'],
          ([name]) => write({op:'svn_changelist', paths:tracked, name})), !filesOnly),
        action('Add selected', () => write({op:'svn_add', paths:selected.filter(c => c.untracked).map(c => c.path)}), !selected.some(c => c.untracked)),
        action('Remove selected…', () => write({op:'svn_remove', paths:tracked}), !filesOnly),
        action('Update selected', () => write({op:'svn_update', paths:tracked}), !filesOnly),
        action('Revert selected…', () => write({op:'svn_revert', paths:tracked}), !filesOnly),
        action('Resolve conflicts…', () => {
          const paths = visibleChanges().filter(c => c.kind === 'conflict').map(c => c.path);
          if (paths.length && window.confirm('Accept the working files as resolved?\n' + paths.join('\n'))) {
            write({op: 'svn_resolve', mode:'working', paths});
          }
        }, !conflictCount),
        action('Selected patch…', () => exportPatch(selected), !tracked.length),
        action('All patches…', () => exportPatch(visibleChanges())),
        branch('svn_branch', 'Create branch…'), branch('svn_switch', 'Switch…'), branch('svn_merge', 'Merge…'),
        action('Repositories…', () => browseRepository(latestInfo?.url ?? '',
          params => ctx.transport.request('host/vcs.svnBrowse', { root: latestStatus?.working_tree, ...params }), displaySnapshot)),
        action('Open working copy…', () => ask('Working copy', ['Directory'], ([path]) => void runPanelAction(() => switchCopy(path)))),
        action('Rescan nested copies', () => { closedCopies.clear(); void runPanelAction(() => discover(true)); }),
        action(remoteRefresh ? 'Stop remote polling' : 'Poll remote every 5 min', () => { remoteRefresh = !remoteRefresh; rerender(); }),
      );
      if (selectedRoot) more.append(action('Close working copy', () => {
        closedCopies.add(selectedRoot!);
        void runPanelAction(() => switchCopy());
      }));
      if (sel?.kind === 'conflict' && !sel.is_directory) row1.append(mkActionBtn('resolve', true, () => {
        activeDialog = { kind: 'resolve', path: sel.path };
        rerender();
      }));
      row1.append(more);
      if (snapshot) {
        const filter = document.createElement('label');
        filter.className = 'vp-vcs-check-lbl';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.checked = projectOnly;
        check.disabled = commitPending;
        check.addEventListener('change', () => {
          projectOnly = check.checked;
          const visible = new Set(visibleChanges().map(c => c.path));
          for (const p of checkedCommitPaths) if (!visible.has(p)) checkedCommitPaths.delete(p);
          if (!visible.has(selectedChangePath ?? '')) {
            selectedChangePath = visibleChanges()[0]?.path;
            latestDiff = undefined;
          }
          rerender();
        });
        const label = document.createElement('span');
        label.textContent = tr('projectOnly', 'Project files only');
        filter.append(check, label);
        row1.append(filter);
      }
    }

    const row2 = document.createElement('div');
    row2.className = 'vp-vcs-action-row';
    if (isGit) row2.append(
      mkActionBtn('fetch', isGit, () => void runPanelAction(() => writeFromPanel({ op: 'git_fetch' }))),
      mkActionBtn('pull', true, () =>
        void runPanelAction(() => writeFromPanel({ op: 'git_pull' })),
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

    actionBar.append(row1);
    if (isGit) {
      const summary = document.createElement('summary');
      summary.textContent = '···';
      summary.title = 'Branches, remotes and other Git actions';
      more.className = 'vp-vcs-more';
      more.append(summary, row2);
      row1.append(more);
    }
    if (backend === 'none') {
      const hint = document.createElement('div');
      hint.className = 'vp-vcs-capability-line';
      hint.textContent = getCapabilitySummaryLine(backend);
      actionBar.append(hint);
    }
    parent.append(actionBar);

    // Inline Confirmation Gate Banner
    if (pendingConfirm) {
      const confirmBox = document.createElement('div');
      confirmBox.className = 'vp-vcs-confirm-box';
      const msg = document.createElement('span');
      msg.textContent = [pendingConfirm.prompt, pendingConfirm.params.target, ...(pendingConfirm.params.paths ?? [])].filter(Boolean).join(' ');
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'vp-btn vp-btn-sm vp-btn-danger';
      okBtn.textContent = 'Confirm';
      okBtn.addEventListener('click', () => {
        if (!pendingConfirm) return;
        const confirmedParams: VcsWriteParams = { ...pendingConfirm.params, confirmed: true };
        pendingConfirm = undefined;
        rerender();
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

    // Git keeps the refs and diff panes. SVN uses the editor for comparisons.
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
    if (isSvn) more.append(col1Body);

    // SVN selections are local to this panel. Git uses the index.
    const col2 = document.createElement('div');
    col2.className = 'vp-vcs-col vp-vcs-col-changes';

    const renderChangeList = (listTitle: string, list: VcsChange[]) => {
      const hdr = document.createElement('div');
      hdr.className = 'vp-vcs-col-title';
      hdr.textContent = `${listTitle} (${list.length})`;
      col2.append(hdr);

      const ul = document.createElement('ul');
      ul.className = 'vp-vcs-changes';
      ul.setAttribute('data-scroll', listTitle);
      if (list.length === 0) {
        const li = document.createElement('li');
        li.className = 'vp-vcs-ref-empty';
        li.textContent = listTitle === 'Staged' ? 'No staged changes' :
          isSvn && checkedCommitPaths.size ? 'All changes selected' :
          isSvn && projectOnly ? 'No project changes' : 'Working tree is clean';
        ul.append(li);
      } else {
        const makeRow = (ch: VcsChange) => {
          const li = document.createElement('li');
          const isSel =
            selectedChangePath === ch.path && (isSvn || selectedChangeStaged === ch.staged);
          li.className = isSel ? 'vp-vcs-change-row vp-vcs-selected' : 'vp-vcs-change-row';
          li.title = ch.path + ' (' + ch.kind + ') — ' + (isSvn && editorCanCompare()
            ? 'double-click to compare, right-click for actions' : 'click for diff, double-click to open');

          const code = document.createElement('span');
          code.className = `vp-vcs-status-pill vp-vcs-kind-${ch.kind}`;
          code.textContent = statusLetter(ch);

          const pathSpan = document.createElement('span');
          pathSpan.className = 'vp-vcs-change-path';
          if (isSvn && ch.path.includes('/')) {
            const slash = ch.path.lastIndexOf('/');
            const name = document.createElement('span');
            name.textContent = ch.path.slice(slash + 1);
            const folder = document.createElement('small');
            folder.textContent = ch.path.slice(0, slash);
            pathSpan.append(name, folder);
          } else pathSpan.textContent = ch.path;

          if (ch.is_directory) {
            const label = document.createElement('small');
            label.textContent = ch.kind === 'modified' ? 'Directory properties' : 'Directory';
            pathSpan.append(label);
            li.title = ch.path + ' (' + label.textContent + ') — double-click to view patch';
          }
          if (ch.changelist) {
            const group = document.createElement('small');
            group.textContent = '[' + ch.changelist + ']';
            pathSpan.append(group);
            li.title += ' · ' + ch.changelist;
          }
          if (isSvn) {
            const included = checkedCommitPaths.has(ch.path);
            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'vp-vcs-select';
            toggle.textContent = included ? '−' : '+';
            toggle.title = included ? 'Remove from commit' : 'Include in commit';
            toggle.setAttribute('aria-label', toggle.title + ' ' + ch.path);
            toggle.disabled = commitPending || !canSelect(ch);
            toggle.addEventListener('click', ev => {
              ev.stopPropagation();
              if (included) checkedCommitPaths.delete(ch.path);
              else checkedCommitPaths.add(ch.path);
              rerender();
            });
            li.append(code, pathSpan, toggle);
          } else {
            const chk = document.createElement('input');
            chk.type = 'checkbox';
            chk.checked = checkedCommitPaths.has(ch.path);
            chk.title = 'Include in selective Commit';
            chk.addEventListener('click', (ev) => ev.stopPropagation());
            chk.addEventListener('change', () => {
              if (chk.checked) checkedCommitPaths.add(ch.path);
              else checkedCommitPaths.delete(ch.path);
              rerender();
            });
            li.append(chk, code, pathSpan);
          }
          li.addEventListener('click', () => {
            selectedChangePath = ch.path;
            selectedChangeStaged = ch.staged;
            if (isSvn) {
              parent.querySelector?.('.vp-vcs-selected')?.classList.remove('vp-vcs-selected');
              li.classList?.add('vp-vcs-selected');
              if (ch.is_directory) {
                fileLabel.textContent = '';
                return;
              }
              void inspectFile(ch.path, fileLabel);
              if (editorCanCompare()) return;
            }
            void runPanelAction(() => fetchDiff(ch.path, undefined, ch.staged));
          });
          li.addEventListener('dblclick', () => {
            if (ch.is_directory) return exportPatch([ch]);
            if (isSvn && editorCanCompare()) void runPanelAction(() => fetchDiff(ch.path));
            else openFileInEditor(ch.path);
          });
          li.addEventListener('contextmenu', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            selectedChangePath = ch.path;
            selectedChangeStaged = ch.staged;
            if (ch.is_directory) fileLabel.textContent = '';
            else if (isSvn) void inspectFile(ch.path, fileLabel);
            showChangeContextMenu({ x: ev.clientX, y: ev.clientY }, ch);
          });
          return li;
        };
        if (!isSvn || list.length <= 150) {
          for (const ch of list) ul.append(makeRow(ch));
        } else {
          // Bound DOM work during refresh, selection and revert on large working copies.
          const height = 26;
          let start = -1;
          const paint = (top: number) => {
            const first = Math.max(0, Math.min(list.length - 1, Math.floor(top / height)) - 20);
            if (first === start) return;
            start = first;
            const end = Math.min(list.length, first + Math.max(100, Math.ceil(ul.clientHeight / height) + 40));
            const spacer = (rows: number) => {
              const el = document.createElement('li');
              el.style.height = rows * height + 'px';
              el.setAttribute('aria-hidden', 'true');
              return el;
            };
            ul.replaceChildren(spacer(first), ...list.slice(first, end).map(makeRow), spacer(list.length - end));
          };
          paint(positions.get(listTitle)?.[1] ?? 0);
          ul.addEventListener('scroll', () => paint(ul.scrollTop));
        }
      }
      col2.append(ul);
    };

    if (isSvn) {
      col2.className = 'vp-vcs-svn-list';
      if (checkedCommitPaths.size) renderChangeList('Selected', changes.filter(c => checkedCommitPaths.has(c.path)));
      renderChangeList('Changes', changes.filter(c => !checkedCommitPaths.has(c.path)));
      parent.append(col2);
      if (sel?.is_directory) return;
      if (canCompareSvnInEditor()) {
        if (sel && !sel.untracked) {
          const compare = document.createElement('button');
          compare.type = 'button';
          compare.className = 'vp-btn vp-btn-sm';
          compare.textContent = sel.kind === 'conflict' ? 'Open Three-Way Merge' : 'Compare with BASE';
          compare.addEventListener('click', () => {
            const current = selectedChange();
            if (current?.is_directory) exportPatch([current]);
            else if (current && !current.untracked) void runPanelAction(() => fetchDiff(current.path));
          });
          more.append(compare);
        }
        return;
      }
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
    diffLbl.textContent = latestDiff?.path ? `Diff — ${latestDiff.path}` : 'Diff';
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
    renderColorizedDiff(
      diffBody,
      latestDiff?.patch ?? '',
      latestDiff?.note
        ? `${latestDiff.path}: ${latestDiff.note}`
        : selectedChangePath
          ? 'No textual diff (untracked or unchanged).'
          : 'Select a changed file to inspect its unified diff.',
    );
    col3.append(diffHdr, diffBody);
    if (isSvn) { parent.append(col3); return; }

    cols.append(col1, col2, col3);
    parent.append(cols);
  };

  const relativeFile = (path: string) => {
    if (!path.startsWith('/')) return path;
    const root = latestStatus?.working_tree ?? snapshot?.rootDir;
    const prefix = root?.replace(/\/+$/, '') + '/';
    if (!root || !path.startsWith(prefix)) throw new Error('File is outside this working copy.');
    return path.slice(prefix.length);
  };

  const followEditor = (path = ctx.get?.('editor')?.getActiveDocument?.()?.path) => {
    const prefix = latestStatus?.working_tree?.replace(/\/+$/, '') + '/';
    if (!path || (!path.startsWith(prefix) && !ctx.get?.('editor')?.getActiveDocument?.())) {
      fileVersion++;
      latestFileLog = undefined;
      historyFilePath = '';
      rerender();
      return;
    }
    const file = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    if (latestFileLog && fileRoot + '/' + latestFileLog.path === path) return;
    positions.delete('file-history');
    void runPanelAction(() => fetchLog({ path: file, active_file: path, limit: HISTORY_PAGE_SIZE }));
  };

  let snapshotId = 0;
  const openSnapshot = async (query: SvnComparisonQuery) => {
    const result = await ctx.transport.request<SvnComparisonQuery, SvnComparisonResult>('host/vcs.svnCompare', query);
    const side = result.comparison?.right;
    if (!side || disposed) return;
    displaySnapshot(query.path + ' · ' + side.title, side.text);
  };
  const displaySnapshot = (title: string, text: string) => {
    if (disposed) return;
    const id = 'svn-snapshot-' + ++snapshotId;
    const unregister = ctx.layout.registerPanelComponent(id, host => {
      const pre = document.createElement('pre');
      pre.className = 'vp-svn-snapshot';
      pre.textContent = text;
      host.append(pre);
      return () => { pre.remove(); unregister(); };
    });
    ctx.layout.openPanel({ id, component: id, title, location: 'center' });
  };

  const bindHistoryFile = (button: HTMLButtonElement, file: HistoryFile) => {
    const compare = (q: SvnComparisonQuery) => void runPanelAction(() => compareSvn(q));
    button.addEventListener('dblclick', () => compare(fileQuery(file, 'BEFORE', file.revision)));
    button.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') compare(fileQuery(file, 'BEFORE', file.revision));
    });
    button.addEventListener('contextmenu', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      ctx.get('contextMenu')?.show({ x: ev.clientX, y: ev.clientY }, revisionMenu(file, compare,
        q => void runPanelAction(() => openSnapshot(q)),
        () => void runPanelAction(() => ctx.command.executeCommand('editor.openFile', file.root + '/' + file.path)),
        full => {
          if (!full) return copyText(file.revision.replace(/^r/, ''));
          void runPanelAction(async () => {
            const detail = await ctx.transport.request<Record<string, unknown>, VcsCommitDetailResponse>(
              'host/vcs.show', { root: file.root, revision: file.revision, include_patch: false });
            copyText(detail.message);
          });
        }));
    });
  };

  const switchHistory = (project: boolean) => {
    if (project !== projectHistory) {
      projectHistory = project;
      historyQuery = '';
      historyOffset = 0;
      selectedHistoryHash = latestLog = latestCommitDetail = undefined;
      compareSelection.length = 0;
      detailVersion++;
      logVersion++;
    }
    activeTab = 'history';
    historySubTab = 'commit';
    rerender();
    if (!latestLog && latestStatus && latestStatus.backend !== 'none') {
      void runPanelAction(() => fetchLog({ offset: 0, limit: HISTORY_PAGE_SIZE }));
    }
  };

  const renderHistoryTab = (parent: HTMLElement): void => {
    const backend = (historySubTab === 'file-history' && latestFileLog?.log.backend) || latestStatus?.backend || 'none';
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
    qIn.addEventListener('input', () => { historyQuery = qIn.value; });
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
    const fileView = backend === 'svn' && historySubTab === 'file-history';
    const commits = fileView ? [] : latestLog?.commits ?? [];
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
      if (!p) return followEditor();
      void runPanelAction(() => fetchLog({ path: p, root: fileView && latestFileLog?.path === p ? fileRoot : undefined,
        limit: HISTORY_PAGE_SIZE }));
    });

    const blameBtn = document.createElement('button');
    blameBtn.type = 'button';
    blameBtn.className = 'vp-btn vp-btn-sm';
    blameBtn.textContent = 'Blame';
    blameBtn.addEventListener('click', () => {
      const p = pathIn.value.trim();
      if (!p) return;
      void runPanelAction(() => fetchBlame(p, fileView ? fileRoot : undefined));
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

    if (fileView) {
      toolsRow.append(pathIn, fileHistBtn, blameBtn);
      parent.append(toolsRow);
      if (canCompareSvnInEditor() && latestFileLog) {
        const path = latestFileLog.path;
        parent.append(fileSelection.controls((from, to) => void runPanelAction(() =>
          compareSvn({ root: fileRoot, path, from, to, file: {} }))));
      }
    } else {
      toolsRow.append(prevBtn, nextBtn, pageLbl, compareBtn);
      if (backend !== 'svn' || historySubTab === 'blame') toolsRow.append(pathIn, fileHistBtn, blameBtn);
      parent.append(searchForm, toolsRow);
    }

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
        if (id === 'file-history' && ctx.get?.('editor')?.getActiveDocument?.()) followEditor();
      });
      subTabs.append(b);
    }

    const detailBody = document.createElement('div');
    detailBody.className = 'vp-vcs-diff';
    detailBody.setAttribute('data-scroll', historySubTab);
    if (fileView || (projectHistory && historySubTab === 'commit')) subTabs.hidden = true;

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
        if (!canCompareSvnInEditor() && latestCommitDetail.changed_paths.length > 0) {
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
          if (!projectHistory) patchEl.append(compare);
          const url = latestInfo?.url;
          const root = latestInfo?.repo_root;
          let prefix = url && root && url.startsWith(root) ? url.slice(root.length) : '';
          try { prefix = decodeURIComponent(prefix); } catch { /* Preserve literal percent signs. */ }
          prefix = prefix.replace(/\/+$/, '') + '/';
          for (const entry of latestCommitDetail.changed_paths) {
            const file = entry.replace(/^[AMDR] /, '');
            const local = file.startsWith(prefix) ? file.slice(prefix.length) : file;
            if (projectHistory && (local.startsWith('/') || (scopePath() && !local.startsWith(scopePath() + '/')))) continue;
            const link = document.createElement('button');
            link.className = 'vp-vcs-history-file';
            link.textContent = entry;
            link.disabled = local.startsWith('/') || rev < 1;
            link.title = link.disabled ? 'Outside this working copy' : 'Compare ' + local + ' in VEdit';
            const source = latestCommitDetail.copy_sources?.[file];
            if (source) link.textContent += ' ← ' + source[0] + ' @ r' + source[1];
            if (!link.disabled) bindHistoryFile(link, {
              path: local, root: latestStatus!.working_tree!, revision: latestCommitDetail.revision,
              repositoryPath: file, action: entry[0], source,
            });
            patchEl.append(link);
          }
        } else {
          renderColorizedDiff(patchEl, latestCommitDetail.patch, latestCommitDetail.note ?? '(no patch)');
        }
        detailBody.append(meta, patchEl);
      }
    } else if (historySubTab === 'file-history') {
      if (!latestFileLog) {
        detailBody.textContent = panelError ? '' : historyFilePath ? 'Loading ' + historyFilePath + '…' : 'Open a file in VEdit or enter a path above.';
      } else {
        const { path, log } = latestFileLog;
        const title = document.createElement('strong');
        title.textContent = path;
        if (fileRevision?.path === fileRoot + '/' + path) {
          title.textContent += ' · BASE ' + fileRevision.base + ' · Last changed ' + fileRevision.changed;
        }
        detailBody.append(title);
        for (const c of log.commits) {
          const item = document.createElement('button');
          item.className = 'vp-vcs-history-file';
          item.textContent = `${c.short_hash} · ${c.author} · ${formatEpoch(c.time)}\n${c.subject}`;
          if (canCompareSvnInEditor()) {
            const row = document.createElement('div');
            row.className = 'vp-svn-revision';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.title = 'Select ' + c.hash + ' for comparison';
            checkbox.checked = fileSelection.includes(c.hash);
            checkbox.addEventListener('change', () => { fileSelection.check(c.hash, checkbox.checked); rerender(); });
            item.title = 'Double-click to compare with the previous file revision. Right-click for more actions.';
            item.addEventListener('click', () => {
              for (const el of detailBody.querySelectorAll?.('.vp-vcs-selected') ?? []) el.classList.remove('vp-vcs-selected');
              item.classList?.add('vp-vcs-selected');
            });
            bindHistoryFile(item, { root: fileRoot, path, revision: c.hash });
            row.append(checkbox, item);
            detailBody.append(row);
          } else {
            item.addEventListener('click', () => void runPanelAction(() => fetchCommitDetail(c.hash)));
            detailBody.append(item);
          }
        }
        if (!log.commits.length) detailBody.append(log.note || 'No revisions for this file.');
        for (const [label, offset] of [['Previous', log.offset - HISTORY_PAGE_SIZE], ['Next', log.offset + HISTORY_PAGE_SIZE]] as const) {
          if (offset < 0 || (label === 'Next' && !log.has_more)) continue;
          const page = document.createElement('button');
          page.className = 'vp-btn vp-btn-sm';
          page.textContent = label;
          page.onclick = () => void runPanelAction(() => fetchLog({ path, root: fileRoot, offset, limit: HISTORY_PAGE_SIZE }));
          detailBody.append(page);
        }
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
    if (fileView) {
      split.className += ' vp-vcs-file-history';
      split.append(detailPane);
    } else split.append(tableWrap, detailPane);
    parent.append(split);
  };

  const positions = new Map<string, [number, number]>();
  const rerender = (): void => {
    if (disposed || !container) return;
    const scrollable = '.vp-vcs-tab-body,.vp-vcs-changes,.vp-vcs-svn-list,.vp-vcs-history-table-wrap,.vp-vcs-diff,.vp-vcs-col-body';
    const key = (el: HTMLElement) => el.getAttribute('data-scroll') || el.className;
    for (const el of container.querySelectorAll?.<HTMLElement>(scrollable) ?? []) {
      positions.set(key(el), [el.scrollLeft, el.scrollTop]);
    }
    const focused = document.activeElement;
    const input = focused && container.contains(focused) && (focused.tagName === 'TEXTAREA' || focused.tagName === 'INPUT')
      ? focused as HTMLInputElement : undefined;
    const selection = input && [input.selectionStart, input.selectionEnd] as const;
    container.innerHTML = '';

    const root = document.createElement('div');
    root.className = 'vp-vcs-panel';

    // Separate file history follows editor focus without disturbing the project log.
    const tabBar = document.createElement('div');
    tabBar.className = 'vp-vcs-tabs';

    const wtTab = document.createElement('button');
    wtTab.type = 'button';
    wtTab.className = activeTab === 'working-tree' ? 'vp-vcs-tab-btn vp-vcs-tab-active' : 'vp-vcs-tab-btn';
    wtTab.textContent = tr('workingTree', 'Working tree');
    wtTab.addEventListener('click', () => {
      activeTab = 'working-tree';
      rerender();
    });

    const histTab = document.createElement('button');
    histTab.type = 'button';
    const showingFile = latestStatus?.backend === 'svn' && activeTab === 'history' && historySubTab === 'file-history';
    histTab.className = activeTab === 'history' && !projectHistory && !showingFile ? 'vp-vcs-tab-btn vp-vcs-tab-active' : 'vp-vcs-tab-btn';
    histTab.textContent = tr('history', 'History');
    histTab.addEventListener('click', () => switchHistory(false));
    tabBar.append(wtTab, histTab);
    if (latestStatus?.backend === 'svn') {
      const project = document.createElement('button');
      project.className = activeTab === 'history' && projectHistory && !showingFile ? 'vp-vcs-tab-btn vp-vcs-tab-active' : 'vp-vcs-tab-btn';
      project.textContent = tr('projectHistory', 'Project History');
      project.title = 'All files under ' + (scopePath() || latestStatus.working_tree);
      project.addEventListener('click', () => switchHistory(true));
      tabBar.append(project);
      const file = document.createElement('button');
      file.className = showingFile ? 'vp-vcs-tab-btn vp-vcs-tab-active' : 'vp-vcs-tab-btn';
      file.textContent = tr('fileHistory', 'File history');
      file.addEventListener('click', () => {
        activeTab = 'history';
        historySubTab = 'file-history';
        rerender();
        followEditor();
      });
      tabBar.append(file);
    }
    root.append(tabBar);

    const body = document.createElement('div');
    body.className = 'vp-vcs-tab-body';
    body.setAttribute('data-scroll', activeTab);
    if (latestStatus?.backend === 'svn') body.className += ' vp-vcs-svn';
    if (activeTab === 'working-tree') {
      renderWorkingTreeTab(body);
    } else {
      renderHistoryTab(body);
    }
    root.append(body);
    container.append(root);
    for (const el of container.querySelectorAll?.<HTMLElement>(scrollable) ?? []) {
      const pos = positions.get(key(el));
      if (pos) [el.scrollLeft, el.scrollTop] = pos;
    }
    if (input && selection && selection[0] !== null && selection[1] !== null) {
      const next = [...container.querySelectorAll<HTMLInputElement>('input,textarea')].find(el =>
        el.tagName === input.tagName && el.placeholder === input.placeholder);
      next?.focus({ preventScroll: true });
      next?.setSelectionRange(selection[0], selection[1]);
    }
  };

  // ---------------- Commands ----------------
  for (const [id, title] of [['vcs.activeBase', 'Current File: Compare With SVN BASE'],
    ['vcs.activeHistory', 'Current File: SVN History']] as const) {
    ctx.command.registerCommand({ id, title, category: 'VCS', handler: async () => {
      const path = ctx.get?.('editor')?.getActiveDocument?.()?.path;
      if (!path) throw new Error('Open a file in VEdit first.');
      const info = await readLocal(path);
      const root = info.working_tree;
      if (!root || !path.startsWith(root + '/')) throw new Error('No SVN working copy for the active file.');
      const file = path.slice(root.length + 1);
      if (id === 'vcs.activeBase') return compareSvn({ root, path: file });
      return fetchLog({ root, path: file, limit: HISTORY_PAGE_SIZE });
    } });
  }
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
        path: relativeFile(path),
        ...(path.startsWith('/') && latestStatus?.backend === 'svn' ? { active_file: path } : {}),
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
      return fetchBlame(relativeFile(path), typeof root === 'string' ? root : undefined);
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
      fileRevision,
      latestInfo,
      latestDiff,
      latestLog,
      latestFileLog,
      latestCommitDetail,
      latestBlame,
      pendingConfirm,
    }),
  });

  ctx.layout.registerPanelComponent('vcs-panel', (el) => {
    container = el;
    rerender();
    if (snapshot && !latestStatus && !loading) void refreshAll().catch(reportError);
    if (snapshot && !copies.length && typeof window !== 'undefined') void discover().catch(() => {});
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

  if (typeof window !== 'undefined') {
    let tick = 0;
    const timer = window.setInterval(() => {
      if (disposed || !container?.isConnected || loading || commitPending || pendingConfirm || activeDialog ||
          latestStatus?.backend !== 'svn' || document.hidden || container.contains(document.activeElement) ||
          container.querySelector('details[open]')) return;
      void fetchStatus(selectedRoot, remoteRefresh && ++tick % 10 === 0).then(() => fetchInfo()).catch(() => {});
    }, 30000);
    ctx.effect(() => () => window.clearInterval(timer));
  }
  ctx.on('i18n/changed', rerender);
  ctx.on('editor/activeDocumentChanged', doc => {
    void refreshFileRevision(doc?.path);
    if (latestStatus?.backend !== 'svn' && latestFileLog?.log.backend !== 'svn') return;
    fileVersion++;
    latestFileLog = undefined;
    if (activeTab === 'history' && historySubTab === 'file-history') followEditor(doc?.path);
  });
  ctx.on('workspace/snapshotChanged', (snap) => {
    const moved = snapshot?.rootDir !== snap.rootDir;
    syncProject(snap);
    infoVersion++;
    fileVersion++;
    logVersion++;
    detailVersion++;
    if (moved) {
      selectedRoot = undefined;
      copies = [];
      closedCopies.clear();
      remoteRefresh = false;
      lastMessage = '';
      revisionGeneration++;
      fileRevision = undefined;
      projectHistory = false;
      latestStatus = undefined;
      latestDiff = undefined;
      pendingConfirm = undefined;
      activeDialog = undefined;
      commitDraft = '';
      historyFilePath = '';
      historyOffset = 0;
      checkedCommitPaths.clear();
      rerender();
      positions.clear();
    }
    latestInfo = undefined;
    latestLog = undefined;
    latestFileLog = undefined;
    latestCommitDetail = undefined;
    latestBlame = undefined;
    latestCompare = undefined;
    svnFiles = undefined;
    comparisonGeneration++;
    selectedChangePath = undefined;
    compareSelection.length = 0;
    void fetchStatus(selectedRoot ?? snap.rootDir)
      .then(() => {
        if (snapshot !== snap) return;
        if ((moved || !copies.length) && typeof window !== 'undefined') void discover().catch(() => {});
        if (container || latestStatus?.backend === 'svn') void fetchInfo(selectedRoot ?? snap.rootDir);
        if (activeTab === 'history') {
          if (historySubTab === 'file-history') followEditor();
          else void runPanelAction(() => fetchLog({ limit: HISTORY_PAGE_SIZE }));
        }
      })
      .catch(() => {});
  });
  ctx.on('editor/bufferDirty', (ev) => {
    if (!ev.isDirty && !reverting.has(ev.uri.replace(/^file:\/\//, ''))) {
      void fetchStatus().catch(() => {});
    }
  });
}

const VcsPlugin = { name, inject, apply };
export default VcsPlugin;
