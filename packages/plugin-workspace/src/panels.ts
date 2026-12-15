import type { WorkspaceFilelistScope } from '@vplatform/contracts';
import type {
  ExternalFileItemView,
  FilesTreeNodeView,
  FilesTreeViewModel,
  ProjectPanelViewModel,
} from './treeModel.js';

export type FilesTreeFlatRow =
  | {
      readonly kind: 'dir';
      readonly depth: number;
      readonly node: FilesTreeNodeView;
      readonly expanded: boolean;
      readonly loading: boolean;
    }
  | {
      readonly kind: 'file';
      readonly depth: number;
      readonly node: FilesTreeNodeView;
    }
  | {
      readonly kind: 'loading';
      readonly depth: number;
      readonly parentPath: string;
    }
  | {
      readonly kind: 'external-header';
      readonly depth: number;
      readonly label: string;
      readonly count: number;
      readonly expanded: boolean;
    }
  | {
      readonly kind: 'external-file';
      readonly depth: number;
      readonly item: ExternalFileItemView;
    };

export interface FilesPanelCallbacks {
  readonly readOnly?: boolean;
  onOpenFile(filePath: string): void;
  onReload(): void;
  onExpandDir?(dirPath: string): void;
  onCreateFile?(parentDir: string, name: string): Promise<void>;
  onCreateFolder?(parentDir: string, name: string): Promise<void>;
  onRenamePath?(oldPath: string, newName: string): Promise<void>;
  onDeletePath?(targetPath: string): Promise<void>;
  onContextMenu?(
    ev: { readonly x: number; readonly y: number },
    row: FilesTreeFlatRow | undefined,
  ): void;
}

export interface ScopedFilelistRow {
  readonly path: string;
  readonly scope: WorkspaceFilelistScope;
  readonly scopeLabel: string;
  readonly indexInScope: number;
  readonly scopeList: ReadonlyArray<string>;
}

export function buildScopedFilelistRows(
  model: Pick<
    ProjectPanelViewModel,
    'autoFilelists' | 'projectFilelists' | 'targetFilelists' | 'targetName'
  >,
): ScopedFilelistRow[] {
  const proj = model.projectFilelists ?? [];
  const tgt = model.targetFilelists ?? [];
  if (proj.length > 0 || tgt.length > 0) {
    const rows: ScopedFilelistRow[] = [];
    proj.forEach((p, idx) =>
      rows.push({
        path: p,
        scope: 'project',
        scopeLabel: 'Project',
        indexInScope: idx,
        scopeList: proj,
      }),
    );
    tgt.forEach((p, idx) =>
      rows.push({
        path: p,
        scope: 'target',
        scopeLabel: model.targetName || 'Target',
        indexInScope: idx,
        scopeList: tgt,
      }),
    );
    return rows;
  }
  return model.autoFilelists.map((p, idx) => ({
    path: p,
    scope: 'project' as const,
    scopeLabel: 'Auto',
    indexInScope: idx,
    scopeList: model.autoFilelists,
  }));
}

export function reorderScopedFilelist(
  row: ScopedFilelistRow,
  delta: -1 | 1,
): { readonly scope: WorkspaceFilelistScope; readonly nextPaths: string[] } | undefined {
  const targetIdx = row.indexInScope + delta;
  if (targetIdx < 0 || targetIdx >= row.scopeList.length) return undefined;
  const next = [...row.scopeList];
  [next[row.indexInScope], next[targetIdx]] = [next[targetIdx]!, next[row.indexInScope]!];
  return { scope: row.scope, nextPaths: next };
}

export interface ProjectPanelCallbacks {
  onSwitchTarget(targetName: string): Promise<unknown>;
  onReload(): void;
  onResolveMissingVariables(values: Record<string, string>): void;
  onCheckHotReload?(): void;
  onToggleAutoHotReload?(enabled: boolean): void;
  onOpenFolder?(): void;
  onProjectSettings?(): void;
  onPromptImportFilelists?(scope: WorkspaceFilelistScope): void;
  onImportFilelistPaths?(paths: ReadonlyArray<string>, scope: WorkspaceFilelistScope): Promise<void>;
  onRemoveFilelist?(filePath: string, scope: WorkspaceFilelistScope): Promise<void>;
  onSetFilelists?(paths: ReadonlyArray<string>, scope: WorkspaceFilelistScope): Promise<void>;
  onOpenFile?(filePath: string): void;
  onFilelistContextMenu?(
    ev: { readonly x: number; readonly y: number },
    row: ScopedFilelistRow,
  ): void;
}

export interface FilesPanelInlinePrompt {
  readonly mode: 'new-file' | 'new-folder' | 'rename' | 'delete';
  readonly targetPath: string;
  readonly label: string;
  readonly initialValue?: string;
}

export interface FilesTreeUiState {
  rootDir: string;
  readonly expandedDirs: Set<string>;
  readonly loadingDirs: Set<string>;
  externalExpanded: boolean;
  filterText: string;
  selectedPath?: string;
  inlinePrompt?: FilesPanelInlinePrompt;
  statusMessage?: string;
}

const ROW_HEIGHT = 26;
const OVERSCAN = 10;

interface RecycledTreeRow {
  readonly root: HTMLElement;
  readonly caret: HTMLElement;
  readonly badge: HTMLElement;
  readonly nameEl: HTMLElement;
  readonly vcsEl: HTMLElement;
  readonly diagEl: HTMLElement;
  row?: FilesTreeFlatRow;
}

interface FilesPanelScaffold {
  readonly root: HTMLElement;
  readonly titleEl: HTMLElement;
  readonly newFileBtn: HTMLButtonElement;
  readonly newDirBtn: HTMLButtonElement;
  readonly collapseBtn: HTMLButtonElement;
  readonly reloadBtn: HTMLButtonElement;
  readonly filterBar: HTMLElement;
  readonly filterInput: HTMLInputElement;
  readonly filterClearBtn: HTMLButtonElement;
  readonly promptSlot: HTMLElement;
  readonly statusEl: HTMLElement;
  readonly emptyEl: HTMLElement;
  readonly scrollEl: HTMLElement;
  readonly spacerEl: HTMLElement;
  readonly rowsLayer: HTMLElement;
  readonly rowPool: RecycledTreeRow[];
  readonly resizeObserver?: { disconnect(): void };
  readonly uiState: FilesTreeUiState;
  flatRows: FilesTreeFlatRow[];
  model?: FilesTreeViewModel;
  callbacks: FilesPanelCallbacks;
  filterTimer?: ReturnType<typeof setTimeout>;
  promptKey?: string;
}

const filesScaffolds = new WeakMap<HTMLElement, FilesPanelScaffold>();

export function getFilesUiStateForContainer(container: HTMLElement | undefined): FilesTreeUiState | undefined {
  return container ? filesScaffolds.get(container)?.uiState : undefined;
}

export function disposeFilesScaffold(container: HTMLElement | undefined): void {
  if (!container) return;
  const s = filesScaffolds.get(container);
  if (!s) return;
  if (s.filterTimer) clearTimeout(s.filterTimer);
  s.resizeObserver?.disconnect();
  filesScaffolds.delete(container);
}

export function requestFilesInlinePrompt(
  container: HTMLElement | undefined,
  prompt: FilesPanelInlinePrompt,
): void {
  if (!container) return;
  const s = filesScaffolds.get(container);
  if (!s) return;
  s.uiState.inlinePrompt = prompt;
  s.uiState.statusMessage = undefined;
  renderInlinePrompt(s);
}

export function collapseAllFilesInContainer(container: HTMLElement | undefined): void {
  if (!container) return;
  const s = filesScaffolds.get(container);
  if (!s || !s.model) return;
  s.uiState.expandedDirs.clear();
  s.uiState.externalExpanded = false;
  rebuildAndPaintVisible(s);
}

function resetFilesFilter(s: FilesPanelScaffold): void {
  if (s.filterTimer) clearTimeout(s.filterTimer);
  s.filterInput.value = '';
  s.filterClearBtn.hidden = true;
  s.uiState.filterText = '';
}

export function clearFilesFilterInContainer(container: HTMLElement | undefined): void {
  const s = container && filesScaffolds.get(container);
  if (!s || (!s.filterInput.value && !s.uiState.filterText)) return;
  resetFilesFilter(s);
  rebuildAndPaintVisible(s);
}

export function getExpandedDirsInContainer(container: HTMLElement | undefined, rootDir: string): string[] {
  if (!container) return [];
  const s = filesScaffolds.get(container);
  if (!s || s.uiState.rootDir !== rootDir) return [];
  return Array.from(s.uiState.expandedDirs).sort((a, b) => a.length - b.length);
}

export function pruneExpandedDirsInContainer(
  container: HTMLElement | undefined,
  missingDirs: ReadonlyArray<string>,
): void {
  if (!container || missingDirs.length === 0) return;
  const s = filesScaffolds.get(container);
  if (!s) return;
  for (const dir of missingDirs) {
    s.uiState.expandedDirs.delete(dir);
    s.uiState.loadingDirs.delete(dir);
  }
}

export function revealPathInFilesContainer(
  container: HTMLElement | undefined,
  filePath: string,
  ancestorDirs: ReadonlyArray<string>,
): void {
  if (!container) return;
  const s = filesScaffolds.get(container);
  if (!s) return;
  for (const dir of ancestorDirs) {
    s.uiState.expandedDirs.add(dir);
  }
  s.uiState.selectedPath = filePath;
  if (s.model) {
    rebuildAndPaintVisible(s);
    const idx = s.flatRows.findIndex(
      (r) =>
        (r.kind === 'file' && r.node.path === filePath) ||
        (r.kind === 'dir' && r.node.path === filePath) ||
        (r.kind === 'external-file' && r.item.fullPath === filePath),
    );
    if (idx >= 0) {
      const targetTop = Math.max(0, idx * ROW_HEIGHT - Math.max(60, (s.scrollEl.clientHeight || 300) / 3));
      s.scrollEl.scrollTop = targetTop;
      paintVisibleSlice(s);
    }
  }
}

export function markDirLoadingInContainer(
  container: HTMLElement | undefined,
  dirPath: string,
  loading: boolean,
): void {
  if (!container) return;
  const s = filesScaffolds.get(container);
  if (!s) return;
  if (loading) {
    s.uiState.loadingDirs.add(dirPath);
  } else {
    s.uiState.loadingDirs.delete(dirPath);
  }
}

export function isFilelistFileName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = name.slice(dot + 1).toLowerCase();
  return ext === 'f' || ext === 'fl' || ext === 'flist';
}

function getFileExtBadge(fileName: string): { label: string; cls: string } {
  const dot = fileName.lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  switch (ext) {
    case 'sv':
    case 'svh':
    case 'svi':
      return { label: 'SV', cls: 'vp-ext-sv' };
    case 'v':
    case 'vh':
    case 'vl':
      return { label: 'V', cls: 'vp-ext-v' };
    case 'vhd':
    case 'vhdl':
      return { label: 'VHD', cls: 'vp-ext-vhdl' };
    case 'f':
    case 'fl':
    case 'flist':
      return { label: 'F', cls: 'vp-ext-fl' };
    case 'sdc':
    case 'sgdc':
    case 'tcl':
    case 'upf':
      return { label: 'TCL', cls: 'vp-ext-tcl' };
    case 'py':
    case 'pyi':
      return { label: 'PY', cls: 'vp-ext-py' };
    case 'scala':
    case 'sc':
      return { label: 'SC', cls: 'vp-ext-scala' };
    case 'toml':
    case 'json':
    case 'yaml':
    case 'yml':
      return { label: 'CFG', cls: 'vp-ext-cfg' };
    default:
      return { label: 'TXT', cls: 'vp-ext-other' };
  }
}

function collectMatchingPaths(
  nodes: ReadonlyArray<FilesTreeNodeView>,
  needle: string,
  matched: Set<string>,
): boolean {
  let any = false;
  for (const node of nodes) {
    const selfMatch = node.name.toLowerCase().includes(needle);
    const childMatch = node.isDir ? collectMatchingPaths(node.children, needle, matched) : false;
    if (selfMatch || childMatch) {
      matched.add(node.path);
      any = true;
    }
  }
  return any;
}

export function flattenVisibleFilesTree(
  model: FilesTreeViewModel,
  uiState: Pick<FilesTreeUiState, 'expandedDirs' | 'loadingDirs' | 'externalExpanded' | 'filterText'>,
): FilesTreeFlatRow[] {
  const out: FilesTreeFlatRow[] = [];
  const needle = uiState.filterText.trim().toLowerCase();
  const matched = needle ? new Set<string>() : undefined;
  if (needle && matched) {
    collectMatchingPaths(model.tree, needle, matched);
  }

  const walk = (nodes: ReadonlyArray<FilesTreeNodeView>, depth: number): void => {
    for (const node of nodes) {
      if (matched && !matched.has(node.path)) continue;
      if (node.isDir) {
        const expanded = needle ? node.children.length > 0 : uiState.expandedDirs.has(node.path);
        const loading = uiState.loadingDirs.has(node.path);
        out.push({ kind: 'dir', depth, node, expanded, loading });
        if (expanded) {
          if (node.children.length > 0) {
            walk(node.children, depth + 1);
          } else if (loading) {
            out.push({ kind: 'loading', depth: depth + 1, parentPath: node.path });
          }
        }
      } else {
        out.push({ kind: 'file', depth, node });
      }
    }
  };

  walk(model.tree, 0);

  if (model.externalFiles.length > 0) {
    const matchingExt = needle
      ? model.externalFiles.filter((e) => e.displayName.toLowerCase().includes(needle))
      : model.externalFiles;
    if (matchingExt.length > 0 || !needle) {
      const extExpanded = needle ? matchingExt.length > 0 : uiState.externalExpanded;
      out.push({
        kind: 'external-header',
        depth: 0,
        label: model.fromFilelistLabel,
        count: matchingExt.length,
        expanded: extExpanded,
      });
      if (extExpanded) {
        for (const item of matchingExt) {
          out.push({ kind: 'external-file', depth: 1, item });
        }
      }
    }
  }

  return out;
}

function createRecycledTreeRow(scaffold: FilesPanelScaffold): RecycledTreeRow {
  const root = document.createElement('div');
  root.className = 'vp-tree-row';
  root.style.height = `${ROW_HEIGHT}px`;

  const caret = document.createElement('span');
  caret.className = 'vp-tree-caret';
  const badge = document.createElement('span');
  badge.className = 'vp-file-ext';
  const nameEl = document.createElement('span');
  nameEl.className = 'vp-tree-name';
  const vcsEl = document.createElement('span');
  vcsEl.className = 'vp-tree-vcs-badge';
  const diagEl = document.createElement('span');
  diagEl.className = 'vp-diag-dot';

  root.append(caret, badge, nameEl, vcsEl, diagEl);

  const rec: RecycledTreeRow = { root, caret, badge, nameEl, vcsEl, diagEl };

  root.addEventListener('click', () => {
    const row = rec.row;
    if (!row) return;
    if (row.kind === 'dir') {
      const p = row.node.path;
      scaffold.uiState.selectedPath = p;
      if (scaffold.uiState.expandedDirs.has(p)) {
        scaffold.uiState.expandedDirs.delete(p);
      } else {
        scaffold.uiState.expandedDirs.add(p);
        if (row.node.children.length === 0 && row.node.hasChildren !== false) {
          scaffold.callbacks.onExpandDir?.(p);
        }
      }
      rebuildAndPaintVisible(scaffold);
    } else if (row.kind === 'file') {
      scaffold.uiState.selectedPath = row.node.path;
      paintVisibleSlice(scaffold);
      scaffold.callbacks.onOpenFile(row.node.path);
    } else if (row.kind === 'external-header') {
      scaffold.uiState.externalExpanded = !scaffold.uiState.externalExpanded;
      rebuildAndPaintVisible(scaffold);
    } else if (row.kind === 'external-file') {
      scaffold.uiState.selectedPath = row.item.fullPath;
      paintVisibleSlice(scaffold);
      scaffold.callbacks.onOpenFile(row.item.fullPath);
    }
  });

  root.addEventListener('contextmenu', (ev) => {
    const row = rec.row;
    if (!row || row.kind === 'loading') return;
    ev.preventDefault();
    ev.stopPropagation();
    if (row.kind === 'dir' || row.kind === 'file') {
      scaffold.uiState.selectedPath = row.node.path;
      paintVisibleSlice(scaffold);
    } else if (row.kind === 'external-file') {
      scaffold.uiState.selectedPath = row.item.fullPath;
      paintVisibleSlice(scaffold);
    }
    scaffold.callbacks.onContextMenu?.({ x: ev.clientX, y: ev.clientY }, row);
  });

  return rec;
}

function paintVisibleSlice(s: FilesPanelScaffold): void {
  const total = s.flatRows.length;
  s.spacerEl.style.height = `${total * ROW_HEIGHT}px`;

  if (total === 0) {
    for (const rec of s.rowPool) {
      rec.row = undefined;
      rec.root.style.display = 'none';
    }
    return;
  }

  const viewportH =
    typeof s.scrollEl.clientHeight === 'number' && s.scrollEl.clientHeight > 0
      ? s.scrollEl.clientHeight
      : 520;
  const scrollTop = Math.max(0, s.scrollEl.scrollTop || 0);
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visibleCount = Math.ceil(viewportH / ROW_HEIGHT) + OVERSCAN * 2;
  const endIdx = Math.min(total, startIdx + visibleCount);
  const needed = endIdx - startIdx;

  s.rowsLayer.style.transform = `translateY(${startIdx * ROW_HEIGHT}px)`;

  while (s.rowPool.length < needed) {
    const rec = createRecycledTreeRow(s);
    s.rowPool.push(rec);
    s.rowsLayer.append(rec.root);
  }

  for (let i = 0; i < s.rowPool.length; i += 1) {
    const rec = s.rowPool[i]!;
    if (i >= needed) {
      rec.row = undefined;
      rec.root.style.display = 'none';
      continue;
    }
    const row = s.flatRows[startIdx + i]!;
    rec.row = row;
    rec.root.style.display = '';
    rec.root.style.paddingLeft = `${8 + row.depth * 14}px`;

    if (row.kind === 'dir') {
      const isSelected = s.uiState.selectedPath === row.node.path;
      rec.root.className = `vp-tree-row vp-tree-dir-row${row.node.inFilelist ? ' vp-in-filelist' : ''}${isSelected ? ' vp-tree-selected' : ''}`;
      rec.root.title = row.node.path;
      rec.caret.style.display = '';
      rec.caret.textContent = row.loading ? '…' : row.expanded ? '▾' : '▸';
      rec.badge.style.display = 'none';
      rec.nameEl.className = 'vp-tree-name vp-tree-dir-name';
      rec.nameEl.textContent = row.node.name;
      rec.vcsEl.style.display = 'none';
      applyDiagEl(rec.diagEl, row.node.diagnostic.dot, row.node.diagnostic.errorCount, row.node.diagnostic.warningCount);
    } else if (row.kind === 'file') {
      const isSelected = s.uiState.selectedPath === row.node.path;
      rec.root.className = `vp-tree-row${row.node.inFilelist ? ' vp-in-filelist' : ''}${isSelected ? ' vp-tree-selected' : ''}`;
      rec.root.title = row.node.path;
      rec.caret.style.display = 'none';
      const ext = getFileExtBadge(row.node.name);
      rec.badge.style.display = '';
      rec.badge.className = `vp-file-ext ${ext.cls}`;
      rec.badge.textContent = ext.label;
      rec.nameEl.className = 'vp-tree-name';
      rec.nameEl.textContent = row.node.name;
      if (row.node.vcsBadge) {
        rec.vcsEl.style.display = '';
        rec.vcsEl.textContent = row.node.vcsBadge;
        rec.vcsEl.title = `VCS: ${row.node.vcsBadge}`;
      } else {
        rec.vcsEl.style.display = 'none';
      }
      applyDiagEl(rec.diagEl, row.node.diagnostic.dot, row.node.diagnostic.errorCount, row.node.diagnostic.warningCount);
    } else if (row.kind === 'loading') {
      rec.root.className = 'vp-tree-row vp-tree-loading-row';
      rec.root.title = '';
      rec.caret.style.display = 'none';
      rec.badge.style.display = 'none';
      rec.nameEl.className = 'vp-tree-name vp-tree-muted';
      rec.nameEl.textContent = 'Loading…';
      rec.vcsEl.style.display = 'none';
      rec.diagEl.style.display = 'none';
    } else if (row.kind === 'external-header') {
      rec.root.className = 'vp-tree-row vp-tree-ext-header';
      rec.root.title = 'Source files referenced by filelists outside workspace root';
      rec.caret.style.display = '';
      rec.caret.textContent = row.expanded ? '▾' : '▸';
      rec.badge.style.display = 'none';
      rec.nameEl.className = 'vp-tree-name vp-tree-dir-name';
      rec.nameEl.textContent = row.label;
      rec.vcsEl.style.display = 'none';
      rec.diagEl.style.display = 'none';
    } else {
      const isSelected = s.uiState.selectedPath === row.item.fullPath;
      rec.root.className = `vp-tree-row vp-in-filelist${isSelected ? ' vp-tree-selected' : ''}`;
      rec.root.title = row.item.fullPath;
      rec.caret.style.display = 'none';
      const ext = getFileExtBadge(row.item.displayName);
      rec.badge.style.display = '';
      rec.badge.className = `vp-file-ext ${ext.cls}`;
      rec.badge.textContent = ext.label;
      rec.nameEl.className = 'vp-tree-name';
      rec.nameEl.textContent = row.item.displayName;
      rec.vcsEl.style.display = 'none';
      applyDiagEl(rec.diagEl, row.item.diagnostic.dot, row.item.diagnostic.errorCount, row.item.diagnostic.warningCount);
    }
  }
}

function applyDiagEl(
  el: HTMLElement,
  dot: 'error' | 'warning' | 'clean',
  err: number,
  warn: number,
): void {
  if (dot === 'clean') {
    el.style.display = 'none';
    return;
  }
  el.style.display = '';
  el.className = `vp-diag-dot vp-diag-${dot}`;
  el.title = `${err} error(s), ${warn} warning(s)`;
  el.textContent = dot === 'error' ? `● ${err}` : `▲ ${warn}`;
}

function rebuildAndPaintVisible(s: FilesPanelScaffold): void {
  if (!s.model) return;
  s.flatRows = flattenVisibleFilesTree(s.model, s.uiState);
  const hasRoot = Boolean(s.model.rootDir);
  s.emptyEl.style.display = !hasRoot || s.flatRows.length === 0 ? '' : 'none';
  if (!hasRoot) {
    s.emptyEl.textContent = 'Click Open Folder… in the toolbar to open an RTL workspace.';
  } else if (s.flatRows.length === 0) {
    s.emptyEl.textContent = s.uiState.filterText.trim()
      ? 'No files match the current filter.'
      : 'Workspace directory is empty.';
  }
  s.scrollEl.style.display = s.flatRows.length > 0 ? '' : 'none';
  paintVisibleSlice(s);
}

function renderInlinePrompt(s: FilesPanelScaffold): void {
  const prompt = s.uiState.inlinePrompt;
  const key = prompt ? `${prompt.mode}:${prompt.targetPath}:${prompt.initialValue ?? ''}` : '';
  if (s.promptKey === key) return;
  s.promptKey = key;
  s.promptSlot.innerHTML = '';

  if (!prompt) {
    s.promptSlot.hidden = true;
    return;
  }
  s.promptSlot.hidden = false;

  const form = document.createElement('form');
  form.className = 'vp-files-inline-prompt';
  const lbl = document.createElement('div');
  lbl.className = 'vp-files-prompt-label';
  lbl.textContent = prompt.label;
  form.append(lbl);

  let input: HTMLInputElement | undefined;
  if (prompt.mode !== 'delete') {
    input = document.createElement('input');
    input.type = 'text';
    input.className = 'vp-input';
    input.value = prompt.initialValue ?? '';
    form.append(input);
  }

  const actions = document.createElement('div');
  actions.className = 'vp-files-prompt-actions';
  const okBtn = document.createElement('button');
  okBtn.type = 'submit';
  okBtn.className = prompt.mode === 'delete' ? 'vp-btn vp-btn-sm vp-btn-danger' : 'vp-btn vp-btn-sm vp-btn-primary';
  okBtn.textContent = prompt.mode === 'delete' ? 'Delete' : 'OK';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'vp-btn vp-btn-sm';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => {
    s.uiState.inlinePrompt = undefined;
    renderInlinePrompt(s);
  });
  actions.append(okBtn, cancelBtn);
  form.append(actions);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const val = input?.value.trim() ?? '';
    if (prompt.mode !== 'delete' && !val) return;
    s.uiState.inlinePrompt = undefined;
    renderInlinePrompt(s);
    try {
      if (prompt.mode === 'new-file') {
        await s.callbacks.onCreateFile?.(prompt.targetPath, val);
      } else if (prompt.mode === 'new-folder') {
        await s.callbacks.onCreateFolder?.(prompt.targetPath, val);
      } else if (prompt.mode === 'rename') {
        await s.callbacks.onRenamePath?.(prompt.targetPath, val);
      } else if (prompt.mode === 'delete') {
        await s.callbacks.onDeletePath?.(prompt.targetPath);
      }
      s.uiState.statusMessage = undefined;
    } catch (err) {
      s.uiState.statusMessage = err instanceof Error ? err.message : String(err);
    }
    s.statusEl.textContent = s.uiState.statusMessage ?? '';
    s.statusEl.hidden = !s.uiState.statusMessage;
  });

  form.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      s.uiState.inlinePrompt = undefined;
      renderInlinePrompt(s);
    }
  });

  s.promptSlot.append(form);
  if (input) {
    input.focus?.();
    input.select?.();
  } else {
    okBtn.focus?.();
  }
}

function resolveBaseDirForNew(s: FilesPanelScaffold): string {
  const root = s.model?.rootDir ?? '';
  if (!s.uiState.selectedPath || !root) return root;
  const hit = s.flatRows.find(
    (r) =>
      (r.kind === 'dir' && r.node.path === s.uiState.selectedPath) ||
      (r.kind === 'file' && r.node.path === s.uiState.selectedPath),
  );
  if (hit?.kind === 'dir') return hit.node.path;
  if (hit?.kind === 'file') {
    const slash = hit.node.path.lastIndexOf('/');
    return slash > 0 ? hit.node.path.slice(0, slash) : root;
  }
  return root;
}

function ensureFilesScaffold(
  container: HTMLElement,
  callbacks: FilesPanelCallbacks,
): FilesPanelScaffold {
  const existing = filesScaffolds.get(container);
  if (existing && existing.root.parentNode === container) {
    existing.callbacks = callbacks;
    return existing;
  }

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-workspace-files';
  root.tabIndex = -1;

  const header = document.createElement('div');
  header.className = 'vp-panel-header';
  const titleEl = document.createElement('span');
  titleEl.className = 'vp-panel-header-title';

  const headerActions = document.createElement('div');
  headerActions.className = 'vp-files-header-actions';

  const newFileBtn = document.createElement('button');
  newFileBtn.type = 'button';
  newFileBtn.className = 'vp-btn vp-btn-sm';
  newFileBtn.textContent = '+F';
  newFileBtn.title = 'New File (Ctrl+N)';

  const newDirBtn = document.createElement('button');
  newDirBtn.type = 'button';
  newDirBtn.className = 'vp-btn vp-btn-sm';
  newDirBtn.textContent = '+D';
  newDirBtn.title = 'New Folder (Ctrl+Shift+N)';

  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'vp-btn vp-btn-sm';
  collapseBtn.textContent = 'Collapse';
  collapseBtn.title = 'Collapse All Folders';

  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'vp-btn vp-btn-sm';
  reloadBtn.textContent = 'Reload';
  reloadBtn.title = 'Refresh Files (F5)';

  headerActions.append(newFileBtn, newDirBtn, collapseBtn, reloadBtn);
  header.append(titleEl, headerActions);

  const filterBar = document.createElement('div');
  filterBar.className = 'vp-files-filter-bar';
  const filterInput = document.createElement('input');
  filterInput.type = 'text';
  filterInput.className = 'vp-files-filter-input';
  filterInput.placeholder = 'Filter files...';
  const filterClearBtn = document.createElement('button');
  filterClearBtn.type = 'button';
  filterClearBtn.className = 'vp-btn vp-btn-sm vp-files-filter-clear';
  filterClearBtn.textContent = '×';
  filterClearBtn.title = 'Clear filter';
  filterClearBtn.hidden = true;
  filterBar.append(filterInput, filterClearBtn);

  const promptSlot = document.createElement('div');
  promptSlot.className = 'vp-files-prompt-slot';
  promptSlot.hidden = true;

  const statusEl = document.createElement('div');
  statusEl.className = 'vp-files-status-error';
  statusEl.setAttribute('role', 'alert');
  statusEl.hidden = true;

  const emptyEl = document.createElement('div');
  emptyEl.className = 'vp-empty-state';

  const scrollEl = document.createElement('div');
  scrollEl.className = 'vp-files-scroll';

  const spacerEl = document.createElement('div');
  spacerEl.className = 'vp-files-spacer';
  spacerEl.style.position = 'relative';

  const rowsLayer = document.createElement('div');
  rowsLayer.className = 'vp-files-rows-layer';
  rowsLayer.style.position = 'absolute';
  rowsLayer.style.top = '0';
  rowsLayer.style.left = '0';
  rowsLayer.style.right = '0';

  spacerEl.append(rowsLayer);
  scrollEl.append(spacerEl);
  root.append(header, filterBar, promptSlot, statusEl, emptyEl, scrollEl);
  container.append(root);

  let resizeObserver: { disconnect(): void } | undefined;
  const scaffold: FilesPanelScaffold = {
    root,
    titleEl,
    newFileBtn,
    newDirBtn,
    collapseBtn,
    reloadBtn,
    filterBar,
    filterInput,
    filterClearBtn,
    promptSlot,
    statusEl,
    emptyEl,
    scrollEl,
    spacerEl,
    rowsLayer,
    rowPool: [],
    get resizeObserver() {
      return resizeObserver;
    },
    uiState: {
      rootDir: '',
      expandedDirs: new Set<string>(),
      loadingDirs: new Set<string>(),
      externalExpanded: false,
      filterText: '',
    },
    flatRows: [],
    callbacks,
  };

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => paintVisibleSlice(scaffold));
    ro.observe(scrollEl);
    resizeObserver = ro;
  }

  scrollEl.addEventListener('scroll', () => paintVisibleSlice(scaffold));
  scrollEl.addEventListener('contextmenu', (ev) => {
    if (ev.defaultPrevented) return;
    ev.preventDefault();
    scaffold.callbacks.onContextMenu?.({ x: ev.clientX, y: ev.clientY }, undefined);
  });

  reloadBtn.addEventListener('click', () => scaffold.callbacks.onReload());
  collapseBtn.addEventListener('click', () => collapseAllFilesInContainer(container));
  newFileBtn.addEventListener('click', () => {
    const base = resolveBaseDirForNew(scaffold);
    if (!base) return;
    requestFilesInlinePrompt(container, {
      mode: 'new-file',
      targetPath: base,
      label: `New file in ${base.split('/').pop() || base}:`,
      initialValue: 'untitled.sv',
    });
  });
  newDirBtn.addEventListener('click', () => {
    const base = resolveBaseDirForNew(scaffold);
    if (!base) return;
    requestFilesInlinePrompt(container, {
      mode: 'new-folder',
      targetPath: base,
      label: `New folder in ${base.split('/').pop() || base}:`,
      initialValue: 'new_folder',
    });
  });

  filterInput.addEventListener('input', () => {
    scaffold.filterClearBtn.hidden = filterInput.value.length === 0;
    if (scaffold.filterTimer) clearTimeout(scaffold.filterTimer);
    scaffold.filterTimer = setTimeout(() => {
      scaffold.uiState.filterText = filterInput.value;
      scaffold.scrollEl.scrollTop = 0;
      rebuildAndPaintVisible(scaffold);
    }, 100);
  });

  filterClearBtn.addEventListener('click', () => {
    clearFilesFilterInContainer(container);
    filterInput.focus?.();
  });

  root.addEventListener('keydown', (ev) => {
    if (scaffold.callbacks.readOnly || ev.target instanceof HTMLInputElement) return;
    if (ev.key === 'F5') {
      ev.preventDefault();
      scaffold.callbacks.onReload();
    } else if (ev.key === 'F2' && scaffold.uiState.selectedPath && scaffold.uiState.selectedPath !== scaffold.model?.rootDir) {
      ev.preventDefault();
      const baseName = scaffold.uiState.selectedPath.split('/').pop() ?? '';
      requestFilesInlinePrompt(container, {
        mode: 'rename',
        targetPath: scaffold.uiState.selectedPath,
        label: `Rename '${baseName}':`,
        initialValue: baseName,
      });
    } else if (ev.key === 'Delete' && scaffold.uiState.selectedPath && scaffold.uiState.selectedPath !== scaffold.model?.rootDir) {
      ev.preventDefault();
      const baseName = scaffold.uiState.selectedPath.split('/').pop() ?? '';
      requestFilesInlinePrompt(container, {
        mode: 'delete',
        targetPath: scaffold.uiState.selectedPath,
        label: `Delete '${baseName}' permanently?`,
      });
    }
  });

  filesScaffolds.set(container, scaffold);
  return scaffold;
}

/**
 * Renders the virtualized, lazy-expanded `Files` Dockview panel with persistent DOM scaffold
 * (O(visibleRows) DOM nodes, default collapsed depth 1, Collapse All, CRUD, and right-click menus).
 */
export function renderFilesPanel(
  container: HTMLElement,
  model: FilesTreeViewModel,
  callbacks: FilesPanelCallbacks,
): void {
  const s = ensureFilesScaffold(container, callbacks);

  // Reset expansion state cleanly when switching to a different workspace root.
  if (s.uiState.rootDir !== model.rootDir) {
    s.uiState.rootDir = model.rootDir;
    resetFilesFilter(s);
    s.uiState.statusMessage = undefined;
    s.uiState.expandedDirs.clear();
    s.uiState.loadingDirs.clear();
    s.uiState.selectedPath = undefined;
    s.uiState.inlinePrompt = undefined;
    s.uiState.externalExpanded = model.externalFiles.length > 0 && model.externalFiles.length <= 20;
    s.scrollEl.scrollTop = 0;
  }

  s.model = model;
  const dirName = model.rootDir ? (model.rootDir.split('/').filter(Boolean).pop() ?? model.rootDir) : '';
  const summary = callbacks.readOnly ? 'loading project…' : `${model.filelistCount} in project`;
  s.titleEl.textContent = model.rootDir
    ? `${dirName} (${summary})`
    : 'No workspace open';
  s.titleEl.title = model.rootDir || '';

  const hasWorkspace = Boolean(model.rootDir);
  s.reloadBtn.disabled = Boolean(callbacks.readOnly);
  s.newFileBtn.disabled = !hasWorkspace || Boolean(callbacks.readOnly);
  s.newDirBtn.disabled = !hasWorkspace || Boolean(callbacks.readOnly);
  s.collapseBtn.disabled = !hasWorkspace;
  s.filterBar.style.display = hasWorkspace ? '' : 'none';
  s.statusEl.textContent = s.uiState.statusMessage ?? '';
  s.statusEl.hidden = !s.uiState.statusMessage;

  renderInlinePrompt(s);
  rebuildAndPaintVisible(s);
}

// ---------------- Project Panel (Multi-Filelist Manager + Variables + Targets) ----------------

interface ProjectUiState {
  scope: WorkspaceFilelistScope;
  showPathInput: boolean;
  showVarsEditor: boolean;
  statusMessage?: string;
  statusError?: string;
}

const projectUiByContainer = new WeakMap<HTMLElement, ProjectUiState>();

function getProjectUiState(container: HTMLElement): ProjectUiState {
  let state = projectUiByContainer.get(container);
  if (!state) {
    state = { scope: 'project', showPathInput: false, showVarsEditor: false };
    projectUiByContainer.set(container, state);
  }
  return state;
}

function displayRelative(rootDir: string, fullPath: string): string {
  const prefix = rootDir.endsWith('/') ? rootDir : `${rootDir}/`;
  return fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : fullPath;
}

/**
 * Renders the `Project` Dockview panel with target selector, multi-filelist manager
 * (`+ Import Filelist…`, ordered `Filelists (N)` list with reorder/remove/open/context menu),
 * editable project variables, metadata, LibDB/Constraints Hot-Reload, and diagnostics.
 */
export function renderProjectPanel(
  container: HTMLElement,
  model: ProjectPanelViewModel,
  callbacks: ProjectPanelCallbacks,
): void {
  const ui = getProjectUiState(container);
  const rerender = () => renderProjectPanel(container, model, callbacks);

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-workspace-project';

  if (!model.hasWorkspace) {
    const empty = document.createElement('div');
    empty.className = 'vp-project-empty';
    const p = document.createElement('p');
    p.textContent = 'Open a workspace folder or vplatform.toml to inspect targets and import filelists.';
    empty.append(p);
    if (callbacks.onOpenFolder) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'vp-btn vp-btn-primary';
      openBtn.textContent = 'Open Workspace Folder…';
      openBtn.addEventListener('click', () => callbacks.onOpenFolder?.());
      empty.append(openBtn);
    }
    root.append(empty);
    container.append(root);
    return;
  }

  // Top bar: Target selector + primary Import Filelist button + Reload.
  const targetBar = document.createElement('div');
  targetBar.className = 'vp-target-bar';
  const select = document.createElement('select');
  for (const t of model.targets) {
    const opt = document.createElement('option');
    opt.value = t.name;
    opt.textContent = `${t.name} [${t.kind}]`;
    opt.selected = t.name === model.targetName;
    select.append(opt);
  }
  const targetError = document.createElement('div');
  targetError.className = 'vp-target-error';
  targetError.setAttribute('role', 'alert');
  targetError.hidden = true;
  select.addEventListener('change', async () => {
    select.disabled = true;
    targetError.hidden = true;
    try {
      await callbacks.onSwitchTarget(select.value);
    } catch (err) {
      select.value = model.targetName;
      targetError.textContent = err instanceof Error ? err.message : String(err);
      targetError.hidden = false;
    } finally {
      select.disabled = false;
    }
  });
  const topImportBtn = document.createElement('button');
  topImportBtn.type = 'button';
  topImportBtn.className = 'vp-btn vp-btn-primary vp-btn-sm';
  topImportBtn.textContent = '+ Import Filelist…';
  topImportBtn.title = 'Import one or multiple .f / .F filelists into the project';
  topImportBtn.addEventListener('click', () => {
    if (callbacks.onPromptImportFilelists) {
      callbacks.onPromptImportFilelists(ui.scope);
    } else {
      ui.showPathInput = true;
      rerender();
    }
  });
  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'vp-btn vp-btn-sm';
  reloadBtn.textContent = 'Reload';
  reloadBtn.addEventListener('click', () => callbacks.onReload());
  targetBar.append(select, topImportBtn, reloadBtn);
  root.append(targetBar, targetError);
  if (callbacks.onProjectSettings) {
    const settings = document.createElement('button');
    settings.type = 'button';
    settings.className = 'vp-btn vp-btn-sm';
    settings.textContent = 'Project Settings & Libraries…';
    settings.addEventListener('click', callbacks.onProjectSettings);
    root.append(settings);
  }

  // ---------------- Dedicated Multi-Filelist Management Card ----------------
  const flCard = document.createElement('section');
  flCard.className = 'vp-project-card vp-filelists-card';

  const flHeader = document.createElement('div');
  flHeader.className = 'vp-project-card-header';
  const flTitle = document.createElement('strong');
  const scopedRows = buildScopedFilelistRows(model);
  flTitle.textContent = `Filelists (${scopedRows.length})`;

  const flControls = document.createElement('div');
  flControls.className = 'vp-project-card-actions';

  const scopeSel = document.createElement('select');
  scopeSel.className = 'vp-scope-select';
  scopeSel.title = 'Choose whether imported filelists apply to the shared [project] or only the active target';
  const optProj = document.createElement('option');
  optProj.value = 'project';
  optProj.textContent = 'Scope: Project';
  optProj.selected = ui.scope === 'project';
  const optTarget = document.createElement('option');
  optTarget.value = 'target';
  optTarget.textContent = `Scope: ${model.targetName}`;
  optTarget.selected = ui.scope === 'target';
  scopeSel.append(optProj, optTarget);
  scopeSel.addEventListener('change', () => {
    ui.scope = scopeSel.value === 'target' ? 'target' : 'project';
    rerender();
  });

  const addPathToggle = document.createElement('button');
  addPathToggle.type = 'button';
  addPathToggle.className = 'vp-btn vp-btn-sm';
  addPathToggle.textContent = ui.showPathInput ? 'Hide Input' : '+ Add Path';
  addPathToggle.title = 'Enter one or multiple filelist paths directly (newline-separated)';
  addPathToggle.addEventListener('click', () => {
    ui.showPathInput = !ui.showPathInput;
    rerender();
  });

  flControls.append(scopeSel, addPathToggle);
  flHeader.append(flTitle, flControls);
  flCard.append(flHeader);

  if (ui.showPathInput) {
    const pathForm = document.createElement('form');
    pathForm.className = 'vp-filelist-add-form';
    const area = document.createElement('textarea');
    area.className = 'vp-input vp-filelist-paths-input';
    area.rows = 3;
    area.placeholder = 'Enter one or more filelist paths (one per line):\nrtl/core.f\nsim/tb.f';
    const formBtns = document.createElement('div');
    formBtns.className = 'vp-files-prompt-actions';
    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'vp-btn vp-btn-sm vp-btn-primary';
    submitBtn.textContent = 'Import Paths';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'vp-btn vp-btn-sm';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => {
      ui.showPathInput = false;
      rerender();
    });
    formBtns.append(submitBtn, cancelBtn);
    pathForm.append(area, formBtns);
    pathForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const paths = area.value
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (paths.length === 0) return;
      ui.statusError = undefined;
      try {
        await callbacks.onImportFilelistPaths?.(paths, ui.scope);
        ui.showPathInput = false;
        ui.statusMessage = `Imported ${paths.length} filelist(s).`;
      } catch (err) {
        ui.statusError = err instanceof Error ? err.message : String(err);
      }
      rerender();
    });
    flCard.append(pathForm);
  }

  if (ui.statusError) {
    const errDiv = document.createElement('div');
    errDiv.className = 'vp-target-error';
    errDiv.textContent = ui.statusError;
    flCard.append(errDiv);
  } else if (ui.statusMessage) {
    const msgDiv = document.createElement('div');
    msgDiv.className = 'vp-project-note';
    msgDiv.textContent = ui.statusMessage;
    flCard.append(msgDiv);
  }

  if (scopedRows.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'vp-project-empty-hint';
    hint.textContent =
      'No filelists loaded yet. Click "+ Import Filelist…" to select one or multiple .f / .F files, or right-click any .f file in Files.';
    flCard.append(hint);
  } else {
    const ul = document.createElement('ul');
    ul.className = 'vp-filelist-items';
    scopedRows.forEach((row, idx) => {
      const flPath = row.path;
      const li = document.createElement('li');
      li.className = 'vp-filelist-row';
      li.title = `${flPath} (${row.scopeLabel})`;

      const idxSpan = document.createElement('span');
      idxSpan.className = 'vp-filelist-idx';
      idxSpan.textContent = `${idx + 1}.`;

      const scopeTag = document.createElement('span');
      scopeTag.className = `vp-filelist-scope-badge${row.scope === 'target' ? ' vp-filelist-scope-target' : ''}`;
      scopeTag.textContent = row.scopeLabel;
      scopeTag.title =
        row.scope === 'target'
          ? `Configured under [targets.${model.targetName}]`
          : row.scopeLabel === 'Auto'
            ? 'Auto-discovered top-level filelist'
            : 'Configured under shared [project]';

      const nameBtn = document.createElement('button');
      nameBtn.type = 'button';
      nameBtn.className = 'vp-filelist-name';
      nameBtn.textContent = displayRelative(model.rootDir, flPath);
      nameBtn.title = `Open ${flPath}`;
      nameBtn.addEventListener('click', () => callbacks.onOpenFile?.(flPath));

      const rowBtns = document.createElement('span');
      rowBtns.className = 'vp-filelist-row-actions';

      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'vp-btn vp-btn-sm';
      upBtn.textContent = '↑';
      upBtn.title = `Move filelist up within ${row.scopeLabel} scope`;
      upBtn.disabled = row.indexInScope === 0;
      upBtn.addEventListener('click', async () => {
        const reordered = reorderScopedFilelist(row, -1);
        if (!reordered) return;
        try {
          await callbacks.onSetFilelists?.(reordered.nextPaths, reordered.scope);
        } catch (err) {
          ui.statusError = err instanceof Error ? err.message : String(err);
          rerender();
        }
      });

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'vp-btn vp-btn-sm';
      downBtn.textContent = '↓';
      downBtn.title = `Move filelist down within ${row.scopeLabel} scope`;
      downBtn.disabled = row.indexInScope === row.scopeList.length - 1;
      downBtn.addEventListener('click', async () => {
        const reordered = reorderScopedFilelist(row, 1);
        if (!reordered) return;
        try {
          await callbacks.onSetFilelists?.(reordered.nextPaths, reordered.scope);
        } catch (err) {
          ui.statusError = err instanceof Error ? err.message : String(err);
          rerender();
        }
      });

      const remBtn = document.createElement('button');
      remBtn.type = 'button';
      remBtn.className = 'vp-btn vp-btn-sm';
      remBtn.textContent = '×';
      remBtn.title = `Remove filelist from ${row.scopeLabel} scope`;
      remBtn.addEventListener('click', async () => {
        try {
          await callbacks.onRemoveFilelist?.(flPath, row.scope);
          ui.statusError = undefined;
        } catch (err) {
          ui.statusError = err instanceof Error ? err.message : String(err);
          rerender();
        }
      });

      li.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        callbacks.onFilelistContextMenu?.({ x: ev.clientX, y: ev.clientY }, row);
      });

      rowBtns.append(upBtn, downBtn, remBtn);
      li.append(idxSpan, scopeTag, nameBtn, rowBtns);
      ul.append(li);
    });
    flCard.append(ul);
  }
  root.append(flCard);

  // Batch Missing Variables resolver banner (one form resolves all unresolved vars at once).
  if (model.missingVariables.length > 0) {
    const form = document.createElement('form');
    form.className = 'vp-missing-vars-banner';
    const heading = document.createElement('strong');
    heading.textContent = `Missing Filelist Variables (${model.missingVariables.length})`;
    form.append(heading);

    const inputs = new Map<string, HTMLInputElement>();
    for (const varName of model.missingVariables) {
      const row = document.createElement('label');
      row.className = 'vp-missing-var-row';
      row.textContent = `${varName}: `;
      const input = document.createElement('input');
      input.name = varName;
      input.placeholder = `Value for $${varName}`;
      inputs.set(varName, input);
      row.append(input);
      form.append(row);
    }

    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.textContent = 'Apply Variables';
    form.append(submit);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const resolved: Record<string, string> = {};
      for (const [name, input] of inputs) {
        const val = input.value.trim();
        if (val.length > 0) resolved[name] = val;
      }
      if (Object.keys(resolved).length > 0) {
        callbacks.onResolveMissingVariables(resolved);
      }
    });
    root.append(form);
  }

  // Project Variables Card (always accessible for editing $PROJ_ROOT / $IP_ROOT, matching VEdit).
  const varEntries = Object.entries(model.variables);
  const varsCard = document.createElement('section');
  varsCard.className = 'vp-project-card';
  const varsHeader = document.createElement('div');
  varsHeader.className = 'vp-project-card-header';
  const varsTitle = document.createElement('strong');
  varsTitle.textContent = `Variables (${varEntries.length})`;
  const editVarsBtn = document.createElement('button');
  editVarsBtn.type = 'button';
  editVarsBtn.className = 'vp-btn vp-btn-sm';
  editVarsBtn.textContent = ui.showVarsEditor ? 'Done' : 'Edit Variables…';
  editVarsBtn.addEventListener('click', () => {
    ui.showVarsEditor = !ui.showVarsEditor;
    rerender();
  });
  varsHeader.append(varsTitle, editVarsBtn);
  varsCard.append(varsHeader);

  if (varEntries.length > 0) {
    const vList = document.createElement('ul');
    vList.className = 'vp-filelist-items';
    for (const [k, v] of varEntries) {
      const li = document.createElement('li');
      li.className = 'vp-filelist-row';
      const txt = document.createElement('span');
      txt.className = 'vp-filelist-name';
      txt.textContent = `${k} = ${v}`;
      li.append(txt);
      if (ui.showVarsEditor) {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'vp-btn vp-btn-sm';
        del.textContent = '×';
        del.title = `Clear ${k}`;
        del.addEventListener('click', () => callbacks.onResolveMissingVariables({ [k]: '' }));
        li.append(del);
      }
      vList.append(li);
    }
    varsCard.append(vList);
  }
  if (ui.showVarsEditor) {
    const addVarForm = document.createElement('form');
    addVarForm.className = 'vp-var-add-form';
    const kIn = document.createElement('input');
    kIn.placeholder = 'VAR_NAME';
    const vIn = document.createElement('input');
    vIn.placeholder = '/path/or/value';
    const addBtn = document.createElement('button');
    addBtn.type = 'submit';
    addBtn.className = 'vp-btn vp-btn-sm vp-btn-primary';
    addBtn.textContent = 'Set';
    addVarForm.append(kIn, vIn, addBtn);
    addVarForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const k = kIn.value.trim();
      const v = vIn.value.trim();
      if (!k || !v) return;
      callbacks.onResolveMissingVariables({ [k]: v });
    });
    varsCard.append(addVarForm);
  }
  root.append(varsCard);

  const meta = document.createElement('dl');
  meta.className = 'vp-project-meta';
  const rows: Array<[string, string]> = [
    ['Root', model.rootDir],
    ['Top Module', model.topModule],
    ['Sources', `${model.sourceCount} (${model.externalCount} external IP)`],
    ['Defines', model.defines.join(', ') || '(none)'],
    ['Include Dirs', String(model.includeDirs.length)],
    ['LibDBs / Constraints', `${model.libdbPaths.length} / ${model.constraintPaths.length}`],
    ['Generators / Verification', `${model.generators.length} / ${model.verification.length}`],
  ];
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    meta.append(dt, dd);
  }
  root.append(meta);

  // LibDB & Constraint Hot-Reload Panel section (M2-T2).
  const libConstraintAssets = model.watchedAssets.filter(
    (a) => a.kind === 'libdb' || a.kind === 'constraint' || a.kind === 'policy' || a.kind === 'waiver',
  );
  const hotSection = document.createElement('div');
  hotSection.className = 'vp-hotreload-panel';
  const hotHeader = document.createElement('div');
  hotHeader.className = 'vp-hotreload-header';
  const hotTitle = document.createElement('strong');
  hotTitle.textContent = `LibDB & Constraints Hot-Reload (${libConstraintAssets.length})`;
  const hotBtn = document.createElement('button');
  hotBtn.type = 'button';
  hotBtn.textContent = 'Hot-Reload Now';
  hotBtn.addEventListener('click', () => callbacks.onCheckHotReload?.());
  const autoLabel = document.createElement('label');
  const autoBox = document.createElement('input');
  autoBox.type = 'checkbox';
  autoBox.checked = model.autoHotReloadEnabled;
  autoBox.addEventListener('change', () => callbacks.onToggleAutoHotReload?.(autoBox.checked));
  autoLabel.append(autoBox, ' Auto-Watch');
  hotHeader.append(hotTitle, hotBtn, autoLabel);
  hotSection.append(hotHeader);

  if (libConstraintAssets.length > 0) {
    const ul = document.createElement('ul');
    ul.className = 'vp-hotreload-list';
    for (const asset of libConstraintAssets) {
      const li = document.createElement('li');
      const shortName = asset.path.split('/').pop() ?? asset.path;
      li.title = asset.path;
      li.textContent = `${asset.exists ? '✓' : '⚠'} [${asset.kind}] ${shortName} (${asset.sizeBytes} B)`;
      ul.append(li);
    }
    hotSection.append(ul);
  }
  if (model.lastHotReloadChanges.length > 0) {
    const banner = document.createElement('div');
    banner.className = 'vp-hotreload-banner';
    banner.textContent = `Last reload: ${model.lastHotReloadChanges
      .map((c) => `${c.change} [${c.kind}] ${c.path.split('/').pop() ?? c.path}`)
      .join(', ')}`;
    hotSection.append(banner);
  }
  root.append(hotSection);

  if (model.diagnostics.length > 0) {
    const diagList = document.createElement('ul');
    diagList.className = 'vp-filelist-diags';
    for (const d of model.diagnostics) {
      const li = document.createElement('li');
      li.textContent = `[${d.code}] ${d.file}:${d.line} — ${d.message}`;
      diagList.append(li);
    }
    root.append(diagList);
  }

  if (model.toolchainStatuses.length > 0) {
    const tcList = document.createElement('ul');
    tcList.className = 'vp-toolchain-list';
    for (const item of model.toolchainStatuses) {
      const li = document.createElement('li');
      li.textContent = `${item.available ? '✓' : '⚠'} ${item.tool} [${item.source}] ${item.note}`;
      tcList.append(li);
    }
    root.append(tcList);
  }

  container.append(root);
}
