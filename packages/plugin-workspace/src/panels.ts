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
  onSwitchTarget(targetName: string): void;
  onReload(): void;
  onResolveMissingVariables(values: Record<string, string>): void;
}

function createSeverityBadge(dot: 'error' | 'warning' | 'clean', err: number, warn: number): HTMLElement | null {
  if (dot === 'clean') return null;
  const badge = document.createElement('span');
  badge.className = `vp-diag-dot vp-diag-${dot}`;
  badge.title = `${err} error(s), ${warn} warning(s)`;
  badge.textContent = dot === 'error' ? `● ${err}` : `▲ ${warn}`;
  return badge;
}

function renderTreeNodes(
  nodes: ReadonlyArray<FilesTreeNodeView>,
  depth: number,
  callbacks: FilesPanelCallbacks,
): HTMLElement {
  const ul = document.createElement('ul');
  ul.className = 'vp-files-list';
  for (const node of nodes) {
    const li = document.createElement('li');
    li.className = node.isDir ? 'vp-tree-dir' : 'vp-tree-file';
    li.style.paddingLeft = `${depth * 12}px`;

    const row = document.createElement('div');
    row.className = `vp-tree-row${node.inFilelist ? ' vp-in-filelist' : ''}`;
    const label = document.createElement('span');
    label.textContent = node.isDir ? `▸ ${node.name}` : node.name;
    row.append(label);

    const badge = createSeverityBadge(
      node.diagnostic.dot,
      node.diagnostic.errorCount,
      node.diagnostic.warningCount,
    );
    if (badge) row.append(badge);

    if (!node.isDir) {
      row.addEventListener('click', () => callbacks.onOpenFile(node.path));
    }
    li.append(row);

    if (node.isDir && node.children.length > 0) {
      li.append(renderTreeNodes(node.children, depth + 1, callbacks));
    }
    ul.append(li);
  }
  return ul;
}

/**
 * Renders the `Files` Dockview panel with workspace directory tree and the
 * `From filelist (N)` section for external IP sources outside `rootDir`.
 */
export function renderFilesPanel(
  container: HTMLElement,
  model: FilesTreeViewModel,
  callbacks: FilesPanelCallbacks,
): void {
  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-workspace-files';

  const header = document.createElement('div');
  header.className = 'vp-panel-header';
  const title = document.createElement('span');
  title.textContent = model.rootDir
    ? `Files (${model.filelistCount} in filelist)`
    : 'No workspace open';
  const reloadBtn = document.createElement('button');
  reloadBtn.textContent = 'Reload';
  reloadBtn.addEventListener('click', () => callbacks.onReload());
  header.append(title, reloadBtn);
  root.append(header);

  if (model.tree.length > 0) {
    root.append(renderTreeNodes(model.tree, 0, callbacks));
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
    for (const ext of model.externalFiles) {
      const li = document.createElement('li');
      li.className = 'vp-tree-file vp-in-filelist';
      li.title = ext.fullPath;
      const span = document.createElement('span');
      span.textContent = ext.displayName;
      li.append(span);
      const badge = createSeverityBadge(
        ext.diagnostic.dot,
        ext.diagnostic.errorCount,
        ext.diagnostic.warningCount,
      );
      if (badge) li.append(badge);
      li.addEventListener('click', () => callbacks.onOpenFile(ext.fullPath));
      ul.append(li);
    }
    extSection.append(ul);
    root.append(extSection);
  }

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
  select.addEventListener('change', () => callbacks.onSwitchTarget(select.value));
  const reloadBtn = document.createElement('button');
  reloadBtn.textContent = 'Reload';
  reloadBtn.addEventListener('click', () => callbacks.onReload());
  targetBar.append(select, reloadBtn);
  root.append(targetBar);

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
