import type {
  FilesTreeNodeView,
  FilesTreeViewModel,
  ProjectPanelViewModel,
} from './treeModel.js';

export interface FilesPanelCallbacks {
  onOpenFile(filePath: string): void;
  onReload(): void;
}

export interface ProjectPanelCallbacks {
  onSwitchTarget(targetName: string): Promise<unknown>;
  onReload(): void;
  onResolveMissingVariables(values: Record<string, string>): void;
  onCheckHotReload?(): void;
  onToggleAutoHotReload?(enabled: boolean): void;
}

interface FilesTreeUiState {
  readonly collapsedDirs: Set<string>;
  filterText: string;
  selectedPath?: string;
}

const filesUiStateByContainer = new WeakMap<HTMLElement, FilesTreeUiState>();

function getFilesUiState(container: HTMLElement): FilesTreeUiState {
  let state = filesUiStateByContainer.get(container);
  if (!state) {
    state = { collapsedDirs: new Set<string>(), filterText: '' };
    filesUiStateByContainer.set(container, state);
  }
  return state;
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

function createSeverityBadge(dot: 'error' | 'warning' | 'clean', err: number, warn: number): HTMLElement | null {
  if (dot === 'clean') return null;
  const badge = document.createElement('span');
  badge.className = `vp-diag-dot vp-diag-${dot}`;
  badge.title = `${err} error(s), ${warn} warning(s)`;
  badge.textContent = dot === 'error' ? `● ${err}` : `▲ ${warn}`;
  return badge;
}

function nodeMatchesFilter(node: FilesTreeNodeView, needle: string): boolean {
  if (!needle) return true;
  if (node.name.toLowerCase().includes(needle)) return true;
  if (node.isDir) {
    return node.children.some((ch) => nodeMatchesFilter(ch, needle));
  }
  return false;
}

function renderTreeNodes(
  nodes: ReadonlyArray<FilesTreeNodeView>,
  depth: number,
  uiState: FilesTreeUiState,
  callbacks: FilesPanelCallbacks,
  rerender: () => void,
): HTMLElement {
  const ul = document.createElement('ul');
  ul.className = 'vp-files-list';
  const needle = uiState.filterText.trim().toLowerCase();

  for (const node of nodes) {
    if (!nodeMatchesFilter(node, needle)) continue;

    const li = document.createElement('li');
    li.className = node.isDir ? 'vp-tree-dir' : 'vp-tree-file';

    const row = document.createElement('div');
    const isSelected = !node.isDir && uiState.selectedPath === node.path;
    row.className = `vp-tree-row${node.inFilelist ? ' vp-in-filelist' : ''}${isSelected ? ' vp-tree-selected' : ''}`;
    row.style.paddingLeft = `${8 + depth * 14}px`;
    row.title = node.path;

    const isCollapsed = node.isDir && !needle && uiState.collapsedDirs.has(node.path);

    if (node.isDir) {
      const caret = document.createElement('span');
      caret.className = 'vp-tree-caret';
      caret.textContent = isCollapsed ? '▸' : '▾';
      const label = document.createElement('span');
      label.className = 'vp-tree-name vp-tree-dir-name';
      label.textContent = node.name;
      row.append(caret, label);
      row.addEventListener('click', () => {
        if (uiState.collapsedDirs.has(node.path)) {
          uiState.collapsedDirs.delete(node.path);
        } else {
          uiState.collapsedDirs.add(node.path);
        }
        rerender();
      });
    } else {
      const ext = getFileExtBadge(node.name);
      const pill = document.createElement('span');
      pill.className = `vp-file-ext ${ext.cls}`;
      pill.textContent = ext.label;
      const label = document.createElement('span');
      label.className = 'vp-tree-name';
      label.textContent = node.name;
      row.append(pill, label);
      row.addEventListener('click', () => {
        uiState.selectedPath = node.path;
        rerender();
        callbacks.onOpenFile(node.path);
      });
    }

    const badge = createSeverityBadge(
      node.diagnostic.dot,
      node.diagnostic.errorCount,
      node.diagnostic.warningCount,
    );
    if (badge) row.append(badge);

    li.append(row);

    if (node.isDir && !isCollapsed && node.children.length > 0) {
      li.append(renderTreeNodes(node.children, depth + 1, uiState, callbacks, rerender));
    }
    ul.append(li);
  }
  return ul;
}

/**
 * Renders the `Files` Dockview panel with collapsible workspace directory tree,
 * file-type pills, VEdit diagnostic dots, quick filter, and `From filelist (N)`.
 */
export function renderFilesPanel(
  container: HTMLElement,
  model: FilesTreeViewModel,
  callbacks: FilesPanelCallbacks,
): void {
  const uiState = getFilesUiState(container);
  const rerender = () => renderFilesPanel(container, model, callbacks);

  const prevFilterFocus =
    typeof document !== 'undefined' &&
    typeof HTMLInputElement !== 'undefined' &&
    document.activeElement instanceof HTMLInputElement &&
    document.activeElement.className === 'vp-files-filter-input';
  const prevSelectionStart = prevFilterFocus
    ? (document.activeElement as HTMLInputElement).selectionStart
    : null;

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-workspace-files';

  const header = document.createElement('div');
  header.className = 'vp-panel-header';
  const title = document.createElement('span');
  title.className = 'vp-panel-header-title';
  const dirName = model.rootDir ? (model.rootDir.split('/').filter(Boolean).pop() ?? model.rootDir) : '';
  title.textContent = model.rootDir
    ? `${dirName} (${model.filelistCount} in .f)`
    : 'No workspace open';
  title.title = model.rootDir || '';
  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'vp-btn vp-btn-sm';
  reloadBtn.textContent = 'Reload';
  reloadBtn.addEventListener('click', () => callbacks.onReload());
  header.append(title, reloadBtn);
  root.append(header);

  if (model.rootDir) {
    const filterBar = document.createElement('div');
    filterBar.className = 'vp-files-filter-bar';
    const filterInput = document.createElement('input');
    filterInput.type = 'text';
    filterInput.className = 'vp-files-filter-input';
    filterInput.placeholder = 'Filter files...';
    filterInput.value = uiState.filterText;
    filterInput.addEventListener('input', () => {
      uiState.filterText = filterInput.value;
      rerender();
    });
    filterBar.append(filterInput);
    root.append(filterBar);

    if (prevFilterFocus) {
      queueMicrotask(() => {
        filterInput.focus?.();
        if (prevSelectionStart !== null) {
          filterInput.setSelectionRange?.(prevSelectionStart, prevSelectionStart);
        }
      });
    }
  }

  const treeScroll = document.createElement('div');
  treeScroll.className = 'vp-files-scroll';

  if (model.tree.length > 0) {
    treeScroll.append(renderTreeNodes(model.tree, 0, uiState, callbacks, rerender));
  } else if (!model.rootDir) {
    const empty = document.createElement('div');
    empty.className = 'vp-empty-state';
    empty.textContent = 'Click Open Folder… in the toolbar to open an RTL workspace.';
    treeScroll.append(empty);
  }

  if (model.externalFiles.length > 0) {
    const extSection = document.createElement('details');
    extSection.className = 'vp-external-filelist-group';
    extSection.open = true;
    const summary = document.createElement('summary');
    summary.textContent = model.fromFilelistLabel;
    extSection.append(summary);

    const ul = document.createElement('ul');
    ul.className = 'vp-files-list';
    const needle = uiState.filterText.trim().toLowerCase();
    for (const ext of model.externalFiles) {
      if (needle && !ext.displayName.toLowerCase().includes(needle)) continue;
      const li = document.createElement('li');
      li.className = 'vp-tree-file';
      const row = document.createElement('div');
      row.className = 'vp-tree-row vp-in-filelist';
      row.style.paddingLeft = '12px';
      row.title = ext.fullPath;
      const extBadge = getFileExtBadge(ext.displayName);
      const pill = document.createElement('span');
      pill.className = `vp-file-ext ${extBadge.cls}`;
      pill.textContent = extBadge.label;
      const span = document.createElement('span');
      span.className = 'vp-tree-name';
      span.textContent = ext.displayName;
      row.append(pill, span);
      const badge = createSeverityBadge(
        ext.diagnostic.dot,
        ext.diagnostic.errorCount,
        ext.diagnostic.warningCount,
      );
      if (badge) row.append(badge);
      row.addEventListener('click', () => {
        uiState.selectedPath = ext.fullPath;
        rerender();
        callbacks.onOpenFile(ext.fullPath);
      });
      li.append(row);
      ul.append(li);
    }
    extSection.append(ul);
    treeScroll.append(extSection);
  }

  root.append(treeScroll);
  container.append(root);
}

/**
 * Renders the `Project` Dockview panel with target selector, snapshot metadata,
 * generator/verification slots, filelist diagnostics, and batch missing-variable resolver.
 */
export function renderProjectPanel(
  container: HTMLElement,
  model: ProjectPanelViewModel,
  callbacks: ProjectPanelCallbacks,
): void {
  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-workspace-project';

  if (!model.hasWorkspace) {
    const p = document.createElement('p');
    p.textContent = 'Open a workspace folder or vplatform.toml to inspect targets and filelists.';
    root.append(p);
    container.append(root);
    return;
  }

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
  const reloadBtn = document.createElement('button');
  reloadBtn.textContent = 'Reload';
  reloadBtn.addEventListener('click', () => callbacks.onReload());
  targetBar.append(select, reloadBtn);
  root.append(targetBar, targetError);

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
